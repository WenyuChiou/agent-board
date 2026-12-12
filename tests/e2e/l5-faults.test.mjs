import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { EN } from '../../hooks/strings-en.ts'
import { SURFACE_IDS } from '../../hooks/messaging.ts'
import { STALE_MS } from '../../hooks/parse.ts'
import { makeWorld } from './lib/world.mjs'
import { observeHookRecovery } from './lib/recovery-observation.mjs'
import { seenWithin } from './lib/expect.mjs'
import { block, hook } from './lib/writers.mjs'
import { formatWriters, holdNextRename, keptHookEvents, lockFile, storageFault, tear } from './lib/faults.mjs'
import { json, openBoardView, pageDom, run, serve } from './lib/surfaces.mjs'
import { killServe, readStore } from './lib/hub-wire.mjs'

const journalText = world => world.files().filter(name => /^progress-journal-.*\.md$/.test(name)).map(name => world.read(name)).join('\n')
const journalName = world => {
  const day = new Date(world.now)
  return `progress-journal-${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}.md`
}
const stamp = at => {
  const day = new Date(at)
  const two = value => String(value).padStart(2, '0')
  return `${day.getFullYear()}-${two(day.getMonth() + 1)}-${two(day.getDate())} ${two(day.getHours())}:${two(day.getMinutes())}`
}
const descendants = node => [node, ...node.childNodes.flatMap(descendants)]
// The whole reason, wrapped under the pressed card and never cut.
const resultUnderCard = (frame, note) => {
  const lines = frame.split('\n')
  const card = lines.findIndex(line => line.includes('First card'))
  assert.ok(card >= 0, frame)
  const under = []
  for (const line of lines.slice(card + 1)) {
    if (!line.startsWith('    ') || under.join(' ') === note) break
    under.push(line.trim())
  }
  assert.equal(under.join(' '), note, frame)
  assert.ok(!under.some(line => line.includes('…')), frame)
}
const unsaved = EN.boardSaveFailed(EN.fileProgress, EN.storageReadOnly)
// progress.md cannot be replaced, the way a read-only file refuses it on Windows; the journal
// beside it can still be written.
const readOnlyProgress = world => storageFault(world, { code: 'EPERM' }).enable('write')

test('L5 read-only file: a failed tick writes no journal line and shows a one-line reason', async () => {
  const world = makeWorld()
  try {
    const step = 'Review every route in the synthetic deployment report'
    const source = `## Demo\n### First card\n- [ ] ${step}\n`
    world.write('progress.md', source)
    readOnlyProgress(world)
    const terminal = await run(world, ['--keys', 'x'])
    assert.notEqual(terminal.status, 0, terminal.stderr)
    assert.equal(terminal.signal, null)
    assert.equal(terminal.stderr.trim(), unsaved)
    resultUnderCard(terminal.stdout, unsaved)
    assert.equal(world.read('progress.md'), source)
    assert.ok(!journalText(world).includes(step))

    const server = await serve.start(world)
    const model = (await server.get('/api/board')).json().model
    let response
    const page = await pageDom((await server.get(new URL(server.url).pathname + new URL(server.url).search)).body, model, async request => {
      response = await server.post(request.path, request.body)
      return { ok: response.status < 400, json: async () => response.json() }
    })
    openBoardView(page, 'all', EN.pgOthers)
    const card = page.cards().find(one => one.textContent.includes('First card'))
    assert.ok(card, page.text())
    // The row's Done button names this long step by its first words (#463); the whole step is its title, the row lists it and the press sends it.
    // Each step in the open row has its own Done button too, named by the whole step; this is the row's one.
    const button = page.buttons(card).find(one => one.textContent.startsWith('Done: ') && one.title === step && (one.className || '').split(' ').includes('primary'))
    assert.ok(button?.textContent.endsWith('…'), card.textContent)
    assert.ok(button, card.textContent)
    assert.ok(card.textContent.includes(step), card.textContent)
    // A person opens the row before pressing what is inside it.
    assert.ok(page.reveal(button), 'The tick button must be reachable')
    button.click()
    await page.flush()
    assert.equal(page.requests.at(-1).body.text, step)
    assert.equal(response.status, 409)
    const result = descendants(card).find(one => one.className?.split(' ').includes('press-result'))
    assert.equal(result?.textContent, unsaved)
    assert.equal(world.read('progress.md'), source)
    assert.ok(!journalText(world).includes(step))
  } finally { await world.close() }
})

test('L5 read-only file: a failed confirm-done writes no journal line', async () => {
  const world = makeWorld()
  try {
    // The same step twice gives the same journal line twice: both are taken back.
    const steps = ['Review the synthetic route report', 'Review the synthetic route report', 'Check the synthetic deployment plan']
    const source = `## Demo\n### First card\n${steps.map(step => `- [ ] ${step}`).join('\n')}\n`
    world.write('progress.md', source)
    readOnlyProgress(world)
    const terminal = await run(world, ['--keys', 'd'])
    assert.notEqual(terminal.status, 0, terminal.stderr)
    assert.equal(terminal.signal, null)
    assert.equal(terminal.stderr.trim(), unsaved)
    resultUnderCard(terminal.stdout, unsaved)
    assert.equal(world.read('progress.md'), source)
    for (const step of steps) assert.ok(!journalText(world).includes(step))
  } finally { await world.close() }
})

