import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bundleFromDir } from '../../scripts/bundle-text.mjs'

// Grok Build's Stop hold (#1404): synthetic sessions, the built board script and an in-process stand-in board, for
// tests/grok-stop-hold.test.mjs and tests/grok-stop-hold-faults.test.mjs (two files keep each under its CI time budget). A test
// process may shorten the hold's poll (AGENT_BOARD_GROK_HOLD_POLL_MS): these tests poll every 250 ms unless one asks otherwise.
export const session = 'synthetic-grok-hold-session'

const importTs = async path => {
  const resolver = registerHooks({ resolve(specifier, context, next) {
    try { return next(specifier, context) } catch (error) {
      if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error
      return next(`${specifier}.ts`, context)
    }
  } })
  try { return await import(path) } finally { resolver.deregister() }
}
export const tsMod = {
  ...await importTs('../../scripts/runtime-folder.ts'),
  ...await importTs('../../hooks/hook-messages.ts'),
  ...await importTs('../../hooks/messaging.ts'),
  ...await importTs('../../hooks/queued-store.ts'),
  ...await importTs('../../hooks/hook-safety.ts'),
  ...await importTs('../../scripts/board-messaging.ts'),
  ...await importTs('../../hooks/sha256.ts'),
  ...await importTs('../../scripts/hook-delivery.ts'),
}
export const sleep = ms => new Promise(done => setTimeout(done, ms))
// A stand-in for the shell Grok starts each hook in: it starts the worker with its own stdio and waits for it.
const SHELL = "const c = require('node:child_process').spawn(process.execPath, JSON.parse(process.env.AGENT_BOARD_TEST_ARGV), { stdio: 'inherit', windowsHide: true }); c.on('exit', code => process.exit(code ?? 1))"
// A stand-in Grok that starts the shell stand-in, so the chain Grok → shell → hook worker → board script is real.
// The shell is detached, so it outlives this Grok as Grok's shells do (on Windows a child of a killed node process dies with it otherwise).
// It enters its shell's row itself (`shellPid grokPid start`), from its own spawn, so the row is a record of who started the shell.
const GROK = "const c = require('node:child_process').spawn(process.execPath, ['-e', process.env.AGENT_BOARD_TEST_SHELL], { stdio: 'inherit', windowsHide: true, detached: true }); const t = process.env.AGENT_BOARD_TEST_PROCESS_TABLE; if (t) require('node:fs').appendFileSync(t, c.pid + ' ' + process.pid + ' ' + Date.now() + '\\n'); c.on('exit', code => process.exit(code ?? 1))"
// A process that has ended, for a pid that names nothing alive.
export const endedPid = async () => {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true })
  await new Promise(done => child.once('exit', done))
  return child.pid
}
// A stand-in Grok that lives until the fixture ends.
export const standIn = async f => {
  const grok = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true })
  f.children.add(grok)
  await new Promise(done => grok.once('spawn', done))
  return grok
}
export const killed = async child => {
  child.kill('SIGKILL')
  await new Promise(done => child.exitCode !== null || child.signalCode !== null ? done() : child.once('exit', done))
}

// The built board script, read once for the test file: each fixture writes the same text into its own home (#2402).
const boardScript = bundleFromDir(new URL('../..', import.meta.url))

