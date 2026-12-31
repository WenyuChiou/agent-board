import { hookRecoverySource } from './hook-recovery.ts'
import { LOCK_RUN_ENV, noteStoppedLock } from './lock-state.ts'
import { EN } from './strings-en.ts'
import { PENDING_LIMIT, queuedNames } from './pending-queue.ts'
import { redactionKit } from './redact.ts'

// Milliseconds internally; Gemini stores milliseconds, the other command hosts seconds.
// Keep the existing per-event host floors until the host descriptors own this table.
export const HOOK_VERSION = 1
// The board's own background turn of a Codex desktop app conversation (#557): the board sets this to 1 for that `codex exec`
// run only, whose SessionEnd ends the run and not the conversation.
export const BACKGROUND_TURN_ENV = 'AGENT_BOARD_BACKGROUND_TURN'
// Codex's daemon has this in the environment of every hook it runs, and a Codex that runs its own session does not (live on
// 0.172.0, #2037): a SessionEnd with it is the daemon unloading a thread, which a background resume may still reach. Only that
// it is there and not empty is kept (the same test the hook read at once makes, scripts/codex-local.ts), never its value.
export const CODEX_DAEMON_ENV = 'CODEX_DAEMON_SHUTDOWN_SOCKET'
// The name the Codex desktop app gives itself in the first record of a conversation's history file (`originator`).
export const CODEX_APP_ORIGINATOR = 'Codex Desktop'
// Replayed lifecycle events read only these: GROK_SESSION_ID for Grok, and the two marks above for Codex.
// Other lifecycle identities come from stdin; configuration and credentials stay out.
export const HOOK_SESSION_ENV: Record<string, string[]> = {
  codex: [BACKGROUND_TURN_ENV, CODEX_DAEMON_ENV],
  grok: ['GROK_SESSION_ID'],
}
// In an installed hook the board script's stdout is the hook worker's buffer, which reaches the agent only when the worker
// writes it. A worker that sets HOOK_ACCEPTS_ENV on the board script accepts a hand-over itself, after that write succeeded
// within its deadline; the script then names the claim it printed on a HOOK_CLAIM stderr line instead of accepting it (#1886).
// A script started without it (an older worker, a direct call) accepts as before, and a worker that reads no such line from
// an older script does nothing more.
export const HOOK_ACCEPTS_ENV = 'AGENT_BOARD_HOOK_ACCEPTS'
export const HOOK_CLAIM = 'AGENT_BOARD_HOOK_CLAIM'
// Grok's Stop hold says why it took nothing, or what it could not save, on a stderr line of its own that starts with HOOK_CODE;
// the worker keeps only a code from this fixed set in the hook log, so no other text from the script reaches it (#1404).
export const HOOK_CODE = 'AGENT_BOARD_HOOK_CODE'
export const GROK_HOLD_CODES = ['GROK_NOT_OWNER', 'GROK_OWNER_UNKNOWN', 'GROK_HOLD_NO_BOARD', 'GROK_MAILBOX_FAILED', 'GROK_ACCEPT_FAILED',
  'BOARD_OLDER', 'ACK_CLAIM_UNSAVED', 'GROK_GONE_GIVEN_BACK', 'GROK_GONE_NOT_GIVEN_BACK'] as const
export type GrokHoldCode = typeof GROK_HOLD_CODES[number]
// Let the worker reap its reporter before an SDK caller applies its outer backstop.
export const HOOK_WORKER_GRACE = 500
// A worker that starts after its host's stop line still reads its input this long, then queues it.
export const HOOK_LATE_INPUT_GRACE = 500
// Keep the trusted Codex definition fixed while the app's wait policy evolves.
export const CODEX_STOP_STATUS = EN.codexStopStatus
// How long a Codex Stop may take when it waits for nothing. The host's own limit adds the 600 s a Codex app's Stop may wait
// for its card's answer (#1840); the hook worker keeps this limit for every Codex Stop that cannot be that wait (canWaitForApp
// below), and for reading any Stop's input, so a board script that hangs is stopped and its event queued within it.
export const CODEX_STOP_TIMEOUT = 10000
export const HOOK_TIMEOUTS: Record<string, { timeout: number; events?: Record<string, number> }> = {
  // The plan hooks fire only on a plan update and take ~240 ms warm, but a cold Windows start can pass 3 s and would drop that update.
  codex: { timeout: 3000, events: { Stop: CODEX_STOP_TIMEOUT + 600000, UserPromptSubmit: 10000, PostToolUse: 10000 } },
  cursor: { timeout: 3000 },
  gemini: { timeout: 5000, events: { AfterTool: 10000 } },
  // StopHold (#1404) keeps a turn that ended on a question open until the person answers: hours, and Grok honours it (live, 3600 s).
  grok: { timeout: 5000, events: { Stop: 10000, StopHold: 14_400_000 } },
  muse: { timeout: 5000, events: { Stop: 10000 } },
  hermes: { timeout: 10000 },
  // StopHold (#2045) is agy's long turn-end hold, hours as Grok's; StopWait, the 30 s hold, stays for a config written before it.
  antigravity: { timeout: 3000, events: { StopWait: 30000, StopHold: 14_400_000 } },
  opencode: { timeout: 3000 },
  openclaw: { timeout: 3000 },
  deepseek: { timeout: 3000 },
}
export const hookTimeout = (agent: string, event = ''): number => {
  const policy = HOOK_TIMEOUTS[agent]
  if (!policy) throw new Error('UNSUPPORTED_AGENT')
  return policy.events?.[event] ?? policy.timeout
}
export const hostHookTimeout = (agent: string, event = ''): number => hookTimeout(agent, event) / (agent === 'gemini' ? 1 : 1000)
export const HOOK_INPUT_TIMEOUT = Math.min(...Object.values(HOOK_TIMEOUTS).map(policy => policy.timeout)) - 1000

