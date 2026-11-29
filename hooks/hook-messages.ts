import { ANTIGRAVITY_POLL_MS } from './antigravity-sidecar'
import { address, claimMessages, disconnectMessages, isAcceptedOnce, isLeaseOver, MAILBOX_LEASE_MS, messageFields, messageId, messageReceipt, SURFACE_IDS } from './messaging'
import { markPrinted, markTypedLater } from './messaging'
import type { Connection, Message, MessageState } from './messaging'
import { sha256 } from './sha256'

export const MAILBOX_CAP = 200
export const mailboxId = (agent: string, session: string): string => `mailbox_${sha256(address(agent, session)).slice(0, 24)}`
export const expireMailboxes = (state: MessageState, now: number): MessageState => {
  const expired = state.mailboxes?.filter(one => one.expires <= now) ?? []
  if (expired.length === 0) return state
  return { ...expired.reduce((next, one) => disconnectMessages(next, one.id, now), state), mailboxes: state.mailboxes!.filter(one => one.expires > now) }
}
export const enrollMailbox = (state: MessageState, agent: string, session: string, surface: string, now: number, ttlMs: number): MessageState => {
  const next = expireMailboxes(state, now)
  const id = mailboxId(agent, session)
  const mailboxes = next.mailboxes ?? []
  if (!mailboxes.some(one => one.id === id) && mailboxes.length >= MAILBOX_CAP) throw new Error('MAILBOX_LIMIT')
  const prior = mailboxes.find(one => one.id === id)
  // A lease that ran out takes its owner and any contest with it: otherwise two owners that ever met block this mailbox for good.
  const { mcpOwner: _owner, mcpLeaseUntil: _until, contested: _contested, ...kept } = prior ?? {}
  const entry: Connection = { ...((prior?.mcpLeaseUntil ?? 0) > now ? prior : kept), id, agent, session, surface, turn: 'session', scope: 'mailbox', expires: now + ttlMs, origin: 'local' }
  return { ...next, mailboxes: [...mailboxes.filter(one => one.id !== id), entry] }
}
export const enrollMcp = (state: MessageState, agent: string, session: string, surface: string, owner: string, folderDigest: string, until: number, now: number, ttlMs: number): MessageState => {
  const next = enrollMailbox(state, agent, session, surface, now, ttlMs)
  return { ...next, mailboxes: next.mailboxes!.map(one => one.id !== mailboxId(agent, session) ? one
    : (one.mcpLeaseUntil ?? 0) > now && (one.contested || one.mcpOwner !== undefined && one.mcpOwner !== owner)
      ? { ...one, contested: true }
      : { ...one, mcpOwner: owner, folderDigest, mcpLeaseUntil: until, contested: false }) }
}
// The turn a hook names (`hostTurn`, Codex's `turn_id`), whether its take is at a step end (Codex's Stop hook, #319), and
// `seq`, Antigravity's turn number for this start, which the board keeps (#1396).
export type TakeTurn = { hostTurn?: string; isStepEnd?: boolean; seq?: number }
export const takeMailboxMessage = (state: MessageState, agent: string, session: string, surface: string, now: number, ttlMs: number, nonce: string, ref?: string, turn: TakeTurn = {}): { state: MessageState; message: Message | null } => {
  const enrolled = enrollMailbox(state, agent, session, surface, now, ttlMs)
  const id = mailboxId(agent, session)
  // The mailbox keeps the turn its hook last named, so the board binds an answer queued while that turn runs to it.
  const next = turn.hostTurn === undefined ? enrolled : { ...enrolled, mailboxes: enrolled.mailboxes!.map(one => one.id === id ? { ...one, hostTurn: turn.hostTurn } : one) }
  const claimed = claimMessages(next, next.mailboxes!.find(one => one.id === id)!, now, nonce, ref, false, turn.isStepEnd === true ? turn.hostTurn : undefined)
  return { state: claimed.state, message: claimed.messages[0] ?? null }
}
// A hook that stopped waiting never showed what the board claimed for it, so it hands the claim back
// and the message is queued again for a later hook (#990). The ACK code stays, for a message shown before. Past its lease the
// claim is no longer its to give back: a store a hook writes itself is pruned after the hand-back, not before (#1843).
// A started OpenCode wake (marked by attemptMailboxMessage) is handed back only with isUnsent, which the plugin sets
// when it knows the host was never called (#724); a plain release leaves it as it is. Only an active started wake goes back:
// once it reads "sent, not confirmed" (after 30 minutes) it is the person's to copy, and the board never hands it out again,
// so a hand resend cannot run twice (#1366 review). A message its host accepted is never queued again (#1407).
export const releaseMailboxMessage = (state: MessageState, agent: string, session: string, ref: string, now: number, isUnsent = false): MessageState => {
  const one = state.messages.find(message => message.target === mailboxId(agent, session) && message.ref === ref && message.status === 'uncertain' && message.error === '')
  if (one === undefined || one.attempted !== undefined && !isUnsent || isAcceptedOnce(one) || isLeaseOver(one, now)) return state
  const { ref: _ref, attempted: _attempted, ...kept } = one
  return { ...state, messages: state.messages.map(message => message === one ? { ...kept, status: 'queued' as const, error: '', claimed: 0, updated: now } : message) }
}
// The OpenCode plugin tells the board it is about to wake the session with the message it holds under ref. Only the
// current claim can be marked; asking again with the same ref answers the same, and any other ref has lost the claim. A
// message its host accepted, even one a later receipt made uncertain, has lost it too: waking for it again would run it twice (#1407).
export const attemptMailboxMessage = (state: MessageState, agent: string, session: string, ref: string, now: number): MessageState => {
  const one = state.messages.find(message => message.target === mailboxId(agent, session) && message.ref === ref)
  if (one === undefined || isAcceptedOnce(one)) throw new Error('CLAIM_LOST')
  // Answered again only while it is still an active started wake; a message dismissed or read "sent, not confirmed"
  // since is offered to the person to copy, so a receiver that repeats its attempt must not wake it.
  if (one.attempted !== undefined) {
    if (one.status === 'uncertain' && one.error === '') return state
    throw new Error('CLAIM_LOST')
  }
  if (one.status !== 'uncertain' || one.error !== '' || now - one.claimed >= MAILBOX_LEASE_MS) throw new Error('CLAIM_LOST')
  return { ...state, messages: state.messages.map(message => message === one ? { ...one, attempted: now, updated: now } : message) }
}
export const acceptMailboxMessage = (state: MessageState, agent: string, session: string, id: string, nonce: string, now: number): MessageState => {
  const target = state.mailboxes?.find(one => one.id === mailboxId(agent, session))
  if (!target) throw new Error('OFFLINE')
  return messageReceipt(state, target, { id, nonce, status: 'accepted' }, now)
}
export const endMailbox = (state: MessageState, agent: string, session: string, now: number): MessageState => ({
  ...disconnectMessages(state, mailboxId(agent, session), now), mailboxes: state.mailboxes?.filter(one => one.id !== mailboxId(agent, session)),
})
// `shadows`: whether a live connection takes the place of its session's mailbox (only on a route its record shows, #318).
// One that does not is left out while the mailbox is there, so the card keeps the mailbox's own route.
export const deliveryTargets = (connections: readonly Connection[], mailboxes: readonly Connection[] = [], shadows: (live: Connection) => boolean = () => true): Connection[] => {
  const isSame = (a: Connection, b: Connection): boolean => address(a.agent, a.session) === address(b.agent, b.session)
  return [
    ...connections.filter(live => shadows(live) || !mailboxes.some(one => isSame(one, live))),
    ...mailboxes.filter(one => !connections.some(live => isSame(live, one) && shadows(live))),
  ]
}
export const isTurnStart = (agent: string, event: string): boolean => ({
  codex: ['SessionStart', 'UserPromptSubmit'], antigravity: ['SessionStart', 'PreInvocation'],
  gemini: ['SessionStart', 'BeforeAgent'], muse: ['UserPromptSubmit'], cursor: ['sessionStart'],
} as Record<string, string[]>)[agent]?.includes(event) ?? false
// Codex runs its Stop hook when a step ends, and `decision: block` continues the turn with `reason` as its next input (#319).
// A Stop that a hook already continued says so (`stop_hook_active` true); only one where the field is exactly false hands a
// message over, so no turn is continued without end.
export const isStepEnd = (agent: string, event: string, raw: Record<string, unknown>): boolean => agent === 'codex' && event === 'Stop' && raw.stop_hook_active === false
export const stepEndEnvelope = (text: string): { decision: 'block'; reason: string } => ({ decision: 'block', reason: text })
// The least time a Stop hook needs left to take, print and accept one message; with less it takes nothing.
export const STEP_END_MIN_MS = 1300

