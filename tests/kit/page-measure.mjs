// What a board does with one progress.md (#2140): the bytes and time of /api/board, and what the page draws in a
// headless Chromium (elements, visible characters, the default view, corner radii and font sizes). The board runs in
// an isolated world of its own; the browser gets a new profile folder and is closed afterwards.
//   node tests/kit/page-measure.mjs --preset huge [--ref <commit>] [--look]
// With --look it prints one line for each of LOOK_WIDTHS instead: radii=N sizes=N overflow_px=N (#2144).
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { setTimeout as pause } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BOARD_SCRIPT } from '../../hooks/board-script.ts'
import { makeWorld } from '../e2e/lib/world.mjs'
import { serve } from '../e2e/lib/surfaces.mjs'
import { heavyProgress } from './heavy-progress.mjs'

const repository = fileURLToPath(new URL('../..', import.meta.url))

// The board script a commit shipped, read from git: its entry joins the LINES of its parts.
export const boardScriptAt = async ref => {
  const git = path => execFileSync('git', ['show', `${ref}:${path}`], { cwd: repository, maxBuffer: 64 * 1024 * 1024 })
  try { execFileSync('git', ['rev-parse', '-q', '--verify', `${ref}^{commit}`], { cwd: repository, stdio: 'ignore' }) } catch {
    throw new Error(`The commit ${ref} is not here: fetch the full history (git fetch --unshallow) and run again`)
  }
  const folder = mkdtempSync(join(tmpdir(), 'agent-board-kit-ref-'))
  try {
    const entry = git('hooks/board-script.ts').toString('utf8')
    mkdirSync(join(folder, 'hooks'))
    writeFileSync(join(folder, 'package.json'), '{"type":"module"}')
    writeFileSync(join(folder, 'hooks', 'board-script.ts'), entry)
    for (const [, name] of entry.matchAll(/from '\.\/([\w.-]+\.ts)'/g)) writeFileSync(join(folder, 'hooks', name), git(`hooks/${name}`))
    return (await import(pathToFileURL(join(folder, 'hooks', 'board-script.ts')).href)).BOARD_SCRIPT
  } finally { rmSync(folder, { recursive: true, force: true }) }
}

// Puts another release's board script in a world, with the same guard on opening a window that makeWorld gives this one.
const useScript = (world, script) => {
  if (script === BOARD_SCRIPT) return
  const head = readFileSync(world.script, 'utf8').split('\n', 1)[0]
  writeFileSync(world.script, `${head}\n${script.replace(/openInBrowser\(([^,]+),/g, '((target, done) => done(false))($1,')}`)
}

export const browserPath = () => {
  const windows = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles].filter(Boolean)
    .flatMap(root => [join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), join(root, 'Google', 'Chrome', 'Application', 'chrome.exe')])
  const known = [process.env.AGENT_BOARD_KIT_BROWSER, ...windows, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
  return known.find(path => path && existsSync(path))
}

// Reads the page as it is drawn. Visible characters are the body's innerText, which leaves out what CSS hides.
const READ_PAGE = `(() => {
  const all = [...document.getElementsByTagName('*')]
  const shown = all.filter(one => one.getClientRects().length > 0)
  const values = pick => [...new Set(shown.map(one => pick(getComputedStyle(one))))].sort()
  return {
    // The page's frame has an empty board; it is filled when the board's data is drawn.
    isBoardDrawn: Boolean(document.getElementById('board')?.childElementCount),
    elements: all.length,
    visibleChars: document.body.innerText.length,
    view: document.getElementById('shell')?.getAttribute('data-view'),
    defaultView: [...document.querySelectorAll('[aria-current],[aria-selected="true"],[aria-pressed="true"]')].map(one => one.textContent.trim().slice(0, 40)),
    radii: values(style => style.borderTopLeftRadius),
    fontSizes: values(style => style.fontSize),
  }
})()`

