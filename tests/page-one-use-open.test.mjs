import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { ServerResponse, createServer as createHttpServer, request as httpRequest } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { EventEmitter } from 'node:events'
import { runInNewContext } from 'node:vm'
import { pause as delay } from './helpers/wait.mjs'
import { BROWSER_LOAD, openParts, redeem } from './helpers/open-code.mjs'

registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context)
    } catch (error) {
      if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error
      return next(`${specifier}.ts`, context)
    }
  },
})

// A board drops a connection that was idle for 5 s, also one the next call is already on: after a pause that call would
// fail. So every call in this file, the stand-in servers' and the helpers' too, has a connection of its own.
const pooledFetch = globalThis.fetch
globalThis.fetch = (address, init = {}) => pooledFetch(address, { ...init, headers: { ...Object.fromEntries(new Headers(init.headers)), connection: 'close' } })

const { BOARD_SCRIPT } = await import('../hooks/board-script.ts')
const { liveBoardArgv, liveBoardNote, liveBoardPage } = await import('../hooks/live-page.ts')
const { deepseekLocalPlugin } = await import('../hooks/portable-agents.ts')
const { parseProgress } = await import('../hooks/parse.ts')
const { EN } = await import('../hooks/strings-en.ts')
const { ZH_TW } = await import('../hooks/i18n.ts')
const { ZH_CN } = await import('../hooks/strings-zh-cn.ts')
const { buildView } = await import('../hooks/view.ts')
const { sealLink, startServer } = await import('../scripts/board-serve.ts')
const { addressFileName, addressKey } = await import('../hooks/receiver.ts')
const { SURFACE_IDS } = await import('../hooks/messaging.ts')
const { RECEIVER_ROUTES } = await import('../hooks/receiver-routes.ts')
const { createMessaging } = await import('../scripts/board-messaging.ts')
const { privateRuntimeFolder, writePrivateRuntimeFile } = await import('../scripts/runtime-folder.ts')

const MACHINE_ENV_KEYS = ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SystemDrive', 'windir', 'ComSpec']
const OPEN_LINK_RE = /http:\/\/127\.0\.0\.1:\d+\/open\/[\w-]+/
const REUSABLE_LINK_RE = /\?t=/
const LOCAL_ADDRESS_RE = /http:\/\/127\.0\.0\.1/
const SSH = { SSH_CONNECTION: '203.0.113.5 50000 203.0.113.9 2222', SSH_TTY: '/dev/pts/0' }
const SSH_TARGET = '-p 2222 203.0.113.9'
const LAN_URL = 'http://192.0.2.10:45678/?t=synthetic-lan'
const TTY_SHIM = 'process.stdout.isTTY = true; process.stdin.isTTY = true; process.stdin.setRawMode = () => process.stdin;\n'
// A terminal screen read as words: control codes become spaces, so a wrapped note reads as one line.
const flat = text => String(text).replace(/\u001b\[[0-9;?]*[A-Za-z]/g, ' ').replace(/\s+/g, ' ')
const openLinksIn = text => [...String(text).matchAll(new RegExp(OPEN_LINK_RE.source, 'g'))].map(match => match[0])

const isolatedEnv = (root, run, extra = {}) => {
  const home = join(root, 'home')
  const temp = join(root, 'tmp')
  mkdirSync(home, { recursive: true })
  mkdirSync(join(home, 'AppData', 'Roaming'), { recursive: true })
  mkdirSync(join(home, 'AppData', 'Local'), { recursive: true })
  mkdirSync(join(home, '.config'), { recursive: true })
  mkdirSync(join(home, '.local', 'share'), { recursive: true })
  mkdirSync(join(home, '.cache'), { recursive: true })
  mkdirSync(temp, { recursive: true })
  mkdirSync(run, { recursive: true, mode: 0o700 })
  if (process.platform === 'win32') mkdirSync(join(run, 'agent-board'), { recursive: true })
  const base = Object.fromEntries(MACHINE_ENV_KEYS.filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]))
  return {
    ...base,
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_RUNTIME_DIR: run,
    TEMP: temp,
    TMP: temp,
    TMPDIR: temp,
    CLAUDE_PROGRESS_FILE: '',
    AGENT_BOARD_TEST_PID: '',
    NO_COLOR: '1',
    CI: '',
    ...extra,
  }
}

// The board script with a stand-in browser: it notes each address it is handed, and with `redeem` it
// loads that address as a browser window would, which uses the one-use code the board gave it.
const patchedBoardScript = ({ progress, openResult, openLog, envSetup, redeem = false, openRedeemMs = redeem ? 5000 : 200, openLinkTimeoutMs }) => {
  const opening = BOARD_SCRIPT.indexOf('var openInBrowser =')
  const opened = BOARD_SCRIPT.indexOf('var isRegularFile =', opening)
  assert.ok(opening > 0 && opened > opening, 'locates openInBrowser in BOARD_SCRIPT')
  assert.ok(BOARD_SCRIPT.includes('var OPEN_REDEEM_MS = 5000;'), 'locates OPEN_REDEEM_MS in BOARD_SCRIPT')
  const logHook = openLog
    ? `process.getBuiltinModule('node:fs').appendFileSync(${JSON.stringify(openLog)}, target + '\\n'); `
    : ''
  const load = redeem ? `${BROWSER_LOAD}.then(res => res.text()).catch(() => {}); ` : ''
  const envPatch = envSetup ? `${envSetup}\n` : ''
  const stub = `var openInBrowser = (target, done) => { if (isNoWindowHere()) return done(false); ${logHook}${load}done(${JSON.stringify(openResult)}) }\n`
  let script = (`globalThis.AGENT_BOARD = ${JSON.stringify({ path: progress, lang: 'en' })}\n${envPatch}${BOARD_SCRIPT.slice(0, opening)}${stub}${BOARD_SCRIPT.slice(opened)}`)
    .replace('var OPEN_REDEEM_MS = 5000;', `var OPEN_REDEEM_MS = ${JSON.stringify(openRedeemMs)};`)
  if (openLinkTimeoutMs !== undefined) {
    const reqStart = script.indexOf('var requestOpenLink = async')
    const reqEnd = script.indexOf('var launchHere =', reqStart)
    assert.ok(reqStart > 0 && reqEnd > reqStart, 'locates requestOpenLink in BOARD_SCRIPT')
    const reqSlice = script.slice(reqStart, reqEnd)
    assert.ok(reqSlice.includes('AbortSignal.timeout(5000)'), 'locates requestOpenLink timeout in BOARD_SCRIPT')
    script = script.slice(0, reqStart) + reqSlice.replace('AbortSignal.timeout(5000)', `AbortSignal.timeout(${JSON.stringify(openLinkTimeoutMs)})`) + script.slice(reqEnd)
  }
  return script
}

const findRecords = run => {
  if (!existsSync(run)) return []
  return readdirSync(run, { recursive: true })
    .map(name => String(name))
    .filter(name => /agent-board-[a-f0-9]+\.json$/.test(name))
    .flatMap(name => {
      const file = join(run, name)
      try {
        return [{ file, ...JSON.parse(readFileSync(file, 'utf8')) }]
      } catch {
        return []
      }
    })
}

const isAlive = pid => {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code !== 'ESRCH'
  }
}

const removeDir = async dir => {
  const deadline = Date.now() + 10_000
  for (;;) {
    try {
      rmSync(dir, { recursive: true, force: true })
      return
    } catch (error) {
      if (!['EPERM', 'EBUSY', 'ENOTEMPTY'].includes(error?.code) || Date.now() >= deadline) throw error
      await delay(100)
    }
  }
}

const closeRuntimeServers = async run => {
  const records = findRecords(run)
  for (const record of records) {
    if (typeof record.url === 'string') {
      try {
        const parsed = new URL(record.url)
        await fetch(new URL('/api/close', parsed), {
          method: 'POST',
          headers: { 'x-board-token': parsed.searchParams.get('t') ?? '', 'content-type': 'application/json' },
          body: '{}',
          signal: AbortSignal.timeout(3000),
        })
      } catch {}
    }
    if (Number.isInteger(record.pid) && record.pid !== process.pid) {
      for (let i = 0; i < 200 && isAlive(record.pid); i++) await delay(20)
      if (isAlive(record.pid)) {
        try { process.kill(record.pid) } catch {}
        for (let i = 0; i < 100 && isAlive(record.pid); i++) await delay(20)
      }
    }
  }
}

const runCli = (script, args, env, timeout = 30_000) =>
  new Promise((resolve, reject) => {
    execFile(process.execPath, [script, ...args], { env, encoding: 'utf8', timeout, windowsHide: true }, (error, stdout, stderr) => {
      if (error && typeof error.code !== 'number') return reject(error)
      resolve({ status: error ? error.code : 0, stdout, stderr })
    })
  })

// The terminal board as an SSH login shows it: each step waits until the screen shows what it names,
// then presses its key. The whole output, stdout and stderr, comes back.
const driveWatch = async (script, env, shim, steps, waitMs = 20_000) => {
  const child = spawn(process.execPath, ['--require', shim, script, '--watch'], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  let out = ''
  child.stdout.on('data', chunk => { out += String(chunk) })
  child.stderr.on('data', chunk => { out += String(chunk) })
  try {
    for (const step of steps) {
      const deadline = Date.now() + waitMs
      while (Date.now() < deadline && !step.until(out)) await delay(50)
      assert.ok(step.until(out), `the terminal board never showed ${step.what}:\n${flat(out)}`)
      step.check?.(out)
      if (step.key) child.stdin.write(step.key)
    }
    child.stdin.write('q')
    await new Promise(done => {
      const timer = setTimeout(() => { try { child.kill() } catch {}; done() }, 3000)
      child.once('exit', () => { clearTimeout(timer); done() })
    })
    return out
  } finally {
    try { child.kill() } catch {}
  }
}

const withCliFixture = async ({ openResult = true, recordOpen = false, redeem = false, openRedeemMs, openLinkTimeoutMs, extraEnv = {} } = {}, runTest) => {
  const root = mkdtempSync(join(tmpdir(), 'board-one-use-cli-'))
  const run = join(root, 'run')
  const env = isolatedEnv(root, run, extraEnv)
  const progress = join(root, 'progress.md')
  const openLog = recordOpen ? join(root, 'open-calls.log') : null
  const script = join(root, 'agent-board.mjs')
  const shim = join(root, 'tty-shim.cjs')
  writeFileSync(progress, '# Progress\n## Demo\n### Synthetic task\n- [ ] Task 1\n')
  writeFileSync(script, patchedBoardScript({ progress, openResult, openLog, redeem, openRedeemMs, openLinkTimeoutMs }))
  writeFileSync(shim, TTY_SHIM)
  let failed = false
  try {
    await runTest({ root, run, env, progress, script, openLog, shim })
  } catch (error) {
    failed = true
    throw error
  } finally {
    try {
      await closeRuntimeServers(run)
      await removeDir(root)
    } catch (cleanupError) {
      if (!failed) throw cleanupError
    }
  }
}

const writeAddressFile = (run, progress, payload) => {
  const runtimeSubdir = process.platform === 'win32' ? join(run, 'agent-board') : run
  const addressFile = join(runtimeSubdir, `agent-board-${createHash('sha256').update(progress).digest('hex').slice(0, 16)}.json`)
  if (process.platform === 'win32') {
    privateRuntimeFolder(runtimeSubdir)
    writePrivateRuntimeFile(addressFile, payload)
  } else {
    writeFileSync(addressFile, payload, { mode: 0o600 })
  }
}

// A page started by an older board that will not close (a reply may be on its way): it answers its
// ping, refuses to close, and has no route that makes a one-use link. With `lan` it still opens the
// page to the network, as main's board does.
const withLegacyBoard = async ({ openResult = false, recordOpen = false, lan = false } = {}, runTest) => {
  const root = mkdtempSync(join(tmpdir(), 'board-one-use-legacy-'))
  const run = join(root, 'run')
  const env = isolatedEnv(root, run)
  const progress = join(root, 'progress.md')
  const script = join(root, 'agent-board.mjs')
  const shim = join(root, 'tty-shim.cjs')
  const openLog = recordOpen ? join(root, 'open-calls.log') : null
  writeFileSync(progress, '# Progress\n## Demo\n### Synthetic task\n- [ ] Task 1\n')
  writeFileSync(script, patchedBoardScript({ progress, openResult, openLog }))
  writeFileSync(shim, TTY_SHIM)
  const legacy = createHttpServer((req, res) => {
    const reply = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (req.url === '/api/ping') return reply(200, { ok: true, path: progress, built: '0', pageAgo: null })
    if (req.url === '/api/close') return reply(409, { ok: false })
    if (lan && req.url === '/api/lan') return reply(200, { url: LAN_URL })
    reply(404, { ok: false })
  })
  await new Promise(done => legacy.listen(0, '127.0.0.1', done))
  const { port } = legacy.address()
  const stale = `http://127.0.0.1:${port}/?t=synthetic-quiet`
  writeAddressFile(run, progress, JSON.stringify({ pid: process.pid, port, url: stale, path: progress, built: '0' }))
  let failed = false
  try {
    await runTest({ env, script, shim, openLog, stale, port })
  } catch (error) {
    failed = true
    throw error
  } finally {
    try {
      legacy.closeAllConnections?.()
      await new Promise(done => legacy.close(done))
      await removeDir(root)
    } catch (cleanupError) {
      if (!failed) throw cleanupError
    }
  }
}

// A moved board's deadline is far off unless the test is about it, so a slow computer never ends the board under a test.
const startDirectBoard = async ({ now, openLinkMs, open, openRedeemMs = 200, openLinkMax, movedGraceMs = 600_000, boardPath, isOlder = false, routes = [], boardTimes, codex, allowResume } = {}) => {
  const root = mkdtempSync(join(tmpdir(), 'board-one-use-srv-'))
  const progress = join(root, 'progress.md')
  const messages = join(root, 'messages')
  const runtimeDir = join(root, 'runtime')
  mkdirSync(messages, { recursive: true })
  mkdirSync(runtimeDir, { recursive: true, mode: 0o700 })
  writeFileSync(progress, '# Progress\n## Demo\n### Synthetic task\n- [ ] Task 1\n')
  const addressFile = join(runtimeDir, addressFileName(addressKey(progress)))
  const opened = []
  const linkKey = randomBytes(32).toString('base64url')
  let stopped
  const isStopped = new Promise(done => { stopped = done })
  const address = await new Promise((resolve, reject) => {
    startServer({
      port: 0,
      messagesDirectory: messages,
      routes,
      boardTimes,
      codex,
      allowResume,
      s: EN,
      ping: { ok: true, ...(isOlder ? { built: '0', path: boardPath } : {}) },
      addressFile,
      linkKey,
      view: () => buildView(parseProgress(readFileSync(progress, 'utf8')), [], null, Date.now(), 0, {}, EN),
      pending: () => [],
      act: () => '',
      tidy: () => '',
      clean: () => '',
      sweep: () => {},
      sweepMs: 60_000,
      paste: () => ({ isAdded: false, note: '' }),
      failure: () => null,
      idleMs: 0,
      openRedeemMs,
      movedGraceMs,
      ...(now === undefined ? {} : { now }),
      ...(openLinkMs === undefined ? {} : { openLinkMs }),
      ...(openLinkMax === undefined ? {} : { openLinkMax }),
      watch: { progress, inbox: join(root, 'inbox'), fs: () => Object.assign(new EventEmitter(), { close: () => {} }) },
      open: async url => { opened.push(url); return open ? open(url) : true },
      onReady: url => { resolve(url); return true },
      onListenError: reject,
      onStop: () => stopped(),
    })
  })
  writeFileSync(addressFile, JSON.stringify({ pid: process.pid, port: Number(new URL(address).port), url: address, path: progress, built: '', linkKey }))
  const parsed = new URL(address)
  const token = parsed.searchParams.get('t')
  const origin = parsed.origin
  const call = async (path, body, headers = {}) => {
    const res = await fetch(new URL(path, origin), {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'x-board-token': token,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    let data = {}
    try { data = text === '' ? {} : JSON.parse(text) } catch {}
    return { status: res.status, text, body: data, headers: res.headers }
  }
  const close = async () => {
    await call('/api/close', {}).catch(() => undefined)
    await isStopped
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
  // The new board's link, given to this board as its launcher gives it: sealed with the key in this board's address file,
  // with the moment the new board ends it.
  const moveTo = (url, headers, endsAt = Date.now() + 600_000) => call('/api/moved-to', { sealed: sealLink(linkKey, url), endsAt }, headers)
  return { root, progress, origin, token, linkKey, addressFile, opened, call, moveTo, isStopped, close }
}

const sessionFromHtml = html => {
  const match = /<script type="application\/json" id="page-session">([\s\S]*?)<\/script>/.exec(html)
  assert.ok(match, 'HTML embeds #page-session JSON')
  const value = JSON.parse(match[1])
  assert.equal(typeof value, 'string')
  assert.ok(value.length >= 16)
  return value
}

// The command marks a page as visible, as a page in front does with each poll.
const markVisible = async (address, page = 'page-visible') => {
  const at = new URL(address)
  const res = await fetch(new URL('/api/board', at), { headers: { 'x-board-token': at.searchParams.get('t'), 'x-board-page': page, 'x-board-visible': '1' } })
  assert.equal(res.status, 200)
  await res.text()
}

const assertOneUse = async link => {
  assert.match(link, new RegExp(`^${OPEN_LINK_RE.source}$`))
  const first = await fetch(link)
  assert.equal(first.status, 200, `${link} opens once`)
  await first.text()
  const second = await fetch(link)
  assert.equal(second.status, 403, `${link} opens only once`)
  await second.text()
}

test('a window this run opened and the board saw redeemed prints no link', { timeout: 60_000 }, async () => {
  await Promise.all([['--html'], [], ['--serve']].map(args =>
    withCliFixture({ openResult: true, recordOpen: true, redeem: true }, async ({ run, env, script, openLog }) => {
      const label = args.join(' ') || 'plain'
      const result = await runCli(script, args, env)
      assert.equal(result.status, 0, `${label}: ${result.stderr}`)
      assert.equal(result.stderr, '', label)
      assert.equal(result.stdout.trim(), EN.boardPageWindowOpened, `${label}: ${result.stdout}`)
      assert.doesNotMatch(result.stdout, /http|\/open\/|\?t=/)
      // The window used its code, so the address the browser holds opens nothing more.
      const lines = readFileSync(openLog, 'utf8').trim().split(/\r?\n/)
      assert.equal(lines.length, 1, `${label}: one window for each run`)
      const handed = lines[0]
      assert.match(handed, /^http:\/\/127\.0\.0\.1:\d+\/#o=[\w-]+&k=[\w-]+$/)
      const { origin, code } = openParts(handed)
      assert.equal((await redeem(origin, code)).status, 403, label)
      assert.equal(findRecords(run).length, 1)
      // Check --stop cleans up the server this window left running, as sequential runs did.
      assert.equal((await runCli(script, ['--stop'], env)).status, 0, label)
    })
  ))
})

describe('page one-use open CLI entry points', { concurrency: 2 }, () => {
test('an opener that reports success with no redemption still prints a one-use link', { timeout: 60_000 }, async () => {
  await withCliFixture({ openResult: true, recordOpen: true }, async ({ env, script, openLog }) => {
    const serve = await runCli(script, ['--serve'], env)
    assert.equal(serve.status, 0, serve.stderr)
    const link = openLinksIn(serve.stdout).at(-1)
    assert.ok(link, serve.stdout)
    assert.equal(serve.stdout.trim().split(/\r?\n/).at(-1), EN.serveAt(link))
    assert.equal(serve.stderr.trim(), EN.boardPageLaunchedLink(link))
    assert.doesNotMatch(`${serve.stdout}${serve.stderr}`, REUSABLE_LINK_RE)
    assert.equal(serve.stdout.includes(EN.boardPageWindowOpened), false, 'a launcher that said yes is no proof of a window')
    const launched = readFileSync(openLog, 'utf8').trim().split(/\r?\n/)
    assert.equal(launched.length, 1)
    assert.notEqual(launched[0].split('#')[0], link, 'the printed link is a fresh one, not the one the browser was handed')

    const html = await runCli(script, ['--html'], env)
    assert.equal(html.status, 0, html.stderr)
    const htmlLink = openLinksIn(html.stdout).at(-1)
    assert.ok(htmlLink && htmlLink !== link, html.stdout)
    assert.equal(html.stdout.trim(), EN.boardPageLaunchedLink(htmlLink))
    // Opening a printed link loads the page, which then counts as open: these come last.
    await assertOneUse(link)
    await assertOneUse(htmlLink)
  })
})

test('already open always comes with a fresh one-use link', { timeout: 60_000 }, async () => {
  await withCliFixture({ openResult: true, recordOpen: true }, async ({ run, env, script, openLog }) => {
    const start = await runCli(script, ['--serve', '--no-open'], env)
    assert.equal(start.status, 0, start.stderr)
    const records = findRecords(run)
    assert.equal(records.length, 1)
    const seen = new Set()
    const fresh = link => {
      assert.ok(link && !seen.has(link), `a new link each time: ${link}`)
      seen.add(link)
      return link
    }

    await markVisible(records[0].url)
    const [serve, html, keys] = await Promise.all([
      runCli(script, ['--serve'], env),
      runCli(script, ['--html'], env),
      runCli(script, ['--keys', 'o'], env),
    ])

    assert.equal(serve.status, 0, serve.stderr)
    const serveLink = fresh(openLinksIn(serve.stdout).at(-1))
    assert.equal(serve.stdout.trim().split(/\r?\n/).at(-1), EN.serveAt(serveLink))
    assert.equal(serve.stderr.trim(), EN.boardPageAlreadyOpenLink(serveLink))

    assert.equal(html.status, 0, html.stderr)
    assert.equal(html.stderr, '')
    const htmlLink = fresh(openLinksIn(html.stdout).at(-1))
    assert.equal(html.stdout.trim(), EN.boardPageAlreadyOpenLink(htmlLink))

    assert.equal(keys.status, 0, keys.stderr)
    const keysLink = fresh(openLinksIn(keys.stdout).at(-1))
    assert.ok(flat(keys.stdout).includes(flat(EN.boardPageAlreadyOpenLink(keysLink))), keys.stdout)

    for (const out of [serve, html, keys]) {
      assert.doesNotMatch(`${out.stdout}${out.stderr}`, REUSABLE_LINK_RE)
      assert.equal(out.stdout.includes(EN.boardPageWindowOpened), false)
    }
    assert.equal(existsSync(openLog), false, 'no second window while one is open')
    for (const link of seen) await assertOneUse(link)
  })
})

test('a page that vanished since its last poll still leaves a link', { timeout: 60_000 }, async () => {
  await withCliFixture({ openResult: true, recordOpen: true }, async ({ run, env, script, openLog }) => {
    const start = await runCli(script, ['--serve', '--no-open'], env)
    assert.equal(start.status, 0, start.stderr)
    // The page asked a moment ago and then its browser crashed: it never said it was leaving.
    await markVisible(findRecords(run)[0].url, 'page-crashed')
    const serve = await runCli(script, ['--serve'], env)
    assert.equal(serve.status, 0, serve.stderr)
    const link = openLinksIn(serve.stdout).at(-1)
    assert.ok(link, serve.stdout)
    assert.equal(serve.stdout.trim().split(/\r?\n/).at(-1), EN.serveAt(link))
    assert.equal(serve.stderr.trim(), EN.boardPageAlreadyOpenLink(link))
    assert.doesNotMatch(`${serve.stdout}${serve.stderr}`, REUSABLE_LINK_RE)
    assert.equal(existsSync(openLog), false)
    await assertOneUse(link)
  })
})

test('--no-open prints only a one-use link', { timeout: 60_000 }, async () => {
  const runDeepseek = async () => {
    const root = mkdtempSync(join(tmpdir(), 'board-one-use-ds-'))
    const run = join(root, 'run')
    const env = isolatedEnv(root, run)
    const progress = join(root, 'progress.md')
    const mockBoard = join(root, 'board.mjs')
    const pluginPath = join(root, 'deepseek-plugin.mjs')
    const hookScript = join(root, 'hook.mjs')
    writeFileSync(progress, '# Progress\n## Demo\n### Synthetic task\n- [ ] Task 1\n')
    writeFileSync(hookScript, '// unused hook')
    const envAssign = Object.entries(env).map(([k, v]) => `process.env[${JSON.stringify(k)}] = ${JSON.stringify(v)};`).join('\n')
      + '\ndelete process.env.SSH_CONNECTION; delete process.env.SSH_TTY;\n'
    // A browser that would open and load the page: the model's tool still gets only the link.
    writeFileSync(mockBoard, patchedBoardScript({ progress, openResult: true, redeem: true, envSetup: envAssign }))
    writeFileSync(pluginPath, deepseekLocalPlugin(process.execPath, hookScript, progress, env.HOME, mockBoard))
    let failed = false
    try {
      const mod = await import(`${pathToFileURL(pluginPath).href}?t=${Math.random().toString(16).slice(2)}`)
      let registered = null
      mod.apply({ on() {}, inject(_deps, fn) { fn({ tools: { register(tool) { registered = tool } } }) } })
      assert.ok(registered, 'registers agent_board tool')
      const reply = await registered.execute({ action: 'open' }, {})
      assert.match(reply.text, new RegExp(`^${OPEN_LINK_RE.source}$`), `the tool answers with the link alone: ${reply.text}`)
      assert.doesNotMatch(readFileSync(progress, 'utf8'), LOCAL_ADDRESS_RE)
      await assertOneUse(reply.text)
    } catch (error) {
      failed = true
      throw error
    } finally {
      try {
        await closeRuntimeServers(run)
        await removeDir(root)
      } catch (cleanupError) {
        if (!failed) throw cleanupError
      }
    }
  }
  const runCommands = () => withCliFixture({ openResult: true, recordOpen: true, redeem: true }, async ({ run, env, script, openLog }) => {
    const serve = await runCli(script, ['--serve', '--no-open'], env)
    assert.equal(serve.status, 0, serve.stderr)
    assert.equal(serve.stderr, '')
    const serveLink = openLinksIn(serve.stdout).at(-1)
    assert.ok(serveLink, serve.stdout)
    assert.equal(serve.stdout.trim(), EN.serveAt(serveLink))
    // The plugin's own call for a model is this one, and it reads that line as the link.
    assert.ok(liveBoardArgv('agent-board.mjs', 'en', false).includes('--no-open'))
    assert.deepEqual(liveBoardPage(serve.stdout, EN), { url: serveLink, isKept: false })

    // A page in front does not turn --no-open into an "already open" claim.
    await markVisible(findRecords(run)[0].url)
    const html = await runCli(script, ['--html', '--no-open'], env)
    assert.equal(html.status, 0, html.stderr)
    assert.equal(html.stderr, '')
    const htmlLink = html.stdout.trim()
    assert.match(htmlLink, new RegExp(`^${OPEN_LINK_RE.source}$`))
    assert.notEqual(htmlLink, serveLink)
    assert.equal(existsSync(openLog), false, '--no-open launches nothing')
    await assertOneUse(serveLink)
    await assertOneUse(htmlLink)
  })
  await Promise.all([runDeepseek(), runCommands()])
})

test('over SSH every open prints a fresh one-use link', { timeout: 60_000 }, async () => {
  await withCliFixture({ openResult: true, recordOpen: true, redeem: true }, async ({ run, env, script, openLog }) => {
    const start = await runCli(script, ['--serve', '--no-open'], env)
    assert.equal(start.status, 0, start.stderr)
    const records = findRecords(run)
    assert.equal(records.length, 1)
    const port = records[0].port
    const sshEnv = { ...env, ...SSH }
    const seen = new Set()
    const fresh = link => {
      assert.ok(link && !seen.has(link), `a new link each time: ${link}`)
      seen.add(link)
      return link
    }

    // A page open on the remote computer: the person at the SSH client still needs the forward and a link.
    await markVisible(records[0].url)
    const [serve, html, keys] = await Promise.all([
      runCli(script, ['--serve'], sshEnv),
      runCli(script, ['--html'], sshEnv),
      runCli(script, ['--keys', 'o'], sshEnv),
    ])

    assert.equal(serve.status, 0, serve.stderr)
    const serveLink = fresh(openLinksIn(serve.stdout).at(-1))
    assert.equal(serve.stdout.trim().split(/\r?\n/).at(-1), EN.serveAt(serveLink))
    assert.equal(serve.stderr.trim(), EN.serveSshHint(port, SSH_TARGET, serveLink))

    assert.equal(html.status, 0, html.stderr)
    const htmlLink = fresh(openLinksIn(html.stdout).at(-1))
    assert.deepEqual(html.stdout.trim().split(/\r?\n/), [EN.serveSshHint(port, SSH_TARGET, htmlLink), htmlLink])

    assert.equal(keys.status, 0, keys.stderr)
    const keysLink = fresh(openLinksIn(keys.stdout).at(-1))
    assert.ok(flat(keys.stdout).includes(flat(EN.serveSshHint(port, SSH_TARGET, keysLink))), keys.stdout)

    for (const out of [serve, html, keys]) {
      const all = `${out.stdout}${out.stderr}`
      assert.doesNotMatch(all, REUSABLE_LINK_RE)
      assert.equal(all.includes('already open'), false, all)
      assert.equal(all.includes(EN.boardPageWindowOpened), false, all)
    }
    assert.equal(existsSync(openLog), false, 'nothing is launched over SSH')
    for (const link of seen) await assertOneUse(link)
  })
})

test('the SSH watcher shows no stored link and o mints a new one', { timeout: 60_000 }, async () => {
  await withCliFixture({ openResult: false }, async ({ run, env, script, shim }) => {
    const sshEnv = { ...env, ...SSH }
    let first = null
    let second = null
    // The hint stays on the screen as long as the board runs (minutes or hours), so it holds no link
    // that would be used up or expire meanwhile: each press of o makes its own.
    const out = await driveWatch(script, sshEnv, shim, [
      {
        what: 'the forward hint',
        until: text => text.includes('Forward port to open the page'),
        check: text => {
          const port = findRecords(run)[0]?.port
          assert.ok(port, 'the watcher started the page')
          assert.ok(flat(text).includes(flat(EN.serveSshForwardKey(port, SSH_TARGET))), flat(text))
          assert.deepEqual(openLinksIn(text), [], 'the hint holds no link')
        },
        key: 'o',
      },
      { what: 'a link after o', until: text => openLinksIn(text).length > 0, check: text => { first = openLinksIn(text).at(-1) }, key: 'o' },
      { what: 'a second link after o', until: text => openLinksIn(text).some(link => link !== first), check: text => { second = openLinksIn(text).find(link => link !== first) } },
    ])
    assert.ok(first && second && first !== second)
    assert.doesNotMatch(out, REUSABLE_LINK_RE)
    assert.equal(out.includes('already open'), false)
    await assertOneUse(first)
    await assertOneUse(second)
  })
})

test('a kept older server opens through the launcher and prints no token', { timeout: 60_000 }, async () => {
  await withLegacyBoard({ openResult: true, recordOpen: true }, async ({ env, script, openLog, stale }) => {
    const [serve, html] = await Promise.all([runCli(script, ['--serve'], env), runCli(script, ['--html'], env)])
    assert.equal(serve.status, 0, serve.stderr)
    assert.deepEqual(serve.stdout.trim().split(/\r?\n/), [EN.serveKept, EN.boardPageWindowOpened])
    assert.equal(html.status, 0, html.stderr)
    assert.deepEqual(html.stdout.trim().split(/\r?\n/), [EN.serveKept, EN.boardPageWindowOpened])
    for (const out of [serve, html]) {
      const all = `${out.stdout}${out.stderr}`
      assert.doesNotMatch(all, LOCAL_ADDRESS_RE)
      assert.equal(all.includes('synthetic-quiet'), false)
    }
    // The older page's address goes only to the browser, as on main.
    assert.deepEqual(readFileSync(openLog, 'utf8').trim().split(/\r?\n/), [stale, stale])
  })
})
})

const assertRefused = (label, out, status, note) => {
  if (status !== undefined) assert.equal(status, 1, `${label} exits 1:\n${out}`)
  assert.ok(flat(out).includes(flat(note)), `${label} says what to do:\n${out}`)
  for (const claim of [EN.serveKept, EN.boardPageWindowOpened, EN.boardPageAlreadyOpen, 'already open']) {
    assert.equal(out.includes(claim), false, `${label} must not say ${claim}:\n${out}`)
  }
  assert.doesNotMatch(out, REUSABLE_LINK_RE)
  assert.doesNotMatch(out, OPEN_LINK_RE)
  assert.equal(out.includes('synthetic-quiet'), false)
}

test('a kept older server that cannot make a link refuses with the next step', { timeout: 90_000 }, async () => {
  await withLegacyBoard({ openResult: false, recordOpen: true }, async ({ env, script, shim, port }) => {
    const sshEnv = { ...env, ...SSH }
    const runs = [
      ['--serve (launcher fails)', ['--serve'], env],
      ['--html (launcher fails)', ['--html'], env],
      ['--serve --no-open', ['--serve', '--no-open'], env],
      ['--html --no-open', ['--html', '--no-open'], env],
      ['--serve over SSH', ['--serve'], sshEnv],
      ['--html over SSH', ['--html'], sshEnv],
    ]
    const [results, watched] = await Promise.all([
      Promise.all(runs.map(([, args, runEnv]) => runCli(script, args, runEnv))),
      driveWatch(script, sshEnv, shim, [
        { what: 'the forward hint', until: text => text.includes('Forward port to open the page'), check: text => assert.ok(flat(text).includes(flat(EN.serveSshForwardKey(port, SSH_TARGET))), flat(text)), key: 'o' },
        { what: 'the refusal after o', until: text => flat(text).includes(flat(EN.serveKeptNoLink)) },
      ]),
    ])
    results.forEach((result, index) => {
      const [label] = runs[index]
      assertRefused(label, `${result.stdout}${result.stderr}`, result.status, EN.serveKeptNoLink)
      assert.equal(result.stdout.trim().split(/\r?\n/).at(-1), EN.serveKeptNoLink, label)
    })
    // The terminal board's screen gets the same exclusions as the commands' output.
    assertRefused('the SSH watcher', watched, undefined, EN.serveKeptNoLink)
  })
})

test('a failed link request says the same thing at every entry point', { timeout: 90_000 }, async () => {
  // A page of this very board that answers its ping but never answers for a link (a busy disk, a stuck
  // event loop): not an older page, so nothing about keeping one.
  const runBusy = () => withCliFixture({ openLinkTimeoutMs: 600, extraEnv: { AGENT_BOARD_TEST_PID: String(process.pid) } }, async ({ run, env, progress, script, shim }) => {
    const held = new Set()
    const busy = createHttpServer((req, res) => {
      if (req.url === '/api/ping') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, path: progress, built: String(statSync(script).mtimeMs), allowResume: false, codexSend: true, pageAgo: null }))
        return
      }
      if (req.url === '/api/open-link') { held.add(res); return }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end('{}')
    })
    await new Promise(done => busy.listen(0, '127.0.0.1', done))
    const { port } = busy.address()
    writeAddressFile(run, progress, JSON.stringify({ pid: process.pid, port, url: `http://127.0.0.1:${port}/?t=synthetic-busy`, path: progress, built: String(statSync(script).mtimeMs) }))
    try {
      const sshEnv = { ...env, ...SSH }
      const runs = [['--serve', ['--serve']], ['--html', ['--html']], ['--keys o', ['--keys', 'o']]]
      const [results, watched] = await Promise.all([
        Promise.all(runs.map(([, args]) => runCli(script, args, env))),
        driveWatch(script, sshEnv, shim, [
          { what: 'the forward hint', until: text => text.includes('Forward port to open the page'), key: 'o' },
          { what: 'the busy note after o', until: text => flat(text).includes(flat(EN.serveBusy)) },
        ]),
      ])
      results.forEach((result, index) => {
        const [label] = runs[index]
        const all = `${result.stdout}${result.stderr}`
        assertRefused(label, all, result.status, EN.serveBusy)
        assert.equal(all.includes('synthetic-busy'), false)
        assert.equal(all.includes(EN.serveKeptNoLink), false, label)
        if (label !== '--keys o') assert.equal(result.stdout.trim().split(/\r?\n/).at(-1), EN.serveBusy, label)
      })
      assertRefused('the SSH watcher', watched, undefined, EN.serveBusy)
    } finally {
      for (const res of held) res.destroy()
      busy.closeAllConnections?.()
      await new Promise(done => busy.close(done))
    }
  })
  // Something that takes the connection and says nothing at all, kept because its process still runs.
  const runSilent = () => withCliFixture({ openLinkTimeoutMs: 600, extraEnv: { AGENT_BOARD_TEST_PID: String(process.pid) } }, async ({ run, env, progress, script }) => {
    const sockets = new Set()
    const silent = createNetServer(socket => {
      sockets.add(socket)
      socket.on('error', () => {})
    })
    await new Promise(done => silent.listen(0, '127.0.0.1', done))
    const { port } = silent.address()
    writeAddressFile(run, progress, JSON.stringify({ pid: process.pid, port, url: `http://127.0.0.1:${port}/?t=synthetic-quiet`, path: progress, built: String(statSync(script).mtimeMs) }))
    try {
      const results = await Promise.all([runCli(script, ['--serve', '--no-open'], env), runCli(script, ['--html', '--no-open'], env)])
      for (const [index, result] of results.entries()) {
        const label = index === 0 ? '--serve --no-open (silent)' : '--html --no-open (silent)'
        assertRefused(label, `${result.stdout}${result.stderr}`, result.status, EN.serveBusy)
        assert.equal(result.stdout.trim().split(/\r?\n/).at(-1), EN.serveBusy, label)
      }
    } finally {
      for (const socket of sockets) socket.destroy()
      await new Promise(done => silent.close(done))
    }
  })
  await runBusy()
  await runSilent()
})

describe('page one-use open legacy LAN and fallback', { concurrency: 2 }, () => {
test('a kept older server still hands the phone its LAN address', { timeout: 60_000 }, async () => {
  await withLegacyBoard({ lan: true }, async ({ env, script }) => {
    const argSets = [['--serve', '--lan', '--no-open'], ['--lan', '--no-open']]
    const results = await Promise.all(argSets.map(args => runCli(script, args, env)))
    argSets.forEach((args, index) => {
      const label = args.join(' ')
      const result = results[index]
      const all = `${result.stdout}${result.stderr}`
      assert.equal(result.status, 1, `${label}: ${all}`)
      assert.ok(result.stdout.includes(EN.serveKeptNoLink), `${label}: ${all}`)
      assert.ok(result.stdout.includes(EN.serveLanAt(LAN_URL)), `${label}: the phone still gets its address: ${all}`)
      assert.ok(result.stdout.includes(EN.serveLanWarn), label)
      assert.doesNotMatch(all, LOCAL_ADDRESS_RE, `${label}: nothing local to reuse`)
      assert.equal(all.includes('synthetic-quiet'), false, label)
      for (const claim of [EN.serveKept, EN.boardPageWindowOpened, EN.boardPageAlreadyOpen, 'already open']) assert.equal(all.includes(claim), false, `${label}: ${claim}`)
    })
  })
})

test('failed browser opener prints a one-use link whose second GET is refused', { timeout: 60_000 }, async () => {
  await withCliFixture({ openResult: false }, async ({ run, env, script }) => {
    const htmlRun = await runCli(script, ['--html'], env)
    assert.equal(htmlRun.status, 0, htmlRun.stderr)
    assert.equal(htmlRun.stderr, '')
    assert.doesNotMatch(htmlRun.stdout, REUSABLE_LINK_RE)
    const htmlMatch = OPEN_LINK_RE.exec(htmlRun.stdout)
    assert.ok(htmlMatch, `expected one-use link in stdout:\n${htmlRun.stdout}`)
    assert.equal(htmlRun.stdout.trim(), EN.serveBrowserNone(htmlMatch[0]))

    const records = findRecords(run)
    assert.equal(records.length, 1)
    const addressToken = new URL(records[0].url).searchParams.get('t')
    const oneUseUrl = htmlMatch[0]

    const serveRun = await runCli(script, ['--serve'], env)
    assert.equal(serveRun.status, 0, serveRun.stderr)
    assert.doesNotMatch(serveRun.stdout, REUSABLE_LINK_RE)
    assert.doesNotMatch(serveRun.stderr, REUSABLE_LINK_RE)
    const serveOutUrl = OPEN_LINK_RE.exec(serveRun.stdout)?.[0]
    const serveErrUrl = OPEN_LINK_RE.exec(serveRun.stderr)?.[0]
    assert.ok(serveOutUrl && serveErrUrl)
    assert.equal(serveOutUrl, serveErrUrl, '--serve stdout and stderr share the exact same one-use link')

    const firstGet = await fetch(oneUseUrl)
    assert.equal(firstGet.status, 200)
    assert.equal(firstGet.headers.get('set-cookie'), null, 'one-use open response sets no host-wide cookie')
    const html = await firstGet.text()
    assert.equal(html.includes(addressToken), false, 'page HTML never discloses the reusable address-file token')
    const pageSession = sessionFromHtml(html)

    const secondGet = await fetch(oneUseUrl)
    assert.equal(secondGet.status, 403, 'second GET to one-use link must be refused')
    await secondGet.text()

    const rootUrl = new URL('/', oneUseUrl)
    const reload = await fetch(rootUrl)
    assert.equal(reload.status, 200, 'bare GET / serves the static empty shell for sessionStorage reload')
    assert.equal(reload.headers.get('set-cookie'), null)
    const reloadHtml = await reload.text()
    assert.equal(reloadHtml.includes('id="page-session"'), false, 'bare GET / embeds no session secret')
    assert.equal(reloadHtml.includes(addressToken), false, 'bare GET / embeds no reusable token')

    const badRootHost = await new Promise((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port: rootUrl.port, method: 'GET', path: '/', headers: { host: `evil.example:${rootUrl.port}` } }, res => {
        res.resume().on('end', () => resolve(res.statusCode))
      })
      req.on('error', reject)
      req.end()
    })
    assert.equal(badRootHost, 421, 'bare GET / rejects invalid Host headers')

    assert.equal((await fetch(new URL('/?t=wrong', oneUseUrl))).status, 403, 'GET /?t=wrong is refused')
    assert.equal((await fetch(new URL('/api/board', oneUseUrl))).status, 403, 'API route without token is refused')
    assert.equal((await fetch(new URL('/api/board', oneUseUrl), { headers: { 'x-board-token': pageSession } })).status, 200, 'API route with redeemed pageSession succeeds')

    assert.equal((await fetch(serveOutUrl)).status, 200)
    assert.equal((await fetch(serveOutUrl)).status, 403)
  })
})
})

