import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { performance } from 'node:perf_hooks'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { EN } from '../../hooks/strings-en.ts'
import { hookTimeout } from '../../hooks/hook-safety.ts'
import { hostHashOf } from '../../hooks/session-liveness.ts'
import { makeWorld } from './lib/world.mjs'
import { spawnIsolated } from './lib/spawn.mjs'
import { block, hook } from './lib/writers.mjs'
import { json, print, run, serve, terminal } from './lib/surfaces.mjs'
import { keptHookEvents } from './lib/faults.mjs'
import { knownFailure } from './lib/known.mjs'
import { BIG_FILE_HOOK_MS, BLOCKS, HOOK_TIMEOUT_MS, JOURNAL_LINES, LIVE_SESSIONS, PAGE_IDLE_POLL_FILE_OPS } from './lib/budget.mjs'

// The page's words with their line breaks and runs of spaces folded to one space.
const squash = text => text.replace(/\s+/g, ' ')
const HOUR = 3600000
const DAY = 24 * HOUR
// The most asks the terminal should print under "Waiting on you" before it says how to see the
// rest. #269 found 66 asks filling 134 lines of an 805-line print. #2269 caps the first view at five.
const ASK_LIST_CAP = 5
const FIVE_MB = 5 * 1024 * 1024

// The age words the board uses (hooks/view.ts relativeTime), as one pattern and as minutes. The
// pattern is built from the string table, so a reworded age changes this check with it and a
// known failure here can only keep failing for #2071.
const countOf = (say, sample) => say(sample).replace(String(sample), '\\d+')
const AGE = new RegExp(`\\b(?:${[EN.justNow, EN.yesterday, countOf(EN.minutesAgo, 0), countOf(EN.hoursAgo, 0), countOf(EN.daysAgo, 1), countOf(EN.daysAgo, 2)].join('|')})(?![\\w-])`, 'g')
const minutesOf = phrase => {
  if (phrase === EN.justNow) return 0
  if (phrase === EN.yesterday) return 24 * 60
  const count = Number(/\d+/.exec(phrase)?.[0])
  const unit = [[EN.minutesAgo, 1], [EN.hoursAgo, 60], [EN.daysAgo, 24 * 60]].find(([say]) => say(count) === phrase)
  assert.ok(unit, `Not an age the board uses: ${phrase}`)
  return count * unit[1]
}

// A session block written as text, so a file of hundreds of blocks is built and saved once
// (the block() writer reads and rewrites the whole file for every block).
const blockText = ({ session, agent = 'codex', state, updated, title, steps }) => [
  `<!-- auto session=${session} agent=${agent} state=${state} updated=${new Date(updated).toISOString()} -->`,
  `### ${title}`,
  '> Context: Synthetic scale scenario',
  ...steps,
  `<!-- /auto session=${session} -->`,
].join('\n')
const projectNames = count => Array.from({ length: count }, (_, index) => `project-${String(index).padStart(2, '0')}`)
const fileOf = (projects, blocks) => projects.flatMap(project => {
  const own = blocks.filter(one => one.project === project)
  return own.length === 0 ? [] : [`## ${project}`, ...own.map(one => one.text)]
}).join('\n') + '\n'
const agents = ['codex', 'antigravity', 'hermes', 'grok']