// The look (#2144): at a desktop and a phone width, the distinct corner radii in use (a pill and 50% are one), the
// distinct sizes of shown text (a phone's 16 px search box is not counted) and how far the page scrolls sideways.
export const LOOK_WIDTHS = [1280, 480]
const READ_LOOK = `(() => {
  const radii = new Set(), sizes = new Set()
  const isPhone = innerWidth <= 640
  const addRadii = style => {
    for (const corner of ['borderTopLeftRadius', 'borderTopRightRadius', 'borderBottomRightRadius', 'borderBottomLeftRadius']) {
      const value = style[corner], size = parseFloat(value)
      if (size > 0) radii.add(size >= 99 || (value.endsWith('%') && size >= 50) ? 'pill' : value)
    }
  }
  for (const element of document.querySelectorAll('body, body *')) {
    const box = element.getBoundingClientRect()
    // A box of one pixel holds text for screen readers only.
    if (box.width <= 1 || box.height <= 1 || !element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue
    const style = getComputedStyle(element)
    addRadii(style)
    const isField = element.matches('textarea, select, input:not([type]), input[type="text"], input[type="search"]') && Boolean(element.value || element.placeholder)
    const hasText = isField || [...element.childNodes].some(node => node.nodeType === 3 && node.textContent.trim() !== '')
    if (hasText && !(isPhone && style.fontSize === '16px' && element.matches('input[type="search"]'))) sizes.add(style.fontSize)
    for (const part of ['::before', '::after']) {
      const drawn = getComputedStyle(element, part)
      if (drawn.content === 'none' || drawn.content === 'normal' || drawn.display === 'none' || drawn.visibility === 'hidden' || drawn.opacity === '0') continue
      addRadii(drawn)
      if (drawn.content.startsWith('"') && drawn.content.slice(1, -1).trim() !== '') sizes.add(drawn.fontSize)
    }
  }
  const root = document.documentElement
  return { radii: [...radii].sort(), sizes: [...sizes].sort(), overflowPx: Math.max(0, root.scrollWidth - root.clientWidth) }
})()`

export const lookLine = (width, { radii, sizes, overflowPx }) =>
  `radii=${radii.length} sizes=${sizes.length} overflow_px=${overflowPx} width=${width} (radii ${radii.join(', ')}; sizes ${sizes.join(', ')})`

// On Windows the browser's account folders are inside its own profile folder. Edge starts with none that exist, as under
// preflight's empty home, and gives no debugging port.
const browserEnv = profile => {
  if (process.platform !== 'win32') return process.env
  const local = join(profile, 'account', 'AppData', 'Local')
  const roaming = join(profile, 'account', 'AppData', 'Roaming')
  for (const folder of [local, roaming]) mkdirSync(folder, { recursive: true })
  return { ...process.env, USERPROFILE: join(profile, 'account'), LOCALAPPDATA: local, APPDATA: roaming }
}

// Requests over a DevTools socket. Each one ends: with its reply, when the socket closes or the browser exits, or after
// `limitMs` with neither.
export const devtools = (socket, exited, { limitMs = 30_000 } = {}) => {
  let last = 0
  let gone
  const waiting = new Map()
  const end = why => {
    gone ??= why
    for (const one of waiting.values()) one.failed(new Error(why))
    waiting.clear()
  }
  socket.onmessage = event => {
    const message = JSON.parse(event.data)
    waiting.get(message.id)?.done(message)
  }
  socket.onclose = () => end('The headless browser closed its connection')
  socket.onerror = () => end('The headless browser connection failed')
  void exited.then(() => end('The headless browser exited'))
  return (method, params) => new Promise((done, failed) => {
    if (gone) return failed(new Error(gone))
    const id = ++last
    const timer = setTimeout(() => one.failed(new Error(`The headless browser gave no reply to ${method} in ${limitMs} ms`)), limitMs)
    const settle = finish => value => {
      clearTimeout(timer)
      waiting.delete(id)
      finish(value)
    }
    const one = { done: settle(done), failed: settle(failed) }
    waiting.set(id, one)
    socket.send(JSON.stringify({ id, method, params }))
  })
}

// Ends a process and everything it started, on Windows. A process already gone is not an error.
const killWindowsTree = pid => { spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }) }

// Closes a headless browser and waits until it has gone. Ending the first process alone leaves others writing in the
// profile while it is removed. On Windows its whole tree is ended while that process still runs. Elsewhere it is asked
// to close and then its process group is killed.
export const closeBrowser = async (child, exited, send, { graceMs = 5000, platform = process.platform, kill = process.kill.bind(process), killTree = killWindowsTree } = {}) => {
  const isTree = platform === 'win32' && child.pid !== undefined && child.exitCode === null
  if (isTree) killTree(child.pid)
  else if (send) {
    await send('Browser.close', {}).catch(() => {})
    const waited = new AbortController()
    await Promise.race([exited, pause(graceMs, undefined, { signal: waited.signal }).catch(() => {})])
    waited.abort()
  }
  if (platform !== 'win32' && child.pid !== undefined) {
    try { kill(-child.pid, 'SIGKILL') } catch (error) { if (error.code !== 'ESRCH') throw error }
  } else child.kill()
  await exited
}

