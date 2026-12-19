// The page server asks npm once a day and the page shows one line with the update command (#1819). The server runs from
// source with a made-up home, and the registry is a stub on this computer (npm_config_registry): nothing here reaches npm.
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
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
const { checkVersion, pendingUpdate } = await import('../scripts/version-check.ts')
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
  const servers = await Promise.all([startBoard(place), startBoard(place)])
  await waitFor('the record', () => existsSync(place.record))
  await pause(300)
  assert.equal(stub.hits, 1)
  assert.equal(stub.urls[0], '/@wenyuchiou%2fagent-board/latest')
  assert.equal(recordOf(place).latest, newer)
  assert.equal(existsSync(place.claim), false, 'the claim is given back')
  // Both servers show the answer one of them fetched, not just the one that asked.
  const answers = await Promise.all(servers.map(server => server.model()))
  for (const answer of answers) {
    assert.deepEqual(answer.model.update, { latest: newer })
    assert.ok(answer.model.health.some(line => line.includes(newer) && line.includes(COMMAND)), JSON.stringify(answer.model.health))
  }
  assert.deepEqual(answers[0].model.health, answers[1].model.health, 'both servers show the same health line')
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
  const stub = await registry('ok', lower)
  const place = homeFor()
  // checkVersion looks at the clock three times before the claim (read, freshness, last failed attempt) and the fourth look
  // is the read after the claim. The record appears in that fourth look: this server saw "no record" first, took the claim,
  // and only the read after the claim can find the record and stop the request.
  let looks = 0
  let isClaimedWhenWritten = false
  const clock = () => {
    looks += 1
    if (looks === 4) {
      isClaimedWhenWritten = existsSync(place.claim)
      writeRecord(place, Date.now() - 1_000, newer)
    }
    return Date.now()
  }
  await checkVersion(place.file, clock)
  assert.equal(isClaimedWhenWritten, true, 'the record appeared after this server took the claim')
  assert.ok(looks >= 5, 'the freshness of the record read after the claim was judged')
  assert.equal(stub.hits, 0, 'the record is read again after the claim and no request is made')
  assert.equal(recordOf(place).latest, newer, 'the other server\'s record is the one that stays')
  assert.equal(existsSync(place.claim), false, 'the claim is given back')
})

