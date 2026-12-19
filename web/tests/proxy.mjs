// A disposable, loopback-only TLS terminator. The test client trusts only the
// generated certificate. Nothing is installed in the system trust store.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import os from 'node:os'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import WebSocket from 'ws'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-px-'))
const bin = path.resolve(process.argv[2] || 'target/release/opendeck')
const state = path.join(dir, 'state')
const env = { PATH: process.env.PATH, HOME: dir, SHELL: '/bin/sh', OPENDECK_STATE: state }
const project = path.join(dir, 'project')
const makeCli = (...args) => execFileSync(bin, args, { env, stdio: 'pipe' })
fs.mkdirSync(project)
fs.writeFileSync(path.join(project, 'sample.mp4'), 'abcdef')
const openssl = process.env.OPENSSL || 'openssl'
let backend, front, ws, origin, proxyPort, cookie, session, projectId
const run = async () => {
  backend = spawn(bin, ['serve', project, '--port', '0', '--origin', origin], {
    env,
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const [line] = await once(backend.stdout, 'data')
  return Number(line.toString().match(/127\.0\.0\.1:(\d+)/)[1])
}
async function closeBackend() {
  if (backend && backend.exitCode === null && backend.signalCode === null) {
    const closed = once(backend, 'exit')
    backend.kill()
    await closed
  }
}
try {
  const cert = path.join(dir, 'tls.pem'),
    key = path.join(dir, 'key.pem')
  fs.writeFileSync(
    path.join(dir, 'tls.conf'),
    '[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=127.0.0.1\n[ext]\nsubjectAltName=IP:127.0.0.1\n',
  )
  execFileSync(
    openssl,
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-config',
      path.join(dir, 'tls.conf'),
      '-keyout',
      key,
      '-out',
      cert,
    ],
    { stdio: 'pipe' },
  )
  const ca = fs.readFileSync(cert)
  let port
  const forward = (req) =>
    http.request({ host: '127.0.0.1', port, path: req.url, method: req.method, headers: req.headers })
  front = https.createServer({ cert: ca, key: fs.readFileSync(key) }, (req, res) => {
    const proxy = forward(req)
    proxy.on('response', (r) => {
      res.writeHead(r.statusCode, r.headers)
      r.pipe(res)
    })
    proxy.on('error', () => {
      res.writeHead(502)
      res.end()
    })
    req.pipe(proxy)
  })
  front.on('upgrade', (req, socket, head) => {
    const proxy = forward(req)
    proxy.on('upgrade', (r, tunnel, data) => {
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          Object.entries(r.headers)
            .map(([k, v]) => k + ': ' + v)
            .join('\r\n') +
          '\r\n\r\n',
      )
      if (data.length) socket.write(data)
      if (head.length) tunnel.write(head)
      socket.on('error', () => tunnel.destroy())
      tunnel.on('error', () => socket.destroy())
      tunnel.pipe(socket)
      socket.pipe(tunnel)
    })
    proxy.on('error', () => socket.destroy())
    proxy.end()
  })
  front.listen(0, '127.0.0.1')
  await once(front, 'listening')
  proxyPort = front.address().port
  origin = 'https://127.0.0.1:' + proxyPort
  port = await run()
  const api = (route, body, headers = {}) =>
    new Promise((resolve, reject) => {
      const req = https.request(
        origin + '/api/' + route,
        {
          ca,
          method: body ? 'POST' : 'GET',
          headers: {
            Origin: origin,
            Cookie: cookie || '',
            'Content-Type': 'application/json',
            ...headers,
          },
        },
        (res) => {
          let raw = ''
          res.setEncoding('utf8')
          res.on('data', (d) => (raw += d))
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, raw }))
        },
      )
      req.on('error', reject)
      req.end(body ? JSON.stringify(body) : undefined)
    })
  const login = crypto.randomUUID().replaceAll('-', '')
  const { code } = JSON.parse((await api('pair', { nonce: login })).raw)
  makeCli('approve', code)
  const paired = await api('pair', { nonce: login, code })
  const set = paired.headers['set-cookie'][0]
  assert.ok(set.includes('; Secure'), 'HTTPS session must include the Secure attribute')
  cookie = set.split(';')[0]
  const info = JSON.parse((await api('info')).raw)
  projectId = info.projects[0].id
  assert.equal((await api('info', null, { Origin: 'https://invalid.example' })).status, 403)
  const r = await api('raw?project=' + projectId + '&path=sample.mp4', null, { Range: 'bytes=2-4' })
  assert.equal(r.status, 206)
  assert.equal(r.raw, 'cde')
  session = JSON.parse(
    (await api('sessions', { project: projectId, op: 'create', preset: 'shell' })).raw,
  )
  const write = async (command) => {
    ws = new WebSocket(
      origin.replace('https:', 'wss:') + '/api/attach?project=' + projectId + '&id=' + session.id,
      { ca, origin, headers: { Cookie: cookie } },
    )
    const [packet] = await once(ws, 'message', { signal: AbortSignal.timeout(8000) })
    assert.ok(JSON.parse(packet).owner)
    ws.send(JSON.stringify({ op: 'input', data: command + '\r' }))
  }
  await write('echo ok > before')
  for (let i = 0; i < 60 && !fs.existsSync(path.join(project, 'before')); i++) await sleep(50)
  assert.ok(fs.existsSync(path.join(project, 'before')))
  ws.close()
  await closeBackend()
  port = await run()
  assert.equal(JSON.parse((await api('sessions?project=' + projectId)).raw)[0].pid, session.pid)
  await write('echo ok > after; exit')
  for (let i = 0; i < 60 && !fs.existsSync(path.join(project, 'after')); i++) await sleep(50)
  assert.ok(fs.existsSync(path.join(project, 'after')))
  await sleep(200)
  console.log('PASS HTTPS proxy with pinned test certificate, WebSocket upgrade, Range and Web restart')
} finally {
  ws?.terminate()
  front?.closeAllConnections()
  front?.close()
  await closeBackend()
  try {
    makeCli('retire')
  } catch {}
  await sleep(200)
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
}
