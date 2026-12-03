import { boardPromptHelper, boardRequestWords, deliveryRequestWords } from './board-commands'
import { STRINGS } from './strings'
import type { Strings } from './i18n'
import { opencodeReceiverSource } from './receivers/opencode'
import { HOOK_VERSION, HOOK_WORKER_GRACE, REPORT_TOOL_REPLY, hookBootstrap, hookGuardSource, hookTimeout, hostHookTimeout } from './hook-safety'

const BOARD_PROMPT_HELPER = boardPromptHelper(boardRequestWords(Object.values(STRINGS)), deliveryRequestWords(Object.values(STRINGS)))

// Base64 without Buffer or btoa: /progress connect also builds these commands where neither
// exists (#285).
const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const base64 = (bytes: Uint8Array): string => {
  let text = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const n = bytes[i]! << 16 | (bytes[i + 1] ?? 0) << 8 | (bytes[i + 2] ?? 0)
    text += BASE64[n >> 18 & 63]! + BASE64[n >> 12 & 63]! + (i + 1 < bytes.length ? BASE64[n >> 6 & 63]! : '=') + (i + 2 < bytes.length ? BASE64[n & 63]! : '=')
  }
  return text
}
const fromBase64 = (text: string): Uint8Array => {
  const digits = text.replace(/=+$/, '')
  const bytes = new Uint8Array(digits.length * 3 >> 2)
  for (let i = 0, value = 0, bits = 0, at = 0; i < digits.length; i++) {
    const digit = BASE64.indexOf(digits[i]!)
    if (digit < 0) throw new Error('INVALID_BASE64')
    value = (value << 6 | digit) & 0xffff
    bits += 6
    if (bits >= 8) { bits -= 8; bytes[at++] = value >> bits & 255 }
  }
  return bytes
}
// PowerShell's -EncodedCommand is base64 of the command's UTF-16LE bytes.
const utf16le = (text: string): Uint8Array => Uint8Array.from({ length: text.length * 2 }, (_, i) => i % 2 ? text.charCodeAt(i >> 1) >> 8 : text.charCodeAt(i >> 1) & 255)
export const encodedCommandText = (encoded: string): string => {
  const bytes = fromBase64(encoded)
  let text = ''
  for (let i = 0; i + 1 < bytes.length; i += 2) text += String.fromCharCode(bytes[i]! | bytes[i + 1]! << 8)
  return text
}

export type LocalAgent = 'codex' | 'cursor' | 'opencode' | 'gemini' | 'grok' | 'muse' | 'hermes' | 'openclaw' | 'antigravity' | 'deepseek'
export const localAgents: LocalAgent[] = ['codex', 'cursor', 'opencode', 'gemini', 'grok', 'muse', 'hermes', 'openclaw', 'antigravity', 'deepseek']
export const statusEvents: Partial<Record<LocalAgent, Record<string, string>>> = {
  gemini: { SessionStart: 'waiting', BeforeAgent: 'working', AfterAgent: 'waiting', SessionEnd: 'ended' },
  grok: { SessionStart: 'waiting', UserPromptSubmit: 'working', Stop: 'waiting', SessionEnd: 'ended' },
  muse: { UserPromptSubmit: 'working', Stop: 'waiting', SessionEnd: 'ended' },
  // Hermes Agent's shell hooks (#1115): a session starts, a turn begins (pre_llm_call; it prints nothing, since Hermes
  // reads its output as context for the model), a turn ends (the reply rides on post_llm_call),
  // and on_session_end fires after every turn, so it is idle and not the end of the session.
  hermes: { on_session_start: 'waiting', pre_llm_call: 'working', post_llm_call: 'waiting', on_session_end: 'waiting' },
  antigravity: { SessionStart: 'waiting', PreInvocation: 'working', PostInvocation: 'working', Stop: 'waiting' },
}
// The one tool call each agent's plan list rides on (#922): the group's own matcher picks it, so
// the hook only starts for that tool. A person's other PostToolUse or AfterTool groups stay theirs.
export const planEvents: Partial<Record<LocalAgent, { event: string; matcher: string }>> = {
  codex: { event: 'PostToolUse', matcher: 'update_plan' },
  gemini: { event: 'AfterTool', matcher: '^write_todos$' },
  // Grok runs PostToolUse as a gate (600 s by default) and reads stdout: the hook prints nothing, timeout 5.
  grok: { event: 'PostToolUse', matcher: '^todo_write$' },
  hermes: { event: 'post_tool_call', matcher: 'todo' },
}
// Plugin hosts have no hook groups: OpenCode's plugin sends todo.updated and OpenClaw's after_tool_call,
// each as a --plan-event with the plan in the same shape as Codex's or Gemini's (#922).
export const planPlugins: readonly LocalAgent[] = ['opencode', 'openclaw']
export const lifecycleCapability = (_agent: LocalAgent): string => 'adapter-installed-unverified'