test('an old claim from a dead server is replaced and still gives one request (#1819)', async () => {
  const stub = await registry('hold')
  for (const age of [-120_000, 120_000]) {
    stub.hits = 0
    const place = homeFor()
    writeFileSync(place.claim, '')
    utimesSync(place.claim, new Date(Date.now() - age), new Date(Date.now() - age))
    // A takes the old claim over, and the stand-in holds its request.
    await startBoard(place)
    await waitFor('the request of the first server', () => stub.hits === 1)
    assert.ok(Date.now() - statSync(place.claim).mtimeMs < 10_000, `the claim is A's own and fresh (aged ${age} ms)`)
    const held = { mtime: statSync(place.claim).mtimeMs, text: readFileSync(place.claim, 'utf8') }
    // B starts while A's claim is fresh: it asks nothing and leaves the claim as A made it.
    await startBoard(place)
    await pause(400)
    assert.equal(stub.hits, 1, `B sent nothing while A holds the claim (aged ${age} ms)`)
    assert.equal(existsSync(place.claim), true, 'B did not remove A\'s claim')
    assert.deepEqual({ mtime: statSync(place.claim).mtimeMs, text: readFileSync(place.claim, 'utf8') }, held, 'A\'s claim is as it was')
    stub.release()
    await waitFor('the record', () => existsSync(place.record))
    await waitFor('the claim to go', () => !existsSync(place.claim))
    await pause(300)
    assert.equal(stub.hits, 1, `exactly one request for a claim aged ${age} ms`)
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
  // A fixed clock: one millisecond short of a day makes no request, exactly a day makes one.
  const at = Date.now()
  const short = homeFor()
  writeRecord(short, at - (DAY_MS - 1), newer)
  await checkVersion(short.file, () => at)
  assert.equal(stub.hits, 0, 'DAY_MS - 1 old is still today')
  assert.equal(recordOf(short).latest, newer)
  const exact = homeFor()
  writeRecord(exact, at - DAY_MS, newer)
  await checkVersion(exact.file, () => at)
  assert.equal(stub.hits, 1, 'exactly DAY_MS old asks')
  assert.equal(recordOf(exact).latest, lower)
  assert.equal(recordOf(exact).checkedAt, new Date(at).toISOString())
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
  // A record from over a day ago with a newer latest: turning the switch on asks, once, however often it is pressed.
  const [major] = boardVersion.split('.').map(Number)
  const newest = `${major + 2}.0.0`
  stub.mode = 'hold'
  stub.version = newest
  writeRecord(place, Date.now() - 30 * 3_600_000, newer)
  assert.equal((await board.call('/api/version-check/switch', { enabled: true }, headers)).body.isOff, false)
  assert.deepEqual((await board.model()).model.update, { latest: newer }, 'the kept line shows at once, before the request is answered')
  await waitFor('the request', () => stub.hits === 1)
  assert.equal((await board.call('/api/version-check/switch', { enabled: false }, headers)).body.isOff, true)
  assert.equal((await board.call('/api/version-check/switch', { enabled: true }, headers)).body.isOff, false)
  await pause(300)
  assert.equal(stub.hits, 1, 'off and on again while the request is out sends no second one')
  stub.release()
  await waitFor('the answer to be kept', () => recordOf(place).latest === newest)
  await pause(300)
  assert.equal(stub.hits, 1, 'exactly one request in total')
  assert.deepEqual((await board.model()).model.update, { latest: newest })
})

// Two passes of the check, standing in for the hourly timer (board-serve runs `checkVersion` every hour).
const twoPasses = async place => { await checkVersion(place.file); await checkVersion(place.file) }
const isNotRoot = () => process.platform !== 'win32' && process.getuid?.() !== 0

test('an off marker that is a link or folder counts as off (#1819)', async () => {
  const stub = await registry('ok')
  const place = homeFor()
  mkdirSync(place.off)
  writeFileSync(join(place.off, 'keep.txt'), 'kept\n')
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
  assert.deepEqual(readdirSync(place.off), ['keep.txt'], 'the folder keeps its content')
  await twoPasses(place)
  assert.equal(stub.hits, 0, 'a folder marker is off for every pass')
  assert.equal(existsSync(place.record), false)
  // A link: a folder it points to, with a file in it, stays whole when the switch is pressed on.
  const linked = homeFor()
  const target = join(linked.root, 'marker-target')
  mkdirSync(target)
  writeFileSync(join(target, 'keep.txt'), 'kept\n')
  try { symlinkSync(target, linked.off, 'junction') } catch { return }
  const linkedBoard = await startBoard(linked)
  await pause(500)
  assert.equal(stub.hits, 0)
  assert.equal(existsSync(linked.record), false)
  assert.equal((await linkedBoard.model()).model.update, undefined)
  const linkedPress = await linkedBoard.call('/api/version-check/switch', { enabled: true }, await openPage(linkedBoard))
  assert.equal(linkedPress.status, 409)
  assert.equal(linkedPress.body.note, EN.versionSwitchFailed)
  assert.ok(lstatSync(linked.off).isSymbolicLink(), 'the link is still a link')
  assert.deepEqual(readdirSync(target), ['keep.txt'], 'its target is unchanged')
  await twoPasses(linked)
  assert.equal(stub.hits, 0, 'a linked marker is off for every pass')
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
    await twoPasses(place)
    assert.equal(stub.hits, 0, `${kind} is a folder: no request on the next passes`)
    const answer = await board.model()
    assert.equal(answer.model.update, undefined)
    assert.equal((answer.model.health ?? []).some(line => line.includes(COMMAND)), false)
    assert.equal(readdirOf(place[kind]), 0, 'nothing is written into it')
  }
  // The claim path is a link (a junction to a folder works without symlink rights on Windows too).
  const claimed = homeFor()
  const claimTarget = join(claimed.root, 'claim-target')
  mkdirSync(claimTarget)
  let isClaimLinked = true
  try { symlinkSync(claimTarget, claimed.claim, 'junction') } catch { isClaimLinked = false }
  if (isClaimLinked) {
    const board = await startBoard(claimed)
    await pause(500)
    await twoPasses(claimed)
    assert.equal(stub.hits, 0, 'a claim that is a link')
    assert.equal(existsSync(claimed.record), false)
    assert.equal((await board.model()).model.update, undefined)
    assert.ok(lstatSync(claimed.claim).isSymbolicLink() && readdirOf(claimTarget) === 0, 'nothing is removed or written through it')
  }
  // A record or a claim path the account cannot look at (where the OS lets a folder be closed).
  if (isNotRoot()) {
    const closed = homeFor()
    const folder = join(closed.home, '.cache', 'agent-board')
    chmodSync(folder, 0o000)
    try {
      await twoPasses(closed)
      assert.equal(pendingUpdate(closed.file, '0.0.1'), undefined)
    } finally { chmodSync(folder, 0o700) }
    assert.equal(stub.hits, 0, 'paths that cannot be read make no request')
    assert.equal(existsSync(closed.record), false)
  }
  const place = homeFor()
  const target = join(place.root, 'target.json')
  writeFileSync(target, `${JSON.stringify({ checkedAt: new Date().toISOString(), latest: newer })}\n`)
  try { symlinkSync(target, place.record) } catch { await control(); assert.equal(stub.hits, 1); return }
  const board = await startBoard(place)
  await pause(500)
  await twoPasses(place)
  assert.equal(stub.hits, 0)
  const answer = await board.model()
  assert.equal(answer.model.update, undefined, 'a record read through a link shows no line')
  assert.equal((answer.model.health ?? []).some(line => line.includes(COMMAND)), false)
  assert.equal(JSON.parse(readFileSync(target, 'utf8')).latest, newer, 'nothing is written through the link')
  await control()
  assert.equal(stub.hits, 1, 'only the control home asked')
})