test('L5 read-only file: a failed tick keeps the journal lines that were there before or written meanwhile', async () => {
  const world = makeWorld()
  try {
    const step = 'Review the synthetic gateway routes'
    const source = `## Demo\n### First card\n- [ ] ${step}\n`
    world.write('progress.md', source)
    // A CRLF line inside, so a rewrite that normalised the lines it keeps would show.
    const before = '# Work log\r\n- 2026-10-01 09:00 · Demo · Earlier card · Earlier synthetic work\n'
    const meanwhile = '- 2026-10-01 09:05 · Docs · Other card · Another writer finished a synthetic report\r\n'
    const journal = world.write(journalName(world), before)
    // Another writer adds a line between this tick's journal write and its refused board write.
    const preload = world.write('meanwhile-fault.cjs', `const fs = require('node:fs')
const { resolve } = require('node:path')
const { syncBuiltinESMExports } = require('node:module')
const target = ${JSON.stringify(world.path)}
const rename = fs.renameSync
let isFirst = true
fs.renameSync = (from, to, ...args) => {
  if (resolve(String(to)) !== resolve(target)) return rename(from, to, ...args)
  if (isFirst) { isFirst = false; fs.appendFileSync(${JSON.stringify(journal)}, ${JSON.stringify(meanwhile)}) }
  throw Object.assign(new Error('synthetic read-only progress file'), { code: 'EPERM' })
}
syncBuiltinESMExports()
`)
    world.env.NODE_OPTIONS += ` --require=${JSON.stringify(preload)}`
    const terminal = await run(world, ['--keys', 'x'])
    assert.notEqual(terminal.status, 0, terminal.stderr)
    assert.equal(terminal.stderr.trim(), unsaved)
    assert.equal(world.read('progress.md'), source)
    assert.equal(world.read(journalName(world)), before + meanwhile)
  } finally { await world.close() }
})

test('L5 read-only file: a failed tick whose line was already in the journal leaves the journal as it was', async () => {
  const world = makeWorld()
  try {
    const step = 'Review the synthetic gateway routes'
    const source = `## Demo\n### First card\n- [ ] ${step}\n`
    world.write('progress.md', source)
    // The line this tick would write, for this minute and the next, so a minute that turns
    // during the run still finds it there.
    // CRLF endings: an append would turn the last one into LF, so this passes only when the
    // tick found its line there and wrote nothing.
    const lines = [world.now, world.now + 60000].map(at => `- ${stamp(at)} · Demo · First card · ${step}`)
    const before = `# Work log\r\n${lines.join('\r\n')}\r\n`
    world.write(journalName(world), before)
    readOnlyProgress(world)
    const terminal = await run(world, ['--keys', 'x'])
    assert.notEqual(terminal.status, 0, terminal.stderr)
    assert.equal(terminal.stderr.trim(), unsaved)
    assert.equal(world.read('progress.md'), source)
    assert.equal(world.read(journalName(world)), before)
  } finally { await world.close() }
})

test('L5 locked file: a tick whose board write landed before the file was locked keeps its journal line', async () => {
  const world = makeWorld()
  try {
    const step = 'Review the synthetic gateway routes'
    world.write('progress.md', `## Demo\n### First card\n- [ ] ${step}\n`)
    // The board is replaced, then another program holds progress.md, so reading it back fails.
    const preload = world.write('landed-fault.cjs', `const fs = require('node:fs')
const { resolve } = require('node:path')
const { syncBuiltinESMExports } = require('node:module')
const target = ${JSON.stringify(world.path)}
const rename = fs.renameSync
const read = fs.readFileSync
let isHeld = false
fs.renameSync = (from, to, ...args) => {
  const result = rename(from, to, ...args)
  if (resolve(String(to)) === resolve(target)) isHeld = true
  return result
}
fs.readFileSync = (file, ...args) => {
  if (isHeld && resolve(String(file)) === resolve(target)) throw Object.assign(new Error('synthetic busy file'), { code: 'EBUSY' })
  return read(file, ...args)
}
syncBuiltinESMExports()
`)
    world.env.NODE_OPTIONS += ` --require=${JSON.stringify(preload)}`
    const terminal = await run(world, ['--keys', 'x'])
    assert.notEqual(terminal.status, 0, terminal.stderr)
    assert.ok(terminal.stderr.includes(EN.boardStorageFailed(EN.fileProgress, EN.storageBusy)), terminal.stderr)
    assert.ok(world.read('progress.md').includes(`- [x] ${step}`))
    assert.ok(journalText(world).includes(`First card · ${step}`))
  } finally { await world.close() }
})