test('concurrent and non-GET requests against a one-use link consume it at most once', { timeout: 20_000 }, async () => {
  const board = await startDirectBoard()
  let failed = false
  try {
    assert.equal((await board.call('/api/open-link', {}, { origin: board.origin })).status, 403)
    const minted = await board.call('/api/open-link', {})
    assert.equal(minted.status, 200)
    assert.match(minted.body.url, /^http:\/\/127\.0\.0\.1:\d+\/open\/[\w-]+$/)
    const oneUseUrl = minted.body.url

    for (const method of ['POST', 'HEAD', 'PUT', 'DELETE']) {
      assert.equal((await fetch(oneUseUrl, { method })).status, 405, `${method} must be refused without consuming link`)
    }
    assert.equal((await fetch(oneUseUrl, { headers: { 'sec-purpose': 'prefetch' } })).status, 403)

    // Invalid Host header gets 421 and must not consume the code (use node:http to send custom Host header).
    const target = new URL(oneUseUrl)
    const badHostStatus = await new Promise((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port: target.port, method: 'GET', path: target.pathname, headers: { host: `evil.example:${target.port}` } }, res => {
        res.resume().on('end', () => resolve(res.statusCode))
      })
      req.on('error', reject)
      req.end()
    })
    assert.equal(badHostStatus, 421)

    const concurrent = await Promise.all(Array.from({ length: 8 }, () => fetch(oneUseUrl)))
    assert.deepEqual(concurrent.map(res => res.status).sort((x, y) => x - y), [200, 403, 403, 403, 403, 403, 403, 403])
  } catch (error) {
    failed = true
    throw error
  } finally {
    try { await board.close() } catch (cleanupError) { if (!failed) throw cleanupError }
  }
})

test('an expired one-use link is refused, and a full open-link table refuses a new mint instead of pushing a code out', { timeout: 20_000 }, async () => {
  let clock = 1_000_000
  const board = await startDirectBoard({ now: () => clock, openLinkMs: 5_000 })
  let failed = false
  try {
    const first = await board.call('/api/open-link', {})
    assert.equal(first.status, 200)
    clock += 6_000
    assert.equal((await fetch(first.body.url)).status, 403)

    const links = []
    for (let i = 0; i < 64; i += 1) {
      const minted = await board.call('/api/open-link', {})
      assert.equal(minted.status, 200)
      links.push(minted.body.url)
    }
    const extra = await board.call('/api/open-link', {})
    assert.equal(extra.status, 503, 'the 65th unused link is refused')
    assert.deepEqual(extra.body, { error: 'busy' })
    assert.equal((await fetch(links[0])).status, 200, 'the oldest unused link was not pushed out')
    assert.equal((await fetch(links[0])).status, 403)
    // A link used frees its place.
    assert.equal((await board.call('/api/open-link', {})).status, 200)
    // Past their lifetime the rest go, and minting works again.
    clock += 6_000
    assert.equal((await fetch(links[63])).status, 403)
    assert.equal((await board.call('/api/open-link', {})).status, 200)
  } catch (error) {
    failed = true
    throw error
  } finally {
    try { await board.close() } catch (cleanupError) { if (!failed) throw cleanupError }
  }
})

test('a link the command minted first still works when windows that never loaded fill the cap', { timeout: 20_000 }, async () => {
  // A cap of four stands for the board's 64: three keyed codes from windows that never loaded stay,
  // then a command mints its link, and its own window's code finds the table full.
  const board = await startDirectBoard({ openLinkMax: 4, openRedeemMs: 0 })
  let failed = false
  try {
    for (let i = 0; i < 3; i += 1) assert.equal((await board.call('/api/open', { asApp: true })).body.isRedeemed, false)
    const fallback = (await board.call('/api/open-link', {})).body.url
    const opened = await board.call('/api/open', { asApp: true })
    assert.equal(opened.status, 503, 'the table is full: the window is not opened')
    assert.deepEqual(opened.body, { error: 'busy' })
    assert.equal(board.opened.length, 3, 'the refused open started no window')
    // The command prints the link it minted first: it still lets the person in.
    const res = await fetch(fallback)
    assert.equal(res.status, 200, 'the printed link was pushed out by the window code minted after it')
    assert.equal((await res.text()).includes('id="page-session"'), true)
  } catch (error) {
    failed = true
    throw error
  } finally {
    try { await board.close() } catch (cleanupError) { if (!failed) throw cleanupError }
  }
})