// Antigravity groups events under a named definition, rather than hooks.<event>.
// Stop ends an execution loop, not the conversation. No session-end event is invented.
// Route H (#1841) runs a second sequential Stop command after the 3 s reporter: `StopHold` (#2045), which holds a turn that
// ended on a question for hours, so an answer given late still goes in. A config written before it runs `StopWait`, 30 s.
export const antigravityHooks = (command: (event: string, state: string) => string): Record<string, unknown> =>
  Object.fromEntries(Object.entries(statusEvents.antigravity!).map(([event, state]) => [
    event,
    event === 'Stop'
      ? [
          { type: 'command', command: command('Stop', state), timeout: hostHookTimeout('antigravity', 'Stop') },
          { type: 'command', command: command('StopHold', state), timeout: hostHookTimeout('antigravity', 'StopHold') },
        ]
      : [{ type: 'command', command: command(event, state), timeout: hostHookTimeout('antigravity', event) }],
  ]))

// One installed hook: Node runs a bootstrap that fails open and loads the worker, which runs
// the board script within the host's limit (#241). The installer and /progress connect write
// the same commands (#285). Two encoding layers amplify indentation enough to exceed cmd.exe's
// command limit.
// `isDeliverOnly` (Codex's connector, #1838) makes the worker hand a board message over and read its ACK without
// writing a progress block: another hook of the same session writes that.
export const hookCommandArgs = (node: string, home: string, agent: LocalAgent, worker: string, progress: string, event: string, state?: string, isDeliverOnly = false): string[] => [
  node, '--input-type=commonjs', '-e',
  `eval(Buffer.from('${base64(new TextEncoder().encode(hookBootstrap(home, agent).split('\n').map(line => line.trim()).join('\n')))}','base64').toString('utf8'))`,
  worker, '--hook-version', String(HOOK_VERSION), '--hook-event', event,
  planEvents[agent]?.event === event ? '--plan-event' : state === undefined ? '--codex-event' : '--agent-status', '--agent', agent,
  ...(state === undefined ? [] : ['--state', state]),
  ...(agent === 'antigravity' || agent === 'grok' && event === 'StopHold' ? ['--event', event] : []), '--progress-file', progress,
  ...(isDeliverOnly ? ['--deliver-only'] : []),
]

// Decode data only: ownership checks need the worker path inside the direct Windows command.
export const directHookArgs = (command: string): string[] | null => {
  const encoded = /--input-type=commonjs\s+-e\s+eval\(Buffer\.from\('([A-Za-z0-9+/]+={0,2})','base64'\)\.toString\('utf8'\)\)/.exec(command)?.[1]
  if (!encoded || encoded.length > 32768) return null
  try {
    const source = new TextDecoder('utf-8', { fatal: true }).decode(fromBase64(encoded))
    const literal = /^process\.argv=JSON\.parse\(("(?:\\[\s\S]|[^"\\])*")\);/.exec(source)?.[1]
    if (!literal) return null
    const args: unknown = JSON.parse(JSON.parse(literal))
    return Array.isArray(args) && args.length <= 256 && args.every(value => typeof value === 'string' && value.length <= 4096) ? args : null
  } catch { return null }
}