test('L5 hub killed mid-delivery: the restarted --serve recovers the stale lock, the claimed message comes back uncertain, and nothing is delivered twice', { timeout: 40000 }, async () => {
  const world = makeWorld()
  try {
    // Leases and message ages use the real clock in both the test and the server, as in the messaging journeys.
    world.env.NODE_OPTIONS = world.env.NODE_OPTIONS.split(' ').filter(one => !one.includes('clock-preload')).join(' ')
    const messages = dirname(world.write('messages/.keep', ''))
    const lock = join(messages, 'server.lock')
    const call = async (server, action, body) => {
      const answer = await server.post(`/api/messages/${action}`, body)
      return { status: answer.status, body: answer.json() }
    }
    const receiver = { agent: 'codex', session: '00000001-2222-4333-8444-555555555555', surface: SURFACE_IDS.codexProxy, turn: 'turn-1' }
    block(world, { agent: receiver.agent, session: 'a1000001', resume: receiver.session, dir: world.root, title: 'Task', steps: ['- [~] Continue'] })
    const first = await serve.start(world, ['--messages-dir', messages])
    const before = (await call(first, 'register', receiver)).body
    assert.equal(before.contested, false)
    const id = 'AB-killed-mid-delivery'
    const queued = await call(first, 'send', { id, target: before.id, turn: receiver.turn, text: 'Review route /health?mode=ready' })
    assert.equal(queued.status, 200, JSON.stringify(queued.body))
    assert.equal(queued.body.status, 'queued')
    const claimed = (await call(first, 'poll', { connection: before.id, secret: before.secret, turn: receiver.turn })).body.messages
    assert.equal(claimed.length, 1)
    assert.equal(claimed[0].status, 'uncertain')
    const nonce = claimed[0].nonce
    assert.match(nonce, /^[0-9a-f]{6}$/)

    // Transport acceptance before the kill
    const accepted = await call(first, 'receipt', { connection: before.id, secret: before.secret, id, nonce, status: 'accepted' })
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body))
    block(world, { agent: receiver.agent, session: 'a1000001', resume: receiver.session, dir: world.root, state: 'waiting', title: 'Task', steps: ['- [?] Continue, OK?'] })

    // The hub dies before its receiver has answered; it cannot remove its lock.
    assert.equal(await killServe(first), true, 'The first hub was not ended')
    assert.equal(readFileSync(lock, 'utf8'), String(first.pid))

    const second = await serve.start(world, ['--messages-dir', messages])
    assert.notEqual(second.pid, first.pid)
    assert.equal(readFileSync(lock, 'utf8'), String(second.pid))
    const board = (await second.get('/api/board')).json()
    assert.deepEqual(board.messaging.connections, [])
    const restored = board.messaging.messages.find(one => one.id === id)
    assert.equal(restored?.status, 'accepted')
    assert.equal(restored.error, 'DISCONNECTED')
    assert.ok(!('nonce' in restored), 'The board shows the nonce')
    const pageText = await second.page()
    assert.ok(pageText.includes(EN.statusUnsure(EN.statusWhyDelivered)), `The page does not show the disconnected accepted line: ${pageText}`)

    // The receiver registers again as the same session. The message was bound to its old connection
    // and is not handed out again, however often it asks.
    const after = (await call(second, 'register', receiver)).body
    assert.equal(after.contested, false)
    for (let asks = 0; asks < 3; asks += 1) {
      const poll = await call(second, 'poll', { connection: after.id, secret: after.secret, turn: receiver.turn })
      assert.deepEqual(poll.body.messages, [])
    }
    // The nonce it was given before the kill still settles the message.
    const receipt = await call(second, 'receipt', { connection: after.id, secret: after.secret, id, nonce, status: 'acknowledged', reply: `ACK ${nonce}` })
    assert.equal(receipt.status, 200, JSON.stringify(receipt.body))
    const finished = (await second.get('/api/board')).json().messaging.messages.find(one => one.id === id)
    assert.equal(finished?.status, 'acknowledged')
    assert.equal(finished.text, '')
    const poll = await call(second, 'poll', { connection: after.id, secret: after.secret, turn: receiver.turn })
    assert.deepEqual(poll.body.messages, [])
    // The empty polls above show nothing unless a poll does hand a message out when one is there: the
    // killed message was open until now, and an open message keeps the receiver from being given another.
    // With it settled, a fresh message is the one thing the next poll returns.
    const fresh = 'AB-fresh-after-restart'
    const sent = await call(second, 'send', { id: fresh, target: after.id, turn: receiver.turn, text: 'Review route /ready?mode=fresh' })
    assert.equal(sent.status, 200, JSON.stringify(sent.body))
    const next = await call(second, 'poll', { connection: after.id, secret: after.secret, turn: receiver.turn })
    assert.deepEqual(next.body.messages.map(one => one.id), [fresh])
    const stored = readStore(messages)
    assert.equal(stored.length, 2)
    assert.equal(stored.find(one => one.id === id)?.claimed > 0, true)
    assert.equal(stored.find(one => one.id === fresh)?.claimed > 0, true)
  } finally { await world.close() }
})

// Step 3 of #222: more failures a person meets, each checked on what they would see or what stays on disk.
const occurrences = (text, part) => text.split(part).length - 1
// Why a hook run failed: stderr, else stdout. "The command line is too long" means a long %TEMP%:
// the generated hook command (the Antigravity cmd /c one is about 7.8 KB) then passes the 8191
// characters cmd.exe takes, so TEMP must stay under about 84 characters.
const whyFailed = result => {
  const said = result.stderr || result.stdout
  return /too long/i.test(said) ? `${said} (a long TEMP; keep it under about 84 characters)` : said
}