export const fixture = async fn => {
  const home = mkdtempSync(join(tmpdir(), 'grok-hold-'))
  const servers = [], children = new Set()
  try {
    const root = join(home, '.agent-board')
    const script = join(root, 'agent-board.mjs')
    mkdirSync(root, { recursive: true })
    writeFileSync(script, boardScript)
    const progress = join(root, 'progress.md')
    writeFileSync(progress, '')
    const env = {
      ...process.env, HOME: home, USERPROFILE: home, LANG: 'en', CI: '1', NO_COLOR: '1', AGENT_BOARD_SETUP_COMMAND: '',
      XDG_RUNTIME_DIR: join(home, 'runtime'), LOCALAPPDATA: join(home, 'AppData', 'Local'), APPDATA: join(home, 'AppData', 'Roaming'),
      GROK_HOME: join(home, '.grok'), AGENT_BOARD_TEST_PID: String(process.pid), AGENT_BOARD_GROK_HOLD_POLL_MS: '250',
      // The process rows the hold reads for its shell and that shell's parent: lines of `pid ppid startMs` this fixture writes, so
      // no test pays the system read; a test that sets it to '' gets the real one.
      AGENT_BOARD_TEST_PROCESS_TABLE: join(home, 'process-table.txt'),
    }
    writeFileSync(env.AGENT_BOARD_TEST_PROCESS_TABLE, '')
    const addProcess = (pid, ppid, started = Date.now()) => appendFileSync(env.AGENT_BOARD_TEST_PROCESS_TABLE, `${pid} ${ppid} ${started}\n`)
    // With no shell stand-in, this test process stands in for Grok and for the shell Grok runs the hook in, so its row names
    // itself as its parent: a run straight to the board script names it as the shell, as the hook worker started from here does.
    addProcess(process.pid, process.pid)
    // Grok's list of open windows, as Grok writes it (live): by default this test process stands in for Grok; one entry per
    // pid given, none for null.
    let windows = []
    const writeWindows = () => {
      mkdirSync(env.GROK_HOME, { recursive: true })
      writeFileSync(join(env.GROK_HOME, 'active_sessions.json'), JSON.stringify(windows.map(pid => ({ session_id: session, pid, cwd: home, opened_at: new Date().toISOString() }))))
    }
    const openWindow = (...pids) => {
      windows = pids.length === 0 ? [process.pid] : pids.filter(pid => pid !== null)
      writeWindows()
    }
    // One more window on the list, the others kept.
    const addWindow = pid => { windows = [...windows, pid]; writeWindows() }
    openWindow()
    // Waits until a stand-in Grok has entered the row of the shell it started, and returns that shell's pid.
    const shellOf = async grok => {
      const until = Date.now() + 10000
      for (;;) {
        const row = readFileSync(env.AGENT_BOARD_TEST_PROCESS_TABLE, 'utf8').split(/\r?\n/).map(line => line.trim().split(/\s+/).map(Number)).find(([pid, ppid]) => ppid === grok.pid && pid !== grok.pid)
        if (row) return row[0]
        if (Date.now() > until) throw new Error('the stand-in Grok never entered its shell')
        await sleep(20)
      }
    }
    // The file a gated worker waits for before it runs the board script (F5): lets a test end a Grok before the gate runs.
    const goFile = join(home, 'go')
    const go = () => writeFileSync(goFile, '')
    const directory = tsMod.defaultMessagesDirectory(progress, home, env, process.platform)
    const ownerHash = tsMod.sha256(`grok:${session}`)
    const input = fields => JSON.stringify({ sessionId: session, hook_event_name: 'Stop', reason: 'end_turn', stopHookActive: false, lastAssistantMessage: 'Blue or green?', cwd: home, ...fields })
    const boardArgs = event => ['--home', home, '--data-dir', root, '--progress-file', progress, '--agent', 'grok', '--agent-status',
      '--state', event === 'UserPromptSubmit' ? 'working' : 'waiting', ...(event === 'StopHold' ? ['--event', 'StopHold'] : [])]
    // The hold as setup installs it (#1886): the hook worker in front of the board script, which writes the block to Grok and
    // only then accepts it. `preload` is CommonJS code run first in the worker (`isWorker`) and the board script (`isScript`).
    const hooked = join(root, 'hooked-board.mjs'), worker = join(root, 'agent-board-hook.mjs'), preloadFile = join(home, 'hook-preload.cjs')
    const workerArgs = (event, deadline, preload, gated) => {
      if (!existsSync(worker)) {
        writeFileSync(hooked, `globalThis.AGENT_BOARD = ${JSON.stringify({ hookVersion: tsMod.HOOK_VERSION, path: progress, codexRoot: root, lang: 'en' })}
${readFileSync(script, 'utf8')}`)
        writeFileSync(worker, tsMod.hookWorker(home, hooked, 'const isBoardRequest = () => false; const isDeliveryRequest = () => false;', root))
      }
      writeFileSync(preloadFile, `const path = require('node:path'), fs = require('node:fs')
const same = (a, b) => typeof a === 'string' && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
const isWorker = same(process.argv[1], ${JSON.stringify(worker)})
const isScript = same(process.argv[1], ${JSON.stringify(hooked)}) && !process.argv.includes('--mailbox')
${preload}
${gated ? `if (isScript) { const wait = new Int32Array(new SharedArrayBuffer(4)); while (!fs.existsSync(${JSON.stringify(goFile)})) Atomics.wait(wait, 0, 0, 20) }` : ''}
`)
      return [worker, '--hook-version', String(tsMod.HOOK_VERSION), '--hook-event', event, '--hook-deadline', String(deadline), ...boardArgs(event)]
    }
    // `how`: { worker: true } runs it through the hook worker; { shell: true } also starts the worker from a stand-in for the
    // shell Grok runs each hook in, which the test can kill (`child`), and enters that shell's row under `shellParent` (this test
    // process unless given) with its start (`shellStarted`), or no row with `row: false`; { grok: true } starts the shell from a
    // stand-in Grok (`child`), which enters its shell's row itself and which it adds to the session's window list unless `listed: false` (a headless Grok); `gated: true` makes the board script wait for `f.go()`. A run straight to the board script names this test
    // process as its shell, unless `extraEnv` names another (or '' for none, as a worker older than #1404 does).
    const run = (event, fields = {}, deadlineMs = 6000, extraEnv = {}, how = {}) => {
      const isWorker = how.worker === true || how.shell === true || how.grok === true
      // The exact deadline the hold is given, which a test measures against (the returned promise carries it).
      const deadline = Date.now() + deadlineMs
      const argv = isWorker ? workerArgs(event, deadline, how.preload ?? '', how.gated === true)
        : [script, ...boardArgs(event), '--hook-deadline', String(deadline)]
      const options = [extraEnv.NODE_OPTIONS ?? process.env.NODE_OPTIONS ?? '', isWorker ? `--require ${JSON.stringify(preloadFile)}` : ''].join(' ').trim()
      const runEnv = { ...env, ...(isWorker ? {} : { AGENT_BOARD_HOOK_PARENT: String(process.pid) }), ...extraEnv, ...(options === '' ? {} : { NODE_OPTIONS: options }), AGENT_BOARD_TEST_ARGV: JSON.stringify(argv), AGENT_BOARD_TEST_SHELL: SHELL }
      const top = how.grok === true ? ['-e', GROK] : how.shell === true ? ['-e', SHELL] : argv
      const child = spawn(process.execPath, top, { cwd: home, env: runEnv, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
      children.add(child)
      // Written before the started process has loaded, so the hold, three processes further down, reads it.
      if (how.shell === true && how.row !== false) addProcess(child.pid, how.shellParent ?? process.pid, how.shellStarted)
      if (how.grok === true) {
        // The stand-in Grok's own row; its shell's row is entered by the stand-in itself. Real rows (a table named '') are the system's.
        if (runEnv.AGENT_BOARD_TEST_PROCESS_TABLE === env.AGENT_BOARD_TEST_PROCESS_TABLE) addProcess(child.pid, process.pid)
        if (how.listed !== false) addWindow(child.pid)
      }
      const done = new Promise((resolve, reject) => {
        let stdout = '', stderr = ''
        child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8')
        child.stdout.on('data', d => { stdout += d }); child.stderr.on('data', d => { stderr += d })
        child.on('error', reject)
        child.on('close', (status, signal) => { children.delete(child); resolve({ status, signal, stdout, stderr }) })
      })
      child.stdin.end(input({ ...(event === 'UserPromptSubmit' ? { hook_event_name: 'UserPromptSubmit', prompt: 'synthetic' } : {}), ...fields }))
      return Object.assign(done, { child, deadline })
    }
    const writeWaitingBlock = () => writeFileSync(progress, [
      '## Synthetic',
      `<!-- auto session=${ownerHash.slice(0, 8)} agent=grok source=grok-local owner=${ownerHash} state=waiting updated=${new Date().toISOString()} resume=${session} -->`,
      '### Synthetic grok question', '- [?] Blue or green?', `<!-- /auto session=${ownerHash.slice(0, 8)} -->`, '',
    ].join('\n'))
    const startBoard = async (opts = {}) => {
      const token = `synth-token-${servers.length}`
      let store = tsMod.enrollMailbox(opts.store ?? { messages: [] }, 'grok', session, 'CLI', Date.now(), 43_200_000)
      const calls = [], requests = [], log = [], looking = []
      let busy = Promise.resolve()
      const handle = async (req, res, text, gone) => {
        const action = req.url.slice('/api/messages/'.length)
        try {
          const body = JSON.parse(text || '{}')
          calls.push(action)
          // `ref`: the name the hook gave its claim; `before` and `after`: each message's status either side of the act; `gave`:
          // the id of the message the act handed out (null for none); `changed`: whether the act changed any message.
          const entry = { action, askedAt: Date.now(), actedAt: null, repliedAt: null, askerGone: null, ref: body.ref ?? null, before: null, after: null, gave: null, changed: null }
          log.push(entry)
          const override = await opts.onAction?.(action, body)
          if (override) { res.writeHead(override.status, { 'content-type': 'application/json' }); return res.end(JSON.stringify(override.body)) }
          // A test's function run inside the board's handling of the next look at the mailbox (F6).
          if (action === 'mailbox-turn') await looking.shift()?.()
          // A busy board: the act itself comes this many ms after the request is taken up (F4).
          const slow = opts.actDelay?.(action) ?? 0
          if (slow > 0) await new Promise(done => setTimeout(done, slow))
          const statuses = () => Object.fromEntries(store.messages.map(one => [one.id, one.status]))
          const stored = JSON.stringify(store.messages)
          entry.before = statuses()
          const out = tsMod.mailboxAction(store, action, body, Date.now())
          store = out.state
          entry.actedAt = Date.now()
          entry.after = statuses()
          entry.changed = JSON.stringify(store.messages) !== stored
          entry.gave = out.result?.message?.id ?? null
          // Runs after the board acted and before it answers: where a hook can be killed with the board's change made. A test may
          // return a promise, and the reply waits for it.
          await opts.beforeReply?.(action, out.result)
          // A board slow to answer: the change is made, and the reply comes this many ms later.
          const late = opts.replyDelay?.(action, out.result) ?? 0
          if (late > 0) await new Promise(done => setTimeout(done, late))
          entry.repliedAt = Date.now()
          entry.askerGone = gone() || res.socket?.destroyed === true
          res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(out.result))
        } catch (error) { try { res.writeHead(409, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: error.message })) } catch {} }
      }
      const server = createServer((req, res) => {
        requests.push({ path: req.url, at: Date.now() })
        if (req.headers['x-board-token'] !== token) { res.writeHead(403); return res.end('{}') }
        if (!req.url?.startsWith('/api/messages/')) { res.writeHead(404); return res.end('{}') }
        let text = '', gone = false
        req.socket.on('close', () => { gone = true })
        req.on('data', chunk => { text += chunk })
        req.on('end', () => {
          // `serial`: one request at a time, in the order they came.
          if (opts.serial === true) busy = busy.then(() => handle(req, res, text, () => gone))
          else handle(req, res, text, () => gone)
        })
      })
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
      servers.push(server)
      let isStopped = false
      // The store as the real board keeps it, in messages.json: a hook that finds no live lock reads it from there.
      const storeFile = join(directory, 'messages.json')
      const save = () => {
        mkdirSync(directory, { recursive: true })
        writeFileSync(storeFile, JSON.stringify({ version: 2, ...tsMod.storedMessageState(tsMod.pruneMessages(store, Date.now())) }))
      }
      const point = () => {
        mkdirSync(directory, { recursive: true })
        writeFileSync(join(directory, 'server.lock'), String(process.pid))
        writeFileSync(join(directory, 'server.owner'), JSON.stringify({ pid: process.pid, url: `http://127.0.0.1:${server.address().port}/?t=${token}` }))
      }
      point()
      // F2: the board stops: its server closes and its lock and owner files go; the store stays for `queue` and the next board.
      const stop = async () => {
        await new Promise(resolve => { server.close(resolve); server.closeAllConnections?.() })
        rmSync(join(directory, 'server.lock'), { force: true })
        rmSync(join(directory, 'server.owner'), { force: true })
        isStopped = true
        save()
      }
      // F6: runs `fn` inside the board's handling of the next `mailbox-turn`; resolves once it has run.
      const atLook = fn => new Promise(resolve => { looking.push(async () => { await fn(); resolve() }) })
      return {
        point, calls, requests, log, stop, atLook,
        get store() { return store },
        set store(next) { store = next },
        queue: (id, text = 'Blue please') => {
          const target = store.mailboxes.find(one => one.agent === 'grok' && one.session === session)
          store = tsMod.queueMessage(store, { id, target: target.id, turn: 'session', text }, 'board', target, Date.now()).state
          if (isStopped) save()
        },
        storeFile,
        // The store the next board starts from: what the stopped board left in messages.json.
        saved: () => tsMod.parseMessageStore(readFileSync(storeFile, 'utf8'), Date.now()),
        one: id => store.messages.find(message => message.id === id),
      }
    }
    await fn({ home, root, script, progress, directory, env, ownerHash, run, writeWaitingBlock, startBoard, input, openWindow, addWindow, shellOf, go, children, addProcess })
  } finally {
    for (const child of children) { try { child.kill('SIGKILL') } catch {} }
    for (const server of servers) { try { await new Promise(resolve => { server.close(resolve); server.closeAllConnections?.() }) } catch {} }
    try { rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }) } catch {}
  }
}
// The env for f.run that makes removing one file fail in the board script (tests/helpers/unlink-fails.mjs).
export const unlinkFails = file => ({
  NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import="${new URL('./unlink-fails.mjs', import.meta.url).href}"`.trim(),
  AGENT_BOARD_TEST_UNLINK_FAILS: file,
})
// The env for f.run that logs the hold's reads of Grok's window list, the board's lock and the row (tests/helpers/read-log.mjs).
export const readLog = f => ({
  NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import="${new URL('./read-log.mjs', import.meta.url).href}"`.trim(),
  AGENT_BOARD_TEST_READ_LOG: join(f.home, 'reads.log'),
  AGENT_BOARD_TEST_READ_ROW: f.progress,
})
// Every logged read, in order: `at` (before the read), the process, which file (list, lock or row) and `ok` or the error code.
export const reads = f => {
  const file = join(f.home, 'reads.log')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => { const [at, pid, kind, result] = line.split(' '); return { at: Number(at), pid: Number(pid), kind, result } })
}
// The hold's polls after its gate: a poll starts at its read of the window list, and the gate's own is the first, so it is left out.
// A poll holds its start (`at`) and its first read of each file (`list`, `lock`, `row`: `ok` or the error code; undefined while not read).
export const polls = f => {
  const found = []
  let lists = 0
  for (const one of reads(f)) {
    if (one.kind === 'list') { lists++; if (lists > 1) found.push({ at: one.at }) }
    const current = lists > 1 ? found[found.length - 1] : undefined
    if (current !== undefined && current[one.kind] === undefined) current[one.kind] = one.result
  }
  return found
}
// A poll that has read all three files.
export const isFull = poll => poll.list !== undefined && poll.lock !== undefined && poll.row !== undefined
// Waits until `test(polls)` holds for the hold's polls so far.
export const untilPolls = async (f, test, timeout = 10000) => {
  const until = Date.now() + timeout
  while (!test(polls(f))) {
    if (Date.now() > until) throw new Error(`the hold's reads never showed it: ${JSON.stringify(polls(f))}`)
    await sleep(20)
  }
}
// One diagnostic line for a test that changes something between two polls: how long each step took, from the start it waits on
// (a poll's or a look's) to its change being in place, and how far apart the hold's polls began. CI data for its poll (#2402).
export const stepTimes = (t, f, steps) => {
  const at = polls(f).map(one => one.at)
  const gaps = at.slice(1).map((one, i) => one - at[i])
  t.diagnostic(`between polls: steps ${steps.map(([from, done]) => done - from).join(', ')} ms; polls ${Math.min(...gaps)}-${Math.max(...gaps)} ms apart`)
}
export const claimsFile = f => join(f.root, 'grok-acks', `${f.ownerHash}.json`)
// The hook log the installed hook worker writes (only fixed codes).
export const hookLog = f => existsSync(join(f.root, 'hook-errors.log')) ? readFileSync(join(f.root, 'hook-errors.log'), 'utf8') : ''
// How many times the board was asked for the session's next message.
export const looks = board => board.calls.filter(one => one === 'mailbox-turn').length
export const savedClaims = f => existsSync(claimsFile(f)) ? JSON.parse(readFileSync(claimsFile(f), 'utf8')).claims : []
// Waits until a hold has looked at the mailbox twice more (`more` times in all, for several holds): it is waiting, with
// nothing claimed.
export const holding = async (board, timeout = 6000, more = 2) => {
  const count = () => board.calls.filter(one => one === 'mailbox-turn').length
  const start = count(), until = Date.now() + timeout
  while (count() < start + more) {
    if (Date.now() > until) throw new Error('the hold never waited')
    await sleep(50)
  }
}