test('page session cannot call client-only control routes, and /api/open uses a one-use link that pairs the page secret for /api/approvals/switch', { timeout: 20_000 }, async () => {
  const board = await startDirectBoard()
  let failed = false
  try {
    const opened = await board.call('/api/open', { asApp: true })
    assert.equal(opened.status, 200)
    assert.equal(board.opened.length, 1)
    assert.match(board.opened[0], /^http:\/\/127\.0\.0\.1:\d+\/#o=[\w-]+&k=[\w-]+$/)
    assert.doesNotMatch(board.opened[0], REUSABLE_LINK_RE)

    // The board's window trades its code by POST (#2273); a GET of /open/<code> is the same one use.
    const { openPath: openUrl, key: pairKey } = openParts(board.opened[0])
    assert.ok(pairKey)

    const redeemed = await fetch(openUrl)
    assert.equal(redeemed.status, 200)
    const html = await redeemed.text()
    const pageSession = sessionFromHtml(html)
    assert.notEqual(pageSession, board.token)

    const asPage = (path, body, extra = {}, sendOrigin = true) => fetch(new URL(path, board.origin), {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'x-board-token': pageSession,
        'x-board-page': 'p-one-use',
        ...(sendOrigin ? { origin: board.origin } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...extra,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })

    for (const withOrigin of [false, true]) {
      assert.equal((await asPage('/api/board', undefined, {}, withOrigin)).status, 200)
      assert.equal((await asPage('/api/ping', undefined, {}, withOrigin)).status, 403)
      assert.equal((await asPage('/api/open', { asApp: true }, {}, withOrigin)).status, 403)
      assert.equal((await asPage('/api/open-link', {}, {}, withOrigin)).status, 403)
      assert.equal((await asPage('/api/lan', { address: '' }, {}, withOrigin)).status, 403)
      assert.equal((await asPage('/api/package', { version: '9.9.9' }, {}, withOrigin)).status, 403)
      assert.equal((await asPage('/api/approvals/ask', {}, {}, withOrigin)).status, 403)
      assert.equal((await asPage('/api/messages/poll', {}, {}, withOrigin)).status, 403)
      assert.equal((await asPage('/api/messages/register', {}, {}, withOrigin)).status, 403)
    }

    // When /api/open's opener fails, the freshly minted unused open code is deleted immediately.
    const failingOpenBoard = await startDirectBoard({ open: async () => false })
    try {
      const failedOpened = await failingOpenBoard.call('/api/open', { asApp: true })
      assert.equal(failedOpened.status, 200)
      assert.equal(failingOpenBoard.opened.length, 1)
      const failedOpenUrl = openParts(failingOpenBoard.opened[0]).openPath
      assert.match(failedOpenUrl, OPEN_LINK_RE)
      assert.equal((await fetch(failedOpenUrl)).status, 403, 'failed /api/open deletes unused code immediately')
    } finally {
      await failingOpenBoard.close()
    }

    const paired = await asPage('/api/approvals/pair', { key: pairKey })
    assert.equal(paired.status, 200)
    const secret = (await paired.json()).secret
    assert.equal(typeof secret, 'string')
    assert.ok(secret.length > 0)

    const switchClientOnly = await board.call('/api/approvals/switch', { enabled: false }, { origin: board.origin, 'x-board-page': 'p-one-use' })
    assert.equal(switchClientOnly.status, 403)
    const switchWithoutSecret = await asPage('/api/approvals/switch', { enabled: false })
    assert.equal(switchWithoutSecret.status, 403)

    const switched = await asPage('/api/approvals/switch', { enabled: false }, { 'x-board-approve': secret })
    assert.equal(switched.status, 200)
    assert.equal((await switched.json()).isOff, true)
    assert.equal((await fetch(openUrl)).status, 403, 'replaying the keyed /open/ link is refused')
  } catch (error) {
    failed = true
    throw error
  } finally {
    try { await board.close() } catch (cleanupError) { if (!failed) throw cleanupError }
  }
})

test('Claude plugin liveBoardPage omits links when a window opened and accepts one-use links on fallback', () => {
  for (const s of [EN, ZH_TW, ZH_CN]) {
    assert.equal(typeof s.boardPageWindowOpened, 'string')
    assert.deepEqual(liveBoardPage(`${s.boardPageWindowOpened}\n`, s), { url: '', isKept: false, opened: 'window' })
    assert.deepEqual(liveBoardPage(`${s.serveKept}\n${s.boardPageWindowOpened}\n`, s), { url: '', isKept: true, opened: 'window' })
    // "Already open" never stands alone: the board always prints a link with it.
    assert.equal(liveBoardPage(`${s.boardPageAlreadyOpen}\n`, s), null)
    const oneUse = 'http://127.0.0.1:45678/open/synthetic-one-use-code'
    assert.deepEqual(liveBoardPage(`${s.serveAt(oneUse)}\n`, s), { url: oneUse, isKept: false })
  }
})

test('replaying a keyed one-use open link after attacker pairs #k revokes the attacker secret and locks approvals off', { timeout: 20_000 }, async () => {
  const board = await startDirectBoard()
  let failed = false
  try {
    const opened = await board.call('/api/open', { asApp: true })
    assert.equal(opened.status, 200)
    // The board's window trades its code by POST (#2273); a GET of /open/<code> is the same one use.
    const { openPath: openUrl, key: pairKey } = openParts(board.opened[0])
    assert.ok(pairKey)

    const attackerGet = await fetch(openUrl)
    assert.equal(attackerGet.status, 200)
    const attackerSession = sessionFromHtml(await attackerGet.text())

    const asAttacker = (path, body, extra = {}) => fetch(new URL(path, board.origin), {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'x-board-token': attackerSession,
        'x-board-page': 'p-attacker',
        origin: board.origin,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...extra,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })

    const paired = await asAttacker('/api/approvals/pair', { key: pairKey })
    assert.equal(paired.status, 200)
    const { secret } = await paired.json()
    assert.ok(typeof secret === 'string' && secret.length > 0)

    // Real browser opens the stolen link second: 403 and approvals lock down immediately.
    const browserGet = await fetch(openUrl)
    assert.equal(browserGet.status, 403)

    const boardState = await (await asAttacker('/api/board')).json()
    assert.equal(boardState.approvals?.isLockdown, true, 'replay locks approvals off')
    const switchAfterReplay = await asAttacker('/api/approvals/switch', { enabled: false }, { 'x-board-approve': secret })
    assert.equal(switchAfterReplay.status, 403, 'attacker secret is revoked after open-link replay')
  } catch (error) {
    failed = true
    throw error
  } finally {
    try { await board.close() } catch (cleanupError) { if (!failed) throw cleanupError }
  }
})

// Runs the page's own script against a fake document. Timers wait until the test runs them, so the
// test drives the page's poll; listeners are kept so the test can press a button.
const runServedPageInOrigin = async (html, pageUrl, originStores, { throwStorage = false, innerWidth, boardAnswer, answer } = {}) => {
  const nodes = new Map()
  const makeEl = tag => ({
    tag,
    childNodes: [],
    attributes: {},
    style: {},
    listeners: {},
    className: '',
    value: '',
    _text: '',
    set textContent(v) { this._text = v; if (v === '') this.childNodes = [] },
    get textContent() { return this._text },
    // The page script reads a shelf head's first child, its chevron (#1937).
    get firstChild() { return this.childNodes[0] ?? null },
    set id(v) { this.attributes.id = v; nodes.set(v, this) },
    get id() { return this.attributes.id ?? '' },
    appendChild(c) { c.parentNode = this; this.childNodes.push(c); return c },
    removeChild(c) { this.childNodes = this.childNodes.filter(x => x !== c) },
    insertBefore(c) { return this.appendChild(c) },
    insertAdjacentElement() {},
    remove() { this.parentNode?.removeChild(this) },
    setAttribute(k, v) { this.attributes[k] = v; if (k === 'id') nodes.set(v, this) },
    getAttribute(k) { return this.attributes[k] ?? null },
    removeAttribute(k) { delete this.attributes[k] },
    addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn) },
    // Only the reply boxes are found, by the selector the page keeps its drafts with.
    querySelectorAll(selector) { return selector === 'textarea[data-key]' ? this.childNodes.flatMap(one => [...(one.tag === 'textarea' && one.getAttribute('data-key') !== null ? [one] : []), ...one.querySelectorAll(selector)]) : [] },
    querySelector() { return makeEl('div') },
  })
  const mainEl = makeEl('main')
  const textOf = el => el.textContent + el.childNodes.map(textOf).join('')
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, makeEl('div'))
    return nodes.get(id)
  }
  // As in the served page: Settings starts closed.
  get('settings').hidden = true
  const words = html.match(/<script[^>]*id="words"[^>]*>([\s\S]*?)<\/script>/)
  if (words) get('words').textContent = words[1]
  const pageSessionTag = html.match(/<script[^>]*id="page-session"[^>]*>([\s\S]*?)<\/script>/)
  if (pageSessionTag) get('page-session').textContent = pageSessionTag[1]
  const script = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)]
    .map(m => m[1])
    .find(code => code.includes('(function ()'))
  assert.ok(script, 'served HTML contains PAGE_SCRIPT')

  const url = new URL(pageUrl)
  if (!originStores.has(url.origin)) originStores.set(url.origin, new Map())
  const store = originStores.get(url.origin)
  const sessionStorage = {
    getItem: key => store.get(key) ?? null,
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: key => store.delete(key),
  }
  let currentPath = url.pathname + url.search + url.hash
  const replacements = []
  // Window events the page listens for (pageshow, pagehide); the test fires them, as the browser would.
  const windowListeners = {}
  let closes = 0
  // The person says yes to every question the page asks.
  const windowObject = { addEventListener: (type, fn) => { (windowListeners[type] ??= []).push(fn) }, close() { closes += 1 }, confirm: () => true }
  // A window width, for the wide-window detail panel (1440 and over); the test can resize it.
  if (innerWidth !== undefined) windowObject.innerWidth = innerWidth
  let boardPollResolve
  const fetched = []
  const firstBoardPoll = new Promise(resolve => { boardPollResolve = resolve })
  const timers = new Map()
  let timerSeq = 0
  // Each delay the page asked for, in order.
  const delays = []
  // Each answer the page got: its path, status, the token the call sent, and the new board's link if it holds one.
  const answers = []
  const document = {
    body: get('body'),
    activeElement: null,
    getElementById: id => nodes.get(id) ?? get(id),
    createElement: makeEl,
    createTextNode: () => makeEl('text'),
    querySelector: selector => selector === 'main' ? mainEl : makeEl('div'),
    querySelectorAll: () => [],
    addEventListener() {},
    title: '',
  }
  const vmContext = {
    document,
    location: { pathname: url.pathname, search: url.search, hash: url.hash, replace: next => replacements.push(next) },
    history: { replaceState: (_s, _t, next) => { currentPath = next } },
    URLSearchParams,
    crypto: { randomUUID },
    window: windowObject,
    navigator: {},
    setTimeout: (fn, ms) => { timerSeq += 1; timers.set(timerSeq, fn); delays.push(ms); return timerSeq },
    clearTimeout: id => { timers.delete(id) },
    fetch: async (target, init = {}) => {
      fetched.push(String(target))
      if (String(target).startsWith('/api/board') && boardAnswer !== undefined) {
        boardPollResolve({ status: 200 })
        return Response.json(typeof boardAnswer === 'function' ? boardAnswer() : boardAnswer)
      }
      const stood = answer?.(String(target), init)
      if (stood !== undefined) return stood
      const res = await fetch(new URL(target, url.origin), {
        ...init,
        headers: { ...(init.headers ?? {}), origin: url.origin },
      })
      if (String(target).startsWith('/api/board')) boardPollResolve({ status: res.status, tokenSent: init.headers?.['x-board-token'] ?? '' })
      const got = { path: String(target), status: res.status, token: init.headers?.['x-board-token'] ?? '' }
      answers.push(got)
      if (got.path.startsWith('/api/board')) got.next = (await res.clone().json().catch(() => null))?.next
      return res
    },
  }
  if (throwStorage) {
    Object.defineProperty(vmContext, 'sessionStorage', {
      enumerable: true,
      configurable: true,
      get() { throw new Error('SecurityError') },
    })
  } else {
    vmContext.sessionStorage = sessionStorage
  }
  runInNewContext(script, vmContext, { timeout: 1000 })
  return {
    firstBoardPoll,
    polled: () => fetched.some(path => path.startsWith('/api/board')),
    pollCount: () => fetched.filter(path => path.startsWith('/api/board')).length,
    fetched: () => [...fetched],
    // Runs every timer that is due by now, as the browser would once their delays pass.
    runTimers: () => {
      const due = [...timers.values()]
      timers.clear()
      for (const fn of due) { try { fn() } catch {} }
      return due.length
    },
    fireWindow: (type, event) => { for (const fn of windowListeners[type] ?? []) fn(event) },
    setWidth: width => { windowObject.innerWidth = width },
    // Every node the page drew that carries this class, found from the nodes it looked up by id.
    findByClass: cls => {
      const found = new Set()
      const walk = node => {
        if (String(node.className).split(/\s+/).includes(cls)) found.add(node)
        for (const child of node.childNodes ?? []) walk(child)
      }
      for (const root of nodes.values()) walk(root)
      return [...found]
    },
    click: node => { for (const fn of node.listeners.click ?? []) fn({ preventDefault() {} }) },
    // The wide-window detail panel: whether it is hidden, what it holds, and the shell's `data-detail`.
    detailPanel: () => ({ isHidden: get('detail-rail').hidden === true, text: textOf(get('detail-rail')), detail: get('shell').getAttribute('data-detail') }),
    sheetState: () => ({ sheet: get('shell').getAttribute('data-sheet'), inert: get('stage').inert, role: get('detail-rail').getAttribute('role') }),
    press: id => { for (const fn of get(id).listeners.click ?? []) fn({ preventDefault() {} }) },
    currentPath: () => currentPath,
    replacements: () => [...replacements],
    closeCount: () => closes,
    delays: () => [...delays],
    answers: () => [...answers],
    offlineText: () => textOf(get('offline')),
    mainText: () => textOf(mainEl),
    // The text boxes in the page's main part, such as the words a moved page keeps.
    mainBoxes: () => { const walk = node => node.childNodes.flatMap(one => [...(one.tag === 'textarea' ? [one.value] : []), ...walk(one)]); return walk(mainEl) },
    replyBoxes: () => [...new Set([...nodes.values()].flatMap(node => node.querySelectorAll('textarea[data-key]')))],
  }
}

// Counts looks, not time: after the whole process stood still, what it waits for still gets its turns.
const waitUntil = async (isDone, what, waitMs = 3_000) => {
  for (let looks = 0; looks < waitMs / 20 && !isDone(); looks += 1) await delay(20)
  assert.ok(isDone(), what)
}

test('two local boards on different ports issue no cookies, reload independently via origin-scoped sessionStorage, and reject each other sessions', { timeout: 25_000 }, async () => {
  const boardA = await startDirectBoard()
  const boardB = await startDirectBoard()
  let failed = false
  try {
    const linkA = (await boardA.call('/api/open-link', {})).body.url
    const linkB = (await boardB.call('/api/open-link', {})).body.url
    const resA = await fetch(linkA)
    const resB = await fetch(linkB)
    assert.equal(resA.status, 200)
    assert.equal(resB.status, 200)
    assert.equal(resA.headers.get('set-cookie'), null)
    assert.equal(resB.headers.get('set-cookie'), null)
    const htmlA = await resA.text()
    const htmlB = await resB.text()
    const sessionA = sessionFromHtml(htmlA)
    const sessionB = sessionFromHtml(htmlB)
    assert.notEqual(sessionA, sessionB)

    const originStores = new Map()
    const pageA1 = await runServedPageInOrigin(htmlA, linkA, originStores)
    assert.equal(pageA1.currentPath(), '/')
    assert.deepEqual(await pageA1.firstBoardPoll, { status: 200, tokenSent: sessionA })

    const pageB1 = await runServedPageInOrigin(htmlB, linkB, originStores)
    assert.equal(pageB1.currentPath(), '/')
    assert.deepEqual(await pageB1.firstBoardPoll, { status: 200, tokenSent: sessionB })

    // Opening B leaves A's origin-scoped session intact; reloading bare GET / on A still loads A's board.
    const reloadA = await fetch(new URL('/', boardA.origin))
    assert.equal(reloadA.status, 200)
    assert.equal(reloadA.headers.get('set-cookie'), null)
    const pageA2 = await runServedPageInOrigin(await reloadA.text(), `${boardA.origin}/`, originStores)
    assert.deepEqual(await pageA2.firstBoardPoll, { status: 200, tokenSent: sessionA })

    const reloadB = await fetch(new URL('/', boardB.origin))
    assert.equal(reloadB.status, 200)
    const pageB2 = await runServedPageInOrigin(await reloadB.text(), `${boardB.origin}/`, originStores)
    assert.deepEqual(await pageB2.firstBoardPoll, { status: 200, tokenSent: sessionB })

    // Also verify bare GET / does not bump pageAgo when no authenticated page asked yet.
    const boardC = await startDirectBoard()
    try {
      const beforeBare = await boardC.call('/api/ping')
      assert.equal(beforeBare.body.pageAgo, null)
      assert.equal((await fetch(new URL('/', boardC.origin))).status, 200)
      const afterBare = await boardC.call('/api/ping')
      assert.equal(afterBare.body.pageAgo, null, 'bare GET / shell reload does not count as an open page')
    } finally {
      await boardC.close()
    }

    // Sessions stay isolated per board server.
    assert.equal((await fetch(new URL('/api/board', boardA.origin), { headers: { 'x-board-token': sessionB } })).status, 403)
    assert.equal((await fetch(new URL('/api/board', boardB.origin), { headers: { 'x-board-token': sessionA } })).status, 403)

    // Throwing sessionStorage getter (strict privacy / sandboxed iframes) must not abort page boot.
    const blockedLink = (await boardA.call('/api/open-link', {})).body.url
    const blockedRes = await fetch(blockedLink)
    assert.equal(blockedRes.status, 200)
    const blockedHtml = await blockedRes.text()
    const blockedSession = sessionFromHtml(blockedHtml)
    const blockedPage = await runServedPageInOrigin(blockedHtml, blockedLink, originStores, { throwStorage: true })
    assert.equal(blockedPage.currentPath(), '/')
    assert.deepEqual(await blockedPage.firstBoardPoll, { status: 200, tokenSent: blockedSession })
  } catch (error) {
    failed = true
    throw error
  } finally {
    try { await boardA.close() } catch (cleanupError) { if (!failed) throw cleanupError }
    try { await boardB.close() } catch (cleanupError) { if (!failed) throw cleanupError }
  }
})

const assertSessionLostScreen = (page, store, label) => {
  assert.ok(page.mainText().includes(EN.serveSessionLost), `${label}: ${page.mainText()}`)
  assert.equal(page.offlineText(), '', `${label}: not the offline banner`)
  assert.equal(page.mainText().includes(EN.serveOffline), false, label)
  assert.equal(store.get('agent_board_session'), undefined, `${label}: the session leaves the tab's storage`)
}

test('a used or expired link shows how to get a new one', { timeout: 25_000 }, async () => {
  let clock = 1_000_000
  const board = await startDirectBoard({ now: () => clock, openLinkMs: 5_000 })
  let failed = false
  try {
    const used = (await board.call('/api/open-link', {})).body.url
    assert.equal((await (await fetch(used)).text()).includes('id="page-session"'), true)
    const expired = (await board.call('/api/open-link', {})).body.url
    clock += 6_000
    const unknown = `${board.origin}/open/${'x'.repeat(32)}`
    // A keyed link a stranger used first: the person's own window gets the same page, and approvals go off.
    const keyed = await board.call('/api/open', { asApp: true })
    assert.equal(keyed.status, 200)
    const keyedUrl = openParts(board.opened[0]).openPath
    assert.equal((await (await fetch(keyedUrl)).text()).includes('id="page-session"'), true)

    for (const [label, link] of [['a used link', used], ['an expired link', expired], ['an unknown link', unknown], ['a keyed link opened twice', keyedUrl]]) {
      const res = await fetch(link)
      assert.equal(res.status, 403, label)
      assert.match(res.headers.get('content-type') ?? '', /^text\/html/, `${label}: a page, not a bare {}`)
      const html = await res.text()
      assert.equal(html.includes('id="page-session"'), false, `${label}: no session in it`)
      assert.equal(html.includes(board.token), false, label)
      const store = new Map()
      const page = await runServedPageInOrigin(html, link, new Map([[board.origin, store]]))
      await waitUntil(() => page.mainText().includes(EN.serveSessionLost), `${label}: ${page.mainText()}`)
      assertSessionLostScreen(page, store, label)
      assert.equal(page.polled(), false, `${label}: nothing to poll with`)
      assert.equal(page.currentPath(), '/', `${label}: the dead code leaves the address bar`)
    }
    // The same used link opened in a tab that still holds a live session (one from scrollback pasted
    // into the board's own tab): the same screen, and the tab's session ends with it.
    const live = (await board.call('/api/open-link', {})).body.url
    const tab = new Map()
    const first = await runServedPageInOrigin(await (await fetch(live)).text(), live, new Map([[board.origin, tab]]))
    assert.equal((await first.firstBoardPoll).status, 200, 'the tab is signed in first')
    assert.ok(tab.get('agent_board_session'), 'the tab keeps its session')
    const again = await runServedPageInOrigin(await (await fetch(used)).text(), used, new Map([[board.origin, tab]]))
    await waitUntil(() => again.mainText().includes(EN.serveSessionLost), `a used link in a signed-in tab: ${again.mainText()}`)
    assertSessionLostScreen(again, tab, 'a used link in a signed-in tab')
    assert.equal(again.polled(), false, 'a used link in a signed-in tab: no poll with the old session')
    const ping = await board.call('/api/board')
    assert.equal(ping.body.approvals?.isLockdown, true, 'the second use of a keyed link still turns approvals off')
  } catch (error) {
    failed = true
    throw error
  } finally {
    try { await board.close() } catch (cleanupError) { if (!failed) throw cleanupError }
  }
})

test('any rejected page call ends in the session-lost screen', { timeout: 30_000 }, async () => {
  const board = await startDirectBoard()
  let failed = false
  try {
    const openPage = async () => {
      const link = (await board.call('/api/open-link', {})).body.url
      const res = await fetch(link)
      const html = await res.text()
      const store = new Map()
      const page = await runServedPageInOrigin(html, link, new Map([[board.origin, store]]))
      assert.equal((await page.firstBoardPoll).status, 200)
      return { page, store }
    }
    const polling = await openPage()
    const pressing = await openPage()
    // The board forgets both pages' sessions on its own while it keeps running: 64 newer pages push them
    // out of the sessions it keeps.
    for (let index = 0; index < 64; index += 1) {
      const link = (await board.call('/api/open-link', {})).body.url
      await (await fetch(link)).text()
    }

    // A poll: the page's next scheduled refresh meets the rejection.
    const before = polling.page.pollCount()
    await waitUntil(() => { polling.page.runTimers(); return polling.page.pollCount() > before }, 'the page polls again when its timer runs')
    await waitUntil(() => polling.page.mainText().includes(EN.serveSessionLost), `the poll ends in the session-lost screen: ${polling.page.mainText()}`)
    assertSessionLostScreen(polling.page, polling.store, 'a poll')
    const polls = polling.page.pollCount()
    for (let round = 0; round < 5; round += 1) { polling.page.runTimers(); await delay(20) }
    assert.equal(polling.page.pollCount(), polls, 'polling stops for good')

    // A press: the page's own close button is the call that meets the rejection.
    const fetchedBefore = pressing.page.fetched().length
    const pollsBeforePress = pressing.page.pollCount()
    pressing.page.press('close')
    await waitUntil(() => pressing.page.fetched().slice(fetchedBefore).includes('/api/close'), 'the press reaches the board')
    await waitUntil(() => pressing.page.mainText().includes(EN.serveSessionLost), `the press ends in the session-lost screen: ${pressing.page.mainText()}`)
    assertSessionLostScreen(pressing.page, pressing.store, 'a press')
    // The press's own answer ends the page: no poll is needed to find out, so none follows it.
    assert.equal(pressing.page.pollCount(), pollsBeforePress, `the press alone decides: ${pressing.page.fetched().slice(fetchedBefore)}`)
    const pressPolls = pressing.page.pollCount()
    for (let round = 0; round < 5; round += 1) { pressing.page.runTimers(); await delay(20) }
    assert.equal(pressing.page.pollCount(), pressPolls, 'no poll after the press either')
  } catch (error) {
    failed = true
    throw error
  } finally {
    try { await board.close() } catch (cleanupError) { if (!failed) throw cleanupError }
  }
})

test('a reload with storage blocked asks for a fresh link', { timeout: 20_000 }, async () => {
  const board = await startDirectBoard()
  let failed = false
  try {
    const link = (await board.call('/api/open-link', {})).body.url
    const html = await (await fetch(link)).text()
    const stores = new Map()
    const opened = await runServedPageInOrigin(html, link, stores, { throwStorage: true })
    assert.equal((await opened.firstBoardPoll).status, 200, 'the first load works without storage')

    const bare = await fetch(new URL('/', board.origin))
    assert.equal(bare.status, 200)
    const shell = await bare.text()
    assert.equal(shell.includes('id="page-session"'), false, 'the bare shell holds no session')
    const reload = await runServedPageInOrigin(shell, `${board.origin}/`, stores, { throwStorage: true })
    await waitUntil(() => reload.mainText().includes(EN.serveSessionLost), `the reload asks for a fresh link: ${reload.mainText()}`)
    assert.equal(reload.polled(), false, 'no poll with an empty credential')
    assert.equal(reload.offlineText(), '')
    assert.equal(reload.mainText().includes(EN.serveOffline), false)
  } catch (error) {
    failed = true
    throw error
  } finally {
    try { await board.close() } catch (cleanupError) { if (!failed) throw cleanupError }
  }
})

test('a full table of unused codes keeps the one an open waits on and the command code, and refuses the extra mint', { timeout: 20_000 }, async () => {
  const board = await startDirectBoard({ openLinkMax: 4, openRedeemMs: 5_000 })
  let failed = false
  try {
    const command = (await board.call('/api/open-link', {})).body.url
    const spare = (await board.call('/api/open-link', {})).body.url
    // A window opened and not yet loaded: the request waits for its code.
    const waiting = board.call('/api/open', { asApp: true, waitRedeem: true })
    await waitUntil(() => board.opened.length === 1, 'the open reached the opener')
    const last = (await board.call('/api/open-link', {})).body.url

    // The table is full of unused codes. Neither kind of mint pushes one out.
    const extraLink = await board.call('/api/open-link', {})
    assert.equal(extraLink.status, 503)
    assert.deepEqual(extraLink.body, { error: 'busy' })
    const extraWindow = await board.call('/api/open', { asApp: true })
    assert.equal(extraWindow.status, 503)
    assert.deepEqual(extraWindow.body, { error: 'busy' })
    assert.equal(board.opened.length, 1, 'the refused open started no window')

    // The window the request waits on loads its code within the wait; its answer says so.
    const waitedUrl = openParts(board.opened[0]).openPath
    assert.equal((await fetch(waitedUrl)).status, 200, 'the waited-on code still redeems')
    const answer = await waiting
    assert.equal(answer.status, 200)
    assert.equal(answer.body.isRedeemed, true)
    assert.equal((await fetch(command)).status, 200, 'the command code still redeems')
    assert.equal((await fetch(spare)).status, 200)
    assert.equal((await fetch(last)).status, 200)
    // Codes used leave room again.
    assert.equal((await board.call('/api/open-link', {})).status, 200)
  } catch (error) {
    failed = true
    throw error
  } finally {
    try { await board.close() } catch (cleanupError) { if (!failed) throw cleanupError }
  }
})

