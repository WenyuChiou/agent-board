import { ANTIGRAVITY_POLL_MS } from './antigravity-sidecar'
import { address, claimMessages, disconnectMessages, isAcceptedOnce, isLeaseOver, MAILBOX_LEASE_MS, messageFields, messageId, messageReceipt, SURFACE_IDS } from './messaging'
import type { Connection, Message, MessageState } from './messaging'
import { sha256 } from './sha256'

export const MAILBOX_CAP = 200
export const mailboxId = (agent: string, session: string): string => `mailbox_${sha256(address(agent, session)).slice(0, 24)}`
// A mailbox that lapsed keeps its queued messages for the same session's return, with no time limit (#1432): a lapse is
// not the end of a session. Only its SessionEnd (endMailbox) rejects them.
export const expireMailboxes = (state: MessageState, now: number): MessageState => {
  const expired = state.mailboxes?.filter(one => one.expires <= now) ?? []
  if (expired.length === 0) return state
  return { ...expired.reduce((next, one) => disconnectMessages(next, one.id, now, 'lapsed'), state), mailboxes: state.mailboxes!.filter(one => one.expires > now) }
}
// The same session is back: what its lapsed mailbox kept queued no longer waits for it to come back.
const unlapse = (state: MessageState, id: string): MessageState => state.messages.some(one => one.target === id && one.lapsedAt !== undefined)
  ? { ...state, messages: state.messages.map(one => { if (one.target !== id || one.lapsedAt === undefined) return one; const { lapsedAt: _lapsedAt, ...rest } = one; return rest }) }
  : state
