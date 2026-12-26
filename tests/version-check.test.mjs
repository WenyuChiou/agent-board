// The page server asks npm once a day and the page shows one line with the update command (#1819). The server runs from
// source with a made-up home, and the registry is a stub on this computer (npm_config_registry): nothing here reaches npm.
// The module under test is imported inside each test that needs it (tests/helpers/version-check-kit.mjs), so on a checkout
// without it this file still loads and each test fails on its own, at that import where the test needs the module.
import fs, { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { basename, join } from 'node:path'
import { mock, test } from 'node:test'
import assert from 'node:assert/strict'
import { pause } from './helpers/wait.mjs'
import {
  COMMAND, DAY_MS, EN, PAGE, boardVersion, claimsOf, control, homeFor, lower, makeUnreadable, newer, openPage, recordOf, registry,
  saveSettingsAt, startBoard, terminalBoard, terminalBoardAsync, versionCheck, waitFor, writeOff, writeRecord,
} from './helpers/version-check-kit.mjs'

// One direct pass of the check, as the hourly timer makes it, with the settings file as the gate.
const pass = async (place, now = Date.now) => {
  const { checkVersion, versionCheckOffAt } = await versionCheck()
  await checkVersion(place.file, now, () => versionCheckOffAt?.(place.settings) ?? false)
}
const twoPasses = async place => { await pass(place); await pass(place) }
const readdirOf = folder => readdirSync(folder).length
const settingsOf = place => existsSync(place.settings) ? JSON.parse(readFileSync(place.settings, 'utf8')) : undefined

test('two page servers started at once make one request (#1819)', async () => {
  const stub = await registry('ok')
  const place = homeFor()
  const servers = await Promise.all([startBoard(place), startBoard(place)])
  await waitFor('the record', () => existsSync(place.record) && recordOf(place).latest === newer)
  await waitFor('the claim to go', () => claimsOf(place).length === 0)
  assert.equal(stub.hits, 1)
  assert.equal(stub.urls[0], '/@wenyuchiou%2fagent-board/latest')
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
  writeOff(place)
  const board = await startBoard(place)
  assert.equal(existsSync(place.record), false)
  assert.equal((await board.model()).model.update, undefined)
  await control()
  assert.equal(stub.hits, 1, 'only the control home asked')
  assert.equal(existsSync(place.record), false)
})

test('a latest lower than the installed version is kept and offers no update', async () => {
  const stub = await registry('ok', lower)
  const place = homeFor()
  const board = await startBoard(place)
  await waitFor('the answer', () => existsSync(place.record) && recordOf(place).latest === lower)
  const answer = await board.model()
  assert.equal(answer.model.update, undefined)
  assert.equal((answer.model.health ?? []).some(line => line.includes(COMMAND)), false)
  assert.equal(stub.hits, 1)
})

test('a newer latest on a plugin-written board names the plugin update, and a setup install names its own data folder (#1819)', async () => {
  await registry('ok')
  const place = homeFor()
  const board = await startBoard(place)
  await waitFor('the answer', () => existsSync(place.record) && recordOf(place).latest === newer)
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

test('a data folder with a curly apostrophe is quoted for PowerShell on the page and in the terminal (#1819)', async t => {
  if (process.platform !== 'win32') { t.skip('only PowerShell ends a quoted string at a curly apostrophe'); return }
  await registry('ok')
  const place = homeFor()
  const root = join(place.root, 'Pat’s Board')
  mkdirSync(root)
  writeFileSync(join(root, 'install-codex.json'), '{}\n')
  const quoted = `'${root.replace(/['‘’‚‛]/g, '$&$&')}'`
  const command = `${COMMAND} --agent codex --data-dir ${quoted}`
  writeRecord(place, Date.now(), newer)
  const board = await startBoard(place, { check: false })
  const saved = globalThis.AGENT_BOARD
  globalThis.AGENT_BOARD = { codexRoot: root }
  try {
    const line = (await board.model()).model.health.find(one => one.includes(newer))
    assert.ok(line?.includes(command), `the page names the whole command: ${line}`)
    assert.ok(terminalBoard(place, {}, false, root).includes(command), 'the terminal board names the whole command')
  } finally { globalThis.AGENT_BOARD = saved }
})

test('a newer latest puts the version and the update command on the board', async () => {
  await registry('ok')
  const place = homeFor()
  const board = await startBoard(place)
  await waitFor('the answer', () => existsSync(place.record) && recordOf(place).latest === newer)
  const answer = await board.model()
  assert.deepEqual(answer.model.update, { latest: newer })
  assert.ok(answer.model.health.some(line => line.includes(newer) && line.includes(COMMAND)), JSON.stringify(answer.model.health))
  assert.equal(answer.versionCheck.isOff, false)
})

test('a server that takes the claim after another finished does not ask again (#1819)', async () => {
  const stub = await registry('ok', lower)
  const place = homeFor()
  // The record appears at the first look at the clock after this server holds its claim: it saw "no record" first, took the
  // claim, and only a read after the claim can find the record and stop the request.
  let isWritten = false
  const clock = () => {
    if (!isWritten && claimsOf(place).length > 0) { isWritten = true; writeRecord(place, Date.now() - 1_000, newer) }
    return Date.now()
  }
  await pass(place, clock)
  assert.equal(isWritten, true, 'the record appeared after this server took the claim')
  assert.equal(stub.hits, 0, 'the record is read again after the claim and no request is made')
  assert.equal(recordOf(place).latest, newer, 'the other server\'s record is the one that stays')
  assert.deepEqual(claimsOf(place), [], 'the claim is given back')
})

test('a record under 24 hours old makes no request and one at 24 hours does (#1819)', async () => {
  const stub = await registry('ok', lower)
  const fresh = homeFor()
  writeRecord(fresh, Date.now() - DAY_MS + 60_000, newer)
  const board = await startBoard(fresh)
  assert.deepEqual((await board.model()).model.update, { latest: newer }, 'the line comes from the kept latest')
  await control()
  assert.equal(stub.hits, 1, 'only the control home asked')
  // A fixed clock: one millisecond short of a day makes no request, exactly a day makes one.
  const at = Date.now()
  const short = homeFor()
  writeRecord(short, at - (DAY_MS - 1), newer)
  await pass(short, () => at)
  assert.equal(stub.hits, 1, 'DAY_MS - 1 old is still today')
  assert.equal(recordOf(short).latest, newer)
  const exact = homeFor()
  writeRecord(exact, at - DAY_MS, newer)
  await pass(exact, () => at)
  assert.equal(stub.hits, 2, 'exactly DAY_MS old asks')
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
    await waitFor('the new record', () => recordOf(place).latest === newer)
    assert.equal(stub.hits, 1)
    assert.ok(Math.abs(Date.parse(recordOf(place).checkedAt) - Date.now()) < 10_000, 'the new record carries the present time')
  }
})

test('switching off during a request keeps no answer and does not ask again when switched on (#1819)', async () => {
  const stub = await registry('hold')
  const place = homeFor()
  const board = await startBoard(place)
  await waitFor('the request', () => stub.hits === 1)
  const headers = await openPage(board)
  assert.equal((await board.call('/api/version-check/switch', { enabled: false }, headers)).status, 200)
  stub.release()
  await waitFor('the claim to go', () => claimsOf(place).length === 0)
  assert.equal(existsSync(place.record), true, 'the day was spent before the request went out')
  assert.equal(recordOf(place).latest, undefined, 'the answer that came while off is not kept')
  assert.equal((await board.model()).model.update, undefined)
  assert.equal(terminalBoard(place).includes(COMMAND), false)
  // Back on: the day was spent by the request that went out, so nothing more is sent.
  assert.equal((await board.call('/api/version-check/switch', { enabled: true }, headers)).body.isOff, false)
  stub.mode = 'ok'
  await control()
  assert.equal(stub.hits, 2, 'the request of the first home and the control home, and no other')
})

test('switching on again shows the kept line and asks at most once (#1819)', async () => {
  const stub = await registry('ok')
  const place = homeFor()
  writeRecord(place, Date.now() - 20 * 3_600_000, newer)
  writeOff(place)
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
  stub.release()
  await waitFor('the answer to be kept', () => recordOf(place).latest === newest)
  assert.equal(stub.hits, 1, 'off and on again while the request is out sent no second one: exactly one request')
  assert.deepEqual((await board.model()).model.update, { latest: newest })
})

test('a settings file that is not a plain JSON object counts as off and is left as it was (#1819)', async () => {
  const stub = await registry('ok')
  const kinds = [
    ['a folder', place => { mkdirSync(place.settings); writeFileSync(join(place.settings, 'keep.txt'), 'kept\n') }],
    ['an array', place => writeFileSync(place.settings, '[]\n')],
    ['text that does not parse', place => writeFileSync(place.settings, '{"versionCheck":')],
  ]
  for (const [kind, make] of kinds) {
    const place = homeFor()
    make(place)
    const before = statSync(place.settings).isDirectory() ? readdirSync(place.settings) : readFileSync(place.settings, 'utf8')
    const board = await startBoard(place)
    await twoPasses(place)
    assert.equal(existsSync(place.record), false, `${kind}: no record`)
    assert.equal((await board.model()).model.update, undefined)
    const pressed = await board.call('/api/version-check/switch', { enabled: true }, await openPage(board))
    assert.equal(pressed.status, 409, `${kind}: the press cannot save`)
    assert.equal(pressed.body.note, EN.versionSwitchFailed)
    assert.deepEqual(statSync(place.settings).isDirectory() ? readdirSync(place.settings) : readFileSync(place.settings, 'utf8'), before, `${kind}: left as it was`)
  }
  // A link to a plain file, where this account may make one.
  const linked = homeFor()
  const target = join(linked.root, 'settings-target.json')
  writeFileSync(target, '{}\n')
  let isLinked = true
  try { symlinkSync(target, linked.settings, 'file') } catch { isLinked = false }
  if (isLinked) {
    const board = await startBoard(linked)
    await twoPasses(linked)
    assert.equal(existsSync(linked.record), false, 'a linked settings file counts as off')
    assert.equal((await board.call('/api/version-check/switch', { enabled: true }, await openPage(board))).status, 409)
    assert.equal(readFileSync(target, 'utf8'), '{}\n', 'nothing is written through the link')
  }
  await control()
  assert.equal(stub.hits, 1, 'only the control home asked')
})

test('the off choice lives in the board\'s settings file and survives a new runtime folder (#1819)', async () => {
  const stub = await registry('ok')
  const place = homeFor()
  writeFileSync(place.settings, '{"lang":"en","versionCheck":false}\n')
  // The same data folder, another folder for the address file, as after a logout that cleared the runtime folder.
  const folder = join(place.root, 'run-2')
  mkdirSync(folder, { mode: 0o700 })
  const file = join(folder, basename(place.file))
  const moved = { ...place, folder, file, record: file.replace(/\.json$/, '-version-check.json') }
  const board = await startBoard(moved)
  assert.equal((await board.model()).model.update, undefined)
  await control()
  assert.equal(stub.hits, 1, 'only the control home asked')
  assert.equal(existsSync(moved.record), false)
  assert.deepEqual(readdirSync(moved.folder).filter(name => name.includes('version-check')), [], 'nothing of the check is written there')
  // The terminal board reads the same choice: a good newer record shows no line while it is off.
  writeRecord(place, Date.now(), newer)
  assert.equal(terminalBoard(place).includes(COMMAND), false, 'the terminal board prints no line while the choice is off')
  // The switch writes the settings file and keeps what else is in it.
  const headers = await openPage(board)
  assert.equal((await board.call('/api/version-check/switch', { enabled: true }, headers)).body.isOff, false)
  assert.deepEqual(settingsOf(place), { lang: 'en', versionCheck: true })
  assert.equal(terminalBoard(place).includes(COMMAND), true, 'on again: the kept line shows')
})

test('a record path that is a link or folder makes no request and no line (#1819)', async () => {
  const stub = await registry('ok')
  const place = homeFor()
  mkdirSync(place.record)
  const board = await startBoard(place)
  await twoPasses(place)
  const answer = await board.model()
  assert.equal(answer.model.update, undefined)
  assert.equal((answer.model.health ?? []).some(line => line.includes(COMMAND)), false)
  assert.equal(readdirOf(place.record), 0, 'nothing is written into it')
  const linked = homeFor()
  const target = join(linked.root, 'target.json')
  writeFileSync(target, `${JSON.stringify({ checkedAt: new Date().toISOString(), latest: newer })}\n`)
  let isLinked = true
  try { symlinkSync(target, linked.record) } catch { isLinked = false }
  if (isLinked) {
    const linkedBoard = await startBoard(linked)
    await twoPasses(linked)
    const shown = await linkedBoard.model()
    assert.equal(shown.model.update, undefined, 'a record read through a link shows no line')
    assert.equal((shown.model.health ?? []).some(line => line.includes(COMMAND)), false)
    assert.equal(JSON.parse(readFileSync(target, 'utf8')).latest, newer, 'nothing is written through the link')
  }
  await control()
  assert.equal(stub.hits, 1, 'only the control home asked')
})

test('a record, a settings file or a claim name that cannot be read or used makes no request and changes nothing (#1819)', async t => {
  const stub = await registry('ok')
  const at = Date.now()
  const old = at - 25 * 3_600_000
  const pageLines = async board => ((await board.model()).model.health ?? []).filter(line => line.includes(COMMAND))
  const terminalLines = place => terminalBoard(place).split('\n').filter(line => line.includes(COMMAND))
  // 1: the record cannot be read, and holds a newer version a day old: no request, the bytes stay, no line anywhere.
  const record = homeFor()
  writeRecord(record, old, newer)
  const recordBytes = readFileSync(record.record)
  const undoRecord = makeUnreadable(record.record)
  if (undoRecord === null) { t.skip('this account cannot make a file unreadable'); return }
  try {
    const board = await startBoard(record)
    await twoPasses(record)
    assert.deepEqual(await pageLines(board), [], 'no line on the page')
    assert.deepEqual(terminalLines(record), [], 'no line in the terminal')
  } finally { undoRecord() }
  assert.ok(readFileSync(record.record).equals(recordBytes), 'the record keeps its bytes')
  assert.equal(stub.hits, 0, 'an unreadable record is not a missing one')
  // 2: the settings file cannot be read: that reads as off, and the press says it could not save.
  const settings = homeFor()
  writeFileSync(settings.settings, '{"lang":"en"}\n')
  const settingsBytes = readFileSync(settings.settings)
  const undoSettings = makeUnreadable(settings.settings)
  assert.ok(undoSettings, 'the same account can make this one unreadable too')
  try {
    const board = await startBoard(settings)
    await twoPasses(settings)
    const pressed = await board.call('/api/version-check/switch', { enabled: true }, await openPage(board))
    assert.equal(pressed.status, 409)
    assert.equal(pressed.body.note, EN.versionSwitchFailed)
  } finally { undoSettings() }
  assert.ok(readFileSync(settings.settings).equals(settingsBytes), 'the settings file keeps its bytes')
  assert.equal(stub.hits, 0, 'an unreadable settings file reads as off')
  assert.equal(existsSync(settings.record), false)
  // 3: this minute's claim name is a folder or a link, beside a valid newer record a day old: another server counts as asking.
  for (const kind of ['folder', 'link']) {
    const claimed = homeFor()
    writeRecord(claimed, old, newer)
    const name = claimed.at(`-version-check.${Math.floor(at / 60_000)}.claim`)
    if (kind === 'folder') mkdirSync(name)
    else {
      const target = join(claimed.root, 'claim-target')
      mkdirSync(target)
      try { symlinkSync(target, name, 'junction') } catch { continue }
    }
    const board = await startBoard(claimed, { now: () => at })
    await pass(claimed, () => at)
    assert.equal(stub.hits, 0, `a claim name that is a ${kind}: no request`)
    assert.deepEqual(recordOf(claimed), { checkedAt: new Date(old).toISOString(), latest: newer }, `a claim name that is a ${kind}: the record is untouched`)
    assert.deepEqual((await board.model()).model.update, { latest: newer }, `a claim name that is a ${kind}: the record's own line shows`)
    assert.equal(existsSync(name), true, `a claim name that is a ${kind} stays`)
  }
  await control()
  assert.equal(stub.hits, 1, 'only the control home asked')
})

test('the hourly timer makes the day\'s check (#1819)', async () => {
  const stub = await registry('ok')
  const timed = homeFor()
  writeRecord(timed, Date.now() - 3_600_000, lower)
  const board = await startBoard(timed, { ms: 50 })
  await pause(150)
  assert.equal(stub.hits, 0, 'a fresh record: the passes ask nothing')
  // Rewritten as 25 hours old, only the timer can make the request that follows.
  writeRecord(timed, Date.now() - 25 * 3_600_000, lower)
  try {
    await waitFor('the timer\'s request', () => stub.hits === 1)
    await waitFor('the answer', () => recordOf(timed).latest === newer)
  } finally { await board.close() }
})

test('a home that cannot read its record asks at no pass of the timer (#1819)', async t => {
  const stub = await registry('ok')
  const blocked = homeFor()
  writeRecord(blocked, Date.now() - 25 * 3_600_000, newer)
  const undo = makeUnreadable(blocked.record)
  if (undo === null) { t.skip('this account cannot make a file unreadable'); return }
  const boards = []
  try {
    boards.push(await startBoard(blocked, { ms: 50 }))
    // A home whose timer does make a request, over the same ticks.
    const timed = homeFor()
    writeRecord(timed, Date.now() - 3_600_000, lower)
    boards.push(await startBoard(timed, { ms: 50 }))
    writeRecord(timed, Date.now() - 25 * 3_600_000, lower)
    await waitFor('the timer\'s request', () => stub.hits >= 1)
    await waitFor('the answer', () => recordOf(timed).latest === newer)
    assert.equal(stub.hits, 1, 'the unreadable home sent nothing over the same ticks')
  } finally {
    for (const board of boards) await board.close()
    undo()
  }
})

test('a failed request after a newer latest keeps the line and spends the day (#1819)', async () => {
  // The stand-in holds the request. The page's first board answer comes while it is still held, and the time is counted from
  // before the server starts, so a start that waited on the registry would show.
  const held = await registry('hold')
  const waiting = homeFor()
  writeRecord(waiting, Date.now() - DAY_MS - 3_600_000, newer)
  const begun = Date.now()
  const waitingBoard = await startBoard(waiting, { page: false })
  assert.equal((await waitingBoard.call('/api/board', undefined, PAGE)).status, 200)
  await waitFor('the held request', () => held.hits === 1)
  assert.ok(Date.now() - begun < 1_500, `the first board answer came ${Date.now() - begun} ms after the start`)
  assert.equal(held.held.length, 1, 'the request is still held when the page has its answer')
  held.release()
  for (const mode of ['hang', 'fail', 'junk']) {
    const stub = await registry(mode)
    const place = homeFor()
    const earlier = Date.now() - DAY_MS - 3_600_000
    writeRecord(place, earlier, newer)
    const board = await startBoard(place, { page: false })
    const before = Date.now()
    assert.equal((await board.call('/api/board', undefined, PAGE)).status, 200)
    assert.ok(Date.now() - before < 1_500, `${mode}: the first board answer took ${Date.now() - before} ms`)
    await waitFor('the new check time', () => recordOf(place).checkedAt !== new Date(earlier).toISOString(), 2_500)
    await waitFor('the claim to go', () => claimsOf(place).length === 0, 3_000)
    // The limit is on the request (2 s), so its time runs from when the registry got it: the files the board
    // makes before it (the claim of the day's check took up to 0.5 s on a Windows runner) are not in it (#2718).
    const took = Date.now() - stub.askedAt
    assert.equal(stub.hits, 1)
    assert.ok(took < 2_700, `${mode}: the check ended ${took} ms after its request, which left ${stub.askedAt - before} ms after the page asked`)
    assert.equal(recordOf(place).latest, newer, `${mode}: the earlier latest stays`)
    assert.deepEqual((await board.model()).model.update, { latest: newer })
    const second = await startBoard(place)
    await second.model()
    await control()
    assert.equal(stub.hits, 2, `${mode}: no second request for a day (the control home sent the other)`)
  }
})

test('a registry that redirects is not followed, and a refused answer is closed (#1819)', async () => {
  const second = await registry('ok')
  const redirecting = await registry('redirect')
  redirecting.second = second
  const place = homeFor()
  await startBoard(place)
  await waitFor('the redirecting registry to be asked', () => redirecting.hits === 1)
  await waitFor('the claim to go', () => claimsOf(place).length === 0)
  // A followed redirect reaches the second address within milliseconds of the first request.
  await pause(300)
  assert.equal(second.hits, 0, 'the second address got no request')
  assert.equal(existsSync(place.record) ? recordOf(place).latest : undefined, undefined, 'nothing is kept from a redirect')
  const failing = await registry('fail')
  const other = homeFor()
  await startBoard(other)
  await waitFor('the failing registry to be asked', () => failing.hits === 1)
  await waitFor('its connection to be closed', () => failing.closed === 1, 1_000)
  assert.equal(recordOf(other).latest, undefined)
})

test('the terminal\'s route refresh starts no check; a page\'s read does (#1819)', async () => {
  const stub = await registry('ok')
  const place = homeFor()
  const board = await startBoard(place, { page: false })
  // The terminal board's forwarding hint reads the board with the token only; a page names itself in `x-board-page`.
  assert.equal((await board.call('/api/board')).status, 200)
  await control()
  assert.equal(stub.hits, 1, 'only the control home asked')
  assert.equal(existsSync(place.record), false)
  assert.equal((await board.call('/api/version-check/switch', { enabled: true }, await openPage(board))).status, 200)
  await pause(300)
  assert.equal(stub.hits, 1, 'pressing the switch on before any page has read the board starts nothing')
  assert.equal(existsSync(place.record), false)
  assert.equal((await board.call('/api/board', undefined, PAGE)).status, 200)
  await waitFor('the request', () => stub.hits === 2)
  await waitFor('the record', () => existsSync(place.record) && recordOf(place).latest === newer)
})

test('an unreadable record over 4,096 bytes is left alone (#1819)', async t => {
  const stub = await registry('ok')
  const place = homeFor()
  writeFileSync(place.record, `${JSON.stringify({ checkedAt: new Date(Date.now() - 25 * 3_600_000).toISOString(), latest: newer })}${' '.repeat(5_000)}\n`)
  const bytes = readFileSync(place.record)
  const undo = makeUnreadable(place.record)
  if (undo === null) { t.skip('this account cannot make a file unreadable'); return }
  try {
    const board = await startBoard(place)
    await twoPasses(place)
    assert.deepEqual(((await board.model()).model.health ?? []).filter(line => line.includes(COMMAND)), [], 'no line on the page')
    assert.deepEqual(terminalBoard(place).split('\n').filter(line => line.includes(COMMAND)), [], 'no line in the terminal')
  } finally { undo() }
  assert.equal(statSync(place.record).size, bytes.length, 'the record keeps its size')
  assert.ok(readFileSync(place.record).equals(bytes), 'the record keeps its bytes')
  await control()
  assert.equal(stub.hits, 1, 'only the control home asked')
})

test('a blank settings file counts as off, and the switch refuses to write over it (#1819)', async () => {
  const stub = await registry('ok')
  const place = homeFor()
  writeFileSync(place.settings, ' \n')
  const board = await startBoard(place)
  await twoPasses(place)
  assert.equal(existsSync(place.record), false)
  assert.equal((await board.model()).model.update, undefined)
  const pressed = await board.call('/api/version-check/switch', { enabled: true }, await openPage(board))
  assert.equal(pressed.status, 409)
  assert.equal(pressed.body.note, EN.versionSwitchFailed)
  assert.equal(readFileSync(place.settings, 'utf8'), ' \n', 'the blank file keeps its bytes')
  await control()
  assert.equal(stub.hits, 1, 'only the control home asked')
})

test('an off choice saved while the claim is taken sends nothing (#1819)', async () => {
  const stub = await registry('ok')
  const place = homeFor()
  const { checkVersion } = await versionCheck()
  // The first look finds the switch on; the next, just before the day is spent, finds the choice another server saved.
  let looks = 0
  await checkVersion(place.file, Date.now, () => ++looks > 1)
  assert.ok(looks > 1, 'the choice was read again')
  assert.equal(stub.hits, 0)
  assert.equal(existsSync(place.record), false, 'the day is not spent')
  assert.deepEqual(claimsOf(place), [], 'no claim is left')
  await control()
  assert.equal(stub.hits, 1, 'only the control home asked')
})

test('the switch says a lock was left (#1819)', async () => {
  await registry('ok')
  const place = homeFor()
  writeOff(place)
  const board = await startBoard(place)
  const headers = await openPage(board)
  const lock = `${place.settings}.agent-board.lock`
  const unlink = fs.unlinkSync
  const denied = mock.method(fs, 'unlinkSync', (name, ...rest) => {
    if (String(name).endsWith('.agent-board.lock')) throw Object.assign(new Error('synthetic denied unlink'), { code: 'EACCES' })
    return unlink(name, ...rest)
  })
  let pressed
  try { syncBuiltinESMExports(); pressed = await board.call('/api/version-check/switch', { enabled: true }, headers) } finally { denied.mock.restore(); syncBuiltinESMExports() }
  try {
    assert.equal(pressed.status, 200, JSON.stringify(pressed.body))
    assert.equal(pressed.body.isOff, false, 'the choice was saved')
    assert.ok(pressed.body.note.includes(basename(lock)), pressed.body.note)
    assert.equal(pressed.body.lockLeft, true)
    assert.equal(existsSync(lock), true)
  } finally { rmSync(lock, { force: true }) }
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

// The page server keeps the switch and the line in memory so an idle poll reads no file for them (L4 D24); these three
// are the ways the files change under it, and each shows on the page without waiting for the next hourly pass.
test('a record another server writes is read again, so its stop takes the line away (#1819)', async () => {
  const stub = await registry('ok')
  const place = homeFor()
  writeRecord(place, Date.now(), newer)
  const board = await startBoard(place)
  assert.deepEqual((await board.model()).model.update, { latest: newer })
  // Another server on this computer saves npm's new answer: a version lower than the one installed, a stop.
  writeRecord(place, Date.now(), lower)
  let update = { latest: newer }
  for (const until = Date.now() + 12_000; Date.now() < until && update !== undefined;) {
    await pause(100)
    update = (await board.model()).model.update
  }
  assert.equal(update, undefined, 'the line goes without waiting for the next hourly pass')
  assert.equal(stub.hits, 0, 'the record was fresh, so nothing asked npm')
})

test('a language saved over a blank settings file shows the version check on at once (#1819)', async () => {
  const stub = await registry('ok')
  const place = homeFor()
  writeFileSync(place.settings, ' \n')
  const board = await startBoard(place, { check: false })
  assert.equal((await board.model()).versionCheck.isOff, true, 'a blank settings file counts as off')
  const saved = await board.call('/api/language', { lang: 'en' }, await openPage(board))
  assert.equal(saved.status, 200)
  assert.deepEqual(settingsOf(place), { lang: 'en' }, 'the file is now an object with no versionCheck: on')
  assert.equal((await board.model()).versionCheck.isOff, false, 'the page reads the file again after the save')
  assert.equal(stub.hits, 0)
})

test('a press whose save fails after the file was written shows the switch as the file reads (#1819)', async () => {
  const stub = await registry('ok')
  const place = homeFor()
  writeOff(place)
  // The new file is in place, then the check read after it fails, as an outside fault can make it.
  const setVersionCheck = isOn => { saveSettingsAt(place, { versionCheck: isOn }, true); throw new Error('the read after the write failed') }
  const board = await startBoard(place, { check: false, options: { setVersionCheck } })
  assert.equal((await board.model()).versionCheck.isOff, true)
  const pressed = await board.call('/api/version-check/switch', { enabled: true }, await openPage(board))
  assert.equal(pressed.status, 409)
  assert.equal(pressed.body.note, EN.versionSwitchFailed)
  assert.equal(settingsOf(place).versionCheck, true, 'the file was written')
  assert.equal((await board.model()).versionCheck.isOff, false, 'the page reads the file again, not the switch it showed')
  assert.equal(stub.hits, 0)
})

test('the version-check switch names a stale settings lock as the language switch does (#2632)', async () => {
  const place = homeFor()
  writeOff(place)
  const lock = `${place.settings}.agent-board.lock`
  // The board script words a file error; this one says whatever it was handed, so an error the switch passes on is seen.
  const failure = error => error?.code === 'SETTINGS_LOCKED' ? EN.settingsLocked(lock) : 'some other file error'
  const board = await startBoard(place, { check: false, options: { failure } })
  const headers = await openPage(board)
  writeFileSync(lock, 'synthetic held lock\n')
  const [language, version] = [await board.call('/api/language', { lang: 'en' }, headers), await board.call('/api/version-check/switch', { enabled: true }, headers)]
  assert.deepEqual([language.status, language.body.note], [409, EN.settingsLocked(lock)])
  assert.deepEqual([version.status, version.body.note], [409, EN.settingsLocked(lock)])
  assert.deepEqual(settingsOf(place), { versionCheck: false }, 'nothing was saved')
  assert.equal(readFileSync(lock, 'utf8'), 'synthetic held lock\n', 'the lock is left as it was')
  // Any other failure keeps its own words, which name the version check.
  const refused = Object.assign(new Error('synthetic refusal'), { code: 'EACCES' })
  const other = await startBoard(homeFor(), { check: false, options: { failure, setVersionCheck: () => { throw refused } } })
  const pressed = await other.call('/api/version-check/switch', { enabled: false }, await openPage(other))
  assert.deepEqual([pressed.status, pressed.body.note], [409, EN.versionSwitchFailed])
})

test('the terminal board reads a whole record while a server writes it (#1819)', async () => {
  // The terminal boards ask a stub of their own and the writer asks another (registry() points the environment at the newest, which
  // the in-process writer reads), so a request to the terminals' stub can only be a terminal board asking npm.
  const terminalStub = await registry('ok')
  const stub = await registry('ok')
  const asked = { npm_config_registry: terminalStub.url }
  const place = homeFor()
  const { checkVersion } = await versionCheck()
  const [major] = boardVersion.split('.').map(Number)
  const versions = [`${major + 1}.0.0`, `${major + 2}.0.0`]
  // The whole line the terminal prints for each version, from a record that is not being written.
  const lineFor = version => {
    writeRecord(place, Date.now(), version)
    const line = terminalBoard(place, asked).split('\n').find(one => one.includes(COMMAND))
    assert.ok(line?.includes(version), `the line for ${version}`)
    return line
  }
  const lines = versions.map(lineFor)
  assert.notEqual(lines[0], lines[1])
  // A record is there from the start, so a read that finds no line is a read that went wrong. The writer then replaces it,
  // each time a day and more later and with the other version, until every terminal board (started with `spawn`, so this
  // process goes on serving the stand-in) has read it: a reader that starts late on a busy computer still reads while the
  // record changes. The clock starts far enough back that no record it writes is later than now.
  const clock = Date.now() - 3000 * DAY_MS
  writeRecord(place, clock, versions[0])
  let isWriting = true
  let rounds = 0
  const counts = []
  const writer = (async () => {
    for (; rounds < 1000 && isWriting; rounds += 1) {
      stub.version = versions[(rounds + 1) % 2]
      const hits = stub.hits, at = clock + (rounds + 1) * 2 * DAY_MS
      await checkVersion(place.file, () => at)
      counts.push([stub.hits - hits, Date.parse(recordOf(place).checkedAt) === at ? 1 : 0])
      await pause(40)
    }
  })()
  const seen = []
  const reader = async () => {
    // At least 4 reads, then on until both lines were seen (at most 40): a write round that skips (below) must not hide one.
    for (let read = 0; read < 4 || (read < 40 && !lines.every(line => seen.some(found => found[0] === line))); read += 1) {
      const output = await terminalBoardAsync(place, asked)
      seen.push(output.split('\n').filter(one => one.includes(COMMAND)))
    }
  }
  const results = await Promise.allSettled([reader(), reader(), reader()])
  isWriting = false
  await writer
  for (const result of results) if (result.status === 'rejected') throw result.reason
  assert.ok(seen.length >= 9, `${seen.length} reads`)
  for (const found of seen) assert.ok(found.length === 1 && lines.includes(found[0]), `a read with no whole line or with two: ${JSON.stringify(found)}`)
  for (const line of lines) assert.ok(seen.some(found => found[0] === line), `a read of ${line} was seen`)
  assert.ok(rounds >= 3, `${rounds} writes`)
  // Intended skip: on Windows a rename meeting an open record gets EPERM; the round records 0 requests and no new checkedAt.
  assert.equal(terminalStub.hits, 0, `${terminalStub.hits} requests from the terminal boards: they ask nothing`)
  for (const [got, want] of counts) assert.equal(got, want)
  assert.ok(stub.hits >= 1 && stub.hits * 2 >= rounds, `${stub.hits} requests for ${rounds} writes: the writer asks`)
  assert.equal((await terminalBoardAsync(place, asked)).includes(COMMAND), true)
  writeFileSync(place.record, '{"checkedAt": "2026-')
  assert.equal((await terminalBoardAsync(place, asked)).includes(COMMAND), false, 'a record that does not parse gives no line and no error')
  assert.equal(terminalStub.hits, 0, 'the terminal board asks nothing')
})

test('the version-check switch needs the page secret, saves the choice in the settings file, and refuses a non-boolean', async () => {
  await registry('ok', lower)
  const place = homeFor()
  const board = await startBoard(place)
  const bare = await board.call('/api/version-check/switch', { enabled: false }, { origin: board.origin, 'x-board-page': 'p-synthetic' })
  assert.equal(bare.status, 403)
  assert.equal(bare.body.note, EN.versionSwitchNoSecret)
  assert.equal(existsSync(place.settings), false, 'a page with no secret changes nothing')
  assert.equal((await board.call('/api/ping')).body.wantsKeyedPage, true, 'the next board command opens a keyed page')
  const headers = await openPage(board)
  assert.equal((await board.call('/api/version-check/switch', { enabled: 'no' }, headers)).status, 400)
  const off = await board.call('/api/version-check/switch', { enabled: false }, headers)
  assert.equal(off.status, 200)
  assert.equal(off.body.isOff, true)
  assert.equal(settingsOf(place)?.versionCheck, false)
  assert.equal((await board.call('/api/board', undefined, headers)).body.versionCheck.isOff, true)
  const on = await board.call('/api/version-check/switch', { enabled: true }, headers)
  assert.equal(on.body.isOff, false)
  assert.equal(settingsOf(place)?.versionCheck, true)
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
  assert.equal(existsSync(place.settings), false)
})

test('the Settings page draws the switch for the computer only', async () => {
  const { settingsPanel } = await import('../hooks/page-settings.ts')
  assert.match(settingsPanel(EN, 'en'), /<section class="settings-row" id="settings-version-check">.*<button type="button" class="settings-switch" id="settings-version-check-toggle" role="switch" aria-checked="true"/)
  assert.equal(settingsPanel(EN, 'en', true).includes('settings-version-check'), false)
})

test('a home that only ran the terminal board shows no line and makes no request', async () => {
  const stub = await registry('ok')
  const place = homeFor()
  assert.equal((await terminalBoardAsync(place)).includes(COMMAND), false)
  await pause(300)
  assert.equal(stub.hits, 0, 'the terminal board asked nothing')
  assert.equal(existsSync(place.record), false)
  writeRecord(place, Date.now(), newer)
  const shown = terminalBoard(place)
  assert.ok(shown.includes(newer) && shown.includes(COMMAND), shown)
  writeOff(place)
  assert.equal(terminalBoard(place).includes(COMMAND), false, 'with the switch off the line goes')
  assert.equal(stub.hits, 0)
})