// Antigravity's executor adds one quoted cmd argument and cannot preserve embedded executable
// quotes. A verified quote-free Node starts directly; all paths and bootstrap bytes stay encoded.
export const antigravityCommand = (argv: string[], isWindows: boolean, quote: (value: string) => string, windowsNode?: string): string => {
  if (!isWindows) return argv.map(quote).join(' ')
  if (windowsNode !== undefined) {
    if (!/^[A-Za-z]:[\\/][A-Za-z0-9_.~\\/-]+\.exe$/i.test(windowsNode)) throw new Error('UNSAFE_HOOK_EXECUTABLE')
    if (argv[1] !== '--input-type=commonjs' || argv[2] !== '-e' || !argv[3]) throw new Error('INVALID_HOOK_COMMAND')
    const args = JSON.stringify([argv[0], ...argv.slice(4)])
    const source = `process.argv=JSON.parse(${JSON.stringify(args)});process.argv.push('--hook-started',String(Math.floor(require('node:perf_hooks').performance.timeOrigin)));${argv[3]}`
    return `${windowsNode} --input-type=commonjs -e eval(Buffer.from('${base64(new TextEncoder().encode(source))}','base64').toString('utf8'))`
  }
  return encodedLaunch(argv, true)
}

// PowerShell reads U+2018 to U+201B as single quotes too, so each is doubled like ' (#625).
// The start time is passed on because this launch costs a PowerShell start first (#533).
const encodedLaunch = (argv: string[], isCompact = false): string => {
  const single = (value: string): string => "'" + value.replace(/['‘’‚‛]/g, quote => quote + quote) + "'"
  const stamp = ' --hook-started ([DateTimeOffset]::new([Diagnostics.Process]::GetCurrentProcess().StartTime).ToUnixTimeMilliseconds()); exit $LASTEXITCODE'
  const encode = (source: string): string => 'powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ' + base64(utf16le(source))
  const command = encode('& ' + argv.map(single).join(' ') + stamp)
  const worker = argv[4], progressAt = argv.indexOf('--progress-file')
  if (!isCompact || command.length < 8191 || argv[1] !== '--input-type=commonjs' || argv[2] !== '-e' || !worker || progressAt < 0 || !argv[progressAt + 1]) return command
  // Keep the full worker literal for ownership checks. Shared path prefixes can be
  // reconstructed without repeating them through both encoding layers (#705).
  const words = argv.map((value, index) => {
    if (index === 4) return '$w'
    if (index !== 0 && index !== progressAt + 1) return single(value)
    let count = 0
    while (count < worker.length && count < value.length && worker[count] === value[count]) count++
    const common = worker.slice(0, count)
    count = Math.max(common.lastIndexOf('\\'), common.lastIndexOf('/')) + 1
    const shared = '($w.Substring(0,' + count + ')+' + single(value.slice(count)) + ')'
    return count > 0 && shared.length < single(value).length ? shared : single(value)
  })
  const compact = encode('$w=' + single(worker) + '; & ' + words.join(' ') + stamp)
  return compact.length < command.length ? compact : command
}

// A host's hook command on Windows, which cmd and PowerShell both run: Codex 0.164 runs hooks
// through PowerShell, which reads a line that starts with a quoted word as a string, so the program
// goes first unquoted (`windowsNode`, a path of safe characters or its verified 8.3 name) and the
// other words stay quoted. A spaced path with no 8.3 name goes inside an encoded PowerShell launch,
// which also runs from cmd but costs a PowerShell start (#533, #623). PowerShell reads U+201C to
// U+201F as double quotes, so a word holding one goes inside the launch's single quotes (#625).
export const windowsHookCommand = (argv: string[], quote: (value: string) => string, windowsNode?: string): string => {
  if (windowsNode !== undefined) {
    if (!/^[A-Za-z]:[\\/][A-Za-z0-9_.~\\/-]+\.exe$/i.test(windowsNode)) throw new Error('UNSAFE_HOOK_EXECUTABLE')
    if (!argv.some(value => /[“-‟]/.test(value))) return [windowsNode, ...argv.slice(1).map(quote)].join(' ')
  }
  return encodedLaunch(argv)
}

export const cursorEvents: Record<string, string> = {
  sessionStart: 'SessionStart', beforeSubmitPrompt: 'UserPromptSubmit',
  stop: 'Stop', afterAgentResponse: 'Stop', sessionEnd: 'SessionEnd',
}

// Cursor supplies a stable conversation id and a generation id for each user message.
export const cursorEvent = (input: Record<string, unknown>): Record<string, unknown> => {
  const event = cursorEvents[String(input.hook_event_name)]
  if (!event) throw new Error('INVALID_EVENT')
  return { session_id: input.conversation_id ?? input.session_id, turn_id: input.generation_id, hook_event_name: event }
}

// OpenCode supplies no stable turn id on status events. At idle, its last reply goes only
// to the board script's stdin, which keeps just its closing question.
export const opencodePlugin = (node: string, script: string, progress: string, description: string, home: string, stepFormat = STRINGS.en.localAgentStepFormat, board?: string, words: Strings = STRINGS.en): string => `import { spawnSync } from 'node:child_process'
import { tool } from '@opencode-ai/plugin'
${hookGuardSource(home, 'opencode')}
${BOARD_PROMPT_HELPER}

const run = (mode, payload, session, deadline) => {
  const args = [${JSON.stringify(script)}, '--hook-version', '${HOOK_VERSION}', mode, '--agent', 'opencode', '--progress-file', ${JSON.stringify(progress)}]
  if (session) args.push('--session', session)
  // The worker always gets the end time, so a retried worker never outlives this call's limit.
  const end = deadline ?? Date.now() + ${hookTimeout('opencode') - 1000}
  args.push('--hook-deadline', String(end))
  if (end - Date.now() <= 0) throw Error('HOOK_TIMEOUT')
  const options = { input: JSON.stringify(payload), encoding: 'utf8', windowsHide: true, timeout: end - Date.now() + ${HOOK_WORKER_GRACE}, killSignal: 'SIGKILL' }
  let result = spawnSync(${JSON.stringify(node)}, args, options)
  // Bun 1.3 in OpenCode ends spawnSync early after an idle event loop (#217).
  if (result.error?.code === 'ETIMEDOUT' && end - Date.now() > 100) result = spawnSync(${JSON.stringify(node)}, args, { ...options, timeout: end - Date.now() + ${HOOK_WORKER_GRACE} })
  if (result.error?.code === 'ETIMEDOUT') throw Error('HOOK_TIMEOUT')
  // A refused report names the board's reason (INVALID_STEP, say), so the model can correct it (#217).
  const reason = result.error ? undefined : /^AGENT_BOARD_REASON ([A-Z][A-Z0-9_]{2,63})$/m.exec(result.stderr ?? '')?.[1]
  let detail
  if (reason === 'INVALID_STEP') {
    try { detail = JSON.parse(/^AGENT_BOARD_DETAIL (".*")$/m.exec(result.stderr ?? '')?.[1] ?? 'null') } catch {}
  }
  if (result.error || result.status !== 0) throw new Error(reason ? 'AGENT_BOARD_REPORT_FAILED: ' + reason + (typeof detail === 'string' ? ': ' + detail : '') : 'AGENT_BOARD_REPORT_FAILED')
  return result.stdout
}
${REPORT_TOOL_REPLY}
${board === undefined ? 'const receiver = null' : `// One receiver per workspace directory: OpenCode may load this plugin once for each, and a receiver wakes sessions
// through the client and the directory of the instance that made it.
const receivers = new Map()
${opencodeReceiverSource(node, board, progress, home, words)}
const receiverFor = (client, directory, replay) => {
  let one = receivers.get(directory)
  if (one === undefined) { one = boardReceiver(client, directory, replay); receivers.set(directory, one) }
  return one
}`}
// A one-shot \`opencode run\` exits without session.deleted (#217). As OpenCode exits, the
// top-level sessions reported here and not seen to end are ended, all within one hook limit;
// a board that is too slow gets them queued or logged, and OpenCode's exit never waits longer.
// Each one keeps its folder and whether a reply was still being written at its last report:
// such a session is left as it is, and its row goes stale by age instead. One list and one exit
// listener serve the process, however many times OpenCode loads this plugin.
const OPEN_SESSIONS = Symbol.for('agent-board.opencode-open-sessions')
const isFirstLoad = globalThis[OPEN_SESSIONS] === undefined
const open = globalThis[OPEN_SESSIONS] ??= new Map()
const pendingIdle = globalThis[Symbol.for('agent-board.opencode-pending-idle')] ??= new Map()
if (isFirstLoad) process.once('exit', () => {
  try {
    const deadline = Date.now() + ${hookTimeout('opencode') - 1000}
    for (const [session, { isReplying, where }] of open) {
      if (isReplying) continue
      try { run('--agent-status', { session_id: session, state: 'ended', ...where }, undefined, deadline) }
      catch (error) { hookError(error?.message === 'HOOK_TIMEOUT' ? 'REPORTER_TIMEOUT' : 'REPORTER_FAILED') }
    }
  } catch {}
})

// The session's folder, else the plugin's own, files a new block under it (#217); only its name is kept.
const folderOf = (info, directory) => {
  const folder = typeof info.directory === 'string' ? info.directory : directory
  return typeof folder === 'string' ? { cwd: folder } : {}
}

// Every status or reply event takes a number before its awaited lookup. The receiver is noted only by
// the newest event of a session, so a busy lookup that returns after a newer idle cannot undo it.
const sequence = globalThis[Symbol.for('agent-board.opencode-sequence')] ??= { count: 0, last: new Map() }
const takeSequence = session => {
  const mine = ++sequence.count
  sequence.last.set(session, mine)
  return () => sequence.last.get(session) === mine
}

// A pending idle lookup can report only until this session has newer activity.
const withStatusEvent = (event, action) => {
  const p = event?.properties ?? {}
  const session = p.sessionID ?? p.info?.id
  const isIdle = event?.type === 'session.idle' || event?.type === 'session.status' && p.status?.type === 'idle'
  if (!isIdle || !session) return withHook((current, deadline) => action(current, deadline, isIdle, () => true))
  const token = {}
  pendingIdle.set(session, token)
  const isLatest = () => pendingIdle.get(session) === token
  return withHook((current, deadline) => action(current, deadline, isIdle, isLatest)).finally(() => {
    // Even a timed-out lookup must leave no token behind; a newer lookup keeps its own.
    if (isLatest()) pendingIdle.delete(session)
  })
}

export const AgentBoardLocal = async ({ client, directory }) => {
${board === undefined ? '' : `  // The receiver's tick makes a session it still holds known through this plugin's own status path: the same lookup,
  // report and card as for an event (#1366 review).
  const receiver = receiverFor(client, directory, (session, state) => hooks.event({ event: { type: 'session.status', properties: { sessionID: session, status: { type: state === 'working' ? 'busy' : 'idle' } } } }))
`}  // The one path that makes a top-level session known: the host's lookup, the parent check, the open list, the progress report,
  // and then the receiver. Status events and chat.message run it, and so does the receiver's tick, through replay. The receiver
  // writes the session down before anything here is awaited and lets it go only on an answer that settles it, so a lookup that
  // throws, hangs or answers nothing, or a report that fails, is tried again at its tick (#1366 review).
  const reach = async ({ session, state, current, isNewest, isLatest, info: given, isReplying, report }) => {
    // First, before any await: a known session's counter and busy state move at once, an unknown one is written down.
    receiver?.seen(session, state)
    const info = given ?? current(await client.session.get({ path: { id: session } }))
    if (info.error) throw Error('HOST_METADATA_FAILED')
    // A subagent's session is never noted, so it keeps no order entry.
    if (info.data?.parentID) sequence.last.delete(session)
    if (info.data && (info.data.id !== session || info.data.parentID)) { receiver?.drop(session); return }
    if (!info.data || !isLatest()) return
    const where = folderOf(info.data, directory)
    // A known session keeps the state its latest event noted: an earlier lookup may return last.
    const known = open.get(session)
    if (state === 'ended') {
      pendingIdle.delete(session)
      open.delete(session)
      receiver?.note(session, state)
    } else if (known) known.where = where
    else open.set(session, { isReplying, where })
    let isReported = false
    try { await report(where); isReported = true }
    finally { if (state !== 'ended' && isNewest() && isLatest()) receiver?.note(session, state, isReported) }
  }
  const hooks = {
  'chat.message': async ({ sessionID }, output) => withHook(async (current, deadline) => {
      const isNewest = takeSequence(sessionID)
      pendingIdle.delete(sessionID)
      // A known session notes the new reply at once, as events do before their lookup.
      if (open.has(sessionID)) open.get(sessionID).isReplying = true
      // The reply may have ended while the lookup ran: a known session keeps what was noted since.
      await reach({ session: sessionID, state: 'working', current, isNewest, isLatest: () => true, isReplying: true, report: async where => {
        run('--agent-status', { session_id: sessionID, state: 'working', prompt_submitted: true, ...where, ...(isBoardRequest(output) ? { board_request: true } : isDeliveryRequest(output) ? { delivery_request: true } : {}) }, undefined, deadline)
      } })
  }),
  event: async ({ event }) => withStatusEvent(event, async (current, deadline, isIdle, isLatest) => {
    const p = event.properties ?? {}
    // The plan mirror (#922): OpenCode's own todo list, in full each time. Only the top-level session
    // is mirrored, as for status; only each todo's text and status are sent.
    if (event.type === 'todo.updated') {
      const id = p.sessionID
      if (!id || !Array.isArray(p.todos) || p.todos.length === 0) return
      const info = current(await client.session.get({ path: { id } }))
      if (info.error) throw Error('HOST_METADATA_FAILED')
      if (!info.data || info.data.id !== id || info.data.parentID) return
      run('--plan-event', { session_id: id, tool_name: 'write_todos', tool_input: { todos: p.todos.slice(0, 200).map(todo => ({ description: todo?.content, status: todo?.status })) } }, undefined, deadline)
      return
    }
    const session = p.sessionID ?? p.info?.id
    if (!session || !['session.created', 'session.status', 'session.idle', 'session.deleted'].includes(event.type)) return
    if (event.type === 'session.status' && !['busy', 'retry', 'idle'].includes(p.status?.type)) return
    const state = event.type === 'session.deleted' ? 'ended' : event.type === 'session.status' && p.status?.type !== 'idle' ? 'working' : 'waiting'
    const isNewest = takeSequence(session)
    // A deleted session frees its order entry whatever follows, a subagent's too; ended is never ordered.
    if (state === 'ended') sequence.last.delete(session)
    if (state === 'working') pendingIdle.delete(session)
    // A known session notes a finished reply at once: OpenCode may exit before the lookup returns.
    if (open.has(session) && state !== 'ended') open.get(session).isReplying = state === 'working'
    await reach({ session, state, current, isNewest, isLatest, info: event.type === 'session.deleted' ? { data: p.info } : undefined, isReplying: state === 'working', report: async where => {
      let reply
      if (isIdle) {
        // Leave time for the status even if the messages request never settles.
        const wait = deadline - Date.now() - 1000
        if (wait > 0) {
          let timer
          try {
            const listed = await Promise.race([
              client.session.messages({ path: { id: session } }),
              new Promise(resolve => { timer = setTimeout(() => resolve(null), wait) }),
            ])
            if (!listed?.error && Array.isArray(listed?.data)) {
              const last = [...listed.data].reverse().find(message => message.info?.role === 'assistant')
              if (Array.isArray(last?.parts)) {
                const text = last.parts.filter(part => part?.type === 'text' && !part.synthetic && !part.ignored && typeof part.text === 'string').map(part => part.text).join('\\n')
                // An oversized message must not make the worker refuse the status with it.
                if (Buffer.byteLength(JSON.stringify({ session_id: session, state, ...where, last_assistant_message: text }), 'utf8') <= 1048576) reply = text
              }
            }
          } catch {} finally { clearTimeout(timer) }
        }
      }
      // The board's status goes first; a message waiting for this idle session is handed over after it.
      if (isLatest()) run('--agent-status', { session_id: session, state, ...where, ...(reply === undefined ? {} : { last_assistant_message: reply }) }, undefined, deadline)
    } })
  }),
  tool: {
    agent_board_progress: tool({
      description: ${JSON.stringify(description)},
      // The board takes each step as one Markdown task line (#217).
      args: { title: tool.schema.string(), project: tool.schema.string(), state: tool.schema.enum(['working', 'waiting', 'done', 'ended']), steps: tool.schema.array(tool.schema.string().describe(${JSON.stringify(stepFormat)})) },
      execute: async (args, context) => {
        try { return toolReply(run('--codex-report', args, context.sessionID)) }
        catch (error) {
          hookError(error?.message === 'HOOK_TIMEOUT' ? 'REPORTER_TIMEOUT' : 'REPORTER_FAILED')
          throw error
        }
      },
    }),
    ...(receiver?.tools ?? {}),
  },
  }
  return hooks
}
`