test('a replay record of a keyed link survives a full table, so its replay still turns approvals off', { timeout: 20_000 }, async () => {
  const board = await startDirectBoard({ openLinkMax: 3, openRedeemMs: 0 })
  let failed = false
  try {
    const opened = await board.call('/api/open', { asApp: true })
    assert.equal(opened.status, 200)
    // The board's window trades its code by POST (#2273); a GET of /open/<code> is the same one use.
    const { openPath: openUrl, key: pairKey } = openParts(board.opened[0])
    assert.ok(pairKey)
    // The table fills with unused codes, then the keyed link is used by someone who pairs with it.
    assert.equal((await board.call('/api/open-link', {})).status, 200)
    assert.equal((await board.call('/api/open-link', {})).status, 200)
    assert.equal((await board.call('/api/open-link', {})).status, 503, 'the table is full')
    const attackerGet = await fetch(openUrl)
    assert.equal(attackerGet.status, 200)
    const attackerSession = sessionFromHtml(await attackerGet.text())
    const asAttacker = (path, body, extra = {}) => fetch(new URL(path, board.origin), {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'x-board-token': attackerSession,
        'x-board-page': 'p-attacker',
        origin: board.origin,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...extra,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const paired = await asAttacker('/api/approvals/pair', { key: pairKey })
    assert.equal(paired.status, 200)
    const { secret } = await paired.json()
    assert.ok(typeof secret === 'string' && secret.length > 0)

    // More mints, and a full table again: the used keyed code is not the one that goes, and it takes no place.
    assert.equal((await board.call('/api/open-link', {})).status, 200)
    assert.equal((await board.call('/api/open-link', {})).status, 503, 'full again')
    assert.equal((await board.call('/api/open-link', {})).status, 503)

    // The real browser opens the same link second: refused, and the record turns approvals off.
    assert.equal((await fetch(openUrl)).status, 403)
    const state = await (await asAttacker('/api/board')).json()
    assert.equal(state.approvals?.isLockdown, true, 'the replay still locks approvals off')
    const switchAfter = await asAttacker('/api/approvals/switch', { enabled: false }, { 'x-board-approve': secret })
    assert.equal(switchAfter.status, 403, 'the attacker secret is revoked')
  } catch (error) {
    failed = true
    throw error
  } finally {
    try { await board.close() } catch (cleanupError) { if (!failed) throw cleanupError }
  }
})

test('a live page, then a dead link in the same tab, then Back: the restored page shows the session-lost screen and does not poll', { timeout: 30_000 }, async () => {
  const board = await startDirectBoard()
  let failed = false
  try {
    const live = (await board.call('/api/open-link', {})).body.url
    const used = (await board.call('/api/open-link', {})).body.url
    assert.equal((await fetch(used)).status, 200)
    const tab = new Map()
    const stores = new Map([[board.origin, tab]])
    const first = await runServedPageInOrigin(await (await fetch(live)).text(), live, stores)
    assert.equal((await first.firstBoardPoll).status, 200)
    const session = tab.get('agent_board_session')
    assert.ok(session, 'the page keeps its session in the tab')

    // Back to a page the browser kept, while the tab's session is still there: it polls again, as before.
    const before = first.pollCount()
    first.fireWindow('pageshow', { persisted: true })
    await waitUntil(() => first.pollCount() > before, 'a restored page with its session polls again')
    assert.equal(first.mainText().includes(EN.serveSessionLost), false)

    // The tab follows a dead link: that page ends the session in the tab's storage.
    const dead = await runServedPageInOrigin(await (await fetch(used)).text(), used, stores)
    await waitUntil(() => dead.mainText().includes(EN.serveSessionLost), 'the dead link shows the session-lost screen')
    assert.equal(tab.get('agent_board_session'), undefined)

    // Back: the first page comes out of the browser's cache with its session still in memory.
    const polls = first.pollCount()
    first.fireWindow('pageshow', { persisted: true })
    await waitUntil(() => first.mainText().includes(EN.serveSessionLost), `the restored page ends on the session-lost screen: ${first.mainText()}`)
    for (let round = 0; round < 5; round += 1) { first.runTimers(); await delay(20) }
    assert.equal(first.pollCount(), polls, 'the restored page makes no further poll')
  } catch (error) {
    failed = true
    throw error
  } finally {
    try { await board.close() } catch (cleanupError) { if (!failed) throw cleanupError }
  }
})

test('a restored page whose tab storage cannot be read ends on the session-lost screen and does not poll', { timeout: 30_000 }, async () => {
  const board = await startDirectBoard()
  let failed = false
  try {
    const live = (await board.call('/api/open-link', {})).body.url
    const tab = new Map()
    const stores = new Map([[board.origin, tab]])
    const first = await runServedPageInOrigin(await (await fetch(live)).text(), live, stores)
    assert.equal((await first.firstBoardPoll).status, 200)
    assert.ok(tab.get('agent_board_session'), 'the page keeps its session in the tab')
    // The browser refuses the tab's storage while the page sits in its cache (a privacy setting changed).
    tab.get = () => { throw new Error('SecurityError') }
    const polls = first.pollCount()
    first.fireWindow('pageshow', { persisted: true })
    await waitUntil(() => first.mainText().includes(EN.serveSessionLost), `the restored page ends on the session-lost screen: ${first.mainText()}`)
    for (let round = 0; round < 5; round += 1) { first.runTimers(); await delay(20) }
    assert.equal(first.pollCount(), polls, 'the restored page makes no further poll')
  } catch (error) {
    failed = true
    throw error
  } finally {
    try { await board.close() } catch (cleanupError) { if (!failed) throw cleanupError }
  }
})

test('/api/open waits for the window to load its code only when the request asks, and answers at once otherwise', { timeout: 30_000 }, async () => {
  // The window loads its code 100 ms after the opener says yes (or never, or inside the opener).
  let mode = 'later'
  const board = await startDirectBoard({
    openRedeemMs: 2_000,
    open: async url => {
      const { origin, code } = openParts(url)
      if (mode === 'later') setTimeout(() => { redeem(origin, code).then(res => res.text()).catch(() => {}) }, 100)
      if (mode === 'inside') await (await redeem(origin, code)).text()
      return true
    },
  })
  let failed = false
  try {
    mode = 'later'
    const loaded = await board.call('/api/open', { asApp: true, waitRedeem: true })
    assert.equal(loaded.status, 200)
    assert.equal(loaded.body.isOpen, true)
    assert.equal(loaded.body.isRedeemed, true, 'the window loaded within the wait')

    mode = 'never'
    const startedAt = Date.now()
    const missed = await board.call('/api/open', { asApp: true, waitRedeem: true })
    assert.equal(missed.body.isOpen, true)
    assert.equal(missed.body.isRedeemed, false, 'the window did not load within the wait')
    assert.ok(Date.now() - startedAt >= 1_500, 'the request waited for its window')

    const quickAt = Date.now()
    const quick = await board.call('/api/open', { asApp: true })
    assert.equal(quick.body.isOpen, true)
    assert.equal(quick.body.isRedeemed, false, 'no wait was asked, so the answer is as it stood')
    assert.ok(Date.now() - quickAt < 1_000, 'a request that does not ask for the wait is answered at once')

    mode = 'inside'
    const inside = await board.call('/api/open', { asApp: true })
    assert.equal(inside.body.isRedeemed, true, 'a window that loaded before the answer is reported without any wait')
  } catch (error) {
    failed = true
    throw error
  } finally {
    try { await board.close() } catch (cleanupError) { if (!failed) throw cleanupError }
  }
})

test('a page opened with its token in the address, as main does, still loads and polls', { timeout: 20_000 }, async () => {
  const board = await startDirectBoard()
  let failed = false
  try {
    const res = await fetch(new URL(`/?t=${board.token}`, board.origin))
    assert.equal(res.status, 200)
    const html = await res.text()
    assert.equal(html.includes('id="page-session"'), false, 'the old address carries no page session')
    const page = await runServedPageInOrigin(html, `${board.origin}/?t=${board.token}`, new Map())
    assert.deepEqual(await page.firstBoardPoll, { status: 200, tokenSent: board.token })
    // The command's own calls with the same token still work.
    assert.equal((await board.call('/api/ping')).status, 200)
    // Restored from the browser's cache, such a page keeps polling: its token is in its address.
    const before = page.pollCount()
    page.fireWindow('pageshow', { persisted: true })
    await waitUntil(() => page.pollCount() > before, 'the restored page polls again')
    assert.equal(page.mainText().includes(EN.serveSessionLost), false)
  } catch (error) {
    failed = true
    throw error
  } finally {
    try { await board.close() } catch (cleanupError) { if (!failed) throw cleanupError }
  }
})

// The plugin starts the board with `--serve` (and `--no-open` where no window should open), then
// shows the link and the note the board wrote beside it. Over SSH that note is the `ssh -L` hint:
// without it the person gets only the remote computer's loopback address, which opens nothing.
test("the plugin keeps the board's ssh -L forwarding note beside the one-use link (en, zh-TW, zh-CN)", { timeout: 90_000 }, async () => {
  await withCliFixture({ openResult: true, recordOpen: true }, async ({ run, env, script, openLog }) => {
    const sshEnv = { ...env, ...SSH }
    const cases = []
    for (const [code, s] of [['en', EN], ['zh-TW', ZH_TW], ['zh-CN', ZH_CN]]) {
      for (const isInteractive of [false, true]) cases.push({ code, s, isInteractive })
    }
    const runCase = async one => ({ one, result: await runCli(script, liveBoardArgv('agent-board.mjs', one.code, one.isInteractive).slice(2), sshEnv) })
    const outcomes = [await runCase(cases[0])]
    for (const batch of [cases.slice(1, 4), cases.slice(4)]) outcomes.push(...(await Promise.all(batch.map(runCase))))
    const port = findRecords(run)[0].port
    for (const { one: { code, s, isInteractive }, result } of outcomes) {
      const label = `${code}${isInteractive ? ' (an explicit open)' : ' (no window wanted)'}`
      assert.equal(result.status, 0, `${label}: ${result.stderr}`)
      const page = liveBoardPage(result.stdout, s)
      assert.ok(page !== null && page.url !== '', `${label}: the plugin reads a link from ${result.stdout}`)
      assert.match(page.url, new RegExp(`^${OPEN_LINK_RE.source}$`), label)
      const hint = s.serveSshHint(port, SSH_TARGET, page.url)
      assert.ok(result.stderr.split(/\r?\n/).includes(hint), `${label}: the board wrote the forwarding hint on stderr:\n${result.stderr}`)
      assert.equal(liveBoardNote(result.stderr, page.url, s), hint, `${label}: the plugin keeps the hint`)
      // Only the board's whole line for this very link counts, with one host token in the middle.
      assert.equal(liveBoardNote(s.serveSshHint(port, SSH_TARGET, 'http://127.0.0.1:45678/open/another-synthetic-code'), page.url, s), null, `${label}: a hint for another link`)
      assert.equal(liveBoardNote(`${hint} and more`, page.url, s), null, `${label}: extra words after the hint`)
      assert.equal(liveBoardNote(s.serveSshHint(port, '203.0.113.9 then run something else', page.url), page.url, s), null, `${label}: words in place of the host`)
    }
    assert.equal(existsSync(openLog), false, 'over SSH nothing is launched')
  })
})

// A board whose table of open links is full answers 503 busy on /api/open-link or /api/open. The
// command says so in one line and opens nothing: it must not fall back to opening a link of its own,
// or to printing one it minted.
test('a 503 busy from the board on either open route prints serveBusy, opens nothing and prints no link, the phone\'s included', { timeout: 90_000 }, async () => {
  const runBusy = route => withCliFixture({ openResult: true, recordOpen: true, extraEnv: { AGENT_BOARD_TEST_PID: String(process.pid) } }, async ({ run, env, progress, script, openLog }) => {
    const calls = []
    const openBodies = []
    const sockets = new Set()
    const stub = createHttpServer((req, res) => {
      calls.push(req.url)
      let raw = ''
      req.on('data', chunk => { raw += String(chunk) })
      req.on('end', () => answer(req, res, raw))
    })
    const answer = (req, res, raw) => {
      const reply = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(body))
      }
      if (req.url === '/api/ping') return reply(200, { ok: true, path: progress, built: String(statSync(script).mtimeMs), allowResume: false, codexSend: true, pageAgo: null })
      if (req.url === '/api/open-link') return route === '/api/open-link' ? reply(503, { error: 'busy' }) : reply(200, { url: `http://127.0.0.1:${stub.address().port}/open/synthetic-first-link` })
      if (req.url === '/api/open') {
        openBodies.push(raw)
        return reply(503, { error: 'busy' })
      }
      // A busy board hands out no phone address either: --lan says busy and stops, like the rest.
      if (req.url === '/api/lan') return reply(200, { url: `http://192.0.2.10:${stub.address().port}/?t=synthetic-lan` })
      reply(404, {})
    }
    stub.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)) })
    await new Promise(done => stub.listen(0, '127.0.0.1', done))
    const { port } = stub.address()
    writeAddressFile(run, progress, JSON.stringify({ pid: process.pid, port, url: `http://127.0.0.1:${port}/?t=synthetic-busy`, path: progress, built: String(statSync(script).mtimeMs) }))
    try {
      const runs = [['--serve', ['--serve']], ['--html', ['--html']], ['--keys o', ['--keys', 'o']], ['--serve --lan', ['--serve', '--lan']], ['--html --lan', ['--html', '--lan']]]
      const results = await Promise.all(runs.map(([, args]) => runCli(script, args, env)))
      results.forEach((result, index) => {
        const label = `${route}: ${runs[index][0]}`
        const all = `${result.stdout}${result.stderr}`
        assertRefused(label, all, result.status, EN.serveBusy)
        assert.equal(all.includes('synthetic-busy'), false, label)
        assert.equal(all.includes('synthetic-first-link'), false, `${label}: the link it minted first is not printed`)
        assert.equal(all.includes(EN.serveKeptNoLink), false, label)
        assert.equal(all.includes('synthetic-lan'), false, `${label}: no phone address after a busy answer`)
        assert.equal(all.includes(EN.serveLanWarn), false, label)
        if (runs[index][0] !== '--keys o') assert.equal(result.stdout.trim().split(/\r?\n/).at(-1), EN.serveBusy, label)
      })
      assert.equal(calls.includes('/api/open-link'), true, `${route}: the link was asked for, so the busy answer is the board's`)
      assert.equal(calls.includes('/api/lan'), false, `${route}: a busy board is not asked for the phone's address`)
      assert.equal(existsSync(openLog), false, `${route}: no window is opened from here after a busy answer`)
      // A busy first request never goes on to /api/open; the command that does asks to hear whether the window loaded.
      if (route === '/api/open-link') assert.equal(calls.includes('/api/open'), false)
      else {
        assert.equal(openBodies.length, runs.length, 'each entry point asked /api/open once')
        for (const body of openBodies) assert.equal(JSON.parse(body).waitRedeem, true, body)
      }
    } finally {
      for (const socket of sockets) socket.destroy()
      await new Promise(done => stub.close(done))
    }
  })
  await runBusy('/api/open-link')
  await runBusy('/api/open')
})

describe('page one-use open LAN fallback and kept line', { concurrency: 2 }, () => {
// Only the board's own busy answer stops the phone's handoff. A link request that fails some other
// way (an error status, no answer in time) still says serveBusy here, and --lan hands the phone its
// address as before, since that does not depend on a local link.
test('a link request that fails without a busy answer still hands the phone its address', { timeout: 60_000 }, async () => {
  await withCliFixture({ openResult: true, recordOpen: true, extraEnv: { AGENT_BOARD_TEST_PID: String(process.pid) } }, async ({ run, env, progress, script, openLog }) => {
    const calls = []
    const sockets = new Set()
    const stub = createHttpServer((req, res) => {
      calls.push(req.url)
      req.resume()
      req.on('end', () => {
        const reply = (status, body) => {
          res.writeHead(status, { 'content-type': 'application/json' })
          res.end(JSON.stringify(body))
        }
        if (req.url === '/api/ping') return reply(200, { ok: true, path: progress, built: String(statSync(script).mtimeMs), allowResume: false, codexSend: true, pageAgo: null })
        if (req.url === '/api/open-link') return reply(500, { error: 'synthetic-failure' })
        if (req.url === '/api/lan') return reply(200, { url: `http://192.0.2.10:${stub.address().port}/?t=synthetic-lan` })
        reply(404, {})
      })
    })
    stub.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)) })
    await new Promise(done => stub.listen(0, '127.0.0.1', done))
    const { port } = stub.address()
    writeAddressFile(run, progress, JSON.stringify({ pid: process.pid, port, url: `http://127.0.0.1:${port}/?t=synthetic-local`, path: progress, built: String(statSync(script).mtimeMs) }))
    try {
      const argSets = [['--serve', '--lan'], ['--html', '--lan']]
      const results = await Promise.all(argSets.map(args => runCli(script, args, env)))
      argSets.forEach((args, index) => {
        const label = args.join(' ')
        const result = results[index]
        const all = `${result.stdout}${result.stderr}`
        assert.equal(result.status, 1, `${label}: ${all}`)
        assert.ok(result.stdout.includes(EN.serveBusy), `${label}: ${all}`)
        assert.ok(result.stdout.includes(EN.serveLanAt(`http://192.0.2.10:${port}/?t=synthetic-lan`)), `${label}: the phone's address follows: ${all}`)
        assert.ok(result.stdout.includes(EN.serveLanWarn), label)
        assert.equal(all.includes('synthetic-local'), false, `${label}: the local page's token is not printed`)
      })
      assert.equal(calls.filter(url => url === '/api/lan').length, 2, 'each run asked for the phone address once')
      assert.equal(calls.includes('/api/open'), false, 'no window is asked for without a link')
      assert.equal(existsSync(openLog), false)
    } finally {
      for (const socket of sockets) socket.destroy()
      await new Promise(done => stub.close(done))
    }
  })
})

// The kept-server line: when a reply may still be on its way, the board keeps the server it found
// running. It names that server; it says nothing of a page being open, which nothing has shown.
test('the kept-server line names the board server in each language and says nothing of a page that is already open', { timeout: 60_000 }, async () => {
  const words = [
    [EN, 'A reply may still be on its way to an agent, so the board server that is already running is kept; any page of it updates when the reply arrives. Run this again after that for the newest board.', /already open|is open/i],
    [ZH_TW, '可能還有一句正在傳給 agent，所以先保留正在執行的看板伺服器；回覆到了它的網頁會自己更新。之後再執行一次，就會換成最新的看板。', /已經開著|已開著|已經打開/],
    [ZH_CN, '可能还有一句正在发给 agent，所以先保留正在运行的看板服务；回复到了它的网页会自己更新。之后再运行一次，就会换成最新的看板。', /已经开着|已开着|已经打开/],
  ]
  for (const [s, sentence, claim] of words) {
    assert.equal(s.serveKept, sentence)
    assert.doesNotMatch(s.serveKept, claim)
    // The plugin still reads the line as "the board kept its server".
    assert.deepEqual(liveBoardPage(`${s.serveKept}\n${s.serveAt('http://127.0.0.1:45678/open/synthetic-one-use-code')}\n`, s), { url: 'http://127.0.0.1:45678/open/synthetic-one-use-code', isKept: true })
  }
  // The command prints that line, and no other claim about a page, when it keeps an older server.
  await withLegacyBoard({ openResult: true, recordOpen: true }, async ({ env, script }) => {
    const serve = await runCli(script, ['--serve'], env)
    assert.equal(serve.status, 0, serve.stderr)
    assert.equal(serve.stdout.trim().split(/\r?\n/)[0], words[0][1])
    assert.doesNotMatch(`${serve.stdout}${serve.stderr}`, words[0][2])
  })
})
})

// The page restored from the browser's cache after its tab's session went: on a wide window the
// detail panel sits outside `main`, so wiping `main` left the panel, and its reply controls, showing.
test('the session-lost screen closes the wide-window detail panel and a resize does not bring it back', { timeout: 30_000 }, async () => {
  const board = await startDirectBoard()
  let failed = false
  try {
    const link = (await board.call('/api/open-link', {})).body.url
    const html = await (await fetch(link)).text()
    const store = new Map()
    const page = await runServedPageInOrigin(html, link, new Map([[board.origin, store]]), { innerWidth: 1600 })
    assert.equal((await page.firstBoardPoll).status, 200)
    await waitUntil(() => page.findByClass('shelf-head').length > 0, 'the board draws the Other work fold')
    page.press('view-all')
    const otherWork = page.findByClass('shelf-head')[0]
    assert.equal(otherWork?.childNodes[1]?.textContent, EN.pgOthers)
    page.click(otherWork)
    await waitUntil(() => page.findByClass('row-btn').length > 0, 'the board draws its rows')
    // The person opens a row's detail panel, as a click on the row does in a window this wide.
    page.click(page.findByClass('row-btn')[0])
    await waitUntil(() => page.detailPanel().detail === '1', 'the row opens the detail panel')
    const open = page.detailPanel()
    assert.equal(open.isHidden, false)
    assert.notEqual(open.text, '', 'the panel holds the row')

    // The tab's session is gone when the browser shows the page again.
    store.delete('agent_board_session')
    const polls = page.pollCount()
    page.fireWindow('pageshow', { persisted: true })
    assert.ok(page.mainText().includes(EN.serveSessionLost), page.mainText())
    assert.deepEqual(page.detailPanel(), { isHidden: true, text: '', detail: '' }, 'the panel is cleared and hidden, and the page no longer has one open')
    // No row stays selected: a resize across 1440 draws the board again and would reopen it.
    for (const width of [1000, 1600]) {
      page.setWidth(width)
      page.fireWindow('resize')
    }
    assert.deepEqual(page.detailPanel(), { isHidden: true, text: '', detail: '' }, 'a resize does not bring the panel back')
    assert.equal(page.pollCount(), polls, 'no poll after the screen')
  } catch (error) {
    failed = true
    throw error
  } finally {
    try { await board.close() } catch (cleanupError) { if (!failed) throw cleanupError }
  }
})

for (const reason of ['session is lost', 'page is moved']) test(`the phone leaves its question sheet when the ${reason}`, { timeout: 30_000 }, async () => {
  const board = await startDirectBoard()
  try {
    writeFileSync(join(board.root, 'progress.md'), [
      '## Demo',
      `<!-- auto session=abcdef01 agent=codex state=waiting updated=${new Date().toISOString()} -->`,
      '### Synthetic task',
      '- [?] Check the routes?',
      '<!-- /auto session=abcdef01 -->',
    ].join('\n') + '\n')
    const link = (await board.call('/api/open-link', {})).body.url
    const html = await (await fetch(link)).text()
    const store = new Map()
    const page = await runServedPageInOrigin(html, link, new Map([[board.origin, store]]), { innerWidth: 375 })
    assert.equal((await page.firstBoardPoll).status, 200)
    await waitUntil(() => page.findByClass('q-toggle').length === 1, 'the board draws the question')
    page.click(page.findByClass('q-toggle')[0])
    assert.deepEqual(page.sheetState(), { sheet: '1', inert: true, role: 'dialog' })
    assert.match(page.detailPanel().text, /Check the routes\?/)

    if (reason === 'session is lost') {
      store.delete('agent_board_session')
      page.fireWindow('pageshow', { persisted: true })
      assert.ok(page.mainText().includes(EN.serveSessionLost), page.mainText())
    } else {
      assert.equal((await board.call('/api/close', { moved: true })).status, 200)
      page.runTimers()
      await waitUntil(() => page.mainText().includes(EN.serveMoved), 'the old page shows the moved notice')
    }
    assert.deepEqual(page.sheetState(), { sheet: '', inert: false, role: null })
    assert.deepEqual(page.detailPanel(), { isHidden: true, text: '', detail: '' })
    page.setWidth(1600)
    page.fireWindow('resize')
    assert.deepEqual(page.detailPanel(), { isHidden: true, text: '', detail: '' })
  } finally {
    await board.close()
  }
})

// A moved board answers this at once. One that ended in the meantime refuses it, and the test fails.
const isStillThere = async board => { for (let asks = 0; asks < 3; asks += 1) await board.call('/api/ping') }

// A closing board waits for its receivers' goodbye: here until `letGo()`. `isAwaited()`: the board does wait for it.
const holdGoodbye = t => {
  let letGo
  const goodbye = new Promise(done => { letGo = done })
  const realRace = Promise.race
  const race = t.mock.method(Promise, 'race', all => /board-serve\.ts/.test(String(new Error().stack)) ? goodbye : realRace.call(Promise, all))
  return { letGo, isAwaited: () => race.mock.calls.some(call => call.result === goodbye) }
}

const HANDOFF_LINK_RE = /^http:\/\/127\.0\.0\.1:\d{1,5}\/open\/[A-Za-z0-9_-]{16,}$/
const syntheticHandoff = 'http://127.0.0.1:12345/open/synthetic-next-page'

test('a moved server hands the new link to only the first waiting page (#2146)', async () => {
  const board = await startDirectBoard()
  const page = id => ({ 'x-board-page': id })
  try {
    await board.call('/api/board', undefined, page('retired'))
    await board.call('/api/page-gone', {}, page('retired'))
    await board.call('/api/board', undefined, page('waiting-other'))
    await board.call('/api/board', undefined, page('waiting-first'))
    const closed = await board.call('/api/close', { moved: true })
    const moved = await board.moveTo(syntheticHandoff)
    assert.equal(closed.status, 200)
    assert.equal(closed.body.waiting, 2)
    assert.equal(moved.status, 200)
    const retired = await board.call('/api/board', undefined, page('retired'))
    assert.deepEqual(retired.body, { moved: true, superseded: true })
    assert.deepEqual((await board.call('/api/board', undefined, page('waiting-first'))).body, { moved: true, next: syntheticHandoff })
    assert.deepEqual((await board.call('/api/board', undefined, page('waiting-other'))).body, { moved: true })
  } finally { await board.close() }
})

test('the moved-to route rejects invalid links, browser callers and LAN (#2146)', async t => {
  const board = await startDirectBoard()
  try {
    const localPage = { 'x-board-page': 'waiting' }
    await board.call('/api/board', undefined, localPage)
    // A board that is not moving has no tab to hand a link to.
    assert.equal((await board.moveTo(syntheticHandoff)).status, 409)
    const lanMovedTo = address => fetch(new URL('/api/moved-to', address), {
      method: 'POST',
      headers: { 'x-board-token': address.searchParams.get('t'), 'content-type': 'application/json' },
      body: JSON.stringify({ sealed: sealLink(board.linkKey, syntheticHandoff), endsAt: Date.now() + 600_000 }),
    })
    const lan = await board.call('/api/lan', {})
    await t.test('the LAN listener rejects moved-to (#2146)', async t => {
      if (lan.status === 409) return t.skip('no private IPv4 listener available')
      assert.equal(lan.status, 200)
      assert.equal((await lanMovedTo(new URL(lan.body.url))).status, 403)
    })
    assert.equal((await board.call('/api/close', { moved: true })).body.waiting, 1)
    // Moving closes the LAN listener: from there, nothing answers at all.
    if (lan.status === 200) assert.equal(await lanMovedTo(new URL(lan.body.url)).then(res => res.status, () => 'closed'), 'closed')
    for (const url of ['http://localhost:12345/open/synthetic-next-page', `${syntheticHandoff}?other=1`, `${syntheticHandoff}\n`, 123]) {
      assert.equal((await board.moveTo(String(url))).status, 400)
    }
    // A link in the open, one sealed for another board, and no seal at all.
    for (const body of [{ url: syntheticHandoff }, { sealed: sealLink(randomBytes(32).toString('base64url'), syntheticHandoff) }, { sealed: syntheticHandoff }, { sealed: '' }, { sealed: 123 }, {}]) {
      assert.equal((await board.call('/api/moved-to', { ...body, endsAt: Date.now() + 600_000 })).status, 400, JSON.stringify(Object.keys(body)))
    }
    // A good link with no end: the board could not tell when to stop giving it.
    for (const endsAt of [null, 'soon']) assert.equal((await board.moveTo(syntheticHandoff, {}, endsAt)).status, 400, `ends ${endsAt}`)
    assert.equal((await board.call('/api/moved-to', { sealed: sealLink(board.linkKey, syntheticHandoff) })).status, 400, 'no end named')
    assert.equal((await board.moveTo(syntheticHandoff, { origin: board.origin })).status, 403)
    assert.equal((await board.moveTo(syntheticHandoff, { 'x-board-token': 'wrong' })).status, 403)
    // No refused link was kept: the board still takes one, and the waiting tab gets exactly that one.
    assert.equal((await board.moveTo(syntheticHandoff)).status, 200)
    assert.deepEqual((await board.call('/api/board', undefined, localPage)).body, { moved: true, next: syntheticHandoff })
  } finally { await board.close() }
})