// Takes successive reads of the page and gives the result once the board is drawn and then unchanged over three more
// reads. The frame before the board's data arrives never counts, however long it stays unchanged.
export const settledDraw = () => {
  let before = '', same = 0, firstDrawnMs
  return ({ isBoardDrawn, ...value }, atMs) => {
    if (!isBoardDrawn) return undefined
    firstDrawnMs ??= atMs
    const now = `${value.elements} ${value.visibleChars}`
    same = now === before ? same + 1 : 0
    before = now
    return same >= 3 ? { ...value, firstDrawnMs } : undefined
  }
}

// A headless browser that never started or never gave a connection: no debugging port, no page, or a refused connection.
// A page that connected and then never drew is not one.
export class BrowserStartError extends Error {
  constructor(message, options) { super(message, options); this.name = 'BrowserStartError' }
}

// Starts the measuring browser once and lets it exit, so its own program files are read from disk before any timed
// read. A person's browser has started before; a fresh runner's first start of it took 1.6 s where later ones took 0.5 s.
// The board's own launch stays cold. Best effort: it never throws, and a browser that outlives `limitMs` is closed with
// its whole process tree, like a measuring read's. Resolves whether the browser ran and exited on its own.
export const warmBrowser = async ({ executable = browserPath(), limitMs = 60_000 } = {}) => {
  if (!executable) return false
  const profile = mkdtempSync(join(tmpdir(), 'agent-board-kit-browser-'))
  let isClean = false
  try {
    const args = ['--headless=new', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-gpu', '--dump-dom', 'about:blank']
    if (process.platform === 'linux') args.unshift('--no-sandbox')
    const child = spawn(executable, args, { stdio: 'ignore', env: browserEnv(profile), detached: process.platform !== 'win32', windowsHide: true })
    const exited = new Promise(done => { child.once('exit', done); child.once('error', done) })
    const waited = new AbortController()
    await Promise.race([exited, pause(limitMs, undefined, { signal: waited.signal }).catch(() => {})])
    waited.abort()
    isClean = child.exitCode === 0
    await closeBrowser(child, exited)
  } catch {
    isClean = false
  } finally {
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch {}
  }
  return isClean
}

// The cold-open total of a `readInBrowser` read made with `since`: from that moment (before the launch) to the browser's
// start, and from its start through the first drawn frame. With more reads of the same page after it, the launch and the
// board's own answers are still the first read's, the cold ones, and the browser's time around them is the quickest of
// all: a runner can hold any one browser for seconds around the board's answers (#2531).
export const coldOpenMs = (first, ...again) => {
  const browserMs = ({ startMs, firstDrawnMs, boardMs = 0 }) => startMs + firstDrawnMs - boardMs
  return (first.beforeLaunchMs ?? 0) + (first.boardMs ?? 0) + Math.min(...[first, ...again].map(browserMs))
}

// The page's own clock, in ms from the navigation: when its address was asked for and answered, and the same for the
// board's data. A slow board shows in the answers; a slow browser shows in the gaps around them.
const READ_TIMES = `(() => {
  const page = performance.getEntriesByType('navigation')[0]
  const data = performance.getEntriesByType('resource').find(one => new URL(one.name).pathname === '/api/board')
  return { origin: performance.timeOrigin, fetchStart: page?.fetchStart, connectStart: page?.connectStart, connectEnd: page?.connectEnd, first: page?.responseStart, interactive: page?.domInteractive, asked: page?.requestStart, answered: page?.responseEnd, dataAsked: data?.requestStart, dataAnswered: data?.responseEnd }
})()`
export const pageTimes = (times, navigatedAt) => {
  const at = value => Number.isFinite(value) ? Math.round(times.origin + value - navigatedAt) : '?'
  return 'page asked at ' + at(times?.asked) + ' and answered at ' + at(times?.answered) + '; data asked at ' + at(times?.dataAsked) + ' and answered at ' + at(times?.dataAnswered)
}

// How long the board took to answer for the page and for its data. A time the browser never had counts as none.
export const answerMs = times => {
  const took = times ? [times.answered - times.asked, times.dataAnswered - times.dataAsked] : []
  return took.reduce((sum, ms) => sum + (Number.isFinite(ms) ? ms : 0), 0)
}

// A page with no board on it: what any page here needs of the browser (a style, both scripts of text, a script, one
// request for data), so its time is the browser's and the computer's alone. `tellBarePage` says it in one line.
const BARE_PAGE = '<!doctype html><meta charset="utf-8"><title>no board</title><style>body{font:16px system-ui,sans-serif}</style><div id="shell"><div id="board"></div></div>'
  + '<script>fetch("/api/board").then(answer => answer.text()).then(text => { const line = document.createElement("p"); line.textContent = text; document.getElementById("board").append(line) })</script>'
export const readBarePage = async (options = {}) => {
  const page = createServer((request, answer) => {
    const isData = request.url === '/api/board'
    answer.setHeader('content-type', isData ? 'text/plain; charset=utf-8' : 'text/html; charset=utf-8')
    answer.end(isData ? 'No board here 這裡沒有看板' : BARE_PAGE)
  })
  try {
    await new Promise((done, failed) => { page.once('error', failed); page.listen(0, '127.0.0.1', done) })
    return await readInBrowser('http://127.0.0.1:' + page.address().port + '/', options)
  } finally {
    page.closeAllConnections()
    await new Promise(done => page.close(done))
  }
}
export const tellBarePage = async options => {
  const began = performance.now()
  const took = () => Math.round(performance.now() - began) + ' ms'
  try {
    const page = await readBarePage(options)
    return took() + ' (browser start ' + Math.round(page.startMs) + '; first draw ' + Math.round(page.firstDrawnMs) + ': ' + page.times + ')'
  } catch (error) {
    return 'failed after ' + took() + ' (' + error.name + ')'
  }
}

// The browser's page to connect to, or undefined while it has none to give. A browser that is still starting can leave a
// /json/list request hanging or refuse it: that is no answer yet, so the read asks again until its limit (#2416).
export const pageTarget = async (port, timeoutMs = 10_000) => {
  try {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(timeoutMs) })).json()
    return Array.isArray(list) ? list.find(one => one?.type === 'page') : undefined
  } catch { return undefined }
}