test('L5 torn tail: the terminal, JSON and page each warn once and still show every complete block', async () => {
  // Two ways a write is cut off: in the middle of a new block's start marker, and in the middle of
  // the end marker of the last block. The blocks before the cut are complete in both.
  const cutOff = EN.progressIncomplete(1)
  const shapes = [
    { name: 'cut start marker', complete: ['First complete card', 'Second complete card', 'Third complete card'], cut: world => world.write('progress.md', world.read('progress.md') + '<!-- auto session=b200') },
    { name: 'cut end marker', complete: ['First complete card', 'Second complete card'], cut: world => tear(world, 'progress.md', world.read('progress.md').lastIndexOf('<!-- /auto session=a1000003 -->') + '<!-- /auto sess'.length) },
  ]
  for (const shape of shapes) {
    const world = makeWorld()
    try {
      block(world, { session: 'a1000001', title: 'First complete card', steps: ['- [~] Check the synthetic routes'] })
      block(world, { session: 'a1000002', agent: 'antigravity', project: 'docs-site', state: 'waiting', title: 'Second complete card', steps: ['- [?] Publish the synthetic docs, OK?'] })
      block(world, { session: 'a1000003', agent: 'hermes', project: 'research-hub', title: 'Third complete card', steps: ['- [~] Summarise the synthetic notes'] })
      shape.cut(world)
      const server = await serve.start(world)
      await server.openView('all')
      const terminal = await run(world, ['--print'])
      assert.equal(terminal.status, 0, terminal.stderr)
      const screens = { terminal: terminal.stdout, json: JSON.stringify(await json(world)), page: await server.page() }
      for (const [surface, text] of Object.entries(screens)) {
        const label = `${shape.name} on ${surface}`
        // Once, and whole: a warning cut over two lines or shown twice does not count.
        assert.equal(occurrences(text, cutOff), 1, `${label}:\n${text}`)
        for (const title of shape.complete) {
          // A waiting session is a card of its question on the page, which does not name the task.
          const shown = surface === 'page' && title === 'Second complete card' ? 'Publish the synthetic docs, OK?' : title
          assert.ok(text.includes(shown), `${label} lost ${title}:\n${text}`)
        }
      }
      for (const surface of ['terminal']) assert.equal(screens[surface].split('\n').filter(line => line.trim() === cutOff).length, 1, surface)
      assert.equal((await server.get('/api/board')).json().model.warning, cutOff)
    } finally { await world.close() }
  }
})

test('L5 torn tail: an append by the Codex hook repairs the tail or reports why, never fails silently', async () => {
  const world = makeWorld()
  try {
    const fragments = () => world.files().filter(name => name.startsWith('progress.md.torn-'))
    const fragmentTexts = () => fragments().map(name => world.read(name).trim()).sort()
    const report = session => hook(world, 'codex', 'UserPromptSubmit', { session_id: session, prompt: 'Review the synthetic routes', cwd: world.root })
    // One complete block, as the file stood before the cut.
    const start = () => {
      world.write('progress.md', '')
      block(world, { session: 'a1000001', title: 'Complete card', steps: ['- [~] Check the synthetic routes'] })
      return world.read('progress.md')
    }
    const cutStart = '<!-- auto session=b200'
    const cutEnd = '<!-- /auto sess'

    // The cut is a start marker with nothing after it: the reporter sets it aside and writes on.
    let whole = start()
    world.write('progress.md', whole + cutStart)
    let result = await report('codex-torn-session-1')
    assert.equal(result.status, 0, result.stderr)
    let after = world.read('progress.md')
    assert.ok(after.startsWith(whole), 'the complete block keeps its bytes')
    assert.ok(!after.includes(cutStart), 'the cut marker is gone from the board')
    assert.equal(occurrences(after, 'resume=codex-torn-session-1 '), 1, 'the new report is written')
    assert.deepEqual(fragmentTexts(), [cutStart])
    assert.doesNotMatch((await run(world, ['--print'])).stdout, /cut-off marker/)

    // The cut is inside the end marker of an open block: the reporter writes the marker out in full.
    whole = start()
    tear(world, 'progress.md', whole.indexOf('<!-- /auto session=a1000001 -->') + cutEnd.length)
    result = await report('codex-torn-session-2')
    assert.equal(result.status, 0, result.stderr)
    after = world.read('progress.md')
    assert.ok(after.startsWith(whole), 'the end marker is whole again')
    assert.equal(occurrences(after, 'resume=codex-torn-session-2 '), 1, 'the new report is written')
    assert.deepEqual(fragmentTexts(), [cutEnd, cutStart].sort())
    assert.doesNotMatch((await run(world, ['--print'])).stdout, /cut-off marker/)

    // Text follows the cut: the reporter does not guess. It keeps every byte, adds its report
    // and the board goes on warning, so the damage stays in view.
    whole = start()
    const torn = whole + `${cutStart}\n### Keep\n- [ ] later synthetic task\n`
    world.write('progress.md', torn)
    const saved = fragments().length
    result = await report('codex-torn-session-3')
    assert.equal(result.status, 0, result.stderr)
    after = world.read('progress.md')
    assert.ok(after.startsWith(torn), 'every byte after the cut is kept')
    assert.equal(occurrences(after, 'resume=codex-torn-session-3 '), 1, 'the new report is written')
    assert.equal(fragments().length, saved, 'nothing is set aside when nothing is repaired')
    assert.match((await run(world, ['--print'])).stdout, /cut-off marker line/)

    // The repair cannot be written: a one-line error, a failing exit, the board as it was and no
    // fragment left behind.
    whole = start()
    world.write('progress.md', whole + cutStart)
    const unrepaired = world.read('progress.md')
    const kept = fragments()
    world.env.CODEX_THREAD_ID = 'codex-torn-session-4'
    storageFault(world, { code: 'EACCES' }).enable('write')
    result = await run(world, ['--codex-report'], { input: JSON.stringify({ project: 'api-gateway', title: 'Report onto a torn file', state: 'working', steps: ['- [~] Write the report'] }) })
    assert.notEqual(result.status, 0, 'a refused write must not look like success')
    assert.equal(result.stderr.trim().split('\n').length, 1, result.stderr)
    assert.match(result.stderr, /EACCES/)
    assert.equal(world.read('progress.md'), unrepaired)
    assert.deepEqual(fragments(), kept)
  } finally { await world.close() }
})

