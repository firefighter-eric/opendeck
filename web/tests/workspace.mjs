// Exercise the shipped executable against private, disposable project roots.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { gzipSync, zstdCompressSync } from 'node:zlib'
import http from 'node:http'
import WebSocket from 'ws'

const win = process.platform === 'win32'
const bin = resolve(process.argv[2] || 'target/debug/opendeck' + (win ? '.exe' : ''))
const next = process.argv[3] ? resolve(process.argv[3]) : bin
const testHerdr = process.env.OPENDECK_TEST_HERDR === '1'
const base = fs.mkdtempSync(join(testHerdr ? '/tmp' : tmpdir(), 'od-'))
const herdrName = 'od' + crypto.randomUUID().slice(0, 8)
const project1 = join(base, 'project 甲'),
  project2 = join(base, 'project2')
for (const p of [project1, project2]) fs.mkdirSync(p)
const env = {
  PATH: process.env.PATH,
  ...(win ? { SystemRoot: process.env.SystemRoot, USERPROFILE: base } : {}),
  LANG: 'en_US.UTF-8',
  TERM: 'xterm-256color',
  HERDR_CONFIG_PATH: join(base, 'config.toml'),
  XDG_CONFIG_HOME: base,
  XDG_STATE_HOME: base,
  XDG_CACHE_HOME: base,
  XDG_RUNTIME_DIR: base,
  ZDOTDIR: base,
  OPENDECK_STATE: join(base, 'state'),
  HOME: base,
  ...(win ? {} : { SHELL: process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash' }),
}
if (testHerdr)
  fs.writeFileSync(
    env.HERDR_CONFIG_PATH,
    `onboarding = false
[terminal]
shell_mode = "non_login"
new_cwd = "current"
[update]
version_check = false
manifest_check = false
`,
  )
const cli = (...args) =>
  execFileSync(bin, args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
const write = (path, val) => fs.writeFileSync(join(project1, path), val)
const data = Array.from({ length: 1400 }, (_, i) =>
  JSON.stringify({ id: i, text: '中文内容', nested: { value: i % 5 } }),
).join('\n')
write('data.jsonl', data)
write('data.jsonl.gz', gzipSync(data))
write('data.jsonl.zst', zstdCompressSync(data))
write('a b.txt', 'abc')
write(
  'broken.jsonl',
  '{"name":"' + 'a'.repeat(65525) + '中文"}\r\nbroken\n' + 'x'.repeat(9 * 1024 * 1024) + '\n42',
)
const large = join(project1, 'large.mp4')
write('large.mp4', 'HEADER')
fs.truncateSync(large, 1024 ** 3)
const servers = new Set(),
  clients = new Set()
let cookie = '',
  url = '',
  project = '',
  web
const bytes = Buffer.from(data)
let edition = 1
const remote = http.createServer((req, res) => {
  if (req.url === '/missing') return res.writeHead(404).end()
  const start = Number((req.headers.range || '').match(/bytes=(\d+)/)?.[1] || 0)
  const full = req.url === '/sequential'
  res.writeHead(full ? 200 : 206, {
    ETag: '"edition-' + edition + '"',
    'Content-Length': bytes.length - (full ? 0 : start),
    ...(!full
      ? { 'Content-Range': 'bytes ' + start + '-' + (bytes.length - 1) + '/' + bytes.length }
      : {}),
  })
  res.end(bytes.subarray(full ? 0 : start))
})
remote.listen(0, '127.0.0.1')
await once(remote, 'listening')
const objectURL = 'http://127.0.0.1:' + remote.address().port
const manifest = join(base, 'objects.json')
fs.writeFileSync(
  manifest,
  JSON.stringify({
    'remote.jsonl': objectURL,
    'stream.jsonl': objectURL + '/sequential',
    'missing.jsonl': objectURL + '/missing',
  }),
)
const eventually = async (fn, label, limit = 15000) => {
  const start = Date.now()
  while (Date.now() - start < limit) {
    const result = await fn()
    if (result) return result
    await sleep(40)
  }
  throw Error('Timeout: ' + label)
}
async function start(exe) {
  const p = spawn(exe, ['serve', project1, project2, '--port', '0', '--objects', manifest], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  servers.add(p)
  let out = '',
    err = ''
  p.stdout.on('data', (d) => (out += d))
  p.stderr.on('data', (d) => (err += d))
  const origin = await eventually(() => {
    if (p.exitCode !== null) throw Error(err)
    return out.match(/http:\/\/127.0.0.1:\d+/)?.[0]
  }, 'web server')
  return { p, origin }
}
async function halt(p) {
  if (p.exitCode === null && p.signalCode === null) {
    const ready = once(p, 'exit')
    p.kill()
    await ready
  }
  servers.delete(p)
}
const request = (path, query = {}, body, headers = {}, method) =>
  fetch(url + '/api/' + path + '?' + new URLSearchParams(query), {
    method: method || (body ? 'POST' : 'GET'),
    headers: { Origin: url, Cookie: cookie, 'Content-Type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(12000),
  })
async function api(...args) {
  const r = await request(...args)
  if (!r.ok) throw Error(args[0] + ' ' + r.status + ' ' + (await r.text()))
  return r.json()
}
async function pair() {
  const nonce = crypto.randomUUID().replaceAll('-', '')
  const { code } = await api('pair', {}, { nonce })
  cli('approve', code)
  const response = await request('pair', {}, { nonce, code })
  assert.ok((await response.json()).ready)
  cookie = response.headers.get('set-cookie').split(';')[0]
}
async function attach(id, target = project) {
  const ws = new WebSocket(
    url.replace('http:', 'ws:') + '/api/attach?' + new URLSearchParams({ project: target, id }),
    { origin: url, headers: { cookie } },
  )
  clients.add(ws)
  const state = { text: '', ws, send: (op, data) => ws.send(JSON.stringify({ op, data })), owner: null }
  ws.on('message', (bytes) => {
    const m = JSON.parse(bytes)
    if (m.reset) state.text = ''
    state.text += Buffer.from(m.data, 'base64').toString()
    state.owner = m.owner
  })
  await once(ws, 'open')
  await eventually(() => state.owner !== null, 'initial terminal screen')
  return state
}
const list = (target = project) => api('sessions', { project: target })
const end = async (s) => api('sessions', {}, { op: 'end', project: s.project, id: s.id })
let other
try {
  const unsafeManifest = join(project1, 'objects.json')
  fs.copyFileSync(manifest, unsafeManifest)
  assert.throws(
    () =>
      execFileSync(bin, ['serve', project1, '--port', '0', '--objects', unsafeManifest], {
        env,
        timeout: 3000,
        stdio: 'pipe',
      }),
    (e) => e.stderr.toString().includes('Keep --objects outside'),
  )
  if (process.platform === 'darwin') {
    const git = (...args) => execFileSync('git', ['-C', project1, ...args], { env, stdio: 'pipe' })
    git('init', '-q')
    git('add', '--', 'a b.txt')
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-qm',
      'Fixture',
    )
  }
  const [one, two] = await Promise.all([start(bin), start(bin)])
  url = one.origin
  web = one.p
  await halt(two.p)
  const html = await (await fetch(url)).text()
  assert.match(html, /<title>OpenDeck<\/title>/)
  const entry = html.match(/src="(\/assets\/[^"]+\.js)"/)?.[1]
  assert.ok(entry, 'release HTML must reference a bundled entrypoint')
  const script = await fetch(url + entry)
  assert.equal(script.status, 200)
  assert.match(script.headers.get('content-type'), /javascript/)
  assert.ok((await script.arrayBuffer()).byteLength > 0)
  assert.equal((await request('info')).status, 401)
  assert.equal(
    (await request('pair', {}, { nonce: 'x' }, { Origin: 'https://example.invalid' })).status,
    403,
  )
  await pair()
  const auth = join(env.OPENDECK_STATE, 'auth')
  for (const f of fs.readdirSync(auth).filter((f) => f.startsWith('session-')))
    fs.utimesSync(join(auth, f), 1, 1)
  assert.equal((await request('info')).status, 401)
  await pair()
  const info = await api('info')
  project = info.projects[0].id
  other = info.projects[1].id
  assert.equal((await request('info', {}, null, { 'Sec-Fetch-Site': 'cross-site' })).status, 403)
  const bigDir = join(project1, 'many')
  fs.mkdirSync(bigDir)
  for (let i = 0; i < 409; i++) fs.writeFileSync(join(bigDir, i + '.txt'), '')
  const page1 = await api('tree', { project, path: 'many' })
  assert.equal(page1.entries.length, 200)
  assert.equal((await request('tree', { project: other, path: 'many', cursor: page1.next })).status, 400)
  const page2 = await api('tree', { project, path: 'many', cursor: page1.next })
  const page3 = await api('tree', { project, path: 'many', cursor: page2.next })
  assert.equal(
    new Set([...page1.entries, ...page2.entries, ...page3.entries].map((x) => x.name)).size,
    409,
  )
  assert.equal(page3.next, null)
  const p = { project, path: 'a b.txt' }
  assert.equal((await request('text', { ...p, path: '../objects.json' })).status, 400)
  assert.equal((await request('text', { ...p, project: other })).status, 404)
  const doc = await api('text', p)
  assert.equal(doc.text, 'abc')
  await api('text', {}, { ...p, text: 'new', version: doc.version })
  if (process.platform === 'darwin') {
    const diff = (await api('diff', p)).diff
    assert.match(diff, /-abc/)
    assert.match(diff, /\+new/)
    console.log('PASS Git HEAD diff for path with spaces')
  }
  assert.equal((await request('text', {}, { ...p, text: 'stale', version: doc.version })).status, 409)
  const media = await request('raw', { project, path: 'large.mp4' }, null, {
    Range: 'bytes=1073741800-',
  })
  assert.equal(media.status, 206)
  assert.equal((await media.arrayBuffer()).byteLength, 24)
  assert.equal(
    (await request('raw', { project, path: 'large.mp4' }, null, { Range: 'bytes=1073741824-' })).status,
    416,
  )
  console.log('PASS host pairing, project boundaries, optimistic save, 1 GiB sparse media range')
  for (const path of ['data.jsonl', 'data.jsonl.gz', 'data.jsonl.zst', 'remote.jsonl', 'stream.jsonl']) {
    const src = { project, path, object: path === 'remote.jsonl' || path === 'stream.jsonl' }
    const first = await api('records', { ...src, limit: 7 })
    const second = await api('records', { ...src, version: first.version, ...first.next, limit: 7 })
    assert.equal(JSON.parse(second.rows[0].raw).id, 7)
    assert.equal(first.sequential, /\.(gz|zst)$/.test(path) || path.startsWith('stream'))
    if (src.object) {
      edition++
      assert.equal(
        (await request('records', { ...src, version: first.version, ...first.next })).status,
        409,
      )
    }
  }
  assert.equal((await request('records', { project, path: 'missing.jsonl', object: true })).status, 400)
  const prefix = data + '\n'
  let expected
  for (const length of [prefix.length * 4, 8 * 1024 ** 3]) {
    const path = 'bounded.jsonl'
    write(path, prefix)
    fs.truncateSync(join(project1, path), length)
    const begin = performance.now()
    const res = await request('records', { project, path })
    const json = await res.text()
    const r = JSON.parse(json)
    assert.equal(r.rows.length, 80)
    expected ??= r.read
    assert.equal(r.read, expected)
    console.log(
      'First page',
      length,
      'bytes;',
      r.read,
      'logical bytes;',
      Buffer.byteLength(json),
      'response bytes;',
      Math.round(performance.now() - begin),
      'ms',
    )
    if (length > 1024 ** 3) {
      const scan = await api('scan', {}, { project, path, version: r.version })
      const range = await request('raw', { project, path: 'large.mp4' }, null, { Range: 'bytes=0-5' })
      assert.equal(await range.text(), 'HEADER')
      await request('scan', { id: scan.id }, undefined, {}, 'DELETE')
      const final = await eventually(async () => {
        const p = await api('scan', { id: scan.id })
        return p.done && p
      }, 'cancel')
      assert.equal(final.cancelled, true)
    }
  }
  const src = { project, path: 'data.jsonl' }
  const first = await api('records', src)
  const { id: job } = await api(
    'scan',
    {},
    { ...src, version: first.version, field: 'nested.value', equals: '1' },
  )
  const result = await eventually(async () => {
    const r = await api('scan', { id: job })
    return r.done && r
  }, 'scan')
  assert.equal(result.matches, 280)
  assert.equal(result.lines, 1400)
  assert.ok(result.indexed)
  const jumped = await api('records', { ...src, version: first.version, line: 1025 })
  assert.equal(JSON.parse(jumped.rows[0].raw).id, 1024)
  const sample = await api(
    'scan',
    {},
    { ...src, version: first.version, sample: true, search: '中文内容' },
  )
  const sampled = await eventually(async () => {
    const p = await api('scan', { id: sample.id })
    return p.done && p
  }, 'sample')
  assert.equal(sampled.matches, 1400)
  assert.equal(sampled.rows.length, 1)
  write('data.jsonl', 'replaced')
  assert.equal((await request('records', { ...src, version: first.version, ...first.next })).status, 409)
  const broken = { project, path: 'broken.jsonl' }
  const a = await api('records', broken)
  assert.equal(a.rows[0].invalid, false)
  assert.equal(a.rows[1].invalid, true)
  assert.ok(a.rows[2].truncated)
  assert.ok(a.next.skip)
  const b = await api('records', { ...broken, version: a.version, ...a.next })
  assert.deepEqual(
    b.rows.map((r) => r.line),
    [4],
  )
  assert.equal(b.total, 4)
  const indexBroken = await api('scan', {}, { ...broken, version: a.version })
  await eventually(
    async () => (await api('scan', { id: indexBroken.id })).indexed,
    'index after oversized row',
  )
  const afterLong = await api('records', { ...broken, version: a.version, line: 4 })
  assert.equal(afterLong.rows[0]?.raw, '42')
  console.log(
    'PASS gzip, zstd, HTTP range / sequential objects, filters, line index, stale cursors, split UTF-8, bad and 9 MiB rows',
  )
  const term = await api('sessions', {}, { project, op: 'create', preset: 'shell' })
  assert.equal((await api('sessions', { project: other })).length, 0)
  const attachURL =
    url.replace('http:', 'ws:') + '/api/attach?' + new URLSearchParams({ project, id: term.id })
  for (const [origin, auth, code] of [
    ['https://example.invalid', cookie, 403],
    [url, '', 401],
  ]) {
    const denied = new WebSocket(attachURL, { origin, headers: { Cookie: auth } })
    await assert.rejects(
      once(denied, 'open', { signal: AbortSignal.timeout(5000) }),
      new RegExp('response: ' + code),
    )
  }
  const daemon = JSON.parse(cli('status'))
  assert.equal(daemon.active, 1)
  assert.throws(() => cli('retire'))
  const primary = await attach(term.id),
    second = await attach(term.id)
  const sibling = await api('sessions', {}, { project: other, op: 'create', preset: 'shell' })
  const siblingClient = await attach(sibling.id, other)
  assert.notEqual(term.pid, sibling.pid)
  assert.equal((await list(other))[0].id, sibling.id)
  assert.equal((await list()).length, 1)
  siblingClient.send('input', 'echo sibling >only-here.txt\r')
  await eventually(() => fs.existsSync(join(project2, 'only-here.txt')), 'second project input')
  assert.ok(!fs.existsSync(join(project1, 'only-here.txt')))
  await api('sessions', {}, { project, op: 'end', id: sibling.id })
  assert.equal((await list(other))[0].exit, null)
  siblingClient.send('input', 'exit\r')
  await eventually(async () => (await list(other))[0].exit !== null, 'second project exit')
  await end(sibling)
  console.log('PASS concurrent shells in two projects, independent input and termination')
  assert.ok(primary.owner)
  assert.ok(!second.owner)
  second.send('claim')
  await eventually(() => second.owner && !primary.owner, 'lease transfer')
  primary.send('input', 'echo bad >bad.txt\r')
  if (testHerdr) {
    second.ws.send(JSON.stringify({ op: 'resize', rows: 36, cols: 110 }))
    second.send('input', 'herdr --session ' + herdrName + '\r')
    await eventually(() => second.text.includes('\x1b[?1049h'), 'Herdr full screen')
    await sleep(1000)
    console.log('PASS isolated Herdr TUI')
  }
  second.send(
    'input',
    win
      ? 'Write-Output once >>hits.txt; Start-Sleep -Seconds 2; Write-Output ok >done.txt\r'
      : 'echo once >>hits.txt; sleep 2; echo ok >done.txt\r',
  )
  await eventually(() => fs.existsSync(join(project1, 'hits.txt')), 'accepted input')
  assert.ok(!fs.existsSync(join(project1, 'bad.txt')))
  for (const ws of clients) ws.close()
  await halt(web)
  const again = await start(next)
  web = again.p
  url = again.origin
  assert.equal(JSON.parse(cli('status')).pid, daemon.pid)
  assert.equal((await list())[0].pid, term.pid)
  await eventually(() => fs.existsSync(join(project1, 'done.txt')), 'detached command completed')
  const restored = await attach(term.id)
  await eventually(() => restored.owner, 'restored input')
  if (testHerdr) {
    assert.ok(restored.text.includes('\x1b[?1049h'))
    restored.ws.send(JSON.stringify({ op: 'resize', rows: 30, cols: 95 }))
    await sleep(300)
  }
  restored.send('input', 'echo ok >restored.txt\r')
  await eventually(() => fs.existsSync(join(project1, 'restored.txt')), 'input after reconnect')
  assert.equal(
    fs.readFileSync(join(project1, 'hits.txt'), 'utf8').replaceAll('\0', '').trim().split('\n').length,
    1,
  )
  if (testHerdr) {
    execFileSync('herdr', ['session', 'stop', herdrName], { env, stdio: 'ignore' })
    await sleep(700)
    console.log('PASS Herdr reconnect across Web restart')
  }
  restored.send('input', 'exit\r')
  await eventually(async () => (await list())[0].exit !== null, 'shell exit')
  await end(term)
  await request('logout', {}, {})
  assert.equal((await request('info')).status, 401)
  console.log(
    'PASS concurrent launch, one input owner, daemon survives restart, same PID, no replay, logout',
  )
} finally {
  for (const ws of clients) ws.terminate()
  if (testHerdr)
    try {
      execFileSync('herdr', ['session', 'stop', herdrName], { env, stdio: 'ignore' })
    } catch {}
  remote.close()
  if (cookie)
    try {
      for (const target of [project, other].filter(Boolean))
        for (const s of await list(target)) if (s.exit === null) await end(s)
    } catch {}
  for (const p of servers) await halt(p)
  try {
    cli('retire')
    await sleep(250)
  } catch {}
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 })
}