// Route H on the Codex CLI (#1840). A Codex CLI Stop hook whose turn ends on a question waits on the running board for the
// answer of that turn, up to STEP_WAIT_MS, while a board page has focus. A message the person types with Enter during the
// wait is held by Codex and goes into the same turn right after the board's answer, before the model samples (measured on
// Codex CLI 0.167.0, docs/validation/2026-11-28-codex-app-stop-wait-live.md); that order is Codex's own and undocumented, so
// the wait runs only on the versions it was measured on. The list names none until #2030 lands: whether the hook ends when
// Codex alone is killed during a wait was not checked (the #2014 round cap). AGENT_BOARD_CODEX_WAIT_VERSIONS, a comma-separated
// list, replaces it; it is the tests' stand-in, like AGENT_BOARD_ROUTES, not for real use.
export const STEP_WAIT_MS = 600_000
export const CODEX_WAIT_VERSIONS: readonly string[] = []
export const CODEX_WAIT_VERSIONS_VARIABLE = 'AGENT_BOARD_CODEX_WAIT_VERSIONS'
export const waitVersions = (listed: string | undefined): readonly string[] =>
  listed === undefined || listed === '' ? CODEX_WAIT_VERSIONS : listed.split(',').map(one => one.trim()).filter(one => one !== '')
