import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { runInNewContext } from 'node:vm'
import { pause as delay } from './wait.mjs'
import { BROWSER_LOAD } from './open-code.mjs'

// Shared by tests/page-one-use-open.test.mjs (the link a board opens with) and tests/page-hand-over.test.mjs (the link
// an older board hands to its waiting tab): a board started in a home of its own, and its page run as a browser would.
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
// fail. So every call in a test file that uses this kit, the stand-in servers' too, has a connection of its own.
const pooledFetch = globalThis.fetch
globalThis.fetch = (address, init = {}) => pooledFetch(address, { ...init, headers: { ...Object.fromEntries(new Headers(init.headers)), connection: 'close' } })

const { BOARD_SCRIPT } = await import('../../hooks/board-script.ts')
const { parseProgress } = await import('../../hooks/parse.ts')
export const { EN } = await import('../../hooks/strings-en.ts')
const { buildView } = await import('../../hooks/view.ts')
export const { sealLink, startServer } = await import('../../scripts/board-serve.ts')
const { addressFileName, addressKey } = await import('../../hooks/receiver.ts')
const { privateRuntimeFolder, writePrivateRuntimeFile } = await import('../../scripts/runtime-folder.ts')

const MACHINE_ENV_KEYS = ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SystemDrive', 'windir', 'ComSpec']
export const OPEN_LINK_RE = /http:\/\/127\.0\.0\.1:\d+\/open\/[\w-]+/
export const TTY_SHIM = 'process.stdout.isTTY = true; process.stdin.isTTY = true; process.stdin.setRawMode = () => process.stdin;\n'

export const isolatedEnv = (root, run, extra = {}) => {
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
export const patchedBoardScript = ({ progress, openResult, openLog, envSetup, redeem = false, openRedeemMs = redeem ? 5000 : 200, openLinkTimeoutMs }) => {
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

export const findRecords = run => {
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

export const removeDir = async dir => {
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

export const closeRuntimeServers = async run => {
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

export const runCli = (script, args, env, timeout = 30_000) =>
  new Promise((resolve, reject) => {
    execFile(process.execPath, [script, ...args], { env, encoding: 'utf8', timeout, windowsHide: true }, (error, stdout, stderr) => {
      if (error && typeof error.code !== 'number') return reject(error)
      resolve({ status: error ? error.code : 0, stdout, stderr })
    })
  })

export const withCliFixture = async ({ openResult = true, recordOpen = false, redeem = false, openRedeemMs, openLinkTimeoutMs, extraEnv = {} } = {}, runTest) => {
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

export const writeAddressFile = (run, progress, payload) => {
  const runtimeSubdir = process.platform === 'win32' ? join(run, 'agent-board') : run
  const addressFile = join(runtimeSubdir, `agent-board-${createHash('sha256').update(progress).digest('hex').slice(0, 16)}.json`)
  if (process.platform === 'win32') {
    privateRuntimeFolder(runtimeSubdir)
    writePrivateRuntimeFile(addressFile, payload)
  } else {
    writeFileSync(addressFile, payload, { mode: 0o600 })
  }
}

// A moved board's deadline is far off unless the test is about it, so a slow computer never ends the board under a test.
export const startDirectBoard = async ({ now, openLinkMs, open, openRedeemMs = 200, openLinkMax, movedGraceMs = 600_000, boardPath, isOlder = false, routes = [], boardTimes, codex, allowResume } = {}) => {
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

// Runs the page's own script against a fake document. Timers wait until the test runs them, so the
// test drives the page's poll; listeners are kept so the test can press a button.
export const runServedPageInOrigin = async (html, pageUrl, originStores, { throwStorage = false, innerWidth, boardAnswer, answer } = {}) => {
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
export const waitUntil = async (isDone, what, waitMs = 3_000) => {
  for (let looks = 0; looks < waitMs / 20 && !isDone(); looks += 1) await delay(20)
  assert.ok(isDone(), what)
}