// A worker can run seconds past its host's stop, so a kill can leave its temporary log file.
// The worker's own log writes remove stale ones; the bootstrap, which rides on a cmd.exe
// command line, stays without this.
const HOOK_LOG_SWEEP = `    try {
      const folder = path.dirname(file), cutoff = Date.now() - 60000
      for (const name of fs.readdirSync(folder)) {
        if (!/^hook-errors\\.log\\.\\d+\\.tmp$/.test(name)) continue
        // Another writer may remove the same file first.
        try {
          const stale = path.join(folder, name), stat = fs.lstatSync(stale)
          if (stat.isFile() && stat.mtimeMs < cutoff) fs.unlinkSync(stale)
        } catch {}
      }
    } catch {}
`

// Only fixed diagnostic codes reach this file, the board's own refusal code among them, never a
// payload, other stderr text, session id or path.
// Read a bounded tail and replace atomically; a failed log cannot block a host hook.
// `event`, when given, is source for an expression a run evaluates when it logs: the event word that goes between the
// agent and the code, or a falsy value for none (#2392). Left out, the source is byte for byte what it was before: the
// compact hook commands embed it, and they must stay under Windows' command limit and match the released commands.
export const hookLogSource = (home: string, agent: string, sweep = false, event?: string): string => `const fs = require('node:fs'), path = require('node:path')
const hookError = code => {
  let temporary, owned = false
  try {
    const file = path.join(${JSON.stringify(home)}, '.agent-board', 'hook-errors.log')
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    let previous = ''
    try {
      if (!fs.lstatSync(file).isFile()) throw Error('UNSAFE_LOG')
      const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
      try {
        if (!fs.fstatSync(fd).isFile()) throw Error('UNSAFE_LOG')
        const size = fs.fstatSync(fd).size, length = Math.min(size, 65536)
        const bytes = Buffer.alloc(length)
        const count = fs.readSync(fd, bytes, 0, length, size - length)
        previous = bytes.subarray(0, count).toString('utf8')
        if (size > length) previous = previous.slice(previous.indexOf('\\n') + 1)
      } finally { fs.closeSync(fd) }
    } catch (error) { if (error.code !== 'ENOENT') throw error }
    const line = new Date().toISOString() + ' ' + ${JSON.stringify(agent)} + ' ' + ${event === undefined ? '' : `(${event} ? ${event} + ' ' : '') + `}code
    const lines = [...previous.trimEnd().split('\\n').filter(Boolean).slice(-199), line]
    temporary = file + '.' + process.pid + '.tmp'
    const output = fs.openSync(temporary, 'wx', 0o600)
    owned = true
    try { fs.writeFileSync(output, lines.join('\\n') + '\\n') }
    finally { fs.closeSync(output) }
    fs.renameSync(temporary, file)
    owned = false
${sweep ? HOOK_LOG_SWEEP : ''}  } catch { process.stderr.write('AGENT_BOARD_HOOK_LOG_FAILED\\n') }
  finally { if (owned) { try { fs.unlinkSync(temporary) } catch {} } }
}
`

// A small bootstrap also fails open when the owned helper is missing or cannot load.
// Keeping the worker in a file avoids an oversized Windows EncodedCommand.
export const hookBootstrap = (home: string, agent: string): string => `${hookLogSource(home, agent)}
import(require('node:url').pathToFileURL(process.argv[1]).href).catch(() => { hookError('HOOK_WORKER_UNAVAILABLE'); ${['cursor', 'gemini', 'antigravity'].includes(agent) ? "process.stdout.write('{}\\n'); " : ''}process.exitCode = 0 })
`

// SDK callbacks also need a bound: a metadata request may never settle. Check the
// guard after each await so a late response cannot write an expired event.
export const hookGuardSource = (home: string, agent: string): string => `import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
${hookLogSource(home, agent)}
const withHook = async action => {
  let isActive = true, timer
  const deadline = Date.now() + ${hookTimeout(agent) - 1000}
  const current = value => { if (!isActive || Date.now() >= deadline) throw Error('HOOK_TIMEOUT'); return value }
  try {
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(Error('HOOK_TIMEOUT')), ${hookTimeout(agent) - 1000}) })
    const result = await Promise.race([
      Promise.resolve(action(current, deadline)),
      timeout,
    ])
    return current(result)
  } catch (error) { hookError(error?.message === 'HOOK_TIMEOUT' ? 'REPORTER_TIMEOUT' : 'REPORTER_FAILED') }
  finally { isActive = false; clearTimeout(timer) }
}
`

