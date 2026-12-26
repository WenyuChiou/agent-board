import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { EN } from '../../hooks/strings-en.ts'
import { makeWorld } from './lib/world.mjs'
import { block, hook } from './lib/writers.mjs'
import { inspectSurfaces, terminal, seenPageWithin, serve, run, command } from './lib/surfaces.mjs'
import { seenWithin, noSilentPress, noMachineIds } from './lib/expect.mjs'
import { PANE_MS, PAGE_MS } from './lib/budget.mjs'
import { readPrintedLink } from '../helpers/printed-link.mjs'

const seedAsk = (world, agent, extra = {}) => block(world, { agent, state: 'waiting', title: `Publish ${agent} report`, steps: ['- [?] Publish the synthetic report, OK?'], ...extra })

describe('L3 across agents and sessions', () => {
  test('L3 Codex: a new prompt leaves the open ask as [?], and the next report that still asks it shows it again', async () => {
    const world = makeWorld()
    try {
      const session = 'synthetic-open-ask-owner'
      assert.equal((await hook(world, 'codex', 'UserPromptSubmit', { session_id: session, prompt: 'Review routes' })).status, 0)
      const report = await run(world, ['--codex-report'], { input: JSON.stringify({ project: 'api-gateway', title: 'Review routes', state: 'waiting', steps: ['- [?] Publish the gateway, OK?', '- [ ] Check monitoring'] }) })
      assert.equal(report.status, 0, report.stderr)
      assert.match(world.read('progress.md'), /\[\?\] Publish the gateway, OK\?/)
      const result = await hook(world, 'codex', 'UserPromptSubmit', { session_id: session, turn_id: 'unrelated-turn', prompt: 'Also review the route metrics' })
      assert.equal(result.status, 0, result.stderr)
      assert.equal((world.read('progress.md').match(/<!-- auto /g) ?? []).length, 1)
      assert.match(world.read('progress.md'), /Check monitoring/)
      assert.match(world.read('progress.md'), /- \[\?\] Publish the gateway, OK\?/)
      const server = await serve.start(world)
      const isAsking = async wants => {
        for (const [surface, text] of Object.entries({ terminal: await terminal.screen(world), page: await server.page() })) {
          noMachineIds(text, world)
          // The page counts what waits on the flag of its Needs you section.
          const isShown = surface === 'page' ? /Needs you\s*1\b/.test(text) : /1\s+waiting/i.test(text)
          assert.equal(isShown, wants, surface)
        }
      }
      // The board cannot tell whether the new prompt answers it: the ask steps aside while the turn runs, and is back
      // when the next report still asks it (#2680).
      await isAsking(false)
      const again = await run(world, ['--codex-report'], { input: JSON.stringify({ project: 'api-gateway', title: 'Review routes', state: 'waiting', steps: ['- [?] Publish the gateway, OK?', '- [ ] Check monitoring'] }) })
      assert.equal(again.status, 0, again.stderr)
      await isAsking(true)
    } finally { await world.close() }
  })

  test('L3 archive then resume returns the task under its own project', async () => {
    const world = makeWorld()
    try {
      const session = 'synthetic-archive-owner'
      world.env.CODEX_THREAD_ID = session
      const payload = { project: 'api-gateway', title: 'Resume archived routes', state: 'ended', steps: ['- [ ] Check routes'] }
      assert.equal((await run(world, ['--codex-report'], { input: JSON.stringify(payload) })).status, 0)
      const before = await terminal.keys(world, 'i')
      const after = await terminal.keys(world, 'i a')
      noSilentPress({ surface: 'terminal', card: payload.title, button: 'a', before, after })
      assert.ok(!world.read('progress.md').includes(payload.title))
      const archives = world.files().filter(name => /progress-archive-.*\.md$/.test(name))
      assert.equal(archives.length, 1)
      assert.ok(world.read(archives[0]).includes(payload.title))
      assert.equal((await hook(world, 'codex', 'UserPromptSubmit', { session_id: session, cwd: world.root, prompt: 'Continue reviewing the archived routes' })).status, 0)
      const server = await serve.start(world)
      const rows = (await server.get('/api/board')).json().model.groups.flatMap(group => group.rows)
      assert.equal(rows.length, 1)
      assert.equal(rows[0].project, 'api-gateway')
      noMachineIds(await terminal.screen(world), world)
      noMachineIds(await server.page(), world)
    } finally { await world.close() }
  })

  test('L3 serve: opening the page twice reuses the open tab', async () => {
    const world = makeWorld()
    try {
      block(world)
      // Observe browser requests at the world's existing launch seam; never open a real tab.
      const before = world.read('agent-board.mjs')
      const seam = '((target, done) => done(false))('
      // Desktop opens now share the live-page launcher, so the static HTML seam is gone.
      assert.equal(before.split(seam).length - 1, 2)
      world.write('agent-board.mjs', before.split(seam).join('((target, done) => { process.stdout.write("E2E_BROWSER_REQUEST\\n"); done(true) })('))
      const server = await serve.start(world)
      const page = new URL(server.url)
      // Each poll names its page in x-board-page and says whether the page is visible in x-board-visible, as the real page does.
      const poll = (id, visible = '1') => fetch(new URL('/api/board', page), { headers: { 'x-board-token': page.searchParams.get('t'), 'x-board-page': id, 'x-board-visible': visible } })
      const leave = id => fetch(new URL('/api/page-gone', page), { method: 'POST', headers: { 'x-board-token': page.searchParams.get('t'), 'x-board-page': id, 'content-type': 'application/json' }, body: '{}' })
      // A real page asks every 3 seconds, so while a command runs the pages named here keep asking (every second); the window is never stretched for a slow machine.
      const keeping = async (pages, run) => {
        const inFlight = new Set()
        const tick = () => {
          const one = Promise.all(pages.map(([id, visible]) => poll(id, visible))).catch(() => {}).finally(() => inFlight.delete(one))
          inFlight.add(one)
          return one
        }
        await tick()
        const timer = setInterval(() => { void tick() }, 1000)
        // A poll still on its way when the command ends must land before the test goes on, or it could arrive after the next step.
        try { return await run() } finally { clearInterval(timer); await Promise.all([...inFlight]) }
      }
      const windows = output => ((typeof output === 'string' ? output : output.stdout).match(/E2E_BROWSER_REQUEST/g) ?? []).length
      // Both streams: the address line is on stdout, the note about the window on stderr.
      const serving = async () => {
        const result = await run(world, ['--serve', '--idle-minutes', '1'])
        assert.equal(result.status, 0, result.stderr || result.stdout)
        return result
      }
      const outputs = []
      outputs.push(await serving())
      // The terminal board reads the board from the running page too; that is not a window.
      assert.equal((await server.get('/api/board')).status, 200)
      outputs.push(await serving())
      assert.equal(windows(outputs[1]), 1, 'a script reading the board is not an open window')
      // The opened window loads the page and keeps asking, as a real one does.
      await server.page()
      outputs.push(await keeping([['page-zero', '1']], serving))
      // No window of this run loaded its page, so each start ends with a fresh one-use link, never
      // the page's reusable address (#1650).
      for (const [index, output] of outputs.entries()) {
        const note = index === 2 ? EN.boardPageAlreadyOpenLink : EN.boardPageLaunchedLink
        const { link } = readPrintedLink(output, { wordings: [EN.serveAt], copies: { stdout: 1, stderr: 1 }, secrets: [page.searchParams.get('t')] })
        assert.equal(output.stderr.trim(), note(link), output.stderr)
      }
      assert.equal(windows(outputs[0]), 1)
      assert.equal(windows(outputs[2]), 0, outputs[2])
      // The agent's own way to open the page (--html, the same code /agent-board uses) points at the open window too.
      const htmlRun = await keeping([['page-zero', '1']], () => run(world, ['--html']))
      assert.equal(htmlRun.status, 0, htmlRun.stderr || htmlRun.stdout)
      const html = htmlRun.stdout
      assert.equal(windows(html), 0, html)
      readPrintedLink(htmlRun, { wordings: [EN.boardPageAlreadyOpenLink], secrets: [page.searchParams.get('t')] })
      // A page that says it is leaving is no longer an open window: the next open starts one.
      assert.equal((await leave('page-zero')).status, 200)
      assert.equal(windows(await serving()), 1)
      // A page that left stays gone: a poll that was already on its way does not make it an open page again.
      assert.equal((await (await poll('page-zero')).json()).moved, true, 'a page that left must not come back')
      // A page in a hidden or minimized window that still asks is an open window too: the run brings it forward instead
      // of starting a second one (#2141).
      assert.equal(windows(await keeping([['page-one', '0']], () => command(world, ['--html']))), 0, 'a hidden page that still asks is an open window')
      // A visible page does.
      assert.equal(windows(await keeping([['page-one', '1']], () => command(world, ['--html']))), 0)
      // A newer page takes over: the older one is told it was replaced and stays replaced; the newer one keeps its board.
      assert.equal((await poll('page-two')).status, 200)
      assert.equal((await (await poll('page-one')).json()).moved, true, 'the older page is told the board moved')
      assert.equal((await (await poll('page-one')).json()).moved, true, 'a poll already on its way must not make the replaced page the newest again')
      const kept = await (await poll('page-two')).json()
      assert.equal(kept.moved, undefined)
      assert.ok(kept.model, 'the newer page still gets the board')
      // The replaced page leaving changes nothing: the board still counts the newer page, with no poll of it in between.
      assert.equal((await leave('page-one')).status, 200)
      const ping = await (await fetch(new URL('/api/ping', page), { headers: { 'x-board-token': page.searchParams.get('t') } })).json()
      assert.equal(typeof ping.pageAgo, 'number', 'one page leaving must not clear the page that is still open')
      assert.equal(windows(await keeping([['page-two', '1']], serving)), 0)
      // The last page leaving: the next open starts a window.
      assert.equal((await leave('page-two')).status, 200)
      assert.equal(windows(await command(world, ['--html'])), 1)
      // A page that stopped asking without leaving (a crash) stops counting once its last visible poll is old enough.
      assert.equal((await poll('page-three')).status, 200)
      world.env.AGENT_BOARD_PAGE_OPEN_MS = '1500'
      await new Promise(done => setTimeout(done, 1800))
      assert.equal(windows(await command(world, ['--html'])), 1, 'a page that stopped asking must not stop a window')
      noMachineIds(await server.page(), world)
    } finally { await world.close() }
  })

  test('across agents: an Antigravity ask answered from the terminal board leaves the page and --print', async () => {
    const world = makeWorld()
    let server
    try {
      seedAsk(world, 'antigravity')
      server = await serve.start(world)
      assert.match(await server.page(), /Publish the synthetic report/)
      const before = (await terminal.keys(world, ''))
      const after = (await terminal.keys(world, 'h'))
      noSilentPress({ surface: 'terminal', card: 'Publish antigravity report', button: 'h', before, after })
      await seenPageWithin(server, text => text.includes(EN.pgNothing), PAGE_MS)
      const screens = await inspectSurfaces(world, server)
      assert.match(screens.print, /\b0 waiting\b/)
      assert.match(screens.terminal, /\b0 waiting\b/)
      assert.ok(screens.page.includes(EN.pgNothing), screens.page)
    } finally {
      await world.close()
    }
  })

  test('across agents: a Hermes ask answered from the serve page leaves the terminal board', async () => {
    const world = makeWorld()
    let server, watch
    try {
      seedAsk(world, 'hermes')
      server = await serve.start(world)
      watch = terminal.watch(world)
      await watch.next(text => text.includes('Publish the synthetic report'), 10000)
      noSilentPress(await server.press('Publish the synthetic report', 'Already answered, hide'))
      const frame = await watch.next(text => text.match(/\b0 waiting\b/), PANE_MS)
      assert.ok(frame.elapsed <= PANE_MS)
      const screens = await inspectSurfaces(world, server)
      assert.match(screens.terminal, /\b0 waiting\b/)
    } finally {
      await world.close()
    }
  })

  for (const state of ['stopped', 'ended']) test(`across sessions: an ask of ${state === 'ended' ? 'an' : 'a'} ${state} session leaves the waiting count and stays with its task on the stopped shelf`, async () => {
    const world = makeWorld()
    let server
    try {
      seedAsk(world, 'grok', { state: state === 'stopped' ? 'waiting' : 'ended', updated: new Date(world.now - (state === 'stopped' ? 13 : 1) * 3600000).toISOString() })
      server = await serve.start(world)
      const screens = await inspectSurfaces(world, server)
      const model = (await server.get('/api/board')).json().model
      assert.equal(model.counts.waiting, 0, `${state}: Waiting on you still has ${model.counts.waiting}; terminal says:\n${screens.terminal}`)
      const row = model.stopped.find(one => one.title === 'Publish grok report')
      assert.ok(row, 'The task must be on Stopped')
      assert.match(JSON.stringify(row), /Publish the synthetic report/)
      assert.match(world.read('progress.md'), /Publish the synthetic report/)
    } finally {
      await world.close()
    }
  })

  test("across sessions: an archived session's questions are resolved or carried, never lost", async () => {
    const world = makeWorld()
    try {
      seedAsk(world, 'codex', { state: 'ended', updated: new Date(world.now - 4 * 86400000).toISOString() })
      const before = await terminal.keys(world, 'i down')
      const after = (await terminal.keys(world, 'i down a'))
      const files = world.files().filter(name => /progress-(archive-.*\.md|questions.*\.json)$/.test(name))
      const retained = [world.read('progress.md'), ...files.map(name => world.read(name))].join('\n')
      assert.match(retained, /Publish the synthetic report, OK\?/)
      // A refused archive is safe, but does not satisfy this journey's explicit
      // archive action. Keep that target in addition to the no-loss check.
      noSilentPress({ surface: 'terminal', card: 'Publish codex report', button: 'a', before, after })
      assert.ok(!world.read('progress.md').includes('Publish codex report'), `The source was retained instead of archived.\n${after}`)
      await inspectSurfaces(world)
    } finally { await world.close() }
  })

  test('across sessions: a resumed session takes its row back without a second row', async () => {
    const world = makeWorld()
    let server
    try {
      block(world, { agent: 'codex', state: 'ended', title: 'Resume gateway publishing', steps: ['- [ ] Publish routes'] })
      block(world, { agent: 'hermes', session: 'b2000002', project: 'research-hub', title: 'Summarize citations' })
      server = await serve.start(world)
      const before = (await server.get('/api/board')).json().model
      assert.equal(before.stopped.filter(one => one.title === 'Resume gateway publishing').length, 1)
      block(world, { agent: 'codex', state: 'working', title: 'Resume gateway publishing', steps: ['- [~] Publish routes'] })
      // The resumed task is a row under Working now, in place of its line on the shelf of stopped work.
      await server.openView('working')
      await seenPageWithin(server, text => text.includes('Resume gateway publishing'), PAGE_MS, { read: async () => { await server.page(); return server.dom.section('working') } })
      const after = (await server.get('/api/board')).json().model
      const rows = [...after.groups.flatMap(group => group.rows), ...after.stopped]
      assert.equal(rows.filter(one => one.title === 'Resume gateway publishing').length, 1)
      assert.equal(after.stopped.filter(one => one.title === 'Resume gateway publishing').length, 0)
      assert.equal((world.read('progress.md').match(/session=a1000001 agent=/g) ?? []).length, 1)
      await inspectSurfaces(world, server)
    } finally {
      await world.close()
    }
  })

  test('across sessions: turn-start hooks push only the three relevant board changes once and stay silent on unrelated changes (#869)', async () => {
    const world = makeWorld()
    try {
      const session = 'synthetic-push-owner-869'
      const { createHash } = await import('node:crypto')
      const owner = createHash('sha256').update(`codex:${session}`).digest('hex').slice(0, 8)
      world.env.CODEX_THREAD_ID = session
      const report = await run(world, ['--codex-report'], {
        input: JSON.stringify({
          project: 'api-gateway',
          title: 'Frontend integration',
          state: 'waiting',
          steps: ['- [>] Waiting on Backend schema migration'],
        }),
      })
      assert.equal(report.status, 0, report.stderr)

      // Unrelated changes: a question for the person and an unrelated done block.
      block(world, { project: 'api-gateway', agent: 'claude', session: '11112222', state: 'waiting', title: 'Design review', steps: ['- [?] Should the header be sticky?'] })
      block(world, { project: 'api-gateway', agent: 'gemini', session: '33334444', state: 'done', title: 'Docs cleanup', steps: ['- [x] Fix broken links'] })

      const silentTurn = await hook(world, 'codex', 'UserPromptSubmit', { session_id: session, turn_id: 'turn-silent', prompt: 'Continue frontend' })
      assert.equal(silentTurn.status, 0, silentTurn.stderr)
      assert.equal(silentTurn.stdout, '', 'unrelated board changes must not be pushed at turn start')

      // Relevant changes: a question for this session, a hand-off, and the waited-on task finishing.
      block(world, { project: 'api-gateway', agent: 'claude', session: '77778888', state: 'waiting', title: 'Auth contract', steps: [`- [?] @${owner} does frontend send Bearer tokens?`] })
      block(world, { project: 'api-gateway', agent: 'claude', session: '55556666', state: 'done', title: 'Backend schema migration', steps: [`- [x] Added user_id column — Handed to ${owner}`] })

      const pushedTurn = await hook(world, 'codex', 'UserPromptSubmit', { session_id: session, turn_id: 'turn-pushed', prompt: 'Check backend status' })
      assert.equal(pushedTurn.status, 0, pushedTurn.stderr)
      const output = JSON.parse(pushedTurn.stdout)
      const context = output.hookSpecificOutput.additionalContext
      assert.ok(context.includes('Auth contract'), context)
      assert.ok(context.includes('Backend schema migration'), context)
      assert.ok(!context.includes('Design review'), context)
      assert.ok(!context.includes('Docs cleanup'), context)

      // Pure unit check on sessionPushNote for all three kinds and noise exclusion.
      const { registerHooks } = await import('node:module')
      const resolver = registerHooks({ resolve(specifier, context, next) {
        try { return next(specifier, context) } catch (error) {
          if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error
          return next(`${specifier}.ts`, context)
        }
      } })
      let sessionPushNote, parseProgress
      try {
        ;({ sessionPushNote } = await import('../../hooks/others.ts'))
        ;({ parseProgress } = await import('../../hooks/parse.ts'))
      } finally { resolver.deregister() }
      const pureProjects = parseProgress(world.read('progress.md'))
      const pureOwn = { sessionId: owner, agent: 'codex', resume: session, steps: ['- [>] Waiting on Backend schema migration'] }
      const pureFirst = sessionPushNote(pureProjects, ['api-gateway'], pureOwn, new Set(), Date.now(), EN)
      assert.ok(pureFirst.note !== null)
      assert.equal(pureFirst.keys.length, 3)
      assert.equal(sessionPushNote(pureProjects, ['api-gateway'], pureOwn, new Set(pureFirst.keys), Date.now(), EN).note, null)

      // Next turn-start must not push the same changes a second time.
      const nextTurn = await hook(world, 'codex', 'UserPromptSubmit', { session_id: session, turn_id: 'turn-next', prompt: 'Wrap up' })
      assert.equal(nextTurn.status, 0, nextTurn.stderr)
      assert.equal(nextTurn.stdout, '', 'already pushed changes must not be pushed again')
    } finally {
      await world.close()
    }
  })
})