export const enrollMailbox = (state: MessageState, agent: string, session: string, surface: string, now: number, ttlMs: number): MessageState => {
  const next = expireMailboxes(state, now)
  const id = mailboxId(agent, session)
  const mailboxes = next.mailboxes ?? []
  if (!mailboxes.some(one => one.id === id) && mailboxes.length >= MAILBOX_CAP) throw new Error('MAILBOX_LIMIT')
  const prior = mailboxes.find(one => one.id === id)
  // A lease that ran out takes its owner and any contest with it: otherwise two owners that ever met block this mailbox for good.
  const { mcpOwner: _owner, mcpLeaseUntil: _until, contested: _contested, ...kept } = prior ?? {}
  const entry: Connection = { ...((prior?.mcpLeaseUntil ?? 0) > now ? prior : kept), id, agent, session, surface, turn: 'session', scope: 'mailbox', expires: now + ttlMs, origin: 'local' }
  return { ...unlapse(next, id), mailboxes: [...mailboxes.filter(one => one.id !== id), entry] }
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
// An agy TUI turn-end hold (scripts/hook-delivery.ts, #2045) looks at the board about every 2 s while it waits; its session's
// route reads `now` for three looks' time after the last one, so one lost look does not flip the card, and a hold that ended
// is no longer offered within about six seconds. Kept in the board's memory only.
export const HOLD_ALIVE_MS = 6_000
// The agy turn-end hold's step rule (#2078). Its end, a ping of at most 250 ms and then a last mailbox poll of at least 300 ms,
// always has STOP_WAIT_END_MS kept back, whatever its other steps cost; a look at the board takes at most STOP_WAIT_LOOK_MS (two
// pings of 250 ms). Every fifth round looks at the board before it polls; a round without the time for its step ends the wait.
export const STOP_WAIT_END_MS = 600
export const STOP_WAIT_LOOK_MS = 500
export type StopWaitStep = { do: 'look' } | { do: 'poll'; left: number } | { do: 'end' }
export const stopWaitStep = (iter: number, hasLooked: boolean, now: number, hookDeadline: number): StopWaitStep => {
  const left = hookDeadline - now - STOP_WAIT_END_MS
  if (iter % 5 === 0 && !hasLooked) return left >= STOP_WAIT_LOOK_MS ? { do: 'look' } : { do: 'end' }
  return left >= 300 ? { do: 'poll', left } : { do: 'end' }
}
// The owner's plan: a conversation is woken only once it has been idle this long after its turn's end, counted once every
// Stop of its turn log is settled (#1890). No shorter wait is shown safe: with 1 s every send in a live run started a new
// turn, but 6 of 9 of those turns took the message (docs/validation/2026-12-02-antigravity-wake-delay-live.md), and delivery
// is what counts. The take that misses on a busy computer is #2175.
export const WAKE_IDLE_MS = 10_000
// Antigravity's own hooks keep one append-only turn log per conversation (#1396, D2): a turn-start hook appends the line
// `S <token>`, a Stop hook reads the log's size as its first act and later appends `E <size> <at> <token>`, which ends every
// start that begins before that size. Each line is one write, and each write is read from its own bytes only (#1890):
// nothing appended after it changes how it reads. A start's write begins with its S, and no other write holds that letter,
// so one that put even its first byte in the log is one start, at that byte. A Stop's write, and an end mark's, begins with
// a newline and counts once its text is whole through its token, with or without the newline after it; a cut one never
// becomes whole, since no write begins with a character that could continue it. A start sends its number, its place among
// the starts, with its take. The order comes from the hooks' own sequence, not from any clock; a progress report says
// nothing of it, since a model may report waiting before its turn ends. As its last act the Stop's worker appends the end
// mark `ER <size> <token>`, with the size and the token of its own Stop line (#1890). A Stop's `at` only an older board
// reads, and that board ignores the end mark as it does every other `E` line.
// `stops` is every stop line, in the order they landed: where it begins, and whether an end mark with its token follows it.
export type StopLine = { line: number; isReturned: boolean }
export type TurnOrder = { started: number; stopped: number; stops: readonly StopLine[] }
// What the board reads of a log: the order, and the length of the text it was read from, which a wake-attempt compares with
// the log's size a second time.
export type TurnLog = TurnOrder & { size: number }
// The log as the running board reads it now; undefined when there is none or it cannot be read, which holds a wake. `idle` is
// how long the wait after that log's Stops has run on the board's clock (idleOfStop); without it no wake is due.
export type TurnsOfSession = (agent: string, session: string) => (TurnLog & { idle?: number }) | undefined
// A stop and an end mark at the start of a line, whole once their text is: the token has a fixed length, and what follows
// it does not matter. Any other line that begins with E is ignored.
const STOP_LINE = /^E (\d{1,16}) (\d{1,16}) ([0-9a-f]{32})/
const RETURN_LINE = /^ER \d{1,16} ([0-9a-f]{32})/
// Each line of the text, with the index of its first character; the last one is what follows the final newline. The text
// is read as latin1, so a character index is a byte offset.
const forEachLine = (text: string, each: (line: string, from: number) => void): void => {
  for (let from = 0; ;) {
    const end = text.indexOf('\n', from)
    each(text.slice(from, end < 0 ? text.length : end), from)
    if (end < 0) return
    from = end + 1
  }
}
// Where the starts of a log begin, in order: one at each S. A line with no S that is not blank and does not begin with E is
// unknown bytes and one start too, from the newline before it, so anything unknown holds a wake.
const startsOfLog = (text: string): number[] => {
  const starts: number[] = []
  forEachLine(text, (line, from) => {
    let at = line.indexOf('S')
    if (at < 0 && line !== '' && !line.startsWith('E')) starts.push(Math.max(0, from - 1))
    for (; at >= 0; at = line.indexOf('S', at + 1)) starts.push(from + at)
  })
  return starts
}
// The turn log as one pure read. A stop's size is at most its own offset, that of the newline its write begins with, since
// the size is read before the line is appended and the log only grows; a line that names a size past itself is a forgery or
// a fault and is ignored. `stopped` counts the starts that begin before the largest size any stop named. An end mark counts
// for the earlier stop lines with its token, so one whose worker's line never landed counts for none.
export const turnsOfLog = (text: string): TurnLog => {
  let largest = 0
  const stops: StopLine[] = []
  // By token, the stop lines still without an end mark.
  const unmarked = new Map<string, StopLine[]>()
  forEachLine(text, (line, from) => {
    const offset = Math.max(0, from - 1)
    const mark = RETURN_LINE.exec(line)
    if (mark !== null) {
      for (const stop of unmarked.get(mark[1]!) ?? []) stop.isReturned = true
      unmarked.delete(mark[1]!)
      return
    }
    const found = STOP_LINE.exec(line)
    if (found === null) return
    const size = Number(found[1]), at = Number(found[2])
    if (!Number.isSafeInteger(size) || !Number.isSafeInteger(at) || size > offset) return
    largest = Math.max(largest, size)
    const stop = { line: offset, isReturned: false }, same = unmarked.get(found[3]!)
    stops.push(stop)
    if (same === undefined) unmarked.set(found[3]!, [stop]); else same.push(stop)
  })
  const starts = startsOfLog(text)
  return { started: starts.length, stopped: starts.filter(at => at < largest).length, stops, size: text.length }
}
// The board's record of a conversation's stop lines (#1890), on its own monotonic clock and never a wall clock: for each,
// by where it begins, the clock at which its worker can no longer be running. That is the first poll that read its end
// mark, and at the latest the Stop hook's timeout after the first poll that read the line (an older worker, one stopped
// before its last act, a mark that could not be written). No line is picked as the one that ended the turn: the order lines
// and marks land in says nothing of which worker returns last.
export type StopSight = ReadonlyMap<number, number>
export const sightOfStop = (before: StopSight | undefined, turns: TurnLog, clock: number, hookTimeout: number): StopSight =>
  new Map(turns.stops.map(stop => {
    const latest = before?.get(stop.line) ?? clock + hookTimeout
    return [stop.line, stop.isReturned ? Math.min(latest, clock) : latest]
  }))
// How long the idle wait has run: since the last of the log's stop lines was settled so, and below zero while one is not.
// Undefined until a poll has read every one of them; the log only grows, so the newest tells that.
export const idleOfStop = (sight: StopSight | undefined, turns: TurnLog, clock: number): number | undefined => {
  const newest = turns.stops.at(-1)
  if (newest === undefined || sight?.has(newest.line) !== true) return undefined
  let settled = -Infinity
  for (const at of sight.values()) settled = Math.max(settled, at)
  return clock - settled
}
// The place of the start `S <token>` among the starts, counted as turnsOfLog counts them; undefined when it is not there.
export const startOrdinal = (text: string, token: string): number | undefined => {
  const index = startsOfLog(text).findIndex(at => text.startsWith(`S ${token}`, at))
  return index < 0 ? undefined : index + 1
}
// The board keeps the highest number a take sent, so a turn whose file write failed still reads as started.
// Only a read of the turn log itself (`isClearingUnknown`) clears `isBusyUnknown`, so a delayed older `seq` never clears it (#2116).
export const markBusy = (state: MessageState, agent: string, session: string, seq: number, isClearingUnknown = false): MessageState => {
  const id = mailboxId(agent, session), mailboxes = state.mailboxes ?? []
  return mailboxes.some(one => one.id === id) ? { ...state, mailboxes: mailboxes.map(one => {
    if (one.id !== id) return one
    const { isBusyUnknown: unknown, ...rest } = one
    return { ...rest, ...(unknown === true && !isClearingUnknown ? { isBusyUnknown: true as const } : {}), busySeq: Math.max(one.busySeq ?? 0, seq) }
  }) } : state
}
// An Antigravity app take whose turn log could not be read holds wakes until a poll reads the log and raises busySeq (#2116).
export const markBusyUnknown = (state: MessageState, agent: string, session: string): MessageState => {
  const id = mailboxId(agent, session), mailboxes = state.mailboxes ?? []
  return mailboxes.some(one => one.id === id) ? { ...state, mailboxes: mailboxes.map(one => one.id === id ? { ...one, isBusyUnknown: true as const } : one) } : state
}
// Clears pending `isBusyUnknown` flags once the conversation's turn log becomes readable, pinning busySeq to started + 1 (#2116).
export const resolveBusyUnknown = (state: MessageState, now: number, turnsOfSession?: TurnsOfSession): MessageState => {
  const pending = (state.mailboxes ?? []).filter(box => box.isBusyUnknown === true && box.agent === 'antigravity' && box.expires > now)
  if (pending.length === 0 || turnsOfSession === undefined) return state
  let next = state
  for (const box of pending) {
    const turns = turnsOfSession(box.agent, box.session)
    if (turns !== undefined) next = markBusy(next, box.agent, box.session, turns.started + 1, true)
  }
  return next
}
// A message the board sent on the app's route that goes in at once; agy TUI runs no sidecar.
const isWakeMessage = (one: Message): boolean => one.to.startsWith('antigravity:') && one.line === 'now' && one.surface === SURFACE_IDS.antigravityIde
// A failed wake that never reached Antigravity: its executable never started, or there was no conversation to send to. After
// a TIMEOUT or a non-zero exit agentapi ran, so the line may have reached it and started a turn (#1609).
const UNSENT_WAKE_ERRORS: readonly string[] = ['SPAWN_FAILED', 'INVALID_CONVERSATION']
const isUnsentWake = (one: Message): boolean => one.wake === 'failed' && UNSENT_WAKE_ERRORS.includes(one.wakeError ?? '')
// Worked out from the message, so the board keeps no nonce of its own; the hash never leaves the board.
const wakeNonce = (one: Message): string => sha256(`wake:${one.id}:${one.hash}`).slice(0, 16)
// The nonce of the claim the wake looks ahead to; that claim is never saved.
const PROBE_NONCE = '000000'
// The number of the turn whose Stop a wake for this message would follow, or undefined when none is due.
const wakeStop = (state: MessageState, one: Message, now: number, turnsOfSession: TurnsOfSession): number | undefined => {
  if (one.status !== 'queued' || one.woke !== undefined || !isWakeMessage(one)) return undefined
  const box = state.mailboxes?.find(mailbox => mailbox.id === one.target && mailbox.surface === one.surface && mailbox.expires > now)
  if (box === undefined || box.isBusyUnknown === true) return undefined
  // Idle only when every recorded turn (and any Stop-before-start conversation) has settled without an active turn or unread log.
  // Not covered (an Edge): a Stop whose size read comes after the next turn's start line landed ends that turn while it runs;
  // only a turn number in the Stop's own input, or the app waiting for its Stop hook, closes that. Antigravity 2.36.0 started
  // no turn during a slowed Stop in a live run (2026-12-02), and its hook inputs carry no turn id.
  const turns = turnsOfSession(box.agent, box.session)
  if (turns === undefined || turns.stops.length === 0 || turns.stopped !== Math.max(turns.started, box.busySeq ?? 0) || turns.idle === undefined || turns.idle < WAKE_IDLE_MS) return undefined
  // One wake per Stop: a wake started since then has its turn to run. One that never reached Antigravity started no turn,
  // so it holds no other message's wake; while its own message stays queued, the take order below still keeps that one
  // first, and once it is dismissed the next message gets its own wake (#1609).
  if (state.messages.some(other => other.to === one.to && other.wakeAfter !== undefined && other.wakeAfter >= turns.stopped && !isUnsentWake(other))) return undefined
  // Only the message the next turn's hook takes: a wake for any other would start a turn that hands that one over instead.
  return claimMessages(state, box, now, PROBE_NONCE).messages[0]?.id === one.id ? turns.stopped : undefined
}
// The queued messages an earlier wake that may have reached Antigravity (sent, started, or failed after agentapi ran) keeps
// from a wake of their own until that turn's Stop, as wakeStop's one wake per Stop does, so they wait for the conversation's
// next turn (#1609); a turn log that cannot be read holds them too, as it holds a wake. Only the board sends on the wake
// route and it keeps one open message per session (PAIR_OPEN_CAP), so the earlier wake's message is no longer queued.
export const heldWakes = (state: MessageState, now: number, turnsOfSession: TurnsOfSession): ReadonlySet<string> => {
  const held = new Set<string>()
  for (const one of state.messages) {
    if (one.status !== 'queued' || one.woke !== undefined || !isWakeMessage(one)) continue
    const holding = state.messages.filter(other => other !== one && other.to === one.to && other.wakeAfter !== undefined && !isUnsentWake(other))
    if (holding.length === 0) continue
    const box = state.mailboxes?.find(mailbox => mailbox.id === one.target && mailbox.surface === one.surface && mailbox.expires > now)
    if (box === undefined) continue
    const turns = turnsOfSession(box.agent, box.session)
    if (turns === undefined || holding.some(other => (other.wakeAfter ?? 0) >= turns.stopped)) held.add(one.id)
  }
  return held
}
// What a card says of a queued message's wake: the sidecar's report, a start with no report yet, that a failed wake holds
// it (heldWakes), or, while no sidecar polls, that the message waits for the next turn.
export const shownWake = (one: Message, isOn?: boolean, isHeld = false): 'sent' | 'failed' | 'started' | 'off' | 'held' | undefined =>
  one.status !== 'queued' || !isWakeMessage(one) ? undefined : one.wake ?? (one.woke !== undefined ? 'started' : isOn === false ? 'off' : isHeld ? 'held' : undefined)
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
  return one.wake !== undefined ? { state, result: { ok: true } } : marked(one, { wake: body.status as 'sent' | 'failed', ...(body.status === 'failed' && typeof body.error === 'string' ? { wakeError: body.error } : {}) })
}