test('a handoff link carries no pair key, opens no window, and is dropped when no tab redeems it (#2146)', async () => {
  const board = await startDirectBoard()
  try {
    const handoff = await board.call('/api/open', { handoff: true })
    assert.equal(board.opened.length, 0)
    assert.equal(handoff.status, 200)
    assert.ok(HANDOFF_LINK_RE.test(handoff.body.url), 'the board mints a loopback one-use link')
    const url = new URL(handoff.body.url)
    const code = url.pathname.split('/').at(-1)
    assert.equal(url.hash, '', 'the token holder gets no pair key, even when approvals can be paired')
    const waited = await board.call('/api/open', { waitHandoff: code })
    assert.equal(waited.status, 200)
    assert.equal(waited.body.isRedeemed, false)
    assert.equal((await fetch(url)).status, 403)
  } finally { await board.close() }
})

test('a waiting tab gets a late link, and the old board ends at the same deadline (#2146)', { timeout: 30_000 }, async t => {
  const graceMs = 600_000
  const board = await startDirectBoard({ movedGraceMs: graceMs })
  const page = id => ({ 'x-board-page': id })
  // A hook, since it runs after a timeout too.
  t.after(() => board.close())
  await board.call('/api/board', undefined, page('first'))
  await board.call('/api/board', undefined, page('other'))
  // The test moves the board's clock, and reads each deadline from the timer the board sets: no wait is measured.
  const closedAt = performance.now()
  let now = closedAt
  t.mock.method(performance, 'now', () => now)
  const realSetTimeout = globalThis.setTimeout
  const deadlines = []
  t.mock.method(globalThis, 'setTimeout', (run, ms, ...rest) => {
    const timer = realSetTimeout(run, ms, ...rest)
    if (ms > graceMs / 2) deadlines.push({ endsAfter: now + ms - closedAt, run })
    return timer
  })
  assert.equal((await board.call('/api/close', { moved: true, handoff: true })).body.waiting, 2)
  const held = board.call('/api/board', undefined, page('first'))
  // The new board starts slowly: its link comes well after the close, inside the deadline.
  now += 240_000
  assert.equal((await board.moveTo(syntheticHandoff)).status, 200)
  assert.deepEqual((await held).body, { moved: true, next: syntheticHandoff })
  // The link does not start a new wait: the old board ends at the deadline it took the link by.
  assert.deepEqual(deadlines.map(one => Math.round(one.endsAfter)), [graceMs, graceMs])
  // The other tab never asks again, and at the deadline the old board is gone.
  deadlines.at(-1).run()
  await board.isStopped
  assert.equal(await board.call('/api/board', undefined, page('probe')).then(() => 'answers', () => 'gone'), 'gone')
})

test('a hidden tab that asks after the link has ended gets the moved notice, not the ended link (#2146)', { timeout: 30_000 }, async t => {
  // The link ends 5 s after the new board made it, however long it took to reach this one, and the tab needs a moment to load it.
  for (const [tookMs, waitedMs, status, answer] of [
    [0, 4_000, 200, { moved: true, next: syntheticHandoff }],
    [0, 4_499, 200, { moved: true, next: syntheticHandoff }],
    [0, 4_500, 200, { moved: true }],
    [0, 5_000, 200, { moved: true }],
    [1_000, 3_000, 200, { moved: true, next: syntheticHandoff }],
    [1_000, 4_100, 200, { moved: true }],
    [5_000, 0, 409, { moved: true }],
  ]) {
    const what = `a link that took ${tookMs} ms to come, asked for ${waitedMs} ms later`
    const board = await startDirectBoard({ movedGraceMs: 600_000 })
    t.after(() => board.close())
    const page = { 'x-board-page': 'hidden' }
    await board.call('/api/board', undefined, page)
    // Both clocks stand still but for the steps below: no wait is measured.
    let passed = 0
    const [steadyAt, wallAt] = [performance.now(), Date.now()]
    const clocks = [t.mock.method(performance, 'now', () => steadyAt + passed), t.mock.method(Date, 'now', () => wallAt + passed)]
    assert.equal((await board.call('/api/close', { moved: true, handoff: true })).body.waiting, 1)
    passed += tookMs
    assert.equal((await board.moveTo(syntheticHandoff, {}, wallAt + 5_000)).status, status, what)
    passed += waitedMs
    assert.deepEqual((await board.call('/api/board', undefined, page)).body, answer, what)
    for (const clock of clocks) clock.mock.restore()
  }
})

test('the new board knows that a tab loaded its link for as long as the launcher may ask (#2146)', { timeout: 30_000 }, async t => {
  // The launcher's last wait ends within 2 s of the link; 250 ms later it asks once more, for up to 1.5 s.
  const linkMs = 5_000
  const lastAskMs = linkMs + 2_000 + 250 + 1_500
  const board = await startDirectBoard({ openRedeemMs: linkMs })
  t.after(() => board.close())
  // From before the link is made, a timer the board sets runs only when this test says its time has come, and one it clears
  // never does. The test's own calls set some too: those run as usual.
  const [realSet, realClear] = [globalThis.setTimeout, globalThis.clearTimeout]
  const held = new Map()
  const clocks = [
    t.mock.method(globalThis, 'setTimeout', (run, ms, ...rest) => {
      if (!/\/(?:scripts|hooks)\/[^/]+\.ts/.test(String(new Error().stack))) return realSet(run, ms, ...rest)
      const timer = realSet(() => {}, 2 ** 30).unref()
      held.set(timer, { run, ms })
      return timer
    }),
    t.mock.method(globalThis, 'clearTimeout', timer => { held.delete(timer); realClear(timer) }),
  ]
  const handoff = await board.call('/api/open', { handoff: true })
  assert.ok([...held.values()].some(one => one.ms === linkMs), 'the board set the time the link ends')
  const code = new URL(handoff.body.url).pathname.split('/').at(-1)
  assert.equal((await fetch(handoff.body.url)).status, 200, 'the tab loads the link')
  for (const clock of clocks) clock.mock.restore()
  assert.ok(held.size > 0, 'the board set the time it remembers the link for')
  // The tab can load the link the moment it is made, so each time left counts from there.
  for (const one of held.values()) if (one.ms <= lastAskMs) one.run()
  assert.deepEqual((await board.call('/api/open', { waitHandoff: code })).body, { isRedeemed: true })
  assert.deepEqual((await board.call('/api/open', { dropHandoff: code })).body, { isRedeemed: true }, 'a loaded link is not dropped')
})

test('a moved board whose launcher hands off no link answers a waiting tab at once (#2146)', { timeout: 30_000 }, async t => {
  // --no-open, a remote terminal, or an older launcher: no link is coming, so holding the tab would only delay the moved notice.
  // A tab that was held would wait out the grace, which is longer than this test may run.
  const board = await startDirectBoard({ movedGraceMs: 600_000 })
  const page = { 'x-board-page': 'open-tab' }
  // A hook, since it runs after a timeout too.
  t.after(() => board.close())
  await board.call('/api/board', undefined, page)
  assert.equal((await board.call('/api/close', { moved: true })).body.waiting, 1)
  assert.deepEqual((await board.call('/api/board', undefined, page)).body, { moved: true })
})

// A request whose headers are in and whose body is not: the server says 100 Continue as it hands it to the board, so from here
// on it is past the board's look at whether it is moving, and a read of the board is waiting. `finish` sends the rest.
const startRequest = async (board, path, body, headers = {}) => {
  const text = body === undefined ? '' : JSON.stringify(body)
  let request
  const answer = new Promise((done, fail) => {
    request = httpRequest(new URL(path, board.origin), {
      method: body === undefined ? 'GET' : 'POST', agent: false,
      headers: { 'x-board-token': board.token, ...(body === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) }), expect: '100-continue', ...headers },
    }, async res => {
      let said = ''
      for await (const chunk of res) said += chunk
      done({ status: res.statusCode, body: JSON.parse(said) })
    })
    request.on('error', fail)
  })
  await Promise.race([new Promise(done => request.once('continue', done)), answer])
  if (text !== '') request.write(text.slice(0, 1))
  return { finish: () => { request.end(text.slice(1)); return answer } }
}

test('a moved board ends only once the answers it gave have gone out, and waits a second past its deadline at most (#2146)', { timeout: 30_000 }, async t => {
  const page = id => ({ 'x-board-page': id })
  const graceMs = 600_000
  const [realEnd, realSet] = [ServerResponse.prototype.end, globalThis.setTimeout]
  const asksAgain = async (board, late) => assert.deepEqual((await board.call('/api/board', undefined, page('retired'))).body, { moved: true, superseded: true })
  const closesAgain = async (board, late) => assert.deepEqual(await late.finish(), { status: 200, body: { waiting: 0 } })
  // Each: the answer that is slow to go out, the close still arriving as the board moves, what happens meanwhile, whether the
  // deadline passes, and how late the board hears of it.
  for (const [what, slow, meanwhile, lateClose = { moved: true }, end = 'sent', lateMs = 0] of [
    ['a tab taken over earlier asks', syntheticHandoff, asksAgain],
    ['a late close moves the board again', syntheticHandoff, closesAgain],
    ['a late close moves the board again, and announces a link', syntheticHandoff, closesAgain, { moved: true, handoff: true }],
    ['the launcher still reads the answer to its close', '"waiting":1', asksAgain],
    ['the deadline passes, and the answer goes out in the second after it', syntheticHandoff, asksAgain, undefined, 'sent late'],
    ['the deadline passes, and the answer never goes out', syntheticHandoff, asksAgain, undefined, 'cut off'],
    ['the board hears of the deadline 400 ms late, and the answer never goes out', syntheticHandoff, asksAgain, undefined, 'cut off', 400],
    ['the board hears of the deadline after its last second, and the answer never goes out', syntheticHandoff, asksAgain, undefined, 'cut off', 1600],
  ]) {
    const board = await startDirectBoard({ movedGraceMs: graceMs })
    t.after(() => board.close())
    // The slow answer goes out when this test says so, and so do the board's deadline and its last second.
    let give
    const given = new Promise(done => { give = done })
    const timers = []
    let clock = 1_000_000, isPast = false
    const mocks = [
      t.mock.method(performance, 'now', () => clock),
      t.mock.method(ServerResponse.prototype, 'end', function (...args) {
        if (!String(args[0]).includes(slow)) return realEnd.apply(this, args)
        give(() => realEnd.apply(this, args))
        return this
      }),
      t.mock.method(globalThis, 'setTimeout', (run, ms, ...rest) => {
        if (!/board-serve\.ts/.test(String(new Error().stack)) || !isPast && ms < graceMs / 2) return realSet(run, ms, ...rest)
        timers.push({ run, ms })
        return realSet(() => {}, 2 ** 30).unref()
      }),
    ]
    await board.call('/api/board', undefined, page('retired'))
    await board.call('/api/page-gone', {}, page('retired'))
    await board.call('/api/board', undefined, page('live'))
    const late = await startRequest(board, '/api/close', lateClose)
    const said = request => request.then(one => one.body, () => 'cut off')
    const closing = said(board.call('/api/close', { moved: true, handoff: true }))
    const letOut = slow === syntheticHandoff ? (assert.deepEqual(await closing, { waiting: 1 }), undefined) : await given
    const asked = said(board.call('/api/board', undefined, page('live')))
    assert.equal((await board.moveTo(syntheticHandoff)).status, 200, what)
    const goOut = letOut ?? await given
    await meanwhile(board, late)
    await isStillThere(board)
    if (end !== 'sent') {
      clock += graceMs + lateMs
      isPast = true
      timers.at(-1).run()
      assert.equal(timers.at(-1).ms, Math.max(0, 1000 - lateMs), `${what}: until one second past the deadline`)
    }
    if (end === 'cut off') timers.at(-1).run()
    else goOut()
    assert.deepEqual(await asked, end === 'cut off' ? 'cut off' : { moved: true, next: syntheticHandoff }, what)
    assert.deepEqual(await closing, { waiting: 1 }, what)
    await board.isStopped
    for (const mock of mocks) mock.mock.restore()
  }
})

test('a tab that leaves as the board moves does not use up the link another tab waits for (#2146)', { timeout: 30_000 }, async t => {
  const page = id => ({ 'x-board-page': id })
  // The tab that leaves has a read of the board waiting, has none, or is the last one the board waits for.
  for (const how of ['asking', 'silent', 'last']) {
    const board = await startDirectBoard({ movedGraceMs: 600_000 })
    t.after(() => board.close())
    await board.call('/api/board', undefined, page('leaves'))
    await board.call('/api/board', undefined, page('stays'))
    // The tab says it goes, and the board moves before that has arrived whole.
    const leaves = await startRequest(board, '/api/page-gone', {}, page('leaves'))
    assert.equal((await board.call('/api/close', { moved: true, handoff: true })).body.waiting, 2)
    const asked = how === 'asking' ? await startRequest(board, '/api/board', undefined, page('leaves')) : undefined
    if (how !== 'last') assert.equal((await leaves.finish()).status, 200)
    assert.equal((await board.moveTo(syntheticHandoff)).status, 200)
    if (asked !== undefined) assert.deepEqual((await asked.finish()).body, { moved: true })
    assert.deepEqual((await board.call('/api/board', undefined, page('stays'))).body, { moved: true, next: syntheticHandoff }, how)
    if (how === 'last') assert.equal((await leaves.finish()).status, 200)
    // No tab is left to wait for, long before the deadline.
    await board.isStopped
  }
})

test('a close still arriving when another launcher announced a link does not cancel the hand-off (#2146)', { timeout: 30_000 }, async t => {
  const page = { 'x-board-page': 'open-tab' }
  const plain = { moved: true }, announces = { moved: true, handoff: true }
  // Each: the close that moves the board, the other launcher's close, and whether that one had begun before the board moved.
  for (const [first, second, hasBegun] of [[announces, plain, true], [announces, plain, false], [plain, announces, true], [plain, announces, false]]) {
    const what = JSON.stringify([first, second, hasBegun])
    const board = await startDirectBoard({ movedGraceMs: 600_000 })
    t.after(() => board.close())
    await board.call('/api/board', undefined, page)
    const begun = hasBegun ? await startRequest(board, '/api/close', second) : undefined
    assert.deepEqual((await board.call('/api/close', first)).body, { waiting: 1 }, what)
    assert.deepEqual(await (begun ?? await startRequest(board, '/api/close', second)).finish(), { status: 200, body: { waiting: 1 } }, what)
    // The board has this read in hand before the link comes: it would have answered it at once if no link were coming.
    const held = await startRequest(board, '/api/board', undefined, page)
    assert.equal((await board.moveTo(syntheticHandoff)).status, 200, what)
    assert.deepEqual((await held.finish()).body, { moved: true, next: syntheticHandoff }, what)
    await board.isStopped
  }
})

test('a board no tab waits on ends only once its answer to the launcher has gone out, and takes no tab after it (#2146)', { timeout: 30_000 }, async t => {
  const board = await startDirectBoard({ movedGraceMs: 600_000 })
  t.after(() => board.close())
  // On their way as the board moves: another launcher's close, and a send.
  const lateClose = await startRequest(board, '/api/close', { moved: true, handoff: true })
  const lateSend = await startRequest(board, '/api/act', { type: 'send' })
  // The next answer to each of these goes out when the test says so.
  const realEnd = ServerResponse.prototype.end
  const told = new Map()
  const whenGiven = path => new Promise(done => told.set(path, done))
  t.mock.method(ServerResponse.prototype, 'end', function (...args) {
    const tell = told.get(this.req.url)
    if (tell === undefined) return realEnd.apply(this, args)
    told.delete(this.req.url)
    tell(() => realEnd.apply(this, args))
    return this
  })
  const closeGiven = whenGiven('/api/close')
  const closing = board.call('/api/close', { moved: true }).then(one => one.body, () => 'cut off')
  const letClose = await closeGiven
  // A tab that opens now gets the moved notice, and no launcher is told that one waits.
  assert.deepEqual((await board.call('/api/board', undefined, { 'x-board-page': 'late-tab' })).body, { moved: true })
  assert.deepEqual((await lateClose.finish()).body, { waiting: 0 })
  const sendGiven = whenGiven('/api/act')
  const refused = lateSend.finish().catch(() => 'cut off')
  const letRefusal = await sendGiven
  await isStillThere(board)
  letClose()
  assert.deepEqual(await closing, { waiting: 0 })
  await isStillThere(board)
  letRefusal()
  assert.deepEqual(await refused, { status: 410, body: { moved: true } })
  await board.isStopped
})

test('a board already closing for good tells a launcher of no tab to hand over (#2146)', { timeout: 30_000 }, async t => {
  // With a Codex receiver, the board waits for its goodbye before it ends: here until the test lets it.
  const board = await startDirectBoard({ codex: { executable: process.execPath, threads: () => [] } })
  const goodbye = holdGoodbye(t)
  t.after(() => { goodbye.letGo(); return board.close() })
  await board.call('/api/board', undefined, { 'x-board-page': 'open-tab' })
  assert.deepEqual((await board.call('/api/close', {})).body, {})
  assert.deepEqual((await board.call('/api/close', { moved: true, handoff: true })).body, {})
  assert.ok(goodbye.isAwaited(), 'the board waits for the goodbye')
  goodbye.letGo()
  await board.isStopped
})

test('a board told to close for good ends, also when that close was still arriving as a launcher announced a link (#2146)', async () => {
  const board = await startDirectBoard({ movedGraceMs: 120_000 })
  const page = { 'x-board-page': 'open-tab' }
  try {
    await board.call('/api/board', undefined, page)
    const late = await startRequest(board, '/api/close', {})
    assert.equal((await board.call('/api/close', { moved: true, handoff: true })).body.waiting, 1)
    assert.equal((await late.finish()).status, 200)
    // Each of these is answered at once: a board that ends is gone within a few.
    let asks = 0
    while (asks < 50 && await board.call('/api/ping').then(() => true, () => false)) asks += 1
    assert.ok(asks < 50, 'the board ends long before its tab would stop waiting for the link')
  } finally { await board.close() }
})

test('while a handoff link waits, a command that asks opens no second window, and once the link is dropped it opens one (#2146)', async () => {
  const board = await startDirectBoard({ ...KEPT_LINK, open: loadAsPage })
  try {
    const handoff = await board.call('/api/open', { handoff: true })
    const code = new URL(handoff.body.url).pathname.split('/').at(-1)
    const asked = await board.call('/api/open', { asApp: true, skipIfLaunching: true })
    assert.deepEqual(asked.body, { isOpen: true, hasTried: true, isRedeemed: false })
    assert.equal(board.opened.length, 0, 'the tab waiting for the link is the window: no second one')
    // The old board refused the link (the launcher's fallback): the link goes, and so does the launch it held.
    assert.equal((await board.call('/api/open', { dropHandoff: code })).status, 200)
    assert.equal((await fetch(handoff.body.url)).status, 403, 'a dropped link opens nothing')
    assert.equal((await board.call('/api/open', { asApp: true, skipIfLaunching: true })).status, 200)
    assert.equal(board.opened.length, 1, 'the window opened instead is not taken for a second one')
  } finally { await board.close() }
})

test('after an update the open tab reloads in place and never shows the moved text (#2146)', async () => {
  const board = await startDirectBoard()
  try {
    for (const [answer, isReloaded] of [
      [{ moved: true, next: syntheticHandoff }, true],
      [{ moved: true, next: 'https://example.invalid/open/synthetic-next-page' }, false],
      [{ moved: true, next: syntheticHandoff, superseded: true }, false],
    ]) {
      const link = (await board.call('/api/open-link', {})).body.url
      const html = await (await fetch(link)).text()
      const page = await runServedPageInOrigin(html, link, new Map(), { boardAnswer: answer })
      await page.firstBoardPoll
      await waitUntil(() => page.replacements().length > 0 || page.mainText().includes(EN.serveMoved), 'the page handles the moved reply')
      assert.deepEqual(page.replacements(), isReloaded ? [syntheticHandoff] : [])
      assert.equal(page.mainText().includes(EN.serveMoved), !isReloaded)
    }
  } finally { await board.close() }
})

// Run from source and stand in only for starting the detached server. Its HTTP routes still run in the test process.
const handoffLauncher = progress => `
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { existsSync, readFileSync } from 'node:fs'
const clock = process.env.AB_TEST_CLOCK, realNow = performance.now.bind(performance)
performance.now = () => realNow() + (existsSync(clock) ? Number(readFileSync(clock, 'utf8')) : 0)
// The boards answer from the test's process. When that stands still for a while, they are slow, not gone.
const realTimeout = AbortSignal.timeout, realFetch = globalThis.fetch, startedAt = Date.now() - realNow()
AbortSignal.timeout = ms => realTimeout.call(AbortSignal, ms + 600_000)
// Each call has its own connection, for the same reason, and says what time it is for the launcher.
globalThis.fetch = (address, init = {}) => realFetch(address, { ...init, headers: { ...init.headers, connection: 'close', 'x-launcher-clock': String(startedAt + performance.now()) } })
const root = ${JSON.stringify(new URL('../', import.meta.url).href)}
const cli = new URL('scripts/board-cli.ts', root).href
globalThis.AGENT_BOARD = ${JSON.stringify({ path: progress, lang: 'en' })}
registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.startsWith(root) && /^\\.\\.?\\//.test(specifier) && !/\\.[a-z]+$/i.test(specifier)) return next(specifier + '.ts', context)
  return next(specifier, context)
}, load(url, context, next) {
  if (!url.startsWith(root) || !url.endsWith('.ts')) return next(url, context)
  let source = readFileSync(new URL(url), 'utf8')
  if (url === cli) {
    const start = /^(  const startPage = .*?=> \\{)$/m
    if (!start.test(source)) throw new Error('Missing detached server starter')
    source = source.replace(start, '$1\\n    return { url: process.env.AB_TEST_READY, stderr: "", readyBy: performance.now() }\\n')
  }
  return { format: 'module', source: stripTypeScriptTypes(source, { mode: 'transform' }), shortCircuit: true }
} })
await import(cli)
`

// The new board's window, as a browser loads it: the code after the # is traded as the page does (#2273).
const loadAsPage = async target => {
  const { origin, code } = openParts(target)
  const loaded = code === '' ? await fetch(target) : await redeem(origin, code)
  await loaded.text()
  return loaded.ok
}

// A server in front of a board: every call passes through, except one that `stand` answers itself (true: it has).
// `lose` names the calls whose answer is cut off after the board has handled them; it is given that answer too.
const inFrontOf = async (origin, { stand, lose = () => false } = {}) => {
  const front = createHttpServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString()
    if (stand?.(req, res, body) === true) return
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => name !== 'host' && name !== 'content-length' && name !== 'connection'))
    const answer = await fetch(new URL(req.url, origin), { method: req.method, headers, body: chunks.length ? body : undefined }).catch(() => null)
    if (answer === null) { res.writeHead(502); res.end(); return }
    const bytes = Buffer.from(await answer.arrayBuffer())
    if (lose(req, body, bytes.toString())) { res.destroy(); return }
    res.writeHead(answer.status, { 'content-type': answer.headers.get('content-type') ?? 'application/json' })
    res.end(bytes)
  })
  await new Promise(done => front.listen(0, '127.0.0.1', done))
  return { port: front.address().port, close: () => new Promise(done => { front.close(done); front.closeAllConnections() }) }
}

// An older board and the new one that replaces it, with the launcher run from source. The address file names the old board
// at `port`, with the key it wrote there; `record` changes that file, `toUpdated` where the launcher finds the new board.
// `skipAhead(ms)` moves the clock the launcher counts its waits on, and no other.
const withReplacedBoard = async ({ openRedeemMs, movedGraceMs } = {}, runTest) => {
  await withCliFixture({}, async ({ root, run, env, progress, script }) => {
    writeFileSync(script, handoffLauncher(progress))
    const clock = join(root, 'launcher-clock')
    const skipAhead = ms => { writeFileSync(`${clock}.new`, String(ms)); renameSync(`${clock}.new`, clock) }
    const old = await startDirectBoard({ isOlder: true, boardPath: progress, movedGraceMs })
    const updated = await startDirectBoard({ open: loadAsPage, openRedeemMs })
    const launch = ({ port = Number(new URL(old.origin).port), record = {}, toUpdated = updated.origin } = {}) => {
      writeAddressFile(run, progress, JSON.stringify({ pid: process.pid, port, url: `http://127.0.0.1:${port}/?t=${old.token}`, path: progress, built: '0', linkKey: old.linkKey, ...record }))
      return runCli(script, ['--serve'], { ...env, AB_TEST_CLOCK: clock, AB_TEST_READY: `${toUpdated}/?t=${updated.token}` })
    }
    try {
      await runTest({ old, updated, launch, skipAhead })
    } finally {
      await old.close()
      await updated.close()
    }
  })
}

// The old board's open tab: it has asked once, and now waits on its next poll, whose answer is `answer`.
const waitingTab = async old => {
  const page = { 'x-board-page': 'open-before-update' }
  await old.call('/api/board', undefined, page)
  // A poll with nothing new ends after 10 s, and the tab asks again, as the page does: the launcher may take longer to start.
  const ask = async () => {
    for (;;) {
      const res = await old.call('/api/board', undefined, { ...page, 'x-board-wait': '1', 'if-none-match': '*' })
      if (res.status !== 304) return res.body
    }
  }
  // Caught here, so a failed assertion is what the test reports, not the cut poll of a board closed early.
  return { answer: ask().catch(error => ({ error: String(error) })) }
}

const assertPageOpened = result => {
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  assert.ok(result.stdout.trim().endsWith(EN.boardPageWindowOpened), `the launcher reports the page opened: ${result.stdout}`)
  assert.equal(OPEN_LINK_RE.test(result.stdout), false, 'opening the page prints no link')
}