test('L5 locked file: the Codex hook keeps a locked Stop event, exits 0, and the next run applies it', async t => {
  const world = makeWorld()
  try {
    const session = 'codex-locked-session'
    const first = await hook(world, 'codex', 'UserPromptSubmit', { session_id: session, prompt: 'Review the synthetic routes', cwd: world.root })
    assert.equal(first.status, 0, whyFailed(first))
    const before = world.read('progress.md')
    const lock = await lockFile(world, 'progress.md')
    if (lock.skip) {
      t.skip(lock.skip)
      return
    }
    // The hook may not wait long: the budget is 3 s (Codex gives up on a Stop hook after 10 s). It returns quietly and keeps
    // the event for later instead of failing or writing half a file.
    const stopped = await hook(world, 'codex', 'Stop', { session_id: session, cwd: world.root })
    assert.equal(stopped.status, 0, whyFailed(stopped))
    assert.equal(stopped.stderr.trim(), '')
    // The locked run itself queued the event. The later run below only replays it.
    assert.ok(keptHookEvents(world).includes(session), 'the locked Stop event is kept for the next run')
    await lock.release()
    assert.equal(world.read('progress.md'), before, 'a locked run changes nothing')
    assert.deepEqual(world.files().filter(name => name.endsWith('.tmp')), [], 'no half-written temp file is left')
    // Any later run replays what was kept, oldest first, before its own event.
    const next = await hook(world, 'codex', 'UserPromptSubmit', { session_id: 'codex-locked-next-session', prompt: 'Review the synthetic metrics', cwd: world.root })
    assert.equal(next.status, 0, whyFailed(next))
    // Read the queue before the board: a recovery writes the board entry before unlinking
    // its pending file (scripts/codex-local.ts replay loop), so an event that is no longer
    // queued has already landed. Reading the board first could miss both if the transfer
    // lands between the two reads (#1747 round 1).
    const kept = keptHookEvents(world)
    const after = world.read('progress.md')
    assert.match(after, new RegExp(`state=waiting [^>]*resume=${session} `), 'the Stop event landed')
    // On a slow runner the next run spends its 3 s budget replaying the kept Stop event first,
    // so its own event stays in the pending queue instead of landing at once (#1738). Either way
    // it is not lost: it is written now, or kept for the next run, which is the hook's own
    // contract — the kept event lands on a later run, as the Stop event just did.
    assert.ok(occurrences(after, 'resume=codex-locked-next-session ') === 1 || kept.includes('codex-locked-next-session'), `the next run wrote its own event or kept it for a later run (kept: ${kept.join(', ') || 'none'})`)
  } finally { await world.close() }
})

