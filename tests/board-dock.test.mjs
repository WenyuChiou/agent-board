import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { dockArguments, dockCommand, dockPlace, dockScript, isReachable, launchPlace, probeOf, windowPath, windowPlaceOf } from '../hooks/board-dock.ts'
import { BOARD_SCRIPT } from '../hooks/board-script.ts'
import { EN } from '../hooks/strings-en.ts'
import { readPrintedLink, withoutSsh } from './helpers/printed-link.mjs'

const screen = (width, height = 1040, x = 0, y = 0) => ({ x, y, width, height })
const address = 'http://127.0.0.1:4242/?t=abc'

test('#1084: the dock is the right quarter of the work area, 400 to 560 wide, and none below 1280', () => {
  assert.deepEqual(dockPlace(screen(1920)), { x: 1440, y: 0, width: 480, height: 1040 })
  assert.deepEqual(dockPlace(screen(1366, 728)), { x: 966, y: 0, width: 400, height: 728 })
  assert.deepEqual(dockPlace(screen(2560, 1392)), { x: 2000, y: 0, width: 560, height: 1392 })
  assert.deepEqual(dockPlace(screen(1280, 680)), { x: 880, y: 0, width: 400, height: 680 })
  assert.equal(dockPlace(screen(1279)), null)
  // A monitor left of the primary one, under a top taskbar.
  assert.deepEqual(dockPlace(screen(1920, 1000, -1920, 40)), { x: -480, y: 40, width: 480, height: 1000 })
})