describe('L4 time and scale', () => {
  test('L4 a 30-day-old ask shows its age from updated=, not "just now"', async () => {
    const world = makeWorld()
    try {
      const task = 'Old gateway'
      const ask = 'Ship the gateway, OK?'
      // The board sees this block for the first time today. Only its own updated= says how old it is.
      block(world, { session: 'a4000001', state: 'waiting', updated: new Date(world.now - 30 * DAY).toISOString(), title: task, steps: ['- [x] Check routes', `- [?] ${ask}`] })
      const server = await serve.start(world)
      await server.openView('all', EN.pgStopped)
      const screens = {
        // The stopped list is closed on the plain terminal print and opens with --all.
        terminal: await terminal.screen(world, ['--all']),
        print: await print(world),
        page: await server.page(),
      }
      const model = (await server.get('/api/board')).json().model
      assert.equal(model.stopped.length, 1, JSON.stringify(model.stopped))
      for (const [surface, text] of Object.entries(screens)) {
        const start = text.indexOf(task)
        const end = text.indexOf(ask, start)
        assert.ok(start >= 0 && end > start, `${surface} must show the task and its ask:\n${text}`)
        // Everything the surface says about this task, from its title down to the ask itself. On the
        // page the age sits at the right end of the row, after the ask, so the row is read whole.
        const entry = surface === 'page' ? server.dom.cards().find(card => card.textContent.includes(task))?.textContent ?? '' : text.slice(start, end + ask.length)
        assert.ok(entry.includes(EN.daysAgo(30)), `${surface}: ${entry}`)
        assert.ok(!text.includes(EN.justNow), `${surface} calls something "just now" on a board that holds only a 30-day-old block:\n${text}`)
      }
      assert.equal(model.stopped[0].when, EN.daysAgo(30))
      assert.ok(!JSON.stringify(model.stopped).includes(EN.justNow), JSON.stringify(model.stopped))
    } finally { await world.close() }
  })

  test('L4 a row quiet past 30 min with no live process says unsure with its age, and a real report clears it (#1317)', async () => {
    const world = makeWorld()
    try {
      const title = 'Closed window work'
      // The Antigravity closed-window case (comment 6845661117): Stop was the
      // last event, only the hook's placeholder is open, and nothing ever
      // arrives when the window closes. The conversation still exists, so the
      // row must read 'unsure', never 'ended'.
      block(world, { session: 'a4000002', agent: 'antigravity', state: 'waiting', title, steps: ['- [ ] Waiting for the next instruction'] })
      const server = await serve.start(world)
      world.jump('31m')
      let report
      for (let attempt = 0; ; attempt++) {
        report = (await server.get('/api/board')).json()
        if (Math.abs(report.now - world.now) <= 2000) break
        assert.ok(attempt < 50, 'The page server never took the clock jump')
        await new Promise(done => setTimeout(done, 100))
      }
      const unsure = EN.rowUnsure(EN.minutesAgo(31))
      await server.openView('all', EN.pgOthers)
      const model = report.model
      const pageRow = model.groups.flatMap(group => group.rows).find(row => row.title === title)
      assert.ok(pageRow, 'the unsure row stays on its shelf, outside Needs you')
      assert.equal(pageRow.status, unsure)
      assert.equal(pageRow.rowState, 'unsure')
      assert.equal(pageRow.when, EN.minutesAgo(31))
      assert.equal(model.view.n, 0, 'an unsure row counts in no Needs-you number')
      assert.equal(model.view.working.length, 0, 'an unsure row is not working now')
      assert.equal(model.view.unsure.length, 1, 'the page model names the unsure row')
      const screens = {
        terminal: await terminal.screen(world, ['--all']),
        print: await print(world),
        page: await server.page(),
      }
      for (const [surface, text] of Object.entries(screens)) {
        assert.ok(text.includes(title) && text.includes(unsure), `${surface} must show the unsure row with its age:\n${text}`)
        // Q4: the lifecycle step text stays; the unsure line is added, not a replacement.
        assert.ok(text.includes('Waiting for the next instruction'), `${surface} must keep the lifecycle step text:\n${text}`)
      }
      const pageCard = server.dom.cards().find(card => card.className.split(' ').includes('row') && card.textContent.includes(title))
      assert.ok(pageCard, `page must show the unsure row:\n${screens.page}`)
      assert.ok(pageCard.textContent.includes(unsure), `page row must say unsure with its age: ${pageCard.textContent}`)
      const document = await json(world)
      const jsonRow = document.waiting.find(one => one.title === title)
      assert.ok(jsonRow, '--json must list the unsure row')
      assert.equal(jsonRow.state, 'unsure')
      assert.equal(jsonRow.isUnsure, true)
      assert.equal(jsonRow.age, EN.minutesAgo(31))
      assert.equal(document.counts.needs, 0)
      assert.equal(document.counts.working, 0)

      // A real report clears it: the session writes again, with real work.
      block(world, { session: 'a4000002', agent: 'antigravity', state: 'working', title, steps: ['- [~] Check the routes'] })
      const cleared = await print(world)
      assert.ok(cleared.includes(title), 'the row stays after its report')
      assert.ok(!cleared.includes(unsure), `a real report must clear the unsure line:\n${cleared}`)
      const clearedDoc = await json(world)
      const clearedJson = [...clearedDoc.working, ...clearedDoc.waiting].find(one => one.title === title)
      assert.equal(clearedJson.state, 'working')
      assert.equal(clearedJson.isUnsure, false)
    } finally { await world.close() }
  })

  // A closed Codex window (#1092, M7), run with and without a Codex process record. The board a world starts
  // has no COMPUTERNAME or HOSTNAME, so it names this machine by os.hostname(), as this test does.
  const codexAsk = (world, { title, ask, claim = '' }) => world.write('progress.md', [
    '## api-gateway',
    `<!-- auto session=c0d1e2f3 agent=codex state=waiting updated=${new Date(world.now).toISOString()}${claim} -->`,
    `### ${title}`,
    '> Context: Synthetic closed-window scenario',
    '- [x] Build the release',
    `- [?] ${ask}`,
    '<!-- /auto session=c0d1e2f3 -->',
    '',
  ].join('\n'))
  const takeJump = async (world, server) => {
    for (let attempt = 0; ; attempt++) {
      const report = (await server.get('/api/board')).json()
      if (Math.abs(report.now - world.now) <= 2000) return report
      assert.ok(attempt < 50, 'The page server never took the clock jump')
      await new Promise(done => setTimeout(done, 100))
    }
  }

  test('L4 a stale Codex card with no process record does not warn at 2-3 min, says the window may be closed past 30 min, and Archive keeps its question (#1092, #1813)', async () => {
    const world = makeWorld()
    try {
      const title = 'Closed Codex window, no record'
      const ask = 'Deploy the synthetic build, OK?'
      codexAsk(world, { title, ask })
      const server = await serve.start(world)
      // At two to three minutes an open idle window gets no may-be-closed line on any surface.
      assert.ok(!squash(await server.page()).includes(EN.windowMayBeClosed), 'no line before two minutes')
      world.jump('3m')
      await takeJump(world, server)
      assert.ok(!squash(await server.page()).includes(EN.windowMayBeClosed), 'no line on page at 3 minutes')
      assert.ok(!squash(await terminal.screen(world, ['--all'])).includes(EN.windowMayBeClosed), 'no line on terminal at 3 minutes')
      assert.ok(!squash(await print(world)).includes(EN.windowMayBeClosed), 'no line on print at 3 minutes')
      assert.equal((await json(world)).needs.find(one => one.kind === 'question')?.mayBeClosed, false, 'json says false at 3 minutes')
      world.jump('28m')
      const report = await takeJump(world, server)
      assert.equal(report.model.counts.waiting, 0, 'the uncertain card leaves the Needs you count')
      await server.openView('needs', EN.groupOlderCount(1))
      const screens = { terminal: await terminal.screen(world, ['--all']), print: await print(world), page: await server.page() }
      for (const [surface, text] of Object.entries(screens)) {
        assert.ok(text.includes(ask) && squash(text).includes(EN.windowMayBeClosed), `${surface} must keep the card and say the window may be closed:\n${text}`)
        assert.ok(!/window (?:is |was )?closed\b/i.test(text.replace(EN.windowMayBeClosed, '')), `${surface} must never say the window closed:\n${text}`)
      }
      const document = await json(world)
      assert.equal(document.needs.some(one => one.kind === 'question'), false)
      const earlier = report.model.view.needs.older[0]
      assert.equal(report.model.asks.find(one => one.key === earlier?.key)?.mayBeClosed, true)
      assert.ok(!JSON.stringify(document).includes('agentpid'), '--json carries no process identity')
      const pressed = await server.press(ask, EN.archiveThis)
      assert.ok(pressed.requests.some(request => request.path === '/api/act' && request.body.type === 'archive'))
      assert.ok(!world.read('progress.md').includes(title), 'Archive took the block out of progress.md')
      const after = (await server.get('/api/board')).json().model
      assert.equal(after.counts.waiting, 0, 'the archived card leaves the count')
      assert.ok(squash(await server.page()).includes(ask), 'its question stays unanswered under Older')
    } finally { await world.close() }
  })

  test('L4 a Codex card whose process record names a gone process leaves Needs you at once, and never says "may be closed" (#1092)', async () => {
    const world = makeWorld()
    try {
      const title = 'Closed Codex window, with record'
      const ask = 'Continue the synthetic plan, OK?'
      // A process that has exited, started through the world's own spawn helper.
      const child = spawnIsolated(process.execPath, ['-e', ''], { cwd: world.root, env: world.env, stdio: 'ignore' })
      await new Promise(done => child.once('close', done))
      assert.throws(() => process.kill(child.pid, 0), error => error.code === 'ESRCH', 'the test pid is gone')
      const host = hostHashOf(process.platform, hostname())
      codexAsk(world, { title, ask, claim: ` agentpid=${child.pid} agentstarted=${Date.now() - 60_000} host=${host}` })
      const server = await serve.start(world)
      const model = (await server.get('/api/board')).json().model
      assert.equal(model.counts.waiting, 0, 'a gone Codex card leaves the waiting count')
      await server.openView('all', EN.groupOlderCount(1), EN.pgStopped)
      const page = squash(await server.page())
      assert.ok(page.includes(ask), 'its question stays unanswered under Older')
      assert.ok(!page.includes(EN.windowMayBeClosed), 'a proven close never shows the may-be-closed line')
      const document = await json(world)
      assert.equal(document.needs.filter(one => one.kind === 'question').length, 0, '--json lists no need for a gone card')
      assert.ok(!JSON.stringify(document).includes(String(child.pid)), '--json carries no process identity')
      // Archive goes through at once.
      const pressed = await server.press(title, EN.archiveThis)
      assert.ok(pressed.requests.some(request => request.path === '/api/act' && request.body.type === 'archive'))
      assert.ok(!world.read('progress.md').includes(title))
    } finally { await world.close() }
  })

  test('L4 a one-day-ahead stopped agent ages from its first local observation across polling and restart', async () => {
    const world = makeWorld()
    try {
      const title = 'Future-clock worker'
      const stamp = new Date(world.now + DAY).toISOString()
      // Plain print expands a stopped row only when it retains a question; exercise that path too.
      block(world, { session: 'a4000382', state: 'working', updated: stamp, title, steps: ['- [~] Synthetic work', '- [?] Keep the synthetic worker, OK?'] })
      const before = world.read('progress.md')
      const files = world.files()
      assert.ok((await terminal.screen(world)).includes(EN.futureTimeUnknown))
      assert.ok((await print(world)).includes(EN.futureTimeUnknown))
      assert.deepEqual(world.files(), files, 'read-only readers establish no clock observation or question baseline')
      const server = await serve.start(world)
      assert.ok((await server.get('/api/board')).json().model.groups.flatMap(group => group.rows).some(row => row.title === title))
      world.jump('13h')
      let report
      for (let attempt = 0; ; attempt++) {
        report = (await server.get('/api/board')).json()
        if (Math.abs(report.now - world.now) <= 2000) break
        assert.ok(attempt < 50, 'The page server never took the clock jump')
        await new Promise(done => setTimeout(done, 100))
      }
      const row = report.model.stopped.find(row => row.title === title)
      assert.ok(row, 'the unchanged future-dated worker must leave In progress after the stale interval')
      assert.ok(row.when.includes(EN.hoursAgo(13)), row.when)
      assert.match(row.when, /future time/i)
      assert.ok(!row.when.includes(EN.justNow), row.when)
      const observed = world.read('progress-seen.json')
      await server.openView('all', EN.pgStopped)
      const screens = {
        terminal: await terminal.screen(world, ['--all']),
        print: await print(world),
        page: await server.page(),
      }
      for (const [surface, screen] of Object.entries(screens)) {
        assert.ok(screen.includes(title) && screen.includes(EN.hoursAgo(13)), `${surface}: ${screen}`)
        assert.match(screen, /future time/i)
      }
      assert.equal(world.read('progress-seen.json'), observed, 'read-only surfaces retain the original observation')
      await server.stop()
      const restarted = await serve.start(world)
      assert.ok((await restarted.get('/api/board')).json().model.stopped.some(row => row.title === title))
      assert.equal(world.read('progress-seen.json'), observed, 'a restart retains the first observation')
      assert.equal(world.read('progress.md'), before, 'the writer timestamp and original block remain unchanged')
    } finally { await world.close() }
  })

  test('L4 all 501 future updates keep their first observations across a served-board restart', async () => {
    const world = makeWorld()
    try {
      const updated = world.now + DAY
      const source = '## Future clocks\n' + Array.from({ length: 501 }, (_, index) => blockText({
        session: (0x38200000 + index).toString(16), state: 'working', updated,
        title: `Future worker ${index}`, steps: ['- [~] Synthetic work'],
      })).join('\n') + '\n'
      world.write('progress.md', source)
      const server = await serve.start(world)
      const first = (await server.get('/api/board')).json().model
      assert.equal(first.groups.flatMap(group => group.rows).length, 501)
      const seen = world.read('progress-seen.json')
      // Every future clock keeps its own baseline, alongside the reserved sweep-arming entry.
      assert.equal(Object.keys(JSON.parse(seen).seen).length, 502)
      await server.get('/api/board')
      assert.equal(world.read('progress-seen.json'), seen)
      await server.stop()
      world.jump('13h')
      const restarted = await serve.start(world)
      const later = (await restarted.get('/api/board')).json().model
      assert.equal(later.stopped.length, 501, 'every present update must become stale, including the row beyond the manual cache limit')
      assert.equal(later.groups.flatMap(group => group.rows).length, 0)
      assert.ok(later.stopped.every(row => row.when.includes(EN.hoursAgo(13)) && /future time/i.test(row.when)))
      assert.equal(world.read('progress-seen.json'), seen)
      assert.equal(world.read('progress.md'), source)
    } finally { await world.close() }
  })

  test('L4 +7 d: the idle shelf and the reminder list a task untouched for 7 days and an ask waiting 5 days, with their ages', async () => {
    const world = makeWorld()
    try {
      const quiet = 'Overnight job'
      const task = 'Release gateway'
      const ask = 'Ship the gateway, OK?'
      // A session that is still connected and waiting keeps its block fresh. A stopped session's
      // questions go to the older shelf at once, so only a live one can show as a reminder.
      const asking = () => block(world, { session: 'a4000702', project: 'docs-site', title: task, state: 'waiting', steps: ['- [x] Check routes', `- [?] ${ask}`] })
      // The first task is never touched again.
      block(world, { session: 'a4000701', title: quiet, state: 'working', steps: ['- [x] Check routes', '- [~] Publish the report'] })
      world.jump('2d')
      asking()
      // The board dates an ask from its first look, once the file has stood unchanged for a second
      // (isSettled in board-cli.ts), so it looks twice.
      await terminal.keys(world, 'down')
      await new Promise(done => setTimeout(done, 1300))
      await terminal.keys(world, 'down')

      // +4 d: the ask is 2 days old, so it still waits on the person, and nothing is idle yet.
      world.jump('2d')
      asking()
      const early = { terminal: await terminal.screen(world, ['--all']), print: await print(world) }
      for (const [surface, text] of Object.entries(early)) {
        assert.ok(text.includes(ask) && text.includes(EN.sectionWaiting), `${surface} at +4 d must list the ask as waiting:\n${text}`)
        assert.ok(!text.includes(EN.sectionQuestionReminders), `${surface} at +4 d has a reminder too soon:\n${text}`)
        assert.ok(!text.includes(EN.idleCount(1)), `${surface} at +4 d has an idle task too soon:\n${text}`)
      }

      // +6 d: the first task has been quiet for 6 days, so it is not idle yet. An idle limit set
      // anywhere under 7 days would already list it.
      world.jump('2d')
      asking()
      const nearly = { terminal: await terminal.screen(world, ['--all']), print: await print(world) }
      for (const [surface, text] of Object.entries(nearly)) {
        assert.ok(!text.includes(EN.idleCount(1)), `${surface} at +6 d has an idle task too soon:\n${text}`)
      }

      // +7 d: the first task has been quiet for 7 days and the ask is 5 days old.
      world.jump('1d')
      asking()
      const server = await serve.start(world)
      await server.openView('all', EN.pgStopped, EN.groupOlderCount(1))
      const screens = {
        terminal: await terminal.screen(world),
        'terminal --all': await terminal.screen(world, ['--all']),
        print: await print(world),
        page: await server.page(),
      }
      const model = (await server.get('/api/board')).json().model
      // An age phrase that does not start inside a longer number, so "5 days ago" does not pass for "15 days ago".
      const escaped = phrase => phrase.replace(/[.*+?^$|()[\]{}\\]/g, '\\$&')
      const ageOf = phrase => new RegExp(`(^|[^0-9])${escaped(phrase)}`)
      // What a surface says about a task: the 250 characters after its title.
      const around = (surface, text, title) => {
        const at = text.indexOf(title)
        assert.ok(at >= 0, `${surface} must show "${title}":\n${text}`)
        return text.slice(at, at + 250)
      }
      for (const [surface, text] of Object.entries(screens)) {
        if (surface === 'page') continue
        // Both shelves are named on every surface. The plain terminal print only names them, and
        // --all opens them.
        assert.ok(text.includes(EN.idleCount(1)), `${surface} must count the idle task:\n${text}`)
        assert.ok(!text.includes(EN.sectionQuestionReminders), `${surface} still shows the former reminder shelf:\n${text}`)
        assert.ok(text.includes(EN.groupOlderCount(1)), `${surface} puts an ask just past five days under Earlier:\n${text}`)
        if (surface === 'terminal') continue
        const waiting = around(surface, text, task)
        assert.match(waiting, ageOf(EN.daysAgo(5)), `${surface}: the ask must say it is 5 days old`)
        assert.ok(text.includes(ask), `${surface} must show the ask:\n${text}`)
        // The plain print keeps the idle shelf to its count; --all opens it.
        if (surface === 'print') continue
        const idle = around(surface, text, quiet)
        assert.ok(idle.includes(EN.sessionStopped(EN.daysAgo(7))), `${surface}: the idle task must say when it was last active: ${idle}`)
        assert.ok(!idle.includes(EN.justNow), `${surface} calls the idle task "just now": ${idle}`)
      }
      // The page has one shelf of Stopped work and one line of older questions under Needs you, where a
      // reminder and an older question both stand; it counts the idle task, keeps the ask on a card
      // with its age and puts the idle task's age on its row.
      assert.ok(squash(screens.page).includes(`${EN.pgStopped} 1`), `page must count the idle task:\n${screens.page}`)
      const earlier = server.dom.buttons(server.dom.node('needs')).find(button => button.textContent.trim() === EN.groupOlderCount(1))
      assert.equal(earlier?.getAttribute('aria-expanded'), 'true', `page must show the waiting ask among its older questions:\n${screens.page}`)
      const askCard = server.dom.cards().find(card => card.tag === 'article' && card.textContent.includes(ask))
      assert.ok(askCard, `page must show the ask:\n${screens.page}`)
      assert.match(askCard.textContent, ageOf(EN.daysAgo(5)), 'page: the ask must say it is 5 days old')
      const quietRow = server.dom.cards().find(card => card.className.split(' ').includes('row') && card.textContent.includes(quiet))
      assert.ok(quietRow, `page must show the idle task:\n${screens.page}`)
      assert.match(quietRow.textContent, ageOf(EN.daysAgo(7)), 'page: the idle task must say when it was last active')
      assert.ok(!quietRow.textContent.includes(EN.justNow), `page calls the idle task "just now": ${quietRow.textContent}`)
      assert.deepEqual(model.idle.map(row => [row.title, row.status, row.when]), [[quiet, EN.sessionStopped(EN.daysAgo(7)), EN.daysAgo(7)]])
      assert.deepEqual(model.reminder ?? [], [])
      assert.deepEqual((model.older ?? []).map(item => [item.task, item.text, item.when]), [[task, ask, EN.daysAgo(5)]])
      assert.deepEqual(model.view.needs.cards, [], 'an Earlier card is absent from the current list')
    } finally { await world.close() }
  })

  test('L4 D24 scale: the page server does at most 6 file operations per idle poll', async t => {
    const world = makeWorld()
    try {
      // The number this test checks does not depend on the board: once nothing changes, an idle
      // poll only stats (#254). So each thing the test says about what it measured has its own
      // assertion, S1 to S8 below.
      // S1: #254's D24 board. BLOCKS tasks, LIVE_SESSIONS of them live, two thirds of those waiting
      // on an ask, JOURNAL_LINES lines in this month's journal, and the page's ceiling.
      const asks = Math.floor(LIVE_SESSIONS * 2 / 3)
      assert.deepEqual({ BLOCKS, LIVE_SESSIONS, asks, JOURNAL_LINES, PAGE_IDLE_POLL_FILE_OPS }, { BLOCKS: 300, LIVE_SESSIONS: 100, asks: 66, JOURNAL_LINES: 1000, PAGE_IDLE_POLL_FILE_OPS: 6 })
      // The server names its journal from its own clock at each poll. Moving the clock to the 15th at
      // noon keeps every poll, and the board's "today", inside the month and the day seeded below.
      const noon = new Date(world.now)
      noon.setDate(15)
      noon.setHours(12, 0, 0, 0)
      if (noon.getTime() <= world.now) noon.setMonth(noon.getMonth() + 1, 15)
      world.jump(`${Math.ceil((noon.getTime() - world.now) / 60000)}m`)
      const at = new Date(world.now)
      assert.ok(at.getDate() === 15 && at.getHours() >= 11 && at.getHours() <= 13, `The clock did not move to the 15th at noon: ${at.toString()}`)
      const projects = projectNames(20)
      const tasks = []
      for (let n = 0; n < BLOCKS; n++) {
        const isLive = n < LIVE_SESSIONS
        const state = !isLive ? (n % 2 ? 'ended' : 'done') : n < asks ? 'waiting' : 'working'
        const steps = state === 'waiting' ? [`- [?] Ship gateway ${n}, OK?`] : state === 'working' ? ['- [x] Check routes', '- [~] Publish the report'] : state === 'ended' ? ['- [x] Check routes', '- [ ] Publish the report'] : ['- [x] Check routes', '- [x] Publish the report']
        tasks.push({ project: projects[n % projects.length], text: blockText({ session: (0xa5000000 + n).toString(16), agent: agents[n % agents.length], state, updated: world.now, title: `Idle poll task ${n}`, steps }) })
      }
      world.write('progress.md', fileOf(projects, tasks))
      const pad = value => String(value).padStart(2, '0')
      const day = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`
      const journal = `progress-journal-${day.slice(0, 7)}.md`
      world.write(journal, Array.from({ length: JOURNAL_LINES }, (_, n) => `- ${day} ${pad(Math.floor(n / 60) % 24)}:${pad(n % 60)} · ${projects[n % projects.length]} · Journal task ${n} · Finished step ${n}\n`).join(''))
      // The probe counts the page server's file operations (by kind, and by file under the board's
      // folder) and requests, and writes a line every second. It leaves out the clock preload's own
      // reads of the clock file.
      const probeDir = join(world.root, 'probe')
      mkdirSync(probeDir)
      Object.assign(world.env, { E2E_SOAK_PROBE_DIR: probeDir, E2E_SOAK_PROBE_PATHS: '1', E2E_SOAK_PROBE_EVERY_MS: '1000' })
      world.env.NODE_OPTIONS += ` --import=${pathToFileURL(fileURLToPath(new URL('./lib/soak-probe.mjs', import.meta.url))).href}`
      const server = await serve.start(world)
      const lines = () => readdirSync(probeDir).filter(name => name.startsWith(`serve-${server.pid}.`)).flatMap(name => {
        const rows = []
        // A line the probe is still writing does not parse, and the next look reads it whole.
        for (const line of readFileSync(join(probeDir, name), 'utf8').split('\n')) {
          try { if (line !== '') rows.push(JSON.parse(line)) } catch {}
        }
        return rows
      }).sort((a, b) => a.at - b.at)
      const pause = ms => new Promise(done => setTimeout(done, ms))
      // S2: the board on disk is D24's, with the ledger the board keeps for its asks.
      const disk = () => {
        const progress = world.read('progress.md')
        const states = [...progress.matchAll(/<!-- auto session=\S+ agent=\S+ state=(\S+) /g)].map(match => match[1])
        let records = 'unreadable'
        try { records = JSON.parse(world.read('progress-questions.json')).records.length } catch {}
        return {
          tasks: states.length,
          live: states.filter(state => state === 'waiting' || state === 'working').length,
          asks: (progress.match(/^- \[\?\] /gm) ?? []).length,
          // The board adds its own lines (a task it saw finish); the seeded ones must all be there.
          journalLines: (world.read(journal).match(/ · Journal task \d+ · Finished step \d+$/gm) ?? []).length,
          records,
          sources: world.files().filter(name => /^progress-questions-source-.*\.json$/.test(name)).length,
        }
      }
      const D24_DISK = { tasks: BLOCKS, live: LIVE_SESSIONS, asks, journalLines: JOURNAL_LINES, records: asks, sources: asks }
      // S3: what the page shows is D24's board, and its "today" counts the seeded journal (a journal
      // from another month, or none, leaves about a hundred).
      // A live task is an ask's card or a working row; the others are on the stopped and finished lists.
      const shown = model => ({
        waiting: model.counts.waiting,
        live: model.asks.length + model.groups.flatMap(group => group.rows).length,
        tasks: model.asks.length + model.groups.flatMap(group => group.rows).length + model.stopped.length + model.finished.length,
        today: model.counts.today >= JOURNAL_LINES && model.counts.today < JOURNAL_LINES + 300 ? 'the seeded journal' : model.counts.today,
      })
      const D24_SHOWN = { waiting: asks, live: LIVE_SESSIONS, tasks: BLOCKS, today: 'the seeded journal' }
      let lastAnswered = 0
      const poll = async () => {
        const response = await server.get('/api/board')
        lastAnswered = Date.now()
        assert.equal(response.status, 200)
        return shown(response.json().model)
      }
      // Copies flush after a response, so a D24 disk alone can still leave the next poll paying for
      // those writes. Require a poll after the folder and its progress files have stopped changing.
      const stamps = () => {
        try {
          const folder = statSync(world.claudeDir, { bigint: true }).mtimeNs.toString()
          const files = readdirSync(world.claudeDir, { withFileTypes: true })
            .filter(entry => entry.isFile() && entry.name.startsWith('progress'))
            .map(entry => entry.name).sort()
            .map(name => [name, statSync(join(world.claudeDir, name), { bigint: true }).mtimeNs.toString()])
          return { folder, files }
        } catch (error) {
          if (error.code === 'ENOENT') return null
          throw error
        }
      }
      const changing = (before, after) => {
        if (before === null || after === null) return 'a stamp snapshot was unavailable'
        const old = new Map([['<folder>', before.folder], ...before.files])
        const current = new Map([['<folder>', after.folder], ...after.files])
        return [...new Set([...old.keys(), ...current.keys()])]
          .filter(name => old.get(name) !== current.get(name))
          .map(name => ({ name, before: old.get(name) ?? null, after: current.get(name) ?? null }))
      }
      const began = Date.now()
      let previous = null
      for (let page = await poll(); ; page = await poll()) {
        await pause(250)
        const now = disk()
        const current = stamps()
        if (current !== null && previous !== null && isDeepStrictEqual(now, D24_DISK) && isDeepStrictEqual(page, D24_SHOWN) && isDeepStrictEqual(current, previous)) break
        assert.ok(Date.now() - began < 60000, `The board did not settle in 60 s. On disk ${JSON.stringify(now)}, want ${JSON.stringify(D24_DISK)}; on the page ${JSON.stringify(page)}, want ${JSON.stringify(D24_SHOWN)}; changing stamps ${JSON.stringify(changing(previous, current))}`)
        previous = current
      }
      // S5: the stretch starts and ends on probe lines written while no request was out, after the
      // last answer and before the next request.
      const lineAfter = async since => {
        for (const waited = Date.now(); Date.now() - waited < 5000; await pause(100)) {
          const line = lines().find(one => one.at > since)
          if (line) return line
        }
        assert.fail(`The probe wrote no line in 5 s: ${JSON.stringify(lines().at(-1))}`)
      }
      // An event the folder watch reports after a poll makes the next poll read that file again, and change
      // times that stand still do not show it (#2736). So the stretch starts after a poll with no event from
      // before it to the line after it.
      let before = await lineAfter(lastAnswered)
      let start = before
      for (let quiet = false; !quiet; before = start) {
        await poll()
        start = await lineAfter(lastAnswered)
        quiet = isDeepStrictEqual(start.events, before.events)
        assert.ok(quiet || Date.now() - began < 60000, `The folder watch did not go quiet in 60 s. Events by file ${JSON.stringify(start.events)}`)
      }
      // S6: the probe counts by file (and, after the stretch, it counted progress.md's stats).
      assert.ok(start.paths, 'The probe counted no file: E2E_SOAK_PROBE_PATHS is off')
      // S4: the server has read the seeded journal.
      const reads = counts => ['open', 'read', 'readFile'].reduce((sum, kind) => sum + (counts?.[kind] ?? 0), 0)
      assert.ok(reads(start.paths?.[journal]) >= 1, `The server never read ${journal}: ${JSON.stringify(start.paths?.[journal])}`)
      // S7: #254 times a poll every 3 s, so the approval files' timed looks fall in the stretch.
      const POLLS = 6
      for (let n = 0; n < POLLS; n++) {
        if (n > 0) await pause(3000)
        assert.deepEqual(await poll(), D24_SHOWN, `Poll ${n + 1} of the stretch did not show the D24 board`)
      }
      const end = await lineAfter(lastAnswered)
      await server.stop()
      assert.ok(end.at - start.at >= 15000, `The stretch lasted ${end.at - start.at} ms by the probe's own times, under 15 s`)
      // S5: only the stretch's polls were served between the two lines.
      assert.equal(end.requests - start.requests, POLLS, 'requests served between the two probe lines')
      // S4: no other month's journal was read or looked at. The seeded month's own next part
      // (progress-journal-YYYY-MM-2.md, which the board looks for) is the same month.
      const journals = Object.keys(end.paths).filter(name => /^progress-journal-.*\.md$/.test(name) && !name.startsWith(`progress-journal-${day.slice(0, 7)}`))
      assert.deepEqual(journals, [], `The server looked at another month's journal than ${journal}`)
      // S6: the probe counted: every idle poll stats progress.md at least once (no count at all would
      // pass the ceiling).
      const looks = counts => (counts?.stat ?? 0) + (counts?.lstat ?? 0)
      const progressLooks = looks(end.paths['progress.md']) - looks(start.paths['progress.md'])
      assert.ok(progressLooks >= POLLS, `progress.md was stat-ed ${progressLooks} times in ${POLLS} polls: the probe did not count`)
      // S8: #254's ceiling is six, one under the seven the pane is allowed (IDLE_POLL_FILE_OPS).
      // Before it, every poll read the board's files again even when nothing had changed; now a
      // folder watch and the stamps say when to read them.
      const total = ops => Object.values(ops).reduce((sum, count) => sum + count, 0)
      const perPoll = (total(end.ops) - total(start.ops)) / POLLS
      const kinds = Object.fromEntries(Object.keys(end.ops).map(kind => [kind, end.ops[kind] - (start.ops[kind] ?? 0)]).filter(([, count]) => count > 0))
      const files = Object.fromEntries(Object.keys(end.paths).map(name => [name, total(end.paths[name]) - total(start.paths[name] ?? {})]).filter(([, count]) => count > 0))
      const events = Object.fromEntries(Object.keys(end.events).map(name => [name, end.events[name] - (start.events[name] ?? 0)]).filter(([, count]) => count > 0))
      assert.ok(perPoll <= PAGE_IDLE_POLL_FILE_OPS, `${perPoll} file operations per idle poll on a board of ${BLOCKS} tasks, ${LIVE_SESSIONS} live and ${asks} asking, with ${JOURNAL_LINES} journal lines; the ceiling is ${PAGE_IDLE_POLL_FILE_OPS}. By kind over ${POLLS} polls: ${JSON.stringify(kinds)}; by file: ${JSON.stringify(files)}; events of the folder watch: ${JSON.stringify(events)}`)
      t.diagnostic(`D24 idle poll: ${perPoll} file operations per poll over ${POLLS} polls; by kind ${JSON.stringify(kinds)}; by file ${JSON.stringify(files)}; events of the folder watch ${JSON.stringify(events)}`)
    } finally { await world.close() }
  })

  // "L4 D24 scale: the pane does at most 6 file operations per idle poll" is in
  // tests/ledger-reads.test.tsx (#156). The pane is hooks/register.tsx running inside Claude Code:
  // plain Node cannot load it (it refuses the .tsx extension, and the 'claude-code' module the
  // file imports exists only inside Claude Code), and it reads every file through the engine's
  // $.fs, so it is counted against the mock engine under `claude plugin test`.

  test('L4 D24 scale: the terminal lists waiting asks newest first with ages, capped with "show all"', async () => {
    const world = makeWorld()
    try {
      const projects = projectNames(20)
      const live = []
      const stopped = []
      let number = 0
      const waitingAsks = Math.floor(LIVE_SESSIONS * 2 / 3)
      // The board remembers when it first saw each ask, and the terminal print only reads that
      // record. So the asks arrive in two batches, two simulated hours apart, with the page
      // server watching: at the end they are 2 hours and a moment old. Every live block stays
      // under the 12 hours after which a session counts as stopped. Two batches, not more: the
      // server's poll slows faster than the number of records (hold:serve-poll-file-ops), and a
      // third batch took this journey past 30 s.
      const batches = [33, 33]
      const asks = []
      const addBlock = (list, state, steps, title) => {
        const index = number++
        list.push({ project: projects[index % projects.length], text: blockText({ session: (0xe4000000 + index).toString(16), agent: agents[index % agents.length], state, updated: world.now, title: `${title} ${index}`, steps }) })
      }
      const server = await serve.start(world)
      // The poll reports the server's own clock, so a batch is never observed before the server
      // has caught up with a jump. The limit is long, since a poll at this size is slow on a busy
      // machine, but it stays under the lifetime serve.start gives its server (lib/surfaces.mjs),
      // so a longer wait could end in a connection error instead of the slow-poll message.
      const poll = async () => {
        const response = await fetch(new URL('/api/board', server.url), { headers: { 'x-board-token': new URL(server.url).searchParams.get('t') }, signal: AbortSignal.timeout(15000) })
        assert.equal(response.status, 200)
        return response.json()
      }
      for (const [round, size] of batches.entries()) {
        if (round > 0) {
          world.jump('2h')
          // The server child re-reads the clock file every 100 ms. Observing before it has would
          // date this batch two hours early. Polling the unchanged file is harmless.
          for (let attempt = 0; Math.abs((await poll()).now - world.now) > 2000; attempt++) {
            assert.ok(attempt < 50, 'The page server never took the clock jump')
            await new Promise(done => setTimeout(done, 100))
          }
        }
        for (let n = 0; n < size; n++) {
          const text = `Approve release ${String(asks.length).padStart(3, '0')}, OK?`
          asks.push({ text, round })
          addBlock(live, 'waiting', [`- [?] ${text}`], 'Waiting task')
        }
        // The rest of the 100 live sessions.
        if (round === 0) for (let n = 0; n < LIVE_SESSIONS - waitingAsks; n++) addBlock(live, 'working', ['- [~] Check routes'], 'Working task')
        world.write('progress.md', fileOf(projects, live))
        await poll()
        // The board writes a question's record only after the file has stood unchanged for a
        // second (isSettled in board-cli.ts), so the batch needs a second look.
        await new Promise(done => setTimeout(done, 1200))
        assert.equal((await poll()).model.asks.length, asks.length, `batch ${round}`)
      }
      const ledger = JSON.parse(world.read('progress-questions.json'))
      assert.equal(ledger.records.length, waitingAsks)
      // D24 asks for 1,000 question records. This board holds 66, the asks of its 100 live
      // sessions. The order, the ages and the cap below are checked in full, but the record count
      // is only about a fifteenth of the budget: every poll reads each record's capture file
      // (hold:serve-poll-file-ops), so each record added slows every later poll, and this journey
      // is already near the 30 s it gets at 66. Neither journey reaches the 1,000-record cap.
      assert.equal(new Set(ledger.records.map(record => record.firstObserved)).size, batches.length, 'each batch must have its own first-seen time')

      // The page server has done its part. Stopping it now, while its board is small and idle,
      // keeps the teardown quick: with 300 blocks on a busy machine its reply to the close
      // request can pass the helper's 1.5 s limit and leave the server running.
      await server.stop()

      // The other 200 of the 300 blocks: finished and stopped sessions with no open question, added
      // after the last look. Stopped sessions' questions would be recorded in the same poll, about
      // 950 capture files and 5 to 13 s per poll here: the cost of hold:serve-poll-file-ops, and not
      // what this journey looks at.
      for (let n = 0; n < BLOCKS - LIVE_SESSIONS; n++) addBlock(stopped, n % 2 ? 'ended' : 'done', n % 2 ? ['- [x] Check routes', '- [ ] Publish the report'] : ['- [x] Check routes', '- [x] Publish the report'], 'Stopped task')
      world.write('progress.md', fileOf(projects, [...live, ...stopped]))

      const shown = await terminal.screen(world)
      const everything = await terminal.screen(world, ['--all'])
      // Nine Codex asks in the older batch have no process record and may be closed.
      const needsYou = waitingAsks - 9
      for (const text of [shown, everything]) assert.match(text, new RegExp(`${needsYou} ${EN.countWaiting}`))
      // Every ask is on the board. The cap may hide some of them from the plain print.
      for (const ask of asks) assert.ok(everything.includes(ask.text), `${ask.text} is missing from the --all print`)

      // The "Waiting on you" section: its heading down to the first blank line.
      const section = text => {
        const lines = text.split('\n')
        const start = lines.findIndex(line => line.includes(EN.sectionWaiting))
        assert.ok(start >= 0, text)
        const end = lines.findIndex((line, at) => at > start && line.trim() === '')
        return lines.slice(start, end < 0 ? lines.length : end)
      }
      const asksIn = lines => lines.flatMap((line, at) => asks.filter(ask => line.includes(ask.text)).map(ask => ({ ...ask, at })))
      // Without the cap the --all print is the whole list, one entry per ask.
      const everyone = section(everything)
      const listed = asksIn(everyone)
      assert.equal(listed.length, needsYou)
      // The plain print, read before the holds: a missing "Waiting on you" fails plainly.
      const capped = section(shown)
      // #2071 (the waiting list at scale) expects all of these; they share its marker until it is built.
      await knownFailure(2071, () => {
        const ages = everyone.join('\n').match(AGE) ?? []
        assert.ok(ages.length >= needsYou, `the waiting list shows ${ages.length} ages for ${needsYou} asks`)
      })
      {
        // Newest batch first: the batch number never goes up from one ask to the next.
        const rounds = listed.map(ask => ask.round)
        assert.ok(rounds.every((round, at) => at === 0 || rounds[at - 1] >= round), `asks are not newest first (batch numbers in print order: ${rounds.slice(0, 12).join(' ')} ...)`)
        // The ages it prints read in the same order, shortest first.
        const minutes = (everyone.join('\n').match(AGE) ?? []).map(minutesOf)
        assert.ok(minutes.every((one, at) => at === 0 || minutes[at - 1] <= one), `ages do not run from newest to oldest: ${minutes.join(' ')}`)
      }
      // The plain print stops at the cap, and says how to see the rest.
      assert.ok(asksIn(capped).length <= ASK_LIST_CAP, `${asksIn(capped).length} asks printed under "${EN.sectionWaiting}", the cap is ${ASK_LIST_CAP}`)
      assert.ok(capped.join('\n').includes(EN.groupMore(needsYou - ASK_LIST_CAP)), 'no +N more in the waiting list')
    } finally { await world.close() }
  })

  test('L4 cleanup without Claude: stopped tasks older than the limit are archived by --tidy', async () => {
    const world = makeWorld()
    try {
      // FORMAT.md, Archive: a block that is not done goes more than 3 days after updated=.
      block(world, { session: 'a4000501', title: 'Ended long ago', state: 'ended', steps: ['- [x] Check routes', '- [ ] Publish the report'] })
      block(world, { session: 'a4000502', project: 'docs-site', agent: 'antigravity', title: 'Crashed long ago', state: 'working', steps: ['- [~] Check links'] })
      world.jump('2d')
      block(world, { session: 'a4000503', title: 'Ended two days ago', state: 'ended', steps: ['- [x] Check routes', '- [ ] Publish the report'] })
      world.jump('2d')
      block(world, { session: 'a4000504', title: 'Still working', state: 'working', steps: ['- [~] Check routes'] })
      // A finished hand-kept task nobody has watched is not archived by a scheduled sweep (FORMAT.md, Archive).
      world.write('progress.md', world.read('progress.md') + '\n## notes\n### Hand-kept errand\n- [x] Water the plants\n')

      const first = await run(world, ['--tidy'])
      assert.equal(first.status, 0, first.stderr || first.stdout)
      assert.equal(first.stdout.trim(), EN.tidyMoved(2))
      const left = world.read('progress.md')
      for (const kept of ['Ended two days ago', 'Still working', 'Hand-kept errand']) assert.ok(left.includes(kept), kept)
      for (const gone of ['Ended long ago', 'Crashed long ago']) assert.ok(!left.includes(gone), gone)
      const archives = world.files().filter(name => /^progress-archive-\d{4}-\d{2}\.md$/.test(name))
      assert.equal(archives.length, 1, world.files().join(', '))
      const archived = world.read(archives[0])
      assert.ok(archived.startsWith(EN.archiveTitle), archived)
      for (const moved of ['Ended long ago', 'Check routes', 'Crashed long ago', 'Check links']) assert.ok(archived.includes(moved), moved)
      for (const stayed of ['Ended two days ago', 'Still working', 'Hand-kept errand']) assert.ok(!archived.includes(stayed), stayed)

      // A second sweep finds nothing more and changes nothing.
      const before = world.read('progress.md')
      const second = await run(world, ['--tidy'])
      assert.equal(second.status, 0, second.stderr || second.stdout)
      assert.equal(second.stdout.trim(), EN.tidyScheduledNothing)
      assert.equal(world.read('progress.md'), before)
      assert.equal(world.read(archives[0]), archived)
    } finally { await world.close() }
  })

  test('L4 5 MB file: the Codex hook takes under 1 s longer than on a small file, within the 3 s budget', async t => {
    // Two worlds, one with a small progress.md and one with a 5 MB one, and every hook call is
    // made on each of them in turn (small, big, small, big ...). Whatever else the machine is
    // doing then slows both alike, so the small file's times say how slow the machine is and the
    // difference says how slow the file is.
    // Both are made inside the try, so a failure making the second still closes the first.
    let small, big
    try {
      small = makeWorld()
      big = makeWorld()
      // The budget is the host's own limit (HOOK_TIMEOUTS in hooks/hook-safety.ts), so a change
      // there fails here instead of leaving this check pointing at an old figure.
      assert.equal(HOOK_TIMEOUT_MS, hookTimeout('antigravity'))
      // The Stop limit adds only the Codex app's 600 s wait (#1840), which a CLI Stop like these never starts.
      assert.equal(hookTimeout('codex', 'Stop'), hookTimeout('codex', 'UserPromptSubmit') + 600000)
      const call = (world, event, payload) => hook(world, 'codex', event, { session_id: 'l4-big-file-session', cwd: world.root, ...payload })
      // The first call installs the hooks into the isolated home. It is not what is timed.
      for (const world of [small, big]) {
        const warm = await call(world, 'UserPromptSubmit', { prompt: 'Warm up the hook', turn_id: 'warm-up' })
        assert.equal(warm.status, 0, warm.stderr || warm.stdout)
        const warmStop = await call(world, 'Stop', { turn_id: 'warm-up', last_assistant_message: 'Warmed up.' })
        assert.equal(warmStop.status, 0, warmStop.stderr || warmStop.stdout)
      }

      // 300 blocks (the D24 count), long enough to pass 5 MB: 100 working, 100 ended, 100 done.
      const projects = projectNames(20)
      const blocks = Array.from({ length: BLOCKS }, (_, index) => {
        const state = ['working', 'ended', 'done'][index % 3]
        const steps = Array.from({ length: 220 }, (_, step) => `- [x] Synthetic finished step ${step} with enough words to read like a real report line`)
        if (state === 'working') steps[0] = '- [~] Check the synthetic routes'
        return { project: projects[index % projects.length], text: blockText({ session: (0xe4100000 + index).toString(16), state, updated: big.now - HOUR, title: `Big task ${index}`, steps }) }
      })
      const own = big.read('progress.md')
      big.write('progress.md', fileOf(projects, blocks) + own)
      const size = Buffer.byteLength(big.read('progress.md'))
      assert.ok(size >= FIVE_MB, `${size} bytes`)
      // The marker line of the Codex session's own block (not one of the 300 synthetic blocks, which
      // also say agent=codex). A hook that runs past the host's limit queues its event and exits 0,
      // so a clean exit alone does not show that the event reached this file: each event has to
      // move the marker (its state and updated=), or else wait in the pending folder for the next run.
      const markerOf = text => text.split('\n').find(line => line.startsWith('<!-- auto ') && line.includes('resume=l4-big-file-session '))
      const marker = markerOf(big.read('progress.md'))
      assert.ok(marker, 'the warm-up wrote no block for the Codex session')

      // The wall time of several turns, each a prompt and its end. A loaded machine only ever adds
      // time, so the fastest run is the hook's own cost plus the least delay. A hook slow on this
      // file is slow in all of them.
      const spans = { small: { prompt: [], stop: [] }, big: { prompt: [], stop: [] } }
      const outcomes = []
      let lastMarker = marker, lastQueued = keptHookEvents(big).length
      for (let attempt = 0; attempt < 4; attempt++) {
        for (const [kind, event, payload] of [['prompt', 'UserPromptSubmit', { prompt: 'Review the synthetic routes' }], ['stop', 'Stop', { last_assistant_message: 'Checked the synthetic routes.' }]]) {
          for (const [label, world] of [['small', small], ['big', big]]) {
            const start = performance.now()
            const result = await call(world, event, { turn_id: `${label}-${attempt}`, ...payload })
            spans[label][kind].push(Math.round(performance.now() - start))
            assert.equal(result.status, 0, result.stderr || result.stdout)
            if (label === 'big') {
              // Applied (the block moved) or queued (one more event waits in the pending folder).
              // An event that did neither is lost. The whole marker line is compared, since a
              // prompt and an end can land in one second and leave updated= alone as it was.
              const current = markerOf(big.read('progress.md')), queued = keptHookEvents(big).length
              outcomes.push(current !== lastMarker ? 'applied' : queued > lastQueued ? 'queued' : 'lost')
              lastMarker = current
              lastQueued = queued
            }
          }
        }
      }
      // The hook worked in the big file: it lost none of its blocks, and none of the timed events.
      // On a loaded machine an event may wait in the pending folder for the next run, which is not a loss.
      const after = big.read('progress.md')
      assert.equal((after.match(/<!-- auto session=/g) ?? []).length, BLOCKS + 1)
      assert.notEqual(markerOf(after), marker, 'the timed events never reached the big file')
      // Every run prints what became of the timed events and how long they took, so a CI run records both.
      t.diagnostic(`5 MB file: timed events ${outcomes.join(', ')}; prompt ms big ${spans.big.prompt.join(' ')} small ${spans.small.prompt.join(' ')}; stop ms big ${spans.big.stop.join(' ')} small ${spans.small.stop.join(' ')}`)
      assert.ok(!outcomes.includes('lost'), `a timed event was neither applied nor queued (in order: ${outcomes.join(', ')})`)

      // The file's own cost is the big file's fastest run minus the small file's fastest run of the
      // same hook, taken in turn. An absolute 1 s cannot be the limit: on a loaded 4-vCPU runner
      // the small file alone took 1150 to 2095 ms (measured), and CI runs 3 test files at once on
      // 4 vCPUs. The 3 s budget stays absolute, because a hook past the host's limit loses its event.
      // #241 measured 0.8 to 1.8 s on a small file and 1.5 to 2.4 s on 5 MB, so the file added
      // about 0.7 s there, which this check allows: a pass does not show that slowdown is gone.
      const fastest = list => Math.min(...list)
      const note = `on ${size} bytes`
      for (const [kind, event] of [['prompt', 'UserPromptSubmit'], ['stop', 'Stop']]) {
        const bigRun = fastest(spans.big[kind]), smallRun = fastest(spans.small[kind])
        // #1323: child hook work has no counter; allow CI pauses in the fastest paired runs.
        const addedBudget = process.env.CI ? Math.max(2000, BIG_FILE_HOOK_MS) : BIG_FILE_HOOK_MS
        assert.ok(bigRun - smallRun < addedBudget, `${event}: big ${spans.big[kind].join(', ')} ms vs small ${spans.small[kind].join(', ')} ms ${note}`)
        assert.ok(bigRun < HOOK_TIMEOUT_MS, `${event} took ${bigRun} ms ${note}; the budget is ${HOOK_TIMEOUT_MS} ms (the host gives up after ${hookTimeout('codex', event)} ms)`)
      }
    } finally {
      // Both closes finish before either failure is reported.
      const closed = await Promise.allSettled([small?.close(), big?.close()])
      const failed = closed.filter(one => one.status === 'rejected').map(one => one.reason)
      if (failed.length) throw new AggregateError(failed, 'World cleanup failed')
    }
  })
})
