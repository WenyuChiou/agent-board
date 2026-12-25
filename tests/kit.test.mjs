// The life-cycle kit in tests/kit (#2140), on which the 0.26.0 fixes measure what they change. All data is made up.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { parseProgress } from '../hooks/parse.ts'
import { EN } from '../hooks/strings-en.ts'
import { KIT_BASELINE_REF, KIT_OWNER_HUGE, KIT_TOLERANCE } from './e2e/lib/budget.mjs'
import { seenWithin } from './e2e/lib/expect.mjs'
import { run, serve } from './e2e/lib/surfaces.mjs'
import { makeWorld } from './e2e/lib/world.mjs'
import { block } from './e2e/lib/writers.mjs'
import { setupPrograms } from './helpers/setup-programs.mjs'
import { cleanupUpdate, finishWorld, reportUpdate, runUpdateMode, updateOf, verdictOf } from './kit/check-caps.mjs'
import { companionMinimum, companionPlan, DAY, heavyCompanions, isCompanionName, PLAIN_BOARD, readCompanions, unchangedLook, writeCompanions } from './kit/heavy-companions.mjs'
import { heavyProgress, KIT_NOW } from './kit/heavy-progress.mjs'
import { hidePage } from './kit/hidden-page.mjs'
import { home0251, isBoardOf } from './kit/home-0251.mjs'
import { standIn } from './kit/open-count.mjs'
import { companionsOf } from './kit/open-time.mjs'
import { isReleaseScript, itemFault, itemRoute, scriptSettings, skipOrFail, updateText, workerText } from './kit/lifecycle-checks.mjs'
import { BrowserStartError, boardScriptAt, closeBrowser, coldOpenMs, devtools, measurePage, pageTimes, readInBrowser, settledDraw, withBarePage } from './kit/page-measure.mjs'

const generator = fileURLToPath(new URL('./kit/heavy-progress.mjs', import.meta.url))
const execFileAsync = promisify(execFile)