test('a failed request after a newer latest keeps the line and spends the day (#1819)', async () => {
  // The stand-in holds the request. The page's first board answer comes while it is still held, and the time is counted from
  // before the server starts, so a start that waited on the registry would show.
  const held = await registry('hold')
  const waiting = homeFor()
  writeRecord(waiting, Date.now() - DAY_MS - 3_600_000, newer)
  const begun = Date.now()
  const waitingBoard = await startBoard(waiting)
  await waitFor('the held request', () => held.hits === 1)
  assert.equal((await waitingBoard.call('/api/board')).status, 200)
  assert.ok(Date.now() - begun < 1_500, `the first board answer came ${Date.now() - begun} ms after the start`)
  assert.equal(held.held.length, 1, 'the request is still held when the page has its answer')
  held.release()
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
    assert.ok(Date.now() - started < 1_500, `${mode}: the answer came ${Date.now() - started} ms after the start`)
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
  const higher = `${major}.${minor + 1}.0`
  const place = homeFor()
  writeRecord(place, Date.now(), next)
  const board = await startBoard(place)
  const shown = await board.model()
  assert.deepEqual(shown.model.update, { latest: next })
  const line = shown.model.health.find(one => one.includes(COMMAND))
  assert.ok(line?.includes(next), JSON.stringify(shown.model.health))
  assert.ok(terminalBoard(place).includes(line))
  // The daily check's own line, not only `model.update`, is gone from the page and the terminal.
  const isGone = answer => answer.model.update === undefined && !(answer.model.health ?? []).some(one => one === line || one.includes(COMMAND))
  // A launcher that runs the new package reports it to the running server: no restart.
  assert.equal((await board.call('/api/package', { version: next })).status, 200)
  const equal = await board.model()
  assert.ok(isGone(equal), `equal: ${JSON.stringify(equal.model.health)}`)
  const equalTerminal = terminalBoard(place, { AGENT_BOARD_PACKAGE_VERSION: next })
  assert.equal(equalTerminal.includes(COMMAND) || equalTerminal.includes(line), false, 'equal: the terminal board prints no line')
  assert.equal((await board.call('/api/package', { version: higher })).status, 200)
  const past = await board.model()
  assert.ok(isGone(past), `past: ${JSON.stringify(past.model.health)}`)
  const pastTerminal = terminalBoard(place, { AGENT_BOARD_PACKAGE_VERSION: higher })
  assert.equal(pastTerminal.includes(COMMAND) || pastTerminal.includes(line), false, 'past: the terminal board prints no line')
})