test('#1084: the open command carries the size and place for 1920, 1366 and 2560 work areas, and none below 1280', () => {
  const profile = 'C:\\Users\\a b\\.cache\\agent-board\\browser'
  for (const [work, size, position] of [[screen(1920), '480,1040', '1440,0'], [screen(1366, 728), '400,728', '966,0'], [screen(2560, 1392), '560,1392', '2000,0']]) {
    const argv = dockArguments(address, null, { foreground: work, works: [work] }, profile)
    assert.deepEqual(argv, [
      `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-sync',
      '--disable-features=msImplicitSignin,msEdgeSyncConsent,Translate,msEdgeTranslate', `--window-size=${size}`, `--window-position=${position}`, `--app=${address}&dock=1`,
    ])
  }
  // Too narrow, no screen read, or no private profile folder: today's plain app window.
  assert.deepEqual(dockArguments(address, null, { foreground: screen(1200), works: [screen(1200)] }, profile), [`--app=${address}`])
  assert.deepEqual(dockArguments(address, null, null, profile), [`--app=${address}`])
  assert.deepEqual(dockArguments(address, null, { foreground: screen(1920), works: [screen(1920)] }, null), [`--app=${address}`])
})

test('#2273: the board window turns off the browser\'s translate offer in its one feature list, in the shipped board too', () => {
  const work = screen(1920)
  for (const remembered of [null, { x: 10, y: 10, width: 500, height: 600 }]) {
    const argv = dockArguments(address, remembered, { foreground: work, works: [work] }, 'p')
    // A browser keeps only the last --disable-features, so the translate switches join the sign-in ones.
    const lists = argv.filter(one => one.startsWith('--disable-features='))
    assert.equal(lists.length, 1, `one feature list: ${JSON.stringify(argv)}`)
    const features = lists[0].slice('--disable-features='.length).split(',')
    for (const name of ['Translate', 'msEdgeTranslate', 'msImplicitSignin', 'msEdgeSyncConsent']) assert.ok(features.includes(name), `${name} in ${lists[0]}`)
  }
  assert.ok(BOARD_SCRIPT.includes('--disable-features=msImplicitSignin,msEdgeSyncConsent,Translate,msEdgeTranslate'), 'the bundled board carries the same list')
})

test('#1084: a remembered place is used on the next open, and one on a monitor that is gone falls back to the dock', () => {
  const left = screen(1920, 1040, -1920, 0)
  const main = screen(2560, 1392)
  const remembered = { x: -1500, y: 100, width: 700, height: 900 }
  assert.deepEqual(launchPlace(remembered, main, [main, left]), remembered)
  assert.deepEqual(launchPlace(remembered, main, [main]), { x: 2000, y: 0, width: 560, height: 1392 })
  // Maximized windows sit a few pixels outside the work area and still count.
  assert.ok(isReachable({ x: -8, y: -8, width: 2576, height: 1408 }, [main]))
  // Only the top strip counts: a window whose title bar is above every screen cannot be dragged back.
  assert.equal(isReachable({ x: 100, y: -400, width: 600, height: 900 }, [main]), false)
  // A wide window with only two rows of its title bar on screen is out of reach too.
  assert.equal(isReachable({ x: 0, y: 1390, width: 1600, height: 900 }, [main]), false)
  assert.equal(launchPlace({ x: 0, y: 1390, width: 1600, height: 900 }, main, [main]).x, 2000)
  // The remembered place opens even on a screen too narrow to dock.
  const small = screen(1200)
  const kept = { x: 10, y: 10, width: 500, height: 600 }
  assert.deepEqual(dockArguments(address, kept, { foreground: small, works: [small] }, 'p').slice(-3), ['--window-size=500,600', '--window-position=10,10', `--app=${address}&dock=2&at=10,10,500,600`])
  // A remembered place is told apart from the dock and carried in the address too.
  assert.equal(dockArguments(address, remembered, { foreground: main, works: [main, left] }, 'p').at(-1), `--app=${address}&dock=2&at=-1500,100,700,900`)
  assert.equal(dockArguments(address, remembered, { foreground: main, works: [main] }, 'p').at(-1), `--app=${address}&dock=1`)
  // An open for an approval ends in `#k=<key>` (#1368): the options go in the query, the key stays whole.
  const keyed = `${address}#k=Ab_c-9`
  assert.equal(dockArguments(keyed, null, { foreground: main, works: [main] }, 'p').at(-1), `--app=${address}&dock=1#k=Ab_c-9`)
  const page = new URL(dockArguments(keyed, remembered, { foreground: main, works: [main, left] }, 'p').at(-1).slice('--app='.length))
  assert.equal(page.searchParams.get('dock'), '2')
  assert.equal(page.searchParams.get('at'), '-1500,100,700,900')
  assert.equal(page.hash, '#k=Ab_c-9')
  // An address with no query gets one.
  assert.equal(dockArguments('http://127.0.0.1:4242/#k=x', null, { foreground: main, works: [main] }, 'p').at(-1), '--app=http://127.0.0.1:4242/?dock=1#k=x')
})

test('#1084: the probe line and the window file are read strictly', () => {
  assert.deepEqual(probeOf('0,0,2560,1392|0,0,2560,1392;-1920,0,1920,1040\r\n'), { foreground: screen(2560, 1392), works: [screen(2560, 1392), screen(1920, 1040, -1920)] })
  assert.deepEqual(probeOf('|'), { foreground: null, works: [] })
  for (const bad of ['', 'garbage', '0,0,2560|', '0,0,2560,1392', '1,2,3,4|5,6,x,8']) assert.equal(probeOf(bad), null, bad)
  assert.deepEqual(windowPlaceOf('{"x":-8,"y":0,"width":560,"height":1392}'), { x: -8, y: 0, width: 560, height: 1392 })
  for (const bad of [null, '', '[]', 'not json', '{"x":1.5,"y":0,"width":560,"height":900}', '{"x":0,"y":0,"width":20,"height":900}', '"left"', '{"window":{"x":0,"y":0,"width":560,"height":900}}']) assert.equal(windowPlaceOf(bad), null, String(bad))
  // Its own file beside progress.md, named like the settings file.
  assert.equal(windowPath(join('home', 'progress.md')), join('home', 'progress-window.json'))
})

// The page's script in a stand-in window: the screen, the window's place and the timers are fake.
const runDockScript = ({ search, place, avail, answer = () => Promise.resolve({ ok: true }), navigation }) => {
  const timers = []
  const calls = []
  const moves = []
  const win = { screenX: place.x, screenY: place.y, outerWidth: place.width, outerHeight: place.height }
  const context = {
    location: { search },
    URLSearchParams,
    Math,
    window: Object.assign(win, {
      screen: { availLeft: avail.x, availTop: avail.y, availWidth: avail.width, availHeight: avail.height },
      resizeTo: (w, h) => { moves.push(['resize', w, h]); win.outerWidth = w; win.outerHeight = h },
      moveTo: (x, y) => { moves.push(['move', x, y]); win.screenX = x; win.screenY = y },
    }),
    setTimeout: (fn, ms) => { timers.push({ fn, ms, every: false }); return timers.length },
    clearTimeout: id => { if (timers[id - 1]) timers[id - 1].fn = () => {} },
    setInterval: (fn, ms) => { timers.push({ fn, ms, every: true }); return timers.length },
    call: (path, body) => { calls.push([path, JSON.parse(JSON.stringify(body))]); return answer() },
    isClosed: false,
  }
  if (navigation) context.performance = { getEntriesByType: kind => kind === 'navigation' ? [{ type: navigation }] : [] }
  vm.runInNewContext(dockScript, context)
  const tick = () => {
    for (const one of [...timers]) {
      if (one.every) one.fn()
      else if (!one.done) { one.done = true; one.fn() }
    }
  }
  return { win, calls, moves, tick, timers, context }
}

test('#1084: the docked page docks itself when the browser put it off its screen, and reports only the person\'s moves, once they settle', () => {
  // Display scaling: the flags were computed in physical pixels, the page sees a 2048 wide screen.
  const scaled = runDockScript({ search: '?t=abc&dock=1', place: { x: 2000, y: 0, width: 560, height: 1168 }, avail: screen(2048, 1114) })
  assert.deepEqual(scaled.moves, [['resize', 512, 1114], ['move', 1536, 0]])
  scaled.tick()
  scaled.tick()
  assert.deepEqual(scaled.calls, [], 'the place it opened at is not sent')
  scaled.win.screenX = 300
  scaled.tick()
  assert.deepEqual(scaled.calls, [], 'a move is sent only once it holds')
  scaled.tick()
  assert.deepEqual(scaled.calls, [['/api/window', { x: 300, y: 0, width: 512, height: 1114 }]])

  // A remembered place across two monitors (dock=2) stays where the person put it, and their
  // next move is still reported.
  const across = runDockScript({ search: '?t=abc&dock=2', place: { x: 1650, y: 100, width: 600, height: 800 }, avail: screen(1920, 1040, 1920) })
  assert.deepEqual(across.moves, [])
  across.tick()
  across.win.screenX = 1700
  across.tick()
  across.tick()
  assert.deepEqual(across.calls, [['/api/window', { x: 1700, y: 100, width: 600, height: 800 }]])

  // A page a newer one replaced, or the person closed, reports nothing more, even a move already
  // waiting to settle.
  across.win.screenX = 1800
  across.tick()
  across.context.isClosed = true
  across.tick()
  across.win.screenX = 1900
  across.tick()
  across.tick()
  assert.equal(across.calls.length, 1, 'a closed page reports no move')

  const inside = runDockScript({ search: '?t=abc&dock=1', place: { x: 2000, y: 0, width: 560, height: 1392 }, avail: screen(2560, 1392) })
  assert.deepEqual(inside.moves, [])

  // A page not opened docked (a browser tab, the phone) never moves or reports its window.
  const tab = runDockScript({ search: '?t=abc', place: { x: 2000, y: 0, width: 560, height: 1392 }, avail: screen(1000) })
  assert.deepEqual(tab.moves, [])
  assert.equal(tab.timers.length, 0)
})

test("#1084: a page opened while the board's browser still runs (the flags dropped) moves itself to the place it was opened for; a reload does not", () => {
  const main = screen(2560, 1392)
  // The running browser put the new window at its own spot: the page goes to the remembered place.
  const kept = runDockScript({ search: '?t=abc&dock=2&at=-1500,100,700,900', place: { x: 200, y: 150, width: 1024, height: 768 }, avail: main, navigation: 'navigate' })
  assert.deepEqual(kept.moves, [['resize', 700, 900], ['move', -1500, 100]])
  // Or to the dock, though the window is on its screen.
  const docked = runDockScript({ search: '?t=abc&dock=1', place: { x: 200, y: 150, width: 1024, height: 768 }, avail: main, navigation: 'navigate' })
  assert.deepEqual(docked.moves, [['resize', 560, 1392], ['move', 2000, 0]])
  // Already there (the flags were read): nothing moves.
  const there = runDockScript({ search: '?t=abc&dock=2&at=-1500,100,700,900', place: { x: -1500, y: 100, width: 700, height: 900 }, avail: main, navigation: 'navigate' })
  assert.deepEqual(there.moves, [])
  // A reload keeps where the person moved the window since.
  for (const search of ['?t=abc&dock=2&at=-1500,100,700,900', '?t=abc&dock=1']) {
    const reloaded = runDockScript({ search, place: { x: 200, y: 150, width: 1024, height: 768 }, avail: main, navigation: 'reload' })
    assert.deepEqual(reloaded.moves, [], search)
  }
  // A bad 'at' moves nothing.
  for (const at of ['1,2,3', '1,2,700,x', '0,0,50,900', '1.5,0,700,900', '']) {
    const bad = runDockScript({ search: `?t=abc&dock=2&at=${at}`, place: { x: 200, y: 150, width: 1024, height: 768 }, avail: main, navigation: 'navigate' })
    assert.deepEqual(bad.moves, [], at)
  }
})

test('#1084: a place the computer did not keep is sent again while the window stays there, each wait longer', async () => {
  // Refused, then a network failure, then no answer at all (counted as not kept after 10 s), then kept.
  const answers = [{ ok: false }, null, 'hang', { ok: true }]
  const page = runDockScript({
    search: '?t=abc&dock=1', place: { x: 2000, y: 0, width: 560, height: 1392 }, avail: screen(2560, 1392),
    answer: () => { const one = answers.shift(); return one === 'hang' ? new Promise(() => {}) : one ? Promise.resolve(one) : Promise.reject(new Error('offline')) },
  })
  const settle = () => new Promise(r => setImmediate(r))
  page.tick()
  page.win.screenX = 300
  for (let i = 0; i < 20; i++) { page.tick(); await settle() }
  const moved = ['/api/window', { x: 300, y: 0, width: 560, height: 1392 }]
  assert.deepEqual(page.calls, [moved, moved, moved, moved], 'nothing is sent after it was kept')
  const timeouts = page.timers.filter(one => !one.every).map(one => one.ms)
  assert.deepEqual(timeouts.filter(ms => ms !== 10000), [1500, 1000, 2000, 4000, 8000])
  assert.equal(timeouts.filter(ms => ms === 10000).length, 4, 'each send has its 10 s limit')
})

test('#1084: the built page carries the dock script', () => {
  assert.ok(BOARD_SCRIPT.includes("mode === '1' && !isInside(now, area)"))
  assert.ok(BOARD_SCRIPT.includes("call('/api/window', one)"))
})

test('#1084: the computer\'s page keeps the window place in a file of its own and never rewrites the settings file; a bad place is refused', async () => {
  const root = mkdtempSync(join(tmpdir(), 'board-dock-'))
  let url = ''
  try {
    const progress = join(root, 'progress.md')
    const script = join(root, 'agent-board.mjs')
    const settings = join(root, 'progress-settings.json')
    const windowFile = join(root, 'progress-window.json')
    const kept = () => JSON.parse(readFileSync(windowFile, 'utf8'))
    writeFileSync(progress, '# Progress\n## Demo\n### Synthetic task\n- [ ] Task 1\n')
    writeFileSync(settings, '{"barStyle":"blue"}\n')
    writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path: progress, lang: 'en' })}\n${BOARD_SCRIPT}`)
    const result = spawnSync(process.execPath, [script, '--html', '--no-open'], {
      encoding: 'utf8', timeout: 15000, windowsHide: true,
      env: { ...withoutSsh(process.env), CLAUDE_PROGRESS_FILE: '', AGENT_BOARD_TEST_PID: '', NO_COLOR: '1' },
    })
    assert.equal(result.status, 0, result.stderr)
    const { link: openUrl } = readPrintedLink(result, { wordings: [EN.boardPageLink] })
    assert.equal(result.stdout.trim(), openUrl)
    const html = await (await fetch(openUrl)).text()
    const session = JSON.parse(html.match(/<script type="application\/json" id="page-session">([^<]+)<\/script>/)[1])
    url = new URL(`/?t=${session}`, openUrl).href
    const page = new URL(url)
    const post = body => fetch(new URL('/api/window', page), { method: 'POST', headers: { 'x-board-token': page.searchParams.get('t'), 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const settingsId = statSync(settings).ino
    assert.equal((await post({ x: -1500, y: 20, width: 700, height: 900 })).status, 200)
    assert.deepEqual(kept(), { x: -1500, y: 20, width: 700, height: 900 })
    assert.equal(windowPlaceOf(readFileSync(windowFile, 'utf8')).x, -1500, 'the next open reads what was kept')
    // A setting another writer (the plugin's /progress style) saves meanwhile is never put back,
    // and the settings file is never replaced, so access the person set on it stays.
    writeFileSync(settings, '{"barStyle":"ink"}\n')
    assert.equal((await post({ x: -1400, y: 20, width: 700, height: 900 })).status, 200)
    assert.equal(readFileSync(settings, 'utf8'), '{"barStyle":"ink"}\n')
    assert.equal(statSync(settings).ino, settingsId)
    assert.equal((await post({ x: 'left', y: 0, width: 700, height: 900 })).status, 400)
    assert.equal((await post({ x: 0, y: 0, width: 10, height: 900 })).status, 400)
    // A page a newer page replaced (#265) cannot overwrite the place; the newer page can.
    const token = page.searchParams.get('t')
    const poll = id => fetch(new URL('/api/board', page), { headers: { 'x-board-token': token, 'x-board-page': id } })
    const postFrom = (id, body) => fetch(new URL('/api/window', page), { method: 'POST', headers: { 'x-board-token': token, 'x-board-page': id, 'content-type': 'application/json' }, body: JSON.stringify(body) })
    assert.equal((await poll('pold')).status, 200)
    assert.equal((await poll('pnew')).status, 200)
    assert.equal((await postFrom('pold', { x: 10, y: 10, width: 700, height: 900 })).status, 409)
    assert.deepEqual(kept(), { x: -1400, y: 20, width: 700, height: 900 })
    assert.equal((await postFrom('pnew', { x: 20, y: 20, width: 700, height: 900 })).status, 200)
    assert.deepEqual(kept(), { x: 20, y: 20, width: 700, height: 900 })
    // A page that said it is gone is retired: its late report is refused too.
    assert.equal((await fetch(new URL('/api/page-gone', page), { method: 'POST', headers: { 'x-board-token': token, 'x-board-page': 'pnew', 'content-type': 'application/json' }, body: '{}' })).status, 200)
    assert.equal((await postFrom('pnew', { x: 30, y: 30, width: 700, height: 900 })).status, 409)
    assert.deepEqual(kept(), { x: 20, y: 20, width: 700, height: 900 })
    // No temp file stays beside it after a save.
    assert.deepEqual(readdirSync(root).filter(name => name.endsWith('.tmp')), [])
    // A window file that is a folder, a link to another file, or a file with a second hard link
    // (its other name would change too) is left as it is.
    rmSync(windowFile)
    mkdirSync(windowFile)
    assert.equal((await post({ x: 0, y: 0, width: 700, height: 900 })).status, 409)
    rmSync(windowFile, { recursive: true })
    const victim = join(root, 'victim.json')
    writeFileSync(victim, '{"kept":true}')
    let hasLink = true
    try { symlinkSync(victim, windowFile) } catch { hasLink = false }
    if (hasLink) {
      assert.equal((await post({ x: 0, y: 0, width: 700, height: 900 })).status, 409)
      assert.equal(readFileSync(victim, 'utf8'), '{"kept":true}')
      unlinkSync(windowFile)
    }
    writeFileSync(windowFile, '{"x":1,"y":1,"width":700,"height":900}')
    const twin = join(root, 'twin.json')
    linkSync(windowFile, twin)
    assert.equal((await post({ x: 0, y: 0, width: 700, height: 900 })).status, 409)
    assert.equal(readFileSync(twin, 'utf8'), '{"x":1,"y":1,"width":700,"height":900}')
    unlinkSync(twin)
    assert.equal(readFileSync(settings, 'utf8'), '{"barStyle":"ink"}\n')
  } finally {
    if (url) {
      const page = new URL(url)
      await fetch(new URL('/api/close', page), { method: 'POST', headers: { 'x-board-token': page.searchParams.get('t'), 'content-type': 'application/json' }, body: '{}' }).catch(() => {})
      await new Promise(r => setTimeout(r, 500))
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
})

// The launch PowerShell itself, on Windows: the probe's line, the arguments read back from stdin,
// the program started with them; a program that does not start, and no arguments, both fail so
// the caller opens today's plain window. The stand-in program is Node, started hidden.
const literal = value => `'${value.replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&')}'`
const runLaunch = (programs, answer, cwd, env = process.env) => new Promise(done => {
  const command = dockCommand(programs, literal(cwd), 1500, true)
  const child = spawn(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env })
  let out = ''
  let isAnswered = false
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    out += chunk
    if (!isAnswered && out.includes('\n')) { isAnswered = true; child.stdin.end(answer === null ? '\n' : `${Buffer.from(answer, 'utf16le').toString('base64')}\n`) }
  })
  child.stdin.on('error', () => {})
  const timer = setTimeout(() => child.kill(), 30000)
  child.on('exit', code => { clearTimeout(timer); done({ code, lines: out.split(/\r?\n/).filter(Boolean) }) })
})