// A link a tab does load is kept far longer than the test runs; one no tab loads goes after 200 ms.
const KEPT_LINK = { openRedeemMs: 120_000 }

const loadLink = async link => {
  assert.match(String(link), HANDOFF_LINK_RE)
  const loaded = await fetch(link)
  await loaded.text()
  return loaded.status
}

test('replacing an older board gives its waiting tab the link and opens no new window (#2146)', { timeout: 60_000 }, () => withReplacedBoard(KEPT_LINK, async ({ old, updated, launch }) => {
  const tab = await waitingTab(old)
  const launched = launch()
  const moved = await tab.answer
  assert.equal(moved.moved, true)
  assert.equal(await loadLink(moved.next), 200, 'the old tab received and redeemed the new link')
  assertPageOpened(await launched)
  assert.equal(updated.opened.length, 0)
}))

test('replacing an older board with no waiting tab opens a window as before (#2146)', { timeout: 60_000 }, () => withReplacedBoard({}, async ({ updated, launch }) => {
  assertPageOpened(await launch())
  assert.equal(updated.opened.length, 1)
}))

test('only a board that has this change hands its tab the link: an older one shows the moved notice at once, and one window opens (#2146)', { timeout: 90_000 }, async () => {
  await withReplacedBoard(KEPT_LINK, async ({ old, updated, launch }) => {
    const tab = await waitingTab(old)
    const launched = launch()
    assert.equal(await loadLink((await tab.answer).next), 200, 'a board that has it')
    assertPageOpened(await launched)
    assert.equal(updated.opened.length, 0)
  })
  await withReplacedBoard({ movedGraceMs: 600_000 }, async ({ old, updated, launch }) => {
    const tab = await waitingTab(old)
    // An older board's address file has no key to seal a link with. A tab held for a link would still wait when the launcher is done.
    const launched = launch({ record: { linkKey: undefined } })
    assert.deepEqual(await Promise.race([tab.answer, launched.then(() => 'held')]), { moved: true })
    assertPageOpened(await launched)
    assert.equal(updated.opened.length, 1)
  })
})

test('when the old board has a waiting tab but refuses the new link, the launcher drops the link and opens one window (#2146)', { timeout: 60_000 }, () => withReplacedBoard({ ...KEPT_LINK, movedGraceMs: 1500 }, async ({ old, updated, launch }) => {
  // It refuses the new board's link, as a board past its moment would.
  const refused = []
  const front = await inFrontOf(old.origin, {
    stand: (req, res) => {
      if (req.url !== '/api/moved-to') return false
      refused.push(req.method)
      res.writeHead(409, { 'content-type': 'application/json' })
      res.end('{}')
      return true
    },
  })
  try {
    const tab = await waitingTab(old)
    assertPageOpened(await launch({ port: front.port }))
    assert.deepEqual(refused, ['POST'], 'the launcher offered the link to the old board once')
    assert.equal(updated.opened.length, 1, 'the refused handoff did not hold back the window')
    const moved = await tab.answer
    assert.equal(moved.moved, true)
    assert.equal(moved.next, undefined, 'the old tab never got a link the old board refused')
  } finally { await front.close() }
}))

test('the new board\'s link goes only to the board that was asked, and otherwise one window opens (#2146)', { timeout: 60_000 }, () => withReplacedBoard(KEPT_LINK, async ({ old, updated, launch }) => {
  // Another server stands at the old board's address.
  const offered = []
  const elsewhere = []
  const second = createHttpServer((req, res) => { elsewhere.push(req.url); req.resume(); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}') })
  await new Promise(done => second.listen(0, '127.0.0.1', done))
  const front = await inFrontOf(old.origin, {
    stand: (req, res, body) => {
      if (req.url === '/api/close') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"waiting":1}'); return true }
      if (req.url !== '/api/moved-to') return false
      offered.push(body)
      res.writeHead(307, { location: `http://127.0.0.1:${second.address().port}/api/moved-to` })
      res.end()
      return true
    },
  })
  try {
    assertPageOpened(await launch({ port: front.port }))
    assert.equal(offered.length, 1)
    assert.deepEqual(Object.keys(JSON.parse(offered[0])), ['sealed', 'endsAt'])
    // Only the key in the address file reads it, and the board that wrote that file takes it.
    await old.call('/api/board', undefined, { 'x-board-page': 'open-tab' })
    assert.equal((await old.call('/api/close', { moved: true, handoff: true })).body.waiting, 1)
    assert.equal((await old.call('/api/moved-to', JSON.parse(offered[0]))).status, 200)
    const { next } = (await old.call('/api/board', undefined, { 'x-board-page': 'open-tab' })).body
    assert.match(next, HANDOFF_LINK_RE)
    // The whole link, its address and its code: a few letters alone can turn up in any sealed text.
    const sent = offered[0] + Buffer.from(JSON.parse(offered[0]).sealed, 'base64url').toString('latin1')
    for (const part of [next, new URL(next).host, new URL(next).pathname.split('/').at(-1)]) assert.equal(sent.includes(part), false, 'what is sent shows no link')
    assert.deepEqual(elsewhere, [], 'a redirect is not followed')
    assert.equal(updated.opened.length, 1)
  } finally {
    await front.close()
    await new Promise(done => { second.close(done); second.closeAllConnections() })
  }
}))

test('when the answer that the tab loaded the link is lost, the launcher asks again and opens no second window (#2146)', { timeout: 60_000 }, () => withReplacedBoard(KEPT_LINK, async ({ old, updated, launch }) => {
  let lost = 0
  const front = await inFrontOf(updated.origin, { lose: (req, body) => req.url === '/api/open' && body.includes('waitHandoff') && ++lost === 1 })
  try {
    const tab = await waitingTab(old)
    const launched = launch({ toUpdated: `http://127.0.0.1:${front.port}` })
    assert.equal(await loadLink((await tab.answer).next), 200)
    assertPageOpened(await launched)
    assert.equal(lost, 2, 'asked once more')
    assert.equal(updated.opened.length, 0, 'the tab is the one window')
  } finally { await front.close() }
}))

test('when no answer says whether the tab loaded the link, the new board settles it: the tab is the window, or one opens (#2146)', { timeout: 120_000 }, async () => {
  for (const tabDoes of ['loads the link', 'never loads it', 'asks for it once the launcher has asked twice']) {
    const isHidden = tabDoes.startsWith('asks')
    await withReplacedBoard(KEPT_LINK, async ({ old, updated, launch, skipAhead }) => {
      let asks = 0
      let endsAt = 0
      const drops = []
      let isHeard = false
      let loaded = Promise.resolve()
      const front = await inFrontOf(updated.origin, {
        // Each ask is cut off: at once, or once the tab has loaded the link. The hidden tab's launcher hears the answer in the end.
        stand: (req, res, body) => {
          if (req.url !== '/api/open') return false
          if (body.includes('dropHandoff')) drops.push(Number(req.headers['x-launcher-clock']))
          if (!body.includes('waitHandoff') || isHeard) return false
          asks += 1
          void loaded.then(() => res.destroy())
          return true
        },
        lose: (req, body, answer) => {
          if (req.url === '/api/open' && body.includes('"handoff"')) endsAt = JSON.parse(answer).endsAt
          return false
        },
      })
      try {
        const page = { 'x-board-page': 'open-before-update' }
        if (isHidden) await old.call('/api/board', undefined, page)
        const tab = isHidden ? null : await waitingTab(old)
        if (tabDoes === 'loads the link') loaded = tab.answer.then(answer => loadLink(answer.next))
        const launched = launch({ toUpdated: `http://127.0.0.1:${front.port}` })
        await waitUntil(() => asks >= 2, 'the launcher asks again when an answer is lost', 60_000)
        if (isHidden) {
          assert.equal(await loadLink((await old.call('/api/board', undefined, page)).body.next), 200, 'the link still works while the old board gives it')
          isHeard = true
          assertPageOpened(await launched)
          assert.deepEqual(drops, [], 'the launcher heard that the tab loaded the link')
        } else {
          // The link lasts longer than the test runs. Only the launcher's clock goes on, to 2 s before the link ends. The old
          // board gives the link to a tab until 500 ms before that end, so the launcher lets go of it no sooner.
          skipAhead(endsAt - Date.now() - 2000)
          assertPageOpened(await launched)
          assert.equal(drops.length > 0 && drops[0] >= endsAt - 500, true, `the tab ${tabDoes}: the launcher let go ${drops.map(at => Math.round(endsAt - at))} ms before the end of the link`)
          if (tabDoes === 'loads the link') assert.equal(await loaded, 200)
          else assert.equal((await fetch((await tab.answer).next)).status, 403, 'the link the tab never loaded is gone')
        }
        assert.equal(updated.opened.length, tabDoes === 'never loads it' ? 1 : 0, `the tab ${tabDoes}`)
      } finally { await front.close() }
    })
  }
})

test('when the answer with the new link is lost, the link is dropped and one window opens (#2146)', { timeout: 60_000 }, () => withReplacedBoard({ ...KEPT_LINK, movedGraceMs: 1500 }, async ({ old, updated, launch }) => {
  let lost = 0
  const front = await inFrontOf(updated.origin, { lose: (req, body) => req.url === '/api/open' && body.includes('"handoff"') && ++lost === 1 })
  try {
    const tab = await waitingTab(old)
    assertPageOpened(await launch({ toUpdated: `http://127.0.0.1:${front.port}` }))
    assert.equal(lost, 1)
    assert.equal(updated.opened.length, 1, 'the lost link holds back no window')
    assert.deepEqual(await tab.answer, { moved: true })
  } finally { await front.close() }
}))

const QUESTION = [
  '## Demo',
  `<!-- auto session=abcdef01 agent=codex state=waiting updated=${new Date().toISOString()} -->`,
  '### Synthetic task',
  '- [?] Check the routes?',
  '<!-- /auto session=abcdef01 -->',
].join('\n') + '\n'

test('a tab with words typed and not sent keeps them under the moved notice, and the launcher opens one window (#2146)', { timeout: 60_000 }, t => withReplacedBoard(KEPT_LINK, async ({ old, updated, launch }) => {
  writeFileSync(old.progress, QUESTION)
  const link = (await old.call('/api/open-link', {})).body.url
  const page = await runServedPageInOrigin(await (await fetch(link)).text(), link, new Map())
  assert.equal((await page.firstBoardPoll).status, 200)
  await waitUntil(() => page.replyBoxes().length === 1, 'the board draws the question')
  // Typed after the page last drew, while its next poll is under way.
  page.replyBoxes()[0].value = '  Take the second route\n'
  // The link ends when this test says so: after the tab was told of it.
  const linkEnds = []
  const realSet = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', (run, ms, ...rest) => {
    if (ms !== KEPT_LINK.openRedeemMs) return realSet(run, ms, ...rest)
    linkEnds.push(run)
    return realSet(() => {}, 2 ** 30).unref()
  })
  const launched = launch()
  await waitUntil(() => { page.runTimers(); return page.replacements().length > 0 || page.mainText().includes(EN.serveMoved) }, 'the tab hears that the board moved', 30_000)
  assert.match(String(page.answers().at(-1).next), HANDOFF_LINK_RE, 'the board gave the tab its link')
  assert.deepEqual(page.replacements(), [], 'the tab does not load the new board')
  linkEnds[0]()
  assertPageOpened(await launched)
  assert.ok(page.mainText().includes(EN.serveMovedUnsent), page.mainText())
  assert.deepEqual(page.mainBoxes(), ['  Take the second route\n'], 'the words stay readable, as they were typed')
  assert.equal(updated.opened.length, 1, 'the window opens once')
}))

test('a tab a newer page took over stays open while it holds words not yet sent, and closes when it holds none (#2146)', { timeout: 60_000 }, async () => {
  const board = await startDirectBoard()
  try {
    writeFileSync(board.progress, QUESTION)
    const shown = (await board.call('/api/board')).body
    for (const typed of ['Take the second route', '']) {
      let answerBoard = shown
      const link = (await board.call('/api/open-link', {})).body.url
      const page = await runServedPageInOrigin(await (await fetch(link)).text(), link, new Map(), { boardAnswer: () => answerBoard })
      await waitUntil(() => page.replyBoxes().length === 1, 'the board draws the question')
      page.replyBoxes()[0].value = typed
      answerBoard = { moved: true, superseded: true }
      await waitUntil(() => { page.runTimers(); return page.mainText().includes(EN.serveMoved) }, 'the tab shows the moved notice')
      assert.equal(page.closeCount(), typed === '' ? 1 : 0, `typed: ${JSON.stringify(typed)}`)
      assert.deepEqual(page.mainBoxes(), typed === '' ? [] : [typed])
    }
  } finally { await board.close() }
})

// The board as it answers the page: one question of a connected session and the messages its store holds, the last on the card.
const askedBoard = (shown, messages, { answers = ['North', 'South'], hasCard = true, turn = 1 } = {}) => ({
  ...shown,
  now: Date.now(),
  messaging: { ...shown.messaging, messages },
  model: { ...shown.model, asks: !hasCard ? [] : [{ ...shown.model.asks[0], send: 'connected', line: 'now', ...(answers.length === 0 ? {} : { answers }), delivery: { id: 'synthetic-connection', turn, agent: 'codex' }, ...(messages.length === 0 ? {} : { receipt: messages.at(-1) }) }] },
})
// The last answer of a board that moved, or whose newer page took over: how each message stands, as the board says it.
const movedBoard = (messages, more = { next: syntheticHandoff }) => ({ moved: true, ...more, ...(messages.length === 0 ? {} : { messaging: { messages: messages.map(({ id, status }) => ({ id, status })) } }) })
const messageAs = (status, more = {}) => id => ({ id, status, to: 'codex:abcdef01', shown: { line: status, tone: more.isFailed === true ? 'alert' : 'wait' }, ...more })
const queued = messageAs('queued'), handed = messageAs('uncertain'), accepted = messageAs('accepted'), read = messageAs('acknowledged')
const rejected = messageAs('rejected', { isFailed: true }), ended = messageAs('uncertain', { error: 'TURN_ABORTED', isFailed: true })
const expired = messageAs('uncertain', { error: 'EXPIRED', hasAccepted: true })

test('a tab keeps the words of a send unless the board last said that its agent took them (#2146)', { timeout: 60_000 }, async () => {
  const board = await startDirectBoard()
  try {
    writeFileSync(board.progress, QUESTION)
    const shown = (await board.call('/api/board')).body
    assert.equal(shown.model.asks[0].text, 'Check the routes?')
    const ok = message => Response.json({ ok: true, receipt: message })
    const refused = () => Response.json({ moved: true }, { status: 410 })
    // Each: how the send is answered, what the board's next read says of it, what its last answer says, and whether the words
    // stay. A picked answer is in no reply box, so only the tab has its words.
    for (const [what, answerSend, later, last, isKept, isSuperseded = false] of [
      ['under way', undefined, undefined, undefined, true],
      ['refused by the moving board', refused, undefined, undefined, true],
      ['stored, and then rejected', id => ok(queued(id)), rejected, rejected, true],
      ['stored, and read', id => ok(queued(id)), undefined, read, false],
      ['under way, and the board has it as read', undefined, undefined, read, false],
      // A live receiver says accepted before it hands the words over, a hook once it has printed them, and a turn that failed
      // reads the same after half an hour: only an answer says that the agent has the words.
      ['stored, and accepted', id => ok(queued(id)), undefined, accepted, true],
      ['stored, accepted, and expired', id => ok(queued(id)), undefined, expired, true],
      // In doubt the tab stays: the next board may still refuse these two, and their words would go with them.
      ['stored, and still waiting', id => ok(queued(id)), undefined, queued, true],
      ['stored, and handed over with no word since', id => ok(queued(id)), undefined, handed, true],
      // A send asked again: the board had stored the first one, and its receiver has gone since.
      ['stored already, and rejected', id => ok(rejected(id)), undefined, rejected, true],
      ['stored already, and ended with its turn', id => ok(ended(id)), undefined, ended, true],
      ['stored already, and rejected, in a tab a newer page took over', id => ok(rejected(id)), undefined, rejected, true, true],
      ['read, in a tab a newer page took over', id => ok(queued(id)), undefined, read, false, true],
    ]) {
      let answerBoard = askedBoard(shown, [])
      let sentId = ''
      const link = (await board.call('/api/open-link', {})).body.url
      const page = await runServedPageInOrigin(await (await fetch(link)).text(), link, new Map(), {
        boardAnswer: () => answerBoard,
        answer: (path, init) => {
          if (path !== '/api/act') return undefined
          sentId = JSON.parse(init.body).id
          // With nothing to show in between, the first read after the send's answer is the last one.
          if (later === undefined) answerBoard = moved()
          return answerSend === undefined ? new Promise(() => {}) : Promise.resolve(answerSend(sentId))
        },
      })
      const moved = () => movedBoard(last === undefined ? [] : [last(sentId)], isSuperseded ? { superseded: true } : undefined)
      await page.firstBoardPoll
      await waitUntil(() => page.findByClass('choice').length >= 2, `${what}: the board draws the answers`)
      page.click(page.findByClass('choice').find(node => node.textContent === 'South'))
      page.click(page.findByClass('answer-send')[0])
      await waitUntil(() => sentId !== '', `${what}: the answer is sent`)
      if (later !== undefined) {
        await waitUntil(() => { page.runTimers(); return page.mainText().includes(queued(sentId).shown.line) || page.pollCount() > 2 }, `${what}: the page has its answer`)
        answerBoard = askedBoard(shown, [later(sentId)])
        await waitUntil(() => { page.runTimers(); return page.findByClass('t-alert').length > 0 }, `${what}: the card says so`)
        answerBoard = moved()
      }
      await waitUntil(() => { page.runTimers(); return page.replacements().length > 0 || page.mainText().includes(EN.serveMoved) }, `${what}: the page handles the last answer`)
      assert.deepEqual(page.replacements(), isKept || isSuperseded ? [] : [syntheticHandoff], what)
      assert.deepEqual(page.mainBoxes(), isKept ? ['South'] : [], `${what}: the words stay readable`)
      assert.equal(page.mainText().includes(EN.serveMovedUnsent), isKept, what)
      assert.equal(page.closeCount(), isSuperseded && !isKept ? 1 : 0, what)
    }
  } finally { await board.close() }
})

const buttonIn = (node, label) => {
  for (const one of node.childNodes) {
    const found = one.tag === 'button' && one.textContent === label ? one : buttonIn(one, label)
    if (found !== undefined) return found
  }
  return undefined
}

test('the answers to a tab\'s sends, in whatever order they come, never make it leave with words the board has not called taken (#2146)', { timeout: 120_000 }, async () => {
  const board = await startDirectBoard()
  try {
    writeFileSync(board.progress, QUESTION)
    const shown = (await board.call('/api/board')).body
    const typed = 'Take the second route', newer = 'And then the first one'
    // Each case returns what the board's last answer lists, with what still happens once the board has moved, if anything.
    for (const [what, steps, kept, isTyped = false] of [
      ['answered as stored, after a read said it failed', async ({ send, says, answer }) => { const id = await send('South'); await says([rejected(id)]); await answer(id, queued(id)); return [rejected(id)] }, ['South']],
      // The answer to the send is the last thing the page hears before the board's last answer, which names the message no more.
      ['answered as read while the board moves, after a read said it failed', async ({ send, says, answer }) => { const id = await send('South'); await says([rejected(id)]); return { list: [], after: () => answer(id, read(id)) } }, ['South']],
      ['answered as failed, after a read said it was read', async ({ send, says, answer }) => { const id = await send('South'); await says([read(id)]); await answer(id, ended(id)); return [read(id)] }, []],
      ['answered as read, and the board never named it', async ({ send, answer }) => { const id = await send('South'); await answer(id, read(id)); return [] }, ['South']],
      ['two answers to one message, the refusal last', async ({ send, answer, tryAgain }) => { const id = await send('South'); await tryAgain(id); await answer(id, queued(id), 1); await answer(id, undefined, 0); return [read(id)] }, []],
      ['two answers to one message, the refusal first', async ({ send, answer, tryAgain }) => { const id = await send('South'); await tryAgain(id); await answer(id, undefined, 1); await answer(id, queued(id), 0); return [read(id)] }, []],
      ['refused, though the board had stored it, and it failed later', async ({ send, answer, tryAgain }) => { const id = await send('South'); await tryAgain(id); await answer(id, undefined, 1); const other = await send('North'); await answer(other, queued(other)); return [rejected(id), read(other)] }, ['South']],
      ['failed and sent again, and only the board says it was read', async ({ send, says, answer, again }) => { const id = await send('South'); await answer(id, queued(id)); await says([rejected(id)]); const next = await again(id); return [rejected(id), read(next)] }, []],
      ['failed and sent again, and that one waits', async ({ send, says, answer, again }) => { const id = await send('South'); await answer(id, queued(id)); await says([rejected(id)]); const next = await again(id); return [rejected(id), queued(next)] }, ['South']],
      ['failed, and other words from the same card were read', async ({ send, says, answer }) => { const id = await send('South'); await answer(id, queued(id)); await says([rejected(id)]); const other = await send('North'); await answer(other, queued(other)); return [rejected(id), read(other)] }, ['South']],
      ['refused, and other words were read in its place', async ({ send, answer }) => { await answer(await send('South'), undefined); const other = await send('North'); await answer(other, queued(other)); return [read(other)] }, ['South']],
      ['failed once its card had gone', async ({ send, says, answer }) => { const id = await send('South'); await answer(id, queued(id)); await says([rejected(id)], { hasCard: false }); return [rejected(id)] }, ['South']],
      ['not answered, and read once its card had gone', async ({ send, says }) => { const id = await send('South'); await says([read(id)], { hasCard: false }); return [read(id)] }, []],
      // The store forgets old finished messages: what a read said of one stays true.
      ['read, and no longer in the store', async ({ send, says, answer }) => { const id = await send('South'); await answer(id, queued(id)); await says([read(id)]); return [] }, []],
      ['accepted, and its turn failed after that', async ({ send, says, answer }) => { const id = await send('South'); await answer(id, queued(id)); await says([accepted(id)]); return [ended(id)] }, ['South']],
      ['accepted, failed, and expired half an hour later', async ({ send, says, answer }) => { const id = await send('South'); await answer(id, queued(id)); await says([accepted(id)]); await says([ended(id)]); return [expired(id)] }, ['South']],
      ['failed, and no longer in the store', async ({ send, says, answer }) => { const id = await send('South'); await answer(id, queued(id)); await says([rejected(id)]); return [] }, ['South']],
      // The next turn draws the box anew, so other words can go while the first ones still have no answer.
      ['typed and not answered, and other words from the same card were read', async ({ send, says, answer }) => { await send(typed); await says([], { turn: 2 }); const other = await send(newer); await answer(other, queued(other)); return [read(other)] }, [typed], true],
      // Only the answer to the send empties the box: until it comes, the page cannot tell these words from the same ones typed again.
      ['typed, and only the board says it was read', async ({ send, says, box }) => { const id = await send(typed); await says([read(id)]); assert.equal(box().value, typed, 'the box keeps the words until the send is answered'); return [read(id)] }, [typed], true],
      ['typed, read with no answer to the send, the box emptied and the same words typed again', async ({ send, says, box }) => { const id = await send(typed); box().value = ''; await says([read(id)], { turn: 2 }); box().value = typed; return [read(id)] }, [typed], true],
      ['typed, taken, and the same words typed once more', async ({ send, answer, box }) => { const id = await send(typed); await answer(id, queued(id)); assert.equal(box().value, '', 'the box is empty'); box().value = typed; return [read(id)] }, [typed], true],
      ['typed, then other words typed, and only the board says the first were read', async ({ send, says, box }) => { const id = await send(typed); box().value = newer; await says([read(id)]); return [read(id)] }, [newer], true],
      ['typed and refused, then sent again and read', async ({ send, answer, box }) => { const id = await send(typed); await answer(id, undefined); assert.equal(box().value, typed, 'a refusal leaves the words in the box'); assert.equal(await send(typed), id, 'the same words are the same message'); await answer(id, queued(id)); return [read(id)] }, [], true],
      ['typed and refused, then sent again and not answered, and other words were read', async ({ send, says, answer }) => { const id = await send(typed); await answer(id, undefined); await send(typed); await says([], { turn: 2 }); const other = await send(newer); await answer(other, queued(other)); return [read(other)] }, [typed], true],
      ['typed and refused', async ({ send, answer }) => { await answer(await send(`  ${typed}\n`), undefined); return [] }, [`  ${typed}\n`], true],
    ]) {
      const options = { answers: isTyped ? [] : ['North', 'South'] }
      let answerBoard = askedBoard(shown, [], options)
      const sends = []
      const link = (await board.call('/api/open-link', {})).body.url
      const page = await runServedPageInOrigin(await (await fetch(link)).text(), link, new Map(), {
        boardAnswer: () => answerBoard,
        // No send is answered until the test says so; the page asks again under the same id meanwhile.
        answer: (path, init) => path === '/api/act' ? new Promise(done => { sends.push({ id: JSON.parse(init.body).id, done }) }) : undefined,
      })
      const triesOf = id => sends.filter(one => one.id === id)
      const sentAfter = async (press, why) => {
        const count = sends.length
        press()
        await waitUntil(() => sends.length > count, `${what}: ${why}`)
        return sends.at(-1).id
      }
      const does = {
        box: () => page.replyBoxes()[0],
        send: words => sentAfter(() => {
          if (isTyped) page.replyBoxes()[0].value = words
          else page.click(page.findByClass('choice').find(node => node.textContent === words))
          const go = isTyped ? buttonIn(page.findByClass('composer')[0], EN.serveSend('Codex')) : page.findByClass('answer-send')[0]
          assert.notEqual(go.disabled, true, `${what}: ${words} can be sent`)
          page.click(go)
        }, `${words} is sent`),
        again: () => sentAfter(() => page.click(buttonIn(page.findByClass('receipt-box')[0], EN.serveRetry)), 'it is sent again'),
        // With no answer within 2 s the page asks again under the same id.
        tryAgain: async id => { const count = triesOf(id).length; await waitUntil(() => { page.runTimers(); return triesOf(id).length > count }, `${what}: the page asks again`) },
        // Answers one try, or all. Without a receipt, the board refuses the send.
        answer: async (id, receipt, only) => {
          for (const [i, one] of triesOf(id).entries()) if (only === undefined || only === i) one.done(receipt === undefined ? Response.json({ ok: false, note: 'Synthetic note' }, { status: 409 }) : Response.json({ ok: true, receipt }))
          await delay(50)
        },
        // The second read starts once the page has handled the first.
        says: async (messages, more = {}) => {
          answerBoard = askedBoard(shown, messages, { ...options, ...more })
          const polls = page.pollCount()
          await waitUntil(() => { page.runTimers(); return page.pollCount() > polls + 1 }, `${what}: the page reads the board`)
        },
      }
      await waitUntil(() => isTyped ? page.replyBoxes().length === 1 : page.findByClass('choice').length >= 2, `${what}: the board draws the question`)
      const last = await steps(does)
      answerBoard = movedBoard(last.list ?? last)
      await last.after?.()
      await waitUntil(() => { page.runTimers(); return page.replacements().length > 0 || page.mainText().includes(EN.serveMoved) }, `${what}: the page handles the moved reply`)
      assert.deepEqual(page.mainBoxes(), kept, what)
      assert.deepEqual(page.replacements(), kept.length === 0 ? [syntheticHandoff] : [], what)
    }
  } finally { await board.close() }
})