// Each test has worlds and a browser profile of its own and none asserts a time, so they run side by side: the file stays
// inside its board time budget.
describe('life-cycle kit', { concurrency: true }, () => {
  test('the huge preset is byte-identical on two runs', async () => {
    // Two processes, so nothing kept in one run's memory can make the next one match, one after the other, so that the time
    // of a run cannot either. Neither blocks the tests beside this one.
    // A run that does not exit 0 rejects, with what it wrote to stderr.
    const once = async () => (await execFileAsync(process.execPath, [generator, '--preset', 'huge'], { encoding: 'buffer', maxBuffer: 8 * 1024 * 1024 })).stdout
    const first = await once()
    assert.ok(first.equals(await once()), 'two runs differ')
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

  test('an update stops the board it served before its world is closed, and a failed cleanup still prints the verdict', async () => {
    const calls = []
    const world = { close: async () => { calls.push('close') } }
    assert.equal(await finishWorld({ world, stop: async () => { calls.push('stop') } }), undefined)
    assert.deepEqual(calls, ['stop', 'close'])
    // A failed stop still closes the world, and a failed close is returned, not thrown.
    calls.length = 0
    const busy = new Error("EBUSY: resource busy or locked, rmdir 'home/.claude'")
    const failing = { close: async () => { calls.push('close'); throw busy } }
    assert.equal(await finishWorld({ world: failing, stop: async () => { calls.push('stop') } }), busy)
    assert.deepEqual(calls, ['stop', 'close'])
    // When both fail, both errors are kept.
    calls.length = 0
    const both = await finishWorld({ world: failing, stop: async () => { calls.push('stop'); throw new Error('no stop') } })
    assert.match(String(both?.message), /stop failed: no stop; close failed: EBUSY/)
    assert.deepEqual(calls, ['stop', 'close'])
    const out = [], err = []
    const passing = { status: 0, text: 'Agent Board 0.25.2', firstMs: 100, openMs: 1000, errors: '', all: '', cleanupError: busy }
    assert.equal(reportUpdate(passing, { out: text => out.push(text), err: text => err.push(text) }), 1)
    assert.match(out.join(''), /^PASS update /)
    assert.match(err.join(''), /Cleanup failed after the verdict: .*EBUSY/)
    out.length = err.length = 0
    assert.equal(reportUpdate({ ...passing, cleanupError: undefined }, { out: text => out.push(text), err: text => err.push(text) }), 0)
    assert.deepEqual(err, [])
    // The run mode: the verdict line is written before the cleanup error, and a failed cleanup exits 1.
    const order = []
    assert.equal(await runUpdateMode({ update: async () => passing, out: text => order.push(['out', text]), err: text => order.push(['err', text]) }), 1)
    assert.deepEqual(order.map(([kind]) => kind), ['out', 'err'])
    assert.match(order[0][1], /^PASS update /)
  })

  test('an update stops the board of its own data folder in its world, and a stop that exits non-zero is a cleanup failure (#2246)', async () => {
    const calls = []
    const world = { env: { KIT: '1' }, root: 'world-root', close: async () => { calls.push(['close']) } }
    const run = status => async (file, args, options) => { calls.push(['run', args, options]); return { status, stdout: '', stderr: status ? 'no board answered' : '' } }
    assert.equal(await cleanupUpdate({ world, launcher: 'launcher.mjs', dataDir: 'data', run: run(0) }), undefined)
    assert.deepEqual(calls, [['run', ['launcher.mjs', '--stop', '--data-dir', 'data'], { env: { KIT: '1' }, cwd: 'world-root' }], ['close']])
    calls.length = 0
    const failed = await cleanupUpdate({ world, launcher: 'launcher.mjs', dataDir: 'data', run: run(1) })
    assert.match(String(failed?.message), /--stop exited 1: no board answered/)
    assert.deepEqual(calls.map(([kind]) => kind), ['run', 'close'], 'a failed stop still closes the world')
  })

  test('an update cleans up after its launch in the same world and data folder, even when the launch fails, and the command runs through the run mode (#2246)', async () => {
    const calls = []
    const world = { root: 'world-root' }
    const home = async () => ({ world, board: 'data/board.json' })
    const cleanup = async ({ world: cleaned, launcher, dataDir }) => { calls.push(['cleanup', cleaned, launcher, dataDir]) }
    const passing = { status: 0, text: 'Agent Board 0.25.2' }
    const started = async ({ at }) => { at.launcher = 'launcher.mjs'; calls.push(['launch']); return passing }
    assert.equal(await updateOf({ home, launch: started, cleanup }), passing)
    assert.deepEqual(calls, [['launch'], ['cleanup', world, 'launcher.mjs', 'data']])
    calls.length = 0
    await assert.rejects(updateOf({ home, launch: async ({ at }) => { at.launcher = 'launcher.mjs'; throw new Error('no board') }, cleanup }), /no board/)
    assert.deepEqual(calls, [['cleanup', world, 'launcher.mjs', 'data']], 'a failed launch is still cleaned up')
    const busy = new Error('EBUSY')
    assert.equal((await updateOf({ home, launch: async () => ({ ...passing }), cleanup: async () => busy })).cleanupError, busy)
    // The command line: `--mode update-0251` sets the exit code from the run mode, nothing else.
    const source = readFileSync(new URL('./kit/check-caps.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n')  // a CRLF checkout reads the same
    assert.ok(source.includes("argument('--mode') === 'update-0251') {\n  process.exitCode = await runUpdateMode({ out: "), '--mode update-0251 runs through runUpdateMode')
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

  test('the cold-open total runs from before the browser launch through the first drawn frame', () => {
    assert.equal(coldOpenMs({ beforeLaunchMs: 1200, startMs: 800, firstDrawnMs: 1500 }), 3500)
    assert.equal(coldOpenMs({ startMs: 800, firstDrawnMs: 1500 }), 2300)
  })

  test('the times of a page are counted from its navigation, and one the browser never had is a question mark', () => {
    const times = { origin: 1000, asked: 12.4, answered: 20.6, dataAsked: 31 }
    assert.equal(pageTimes(times, 900), 'page asked at 112 and answered at 121; data asked at 131 and answered at ?')
    assert.equal(pageTimes(undefined, 900), 'page asked at ? and answered at ?; data asked at ? and answered at ?')
  })

  // Each page's data comes 1,500 ms late in turn: a slow first page is told and not counted, a slow page of our own is.
  test("a page opened first in the measuring browser takes its wait out of the next page's draw, and that page's own wait stays in (#2531)", async () => {
    const slowPage = async fn => {
      const server = createServer((request, answer) => {
        const isData = request.url === '/api/board'
        const end = () => answer.end(isData ? 'late' : '<!doctype html><title>late</title><div id="board"></div><script>fetch("/api/board").then(one => one.text()).then(text => { document.getElementById("board").append(document.createElement("p")) })</script>')
        answer.setHeader('content-type', isData ? 'text/plain' : 'text/html')
        if (isData) setTimeout(end, 1500)
        else end()
      })
      try {
        await new Promise((done, failed) => { server.once('error', failed); server.listen(0, '127.0.0.1', done) })
        return await fn(`http://127.0.0.1:${server.address().port}/`)
      } finally { server.closeAllConnections(); await new Promise(done => server.close(done)) }
    }
    const options = { limitMs: 60_000, pollMs: 20 }
    const { late, quick } = await slowPage(slow => withBarePage(async bare => ({
      late: await readInBrowser(slow, { ...options, first: bare }), quick: await readInBrowser(bare, { ...options, first: slow }),
    })))
    assert.ok(late.firstDrawnMs >= 1500, `the slow page drew after ${late.firstDrawnMs} ms`)
    // With the first page's wait in it, the second time holds the whole first one and more. A slow computer makes both longer.
    assert.ok(quick.firstPage.firstDrawnMs >= 1500 && quick.firstDrawnMs < quick.firstPage.firstDrawnMs, `after a slow first page (${quick.firstPage.firstDrawnMs} ms) the quick one drew after ${quick.firstDrawnMs} ms`)
    // Each read is of its own page, not of the one that was there before it.
    assert.equal(quick.visibleChars > late.visibleChars, true)
  })

  test('only a browser that never started or connected is a start failure', async () => {
    // Node refuses the browser's flags and exits at once, before any debugging port exists.
    await assert.rejects(readInBrowser('http://127.0.0.1:1/', { executable: process.execPath, limitMs: 3000, pollMs: 10 }), error => error instanceof BrowserStartError)
    await assert.rejects(readInBrowser('http://127.0.0.1:1/', { executable: '' }), error => !(error instanceof BrowserStartError))
  })

  // The board answers a waiting page when the clock's minute turns, and the open command's first request is what wakes the
  // page, just before the mark is made (#2426: both failed runs had a minute's end inside the step).
  test('a minimized page still hears the front mark when the minute turns just before it', async () => {
    const world = makeWorld()
    try {
      block(world, { agent: 'codex', resume: '60300000-2222-4333-8444-555555555555', dir: world.root, title: 'Synthetic gateway', steps: ['- [~] Check the routes'] })
      const server = await serve.start(world)
      const page = await hidePage(server, { limitMs: 20_000 })
      try {
        const jumped = world.jump('1m')
        // The board's process reads the moved clock a moment later. A real minute that ends here is not the jump.
        await seenWithin(async () => (await server.get('/api/board')).json().now, now => now >= jumped, 5000)
        assert.equal((await server.post('/api/open-link', {})).status, 200)
        await seenWithin(() => page.answers.length, count => count > 0, 5000)
        assert.equal(page.answers[0], '200 no mark', 'the waiting request was answered for the new minute')
        const { mark } = (await server.post('/api/front', {})).json()
        assert.match(mark, /^[0-9a-f]{12}$/)
        assert.equal((await page.held)?.front, mark, 'page answers: ' + page.answers.join('; '))
      } finally { await page.stop() }
    } finally { await world.close() }
  })

  test('a minimized page takes no front mark from an answer that is not 200', async () => {
    let asked = 0
    const board = createServer((_, answer) => {
      answer.writeHead(++asked === 1 ? 200 : 500, { etag: '"synthetic"', 'content-type': 'application/json' })
      answer.end(JSON.stringify({ front: 'synthetic-mark' }))
    })
    await new Promise(done => board.listen(0, '127.0.0.1', done))
    try {
      const page = await hidePage({ url: 'http://127.0.0.1:' + board.address().port + '/?t=synthetic' })
      assert.equal(await page.held, null)
      assert.deepEqual(page.answers, ['500'])
    } finally {
      board.closeAllConnections()
      await new Promise(done => board.close(done))
    }
  })

  test('the item route is the known missing one only when it answers 404 with an empty object', () => {
    assert.equal(itemRoute({ status: 200, body: '{}' }), 'served')
    assert.equal(itemRoute({ status: 404, body: '{}' }), 'absent')
    for (const fault of [{ status: 500, body: '{}' }, { status: 404, body: 'Not found' }, { status: 400, body: '{}' }, null]) assert.equal(itemRoute(fault), 'error')
    assert.doesNotMatch(itemFault({ status: 500 }), /first API bytes|first API ms|list line characters|full notes|item open|JSON ms/)
  })

  test('the plugin worker text is read from result.text and a top-level text is refused', () => {
    assert.equal(workerText({ state: {}, result: { text: 'done\n' } }), 'done\n')
    for (const bad of [{ text: 'done' }, { state: {}, result: null }, { state: {}, result: {} }, null]) assert.throws(() => workerText(bad), /result\.text/)
  })

  test('the installed script is the release bytes below its header line, and not an older release', () => {
    assert.ok(isReleaseScript('// header\nbody\n', 'body\n'))
    assert.ok(isReleaseScript('// header\nbody\n', 'globalThis.AGENT_BOARD = {}\nbody\n'))
    assert.ok(!isReleaseScript('// header\nbody 0.25.1\n', 'body 0.26.0\n'))
  })

  test('a step the walk could not take fails on CI and is skipped by name elsewhere (#2475)', () => {
    const step = { skip: reason => 'skipped: ' + reason }
    assert.throws(() => skipOrFail(step, 'no window here', { CI: 'true' }), /skipped on CI.*no window here/)
    assert.equal(skipOrFail(step, 'no window here', {}), 'skipped: no window here')
  })

  test('the text of an update is all it printed before its question, or before the board when it asks nothing (#2475)', () => {
    const board = 'Progress  ⚠ 0 need you\n\nNothing needs you\n'
    const said = (stdout, asked, stderr = '') => updateText({ stdout, stderr }, asked, 'Progress')
    assert.equal(said('Checking\nUpdate now? [y/N] \nUpdated\n' + board, 'Update now? [y/N] '), 'Checking\nUpdate now? [y/N] ')
    assert.equal(said('Checking\nUpdated\n' + board), 'Checking\nUpdated\n')
    const long = 'Progress of the update: one more line\n'.repeat(1000)
    assert.equal(said(long + board), long)
    assert.equal(said('Checking\nUpdated\n'), 'Checking\nUpdated\n')
    assert.equal(said(board), '')
    // What goes to the error stream counts too, with a question and without one.
    assert.equal(said('Checking\n' + board, undefined, long), 'Checking\n' + long)
    assert.equal(said('Update now? [y/N] \n' + board, 'Update now? [y/N] ', long), 'Update now? [y/N] ' + long)
  })

  test('the first line of an installed script gives its language and progress file, and a line without them is refused (#2475)', () => {
    assert.deepEqual(scriptSettings('globalThis.AGENT_BOARD = {"hookVersion":1,"path":"C:\\\\home\\\\progress.md","lang":"zh-TW"}\nbody\n'), { lang: 'zh-TW', path: 'C:\\home\\progress.md' })
    for (const bad of ['', '// header\nbody\n', 'body\nglobalThis.AGENT_BOARD = {"lang":"en"}\n']) assert.throws(() => scriptSettings(bad), /starts with its settings/)
  })

  test('a made-up computer finds no claude or codex but its own where the folder of Node holds one (#2475)', () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-board-kit-programs-'))
    try {
      const isWindows = process.platform === 'win32', node = basename(process.execPath), folder = join(root, 'node')
      const real = isWindows ? ['claude.cmd', 'codex.exe'] : ['claude', 'codex']
      mkdirSync(folder)
      for (const name of [node, ...real]) writeFileSync(join(folder, name), 'never started')
      const env = { PATH: 'elsewhere' }
      setupPrograms(root, env, ['codex'], folder)
      const [own, ...others] = env.PATH.split(delimiter)
      assert.deepEqual(readdirSync(own).filter(name => /^codex(?:\.cmd)?$/.test(name)).length, 1)
      for (const other of others.filter(existsSync)) assert.deepEqual(readdirSync(other).filter(name => /^(?:claude|codex)(?:\.\w+)?$/i.test(name)), [], other)
      assert.ok(others.some(other => other.startsWith(root) && existsSync(join(other, node))), 'Node itself is still found')
      assert.deepEqual(readdirSync(folder).sort(), [node, ...real].sort())
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})

// A browser that is still starting can leave its first /json/list request hanging; that request counts as no answer yet, so
// the read asks again until its limit instead of failing on the first slow answer (#2416). `readInBrowser` waits through
// `browserTarget`; a stand-in browser here is a profile folder naming a local server's port.
const standInBrowser = async (answers) => {
  const profile = mkdtempSync(join(tmpdir(), 'agent-board-kit-probe-'))
  let asked = 0
  const held = []
  const server = createServer((request, answer) => {
    if (request.url !== '/json/list') return answer.end('[]')
    asked += 1
    if (!answers(asked)) return held.push(answer)
    answer.setHeader('content-type', 'application/json')
    answer.end(JSON.stringify([{ type: 'background_page' }, { type: 'page', webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/page/one' }]))
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  writeFileSync(join(profile, 'DevToolsActivePort'), `${server.address().port}\n/devtools/browser/one\n`)
  return {
    profile, asked: () => asked,
    close: async () => {
      for (const answer of held) answer.destroy()
      await new Promise(done => server.close(done))
      rmSync(profile, { recursive: true, force: true })
    },
  }
}

test('the browser read asks /json/list again after a request that hangs, and finds the page (#2416)', async () => {
  const kit = await import('./kit/page-measure.mjs')
  assert.equal(typeof kit.browserTarget, 'function', 'the wait for the browser page is its own step')
  const browser = await standInBrowser(asked => asked > 1)
  try {
    const target = await kit.browserTarget({ profile: browser.profile, until: Date.now() + 10_000, probeMs: 200 })
    assert.equal(target?.webSocketDebuggerUrl, 'ws://127.0.0.1:1/devtools/page/one', 'the next request finds the page')
    assert.equal(browser.asked(), 2, 'a request that hung past its time was asked again, once')
  } finally { await browser.close() }
})

test('a browser whose /json/list never answers ends as no page within the read\'s limit (#2416)', async () => {
  const kit = await import('./kit/page-measure.mjs')
  assert.equal(typeof kit.browserTarget, 'function', 'the wait for the browser page is its own step')
  const browser = await standInBrowser(() => false)
  try {
    const started = Date.now()
    await assert.rejects(kit.browserTarget({ profile: browser.profile, until: started + 1_000, probeMs: 300 }), /gave no page/)
    assert.ok(Date.now() - started < 2_500, `it gave up near its limit, not after a 10 s probe (${Date.now() - started} ms)`)
    assert.ok(browser.asked() >= 2, `it asked more than once (${browser.asked()})`)
  } finally { await browser.close() }
})

test('the probe for the browser page treats a refused /json/list request as no answer yet (#2416)', async () => {
  const kit = await import('./kit/page-measure.mjs')
  assert.equal(typeof kit.pageTarget, 'function', 'the probe for the page is its own step')
  const closed = createServer()
  await new Promise(done => closed.listen(0, '127.0.0.1', done))
  const { port } = closed.address()
  await new Promise(done => closed.close(done))
  assert.equal(await kit.pageTarget(port, 500), undefined, 'a refused request is no answer yet')
})

// The companion files of a used home (#417), on a small count: the time of the 14,000-file home is measured by
// tests/kit/open-time.mjs --companions, and no limit on it is asserted here (a limit comes with the storage change).
describe('companion files of a heavy home', () => {
  const SMALL = 420
  const made = (options = {}) => heavyCompanions('heavy', { files: SMALL, board: PLAIN_BOARD, ...options })

  test('the mix of the measured home is the plan at 14,000 files, and a smaller count keeps its shape', () => {
    assert.deepEqual(companionPlan(), { files: 14_000, records: 4795, asked: 247, answeredOld: 850, archivedOld: 1259, goneOld: 1122, young: 1317, youngResolved: 439, youngArchived: 439, youngGone: 439, resolved: 1289, archived: 1698, retired: 4548, copies: 6493, receipts: 2959 })
    const small = companionPlan(SMALL)
    assert.equal(small.files, SMALL)
    assert.equal(small.records, small.asked + small.answeredOld + small.archivedOld + small.goneOld + small.young)
    assert.equal(small.retired + small.copies + small.receipts, SMALL)
    assert.throws(() => companionPlan(50), /at least 120/)
  })

  test('each preset has the minimum it advertises: it makes a home there and refuses one file fewer', () => {
    for (const preset of ['heavy', 'huge']) {
      const least = companionMinimum(preset)
      assert.ok(least >= 120)
      const home = heavyCompanions(preset, { files: least })
      assert.equal(home.files.size, least)
      assert.throws(() => heavyCompanions(preset, { files: least - 1 }), new RegExp(`at least ${least} files for the ${preset} preset`))
    }
  })

  test('--companions takes no number for 14,000, and refuses zero, a word, a fraction and a number below the minimum', () => {
    assert.equal(companionsOf(['--preset', 'huge'], 'huge'), 0)
    assert.equal(companionsOf(['--companions'], 'huge'), 14_000)
    assert.equal(companionsOf(['--companions', '--runs', '1'], 'huge'), 14_000)
    assert.equal(companionsOf(['--companions', '2000'], 'huge'), 2000)
    for (const bad of ['0', 'abc', '1.5', '-3', String(companionMinimum('heavy') - 1)]) assert.throws(() => companionsOf(['--companions', bad], 'heavy'), /whole number of at least/, bad)
  })

  test('two runs give the same bytes, and another seed does not', () => {
    const first = made(), second = made()
    assert.equal(first.board, second.board)
    assert.equal(first.ledger, second.ledger)
    assert.deepEqual([...first.files], [...second.files])
    assert.notEqual(made({ seed: 418 }).ledger, first.ledger)
  })

  test('the real readers accept every file, and each kind has the count that was asked for', () => {
    const home = made()
    const read = readCompanions(home)
    const { plan } = home
    assert.deepEqual(read.refused, [])
    assert.equal(home.files.size, SMALL)
    assert.deepEqual({ records: read.records, captures: read.captures.length, retired: read.retired.length, consumed: read.consumed, receipts: read.receipts }, { records: plan.records, captures: plan.copies, retired: plan.retired, consumed: 0, receipts: plan.receipts })
    // The ledger's own flags: asked now, and the closed ones by how they ended and how old they are.
    const old = record => KIT_NOW - record.firstObserved > 30 * DAY
    const closed = read.ledger.records.filter(record => !(record.isWaiting && record.isPresent))
    assert.equal(read.ledger.records.length - closed.length, plan.asked)
    assert.equal(closed.filter(record => record.isUnresolved === false && old(record)).length, plan.answeredOld)
    assert.equal(closed.filter(record => record.isUnresolved && record.isArchived && old(record)).length, plan.archivedOld)
    assert.equal(closed.filter(record => record.isUnresolved && !record.isArchived && old(record)).length, plan.goneOld)
    assert.equal(closed.filter(record => !old(record)).length, plan.young)
    // Some answered questions carry a producer token, and every closed question has its retired proof.
    assert.ok(read.ledger.records.some(record => record.isUnresolved === false && record.producer))
    assert.equal(read.retired.length, closed.length)
    // An archive copy holds the question as it stood while its block still asked, before the block was taken away: asked and
    // present, where the ledger's record of it is gone.
    const archives = read.captures.filter(capture => capture.disposition === 'archived')
    assert.equal(archives.length, plan.archived)
    for (const { record } of archives) {
      assert.deepEqual([record.isWaiting, record.isPresent], [true, true], 'an archive copy holds the record before its block went')
      const now = read.ledger.records.find(other => other.id === record.id)
      assert.deepEqual([now.isWaiting, now.isPresent, now.isArchived], [false, false, true])
    }
    // Every file name is one the real code writes, the ledger's included.
    assert.ok([...home.files.keys(), home.ledgerName].every(isCompanionName))
    assert.equal(home.ledgerName, 'progress-questions.json')
  })

  test('opening the home asks for nothing new: an unchanged look queues no copy and no proof, and a missing copy is seen', () => {
    for (const home of [made(), heavyCompanions('huge', { files: companionMinimum('huge') })]) {
      const look = unchangedLook(home)
      assert.deepEqual({ ...look, ledger: undefined }, { isSettled: true, queued: 0, retiring: 0, isChanged: false, refused: [], ledger: undefined })
    }
    // The check is not blind: with the copies of the unresolved questions gone, the look would queue each of them.
    const home = made()
    const without = { ...home, files: new Map([...home.files].filter(([name]) => !name.includes('-questions-source-'))) }
    const look = unchangedLook(without)
    assert.equal(look.isSettled, false)
    assert.equal(look.queued, home.plan.records - home.plan.resolved)
  })

  test('the board lists as open questions the ones its ledger says are asked, and a plain read changes no file', async () => {
    const world = makeWorld()
    try {
      const counts = await writeCompanions(world, 'heavy', { files: SMALL, board: PLAIN_BOARD })
      const contents = () => new Map(world.files().filter(name => { try { world.read(name); return true } catch { return false } }).map(name => [name, world.read(name)]))
      const before = contents()
      assert.equal([...before.keys()].filter(isCompanionName).length, SMALL + 1)
      const result = await run(world, ['--json'])
      assert.equal(result.status, 0, result.stderr)
      const document = JSON.parse(result.stdout)
      assert.deepEqual(document.notices, [])
      const ledger = JSON.parse(world.read('progress-questions.json'))
      const asked = ledger.records.filter(record => record.isWaiting && record.isPresent).map(record => record.source.text).sort()
      assert.equal(asked.length, counts.plan.asked)
      assert.deepEqual(document.needs.filter(one => one.kind === 'question').map(one => one.text).sort(), asked)
      assert.equal(document.counts.questions, counts.plan.asked)
      // The plain read removed and wrote none of the files, by name and by content.
      assert.deepEqual(contents(), before)
    } finally { await world.close() }
  })

  test('with boardOnly the same progress.md is written and no ledger and no companion file', async () => {
    const home = made()
    const [full, bare] = [makeWorld(), makeWorld()]
    try {
      await writeCompanions(full, 'heavy', { made: home })
      await writeCompanions(bare, 'heavy', { made: home, boardOnly: true })
      assert.equal(readFileSync(bare.path, 'utf8'), readFileSync(full.path, 'utf8'))
      assert.deepEqual(bare.files().filter(isCompanionName), [])
      assert.equal(full.files().filter(isCompanionName).length, SMALL + 1)
      await assert.rejects(writeCompanions(bare, 'heavy', { made: { ...home, ledgerName: '../progress-questions.json' } }), /unexpected name/)
    } finally { await full.close(); await bare.close() }
  })
})