test('the terminal board reads a whole record while a server writes it (#1819)', async () => {
  const stub = await registry('ok')
  const place = homeFor()
  const [major] = boardVersion.split('.').map(Number)
  const versions = [`${major + 1}.0.0`, `${major + 2}.0.0`]
  // The whole line the terminal prints for each version, from a record that is not being written.
  const lineFor = version => {
    writeRecord(place, Date.now(), version)
    const line = terminalBoard(place).split('\n').find(one => one.includes(COMMAND))
    assert.ok(line?.includes(version), `the line for ${version}`)
    return line
  }
  const lines = versions.map(lineFor)
  assert.notEqual(lines[0], lines[1])
  rmSync(place.record)
  // The server writes a record, a day and more at a time, each time with the other version; terminal boards, started with
  // `spawn` so this process goes on serving the stand-in, read it all the while.
  let isWriting = true
  let rounds = 0
  const clock = Date.now() - 100 * DAY_MS
  const writer = (async () => {
    for (; rounds < 45 && isWriting; rounds += 1) {
      stub.version = versions[rounds % 2]
      await checkVersion(place.file, () => clock + (rounds + 1) * 2 * DAY_MS)
      await pause(40)
    }
    isWriting = false
  })()
  const seen = []
  const reader = async () => {
    for (let read = 0; read < 3 || isWriting; read += 1) {
      const output = await terminalBoardAsync(place)
      seen.push(output.split('\n').filter(one => one.includes(COMMAND)))
      if (read >= 12) break
    }
  }
  await Promise.all([reader(), reader(), reader()])
  isWriting = false
  await writer
  assert.ok(seen.length >= 9, `${seen.length} reads`)
  for (const found of seen) {
    assert.ok(found.length === 0 || (found.length === 1 && lines.includes(found[0])), `a read that is neither whole nor empty: ${JSON.stringify(found)}`)
  }
  assert.ok(seen.some(found => found.length === 1), 'the readers saw a record')
  assert.ok(rounds >= 3, `${rounds} writes`)
  assert.equal(stub.hits, rounds, 'every request came from a write: the terminal boards asked nothing')
  const hits = stub.hits
  assert.equal(terminalBoard(place).includes(COMMAND), true)
  assert.equal(stub.hits, hits, 'the terminal board asks nothing')
  writeFileSync(place.record, '{"checkedAt": "2026-')
  assert.equal(terminalBoard(place).includes(COMMAND), false, 'a record that does not parse gives no line and no error')
})

test('the version-check switch works from a page of the computer with the board token alone, writes and removes the marker, and refuses a non-boolean', async () => {
  await registry('ok', lower)
  const place = homeFor()
  const board = await startBoard(place)
  // A page opened from its address by hand (`--no-open`) holds no approvals key: like the other Settings, the switch needs none.
  const bare = await board.call('/api/version-check/switch', { enabled: false }, { origin: board.origin, 'x-board-page': 'p-synthetic' })
  assert.equal(bare.status, 200)
  assert.equal(bare.body.isOff, true)
  assert.equal(existsSync(place.off), true)
  const back = await board.call('/api/version-check/switch', { enabled: true }, { origin: board.origin, 'x-board-page': 'p-synthetic' })
  assert.equal(back.body.isOff, false)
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
let terminals = 0
const terminalSetup = (place, extra, isPlugin) => {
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
  terminals += 1
  const script = join(place.root, `terminal-${terminals}.mjs`)
  writeFileSync(script, source)
  const env = { ...process.env, NO_COLOR: '1', HOME: place.home, USERPROFILE: place.home, XDG_RUNTIME_DIR: '', CLAUDE_PROGRESS_FILE: '', AGENT_BOARD_PACKAGE_VERSION: '', ...extra }
  return { script, env }
}
const terminalBoard = (place, extra = {}, isPlugin = false) => {
  const { script, env } = terminalSetup(place, extra, isPlugin)
  const result = spawnSync(process.execPath, [script, '--print'], { env, encoding: 'utf8', timeout: 60_000 })
  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`)
  return result.stdout
}
// The same, without blocking this process: the stand-in registry lives here and must keep answering.
const terminalBoardAsync = (place, extra = {}, isPlugin = false) => new Promise((resolve, reject) => {
  const { script, env } = terminalSetup(place, extra, isPlugin)
  const child = spawn(process.execPath, [script, '--print'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = '', err = ''
  child.stdout.on('data', chunk => { out += chunk })
  child.stderr.on('data', chunk => { err += chunk })
  child.on('error', reject)
  child.on('close', status => status === 0 ? resolve(out) : reject(new Error(`terminal board exited ${status}\n${err}\n${out}`)))
})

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