test('a tab keeps the words of a reply the board runs itself until the board says that run ended well (#2146)', { timeout: 60_000 }, async () => {
  const board = await startDirectBoard()
  try {
    writeFileSync(board.progress, QUESTION)
    const shown = (await board.call('/api/board')).body
    const [ask] = shown.model.asks
    const typed = 'Take the second route', newer = 'And then the first one'
    const failed = { ok: false, note: 'Synthetic failure' }, done = { ok: true, note: 'Synthetic result' }
    // Each case says what the board answers, in order: the start of a run, or its result in a read or in the last answer.
    for (const [what, steps, kept, isPicked = false] of [
      ['started, then failed', async ({ send, starts, says }) => { await send(typed); await starts(); await says(failed) }, [typed]],
      ['failed before the late answer that it started, and read once more', async ({ send, starts, says }) => { await send(typed); await says(failed); await starts(); await says(failed) }, [typed]],
      ['started, then done', async ({ send, starts, says }) => { await send(typed); await starts(); await says(done) }, []],
      ['done before the late answer that it started', async ({ send, starts, says }) => { await send(typed); await says(done); await starts() }, []],
      ['started, and only a reply from another tab is done', async ({ send, starts, says }) => { await send(typed); await starts(); await says(done, 'another press') }, [typed]],
      ['failed, then other words from the card done', async ({ send, starts, says }) => { await send(typed); await starts(); await says(failed); await send(newer); await starts(); await says(done) }, [typed]],
      ['done, then its result gone with the next reply to the session, which fails', async ({ send, starts, says }) => { await send(typed); await starts(); await says(done); await send(newer); await starts(); await says(failed) }, [newer]],
      ['failed, then sent again and done', async ({ send, starts, says }) => { await send(typed); await starts(); await says(failed); await send(typed); await starts(); await says(done) }, []],
      ['done, and only the last answer says so', async ({ send, starts, last }) => { await send(typed); await starts(); last(done) }, []],
      ['failed, and only the last answer says so', async ({ send, starts, last }) => { await send(typed); await starts(); last(failed) }, [typed]],
      ['not answered, and other words typed', async ({ send, box }) => { await send(typed); box().value = newer }, [newer, typed]],
      ['refused, since an earlier reply still ran, which is then done', async ({ send, starts, says }) => { await send('South'); await starts(409); await says(done, 'another press') }, ['South'], true],
    ]) {
      const asked = { ...shown, model: { ...shown.model, asks: [{ ...ask, send: 'send', line: 'reopen', ...(isPicked ? { answers: ['North', 'South'] } : {}) }] } }
      let answerBoard = asked, ran = {}
      const sends = []
      const link = (await board.call('/api/open-link', {})).body.url
      const page = await runServedPageInOrigin(await (await fetch(link)).text(), link, new Map(), {
        boardAnswer: () => answerBoard,
        answer: (path, init) => path === '/api/act' ? new Promise(answer => { sends.push({ sent: JSON.parse(init.body), answer }) }) : undefined,
      })
      const reads = async () => {
        const polls = page.pollCount()
        await waitUntil(() => { page.runTimers(); return page.pollCount() > polls + 1 }, `${what}: the page reads the board`)
      }
      await waitUntil(() => isPicked ? page.findByClass('choice').length >= 2 : page.replyBoxes().length === 1, `${what}: the board draws the question`)
      await steps({
        box: () => page.replyBoxes()[0],
        send: async words => {
          const count = sends.length
          if (isPicked) {
            page.click(page.findByClass('choice').find(node => node.textContent === words))
            page.click(page.findByClass('answer-send')[0])
          } else {
            page.replyBoxes()[0].value = words
            page.click(buttonIn(page.findByClass('composer')[0], EN.serveSend('Codex')))
          }
          await waitUntil(() => sends.length > count, `${what}: the reply is sent`)
          assert.deepEqual([sends.at(-1).sent.type, sends.at(-1).sent.text], ['send', words], what)
        },
        // As the board answers a reply it runs itself: 202 once it started, 409 when it did not.
        starts: async (status = 202) => {
          sends.at(-1).answer(Response.json({ note: 'Synthetic start' }, { status }))
          await delay(50)
          await reads()
        },
        says: async (result, press = sends.at(-1).sent.press) => {
          answerBoard = { ...asked, replies: [{ ...result, at: Date.now() + 1, key: ask.key, press }] }
          await reads()
        },
        last: ({ ok }) => { ran = { replies: [{ press: sends.at(-1).sent.press, ok }] } },
      })
      answerBoard = { ...movedBoard([]), ...ran }
      await waitUntil(() => { page.runTimers(); return page.replacements().length > 0 || page.mainText().includes(EN.serveMoved) }, `${what}: the page handles the moved reply`)
      assert.deepEqual(page.mainBoxes(), kept, what)
      assert.deepEqual(page.replacements(), kept.length === 0 ? [syntheticHandoff] : [], what)
    }
  } finally { await board.close() }
})

// Told when the board lets a read wait, by the timer it sets for that: from then on the read is waiting. That timer never
// comes: only what the test does ends the wait.
const whenHeld = (t, holdMs) => new Promise(done => {
  const realSetTimeout = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', (run, ms, ...rest) => {
    if (ms !== holdMs) return realSetTimeout(run, ms, ...rest)
    done()
    return realSetTimeout(() => {}, 2 ** 30).unref()
  })
})

test('a moved board says in its last answer which messages were taken, and the next board still has those (#2146)', { timeout: 30_000 }, async t => {
  const holdMs = 23_456
  // The messages' clock stands still, so no receiver here loses its place on a slow computer.
  const clock = Date.now()
  t.mock.method(Date, 'now', () => clock)
  // With a Codex receiver, a moved board keeps its messages open until that has said goodbye: here until the test lets it.
  const board = await startDirectBoard({ routes: RECEIVER_ROUTES, boardTimes: { holdMs }, codex: { executable: process.execPath, threads: () => [] } })
  const goodbye = holdGoodbye(t)
  const isHeld = whenHeld(t, holdMs)
  const stored = join(board.root, 'messages')
  try {
    const session = n => `11111111-2222-4333-8444-55555555555${n}`
    writeFileSync(board.progress, ['## Demo', ...[1, 2, 3, 4, 5].flatMap(n => [
      `<!-- auto session=abcdef0${n} agent=codex resume=${session(n)} state=waiting updated=${new Date().toISOString()} -->`,
      `### Synthetic task ${n}`,
      '- [~] Synthetic step',
      `<!-- /auto session=abcdef0${n} -->`,
    ])].join('\n') + '\n')
    const register = async (n, more = {}) => (await board.call('/api/messages/register', { agent: 'codex', session: session(n), scope: 'session', turn: 'session', surface: SURFACE_IDS.codexDaemon, ...more })).body
    const send = async (id, target) => {
      const sent = await board.call('/api/messages/send', { id, text: `Synthetic ${id}`, target: target.id, turn: 'session' })
      assert.equal(sent.body.status, 'queued', `${id}: ${sent.text}`)
    }
    const [stays, left, took, stopped, works] = [await register(1), await register(2, { unclaimed: true }), await register(3), await register(4), await register(5)]
    const own = one => ({ connection: one.id, secret: one.secret })
    const report = async (one, status, error) => {
      const [claimed] = (await board.call('/api/messages/poll', { ...own(one), turn: 'session', receive: true })).body.messages
      const said = await board.call('/api/messages/receipt', { ...own(one), id: claimed.id, nonce: claimed.nonce, status, ...(error === undefined ? { reply: `ACK ${claimed.nonce}` } : { error }) })
      assert.equal(said.status, 200, said.text)
    }
    // Its receiver says no goodbye, so the next board refuses it, and its words go.
    await send('AB-WAITING', stays)
    // An automatic receiver that leaves keeps what it had queued for the next one.
    await send('AB-LEFT', left)
    assert.equal((await board.call('/api/messages/disconnect', { ...own(left), turn: 'session' })).status, 200)
    await send('AB-TAKEN', took)
    await report(took, 'acknowledged')
    await send('AB-ENDED', stopped)
    await report(stopped, 'uncertain', 'TURN_ABORTED')
    await send('AB-ACCEPTED', works)
    await report(works, 'accepted')
    const tab = id => ({ 'x-board-page': id })
    const ask = (id, more = {}) => board.call('/api/board', undefined, { ...tab(id), ...more }).then(one => one.body)
    const statusOf = answer => answer.messaging.messages.map(one => [one.id, one.status])
    const stands = [['AB-WAITING', 'queued'], ['AB-LEFT', 'queued'], ['AB-TAKEN', 'acknowledged'], ['AB-ENDED', 'uncertain'], ['AB-ACCEPTED', 'accepted']]
    const last = { moved: true, messaging: { messages: stands.map(([id, status]) => ({ id, status })) } }
    assert.deepEqual(statusOf(await ask('first')), stands, 'a read of the board')
    // A newer page takes a tab over: while its request waits, or before its next one. That is its last answer too.
    const held = ask('first', { 'x-board-wait': '1', 'if-none-match': '*' })
    await isHeld
    await ask('second')
    assert.deepEqual(await held, { ...last, superseded: true }, 'taken over while it waited')
    await ask('open-before-update')
    assert.deepEqual(await ask('second'), { ...last, superseded: true }, 'taken over before it asked')
    // A send on its way as the board moves is refused like any later one, so the next board does not have it too. Its receiver
    // is free and the messages are still open, so nothing else refuses it.
    const sending = await startRequest(board, '/api/messages/send', { id: 'AB-LATE', text: 'Synthetic AB-LATE', target: took.id, turn: 'session' })
    assert.equal((await board.call('/api/close', { moved: true, handoff: true })).body.waiting, 1)
    assert.ok(goodbye.isAwaited(), 'the messages stay open for the goodbye')
    assert.deepEqual(await sending.finish(), { status: 410, body: { moved: true } })
    assert.equal((await board.call('/api/messages/disconnect', { ...own(took), turn: 'session' })).status, 200, 'that receiver can still say goodbye: the messages are open')
    goodbye.letGo()
    assert.deepEqual(await ask('second'), { ...last, superseded: true }, 'taken over before the board moved')
    assert.equal((await board.moveTo(syntheticHandoff)).status, 200)
    assert.deepEqual(await ask('open-before-update'), { ...last, next: syntheticHandoff }, 'the last answer of the moved board')
    await board.isStopped
    const next = createMessaging(stored)
    try {
      const has = new Map(next.snapshot(Date.now()).messages.map(one => [one.id, one.status]))
      assert.deepEqual([...has], [['AB-WAITING', 'rejected'], ['AB-LEFT', 'queued'], ['AB-TAKEN', 'acknowledged'], ['AB-ENDED', 'uncertain'], ['AB-ACCEPTED', 'accepted']], 'the next board, opened on the same store')
    } finally { next.close() }
  } finally { goodbye.letGo(); await board.close() }
})

test('a moved board says in its last answer how the replies it ran itself ended, and tells a page without an id nothing of them (#2146)', { timeout: 60_000 }, async t => {
  const board = await startDirectBoard({ allowResume: true })
  t.after(() => board.close())
  // Stands in for the agent: it takes the reply, and ends well unless the reply says to fail.
  const agent = join(board.root, 'codex-stand-in.mjs')
  writeFileSync(agent, "let said = ''\nfor await (const part of process.stdin) said += part\nprocess.exitCode = said.includes('fail') ? 1 : 0\n")
  const before = process.env.AGENT_BOARD_CODEX
  process.env.AGENT_BOARD_CODEX = agent
  t.after(() => { if (before === undefined) delete process.env.AGENT_BOARD_CODEX; else process.env.AGENT_BOARD_CODEX = before })
  const at = new Date().toISOString()
  writeFileSync(board.progress, ['## Demo', ...[1, 2].flatMap(n => [
    `<!-- auto session=abcdef0${n} agent=codex state=ended updated=${at} resume=11111111-2222-4333-8444-55555555555${n} dir=${encodeURIComponent(board.root)} -->`,
    `### Synthetic task ${n}`,
    `- [?] Which route, ${n}?`,
    `<!-- /auto session=abcdef0${n} -->`,
  ])].join('\n') + '\n')
  const tab = { 'x-board-page': 'open-before-update' }
  const { stopped } = (await board.call('/api/board?shelves=all', undefined, tab)).body.model
  // The third goes to the first one's session, so on the board its result takes the place of the first. Every run ends while
  // no tab reads the board: only the last answer can say how.
  for (const [n, press, words] of [[1, 'press-well', 'Synthetic words'], [2, 'press-badly', 'Synthetic words that fail'], [1, 'press-later', 'Other synthetic words that fail']]) {
    const row = stopped.find(one => one.title === `Synthetic task ${n}`)
    assert.equal(row?.send, 'send')
    const sent = await board.call('/api/act', { key: row.key, type: 'send', text: words, session: `abcdef0${n}`, asked: `Which route, ${n}?`, fp: row.fp, press }, tab)
    assert.equal(sent.status, 202, sent.text)
    while ((await board.call('/api/ping')).body.sending !== 0) await delay(20)
  }
  assert.equal((await board.call('/api/close', { moved: true, handoff: true })).body.waiting, 1)
  assert.deepEqual((await board.call('/api/board')).body, { moved: true }, 'a page without an id')
  assert.equal((await board.moveTo(syntheticHandoff)).status, 200)
  assert.deepEqual((await board.call('/api/board', undefined, tab)).body, {
    moved: true, next: syntheticHandoff, replies: [{ press: 'press-well', ok: true }, { press: 'press-badly', ok: false }, { press: 'press-later', ok: false }],
  })
  await board.isStopped
})

test('a phone page that waits on a board as it moves hears that it moved, and nothing of the messages (#2146)', { timeout: 30_000 }, async t => {
  const holdMs = 23_456
  const clock = Date.now()
  t.mock.method(Date, 'now', () => clock)
  const board = await startDirectBoard({ routes: RECEIVER_ROUTES, boardTimes: { holdMs } })
  const isHeld = whenHeld(t, holdMs)
  t.after(() => board.close())
  const session = '11111111-2222-4333-8444-555555555555'
  writeFileSync(board.progress, QUESTION.replace('agent=codex', `agent=codex resume=${session}`))
  const receiver = (await board.call('/api/messages/register', { agent: 'codex', session, scope: 'session', turn: 'session', surface: SURFACE_IDS.codexDaemon })).body
  assert.equal((await board.call('/api/messages/send', { id: 'AB-WAITING', text: 'Synthetic words', target: receiver.id, turn: 'session' })).body.status, 'queued')
  const lan = await board.call('/api/lan', {})
  if (lan.status === 409) return t.skip('no private IPv4 listener available')
  const phone = new URL(lan.body.url)
  const ask = headers => fetch(new URL('/api/board', phone), { headers: { 'x-board-token': phone.searchParams.get('t'), ...headers } }).then(res => res.json())
  await board.call('/api/board', undefined, { 'x-board-page': 'open-before-update' })
  const held = ask({ 'x-board-wait': '1', 'if-none-match': '*' })
  await isHeld
  assert.equal((await board.call('/api/close', { moved: true })).body.waiting, 1)
  assert.deepEqual(await held, { moved: true })
  assert.deepEqual((await board.call('/api/board', undefined, { 'x-board-page': 'open-before-update' })).body, { moved: true, messaging: { messages: [{ id: 'AB-WAITING', status: 'queued' }] } }, 'the tab hears of it')
})

test('a reason typed for a denial keeps the tab, sent or not, and words typed after the press stay (#2146)', { timeout: 60_000 }, async () => {
  const board = await startDirectBoard()
  try {
    const shown = (await board.call('/api/board')).body
    const approvals = { cards: [{ id: 'synthetic-approval', turn: 1, state: 'waiting', agent: 'codex', title: 'Synthetic task', tool: 'Bash', command: 'synthetic command', canPress: true, canMessage: true }], waiting: 1 }
    const reason = 'Not this route', newer = 'Use the second route instead'
    // As the board answers a press: done, its one question before the first press of a session, and a request that changed.
    const ok = [200, { note: 'Synthetic note' }], asks = [428, { needsConfirm: true, note: 'Synthetic question' }], refused = [409, { note: 'Synthetic note' }]
    for (const [what, button, typedAfter, answers, kept] of [
      // No answer to a press empties the box or fills it, so a reason sent and taken still counts as words only this page
      // has (#2146; the clearing was taken out at the round cap).
      ['denied with the reason', 'reason', '', [ok], [reason]],
      ['denied with the reason, and typed again', 'reason', newer, [ok], [newer]],
      ['denied with the reason after a question, and typed again before it', 'reason', newer, [asks, ok], [newer]],
      // Emptied and the same words typed again before the answer: newer words, which the answer must not take (#2146).
      ['denied with the reason, emptied and the same reason typed again', 'reason', ['', reason], [ok], [reason]],
      ['denied with the reason after a question, emptied and the same reason typed again before it', 'reason', ['', reason], [asks, ok], [reason]],
      ['refused', 'reason', '', [refused], [reason]],
      ['denied by the plain button, so the reason was not sent', 'deny', '', [ok], [reason]],
      ['allowed, so the reason was not sent', 'allow', '', [ok], [reason]],
    ]) {
      let answerBoard = { ...shown, approvals }
      const presses = []
      const link = (await board.call('/api/open-link', {})).body.url
      const page = await runServedPageInOrigin(await (await fetch(link)).text(), link, new Map(), {
        boardAnswer: () => answerBoard,
        answer: (path, init) => path === '/api/approvals/press' ? new Promise(done => { presses.push({ body: JSON.parse(init.body), done }) }) : undefined,
      })
      await waitUntil(() => page.replyBoxes().length === 1, `${what}: the board draws the request`)
      page.replyBoxes()[0].value = reason
      const [allow, deny] = page.findByClass('answers')[0].childNodes
      page.click({ allow, deny, reason: page.findByClass('approval-why')[0].childNodes[1].childNodes[0] }[button])
      let polls = 0
      for (const [i, [status, answer]] of answers.entries()) {
        await waitUntil(() => presses.length > i, `${what}: press ${i + 1} is sent`)
        // Typed once, before the first answer: nothing puts the words back if the page loses them. Each value is typed as a
        // person's keys type it, so the box's input listeners hear it.
        if (typedAfter !== '' && i === 0) for (const value of [typedAfter].flat()) {
          const box = page.replyBoxes()[0]
          box.value = value
          for (const fn of box.listeners.input ?? []) fn({})
        }
        polls = page.pollCount()
        answerBoard = { moved: true, next: syntheticHandoff }
        presses[i].done(Response.json(answer, { status }))
      }
      assert.deepEqual(presses.map(one => one.body.reason), answers.map(() => button === 'reason' ? reason : ''), `${what}: the reason sent`)
      await waitUntil(() => page.pollCount() > polls, `${what}: the page has its answer and reads the board`)
      await waitUntil(() => { page.runTimers(); return page.replacements().length > 0 || page.mainText().includes(EN.serveMoved) }, `${what}: the page handles the moved reply`)
      assert.deepEqual(page.mainBoxes(), kept, what)
      assert.deepEqual(page.replacements(), kept.length === 0 ? [syntheticHandoff] : [], what)
    }
  } finally { await board.close() }
})

test('a reason closed under Needs does not come back when the answer to its press arrives late (#2146)', { timeout: 60_000 }, async () => {
  const board = await startDirectBoard()
  try {
    const shown = (await board.call('/api/board')).body
    const approvals = { cards: [{ id: 'synthetic-approval', turn: 1, state: 'waiting', agent: 'codex', title: 'Synthetic task', tool: 'Bash', command: 'synthetic command', canPress: true, canMessage: true }], waiting: 1 }
    const reason = 'Not this route'
    let answerBoard = { ...shown, approvals }
    const presses = []
    const link = (await board.call('/api/open-link', {})).body.url
    const page = await runServedPageInOrigin(await (await fetch(link)).text(), link, new Map(), {
      boardAnswer: () => answerBoard,
      answer: (path, init) => path === '/api/approvals/press' ? new Promise(done => { presses.push({ body: JSON.parse(init.body), done }) }) : undefined,
    })
    await waitUntil(() => page.replyBoxes().length === 1, 'the board draws the request')
    page.replyBoxes()[0].value = reason
    page.click(page.findByClass('approval-why')[0].childNodes[1].childNodes[0])
    await waitUntil(() => presses.length === 1, 'the denial is sent')
    assert.equal(presses[0].body.reason, reason)
    // Emptied and the same words typed again before the answer, as a person's keys type them.
    for (const value of ['', reason]) {
      const box = page.replyBoxes()[0]
      box.value = value
      for (const fn of box.listeners.input ?? []) fn({})
    }
    // The board settled the press and draws no request: the reason stays under Needs, read-only, and the person closes it.
    answerBoard = { ...shown, approvals: { cards: [], waiting: 0 } }
    await waitUntil(() => { page.runTimers(); return page.findByClass('approval-kept').length === 1 }, 'the reason stays, read-only')
    page.click(buttonIn(page.findByClass('approval-kept')[0], EN.awayDismiss))
    assert.equal(page.findByClass('approval-kept').length, 0, 'closed')
    // The answer to the press comes back only now, and then the board moves.
    const polls = page.pollCount()
    answerBoard = { moved: true, next: syntheticHandoff }
    presses[0].done(Response.json({ note: 'Synthetic note' }, { status: 200 }))
    await waitUntil(() => page.pollCount() > polls, 'the page has its answer and reads the board')
    await waitUntil(() => { page.runTimers(); return page.replacements().length > 0 || page.mainText().includes(EN.serveMoved) }, 'the page handles the moved reply')
    assert.deepEqual(page.mainBoxes(), [], 'the closed words do not come back')
    assert.deepEqual(page.replacements(), [syntheticHandoff])
  } finally { await board.close() }
})

// #2273: the board's own window opens at `/#o=<code>` (with `&k=<key>`), so no title shows the code,
// and the page trades it by POST /api/redeem.
const OPENED_RE = /^http:\/\/127\.0\.0\.1:\d+\/#o=[\w-]{16,128}(?:&k=[\w-]+)?$/
const isLockedDown = async board => (await board.call('/api/board')).body.approvals?.isLockdown === true
// A live session in a tab's storage, from a link the command printed.
const liveStore = async board => {
  const link = (await board.call('/api/open-link', {})).body.url
  const session = sessionFromHtml(await (await fetch(link)).text())
  return { session, store: new Map([['agent_board_session', session]]) }
}