export const isWaitVersion = (version: unknown, versions: readonly string[] = CODEX_WAIT_VERSIONS): boolean =>
  typeof version === 'string' && versions.includes(version)
// How long a wait lasts once no board page has focus: a press needs a focused page, and typing in the terminal takes the focus
// from it, so the wait lets the turn go about 2 s after the page loses it (30 s once it is hidden).
export const WAIT_BLUR_MS = 2_000
export const WAIT_HIDDEN_MS = 30_000
// What the board knows of one open page: whether it has focus and is in sight, and when either last changed.
export type PageFocus = { isFocused: boolean; isVisible: boolean; changed: number }
// Why a wait that started at `startedAt` ends now, or null while it goes on. With several pages, the one that keeps it
// longest counts. With no page open, nobody can press, so it ends at once; a page that lost focus just before the wait
// began still keeps it WAIT_BLUR_MS from its start, as its blur may still be on its way.
export const waitRelease = (pages: readonly PageFocus[], startedAt: number, now: number): 'TIMEOUT' | 'BLUR' | null => {
  if (now - startedAt >= STEP_WAIT_MS) return 'TIMEOUT'
  if (pages.length === 0) return 'BLUR'
  if (pages.some(one => one.isFocused && one.isVisible)) return null
  const until = Math.max(startedAt + WAIT_BLUR_MS, ...pages.map(one => Math.max(one.changed, startedAt) + (one.isVisible ? WAIT_BLUR_MS : WAIT_HIDDEN_MS)))
  return now >= until ? 'BLUR' : null
}
// Whether the transcript after the hook prompt that carried the answer with ACK code `nonce` holds nothing from the model:
// no reasoning, tool call, native tool (a web search, an image), tool output or reply. True means the person's prompt now
// comes right after the answer, so it can replace it; false that the model already acted; null that the hand-over is not in
// the lines read (#1840). `lines` are the transcript's JSONL lines, the last part of the file. The adjacency, not a clock,
// decides (S3b). Codex stores a hook's prompt XML-escaped inside a <hook_prompt> tag, so the answer's fence reads
// `&lt;&lt;&lt;AB-` there (Codex CLI 0.167.0).
// Every transcript item after the answer counts as the model's, except a person's, developer's or system message and Codex's
// own records, so a native tool or an item a later Codex adds never lets an answer the model acted on be replaced (#2014
// review). Codex's event lines (`event_msg`, such as `item_completed`) follow the answer before the model samples: not items.
const NOT_MODEL_ROLES: ReadonlySet<string> = new Set(['user', 'developer', 'system'])
const NOT_MODEL_ITEMS: ReadonlySet<string> = new Set(['ghost_snapshot', 'compaction'])
export const isAdjacentToHandover = (lines: readonly string[], nonce: string): boolean | null => {
  if (!/^[0-9a-f]{6}$/.test(nonce)) return null
  let isSeen = false, after = 0
  for (const line of lines) {
    let item: unknown
    try { item = JSON.parse(line) } catch { continue }
    const payload = (item as { payload?: unknown } | null)?.payload as Record<string, unknown> | undefined
    if (payload === undefined || payload === null || typeof payload !== 'object') continue
    const isMessage = payload.type === 'message'
    const text = isMessage && Array.isArray(payload.content) ? payload.content.map(part => typeof (part as { text?: unknown } | null)?.text === 'string' ? (part as { text: string }).text : '').join('') : ''
    const isHandover = text.includes(`ACK ${nonce}`) && (text.includes(`<<<AB-${nonce}`) || text.includes(`&lt;&lt;&lt;AB-${nonce}`))
    if (isMessage && payload.role === 'user' && isHandover) { isSeen = true; after = 0; continue }
    const isItem = (item as { type?: unknown }).type === 'response_item'
    if (isSeen && isItem && !NOT_MODEL_ITEMS.has(String(payload.type)) && !NOT_MODEL_ROLES.has(String(payload.role))) after += 1
  }
  return isSeen ? after === 0 : null
}
// The answer a waiting Stop hook takes for its turn: only a board answer bound to that turn, on its surface, with the mailbox
// still naming that turn. Named, and marked as not yet printed (`awaitsStart`), so the hook's going before its mark puts it back.
export const takeForWait = (state: MessageState, agent: string, session: string, turn: string, now: number, nonce: string, ref: string): { state: MessageState; message: Message | null } => {
  const box = state.mailboxes?.find(one => one.id === mailboxId(agent, session))
  if (box === undefined || box.hostTurn !== turn) return { state, message: null }
  const claimed = claimMessages(state, box, now, nonce, ref, true, turn, one => one.from === 'board' && one.answers !== undefined && one.boundTurn === turn)
  return { state: claimed.state, message: claimed.messages[0] ?? null }
}
// The waiting hook's own calls on its claim, and the next prompt hook's on an answer handed over in its turn.
export const waitAction = (state: MessageState, action: string, body: Record<string, unknown>, _now: number): MessageState => {
  messageFields(body, action === 'mailbox-printed' ? ['agent', 'session', 'id', 'nonce', 'ref'] : ['agent', 'session', 'id', 'nonce'])
  const to = address(messageId(body.agent), messageId(body.session)), id = messageId(body.id)
  if (typeof body.nonce !== 'string' || !/^[0-9a-f]{6}$/.test(body.nonce)) throw new Error('TARGET_MISMATCH')
  if (action === 'mailbox-printed') {
    if (typeof body.ref !== 'string' || !/^[0-9a-f]{12}$/.test(body.ref)) throw new Error('INVALID_REF')
    return markPrinted(state, to, id, body.nonce, body.ref)
  }
  if (action === 'mailbox-typed') return markTypedLater(state, to, id, body.nonce)
  throw new Error('UNKNOWN_ACTION')
}
// No hook marks an answer Replaced: a hook cannot know Codex read the note that sets it aside (#2014 round cap, #2031).
export const WAIT_ACTIONS: readonly string[] = ['mailbox-printed', 'mailbox-typed']
export const isSessionEnd = (agent: string, event: string): boolean => agent === 'cursor' ? event === 'sessionEnd' : ['codex', 'gemini', 'muse'].includes(agent) && event === 'SessionEnd'
export const turnStartEnvelope = (agent: string, event: string, text: string, base: string | null = null, session = ''): object => {
  const context = (agent === 'antigravity' || agent === 'codex' && event === 'SessionStart' ? [base, text] : [text]).filter(Boolean).join('\n\n')
  if (agent === 'cursor') return { env: { AGENT_BOARD_SESSION_ID: session, AGENT_BOARD_AGENT: 'cursor' }, additional_context: context }
  if (agent === 'antigravity') return { injectSteps: [event === 'SessionStart' ? { systemMessage: { systemMessage: context } } : { ephemeralMessage: context }] }
  return { ...(agent === 'gemini' ? { decision: 'allow' } : {}), hookSpecificOutput: { hookEventName: event, additionalContext: context } }
}

