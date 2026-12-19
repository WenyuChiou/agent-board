// The page server asks npm once a day and the page shows one line with the update command (#1819). The server runs from
// source with a made-up home, and the registry is a stub on this computer (npm_config_registry): nothing here reaches npm.
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerHooks } from 'node:module'
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { pause } from './helpers/wait.mjs'

registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context) } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error
    return next(`${specifier}.ts`, context)
  }
} })
const { boardVersion, startServer } = await import('../scripts/board-serve.ts')
const { addressFileName: receiverFileName, addressKey: receiverKey } = await import('../hooks/receiver.ts')
const { parseProgress } = await import('../hooks/parse.ts')
const { buildView } = await import('../hooks/view.ts')
const { EN } = await import('../hooks/strings-en.ts')

const COMMAND = 'npx @wenyuchiou/agent-board@latest setup --update'
const newer = `${Number(boardVersion.split('.')[0]) + 1}.0.0`
const lower = '0.0.1'
const DAY_MS = 86_400_000

const roots = []
const boards = []
const registries = []
const savedRegistry = process.env.npm_config_registry
// A board that setup installed, with its own data folder: the page and the terminal board name the update from it. The
// plugin-written board has no such folder (#1819).
const dataDir = mkdtempSync(join(tmpdir(), 'version-check-data-'))
roots.push(dataDir)
writeFileSync(join(dataDir, 'install-codex.json'), '{}\n')
globalThis.AGENT_BOARD = { codexRoot: dataDir }
after(async () => {
  if (savedRegistry === undefined) delete process.env.npm_config_registry
  else process.env.npm_config_registry = savedRegistry
  for (const board of boards) await board.close()
  for (const registry of registries) await registry.close()
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

// A registry on this computer that counts its requests. `mode`: 'ok' answers `version`; 'fail' answers 500; 'junk' answers
// text that is not a version; 'hang' never answers; 'hold' answers once `release()` is called.
const registry = async (mode, version = newer) => {
  const stub = { hits: 0, urls: [], mode, version, held: [] }
  const server = createServer((req, res) => {
    stub.hits += 1
    stub.urls.push(req.url)
    if (stub.mode === 'hang') return
    const answer = () => {
      if (stub.mode === 'fail') { res.writeHead(500); res.end('{}'); return }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(stub.mode === 'junk' ? '{"version":"latest-ish"}' : JSON.stringify({ name: '@wenyuchiou/agent-board', version: stub.version }))
    }
    if (stub.mode === 'hold') stub.held.push(answer)
    else answer()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  stub.url = `http://127.0.0.1:${server.address().port}`
  stub.release = () => { for (const answer of stub.held.splice(0)) answer() }
  stub.close = () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) })
  registries.push(stub)
  process.env.npm_config_registry = stub.url
  return stub
}

// A home of its own with a progress file, and the address file the board keeps its records beside.
const homeFor = () => {
  const root = mkdtempSync(join(tmpdir(), 'version-check-'))
  roots.push(root)
  const home = join(root, 'home')
  const progress = join(home, '.claude', 'progress.md')
  mkdirSync(join(home, '.claude'), { recursive: true })
  writeFileSync(progress, '# Progress\n')
  const folder = join(home, '.cache', 'agent-board')
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  const file = join(folder, receiverFileName(receiverKey(progress)))
  const at = suffix => file.replace(/\.json$/, suffix)
  return { root, home, progress, file, record: at('-version-check.json'), off: at('-version-check-off.json'), claim: at('-version-check.claim') }
}

const startBoard = async (place = homeFor(), { check = true } = {}) => {
  const messages = join(place.root, `messages-${Math.random().toString(16).slice(2)}`)
  mkdirSync(messages)
  let stopped
  const isStopped = new Promise(done => { stopped = done })
  const opened = []
  const address = await new Promise((resolve, reject) => {
    startServer({
      port: 0, messagesDirectory: messages, routes: [], s: EN, ping: {}, addressFile: place.file, ...(check ? { versionCheck: true } : {}),
      view: () => buildView(parseProgress(readFileSync(place.progress, 'utf8')), [], null, Date.now(), 0, {}, EN),
      pending: () => [], act: () => '', tidy: () => '', clean: () => '', sweep: () => {}, sweepMs: 60_000,
      paste: () => ({ isAdded: false, note: '' }), failure: () => null, idleMs: 0,
      open: async url => { opened.push(url); return true },
      onReady: url => { resolve(url); return true },
      onListenError: reject,
      onStop: () => { stopped(); reject(new Error('stopped before ready')) },
    })
  })
  const url = new URL(address)
  const token = url.searchParams.get('t')
  const origin = `http://127.0.0.1:${url.port}`
  const call = async (path, body, headers = {}) => {
    const response = await fetch(new URL(path, origin), { method: body === undefined ? 'GET' : 'POST', headers: { 'x-board-token': token, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await response.text()
    return { status: response.status, body: text === '' ? {} : JSON.parse(text) }
  }
  const board = { ...place, origin, token, opened, call, model: async () => (await call('/api/board')).body, close: async () => { await call('/api/close', {}).catch(() => undefined); await isStopped } }
  boards.push(board)
  return board
}

// The page the board opened: it trades the key for its secret, as a page does.
const openPage = async board => {
  assert.equal((await board.call('/api/open', { asApp: true })).status, 200)
  const key = /[#&]k=([\w-]+)$/.exec(board.opened.at(-1) ?? '')?.[1]
  assert.ok(key, 'the board opened its page with a one-time key')
  const paired = await board.call('/api/approvals/pair', { key }, { origin: board.origin, 'x-board-page': 'p-synthetic' })
  assert.equal(paired.status, 200)
  return { origin: board.origin, 'x-board-page': 'p-synthetic', 'x-board-visible': '1', 'x-board-approve': paired.body.secret }
}

// A second home with the switch on: when it asks and writes, the checking works here, so a home that sent nothing was held back
// by what the test set up and not by a check that never runs.
const control = async () => {
  const place = homeFor()
  await startBoard(place)
  await waitFor('the control home to ask', () => existsSync(place.record))
}
const waitFor = async (what, isDone, ms = 4_000) => {
  const until = Date.now() + ms
  while (Date.now() < until) { if (isDone()) return; await pause(25) }
  assert.fail(`timed out waiting for ${what}`)
}
const recordOf = place => JSON.parse(readFileSync(place.record, 'utf8'))
const writeRecord = (place, checkedAt, latest) => writeFileSync(place.record, `${JSON.stringify({ checkedAt: new Date(checkedAt).toISOString(), ...(latest === undefined ? {} : { latest }) })}\n`)

test('two page servers started at once make one request (#1819)', async () => {
  const stub = await registry('ok')
  const place = homeFor()
  await Promise.all([startBoard(place), startBoard(place)])
  await waitFor('the record', () => existsSync(place.record))
  await pause(300)
  assert.equal(stub.hits, 1)
  assert.equal(stub.urls[0], '/@wenyuchiou%2fagent-board/latest')
  assert.equal(recordOf(place).latest, newer)
  assert.equal(existsSync(place.claim), false, 'the claim is given back')
})

test('with the switch off the page server sends no request and writes no record', async () => {
  const stub = await registry('ok')
  const place = homeFor()
  writeFileSync(place.off, '{}\n')
  const board = await startBoard(place)
  await pause(500)
  assert.equal(stub.hits, 0)
  assert.equal(existsSync(place.record), false)
  assert.equal((await board.model()).model.update, undefined)
  await control()
  assert.equal(stub.hits, 1, 'only the control home asked')
})

test('a latest lower than the installed version is kept and offers no update', async () => {
  const stub = await registry('ok', lower)
  const place = homeFor()
  const board = await startBoard(place)
  await waitFor('the record', () => existsSync(place.record))
  assert.equal(recordOf(place).latest, lower)
  const answer = await board.model()
  assert.equal(answer.model.update, undefined)
  assert.equal((answer.model.health ?? []).some(line => line.includes(COMMAND)), false)
  assert.equal(stub.hits, 1)
})

test('a newer latest on a plugin-written board names the plugin update, and a setup install names its own data folder (#1819)', async () => {
  await registry('ok')
  const place = homeFor()
  const board = await startBoard(place)
  await waitFor('the record', () => existsSync(place.record))
  const setup = (await board.model()).model.health.find(line => line.includes(newer))
  assert.ok(setup.includes(`${COMMAND} --agent codex --data-dir `), setup)
  assert.ok(terminalBoard(place).includes(`${COMMAND} --agent codex --data-dir `))
  const saved = globalThis.AGENT_BOARD
  globalThis.AGENT_BOARD = {}
  try {
    const plugin = (await board.model()).model.health.find(line => line.includes(newer))
    assert.equal(plugin, EN.serveUpdateAvailablePlugin(newer))
    assert.equal(plugin.includes(COMMAND), false)
    const terminal = terminalBoard(place, {}, true)
    assert.ok(terminal.includes(EN.serveUpdateAvailablePlugin(newer)) && !terminal.includes(COMMAND), terminal)
  } finally { globalThis.AGENT_BOARD = saved }
})

test('a newer latest puts the version and the update command on the board', async () => {
  await registry('ok')
  const place = homeFor()
  const board = await startBoard(place)
  await waitFor('the record', () => existsSync(place.record))
  const answer = await board.model()
  assert.deepEqual(answer.model.update, { latest: newer })
  assert.ok(answer.model.health.some(line => line.includes(newer) && line.includes(COMMAND)), JSON.stringify(answer.model.health))
  assert.equal(answer.versionCheck.isOff, false)
})

test('a server that takes the claim after another finished does not ask again (#1819)', async () => {
  const stub = await registry('ok')
  const place = homeFor()
  const { checkVersion } = await import('../scripts/version-check.ts')
  await checkVersion(place.file)
  assert.equal(stub.hits, 1, 'the other server asked and wrote the record')
  // This server read "no record" before that write: its clock reads as before the record for its first three looks (a record
  // dated after now counts as none), then as now, so only the look after it took the claim finds the record.
  const record = recordOf(place)
  let looks = 0
  await checkVersion(place.file, () => (++looks <= 3 ? Date.parse(record.checkedAt) - 1_000 : Date.now()))
  assert.equal(stub.hits, 1, 'the record is read again after the claim and no request is made')
  assert.ok(looks > 3, 'the look after the claim happened')
  assert.equal(existsSync(place.claim), false, 'the claim is given back')
})

test('an old claim from a dead server is replaced and still gives one request (#1819)', async () => {
  const stub = await registry('ok')
  for (const age of [-120_000, 120_000]) {
    stub.hits = 0
    const place = homeFor()
    writeFileSync(place.claim, '')
    utimesSync(place.claim, new Date(Date.now() - age), new Date(Date.now() - age))
    await Promise.all([startBoard(place), startBoard(place)])
    await waitFor('the record', () => existsSync(place.record))
    await pause(300)
    assert.equal(stub.hits, 1, `a claim aged ${age} ms`)
    assert.equal(existsSync(place.claim), false)
  }
})

test('a young claim means another server is asking: no request here (#1819)', async () => {
  const stub = await registry('ok')
  const place = homeFor()
  writeFileSync(place.claim, '')
  await startBoard(place)
  await pause(500)
  assert.equal(stub.hits, 0)
  assert.equal(existsSync(place.claim), true, 'a claim that is not ours stays')
  await control()
  assert.equal(stub.hits, 1, 'only the control home asked')
})

test('a record under 24 hours old makes no request and one at 24 hours does (#1819)', async () => {
  const stub = await registry('ok', lower)
  const fresh = homeFor()
  writeRecord(fresh, Date.now() - DAY_MS + 60_000, newer)
  const board = await startBoard(fresh)
  await pause(500)
  assert.equal(stub.hits, 0)
  assert.deepEqual((await board.model()).model.update, { latest: newer }, 'the line comes from the kept latest')
  const old = homeFor()
  writeRecord(old, Date.now() - DAY_MS - 1_000, newer)
  await startBoard(old)
  await waitFor('the request', () => stub.hits === 1)
  await waitFor('the new record', () => recordOf(old).latest === lower)
})

test('a checkedAt in the future does not stop the daily check (#1819)', async () => {
  const stub = await registry('ok')
  for (const checkedAt of [new Date(Date.now() + 5 * DAY_MS).toISOString(), 'not a date']) {
    stub.hits = 0
    const place = homeFor()
    writeFileSync(place.record, `${JSON.stringify({ checkedAt, latest: lower })}\n`)
    await startBoard(place)
    await waitFor('the request', () => stub.hits === 1)
    await waitFor('the new record', () => recordOf(place).latest === newer)
    assert.ok(Math.abs(Date.parse(recordOf(place).checkedAt) - Date.now()) < 10_000, 'the new record carries the present time')
  }
})

test('switching off during a request writes no record and shows no line (#1819)', async () => {
  const stub = await registry('hold')
  const place = homeFor()
  const board = await startBoard(place)
  await waitFor('the request', () => stub.hits === 1)
  assert.equal(existsSync(place.claim), true, 'the claim is held during the request')
  const headers = await openPage(board)
  assert.equal((await board.call('/api/version-check/switch', { enabled: false }, headers)).status, 200)
  stub.release()
  await waitFor('the claim to go', () => !existsSync(place.claim))
  assert.equal(existsSync(place.record), false)
  assert.equal((await board.model()).model.update, undefined)
  assert.equal(terminalBoard(place).includes(COMMAND), false)
})

test('switching on again shows the kept line and asks at most once (#1819)', async () => {
  const stub = await registry('ok')
  const place = homeFor()
  writeRecord(place, Date.now() - 20 * 3_600_000, newer)
  writeFileSync(place.off, '{}\n')
  const board = await startBoard(place)
  const headers = await openPage(board)
  assert.equal((await board.model()).model.update, undefined)
  for (let round = 0; round < 2; round += 1) {
    assert.equal((await board.call('/api/version-check/switch', { enabled: true }, headers)).body.isOff, false)
    assert.deepEqual((await board.model()).model.update, { latest: newer }, 'the kept line shows at once')
    assert.equal((await board.call('/api/version-check/switch', { enabled: false }, headers)).body.isOff, true)
  }
  assert.equal(stub.hits, 0, 'the record is not a day old')
  rmSync(place.record)
  for (let round = 0; round < 2; round += 1) {
    await board.call('/api/version-check/switch', { enabled: true }, headers)
    await pause(200)
    await board.call('/api/version-check/switch', { enabled: false }, headers)
  }
  await pause(300)
  assert.ok(stub.hits <= 1, `${stub.hits} requests`)
})

test('an off marker that is a link or folder counts as off (#1819)', async () => {
  const stub = await registry('ok')
  const place = homeFor()
  mkdirSync(place.off)
  const board = await startBoard(place)
  await pause(500)
  assert.equal(stub.hits, 0)
  assert.equal(existsSync(place.record), false)
  assert.equal((await board.model()).model.update, undefined)
  const headers = await openPage(board)
  const pressed = await board.call('/api/version-check/switch', { enabled: true }, headers)
  assert.equal(pressed.status, 409)
  assert.equal(pressed.body.note, EN.versionSwitchFailed)
  assert.ok(lstatSync(place.off).isDirectory(), 'nothing that is not a plain file is removed')
  const linked = homeFor()
  try { symlinkSync(linked.root, linked.off, 'junction') } catch { return }
  await startBoard(linked)
  await pause(500)
  assert.equal(stub.hits, 0)
  await control()
  assert.equal(stub.hits, 1, 'only the control home asked')
})

test('a record or claim path that is a link or folder makes no request and no line (#1819)', async () => {
  const stub = await registry('ok')
  for (const kind of ['record', 'claim']) {
    const place = homeFor()
    mkdirSync(place[kind])
    const board = await startBoard(place)
    await pause(500)
    assert.equal(stub.hits, 0, `${kind} is a folder`)
    const answer = await board.model()
    assert.equal(answer.model.update, undefined)
    assert.equal(readdirOf(place[kind]), 0, 'nothing is written into it')
  }
  const place = homeFor()
  const target = join(place.root, 'target.json')
  writeFileSync(target, `${JSON.stringify({ checkedAt: new Date().toISOString(), latest: newer })}\n`)
  try { symlinkSync(target, place.record) } catch { await control(); assert.equal(stub.hits, 1); return }
  const board = await startBoard(place)
  await pause(500)
  assert.equal(stub.hits, 0)
  assert.equal((await board.model()).model.update, undefined, 'a record read through a link shows no line')
  assert.equal(JSON.parse(readFileSync(target, 'utf8')).latest, newer, 'nothing is written through the link')
  await control()
  assert.equal(stub.hits, 1, 'only the control home asked')
})

test('a failed request after a newer latest keeps the line and spends the day (#1819)', async () => {
  for (const mode of ['hang', 'fail', 'junk']) {
    const stub = await registry(mode)
    const place = homeFor()
    const earlier = Date.now() - DAY_MS - 3_600_000
    writeRecord(place, earlier, newer)
    const started = Date.now()
    const board = await startBoard(place)
    const before = Date.now()
    assert.equal((await board.call('/api/board')).status, 200)
    assert.ok(Date.now() - before < 1_500, `${mode}: the first board answer took ${Date.now() - before} ms`)
    await waitFor('the new check time', () => recordOf(place).checkedAt !== new Date(earlier).toISOString(), 2_500)
    assert.ok(Date.now() - started < 2_700, `${mode}: the check ended in ${Date.now() - started} ms`)
    assert.equal(stub.hits, 1)
    assert.equal(recordOf(place).latest, newer, `${mode}: the earlier latest stays`)
    assert.deepEqual((await board.model()).model.update, { latest: newer })
    assert.equal(existsSync(place.claim), false)
    await startBoard(place)
    await pause(300)
    assert.equal(stub.hits, 1, `${mode}: no second request for a day`)
  }
})

test('the line goes when the installed version reaches or passes latest (#1819)', async () => {
  await registry('ok', lower)
  const [major, minor, patch] = boardVersion.split('.').map(Number)
  const next = `${major}.${minor}.${patch + 1}`
  const place = homeFor()
  writeRecord(place, Date.now(), next)
  const board = await startBoard(place)
  assert.deepEqual((await board.model()).model.update, { latest: next })
  assert.ok(terminalBoard(place).includes(COMMAND))
  // A launcher that runs the new package reports it to the running server: no restart.
  assert.equal((await board.call('/api/package', { version: next })).status, 200)
  assert.equal((await board.model()).model.update, undefined)
  assert.equal(terminalBoard(place, { AGENT_BOARD_PACKAGE_VERSION: next }).includes(COMMAND), false)
  assert.equal((await board.call('/api/package', { version: `${major}.${minor + 1}.0` })).status, 200)
  assert.equal((await board.model()).model.update, undefined, 'past latest shows nothing either')
})

test('the terminal board reads a whole record while a server writes it (#1819)', async () => {
  const stub = await registry('ok')
  const { checkVersion, pendingUpdate } = await import('../scripts/version-check.ts')
  const place = homeFor()
  await checkVersion(place.file)
  let clock = Date.now() - 100 * DAY_MS
  let isWriting = true
  const writer = (async () => {
    for (let round = 0; round < 40; round += 1) {
      clock += 2 * DAY_MS
      await checkVersion(place.file, () => clock)
    }
    isWriting = false
  })()
  let reads = 0
  while (isWriting) {
    assert.equal(pendingUpdate(place.file, '0.0.1'), newer, 'every read sees a whole record')
    reads += 1
    await pause(0)
  }
  await writer
  assert.ok(reads > 0)
  const hits = stub.hits
  assert.equal(terminalBoard(place).includes(COMMAND), true)
  assert.equal(stub.hits, hits, 'the terminal board asks nothing')
  writeFileSync(place.record, '{"checkedAt": "2026-')
  assert.equal(terminalBoard(place).includes(COMMAND), false, 'a record that does not parse gives no line and no error')
})

test('the version-check switch needs the page secret, writes and removes the marker, and refuses a non-boolean', async () => {
  await registry('ok', lower)
  const place = homeFor()
  const board = await startBoard(place)
  const bare = await board.call('/api/version-check/switch', { enabled: false }, { origin: board.origin, 'x-board-page': 'p-synthetic' })
  assert.equal(bare.status, 403)
  assert.equal(bare.body.note, EN.versionSwitchNoSecret)
  assert.equal(existsSync(place.off), false)
  const headers = await openPage(board)
  assert.equal((await board.call('/api/version-check/switch', { enabled: 'no' }, headers)).status, 400)
  const off = await board.call('/api/version-check/switch', { enabled: false }, headers)
  assert.equal(off.status, 200)
  assert.equal(off.body.isOff, true)
  assert.equal(existsSync(place.off), true)
  assert.equal((await board.call('/api/board', undefined, headers)).body.versionCheck.isOff, true)
  const on = await board.call('/api/version-check/switch', { enabled: true }, headers)
  assert.equal(on.body.isOff, false)
  assert.equal(existsSync(place.off), false)
})

test('the page on the network cannot switch the version check', async t => {
  await registry('ok', lower)
  const place = homeFor()
  const board = await startBoard(place, { check: false })
  const lan = await board.call('/api/lan', { address: '' })
  if (typeof lan.body.url !== 'string') { t.skip('this computer has no private network address for the page on the network'); return }
  const headers = await openPage(board)
  const lanUrl = new URL(lan.body.url)
  const res = await fetch(new URL('/api/version-check/switch', lanUrl.origin), { method: 'POST', headers: { 'x-board-token': lanUrl.searchParams.get('t'), origin: lanUrl.origin, 'x-board-approve': headers['x-board-approve'], 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false }) })
  assert.equal(res.status, 403)
  assert.equal(existsSync(place.off), false)
})

test('the Settings page draws the switch for the computer only', async () => {
  const { settingsPanel } = await import('../hooks/page-settings.ts')
  assert.match(settingsPanel(EN, 'en'), /<section id="settings-version-check">.*<button type="button" id="settings-version-check-toggle" role="switch" aria-checked="true"/)
  assert.equal(settingsPanel(EN, 'en', true).includes('settings-version-check'), false)
})

// The terminal board from source, with a made-up home and the stub registry: it reads the record and never asks.
const readdirOf = folder => readdirSync(folder).length
const terminalBoard = (place, extra = {}, isPlugin = false) => {
  const root = new URL('../', import.meta.url).href
  const source = `import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { readFileSync } from 'node:fs'
registerHooks({ resolve(specifier, context, nextResolve) {
  if (context.parentURL?.startsWith(${JSON.stringify(root)}) && /^\\.\\.?\\//.test(specifier) && !/\\.[a-z]+$/i.test(specifier)) return nextResolve(specifier + '.ts', context)
  return nextResolve(specifier, context)
}, load(url, context, nextLoad) {
  if (url.startsWith(${JSON.stringify(root)}) && url.endsWith('.ts')) return { format: 'module', source: stripTypeScriptTypes(readFileSync(new URL(url), 'utf8'), { mode: 'transform' }), shortCircuit: true }
  return nextLoad(url, context)
} })
globalThis.AGENT_BOARD = { path: ${JSON.stringify(place.progress)}, lang: 'en'${isPlugin ? '' : `, codexRoot: ${JSON.stringify(dataDir)}`} }
await import(${JSON.stringify(new URL('../scripts/board-cli.ts', import.meta.url).href)})
`
  const script = join(place.root, 'terminal.mjs')
  writeFileSync(script, source)
  const env = { ...process.env, NO_COLOR: '1', HOME: place.home, USERPROFILE: place.home, XDG_RUNTIME_DIR: '', CLAUDE_PROGRESS_FILE: '', AGENT_BOARD_PACKAGE_VERSION: '', ...extra }
  const result = spawnSync(process.execPath, [script, '--print'], { env, encoding: 'utf8', timeout: 60_000 })
  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`)
  return result.stdout
}

test('a home that only ran the terminal board shows no line and makes no request', async () => {
  const stub = await registry('ok')
  const place = homeFor()
  assert.equal(terminalBoard(place).includes(COMMAND), false)
  assert.equal(stub.hits, 0)
  assert.equal(existsSync(place.record), false)
  writeRecord(place, Date.now(), newer)
  const shown = terminalBoard(place)
  assert.ok(shown.includes(newer) && shown.includes(COMMAND), shown)
  writeFileSync(place.off, '{}\n')
  assert.equal(terminalBoard(place).includes(COMMAND), false, 'with the switch off the line goes')
  assert.equal(stub.hits, 0)
})