// Eight hooks and four FORMAT.md writers contend for the same lock on every system.
// Windows repeats writes for a few seconds to cover the timing of the loss seen in #249;
// POSIX uses fewer, closer rounds to keep the concurrent leg short.
const RACE_WRITERS = ['f0000001', 'f0000002', 'f0000003', 'f0000004']
const RACE_HOOKS = Array.from({ length: 8 }, (_, index) => `codex-race-session-${index + 1}`)
// Returns what was lost or broken, and lets a setup failure (a broken install, a writer that never
// got ready, a driver timeout) throw.
const raceOnce = async isWindows => {
  const world = makeWorld()
  const problems = []
  try {
    const warmup = 'codex-race-warmup'
    const warmed = await hook(world, 'codex', 'UserPromptSubmit', { session_id: warmup, prompt: 'Warm up', cwd: world.root })
    assert.equal(warmed.status, 0, whyFailed(warmed))
    const rounds = isWindows ? 40 : 30
    // Test-only headroom lets a loaded CI machine schedule every competing writer.
    const overlap = { held: join(world.claudeDir, 'format-overlap-held'), release: join(world.claudeDir, 'format-overlap-release') }
    const overlapSeen = join(world.claudeDir, 'hook-overlap-seen')
    const hookReady = join(world.claudeDir, 'hook-overlap-ready')
    const writers = await formatWriters(world, RACE_WRITERS, { rounds, spacingMs: isWindows ? 75 : 25, lockWaitMs: 8000, overlap })
    const start = () => RACE_HOOKS.map(session => hook(world, 'codex', 'UserPromptSubmit', { session_id: session, prompt: 'Review the synthetic routes', cwd: world.root }))
    const preload = world.write('hook-overlap.cjs', `const fs = require('node:fs')
const { syncBuiltinESMExports } = require('node:module')
const open = fs.openSync
const lock = ${JSON.stringify(`${world.path}.agent-board-lock`)}
const isReporter = process.argv.includes('--hook-recovery-parent')
fs.openSync = (file, ...args) => {
  const isTarget = isReporter && String(file) === lock && args[0] === 'wx'
  if (isTarget && !fs.existsSync(${JSON.stringify(overlap.held)})) {
    fs.writeFileSync(${JSON.stringify(hookReady)}, 'hook at lock')
    const until = performance.now() + 8000
    while (!fs.existsSync(${JSON.stringify(overlap.held)})) {
      if (performance.now() >= until) throw new Error('no writer took the lock')
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
    }
  }
  try { return open(file, ...args) } catch (error) {
    if (isTarget && ['EEXIST', 'EPERM'].includes(error.code)) {
      try {
        const owner = JSON.parse(fs.readFileSync(lock, 'utf8'))
        if (String(owner.pid) === fs.readFileSync(${JSON.stringify(overlap.held)}, 'utf8')) fs.writeFileSync(${JSON.stringify(overlapSeen)}, 'hook contended with writer')
      } catch {}
    }
    throw error
  }
}
syncBuiltinESMExports()
`)
    const before = world.env.NODE_OPTIONS
    let hooks = []
    let settledHooks = Promise.resolve([])
    try {
      world.env.NODE_OPTIONS += ` --require=${JSON.stringify(preload)}`
      hooks = start()
      settledHooks = Promise.allSettled(hooks)
      await seenWithin(() => world.exists('hook-overlap-ready') ? 'ready' : '', text => text === 'ready', 8000)
      writers.go()
      await seenWithin(() => world.exists('hook-overlap-seen') ? 'seen' : '', text => text === 'seen', 8000)
    } catch (error) {
      writers.go()
      world.write('format-overlap-release', '')
      await settledHooks
      await writers.stop()
      throw error
    } finally {
      world.env.NODE_OPTIONS = before
      world.write('format-overlap-release', '')
    }
    const written = await writers.finished()
    const ran = await Promise.all(hooks)
    assert.ok(world.exists('hook-overlap-seen'), 'a foreground hook reporter contended with a FORMAT writer')
    // Recovery may finish between the separate reads of the board and pending files.
    // Observe the existing recovery bound without another foreground event.
    const sessions = [warmup, ...RACE_HOOKS]
    const observed = await observeHookRecovery({
      sessions,
      read: () => ({
        source: world.read('progress.md'),
        pending: keptHookEvents(world),
        files: readdirSync(world.root, { recursive: true }).map(String).filter(name => /pending|recovery|claim|\.lock|\.tmp|taken/.test(name)).sort(),
      }),
    })
    written.forEach((result, index) => {
      // The writer prints WRITER_READY first. What it says it could not do is the WRITE_FAILED line.
      const failure = result.stdout.split('\n').find(line => line.startsWith('WRITE_FAILED'))
      if (result.status !== 0 || !result.stdout.includes('WRITER_OK')) problems.push(`writer ${RACE_WRITERS[index]} failed: ${failure?.trim() || result.stderr.trim() || result.stdout.trim()}`)
      if (/\bLOST\b/.test(result.stdout)) problems.push(`writer ${RACE_WRITERS[index]} repaired a lost block: ${result.stdout.trim()}`)
    })
    ran.forEach((result, index) => {
      if (result.status !== 0) problems.push(`hook ${RACE_HOOKS[index]} exited ${result.status}: ${whyFailed(result).trim()}`)
    })
    const source = observed.source
    const kept = observed.pending
    for (const session of sessions) {
      const count = occurrences(source, `resume=${session} `)
      if (count === 0 && !kept.includes(session)) problems.push(`hook block lost: ${session}`)
      if (count > 1) problems.push(`hook block doubled: ${session}`)
    }
    for (const session of kept) problems.push(`hook event never applied: ${session} still waits in the pending folder after bounded autonomous recovery`)
    for (const session of RACE_WRITERS) {
      const count = occurrences(source, `<!-- auto session=${session} `)
      if (count === 0) problems.push(`writer block lost: ${session}`)
      if (count > 1) problems.push(`writer block doubled: ${session}`)
      const own = source.split(`<!-- auto session=${session} `)[1]?.split(`<!-- /auto session=${session} -->`)[0]
      if (!own?.split(/\r?\n/).includes(`- [~] Round ${rounds}`)) problems.push(`writer last round lost: ${session} expected Round ${rounds}`)
    }
    if (!observed.isSettled && problems.length === 0) problems.push('automatic recovery did not settle within its observation bound')
    if (problems.length) problems.push(`recovery observations: ${JSON.stringify(observed.snapshots)}`)
    return problems
  } finally { await world.close() }
}