test('the board opens its window at an address with no code in its path, and the page trades the code after # for its session', { timeout: 30_000 }, async () => {
  const board = await startDirectBoard()
  let failed = false
  try {
    assert.equal((await board.call('/api/open', { asApp: true })).status, 200)
    const address = board.opened[0]
    assert.match(address, OPENED_RE)
    assert.doesNotMatch(address, /\/open\//, 'no code in the path, so none in the window title')
    const { origin, code, key } = openParts(address)
    assert.ok(key, 'approvals are on: the key follows the code')
    // A docked window: the place goes in the query, before the #.
    const docked = `${origin}/?dock=1#o=${code}&k=${key}`
    const shell = await fetch(new URL('/?dock=1', origin))
    assert.equal(shell.status, 200)
    const html = await shell.text()
    assert.equal(html.includes('id="page-session"'), false, 'the plain address serves no session')
    // The tab holds an older live session: the code wins, and the old one is not used.
    const { session: older, store } = await liveStore(board)
    const page = await runServedPageInOrigin(html, docked, new Map([[origin, store]]))
    const poll = await page.firstBoardPoll
    assert.equal(poll.status, 200)
    assert.notEqual(poll.tokenSent, older, 'the page polls with the traded session, not the stored one')
    assert.equal(store.get('agent_board_session'), poll.tokenSent, 'the traded session is the tab\'s session now')
    assert.deepEqual(page.fetched().slice(0, 3), ['/api/redeem', '/api/approvals/pair', '/api/board'], 'trade, then pair, then poll')
    // The key pairs, and with the traded session.
    const pairing = page.answers().find(one => one.path === '/api/approvals/pair')
    assert.deepEqual(pairing, { path: '/api/approvals/pair', status: 200, token: poll.tokenSent }, 'the key pairs with the traded session')
    assert.equal(await isLockedDown(board), false, 'one use of the key')
    assert.equal(page.currentPath(), '/?dock=1', 'the code and key leave the address')

    // A reload: no hash, so no trade and no pairing; the tab's session still polls.
    const reload = await runServedPageInOrigin(html, `${origin}/?dock=1`, new Map([[origin, store]]))
    assert.equal((await reload.firstBoardPoll).status, 200)
    assert.equal(reload.fetched().includes('/api/redeem'), false)
    assert.equal(reload.fetched().includes('/api/approvals/pair'), false)

    // Past 16 live keys the board opens with no key: the code alone, traded once, and approvals stay as they were.
    for (let index = 0; index < 15; index += 1) await board.call('/api/open', { asApp: true })
    assert.equal((await board.call('/api/open', { asApp: true })).status, 200)
    const plain = openParts(board.opened.at(-1))
    assert.match(board.opened.at(-1), /\/#o=[\w-]+$/, `no key: ${board.opened.at(-1)}`)
    const plainPage = await runServedPageInOrigin(html, board.opened.at(-1), new Map([[origin, new Map()]]))
    assert.equal((await plainPage.firstBoardPoll).status, 200)
    assert.equal(plainPage.fetched().includes('/api/approvals/pair'), false, 'nothing to pair')
    assert.equal((await redeem(origin, plain.code)).status, 403)
    assert.equal(await isLockedDown(board), false, 'a second use of a code with no key leaves approvals on')
  } catch (error) {
    failed = true
    throw error
  } finally {
    try { await board.close() } catch (cleanupError) { if (!failed) throw cleanupError }
  }
})

test('a page whose code is refused or whose redeem fails ends on the session-lost screen, pairs nothing and does not poll', { timeout: 30_000 }, async () => {
  const board = await startDirectBoard()
  let failed = false
  try {
    const html = await (await fetch(new URL('/', board.origin))).text()
    // Refused: a code the board never made, in a tab that holds a live session.
    const refused = await liveStore(board)
    const unknown = `${board.origin}/#o=${'x'.repeat(32)}&k=${'y'.repeat(32)}`
    const page = await runServedPageInOrigin(html, unknown, new Map([[board.origin, refused.store]]))
    // A page shown again from the cache while the trade is under way waits for it. No timer runs, so the
    // refusal itself, not the trade's limit, ends the page.
    page.fireWindow('pageshow', { persisted: true })
    await waitUntil(() => page.mainText().includes(EN.serveSessionLost), `a refused code: ${page.mainText()}`)
    assert.deepEqual(page.answers().map(one => [one.path, one.status]), [['/api/redeem', 403]], 'the refusal arrived')
    for (let round = 0; round < 5; round += 1) { page.runTimers(); await delay(20) }
    assertSessionLostScreen(page, refused.store, 'a refused code')
    assert.deepEqual(page.fetched(), ['/api/redeem'], 'one trade, then nothing: no pair, no poll, no second try')
    assert.equal(page.currentPath(), '/', 'the code leaves the address')
    assert.equal(await isLockedDown(board), false, 'an unknown code changes nothing')

    // No answer: the board is gone. The same screen, and nothing more is tried.
    const gone = await new Promise(done => { const one = createNetServer().listen(0, '127.0.0.1', () => { const { port } = one.address(); one.close(() => done(port)) }) })
    const goneOrigin = `http://127.0.0.1:${gone}`
    const lost = await liveStore(board)
    const away = await runServedPageInOrigin(html, `${goneOrigin}/#o=${'z'.repeat(32)}`, new Map([[goneOrigin, lost.store]]))
    await waitUntil(() => away.mainText().includes(EN.serveSessionLost), `no answer: ${away.mainText()}`)
    for (let round = 0; round < 5; round += 1) { away.runTimers(); await delay(20) }
    assertSessionLostScreen(away, lost.store, 'no answer')
    assert.deepEqual(away.fetched(), ['/api/redeem'], 'no answer: no pair, no poll, no retry')

    // A board that takes the trade and does not answer in time: the page gives up when its limit passes, on the
    // same screen, and nothing more is tried; the session the board sends after that is not taken.
    const heldAnswers = []
    const silent = createHttpServer((req, res) => { req.resume(); heldAnswers.push(res) })
    await new Promise(done => silent.listen(0, '127.0.0.1', done))
    const silentOrigin = `http://127.0.0.1:${silent.address().port}`
    try {
      const held = await liveStore(board)
      const stuck = await runServedPageInOrigin(html, `${silentOrigin}/#o=${'s'.repeat(32)}&k=${'t'.repeat(32)}`, new Map([[silentOrigin, held.store]]))
      await waitUntil(() => stuck.fetched().length === 1, 'the trade is sent')
      await delay(100)
      assert.equal(stuck.mainText().includes(EN.serveSessionLost), false, 'still waiting for its answer')
      // Its limit is ten seconds, set before the trade starts (a limit read too early would be no wait at all).
      assert.ok(stuck.delays().includes(10_000), `the trade's limit: ${JSON.stringify(stuck.delays())}`)
      assert.equal(stuck.delays().some(ms => ms === undefined || ms === 0), false, `no timer without a wait: ${JSON.stringify(stuck.delays())}`)
      // The page's limit passes.
      await waitUntil(() => { stuck.runTimers(); return stuck.mainText().includes(EN.serveSessionLost) }, `an answer that never comes: ${stuck.mainText()}`)
      for (let round = 0; round < 5; round += 1) { stuck.runTimers(); await delay(20) }
      assertSessionLostScreen(stuck, held.store, 'an answer that never comes')
      assert.deepEqual(stuck.fetched(), ['/api/redeem'], 'an answer that never comes: no pair, no poll, no retry')
      // The late answer: a good session, after the limit.
      assert.equal(heldAnswers.length, 1)
      heldAnswers[0].writeHead(200, { 'content-type': 'application/json' })
      heldAnswers[0].end(JSON.stringify({ session: 'late'.repeat(8) }))
      await waitUntil(() => stuck.answers().length === 1, 'the late answer reaches the page')
      await delay(50)
      for (let round = 0; round < 5; round += 1) { stuck.runTimers(); await delay(20) }
      assertSessionLostScreen(stuck, held.store, 'a late answer')
      assert.deepEqual(stuck.fetched(), ['/api/redeem'], 'a late answer: no pair, no poll')
    } finally {
      silent.closeAllConnections()
      await new Promise(done => silent.close(done))
    }

    // A board that moved to a newer one: the moved line, and nothing more.
    const moving = await startDirectBoard()
    try {
      await moving.call('/api/open', { asApp: true })
      assert.equal((await moving.call('/api/board', undefined, { 'x-board-page': 'p-tab', 'x-board-visible': '1' })).status, 200)
      assert.equal((await moving.call('/api/close', { moved: true })).status, 200)
      const movedPage = await runServedPageInOrigin(html, moving.opened[0], new Map([[moving.origin, new Map()]]))
      await waitUntil(() => movedPage.mainText().includes(EN.serveMoved), `a moved board: ${movedPage.mainText()}`)
      assert.deepEqual(movedPage.fetched(), ['/api/redeem'], 'a moved board: no pair, no poll')
    } finally {
      await moving.close().catch(() => {})
    }
  } catch (error) {
    failed = true
    throw error
  } finally {
    try { await board.close() } catch (cleanupError) { if (!failed) throw cleanupError }
  }
})

test('until its code is traded, a page shown again, a tab coming back and a press send nothing; the new session then carries the press and the first poll, and a refusal sends neither', { timeout: 30_000 }, async () => {
  const board = await startDirectBoard()
  // A board that keeps each trade until the test answers it, and answers every other call with a note.
  const held = []
  const holding = createHttpServer((req, res) => {
    req.resume()
    if (req.url === '/api/redeem') { held.push(res); return }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ note: 'synthetic' }))
  })
  let failed = false
  try {
    await new Promise(done => holding.listen(0, '127.0.0.1', done))
    const origin = `http://127.0.0.1:${holding.address().port}`
    const served = await (await fetch(new URL('/', board.origin))).text()
    // The runner keeps no listeners for the document and runs every timer whatever its delay. So, for this page: a
    // window event fires its visibilitychange listeners, and no timer of 10 s or more ever runs in this test. 10 s is
    // the trade's limit, REDEEM_MS in the page script (hooks/serve.ts).
    assert.equal(served.split("'use strict';").length, 2, 'one place to add them')
    const html = served.replace("'use strict';", `'use strict';
      var tabListeners = [];
      document.addEventListener = function (type, fn) { if (type === 'visibilitychange') tabListeners.push(fn); };
      window.addEventListener('test-tab-back', function () { tabListeners.forEach(function (fn) { fn(); }); });
      var runnerTimeout = setTimeout;
      setTimeout = function (fn, ms) { return ms >= 10000 ? 0 : runnerTimeout(fn, ms); };`)
    // A window opened with a code: a switch in Settings is pressed before the trade is answered, then the page is shown
    // again from the cache and the tab comes back.
    const startTrade = async () => {
      const store = new Map()
      const page = await runServedPageInOrigin(html, `${origin}/#o=${'c'.repeat(32)}`, new Map([[origin, store]]))
      await waitUntil(() => held.length === 1, 'the trade reaches the board')
      page.press('settings-version-check-toggle')
      for (const [label, wake] of [['shown again', () => page.fireWindow('pageshow', { persisted: true })], ['tab back', () => page.fireWindow('test-tab-back')]]) {
        wake()
        for (let round = 0; round < 5; round += 1) { page.runTimers(); await delay(20) }
        assert.equal(page.mainText().includes(EN.serveSessionLost), false, `${label}: still waiting, not lost`)
        assert.deepEqual(page.fetched(), ['/api/redeem'], `${label}: only the trade is sent while it waits`)
      }
      return { page, store, answer: held.shift() }
    }

    const given = await startTrade()
    const session = 'n'.repeat(32)
    given.answer.writeHead(200, { 'content-type': 'application/json' })
    given.answer.end(JSON.stringify({ session }))
    await waitUntil(() => given.page.answers().length === 3, 'the trade, the press and the first poll are answered')
    assert.deepEqual(given.page.answers().map(one => [one.path, one.token]).sort(), [['/api/board', session], ['/api/redeem', ''], ['/api/version-check/switch', session]], 'the press and the poll carry the new session')
    assert.equal(given.store.get('agent_board_session'), session)

    const refused = await startTrade()
    refused.answer.writeHead(403, { 'content-type': 'application/json' })
    refused.answer.end('{}')
    await waitUntil(() => refused.page.mainText().includes(EN.serveSessionLost), 'a refused trade ends the page')
    for (let round = 0; round < 5; round += 1) { refused.page.runTimers(); await delay(20) }
    assertSessionLostScreen(refused.page, refused.store, 'a refused trade')
    assert.deepEqual(refused.page.fetched(), ['/api/redeem'], 'the press is never sent')
  } catch (error) {
    failed = true
    throw error
  } finally {
    holding.closeAllConnections()
    await new Promise(done => holding.close(done))
    try { await board.close() } catch (cleanupError) { if (!failed) throw cleanupError }
  }
})

test('concurrent, repeated and mixed GET and POST uses of one code give one session', { timeout: 30_000 }, async () => {
  const board = await startDirectBoard()
  const other = await startDirectBoard()
  const third = await startDirectBoard()
  let failed = false
  try {
    // Codes the command printed, with no key: either order, one use, and approvals stay on.
    const first = new URL((await board.call('/api/open-link', {})).body.url)
    const got = await fetch(first)
    assert.equal(got.status, 200)
    sessionFromHtml(await got.text())
    assert.equal((await redeem(board.origin, first.pathname.slice('/open/'.length))).status, 403, 'GET, then POST')
    const second = new URL((await board.call('/api/open-link', {})).body.url)
    const traded = await redeem(board.origin, second.pathname.slice('/open/'.length))
    assert.equal(traded.status, 200, 'POST first')
    assert.equal(typeof (await traded.json()).session, 'string')
    const late = await fetch(second)
    assert.equal(late.status, 403, 'POST, then GET')
    assert.equal((await late.text()).includes('id="page-session"'), false)
    assert.equal(await isLockedDown(board), false)

    // The board's window's code, eight trades at once: one session, and the rest are replays.
    await board.call('/api/open', { asApp: true })
    const { code } = openParts(board.opened.at(-1))
    const answers = await Promise.all(Array.from({ length: 8 }, () => redeem(board.origin, code).then(async res => ({ status: res.status, body: await res.json() }))))
    assert.equal(answers.filter(one => one.status === 200).length, 1, JSON.stringify(answers))
    assert.equal(answers.filter(one => one.status === 403).length, 7)
    assert.equal(answers.filter(one => typeof one.body.session === 'string').length, 1)
    assert.equal(await isLockedDown(board), true, 'a keyed code used again turns approvals off')

    // A keyed code used by GET first, then by the window's POST.
    await other.call('/api/open', { asApp: true })
    const keyed = openParts(other.opened.at(-1))
    const keyedGet = await fetch(keyed.openPath)
    assert.equal(keyedGet.status, 200)
    sessionFromHtml(await keyedGet.text())
    assert.equal((await redeem(other.origin, keyed.code)).status, 403)
    assert.equal(await isLockedDown(other), true, 'GET, then POST of a keyed code turns approvals off')

    // A keyed code used by the window's POST first, then by GET.
    await third.call('/api/open', { asApp: true })
    const posted = openParts(third.opened.at(-1))
    const firstPost = await redeem(third.origin, posted.code)
    assert.equal(firstPost.status, 200)
    assert.equal(typeof (await firstPost.json()).session, 'string')
    assert.equal(await isLockedDown(third), false)
    const thenGet = await fetch(posted.openPath)
    assert.equal(thenGet.status, 403)
    assert.equal((await thenGet.text()).includes('id="page-session"'), false)
    assert.equal(await isLockedDown(third), true, 'POST, then GET of a keyed code turns approvals off')
  } catch (error) {
    failed = true
    throw error
  } finally {
    try { await board.close() } catch (cleanupError) { if (!failed) throw cleanupError }
    try { await other.close() } catch (cleanupError) { if (!failed) throw cleanupError }
    try { await third.close() } catch (cleanupError) { if (!failed) throw cleanupError }
  }
})

test('replaying a keyed code through /api/redeem turns approvals off, and an expired or unknown code only gets a 403', { timeout: 30_000 }, async () => {
  let clock = 1_000_000
  const board = await startDirectBoard()
  const timed = await startDirectBoard({ now: () => clock, openLinkMs: 5_000 })
  const paired = await startDirectBoard()
  let failed = false
  try {
    // Another program read the code and key from the browser's command line and used both first.
    await board.call('/api/open', { asApp: true })
    const { code, key } = openParts(board.opened[0])
    const stolen = await redeem(board.origin, code)
    assert.equal(stolen.status, 200)
    const stranger = (await stolen.json()).session
    const asStranger = (path, body, extra = {}) => fetch(new URL(path, board.origin), { method: 'POST', headers: { 'x-board-token': stranger, 'x-board-page': 'p-stranger', origin: board.origin, 'content-type': 'application/json', ...extra }, body: JSON.stringify(body) })
    const pair = await asStranger('/api/approvals/pair', { key })
    assert.equal(pair.status, 200)
    const { secret } = await pair.json()
    // The person's window trades second: refused, and approvals go off.
    const mine = await redeem(board.origin, code)
    assert.equal(mine.status, 403)
    assert.deepEqual(await mine.json(), {})
    assert.equal(await isLockedDown(board), true, 'the replay locks approvals off')
    assert.equal((await asStranger('/api/approvals/switch', { enabled: false }, { 'x-board-approve': secret })).status, 403, 'the stranger\'s secret no longer works')

    // Expired, unknown and malformed codes: a 403 that changes nothing, even for a keyed code.
    await timed.call('/api/open', { asApp: true })
    const expired = openParts(timed.opened[0])
    clock += 6_000
    for (const [label, one] of [['expired', expired.code], ['unknown', 'u'.repeat(32)], ['too short', 'abc'], ['not a string', 42]]) {
      const res = await redeem(timed.origin, one)
      assert.equal(res.status, 403, label)
      assert.deepEqual(await res.json(), {}, label)
    }
    assert.equal(await isLockedDown(timed), false, 'no lockdown for codes that were never live')

    // The key was used by another page first: the window's trade works, its pairing is the key's second use.
    await paired.call('/api/open', { asApp: true })
    const early = openParts(paired.opened[0])
    const { session: otherSession } = await liveStore(paired)
    const first = await fetch(new URL('/api/approvals/pair', paired.origin), { method: 'POST', headers: { 'x-board-token': otherSession, 'x-board-page': 'p-other', origin: paired.origin, 'content-type': 'application/json' }, body: JSON.stringify({ key: early.key }) })
    assert.equal(first.status, 200)
    const traded = await redeem(paired.origin, early.code)
    assert.equal(traded.status, 200)
    const session = (await traded.json()).session
    const second = await fetch(new URL('/api/approvals/pair', paired.origin), { method: 'POST', headers: { 'x-board-token': session, 'x-board-page': 'p-window', origin: paired.origin, 'content-type': 'application/json' }, body: JSON.stringify({ key: early.key }) })
    assert.equal(second.status, 403)
    assert.equal((await second.json()).note, EN.approvalOff)
    assert.equal(await isLockedDown(paired), true)
  } catch (error) {
    failed = true
    throw error
  } finally {
    for (const one of [board, timed, paired]) { try { await one.close() } catch (cleanupError) { if (!failed) throw cleanupError } }
  }
})

test('a redeem the board refuses for its method, host, origin, content type or a moved board does not use up the code', { timeout: 30_000 }, async () => {
  const board = await startDirectBoard()
  const moving = await startDirectBoard({ openRedeemMs: 1_500 })
  let failed = false
  try {
    await board.call('/api/open', { asApp: true })
    const { origin, code } = openParts(board.opened[0])
    const port = Number(new URL(origin).port)
    // A name rebound to this computer: the Host is not the board's.
    const rebound = await new Promise((done, fail) => {
      const req = httpRequest({ host: '127.0.0.1', port, path: '/api/redeem', method: 'POST', headers: { host: `rebound.example:${port}`, origin: `http://rebound.example:${port}`, 'content-type': 'application/json' } }, res => { res.resume(); done(res.status ?? res.statusCode) })
      req.on('error', fail)
      req.end(JSON.stringify({ code }))
    })
    assert.equal(rebound, 421, 'another Host')
    for (const [label, status, headers, method] of [
      ['GET', 405, { origin }, 'GET'],
      ['no Origin', 403, { 'content-type': 'application/json' }],
      ['another Origin', 403, { origin: 'http://192.0.2.7:8080', 'content-type': 'application/json' }],
      ['text, not JSON', 415, { origin, 'content-type': 'text/plain' }],
      ['a JSON sequence, not JSON', 415, { origin, 'content-type': 'application/json-seq' }],
    ]) {
      const res = await redeem(origin, code, headers, method)
      assert.equal(res.status, status, label)
      await res.arrayBuffer()
    }
    assert.equal(await isLockedDown(board), false, 'no refusal is a use')
    assert.equal((await redeem(origin, code)).status, 200, 'the code still works for the window')

    // A board that moved to a newer one says so, and its code stays unused: the open that waits for it never
    // hears it used. One trade already under way when the board moves, its body still on the way, is refused too.
    const waited = moving.call('/api/open', { asApp: true, waitRedeem: true })
    await waitUntil(() => moving.opened.length === 1, 'the moving board started its window')
    const before = openParts(moving.opened[0])
    const movingPort = Number(new URL(before.origin).port)
    let slowReq = null
    const slow = new Promise((done, fail) => {
      slowReq = httpRequest({ host: '127.0.0.1', port: movingPort, path: '/api/redeem', method: 'POST', headers: { origin: before.origin, 'content-type': 'application/json' } }, res => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', chunk => { text += chunk })
        res.on('end', () => done({ status: res.statusCode, text }))
      })
      slowReq.on('error', fail)
      slowReq.flushHeaders()
    })
    await delay(100)
    // An open tab keeps the moved board answering until it is told.
    assert.equal((await moving.call('/api/board', undefined, { 'x-board-page': 'p-tab', 'x-board-visible': '1' })).status, 200)
    assert.equal((await moving.call('/api/close', { moved: true })).status, 200)
    slowReq.end(JSON.stringify({ code: before.code }))
    const slowAnswer = await slow
    assert.equal(slowAnswer.status, 410, `a trade whose body came after the move: ${slowAnswer.text}`)
    assert.deepEqual(JSON.parse(slowAnswer.text), { moved: true })
    const told = await redeem(before.origin, before.code)
    assert.equal(told.status, 410)
    assert.deepEqual(await told.json(), { moved: true })
    assert.equal((await waited).body.isRedeemed, false, 'the moved board\'s refusals used no code')
  } catch (error) {
    failed = true
    throw error
  } finally {
    try { await board.close() } catch (cleanupError) { if (!failed) throw cleanupError }
    try { await moving.close() } catch {}
  }
})

test('the network page cannot trade the code of the board\'s window, which this computer can still trade', { timeout: 30_000 }, async t => {
  const board = await startDirectBoard()
  let failed = false
  try {
    await board.call('/api/open', { asApp: true })
    const { origin, code } = openParts(board.opened[0])
    const opened = await board.call('/api/lan', {})
    if (opened.status === 200) {
      // The network page's own Host and Origin, so only the side the request came to can refuse it.
      const refused = await redeem(new URL(opened.body.url).origin, code)
      assert.equal(refused.status, 403)
      assert.deepEqual(await refused.json(), {})
    } else {
      // Only the board's own "no network address" answer may leave the listener untested: one that failed to start
      // is refused with the same status and another note.
      assert.equal(opened.status, 409)
      assert.equal(opened.body.note, EN.serveLanNone)
      t.diagnostic('No private network address: the network listener is untested.')
    }
    const traded = await redeem(origin, code)
    assert.equal(traded.status, 200)
    assert.equal(typeof (await traded.json()).session, 'string')
    assert.equal(await isLockedDown(board), false, 'the refusal was no use of the code')
  } catch (error) {
    failed = true
    throw error
  } finally {
    try { await board.close() } catch (cleanupError) { if (!failed) throw cleanupError }
  }
})

test('a redeem body that is not a JSON object gets 400 and uses no code, and application/json is taken with a parameter and in capitals', { timeout: 30_000 }, async () => {
  const board = await startDirectBoard()
  let failed = false
  try {
    await board.call('/api/open', { asApp: true })
    const { origin, code } = openParts(board.opened[0])
    for (const [label, body] of [['not JSON', '{"code":'], ['a JSON array', JSON.stringify([code])]]) {
      const res = await fetch(new URL('/api/redeem', origin), { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body })
      assert.equal(res.status, 400, label)
      assert.deepEqual(await res.json(), {}, label)
    }
    const traded = await redeem(origin, code, { origin, 'content-type': 'application/json; charset=utf-8' })
    assert.equal(traded.status, 200, 'with a parameter')
    assert.equal(typeof (await traded.json()).session, 'string')

    await board.call('/api/open', { asApp: true })
    const next = openParts(board.opened.at(-1))
    const capitals = await redeem(next.origin, next.code, { origin: next.origin, 'content-type': 'Application/JSON' })
    assert.equal(capitals.status, 200, 'in capitals')
    assert.equal(typeof (await capitals.json()).session, 'string')
    assert.equal(await isLockedDown(board), false, 'each code was used once')
  } catch (error) {
    failed = true
    throw error
  } finally {
    try { await board.close() } catch (cleanupError) { if (!failed) throw cleanupError }
  }
})

test('/api/open hears a redeem by POST while it waits, and a redeem after it stopped waiting still loads the page', { timeout: 30_000 }, async () => {
  const waiting = await startDirectBoard({ openRedeemMs: 5_000 })
  const late = await startDirectBoard({ openRedeemMs: 200 })
  let mode = 'fails'
  const failing = await startDirectBoard({
    open: async url => {
      const { origin, code } = openParts(url)
      if (mode === 'loads then fails') await (await redeem(origin, code)).arrayBuffer()
      return false
    },
  })
  let failed = false
  try {
    // The window trades its code while /api/open waits: the answer comes at once.
    const startedAt = Date.now()
    const asked = waiting.call('/api/open', { asApp: true, waitRedeem: true })
    await waitUntil(() => waiting.opened.length === 1, 'the board started its window')
    const { origin, code } = openParts(waiting.opened[0])
    assert.equal((await redeem(origin, code)).status, 200)
    const answer = await asked
    assert.equal(answer.body.isRedeemed, true, 'the open heard the trade')
    assert.ok(Date.now() - startedAt < 4_000, 'without waiting out its limit')

    // The window trades after /api/open stopped waiting: it still gets its page, and the launch is over.
    const missed = await late.call('/api/open', { asApp: true, waitRedeem: true })
    assert.equal(missed.body.isRedeemed, false)
    assert.equal((await late.call('/api/open', { asApp: true, skipIfLaunching: true })).body.isRedeemed, false)
    assert.equal(late.opened.length, 1, 'a launch under way: no second window')
    const lateCode = openParts(late.opened[0])
    assert.equal((await redeem(lateCode.origin, lateCode.code)).status, 200, 'the late window gets its session')
    await late.call('/api/open', { asApp: true, skipIfLaunching: true })
    assert.equal(late.opened.length, 2, 'the window loaded, so the launch is over and a new open starts one')

    // The opener failed first: the code is gone, and a trade of it changes nothing.
    mode = 'fails'
    assert.equal((await failing.call('/api/open', { asApp: true })).body.isOpen, false)
    const dead = openParts(failing.opened[0])
    assert.equal((await redeem(dead.origin, dead.code)).status, 403)
    assert.equal(await isLockedDown(failing), false)
    // The code was traded, then the opener failed: someone else's page has it, and approvals go off.
    mode = 'loads then fails'
    assert.equal((await failing.call('/api/open', { asApp: true })).body.isOpen, false)
    assert.equal(await isLockedDown(failing), true)
  } catch (error) {
    failed = true
    throw error
  } finally {
    for (const one of [waiting, late, failing]) { try { await one.close() } catch (cleanupError) { if (!failed) throw cleanupError } }
  }
})