// Late events queue under the board's data folder: the script's own folder unless named (#285).
// Hermes Agent hands every hook the whole conversation (conversation_history on pre_llm_call and post_llm_call),
// which passes the 1 MB limit in a long session. For Hermes only, the worker then keeps reading to the end without
// storing it, keeps the first 1 MB, and takes the few fields it needs from that prefix with a JSON string scan:
// hook_event_name, session_id and cwd at the top, and assistant_response inside extra. Hermes writes them before the
// history, in this order. A string the prefix cuts off is left out (a reply with no closing question), never guessed.
export const HERMES_PREFIX_SOURCE = String.raw`const hermesPrefix = text => {
  const isSpace = c => c === ' ' || c === '\n' || c === '\r' || c === '\t'
  const skipSpace = i => { while (i < text.length && (isSpace(text[i]) || text[i] === ',')) i++; return i }
  // The index after the string that opens at i, or -1 when the text stops inside it.
  const stringEnd = i => {
    for (let j = i + 1; j < text.length; j++) {
      if (text[j] === '\\') j++
      else if (text[j] === '"') return j + 1
    }
    return -1
  }
  // The index after the value at i (a string, object, array or plain word), or -1 when the text stops inside it.
  const skipValue = i => {
    if (text[i] === '"') return stringEnd(i)
    if (text[i] === '{' || text[i] === '[') {
      let depth = 0
      for (let j = i; j < text.length; j++) {
        const c = text[j]
        if (c === '"') { j = stringEnd(j); if (j < 0) return -1; j-- }
        else if (c === '{' || c === '[') depth++
        else if (c === '}' || c === ']') { depth--; if (depth === 0) return j + 1 }
      }
      return -1
    }
    let j = i
    while (j < text.length && !isSpace(text[j]) && text[j] !== ',' && text[j] !== '}' && text[j] !== ']') j++
    return j < text.length ? j : -1
  }
  const members = (from, strings, inner) => {
    const found = {}
    let i = skipSpace(from)
    while (i < text.length && text[i] === '"') {
      const keyEnd = stringEnd(i)
      if (keyEnd < 0) return found
      const key = JSON.parse(text.slice(i, keyEnd))
      i = skipSpace(keyEnd)
      if (text[i] !== ':') return found
      i = skipSpace(i + 1)
      if (key === inner && text[i] === '{') { found[key] = members(i + 1, ['assistant_response']); return found }
      const end = skipValue(i)
      if (end < 0) return found
      if (strings.includes(key) && text[i] === '"') found[key] = JSON.parse(text.slice(i, end))
      i = skipSpace(end)
    }
    return found
  }
  const start = text.search(/\S/)
  if (start < 0 || text[start] !== '{') throw Error('NOT_OBJECT')
  return members(start + 1, ['hook_event_name', 'session_id', 'cwd'], 'extra')
}
`

// The turn log's lines and the one write that appends one (D2, #1396), as source the hook worker carries below. Each line is
// one write on a descriptor opened with the append flag, and each write is read from its own bytes only (#1890;
// turnsOfLog in hooks/hook-messages.ts). A start's write begins with its S, so one cut after any byte still reads as a
// start; it ends with a newline and is 35 bytes. A stop's and an end mark's writes have a newline on each side, so they
// stand apart from a line cut before them, and count once their text is whole. A stop is at most 70 bytes. The write's
// return is checked, since a short one would leave a cut line, and no line over 512 bytes, one sector, is ever built. A
// log that is a link or has a second name is never written through: it is refused before it is opened, and the opened file
// must be the one the folder names, with one name, before the write (codex_788). It uses the worker's fs and randomUUID,
// and the multi-process append test builds it with its own.
export const TURN_LOG_SOURCE = `const turnToken = () => randomUUID().replace(/-/g, '')
const isTurnToken = token => typeof token === 'string' && /^[0-9a-f]{32}$/.test(token)
const startLine = token => {
  if (!isTurnToken(token)) throw Error('INVALID_TOKEN')
  return 'S ' + token + '\\n'
}
const stopLine = (size, at, token) => {
  if (!Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(at) || at < 0 || !isTurnToken(token)) throw Error('INVALID_STOP')
  return '\\nE ' + size + ' ' + at + ' ' + token + '\\n'
}
const endMarkLine = (size, token) => {
  if (!Number.isSafeInteger(size) || size < 0 || !isTurnToken(token)) throw Error('INVALID_STOP')
  return '\\nER ' + size + ' ' + token + '\\n'
}
const appendTurnLine = (file, line) => {
  const bytes = Buffer.from(line, 'latin1')
  if (bytes.length > 512) throw Error('LINE_TOO_LONG')
  let before
  try { before = fs.lstatSync(file, { bigint: true }) } catch (error) { if (error.code !== 'ENOENT') throw error }
  if (before !== undefined && (!before.isFile() || before.nlink !== 1n)) throw Error('TURN_LOG_UNSAFE')
  const fd = fs.openSync(file, 'a', 0o600)
  try {
    const opened = fs.fstatSync(fd, { bigint: true }), named = fs.lstatSync(file, { bigint: true })
    if (!opened.isFile() || !named.isFile() || opened.nlink !== 1n || opened.ino !== named.ino || opened.dev !== named.dev) throw Error('TURN_LOG_UNSAFE')
    if (fs.writeSync(fd, bytes, 0, bytes.length) !== bytes.length) throw Error('SHORT_WRITE')
  } finally { try { fs.closeSync(fd) } catch {} }
}
`