// The Antigravity sidecar's wake (#1396; the contract is in hooks/antigravity-sidecar.ts). Each poll is the sidecar's sign that
// it is alive. After a poll that gets no answer it waits its slow interval, so it counts as on for one slow wait and two fast
// polls: one lost answer does not take Send away, and a sidecar that stopped is no longer offered within about half a minute.
export const SIDECAR_ALIVE_MS = ANTIGRAVITY_POLL_MS.slow + 2 * ANTIGRAVITY_POLL_MS.fast
// The owner's plan: a conversation is woken only once it has been idle this long after its turn's end.
export const WAKE_IDLE_MS = 10_000
// Antigravity's own hooks keep one append-only turn log per conversation (#1396, D2): a turn-start hook appends the line
// `S <token>`, a Stop hook reads the log's size as its first act and later appends `E <size> <at> <token>`, which ends every
// start whose line begins before that size. Each line is one write with a newline on each side, so a cut line is cut apart
// from its neighbours. A start sends its number, its place among the starts, with its take. The order comes from the hooks'
// own sequence, not from any clock; a progress report says nothing of it, since a model may report waiting before its
// turn ends. A Stop's `at` only feeds the 10 s wait below.
export type TurnOrder = { started: number; stopped: number; stoppedAt: number }
// What the board reads of a log: the order, and the length of the text it was read from, which a wake-attempt compares with
// the log's size a second time.
export type TurnLog = TurnOrder & { size: number }
// The log as the running board reads it now; undefined when there is none or it cannot be read, which holds a wake.
export type TurnsOfSession = (agent: string, session: string) => TurnLog | undefined
// A stop line is whole only when it matches this and its newline came; any other line that begins with E is ignored.
const STOP_LINE = /^E (\d{1,16}) (\d{1,16}) [0-9a-f]{32}$/
const START_LINE = /^S ([0-9a-f]{32})$/
// Each line of the text, with the offset where its write began (its leading newline) and whether its own newline came.
// The text is read as latin1, so a character index is a byte offset. The last piece, after the final newline, is an
// unterminated tail; a blank line is the join of two whole lines.
const forEachLine = (text: string, each: (line: string, offset: number, isWhole: boolean) => boolean | void): void => {
  for (let from = 0; ;) {
    const end = text.indexOf('\n', from), isWhole = end >= 0
    if (each(text.slice(from, isWhole ? end : text.length), Math.max(0, from - 1), isWhole) === true || !isWhole) return
    from = end + 1
  }
}
// The turn log as one pure read. A start is any non-blank line that does not begin with E: a whole one, a cut one, garbage or
// an unterminated tail, so anything unknown holds a wake. A stop is a whole line of the grammar whose size is at most its own
// offset, since the size is read before the line is appended and the log only grows; a line that names a size past itself
// is a forgery or a fault and is ignored, like every other line that begins with E. `stopped` counts the starts that begin
// before the largest size any stop named, and `stoppedAt` is the last stop's time.
export const turnsOfLog = (text: string): TurnLog => {
  let started = 0, largest = 0, stoppedAt = 0
  const offsets: number[] = []
  forEachLine(text, (line, offset, isWhole) => {
    if (line === '') return
    if (!line.startsWith('E')) { started += 1; offsets.push(offset); return }
    const found = isWhole ? STOP_LINE.exec(line) : null
    if (found === null) return
    const size = Number(found[1]), at = Number(found[2])
    if (!Number.isSafeInteger(size) || !Number.isSafeInteger(at) || size > offset) return
    largest = Math.max(largest, size)
    stoppedAt = at
  })
  return { started, stopped: offsets.filter(offset => offset < largest).length, stoppedAt, size: text.length }
}
// The place of the start line `S <token>` among the starts, counted as turnsOfLog counts them; undefined when it is not there.
export const startOrdinal = (text: string, token: string): number | undefined => {
  let count = 0, found: number | undefined
  forEachLine(text, line => {
    if (line === '' || line.startsWith('E')) return
    count += 1
    if (START_LINE.exec(line)?.[1] === token) { found = count; return true }
  })
  return found
}
// The board keeps the highest number a take sent, so a turn whose file write failed still reads as started.
export const markBusy = (state: MessageState, agent: string, session: string, seq: number): MessageState => {
  const id = mailboxId(agent, session), mailboxes = state.mailboxes ?? []
  return mailboxes.some(one => one.id === id) ? { ...state, mailboxes: mailboxes.map(one => one.id === id ? { ...one, busySeq: Math.max(one.busySeq ?? 0, seq) } : one) } : state
}
// A message the board sent on the app's route that goes in at once; agy TUI runs no sidecar.
const isWakeMessage = (one: Message): boolean => one.to.startsWith('antigravity:') && one.line === 'now' && one.surface === SURFACE_IDS.antigravityIde
// Worked out from the message, so the board keeps no nonce of its own; the hash never leaves the board.
const wakeNonce = (one: Message): string => sha256(`wake:${one.id}:${one.hash}`).slice(0, 16)
// The nonce of the claim the wake looks ahead to; that claim is never saved.
const PROBE_NONCE = '000000'
// The number of the turn whose Stop a wake for this message would follow, or undefined when none is due.
const wakeStop = (state: MessageState, one: Message, now: number, turnsOfSession: TurnsOfSession): number | undefined => {
  if (one.status !== 'queued' || one.woke !== undefined || !isWakeMessage(one)) return undefined
  const box = state.mailboxes?.find(mailbox => mailbox.id === one.target && mailbox.surface === one.surface && mailbox.expires > now)
  if (box === undefined) return undefined
  // Idle only when the last start has had its Stop, by the log and by every take the board saw, and for 10 s since. Not
  // covered (an Edge): a Stop whose size read comes after the next turn's start line landed ends that turn while it runs;
  // only a turn number in the Stop's own input, or the app waiting for its Stop hook, closes that. Antigravity 2.35.2
  // started no turn during a slowed Stop in one live run, and its hook inputs carry no turn id.
  const turns = turnsOfSession(box.agent, box.session)
  if (turns === undefined || turns.stopped <= 0 || turns.stopped !== Math.max(turns.started, box.busySeq ?? 0) || now - turns.stoppedAt < WAKE_IDLE_MS) return undefined
  // One wake per Stop: a wake started since then has its turn to run.
  if (state.messages.some(other => other.to === one.to && other.wakeAfter !== undefined && other.wakeAfter >= turns.stopped)) return undefined
  // Only the message the next turn's hook takes: a wake for any other would start a turn that hands that one over instead.
  return claimMessages(state, box, now, PROBE_NONCE).messages[0]?.id === one.id ? turns.stopped : undefined
}
// What a card says of a queued message's wake: the sidecar's report, a start with no report yet, or, while no sidecar
// polls, that the message waits for the next turn.
export const shownWake = (one: Message, isOn?: boolean): 'sent' | 'failed' | 'started' | 'off' | undefined =>
  one.status !== 'queued' || !isWakeMessage(one) ? undefined : one.wake ?? (one.woke !== undefined ? 'started' : isOn === false ? 'off' : undefined)