test('#1084: the launch PowerShell reads the screens, then starts the program with the arguments it is sent, and fails when none starts', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'board-dock-launch-'))
  try {
    const seen = join(root, 'seen.json')
    const stand = join(root, 'stand-in.mjs')
    writeFileSync(stand, `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(seen)}, JSON.stringify(process.argv.slice(2)))\n`)
    const app = `--app=${address}&dock=1`
    const started = await runLaunch(`${literal(join(root, 'no-such-browser.exe'))}, ${literal(process.execPath)}`, `"${stand}" "--window-size=480,1040" "${app}"`, root)
    assert.equal(started.code, 0, started.lines.join('\n'))
    const probe = probeOf(started.lines[0])
    assert.ok(probe !== null && probe.works.length >= 1, `the probe reads every monitor: ${started.lines[0]}`)
    assert.match(started.lines.at(-1), /^\d+$/, 'the started program\'s id')
    for (let i = 0; i < 100 && !existsSync(seen); i++) await new Promise(r => setTimeout(r, 100))
    assert.deepEqual(JSON.parse(readFileSync(seen, 'utf8')), ['--window-size=480,1040', app])

    const none = await runLaunch(literal(join(root, 'no-such-browser.exe')), `"${app}"`, root)
    assert.equal(none.code, 1)
    const unanswered = await runLaunch(literal(process.execPath), null, root)
    assert.equal(unanswered.code, 2)

    const obrien = join(root, 'Board O\u2019Brien')
    mkdirSync(obrien)
    const obrienSeen = join(obrien, 'seen.json')
    const obrienStand = join(obrien, 'stand-in.mjs')
    writeFileSync(obrienStand, `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(obrienSeen)}, JSON.stringify(process.argv.slice(2)))\n`)
    const eightCandidates = [
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Users\\user\\AppData\\Local\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Users\\user\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe',
      'msedge',
    ].map(literal).concat(literal(process.execPath)).join(', ')
    assert.ok(Buffer.from(dockCommand(eightCandidates, literal(obrien), 1500, true), 'utf16le').toString('base64').length < 30_000, 'eight browser candidates + curly-apostrophe cwd fit well under the Windows EncodedCommand limit')
    const curly = await runLaunch(`${literal(join(obrien, 'no-such-browser.exe'))}, ${literal(process.execPath)}`, `"${obrienStand}" "--app=${address}"`, obrien)
    assert.equal(curly.code, 0, curly.lines.join('\n'))
    for (let i = 0; i < 100 && !existsSync(obrienSeen); i++) await new Promise(r => setTimeout(r, 100))
    assert.deepEqual(JSON.parse(readFileSync(obrienSeen, 'utf8')), [`--app=${address}`])
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
})

// The screen probe compiles nothing (#1440): Add-Type's C# compile started csc.exe on every open,
// about 0.15 s on a warm computer and over 15 s on a cold CI runner, and the caller's open waited
// for it. The compiler writes its files to the temporary folder, so with TEMP and TMP naming a
// file, where no folder can be made, a compiled probe reads nothing ('|'), while one that
// compiles nothing still reads every monitor.
test('#1440: the launch PowerShell reads the screens without compiling anything', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'board-dock-probe-'))
  try {
    const notFolder = join(root, 'not-a-folder')
    writeFileSync(notFolder, '')
    const started = await runLaunch(literal(process.execPath), null, root, { ...process.env, TEMP: notFolder, TMP: notFolder })
    assert.equal(started.code, 2, started.lines.join('\n'))
    const probe = probeOf(started.lines[0] ?? '')
    assert.ok(probe !== null && probe.works.length >= 1 && probe.foreground !== null, `the probe reads the screens with no temporary folder: ${started.lines[0]}`)
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
})