// #249: under concurrent writes a writer that followed FORMAT.md could lose its block, and a hook
// could lose its block to a writer that renamed an older copy over it. Writers and hooks that take
// the native lock lose neither, so any problem fails the journey: a block lost or doubled, a writer
// whose last round is not the one in its block, or a writer that had to repair a lost block (LOST),
// which means something wrote without the lock. A rename refused by a program outside the board
// holding the file open is the next test.
test('L5 concurrent writers: 8 hooks and 4 FORMAT.md writers lose no block', async () => {
  const isWindows = process.platform === 'win32'
  // The loss on Windows depended on which process held the file at which moment, so one clean run
  // does not show it gone: up to three runs try to catch it, and a run that loses something ends
  // the loop at once.
  let problems = []
  for (let attempt = 1; attempt <= (isWindows ? 3 : 1) && problems.length === 0; attempt++) problems = await raceOnce(isWindows)
  assert.deepEqual(problems, [])
})

test('L5 FORMAT.md writer: a block whose rename is refused while another program holds the file still lands', { skip: process.platform !== 'win32' }, async t => {
  const world = makeWorld()
  try {
    world.write('progress.md', '## Synthetic rename\nManual text must survive\n')
    const holder = await holdNextRename(world)
    // Test-only headroom keeps CPU contention separate from the rename retry.
    const writers = await formatWriters(world, ['f2000001'], { lockWaitMs: 8000 })
    writers.go()
    const [result] = await writers.finished()
    assert.equal(result.status, 0, result.stderr || result.stdout)
    assert.match(result.stdout, /WRITER_OK after (?:EPERM|EACCES|EBUSY)(?:,|\r?$)/m)
    assert.doesNotMatch(result.stdout, /\bLOST\b/)
    const held = await holder.finished()
    assert.equal(held.status, 0, held.stderr)
    assert.match(held.stdout, /HOLDER_RELEASED/)
    const retry = holder.retry()
    assert.equal(retry.succeeded, retry.refused, 'the same temp file was renamed after the refusal, not a later outer write attempt')
    t.diagnostic(result.stdout.trim())
    assert.match(world.read('progress.md'), /Manual text must survive\n/)
    assert.match(world.read('progress.md'), /- \[~\] Round 1\n<!-- \/auto session=f2000001 -->/)
    assert.ok(!world.files().some(name => /\.agent-board-lock$|\.format-tmp$/.test(name)))
  } finally { await world.close() }
})

// pageDom (lib/surfaces.mjs) answers /api/board itself, so it cannot show a tab whose server has
// gone. This gives the shipped page script a fetch of its own, inside the script only and after its
// 'use strict': polls go to the real server as a POST the test forwards.
const reachableTab = source => source.replace("'use strict';", () => `'use strict';
  var send = fetch
  fetch = function (target, options) { return String(target).indexOf('/api/board') === 0 ? send('/api/poll', { method: 'POST', body: '{}' }) : send(target, options) }`)

test('L5 restarted server: after a real restart an old page tab disables every button that needs the server and says how to reconnect', async () => {
  const world = makeWorld()
  try {
    block(world, { state: 'waiting', title: 'Publish the gateway', steps: ['- [?] Ship the gateway, OK?'] })
    const first = await serve.start(world)
    const old = new URL(first.url)
    const model = (await first.get('/api/board')).json().model
    const source = (await first.get(old.pathname + old.search)).body
    // The tab talks to the address it was opened from, as a browser does, and fails as a browser does.
    const tab = await pageDom(reachableTab(source), model, async request => {
      const isPoll = request.path === '/api/poll'
      const response = await fetch(new URL(isPoll ? '/api/board' : request.path, old), {
        method: isPoll ? 'GET' : 'POST',
        headers: { 'x-board-token': old.searchParams.get('t'), ...(isPoll ? {} : { 'content-type': 'application/json' }) },
        body: isPoll ? undefined : JSON.stringify(request.body),
        signal: AbortSignal.timeout(5000),
      })
      const data = await response.text()
      return { ok: response.status < 400, json: async () => JSON.parse(data) }
    })
    // pageDom waits on every request it saw, so a refused one rejects its flush after the page has handled it.
    const settle = async work => {
      try { await work() } catch {}
      for (let n = 0; n < 3; n++) await new Promise(done => setImmediate(done))
    }
    const wired = () => tab.cards().flatMap(card => tab.buttons(card)).filter(one => one.getAttribute('data-local') === null)
    assert.equal(tab.node('offline').textContent, '')
    assert.ok(wired().length > 0 && wired().every(one => !one.disabled), 'a tab with its server works')

    // The board is restarted: the old server stops and a new one starts on another address and token.
    // stop() closes the server through its own endpoint and waits for the process to go. Only if
    // it stays up does it kill the pid it recorded, after checking the record (a raw kill could hit a reused pid).
    await first.stop()
    const second = await serve.start(world)
    assert.notEqual(second.url, first.url)

    await settle(() => tab.redraw(model))
    assert.equal(tab.node('offline').textContent, EN.serveOffline)
    // The buttons are still drawn (the list is not empty), and not one of them can be pressed.
    assert.ok(wired().length > 0, 'the tab still shows its buttons')
    assert.deepEqual(wired().filter(one => !one.disabled).map(one => one.textContent), [], 'every button that needs the server is disabled')
  } finally { await world.close() }
})

