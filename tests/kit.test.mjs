// The life-cycle kit in tests/kit (#2140), on which the 0.26.0 fixes measure what they change. All data is made up.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context) } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error
    return next(`${specifier}.ts`, context)
  }
} })
import { parseProgress } from '../hooks/parse.ts'
import { ZH_TW } from '../hooks/i18n.ts'
import { EN } from '../hooks/strings-en.ts'
import { KIT_BASELINE_REF, KIT_OWNER_HUGE, KIT_TOLERANCE } from './e2e/lib/budget.mjs'
import { run, serve } from './e2e/lib/surfaces.mjs'
import { makeWorld } from './e2e/lib/world.mjs'
import { capsOf, OUTPUTS, verdictOf } from './kit/check-caps.mjs'
import { heavyProgress } from './kit/heavy-progress.mjs'
import { KIT_NOW } from './kit/heavy-text.ts'
import { home0251, isBoardOf } from './kit/home-0251.mjs'
import { standIn } from './kit/open-count.mjs'
import { boardScriptAt, closeBrowser, devtools, measurePage, settledDraw } from './kit/page-measure.mjs'
import { paneLines } from './kit/pane-lines.mjs'

const generator = fileURLToPath(new URL('./kit/heavy-progress.mjs', import.meta.url))

// Each test has worlds and a browser profile of its own and none asserts a time, so they run side by side: the file stays
// inside its board time budget.
describe('life-cycle kit', { concurrency: true }, () => {
  test('the huge preset is byte-identical on two runs', () => {
    // Two processes, so nothing kept in one run's memory can make the next one match.
    const once = () => {
      const result = spawnSync(process.execPath, [generator, '--preset', 'huge'], { maxBuffer: 8 * 1024 * 1024 })
      assert.equal(result.status, 0, String(result.stderr))
      return result.stdout
    }
    const first = once()
    assert.ok(first.equals(once()), 'two runs differ')
    assert.ok(Math.abs(first.length - 1_500_000) <= 15_000, `${first.length} bytes`)
    const text = first.toString('utf8')
    const rows = text.match(/^<!-- auto session=\S+ agent=codex state=ended /gm) ?? []
    assert.equal(rows.length, 296)
    const blockSessions = new Set([...text.matchAll(/^<!-- auto session=(\S+) /gm)].map(match => match[1]))
    const trailers = [...text.matchAll(/^### .* <!-- session=(\S+) -->$/gm)].map(match => match[1])
    assert.equal(trailers.length, 74)
    assert.deepEqual(trailers.filter(session => blockSessions.has(session)), [])
    const tasks = parseProgress(text).flatMap(project => project.tasks)
    assert.equal(tasks.length, 371)
    const noted = tasks.filter(task => task.title === 'Long notes')
    assert.equal(noted.length, 1)
    assert.equal(noted[0].steps.filter(step => step.status === 'waiting').length, 3)
    const noteBytes = Buffer.byteLength(text.slice(text.indexOf('### Long notes\n')).split('\n- [?]')[0], 'utf8')
    assert.ok(Math.abs(noteBytes - 191 * 1024) <= 2048, `${noteBytes} bytes of notes`)
  })

  test('a 0.25.1 home is built from the released fixture', async () => {
    const { world, board } = await home0251()
    try {
      const installed = readFileSync(board, 'utf8')
      assert.ok(isBoardOf(installed, '0.25.1'), 'the board is the one released as 0.25.1')
      assert.ok(!isBoardOf(installed, '0.25.0'))
      assert.equal(JSON.parse(readFileSync(join(dirname(board), 'install-codex.json'), 'utf8')).version, '0.25.1')
    } finally { await world.close() }
    // A checkout without the release's tag fails by name; it is not skipped.
    await assert.rejects(home0251({ version: '0.0.0' }), /The tag agent-board--v0\.0\.0 is not here/)
    await assert.rejects(boardScriptAt('0000000000000000000000000000000000000000'), /is not here/)
  })

  test('the stand-in browser counts launches and windows', async () => {
    // The two cases run side by side, each in a world of its own.
    await Promise.all([false, true].map(async fails => {
      const world = makeWorld()
      try {
        const opened = standIn(world, { fails })
        const first = await run(world, ['--serve'])
        assert.equal(first.status, 0, first.stderr)
        // Joins the board that run started, so that the world stops it.
        const server = await serve.start(world)
        await server.stop()
        const { launches, windows } = opened.read()
        if (fails) {
          assert.ok(launches >= 1, `launches=${launches}`)
          assert.equal(windows, 0)
        } else {
          assert.deepEqual({ launches, windows }, { launches: 1, windows: 1 })
          // The board says its window opened only once that window loaded the link; until then it waits, then prints one.
          assert.ok(first.stdout.includes(EN.boardPageWindowOpened), first.stdout)
        }
      } finally { await world.close() }
    }))
  })

  test('measures of huge on main are within 20% of the owner\'s numbers', async t => {
    const script = await boardScriptAt(KIT_BASELINE_REF)
    const measured = await measurePage({ text: now => heavyProgress('huge', { now }), script })
    t.diagnostic(`kit huge on ${KIT_BASELINE_REF.slice(0, 8)}: ${JSON.stringify(measured)}`)
    for (const [name, owner] of Object.entries(KIT_OWNER_HUGE)) {
      assert.ok(Math.abs(measured[name] - owner) <= owner * KIT_TOLERANCE, `${name}=${measured[name]}, owner ${owner}`)
    }
  })

  test('a command that did not exit 0 is never a pass', () => {
    for (const status of [null, 1]) {
      for (const caps of [{ lines: 40 }, {}]) {
        const { isPassing, line } = verdictOf('huge', 'print', { status, text: '' }, caps)
        assert.equal(isPassing, false)
        assert.match(line, /^FAIL /)
      }
    }
    assert.equal(verdictOf('huge', 'print', { status: 0, text: 'one\n' }, { lines: 40 }).isPassing, true)
  })

  test('a request to the headless browser ends when the browser goes or does not reply', async () => {
    const silent = () => ({ send() {} })
    const socket = silent()
    const closed = devtools(socket, new Promise(() => {}))('Page.navigate', {})
    socket.onclose()
    await assert.rejects(closed, /closed its connection/)
    await assert.rejects(devtools(silent(), Promise.resolve())('Page.navigate', {}), /exited/)
    await assert.rejects(devtools(silent(), new Promise(() => {}), { limitMs: 10 })('Runtime.evaluate', {}), /no reply to Runtime\.evaluate/)
  })

  test('the page frame alone is never read as a drawn board', () => {
    const read = settledDraw()
    const frame = { isBoardDrawn: false, elements: 215, visibleChars: 155 }
    for (let at = 0; at < 10; at++) assert.equal(read(frame, at), undefined)
    const drawn = { isBoardDrawn: true, elements: 24_219, visibleChars: 138_480 }
    for (let at = 10; at < 13; at++) assert.equal(read(drawn, at), undefined)
    assert.deepEqual(read(drawn, 13), { elements: 24_219, visibleChars: 138_480, firstDrawnMs: 10 })
  })

  test('closing the headless browser ends every process it started', async () => {
    const done = []
    const child = exitCode => ({ pid: 41, exitCode, kill: () => done.push('child') })
    const send = async method => { done.push(method) }
    const ends = { kill: (pid, signal) => done.push(`${pid} ${signal}`), killTree: pid => done.push(`tree ${pid}`) }
    await closeBrowser(child(null), Promise.resolve(), send, { platform: 'linux', ...ends })
    assert.deepEqual(done.splice(0), ['Browser.close', '-41 SIGKILL'])
    // On Windows the tree is ended while its first process still runs: a closed one leaves no way to find the others.
    await closeBrowser(child(null), Promise.resolve(), send, { platform: 'win32', ...ends })
    assert.deepEqual(done.splice(0), ['tree 41', 'child'])
    // A first process that already went (it handed over to another) leaves only the request to close.
    await closeBrowser(child(0), Promise.resolve(), send, { platform: 'win32', ...ends })
    assert.deepEqual(done.splice(0), ['Browser.close', 'child'])
  })

  test('check-caps --print and --watch stay within 40 and 24 lines on huge and match page counts (#2147)', async () => {
    assert.ok('watch' in OUTPUTS && 'pane' in OUTPUTS)
    const [{ boardScreen, boardText, emptyBoardState }, { serveModel }, { buildView }] = await Promise.all([
      import('../hooks/board.ts'),
      import('../hooks/serve.ts'),
      import('../hooks/view.ts'),
    ])
    const view = buildView(parseProgress(heavyProgress('huge')), [], null, KIT_NOW, 0, {}, ZH_TW)
    const model = serveModel(view, [], ZH_TW, new Set(), false, undefined, false, { now: KIT_NOW, repoOf: () => null, versions: { board: '', package: null }, unreadable: [] })
    const expectedNeeds = model.view.n - model.view.needs.handled.length
    const expectedWorking = model.view.working.length

    const printText = boardText(view, [], ZH_TW, { width: 80, isColor: false })
    const watchText = boardScreen(view, [], emptyBoardState, ZH_TW, { width: 80, isColor: false })
    for (const [kind, text, max] of [['print', printText, 40], ['watch', watchText, 24]]) {
      const verdict = verdictOf('huge', kind, { status: 0, text }, { lines: max })
      assert.equal(verdict.isPassing, true, verdict.line)
      assert.ok(capsOf(text).lines <= max)
      const firstLine = text.split('\n')[0] ?? ''
      assert.equal(Number(/●\s*(\d+)/.exec(firstLine)?.[1] ?? -1), expectedNeeds)
      assert.equal(Number(/▸\s*(\d+)/.exec(firstLine)?.[1] ?? -1), expectedWorking)
    }
  })

  test('paneLines counts rendered pane rows cleanly (#2147)', () => {
    const tree = {
      type: 'Box',
      props: { flexDirection: 'column' },
      children: [
        {
          type: 'Box',
          props: { flexDirection: 'row' },
          children: [
            { type: 'Text', props: {}, children: ['進度'] },
            { type: 'Button', props: {}, children: ['● 3 等你'] },
            { type: 'Button', props: {}, children: ['▸ 75 進行中'] },
          ],
        },
        { type: 'Button', props: {}, children: ['▸ 進行中 (75)'] },
        { type: 'Button', props: {}, children: ['▸ 296 項已停止'] },
      ],
    }
    assert.deepEqual(paneLines(tree), ['進度 ● 3 等你 ▸ 75 進行中', '▸ 進行中 (75)', '▸ 296 項已停止'])
  })
})