// The sidecar's three calls. A refusal is an ok answer with a code, since the sidecar reads any other answer as a board error.
export const wakeAction = (state: MessageState, action: string, body: Record<string, unknown>, now: number, turnsOfSession: TurnsOfSession): { state: MessageState; result: object } => {
  if (action === 'wake-poll') {
    messageFields(body, ['agent'])
    if (body.agent !== 'antigravity') throw new Error('INVALID_MAILBOX_CALL')
    // One wake per poll; one handed out whose start never came is handed out again.
    const one = state.messages.find(message => wakeStop(state, message, now, turnsOfSession) !== undefined)
    const session = one && state.mailboxes?.find(box => box.id === one.target)?.session
    return { state, result: { wakes: one === undefined ? [] : [{ id: one.id, conversation: session, nonce: wakeNonce(one) }] } }
  }
  messageFields(body, action === 'wake-attempt' ? ['id', 'nonce'] : ['id', 'nonce', 'status', 'error'])
  const id = messageId(body.id), nonce = messageId(body.nonce)
  if (action === 'wake-report' && body.status !== 'sent' && body.status !== 'failed') throw new Error('INVALID_REPORT')
  if (body.error !== undefined) messageId(body.error)
  const one = state.messages.find(message => message.id === id && isWakeMessage(message) && wakeNonce(message) === nonce)
  const marked = (target: Message, change: Partial<Message>) => ({ state: { ...state, messages: state.messages.map(message => message === target ? { ...target, ...change } : message) }, result: { ok: true } })
  if (action === 'wake-attempt') {
    // The board, not the sidecar, keeps a message to one wake: the start is saved before the one answer ok.
    if (one?.woke !== undefined) return { state, result: { ok: false, code: 'WAKE_STARTED' } }
    const stop = one === undefined ? undefined : wakeStop(state, one, now, turnsOfSession)
    return one !== undefined && stop !== undefined ? marked(one, { woke: now, wakeAfter: stop, updated: now }) : { state, result: { ok: false, code: 'NOT_HELD' } }
  }
  if (one?.woke === undefined) return { state, result: { ok: false, code: 'NOT_STARTED' } }
  // A repeated report is the same report, and a later one never changes the first. Its time stays: the hook may have claimed it since.
  return one.wake !== undefined ? { state, result: { ok: true } } : marked(one, { wake: body.status as 'sent' | 'failed' })
}