export const hookWorker = (home: string, script: string, boardPromptHelper: string, dataRoot?: string): string => `import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { spawn, spawnSync } = require('node:child_process')
const { randomUUID, createHash } = require('node:crypto')
const { fileURLToPath } = require('node:url')
const { performance } = require('node:perf_hooks')
${boardPromptHelper}
const args = process.argv.slice(2)
const value = name => { const at = args.indexOf(name); return at < 0 ? undefined : args[at + 1] }
const agent = value('--agent')
${HERMES_PREFIX_SOURCE}
const policies = ${JSON.stringify(HOOK_TIMEOUTS)}
const safeAgent = Object.hasOwn(policies, agent) ? agent : 'unknown'
// A wait, hold or deliver-only run names itself on its hook-errors.log lines, so doctor reads its timeout or failure as an
// answer that may not have reached the agent rather than a failed report (#2392). Other runs write no event, as before.
const hookLogEvent = () => args.includes('--deliver-only') ? 'Deliver' : ['StopWait', 'StopHold'].includes(value('--hook-event')) ? value('--hook-event') : undefined
${hookLogSource(home, '__AGENT__', true, 'hookLogEvent()').replace(JSON.stringify('__AGENT__'), 'safeAgent')}
const isReport = args.includes('--codex-report')
// The plan mirror (#922) is read as a decision by Codex and Gemini: it never prints and is never queued.
const isPlan = args.includes('--plan-event')
// A deliver-only run (Codex's connector, #1838) is held to its own deadline like a hold: a copy queued for replay would write the block it leaves to another hook.
const isWait = ['StopWait', 'StopHold'].includes(value('--hook-event')) || args.includes('--deliver-only')
const fail = code => { hookError(code); process.exitCode = isReport ? 1 : 0; if (!isReport && !isPlan && ['cursor', 'gemini', 'antigravity'].includes(agent)) process.stdout.write('{}\\n'); return false }
${hookRecoverySource(home, script, dataRoot)}
// The queue's count, shared with the board script (hooks/pending-queue.ts, #2622).
const queuedNames = ${queuedNames}
// Says that the board script this program started has ended, when it may have left the board's lock behind (hooks/lock-state.ts,
// #2882). lockRun is the word this program gave that script.
const noteStoppedLock = ${noteStoppedLock}
const noteStopped = (result, lockRun) => {
  if (result.pid > 0 && result.status !== 0 && typeof recoveryProgress === 'string' && recoveryProgress !== '') noteStoppedLock(fs, path.resolve(recoveryProgress) + '.agent-board-lock', { pid: result.pid, run: lockRun })
}
// Set once the board script has run, and used once: as soon as the event is saved, before a recovery starts that needs the lock,
// and at the latest when this worker ends.
let endRun
// Antigravity's turn log (#1396, D2; readTurnLog in scripts/board-messaging.ts) is appended to here, before the board script
// starts, so a board script that is slow, or stopped at the deadline and queued, still leaves the line that keeps a wake
// out of the running turn. One line is one write and the log has no lock: a turn start appends the line S token; a Stop
// reads the size of every turn log as its first act, before its input, and later appends the line E size at token, which
// ends the starts that begin before that size, so a start that lands after the read stays open. Each is tried three times,
// a start with a new token each time, a Stop with the one token of that Stop. A start that no try could append is appended
// by the board script, and a Stop that could not append hands it the size it read and its token, which the board script
// appends if the size is no larger than the log. As its last act, after the board script and its output, a Stop's worker
// appends the end mark ER size token with the size and the token of its own Stop line (#1890): the board counts its idle
// wait from it, and without it from the hook's timeout.
${TURN_LOG_SOURCE}
let endTurn
const turnMarks = { SessionStart: 'start', PreInvocation: 'start', Stop: 'stop' }
const turnHash = text => createHash('sha256').update(text).digest('hex')
// The mark this hook writes, from its own arguments, so a Stop knows it is one before it reads its input.
const turnMarkOf = () => {
  const event = value('--event')
  return agent === 'antigravity' && args.includes('--agent-status') && Object.hasOwn(turnMarks, event) ? turnMarks[event] : undefined
}
// The board's messages folder for the progress file this hook reports to, worked out as the board script does.
const turnRoot = () => {
  const progress = value('--progress-file')
  if (typeof progress !== 'string' || progress === '') return undefined
  const boardHome = path.resolve(${JSON.stringify(home)}), runtime = process.env.XDG_RUNTIME_DIR
  const isOwn = dir => { try { const found = fs.lstatSync(dir); return found.isDirectory() && (process.getuid === undefined || found.uid === process.getuid() && (found.mode & 0o077) === 0) } catch { return false } }
  const folder = process.platform === 'win32' ? (runtime ? path.join(runtime, 'agent-board') : path.join(boardHome, '.cache', 'agent-board')) : runtime && isOwn(runtime) ? runtime : path.join(boardHome, '.cache', 'agent-board')
  return path.resolve(folder, 'agent-board-' + turnHash(path.resolve(progress)).slice(0, 16) + '-messages')
}
// A Stop's sizes, read as the worker's first act, before its input is read: the size of every turn log in the folder, since
// the conversation is not known yet, and markTurn keeps its own. Undefined when the folder cannot be read; a log that cannot
// be looked at, or is no plain file, has the size undefined, which is no size.
const readTurnSizes = () => {
  if (turnMarkOf() !== 'stop') return undefined
  try {
    const root = turnRoot()
    if (root === undefined) return undefined
    const sizes = new Map()
    for (const name of fs.readdirSync(root)) {
      if (!name.endsWith('.turns.log')) continue
      try { const found = fs.lstatSync(path.join(root, name)); sizes.set(name, found.isFile() ? found.size : undefined) } catch { sizes.set(name, undefined) }
    }
    return sizes
  } catch { return undefined }
}
const markTurn = (payload, sizes) => {
  const mark = turnMarkOf(), root = turnRoot()
  const session = typeof payload.conversationId === 'string' ? payload.conversationId : payload.session_id ?? payload.sessionId ?? payload.sessionID
  if (mark === undefined || typeof session !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{5,127}$/.test(session) || root === undefined) return undefined
  const name = 'mailbox_' + turnHash('antigravity:' + session).slice(0, 24) + '.turns.log'
  const file = path.join(root, name)
  const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  // Three tries, 10 and 25 ms apart, each with a new token. A short write is a failure; the cut start it left reads as a start.
  const append = makeLine => {
    for (const wait of [10, 25, undefined]) {
      const token = turnToken()
      try { appendTurnLine(file, makeLine(token)); return token } catch (error) {
        if (wait === undefined || error.message === 'TURN_LOG_UNSAFE') return undefined
        pause(wait)
      }
    }
  }
  // Only a board makes this folder, private; one made here would not be, and nothing is appended without it.
  try {
    const found = fs.lstatSync(root)
    if (!found.isDirectory() || found.isSymbolicLink()) return undefined
  } catch { return undefined }
  if (mark === 'start') {
    const token = append(startLine)
    return token === undefined ? undefined : { file, mark, token }
  }
  // A missing own log has the size 0, and any other trouble reading the sizes is no size: nothing is appended, and the board
  // script is told so, since the turn then stays open until the next Stop.
  const size = sizes === undefined ? undefined : sizes.has(name) ? sizes.get(name) : 0
  if (size === undefined) return { file, mark, none: true }
  // This Stop's own token: its line carries it, so does the line the board script appends for it, and so does its end
  // mark. Two workers that read one size are told apart by it, so a mark never counts for the other's line.
  const own = turnToken()
  const isAppended = append(() => stopLine(size, Date.now(), own)) !== undefined
  endTurn = () => append(() => endMarkLine(size, own))
  return isAppended ? { file, mark, token: own } : { file, mark, size, id: own }
}
// Whether this Codex Stop can be a Codex app card's wait (#1840): on Windows, not the board's own background turn, not under
// Codex's daemon, not a Stop a hook already continued, and the app started the session by the first line of its own history
// file. The file must be named for this session, and at most 256 KB of it is read, as the board script reads it (firstPayload
// in scripts/codex-history.ts). Anything else, a file that cannot be read too, keeps the short limit.
const canWaitForApp = payload => {
  if (process.platform !== 'win32' || payload.stop_hook_active !== false || process.env.${BACKGROUND_TURN_ENV} === '1' || process.env.${CODEX_DAEMON_ENV} !== undefined) return false
  const file = payload.transcript_path, session = payload.session_id, time = /^rollout-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-/
  if (typeof file !== 'string' || typeof session !== 'string' || !time.test(path.basename(file)) || path.basename(file).replace(time, '') !== session + '.jsonl') return false
  let fd
  try {
    fd = fs.openSync(file, 'r')
    if (!fs.fstatSync(fd).isFile()) return false
    const bytes = Buffer.alloc(262144)
    let length = 0, end = -1
    while (end < 0 && length < bytes.length) {
      const got = fs.readSync(fd, bytes, length, Math.min(4096, bytes.length - length), length)
      if (got === 0) { end = length; break }
      end = bytes.subarray(0, length + got).indexOf(10, length)
      length += got
    }
    if (end < 0) return false
    const first = JSON.parse(bytes.subarray(0, end).toString('utf8'))
    return first?.type === 'session_meta' && first.payload?.originator === ${JSON.stringify(CODEX_APP_ORIGINATOR)}
  } catch { return false } finally { if (fd !== undefined) try { fs.closeSync(fd) } catch {} }
}
const run = async () => {
  const sizes = readTurnSizes()
  const now = Date.now(), supplied = Number(value('--hook-started'))
  const started = Math.floor(Math.min(performance.timeOrigin, Number.isSafeInteger(supplied) && supplied >= 0 && supplied <= now ? supplied : Infinity))
  if (safeAgent === 'unknown') return fail('UNSUPPORTED_AGENT')
  const required = Number(value('--hook-version'))
  if (!Number.isInteger(required) || required < 1 || required > ${HOOK_VERSION}) return fail('REPORTER_UPGRADE_REQUIRED')
  const fd = fs.openSync(${JSON.stringify(script)}, 'r')
  let prefix
  try { const bytes = Buffer.alloc(1024); prefix = bytes.subarray(0, fs.readSync(fd, bytes, 0, bytes.length, 0)).toString('utf8') }
  finally { fs.closeSync(fd) }
  const installed = Number(/^globalThis\\.AGENT_BOARD = \\{"hookVersion":(\\d+),/.exec(prefix)?.[1] ?? 0)
  if (installed < required) return fail('REPORTER_UPGRADE_REQUIRED')
  const policy = policies[agent]
  const inherited = value('--hook-deadline')
  if (inherited !== undefined && !Number.isSafeInteger(Number(inherited))) return fail('REPORTER_FAILED')
  const hostTimeout = policy.events?.[value('--hook-event')] ?? policy.timeout
  const latest = inherited === undefined ? Infinity : Number(inherited)
  // Codex's Stop starts on the limit of a Stop that waits for nothing; only its input can show that it may wait (below).
  const workTimeout = agent === 'codex' && value('--hook-event') === 'Stop' ? ${CODEX_STOP_TIMEOUT} : hostTimeout
  let deadline = Math.min(started + workTimeout - 1000, latest)
  // Input may arrive until 300 ms before the host's limit, whether the worker starts before or
  // after its deadline: one starting just before it must not give up sooner. A worker that starts
  // even later, after a slow Windows PowerShell start (#241), still reads its input for a short
  // grace and queues the event, unless the host stops it first.
  // A report is never queued, so it waits only until its deadline.
  const budget = isReport || isPlan || isWait ? deadline - Date.now() : Math.max(started + workTimeout - 300 - Date.now(), ${HOOK_LATE_INPUT_GRACE})
  if (budget <= 0) return fail('REPORTER_TIMEOUT')
  let text = '', timer, isCut = false
  process.stdin.setEncoding('utf8')
  try {
    await Promise.race([
      (async () => { for await (const chunk of process.stdin) { if (isCut) continue; text += chunk; if (Buffer.byteLength(text) > 1048576) { if (agent !== 'hermes') throw Error('INPUT_TOO_LARGE'); isCut = true; text = text.slice(0, 1048576) } } })(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(Error('INPUT_TIMEOUT')), budget) }),
    ])
  } catch (error) { process.stdin.destroy(); return fail(error.message === 'INPUT_TOO_LARGE' ? 'INPUT_TOO_LARGE' : 'INPUT_TIMEOUT') }
  finally { clearTimeout(timer) }
  let payload
  try { payload = isCut ? hermesPrefix(text) : JSON.parse(text.replace(/^\\uFEFF/, '')); if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw Error() }
  catch { return fail('INCOMPLETE_INPUT') }
  if (workTimeout !== hostTimeout && canWaitForApp(payload)) deadline = Math.min(started + hostTimeout - 1000, latest)
  const turn = markTurn(payload, sizes)
  const internal = ['--hook-version', '--hook-event', '--hook-deadline', '--hook-started', '--home']
  const reporterArgs = args.filter((arg, index) => !internal.includes(arg) && !internal.includes(args[index - 1]))
  // The board script names the copy it queues with this id. A worker that has to stop it at the deadline can then tell
  // that the event is already saved, and does not save a second copy of it (#1781).
  let queueId
  // A reporter run that failed passes its own log code as 'failure'; a saved copy is logged after it as REPORTER_QUEUED.
  const queue = failure => {
    let temporary
    try {
      // A late copy is still written: it holds the worker's start time, and replay drops it once a
      // newer event was applied. A host that stops the worker mid-write leaves a .tmp file that is swept.
      if (isReport || isPlan || isWait) return fail('REPORTER_TIMEOUT')
      const pending = path.join(${dataRoot === undefined ? `path.dirname(${JSON.stringify(script)})` : JSON.stringify(dataRoot)}, 'pending')
      fs.mkdirSync(pending, { recursive: true, mode: 0o700 })
      if (queueId !== undefined && fs.existsSync(path.join(pending, String(started).padStart(15, '0') + '-' + queueId + '.json'))) {
        endRun?.()
        requestRecovery()
        if (failure) hookError(failure)
        return fail('REPORTER_QUEUED')
      }
      // One policy for this worker and the board script (hooks/pending-queue.ts): a board's queue takes events while it holds fewer
      // than ${PENDING_LIMIT}; a saved event is never taken back, so workers checking together can pass it by a few.
      const board = String(value('--progress-file') ?? ''), isWindows = process.platform === 'win32'
      // A refused event is told apart from a timeout in the log.
      if (queuedNames(fs, path, pending, board, isWindows, ${PENDING_LIMIT}).length >= ${PENDING_LIMIT}) return fail('REPORTER_QUEUE_FULL')
      const env = Object.fromEntries((${JSON.stringify(HOOK_SESSION_ENV)}[agent] ?? []).filter(name => typeof process.env[name] === 'string' && (name !== ${JSON.stringify(CODEX_DAEMON_ENV)} || Boolean(process.env[name]))).map(name => [name, name === ${JSON.stringify(CODEX_DAEMON_ENV)} ? '1' : process.env[name]]))
      // Replay reads only session_id, sessionId, sessionID, conversationId,
      // conversation_id, generation_id, turn_id, hook_event_name, hookEventName,
      // state, prompt_submitted, cwd, workspaceRoot and the first of workspace_roots (for the
      // session's folder name, #246, #2044). Classify the prompt before discarding its text.
      const kept = Object.fromEntries(['session_id', 'sessionId', 'sessionID', 'conversationId', 'conversation_id', 'generation_id', 'turn_id', 'hook_event_name', 'hookEventName', 'state', 'prompt_submitted'].filter(name => typeof payload[name] === 'string' && payload[name].length <= 4096 || name === 'prompt_submitted' && typeof payload[name] === 'boolean').map(name => [name, payload[name]]))
      kept.board_request = payload.board_request === true || isBoardRequest(payload)
      // A message the board delivered keeps the prompt from answering a question, but is no board turn (#1334).
      if (!kept.board_request && (payload.delivery_request === true || typeof isDeliveryRequest === 'function' && isDeliveryRequest(payload))) kept.delivery_request = true
      // A bounded folder path: replay must not stall on an oversized one.
      if (typeof payload.cwd === 'string' && payload.cwd.length <= 4096) kept.cwd = payload.cwd
      // Grok names its folder workspaceRoot (#2044).
      if (typeof payload.workspaceRoot === 'string' && payload.workspaceRoot.length <= 4096) kept.workspaceRoot = payload.workspaceRoot
      const roots = payload.workspace_roots
      if (Array.isArray(roots) && typeof roots[0] === 'string' && roots[0].length <= 4096) kept.workspace_roots = [roots[0]]
      // An approval keeps its command and description, bounded and masked here with the code the board script masks with, as a direct
      // event shows them (#2622). Nothing read from a reply is kept: no question and no flag that a reply was there. Reading the
      // approval fails open: an input this cannot read leaves it out, and the event is still saved with its status.
      try {
        const tool = payload.tool_input
        if (args.includes('--codex-event') && agent === 'codex' && (payload.hook_event_name ?? payload.hookEventName) === 'PermissionRequest' && tool !== null && typeof tool === 'object' && !Array.isArray(tool) && typeof tool.command === 'string') {
          const mask = (text, max) => (${redactionKit})().approvalWords(text, ${JSON.stringify(home)}, isWindows, max)
          kept.tool_input = { command: mask(tool.command, 2000), ...(typeof tool.description === 'string' ? { description: mask(tool.description, 500) } : {}) }
        }
      } catch {}
      const file = path.join(pending, String(started).padStart(15, '0') + '-' + randomUUID() + '.raw.json')
      temporary = file + '.tmp'
      // Match normalized entries' UTC text; replay still orders by the precise source milliseconds.
      const now = new Date(started).toISOString().replace(/\\.\\d{3}Z$/, 'Z')
      fs.writeFileSync(temporary, JSON.stringify({ version: 1, kind: 'raw', at: started, now, argv: reporterArgs, env, payload: kept }), { flag: 'wx', mode: 0o600 })
      fs.renameSync(temporary, file)
      temporary = undefined
      endRun?.()
      requestRecovery()
      if (failure) hookError(failure)
      return fail('REPORTER_QUEUED')
    } catch { return fail(failure ?? 'REPORTER_FAILED') }
    finally { if (temporary) { try { fs.unlinkSync(temporary) } catch {} } }
  }
  const remaining = deadline - Date.now()
  if (remaining <= 0) return queue()
  const childArgs = [...reporterArgs, ...(!isReport && !isPlan && !isWait ? ['--hook-recovery-parent'] : []), '--hook-deadline', String(deadline), '--hook-started', String(started), '--home', ${JSON.stringify(home)}]
  // OpenCode starts this worker from its own process, so the parent here is OpenCode: the board script puts it on the row,
  // and the board ends the row once that process is gone, whether or not OpenCode's exit reached the plugin (#1595).
  // Grok starts it in a shell: the board script's Stop hold ends once that shell is gone, as when Grok stops the hook (#1404).
  // agy starts it through cmd on Windows (elsewhere directly or through a shell): its long Stop hold ends once that process or
  // its parent, agy, is gone, as when agy is killed outright and logs nothing (#2045).
  // An environment variable, not a flag: a board script older than this worker ignores it instead of refusing the event.
  const childEnv = { ...process.env }
  delete childEnv.AGENT_BOARD_HOOK_PARENT
  // Only a mark this worker wrote is handed on, never one from its own parent.
  delete childEnv.AGENT_BOARD_TURN_MARK
  if (turn !== undefined) childEnv.AGENT_BOARD_TURN_MARK = JSON.stringify(turn)
  delete childEnv.AGENT_BOARD_HOOK_QUEUE_ID
  if (!isReport && !isPlan && !isWait) childEnv.AGENT_BOARD_HOOK_QUEUE_ID = queueId = randomUUID()
  delete childEnv.${HOOK_ACCEPTS_ENV}
  if (!isReport && !isPlan) childEnv.${HOOK_ACCEPTS_ENV} = '1'
  if ((agent === 'opencode' || agent === 'grok' || agent === 'antigravity') && Number.isSafeInteger(process.ppid) && process.ppid > 1) childEnv.AGENT_BOARD_HOOK_PARENT = String(process.ppid)
  const lockRun = newToken()
  childEnv.${LOCK_RUN_ENV} = lockRun
  const result = spawnSync(process.execPath, [${JSON.stringify(script)}, ...childArgs], {
    input: JSON.stringify(payload), encoding: 'utf8', windowsHide: true, env: childEnv,
    timeout: remaining, killSignal: 'SIGKILL', maxBuffer: 1048576,
  })
  endRun = () => { endRun = undefined; noteStopped(result, lockRun) }
  // Grok's Stop hold says on stderr why it took nothing, or what it could not save: keep those fixed codes in the hook log (#1404).
  const isGrokHold = agent === 'grok' && isWait
  if (isGrokHold) for (const code of [...new Set((result.stderr ?? '').split(/\\r?\\n/).filter(line => line.startsWith(${JSON.stringify(HOOK_CODE + ' ')})).map(line => line.slice(${HOOK_CODE.length + 1}).trim()).filter(code => ${JSON.stringify(GROK_HOLD_CODES)}.includes(code)))].slice(0, 3)) hookError(code)
  const hasContinue = text => {
    try { const parsed = JSON.parse(text); return Boolean(parsed && (parsed.decision === 'continue' || agent === 'grok' && parsed.decision === 'block') && typeof parsed.reason === 'string') }
    catch { return false }
  }
  // Writes the script's output to the agent, then accepts the one hand-over the script named, only when the script ended
  // cleanly, the write succeeded and the deadline has not passed (#1886). Anything else leaves the claim unaccepted: it reads
  // Unsure after its lease and Read at the agent's ACK, never Delivered for a message the agent may not have.
  const forward = async () => {
    // A pipe the agent closed also emits 'error' (EPIPE): without a listener the worker would die before it logs (#2030).
    const isWritten = await new Promise(done => { try { process.stdout.on('error', () => done(false)); process.stdout.write(result.stdout ?? '', error => done(!error)) } catch { done(false) } })
    const claims = (result.stderr ?? '').split(/\\r?\\n/).filter(line => line.startsWith(${JSON.stringify(HOOK_CLAIM + ' ')}))
    if (claims.length === 0) return
    let claim
    try { claim = JSON.parse(claims[0].slice(${HOOK_CLAIM.length + 1})) } catch {}
    const isClaim = claims.length === 1 && claim && claim.agent === agent && typeof claim.session === 'string' && /^[^-\\s][^\\s]{0,511}$/.test(claim.session)
      && typeof claim.id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(claim.id) && typeof claim.nonce === 'string' && /^[0-9a-f]{6}$/.test(claim.nonce)
    if (!isClaim) return hookError('HOOK_CLAIM_INVALID')
    // The agent may not have the message: it reads Unsure after its lease, and the log says why (#2030).
    if (!isWritten) return hookError('HOOK_WRITE_FAILED')
    if (result.error || result.signal || result.status !== 0) return
    const left = deadline - Date.now()
    if (left <= 0) return
    const passed = name => { const at = reporterArgs.indexOf(name); return at < 0 || typeof reporterArgs[at + 1] !== 'string' ? [] : [name, reporterArgs[at + 1]] }
    const env = { ...childEnv }
    delete env.${HOOK_ACCEPTS_ENV}
    delete env.AGENT_BOARD_HOOK_QUEUE_ID
    delete env.AGENT_BOARD_TURN_MARK
    delete env.${LOCK_RUN_ENV}
    const accepted = spawnSync(process.execPath, [${JSON.stringify(script)}, '--mailbox', 'accept', '--agent', agent, '--session', claim.session, '--id', claim.id, '--nonce', claim.nonce, ...passed('--progress-file'), ...passed('--data-dir'), '--hook-deadline', String(deadline), '--home', ${JSON.stringify(home)}], {
      encoding: 'utf8', windowsHide: true, env, timeout: left, killSignal: 'SIGKILL', maxBuffer: 65536,
    })
    let isAccepted = false
    try { isAccepted = !accepted.error && accepted.status === 0 && JSON.parse(accepted.stdout).ok === true } catch {}
    if (!isAccepted) hookError('HOOK_ACCEPT_FAILED')
  }
  if (isWait && hasContinue(result.stdout ?? '')) {
    if (result.error?.code === 'ETIMEDOUT' || result.signal || (result.error || result.status !== 0) && Date.now() >= deadline) hookError('REPORTER_TIMEOUT')
    else if (result.error || result.status !== 0) {
      const reason = /[(（]([A-Z][A-Z0-9_]{2,63})[)）]/.exec(result.stderr ?? '')?.[1]
      // A Grok hold's reason is a fixed code or nothing: the script's own words never reach the log.
      hookError(reason && !isGrokHold ? 'REPORTER_FAILED ' + reason : 'REPORTER_FAILED')
    }
    await forward()
    return true
  }
  // A plan that failed in the board script exits 0 there; its code is only logged here.
  if (isPlan && !result.error && result.status === 0) {
    const code = /[(（]([A-Z][A-Z0-9_]{2,63})[)）]/.exec(result.stderr ?? '')?.[1]
    if (code) hookError('REPORTER_FAILED ' + code)
    else if ((result.stderr ?? '').trim()) hookError('REPORTER_FAILED UNKNOWN')
    return true
  }
  if (result.error?.code === 'ETIMEDOUT' || result.signal || (result.error || result.status !== 0) && Date.now() >= deadline) return queue()
  if (result.error || result.status !== 0) {
    // The board names why it refused (INVALID_SESSION, say), in brackets that are full-width in
    // Chinese, and the log line keeps that fixed code. A refused report also passes it on, on a
    // line of its own, for the agent to correct (#217).
    const reason = /[(（]([A-Z][A-Z0-9_]{2,63})[)）]/.exec(result.stderr ?? '')?.[1]
    if (reason && isReport) {
      process.stderr.write('AGENT_BOARD_REASON ' + reason + '\\n')
      const detail = reason === 'INVALID_STEP' ? /^AGENT_BOARD_DETAIL (".*")$/m.exec(result.stderr ?? '')?.[1] : undefined
      if (detail && detail.length <= 1024) process.stderr.write('AGENT_BOARD_DETAIL ' + detail + '\\n')
    }
    const failure = reason === 'QUEUE_FULL' ? 'REPORTER_QUEUE_FULL' : reason && !isGrokHold ? 'REPORTER_FAILED ' + reason : 'REPORTER_FAILED'
    // A report is answered to its agent, never queued. Any other event that failed is saved, so a failure nobody
    // foresaw (#241) costs a retry, not the event. A refusal of the event itself (INVALID_SESSION, say) would refuse
    // its replay too, and replay drops such an entry, so it is only logged. A refusal missing here is saved and dropped
    // at replay, which wastes a replay; a retryable code listed here would lose its event.
    if (isReport || isPlan || isWait || /^(?:INVALID_|BLOCK_|SESSION_CONFLICT$|QUEUE_FULL$|UNSUPPORTED_AGENT$|MISSING_ARGUMENT$|MISSING_TURN$|STALE_TURN$|SHARED_BOARD_PATH_CONFLICT$|UNSAFE_COMMAND_PATH$)/.test(reason ?? '')) return fail(failure)
    return queue(failure)
  }
  if (!isReport && !isWait && result.stderr?.split(/\\r?\\n/).includes('AGENT_BOARD_HOOK_PENDING')) requestRecovery()
  if (isReport) process.stdout.write(result.stdout)
  else await forward()
  return true
}
if (args.includes('--recover-pending')) recoverPending()
else {
  await run().catch(() => fail('REPORTER_FAILED'))
  // For a run whose event was not saved. Never earlier than the save: until then the lock keeps every other hook from writing a later
  // event first, or from emptying the queue while this one still looks there for its own event (#2882).
  endRun?.()
  // Last: nothing of this Stop is left to do, however the run above ended. A worker the host stops first writes none.
  endTurn?.()
}
`

// What a report tool hands back to the model: 'OK', or, when the board left steps out (over 40) or shortened
// the title or a step, only those two counts, so the model can trim its report. The writer's session id and
// progress-file path stay out of the model's context. Shared by the OpenClaw, DeepSeek and OpenCode plugins.
// A count that is missing or not a whole number counts as 0, so the reply is always both counts or 'OK'.
export const REPORT_TOOL_REPLY = `const toolReply = text => {
  try {
    const count = n => Number.isSafeInteger(n) && n > 0 ? n : 0
    const receipt = JSON.parse(text)
    const dropped = count(receipt.dropped), cut = count(receipt.cut)
    return dropped > 0 || cut > 0 ? JSON.stringify({ dropped, cut }) : 'OK'
  } catch { return 'OK' }
}
`