test('L5 OpenCode exit: a row whose end report missed the hook limit reads as stopped after the stale time', async () => {
  const world = makeWorld()
  try {
    const title = 'Synthetic OpenCode exit card'
    block(world, { project: 'synthetic-project', agent: 'opencode', session: 'a1000002', resume: 'synthetic-opencode-exit', state: 'waiting', title, steps: ['- [ ] Synthetic next step'] })
    const server = await serve.start(world)
    await server.openView('all', EN.pgOthers)
    const rows = async () => ({ terminal: (await run(world, ['--print', '--all'])).stdout, page: await server.page() })
    for (const [surface, text] of Object.entries(await rows())) {
      const at = text.indexOf(title)
      assert.ok(at >= 0, `${surface} lost the row:\n${text}`)
      assert.doesNotMatch(text.slice(at, at + 300), /is working/, `${surface} calls an idle agent working`)
    }
    world.jump(`${STALE_MS / 60000 + 1}m`)
    const saysWhy = EN.sessionStopped(EN.hoursAgo(STALE_MS / 3600000))
    // The server child re-reads the clock file every 100 ms: read the page only once the server's
    // own clock has taken the jump (as l4-time.test.mjs does).
    const poll = async () => {
      const response = await fetch(new URL('/api/board', server.url), { headers: { 'x-board-token': new URL(server.url).searchParams.get('t') }, signal: AbortSignal.timeout(15000) })
      assert.equal(response.status, 200)
      return response.json()
    }
    for (let attempt = 0; Math.abs((await poll()).now - world.now) > 2000; attempt++) {
      assert.ok(attempt < 50, 'The page server never took the clock jump')
      await new Promise(done => setTimeout(done, 100))
    }
    await server.openView('all', EN.pgStopped)
    for (const [surface, text] of Object.entries(await rows())) {
      const at = text.indexOf(title)
      assert.ok(at >= 0, `${surface} lost the row:\n${text}`)
      const row = text.slice(at, at + 300)
      assert.doesNotMatch(row, /is working/, `${surface} still calls a silent agent working`)
      // The page puts the row on its Stopped shelf: "Stopped at:" the step, and the age beside it.
      if (surface === 'page') assert.ok(row.includes(EN.pgStoppedAt('Synthetic next step')) && row.includes(EN.hoursAgo(STALE_MS / 3600000)), `${surface} never says it stopped ${EN.hoursAgo(STALE_MS / 3600000)}: ${row}`)
      else assert.ok(row.includes(saysWhy), `${surface} never says "${saysWhy}": ${row}`)
    }
  } finally { await world.close() }
})

test('L5 crashed agent: a working row with no event for the stale time of its host says why it looks stale', async () => {
  const world = makeWorld()
  try {
    block(world, { session: 'a1000001', title: 'Crashed agent card', steps: ['- [~] Check the synthetic routes'] })
    // The agent dies mid-turn and sends no end event. The board waits out the host's stale time, then a little more.
    world.jump(`${STALE_MS / 60000 + 1}m`)
    const server = await serve.start(world)
    await server.openView('all', EN.pgStopped)
    const rows = {}
    for (const [surface, text] of Object.entries({ terminal: (await run(world, ['--print', '--all'])).stdout, page: await server.page() })) {
      const at = text.indexOf('Crashed agent card')
      assert.ok(at >= 0, `${surface} lost the row:\n${text}`)
      rows[surface] = text.slice(at, at + 300)
      assert.doesNotMatch(rows[surface], /is working/, `${surface} still calls a silent agent working`)
    }
    // The row says what the board knows: the session stopped and when it was last active, with the age.
    // The age is whole hours rounded down, so the extra minute past the stale time still reads as
    // the stale time itself (12 h).
    const saysWhy = EN.sessionStopped(EN.hoursAgo(STALE_MS / 3600000))
    for (const [surface, row] of Object.entries(rows)) {
      if (surface === 'page') assert.ok(row.includes(EN.pgStoppedAt('Check the synthetic routes')) && row.includes(EN.hoursAgo(STALE_MS / 3600000)), `${surface} never says it stopped ${EN.hoursAgo(STALE_MS / 3600000)}: ${row}`)
      else assert.ok(row.includes(saysWhy), `${surface} never says "${saysWhy}": ${row}`)
    }
  } finally { await world.close() }
})