// Waits for a starting browser's debugging port, then for its page, until `until` or until it exits. Each /json/list probe
// gets at most `probeMs` and never more than the time left, and one that fails is asked again (#2416).
export const browserTarget = async ({ profile, until, hasExited = () => false, probeMs = 10_000 }) => {
  const waitFor = async (what, probe) => {
    for (;;) {
      const value = await probe()
      if (value !== undefined) return value
      if (Date.now() > until || hasExited()) throw new Error(`The headless browser gave no ${what}`)
      await pause(100)
    }
  }
  const port = await waitFor('debugging port', () => {
    try { return Number(readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]) || undefined } catch { return undefined }
  })
  return waitFor('page', () => pageTarget(port, Math.max(1, Math.min(probeMs, until - Date.now()))))
}

// Opens `url` in a headless Chromium with a profile of its own, waits until the drawn page stops changing, reads it and
// closes the browser. With a `width`, the page is that many CSS px wide and its look is read too.
// With `since` (a process.hrtime.bigint() from before the launch) the read also gives `beforeLaunchMs`; `startMs` is the
// browser's own start, and a browser that never started or connected throws a BrowserStartError.
// Each of `views` (`{name, width, press?, read}`) then resizes that page, presses an element if asked and evaluates its `read`.
export const readInBrowser = async (url, { executable = browserPath(), limitMs = 90_000, pollMs = 400, width, views = [], since, extraArgs = [] } = {}) => {
  if (!executable) throw new Error('No Chromium browser found: set AGENT_BOARD_KIT_BROWSER to one')
  const profile = mkdtempSync(join(tmpdir(), 'agent-board-kit-browser-'))
  const args = ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-gpu', '--window-size=1280,800', '--lang=en-US', ...extraArgs, 'about:blank']
  if (process.platform === 'linux') args.unshift('--no-sandbox')
  // A process group of its own off Windows, so that closing can end every process of it.
  const spawnedAt = process.hrtime.bigint()
  const child = spawn(executable, args, { stdio: 'ignore', env: browserEnv(profile), detached: process.platform !== 'win32' })
  let socket, send, isConnected = false
  const exited = new Promise(done => { child.once('exit', done); child.once('error', done) })
  const until = Date.now() + limitMs
  const waitFor = async (what, probe) => {
    for (;;) {
      const value = await probe()
      if (value !== undefined) return value
      if (Date.now() > until || child.exitCode !== null) throw new Error(`The headless browser gave no ${what}`)
      await pause(100)
    }
  }
  try {
    const target = await browserTarget({ profile, until, hasExited: () => child.exitCode !== null })
    socket = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise((done, failed) => { socket.onopen = done; socket.onerror = () => failed(new Error('The headless browser refused the connection')) })
    send = devtools(socket, exited)
    isConnected = true
    if (width) await send('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: false })
    const navigated = performance.now()
    const navigatedAt = performance.timeOrigin + navigated
    // From `since` to the browser's spawn, and from its spawn to the navigation: the first draw is timed from the navigation.
    const startMs = Number(process.hrtime.bigint() - spawnedAt) / 1e6
    const beforeLaunchMs = since === undefined ? 0 : Number(spawnedAt - since) / 1e6
    await send('Page.navigate', { url })
    const settle = settledDraw()
    const read = { ...await waitFor('drawn page', async () => {
      await pause(pollMs)
      const value = (await send('Runtime.evaluate', { expression: READ_PAGE, returnByValue: true })).result?.result?.value
      return value ? settle(value, Math.round(performance.now() - navigated)) : undefined
    }), startMs, beforeLaunchMs }
    const evaluate = async expression => (await send('Runtime.evaluate', { expression, returnByValue: true })).result?.result?.value
    const times = await evaluate(READ_TIMES)
    read.times = pageTimes(times, navigatedAt)
    read.boardMs = answerMs(times)
    read.raw = { ...times, origin: times.origin - navigatedAt }
    if (!width) return read
    const look = await evaluate(READ_LOOK)
    if (!look) throw new Error('The headless browser gave no look of the page')
    const seen = {}
    for (const view of views) {
      await send('Emulation.setDeviceMetricsOverride', { width: view.width, height: 800, deviceScaleFactor: 1, mobile: false })
      if (view.press && !(await evaluate(`(() => { const node = document.querySelector(${JSON.stringify(view.press)}); node?.click(); return !!node })()`))) throw new Error(`The page has no ${view.press} to press`)
      await pause(pollMs)
      seen[view.name] = await waitFor(`${view.name} view after shelf loading clears`, async () => {
        const value = await evaluate(view.read)
        return value === null ? undefined : value
      })
      if (seen[view.name] === undefined) throw new Error(`The headless browser gave no read of the ${view.name} view`)
    }
    return { ...read, look, ...(views.length ? { views: seen } : {}) }
  } catch (error) {
    if (isConnected || error instanceof BrowserStartError) throw error
    throw new BrowserStartError(error.message, { cause: error })
  } finally {
    await closeBrowser(child, exited, send)
    socket?.close()
    // The browser's last process may hold this folder a moment after it ended (Windows). `rm` tries again until it lets go;
    // rmSync has the same options and gives up at once on a held folder, which failed a read that was already done (#1827).
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}

// The measures of one progress.md text under one board script. `text` is a function of the world's time, so ages on the
// board stay the same whenever the measure runs.
export const measurePage = async ({ text, script = BOARD_SCRIPT, isDrawn = true, requests = 3, width, views }) => {
  const world = makeWorld()
  try {
    useScript(world, script)
    writeFileSync(world.path, text(world.now))
    const server = await serve.start(world, [], { lifetimeMs: 180_000 })
    try {
      const times = []
      let apiBytes = 0
      for (let n = 0; n < requests; n++) {
        const began = performance.now()
        const answer = await server.get('/api/board', { first: true })
        times.push(Math.round(performance.now() - began))
        if (answer.status !== 200) throw new Error(`/api/board answered ${answer.status}`)
        apiBytes = Buffer.byteLength(answer.body, 'utf8')
      }
      return { apiBytes, apiMs: times, ...(isDrawn ? await readInBrowser(server.url, { width, views }) : {}) }
    } finally { await server.stop() }
  } finally { await world.close() }
}

const argument = name => {
  const at = process.argv.indexOf(name)
  return at < 0 ? undefined : process.argv[at + 1]
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const preset = argument('--preset') ?? 'huge'
  const ref = argument('--ref')
  const board = { text: now => heavyProgress(preset, { now }), ...(ref ? { script: await boardScriptAt(ref) } : {}) }
  if (process.argv.includes('--look')) {
    for (const width of LOOK_WIDTHS) process.stdout.write(`${lookLine(width, (await measurePage({ ...board, requests: 1, width })).look)}\n`)
  } else process.stdout.write(`${JSON.stringify({ preset, ref: ref ?? 'this tree', ...(await measurePage(board)) })}\n`)
}
