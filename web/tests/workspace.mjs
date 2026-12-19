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
const privateObjects = join(base, 'private')
fs.mkdirSync(privateObjects)
const manifest = join(privateObjects, 'objects.json')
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
async function start(exe, fromHome = false) {
  const projects = fromHome ? [] : [project1, project2, '--objects', manifest]
  const p = spawn(exe, ['serve', ...projects, '--port', '0'], {
    cwd: base,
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
    if (m.reset) {
      state.text = ''
      state.cwd = undefined
      state.resetHadCwd = 'cwd' in m
    }
    if ('cwd' in m) state.cwd = m.cwd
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
  const empty = await start(bin, true)
  url = empty.origin
  await pair()
  assert.deepEqual((await api('info')).projects, [])
  const [fromPicker] = await api('workspaces', {}, { op: 'open', path: project2 })
  assert.deepEqual(await api('workspaces', {}, { op: 'remove', id: fromPicker.id }), [])
  await halt(empty.p)
  cookie = ''
  console.log('PASS implicit home launch and closing the last workspace')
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
  for (const route of ['folders', 'workspaces', 'locate'])
    assert.equal((await request(route, {}, { op: 'open', path: project1 })).status, 401)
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
  const root = fs.realpathSync(base)
  const newDir = join(base, '训练 samples')
  fs.mkdirSync(newDir)
  fs.writeFileSync(join(newDir, 'first.txt'), 'sample')
  const change = (op, args) => api('workspaces', {}, { op, ...args })
  const open = (path) => change('open', { path })
  const folders = (path, cursor) => api('folders', {}, { path, cursor })
  for (const route of ['folders', 'workspaces', 'locate'])
    assert.equal(
      (await request(route, {}, { op: 'open', path: newDir }, { Origin: 'https://example.invalid' }))
        .status,
      403,
    )
  const home = await folders('~')
  assert.equal(home.path, root)
  assert.ok(home.blocked)
  assert.ok(home.folders.includes('训练 samples'))
  assert.ok(!home.folders.includes('state'))
  assert.deepEqual((await folders(newDir)).folders, [])
  assert.equal((await folders(newDir)).parent, root)
  for (const path of [
    base,
    env.OPENDECK_STATE,
    auth,
    privateObjects,
    manifest,
    'relative',
    join(base, 'missing'),
    join(project1, 'a b.txt'),
  ])
    assert.ok(!(await request('workspaces', {}, { op: 'open', path })).ok)
  assert.equal((await request('folders', {}, { path: auth })).status, 403)
  if (!win) {
    fs.symlinkSync(env.OPENDECK_STATE, join(base, 'private-alias'))
    assert.equal((await request('folders', {}, { path: join(base, 'private-alias') })).status, 403)
    assert.equal(
      (await request('workspaces', {}, { op: 'open', path: join(base, 'private-alias') })).status,
      403,
    )
  }
  assert.equal((await api('info')).projects.length, 2)
  const [added] = await open('~/训练 samples')
  assert.ok(added.opened)
  assert.equal(added.name, '训练 samples')
  assert.equal((await open(newDir)).length, 3)
  const extra = { project: added.id, path: 'first.txt' }
  assert.equal((await api('text', extra)).text, 'sample')
  assert.equal((await request('text', { ...extra, path: '../private/objects.json' })).status, 400)
  const dynamic = await api('sessions', {}, { project: added.id, op: 'create', preset: 'shell' })
  const linked = join(root, 'result 甲.jsonl')
  fs.writeFileSync(linked, '{"id":1}\n')
  fs.writeFileSync(join(root, 'sibling.txt'), 'separate')
  const link = (path, cwd) => ({ project: added.id, session: dynamic.id, path, cwd })
  const follow = (path, cwd) => api('locate', {}, link(path, cwd))
  const failure = async (path, cwd) => (await request('locate', {}, link(path, cwd))).status
  const found = await follow(linked)
  assert.deepEqual(await follow('~/result 甲.jsonl'), found)
  assert.deepEqual(await follow('../result 甲.jsonl', newDir), found)
  assert.deepEqual(await follow('./first.txt', newDir), { path: 'first.txt' })
  fs.mkdirSync(join(newDir, 'data', 'samples'), { recursive: true })
  assert.deepEqual(await follow('./data/samples/', newDir), {
    directory: 'data/samples',
    external: false,
  })
  assert.deepEqual(await follow(newDir), { directory: '', external: false })
  assert.deepEqual(await follow('../', newDir), { directory: root, external: true })
  for (const path of [manifest, auth]) assert.equal(await failure(path), 403)
  assert.equal(await failure('missing.lock'), 404)
  assert.equal((await request('locate', {}, { project, session: dynamic.id, path: linked })).status, 400)
  if (!win) {
    const redirected = join(newDir, 'alias.jsonl')
    fs.symlinkSync(linked, redirected)
    assert.deepEqual(await follow(redirected), found)
    fs.symlinkSync(manifest, join(newDir, 'private.json'))
    assert.equal(await failure('private.json', newDir), 403)
    fs.writeFileSync(join(newDir, 'uv.lock'), 'workspace')
    fs.writeFileSync(join(root, 'uv.lock'), 'shell')
    const shell = await attach(dynamic.id, added.id)
    assert.equal(shell.resetHadCwd, false)
    shell.send('input', 'cd .. && echo ready >cwd.ready\r')
    await eventually(() => fs.existsSync(join(base, 'cwd.ready')), 'changed working directory')
    await eventually(() => shell.cwd === root, 'live shell cwd')
    assert.deepEqual(await follow('result 甲.jsonl', shell.cwd), found)
    // A restored line has no cwd marker. A single request must open the file
    // in the live shell directory, even if the workspace contains a namesake.
    const restored = await follow('uv.lock')
    assert.equal(restored.preview.root, root)
    const lock = await api('text', { project: restored.preview.id, path: restored.path })
    assert.equal(lock.text, 'shell')
    assert.equal(lock.editable, false)
    assert.deepEqual(await follow('uv.lock', newDir), { path: 'uv.lock' })
    assert.deepEqual(await follow('result 甲.jsonl'), found)
    assert.deepEqual(await follow('first.txt'), { path: 'first.txt' })
    assert.equal(await failure('first.txt', root), 404)
    assert.equal(await failure('missing.lock'), 404)
    fs.symlinkSync(auth, join(root, 'blocked.lock'))
    fs.writeFileSync(join(newDir, 'blocked.lock'), 'never fall back on access denial')
    assert.equal(await failure('blocked.lock'), 403)
    shell.ws.close()
  }
  const single = { project: found.preview.id, path: found.path }
  const preview = await api('text', single)
  assert.equal(preview.editable, false)
  assert.equal(preview.complete, true)
  assert.equal((await api('records', single)).rows.length, 1)
  assert.equal((await request('raw', single, null, { Range: 'bytes=0-2' })).status, 206)
  assert.equal((await request('raw', { ...single, path: 'sibling.txt' })).status, 403)
  assert.equal(
    (await request('text', {}, { ...single, version: preview.version, text: 'overwrite' })).status,
    403,
  )
  for (const route of ['tree', 'sessions', 'diff'])
    assert.equal((await request(route, single)).status, 403)
  assert.equal((await api('info')).projects.length, 3)
  assert.equal((await change('remove', { id: added.id })).length, 2)
  assert.equal((await request('raw', single)).status, 403)
  console.log(
    'PASS live shell cwd, restored uv.lock, folder jumps, direct read-only previews, JSONL and Range, no sibling, save or shell access',
  )
  assert.equal((await request('text', extra)).status, 403)
  assert.equal((await request('sessions', { project: added.id })).status, 403)
  assert.equal(fs.readFileSync(join(newDir, 'first.txt'), 'utf8'), 'sample')
  assert.equal((await open(newDir))[0].id, added.id)
  assert.equal((await list(added.id))[0].pid, dynamic.pid)
  await end(dynamic)
  await eventually(
    async () => (await list(added.id)).every((s) => s.exit !== null),
    'dynamic shell exit',
  )
  const peers = join(base, 'peers')
  fs.mkdirSync(peers)
  for (let i = 0; i < 206; i++) fs.mkdirSync(join(peers, 'folder ' + i))
  const firstFolders = await folders(peers)
  assert.equal(firstFolders.folders.length, 200)
  assert.equal((await request('folders', {}, { path: newDir, cursor: firstFolders.next })).status, 400)
  const nextFolders = await folders(peers, firstFolders.next)
  assert.equal(new Set([...firstFolders.folders, ...nextFolders.folders]).size, 206)
  assert.equal(nextFolders.next, null)
  assert.equal((await request('folders', {}, { path: peers, cursor: firstFolders.next })).status, 400)
  const sameName = join(peers, '训练 samples')
  fs.mkdirSync(sameName)
  const [twin] = await open(sameName)
  assert.notEqual(twin.id, added.id)
  assert.equal((await change('select', { id: added.id }))[0].id, added.id)
  fs.rmdirSync(sameName)
  assert.equal((await request('workspaces', {}, { op: 'select', id: twin.id })).status, 404)
  await change('remove', { id: twin.id })
  console.log(
    'PASS paired folder picker, scoped cursors, duplicate names, removal, shell continuity and stale paths',
  )
  const bigDir = join(project1, 'many')
  fs.mkdirSync(bigDir)
  for (let i = 0; i < 409; i++) fs.writeFileSync(join(bigDir, i + '.txt'), '')
  const page1 = await api('tree', { project, path: 'many' })
  assert.equal(page1.entries.length, 200)
  assert.equal((await request('tree', { project: other, path: 'many', cursor: page1.next })).status, 400)
  await change('select', { id: project })
  await change('select', { id: added.id })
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
  assert.equal(result.pages, 3)
  const matches = (id, page) => api('matches', { id, page })
  const secondPage = await matches(job, 2)
  const lastPage = await matches(job, 3)
  assert.equal(secondPage.first, 101)
  assert.equal(lastPage.first, 201)
  assert.deepEqual(
    [...result.rows, ...secondPage.rows, ...lastPage.rows].map((r) => r.line),
    Array.from({ length: 280 }, (_, i) => i * 5 + 2),
  )
  assert.deepEqual((await matches(job, 1)).rows, result.rows)
  assert.equal((await request('matches', { id: job, page: 4 })).status, 400)
  const scanResults = async (path, params) => {
    const source = { project, path }
    const { version } = await api('records', source)
    const { id } = await api('scan', {}, { ...source, version, ...params })
    const r = await eventually(async () => {
      const p = await api('scan', { id })
      return p.done && p
    }, 'filtered results')
    assert.ok(!r.error)
    return { ...r, id }
  }
  const filters = [
    { field: 'nested.value', op: 'eq', value: '1' },
    { field: 'id', op: 'gte', value: '500' },
    { field: 'text', op: 'contains', value: '中文' },
  ]
  for (const path of ['data.jsonl.gz', 'data.jsonl.zst']) {
    const filtered = await scanResults(path, { filters })
    assert.equal(filtered.matches, 180)
    assert.equal((await matches(filtered.id, 2)).rows[0].line, 1002)
  }
  const random = await scanResults('data.jsonl', { filters, sample: true, count: 16 })
  assert.equal(random.matches, 180)
  assert.equal(new Set(random.rows.map((r) => r.line)).size, 16)
  assert.ok(random.rows.every((r) => r.line >= 502 && r.line % 5 === 2))
  assert.equal(
    (await request('scan', {}, { ...src, version: first.version, count: 33, sample: true })).status,
    400,
  )
  write(
    'wide.jsonl',
    Array.from({ length: 26 }, (_, i) => JSON.stringify({ id: i, text: 'x'.repeat(100000) })).join('\n'),
  )
  const wide = await scanResults('wide.jsonl', { search: 'text' })
  assert.equal(wide.pages, 3)
  assert.equal((await matches(wide.id, 2)).first, 12)
  assert.equal((await matches(wide.id, 3)).rows.at(-1).line, 26)
  console.log(
    'PASS 280 filtered matches on three pages, compound filters, compressed streams, bounded wide rows and batch sampling',
  )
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
  assert.equal((await request('matches', { id: job, page: 2 })).status, 409)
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
    const saved = join(project1, 'reference-fixture.txt')
    second.send('input', 'echo QA_NOTE >reference-fixture.txt')
    await sleep(500)
    assert.equal(fs.existsSync(saved), false)
    second.send('input', '\r')
    await eventually(() => fs.existsSync(saved), 'explicit submit')
    assert.equal(fs.readFileSync(saved, 'utf8').trim(), 'QA_NOTE')
    console.log('PASS isolated Herdr input waits for explicit Enter')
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
  const history = (await api('info')).projects
  assert.equal(history[0].id, added.id)
  assert.equal(history[0].opened, false)
  assert.ok(!history.some((p) => p.id === twin.id))
  assert.equal((await request('text', extra)).status, 403)
  assert.ok((await change('select', { id: added.id }))[0].opened)
  assert.equal((await api('text', extra)).text, 'sample')
  console.log('PASS persisted history and lazy revalidation across Web restart')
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
