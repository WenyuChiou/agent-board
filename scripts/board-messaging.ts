import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { type BigIntStats, closeSync, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { request } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { acceptMailboxMessage, attemptMailboxMessage, endMailbox, enrollMailbox, enrollMcp, expireMailboxes, heldWakes, HOLD_ALIVE_MS, MAILBOX_CAP, mailboxId, markBusy, markBusyUnknown, releaseMailboxMessage, resolveBusyUnknown, shownWake, SIDECAR_ALIVE_MS, startOrdinal, takeMailboxMessage, turnsOfLog, wakeAction, type TurnLog, type TurnsOfSession, idleOfStop, sightOfStop, type StopSight } from '../hooks/hook-messages'
import { HOOK_TIMEOUTS } from '../hooks/hook-safety'
import { address, claimMessages, deliveryText, disconnectMessages, dismissMessage, dropTurnHolds, FINISHED_KEEP_COUNT, HOLD_REASONS, holdRoutes, HOP_LIMIT, isAnswersId, isFinished, isHostTurn, isMailboxSurfaceLost, isMailboxTarget, MAILBOX_REDELIVERIES, messageFields, messageId, messageReceipt, messageText, observeSession, OPEN_CAP, openAnswer, originOf, pruneMessages, queueMessage, rebindMessages, renewTurnHolds, restartMessages, returnUnheld, ROUTE_LINES, sendDecision, settleDone, shownMessage, sidecarRoutes, SURFACE_IDS, textHash } from '../hooks/messaging'
import type { TakeTurn } from '../hooks/hook-messages'
import type { ReceiverRoutes, RouteLine, RowState } from '../hooks/messaging'
import type { Connection, DoneReport, HoldReason, Message, MessageState, ProgressBinding, SessionExpectation } from '../hooks/messaging'
import { STALE_MS } from '../hooks/parse'
import { isClaimRef, isTurnNumber, parseMessageStore, queuedMessagingOf, shownMessages, storedMessageState } from '../hooks/queued-store'
import { isTimeout, privateFolder, takePrivateFolderHandoff } from './private-folder'
import { workspaceDigest } from './folder-identity'
import { CLAIM_RETRY_MS, claimMessageStore, patiently } from './message-store-claim'
import { readSettings } from './settings-file'
import type { MessageStoreClaim } from './message-store-claim'
import { createCodexAppWait } from './codex-app-wait'
import { isLeaseOver } from '../hooks/messaging'

export { isClaimRef, parseMessageStore }

// A peer sender is 'unverified' or one session's address. Anything else is refused before it is saved,
// because the store's own reader would refuse it on the next start.
const peerSender = (from: unknown): string => {
  if (from === 'unverified') return from
  try {
    if (typeof from !== 'string' || from.length > 300) throw new Error()
    const split = from.indexOf(':')
    if (split < 1 || address(messageId(from.slice(0, split)), messageId(from.slice(split + 1))) !== from) throw new Error()
    return from
  } catch { throw new Error('INVALID_SENDER') }
}

export const mailboxAction = (state: MessageState, action: string, body: Record<string, unknown>, now: number, turnsOfSession?: TurnsOfSession) => {
  const agent = messageId(body.agent), session = messageId(body.session)
  if (action === 'mcp-enroll') {
    messageFields(body, ['agent', 'session', 'surface', 'owner', 'folderDigest', 'until'])
    if (typeof body.owner !== 'string' || !/^[1-9][0-9]*:[^\r\n\0]{1,100}$/.test(body.owner) || typeof body.folderDigest !== 'string' || !/^[0-9a-f]{64}$/.test(body.folderDigest) || typeof body.until !== 'number' || !Number.isFinite(body.until) || body.until <= now) throw new Error('INVALID_ENROLLMENT')
    const next = enrollMcp(state, agent, session, messageText(body.surface, 100), body.owner, body.folderDigest, body.until, now, STALE_MS)
    return { state: next, result: { contested: next.mailboxes!.find(one => one.id === mailboxId(agent, session))!.contested === true } }
  }
  if (action === 'mailbox-turn') {
    messageFields(body, ['agent', 'session', 'surface', 'before', 'isRestricted', 'ref', 'seq', 'hostTurn', 'stepEnd'])
    if (body.ref !== undefined && !isClaimRef(body.ref)) throw new Error('INVALID_REF')
    if (body.seq !== undefined && (agent !== 'antigravity' || !isTurnNumber(body.seq))) throw new Error('INVALID_MAILBOX_CALL')
    // The turn a hook names and whether it takes at a step end (#319). A step-end take always names its claim.
    if (body.hostTurn !== undefined && !isHostTurn(body.hostTurn) || body.stepEnd !== undefined && (body.stepEnd !== true || body.ref === undefined)) throw new Error('INVALID_TURN')
    if (body.isRestricted === true && (state.mailboxes?.find(one => one.id === mailboxId(agent, session))?.mcpLeaseUntil ?? 0) > now) throw new Error('NO_LEASE')
    const surface = messageText(body.surface, 100)
    const isUnnumberedApp = agent === 'antigravity' && body.seq === undefined && (surface === SURFACE_IDS.antigravityIde || surface === SURFACE_IDS.unknown)
    // Antigravity's turn has started, whether or not this take still reaches its hook in time (#1396, #2116).
    const busy = (changed: MessageState): MessageState => {
      if (typeof body.seq === 'number') return markBusy(changed, agent, session, body.seq)
      if (!isUnnumberedApp) return changed
      const turns = turnsOfSession?.(agent, session)
      return turns === undefined ? markBusyUnknown(changed, agent, session) : markBusy(changed, agent, session, turns.started + 1, true)
    }
    if (body.before !== undefined && (typeof body.before !== 'number' || now > body.before)) {
      const hasLive = state.mailboxes?.some(one => one.id === mailboxId(agent, session) && one.expires > now) === true
      const base = !hasLive && (typeof body.seq === 'number' || isUnnumberedApp) ? enrollMailbox(state, agent, session, surface, now, STALE_MS) : state
      return { state: busy(base), result: { message: null } }
    }
    const next = takeMailboxMessage(state, agent, session, surface, now, STALE_MS, randomBytes(3).toString('hex'), body.ref, {
      ...(body.hostTurn === undefined ? {} : { hostTurn: body.hostTurn }), ...(body.stepEnd === true ? { isStepEnd: true } : {}),
    })
    return { state: busy(next.state), result: { message: next.message } }
  }
  if (action === 'mailbox-release') {
    messageFields(body, ['agent', 'session', 'ref', 'unsent'])
    if (!isClaimRef(body.ref)) throw new Error('INVALID_REF')
    if (body.unsent !== undefined && body.unsent !== true) throw new Error('INVALID_REF')
    if (agent === 'codex' && body.unsent === true && state.messages.some(one => one.to === address(agent, session) && one.surface === SURFACE_IDS.codexApp && one.ref === body.ref && one.attempted !== undefined)) throw new Error('CLAIM_LOST')
    const next = releaseMailboxMessage(state, agent, session, body.ref, now, body.unsent === true)
    // OpenCode's plugin must be told when a release changed nothing: a started wake (WAKE_STARTED) or a claim the
    // board no longer holds (NOT_HELD). The other hooks have always been answered ok, and still are.
    if (agent === 'opencode' && next === state) throw new Error(state.messages.some(one => one.target === mailboxId(agent, session) && one.ref === body.ref && one.attempted !== undefined && one.status === 'uncertain' && one.error === '') ? 'WAKE_STARTED' : 'NOT_HELD')
    return { state: next, result: { ok: true } }
  }
  if (action === 'mailbox-attempt') {
    messageFields(body, ['agent', 'session', 'ref'])
    if (!isClaimRef(body.ref)) throw new Error('INVALID_REF')
    if (agent !== 'opencode') throw new Error('INVALID_MAILBOX_CALL')
    return { state: attemptMailboxMessage(state, agent, session, body.ref, now), result: { ok: true } }
  }
  if (action === 'mailbox-printed') {
    messageFields(body, ['agent', 'session', 'ref', 'id', 'nonce'])
    const one = state.messages.find(message => message.id === body.id && message.to === address(agent, session))
    if (agent !== 'codex' || one?.surface !== SURFACE_IDS.codexApp || !isClaimRef(body.ref) || one.ref !== body.ref || one.nonce !== body.nonce
      || one.status !== 'uncertain' || one.error !== '' || one.awaitsStart !== true && one.attempted === undefined || isLeaseOver(one, now)) throw new Error('CLAIM_LOST')
    // The board saves the mark before it answers, so a hook whose answer was lost asks again: the same live claim, already
    // marked, is answered as the first ask was, and keeps its first mark (#1840).
    if (one.attempted !== undefined) return { state, result: { ok: true } }
    const { awaitsStart: _unprinted, ...printed } = one
    return { state: { ...state, messages: state.messages.map(message => message === one ? { ...printed, attempted: now } : message) }, result: { ok: true } }
  }
  // OpenCode's plugin takes only while a session is idle, so a busy session opens or renews its mailbox with this, which
  // claims nothing (#1366): the board can then queue a message for it, and a turn longer than the mailbox's life keeps it.
  // Antigravity's turn end opens it too, for a turn that started before any board made the messages folder (#1838).
  if (action === 'mailbox-open') {
    messageFields(body, ['agent', 'session', 'surface'])
    if (agent !== 'opencode' && agent !== 'antigravity') throw new Error('INVALID_MAILBOX_CALL')
    // The surface is checked first, so a call without one is refused whether or not the session has a mailbox (codex_1047).
    const named = messageText(body.surface, 100)
    // Antigravity's turn end opens a mailbox the session lacks; a live one keeps the surface its last turn start gave it, so
    // a late turn end from the app never moves a session that agy TUI has started since (codex_1043).
    const live = agent === 'antigravity' ? state.mailboxes?.find(one => one.id === mailboxId(agent, session) && one.expires > now) : undefined
    return { state: enrollMailbox(state, agent, session, live?.surface ?? named, now, STALE_MS), result: { ok: true } }
  }
  messageFields(body, action === 'mailbox-end' ? ['agent', 'session'] : action === 'mailbox-ack' ? ['agent', 'session', 'id', 'nonce', 'reply'] : ['agent', 'session', 'id', 'nonce', 'awaitsAck'])
  const target = state.mailboxes?.find(one => one.id === mailboxId(agent, session))
  if (action === 'mailbox-ack' && !target) throw new Error('OFFLINE')
  const next = action === 'mailbox-end' ? endMailbox(state, agent, session, now)
    : action === 'mailbox-ack' ? messageReceipt(state, target!, { id: body.id, nonce: body.nonce, reply: body.reply, status: 'acknowledged' }, now)
      : acceptMailboxMessage(state, agent, session, messageId(body.id), messageText(body.nonce, 6), now)
  return { state: body.awaitsAck === true ? { ...next, messages: next.messages.map(one => one.id === body.id ? { ...one, awaitsAck: true } : one) } : next, result: { ok: true } }
}

const LEASE_MS = 15_000
// A message an automatic receiver left queued waits this long for the next automatic receiver of its session, then is
// refused as any receiver's is (#318): a session that ended meanwhile has no receiver left to say so.
const LEFT_MS = 10 * 60_000
const LOCK_WRITE_MS = 5_000
const same = (a: string, b: string): boolean => {
  const left = Buffer.from(a), right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}
// keepsQueued: an automatic receiver (registered `unclaimed`); its leaving leaves its queued messages queued (#318).
// marksStart: a receiver that says `starting` right before it asks its host for anything, so a claim it never said that
// for was never started (#1507).
type Live = Connection & { secret: string; keepsQueued?: boolean; marksStart?: boolean }
// On Windows a virus scanner or indexer can hold a file just written, and a rename onto it then
// fails for a moment. A short wait clears it, so the store is called busy only if it stays busy.
const RENAME_WAITS_MS = [10, 25, 50, 100]
// The longest a hook that holds the store's claim still waits to save and let go, when Windows holds each file: its claim is
// read twice and removed once, and the store is placed once.
export const STORE_SAVE_MS = 3 * CLAIM_RETRY_MS + RENAME_WAITS_MS.reduce((sum, wait) => sum + wait, 0)
// The question ledger's temp file is flushed to disk before it is placed, so a power loss cannot leave an empty or partial file
// under the ledger's name (#2628). A flush that fails throws, and the caller's placing never runs: the old ledger stays. The open
// waits out the same short holds the rename does (a scanner on Windows), so the ledger is called busy only if it stays busy.
export const flushFile = (file: string): void => {
  let fd = -1
  for (let attempt = 0; fd < 0; attempt++) {
    try {
      fd = openSync(file, 'r+')
    } catch (error) {
      const wait = RENAME_WAITS_MS[attempt]
      if (wait === undefined || !['EPERM', 'EBUSY', 'EAGAIN', 'EACCES'].includes(String((error as NodeJS.ErrnoException).code))) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait)
    }
  }
  try { fsyncSync(fd) } finally { closeSync(fd) }
}
const replaceFile = (from: string, to: string): void => {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(from, to)
      return
    } catch (error) {
      const wait = RENAME_WAITS_MS[attempt]
      if (wait === undefined || !['EPERM', 'EBUSY', 'EAGAIN'].includes(String((error as NodeJS.ErrnoException).code))) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait)
    }
  }
}

// Two hubs can find the same dead pid. Only one can move the lock aside, and one that cannot
// read it or finds that another hub had just taken it puts it back.
export const moveLockAside = (lock: string, recorded: string, claim: MessageStoreClaim): boolean => {
  claim.check(dirname(lock))
  const aside = `${lock}.${process.pid}.stale`
  renameSync(lock, aside)
  let moved: string
  try { moved = readFileSync(aside, 'utf8') } catch (error) {
    try { linkSync(aside, lock) } catch {} finally { try { unlinkSync(aside) } catch {} }
    throw error
  }
  if (moved !== recorded) {
    try { linkSync(aside, lock) } catch {} finally { try { unlinkSync(aside) } catch {} }
    return false
  }
  unlinkSync(aside)
  return true
}

// Only a host adapter can register a receiving session. Registrations and secrets die with
// this server; message ids and receipts survive restart so uncertainty is never auto-retried.
// turnsOfSession: an Antigravity conversation's turn log, read fresh at each wake call; none holds every wake.
// clock: the monotonic milliseconds the wake's idle wait runs on (#1890), this process's own unless a test passes one.
// reportedAt: when the session last reported, -1 for never (one answer per question, #1843).
// offering: starts one look at which receivers can still take a message, at the moment of asking (#2037: a closed Codex terminal
// window archived or deleted since its receiver last looked), and returns the answer for each connection. One look serves one
// snapshot, send view or send, and is not kept: the next asks again (#2626). A connection it says no to is not offered to a
// card, a send view or a send, and still holds its session against a second receiver until that receiver lets it go.
export type MessageGate = { routes: readonly ReceiverRoutes[]; stateOfSession: (agent: string, session: string, connections?: readonly Connection[], now?: number) => RowState | undefined; turnsOfSession?: TurnsOfSession; clock?: () => number; reportedAt?: (agent: string, session: string) => number; offering?: () => (connection: { agent: string; session: string; surface: string }) => boolean; codexWaitChanged?: () => void }

const openMessaging = (directory: string, isDefault = false, gate?: MessageGate) => {
  const root = resolve(directory)
  let isFreshDefault = false
  try {
    const isMade = patiently(() => mkdirSync(root, { recursive: true, mode: 0o700 })) !== undefined
    // The default folder the command that started this server has just checked is not checked
    // again (#799); a folder made here is new and is checked in full.
    const handed = takePrivateFolderHandoff(root)
    const trusted = process.platform === 'win32' && isDefault && !isMade ? handed : undefined
    const isCreated = isMade || trusted?.isCreated === true
    isFreshDefault = isDefault && isCreated
    if (lstatSync(root).isSymbolicLink()) throw new Error('UNSAFE_MESSAGE_DIRECTORY')
    // A start that created the folder secures it before any claim file is written inside it.
    // A parallel start that found the default folder already there without a handoff waits if
    // another start is still setting its ACL (#1100), then claims it.
    if (process.platform === 'win32' && trusted === undefined && (isCreated || isDefault)) {
      try {
        privateFolder(root, !isCreated)
      } catch (error) { throw new Error(isTimeout(error) ? 'ACL_CHECK_TIMEOUT' : 'MESSAGE_STORE_ACL', { cause: error }) }
    }
    const claim = claimMessageStore(root)
    try { return openClaimedMessaging(root, claim, isFreshDefault, gate) } catch (error) {
      try { claim.release() } catch (cleanup) { throw new AggregateError([error, cleanup], 'MESSAGE_STORE_CLAIM_BLOCKED') }
      throw error
    }
  } catch (error) {
    if (isFreshDefault) try { rmdirSync(root) } catch {}
    // The line above takes the empty folder away again. A start that had just found it there then misses it (Windows may first
    // refuse it, which patiently waits out): it met another start and nothing is damaged, so it says so and is tried again
    // (#2618). A link to a folder that is not there is no such meeting.
    if (isDefault && (error as NodeJS.ErrnoException).code === 'ENOENT' && lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink() !== true) throw new Error('MESSAGE_STORE_IN_USE', { cause: error })
    throw error
  }
}

// The answers waiting for a session's next turn, read from the store's file without a lock and without writing,
// for the terminal board, --status and --json to count what the page counts (#1296). The file is replaced whole,
// never edited in place, so a read sees one complete save. Nothing (undefined) when the folder holds no store or
// the file cannot be read as one: those surfaces then count every question as waiting, as they did before.
export const readQueuedMessaging = (directory: string, now: number) => {
  try {
    // The server refuses a store folder that is a link; so does this read, and every question then waits (#1276 review).
    if (lstatSync(resolve(directory)).isSymbolicLink()) return undefined
    const found = readSettings(join(resolve(directory), 'messages.json'))
    if (found.kind !== 'ok') return undefined
    return queuedMessagingOf(found.text, now, (agent, session) => readTurnLog(resolve(directory), agent, session))
  } catch { return undefined }
}

// A computer that stops in the middle of a save can leave the file full of zeros, empty or cut short (#2771). The next start of
// the board puts such a file aside under this name and goes on with a new one: it says so for a day and keeps the copy for a week.
// Whole JSON that breaks a rule of the store may come from a newer version: it stays in place and is refused.
const TORN_STORE = /^messages\.json\.torn-(\d{1,15})-\d+$/
const TORN_SAID_MS = 86400000
const TORN_KEPT_MS = 7 * TORN_SAID_MS
const isTornStore = (file: string): boolean => {
  if (lstatSync(file, { throwIfNoEntry: false })?.isFile() !== true) return false
  const text = readFileSync(file, 'utf8')
  try { JSON.parse(text) } catch { return true }
  return false
}

// After such a loss the store no longer knows which messages it had. While the damaged file is kept, an id that a sender names
// and the store does not have may be a message that arrived, so sending it again could deliver it twice.
export const isForgotten = (directory: string, id: string, now: number): boolean => {
  const root = resolve(directory), file = join(root, 'messages.json')
  if (!existsSync(root) || !readdirSync(root).some(name => now - Number(TORN_STORE.exec(name)?.[1] ?? Number.NaN) <= TORN_KEPT_MS)) return false
  return !existsSync(file) || !parseStored(readFileSync(file, 'utf8'), now).messages.some(one => one.id === id)
}

// Any schema or field validation failure in parseMessageStore means a damaged store rather than bad caller input (#2124).
const parseStored = (text: string, now: number): MessageState => {
  try { return parseMessageStore(text, now) } catch { throw new Error('INVALID_MESSAGE_STORE') }
}

// The board's own verdict on its messages file as it is on disk now (#1366): read as readQueuedMessaging reads it, without a
// lock and without writing, and checked by parseMessageStore, as every call that opens the store checks it. mark is the
// sha256 of the text it accepted; null when nothing is at the folder or the folder holds no file. A folder or a file it would
// refuse throws. OpenCode's plugin says nothing about a session only on a text this accepted, so it keeps no copy of these rules.
export const checkStoreFile = (directory: string, now: number): { mark: string | null } => {
  const root = resolve(directory)
  try { if (!lstatSync(root).isDirectory() || lstatSync(root).isSymbolicLink()) throw new Error('BOARD_NOT_RUNNING') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { mark: null }
    throw error
  }
  const found = readSettings(join(root, 'messages.json'))
  if (found.kind === 'missing') return { mark: null }
  if (found.kind !== 'ok') throw new Error('UNSAFE_MESSAGE_FILE')
  parseStored(found.text, now)
  return { mark: createHash('sha256').update(found.text, 'utf8').digest('hex') }
}

const openClaimedMessaging = (root: string, claim: MessageStoreClaim, isFreshDefault = false, gate?: MessageGate) => {
  let isClosed = false
  let isPublished = false
  const requireOpen = (): void => { if (isClosed) throw new Error('MESSAGE_STORE_CLOSED') }
  const file = join(root, 'messages.json')
  const lock = join(root, 'server.lock')
  const owner = join(root, 'server.owner')
  const acquire = (): void => {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 })
        if (readFileSync(lock, 'utf8') !== String(process.pid)) throw new Error('MESSAGE_STORE_IN_USE')
        return
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOENT') continue
        if (code !== 'EEXIST') throw error
      }
      try {
        const recorded = readFileSync(lock, 'utf8')
        // A lock is created empty and its pid written a moment later; an empty one that new is in use.
        if (recorded === '' && Date.now() - statSync(lock).mtimeMs < LOCK_WRITE_MS) throw new Error('MESSAGE_STORE_IN_USE')
        const pid = Number(recorded)
        if (/^[1-9][0-9]*$/.test(recorded) && Number.isInteger(pid) && pid <= 2147483647) {
          try {
            process.kill(pid, 0)
            throw new Error('MESSAGE_STORE_IN_USE')
          } catch (probe) {
            const code = (probe as NodeJS.ErrnoException).code
            if (code === 'EPERM') throw new Error('MESSAGE_STORE_IN_USE')
            if (code !== 'ESRCH') throw probe
          }
        }
        if (!moveLockAside(lock, recorded, claim)) throw new Error('MESSAGE_STORE_IN_USE')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    throw new Error('MESSAGE_STORE_IN_USE')
  }
  // A pause stands beside the store too, so a store that a crash damaged does not lift it (#2771).
  const paused = join(root, 'peer-messages.paused')
  const markPause = (isPaused: boolean): void => {
    if (isPaused !== existsSync(paused)) isPaused ? writeFileSync(paused, '', { mode: 0o600 }) : unlinkSync(paused)
  }
  const release = (): void => { if (existsSync(lock) && readFileSync(lock, 'utf8') === String(process.pid)) unlinkSync(lock) }
  acquire()
  // An owner record belongs only to the lock it was written under.
  try { unlinkSync(owner) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      try { release() } catch {}
      throw error
    }
  }
  let state: MessageState = { messages: [] }
  // When this folder's newest damaged message file was put aside (#2771).
  let tornAt = Number.NEGATIVE_INFINITY
  const connections = new Map<string, Live>()
  const offered = (): Live[] => {
    const isOffered = gate?.offering?.()
    return [...connections.values()].filter(one => isOffered === undefined || isOffered(one))
  }
  // The store's list of live automatic receivers (#2634): an id goes on with the save that rebinds its messages, and off with the save
  // that settles them, so a start after any end of the board keeps what they left. An empty list is not stored.
  const withReceiver = (from: MessageState, id: string, isOn: boolean): MessageState => {
    const listed = from.receivers ?? []
    if (listed.includes(id) === isOn) return from
    const { receivers: _receivers, ...rest } = from
    const next = isOn ? [...listed, id] : listed.filter(one => one !== id)
    return next.length === 0 ? rest : { ...rest, receivers: next }
  }
  // Whether what this connection leaves queued stays queued: only an automatic receiver's, unless its session ended.
  const keepsLeft = (one: Live, isEnded = false): boolean => one.keepsQueued === true && !isEnded
  const expectations = new Map<string, SessionExpectation>()
  // The last time the Antigravity sidecar polled (#1396): kept in memory only, since a poll is a sign of life, not a change.
  let sidecarSeen = Number.NEGATIVE_INFINITY
  const isSidecarOn = (now: number): boolean => now - sidecarSeen <= SIDECAR_ALIVE_MS
  // At most this many holds of one session are kept: a hold's runs end within seconds of each other (#2045).
  const HOLD_RUNS = 4
  // The last look of each agy TUI turn-end hold at the board, by its session's mailbox id and the hook's own run (#2045):
  // memory only, like the sidecar's poll. Two holds of one session can be alive for a moment (Esc, then a fast new turn), so
  // the old one's end word ends only its own run. `isLong`: a hold that ends when the person types in agy (`StopHold`); the
  // 30 s `StopWait` lets typed text wait. A session's newest look says which it is.
  const holdSeen = new Map<string, Map<string, { seen: number; isLong: boolean }>>()
  const holdsOn = (now: number): string[] => {
    for (const [id, runs] of holdSeen) {
      for (const [run, one] of runs) if (now - one.seen > HOLD_ALIVE_MS) runs.delete(run)
      if (runs.size === 0) holdSeen.delete(id)
    }
    return [...holdSeen.keys()]
  }
  const newestHold = (id: string): { seen: number; isLong: boolean } | undefined => {
    let newest: { seen: number; isLong: boolean } | undefined
    for (const one of holdSeen.get(id)?.values() ?? []) if (newest === undefined || one.seen >= newest.seen) newest = one
    return newest
  }
  // The Antigravity wake's idle wait (#1890) runs on a monotonic clock from what the polls first read of a conversation's
  // Stops (sightOfStop), so a wall clock set forward or back neither hurries nor delays it. Kept in memory only: a restarted
  // board waits again. Each poll looks at every app conversation's log, with a message queued or not, so one sent long after
  // a Stop is not made to wait again; a log whose size has not changed is not read again, since the log only grows.
  const clock = gate?.clock ?? (() => performance.now())
  let stops = new Map<string, { size: number; sight: StopSight }>()
  const lookAtStops = (now: number): void => {
    const looked: typeof stops = new Map()
    for (const box of state.mailboxes ?? []) {
      if (box.agent !== 'antigravity' || box.surface !== SURFACE_IDS.antigravityIde || box.expires <= now) continue
      const before = stops.get(box.id)
      if (before !== undefined && turnLogSize(root, box.agent, box.session) === before.size) { looked.set(box.id, before); continue }
      const turns = gate?.turnsOfSession?.(box.agent, box.session)
      // A log that cannot be read holds the wake by itself; once it can, its Stops are still the ones first seen then.
      if (turns !== undefined) looked.set(box.id, { size: turns.size, sight: sightOfStop(before?.sight, turns, clock(), HOOK_TIMEOUTS.antigravity!.timeout) })
      else if (before !== undefined) looked.set(box.id, before)
    }
    stops = looked
  }
  // The log as a wake call reads it, with how long the wait after its Stops has run; only a poll's look starts that wait.
  const waitedTurns = (agent: string, session: string) => {
    const turns = gate?.turnsOfSession?.(agent, session)
    return turns && { ...turns, idle: idleOfStop(stops.get(mailboxId(agent, session))?.sight, turns, clock()) }
  }
  // Every write is pruned first, so the file never holds more than the two caps allow.
  const save = (changed: MessageState, now: number): void => {
    requireOpen()
    const next = pruneMessages(changed, now)
    if (next === state) return
    // An owner whose claim another board retired (after proving it ended, M6) writes nothing.
    claim.check(root)
    const temp = `${file}.${process.pid}.tmp`
    try {
      // A temp file an earlier save could not remove would block every save after it.
      try { unlinkSync(temp) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      writeFileSync(temp, JSON.stringify({ version: 2, ...storedMessageState(next) }), { mode: 0o600, flag: 'wx' })
      replaceFile(temp, file)
      state = next
    } finally {
      // A temp file that cannot go now goes at the next start; the save's own error is the one reported.
      try { if (existsSync(temp)) unlinkSync(temp) } catch {}
    }
  }
  const codexBox = (session: string) => state.mailboxes?.find(one => one.id === mailboxId('codex', session))
  // A Codex app wait's claim goes back to the queue for app quit, without the mark that it was never printed, and without its
  // ACK code: no host saw it, and a board start reads a queued hook message with a code as one a host may have (#1407).
  const giveBackCodex = (session: string, ref: string, now: number, isUnsent = false): void => {
    const released = releaseMailboxMessage(state, 'codex', session, ref, now, isUnsent)
    if (released === state) return
    save({ ...released, messages: released.messages.map((message, index) => {
      if (message === state.messages[index]) return message
      const { awaitsStart: _unprinted, ...queued } = message
      return { ...queued, nonce: '' }
    }) }, now)
  }
  const codexWait = createCodexAppWait((one, question, now) => {
    const box = codexBox(one.session)
    if (box?.waitedQuestion === question || box?.hostTurn !== undefined && box.hostTurn !== one.hostTurn || box?.contested) return false
    const enrolled = enrollMailbox(state, 'codex', one.session, SURFACE_IDS.codexApp, now, STALE_MS)
    save({ ...enrolled, mailboxes: enrolled.mailboxes!.map(box => box.id === mailboxId('codex', one.session) ? { ...box, hostTurn: one.hostTurn, waitedQuestion: question } : box) }, now)
    return true
  }, (one, now) => giveBackCodex(one.session, one.ref, now), gate?.codexWaitChanged, (one, question, now) => {
    // The answer a bound wait takes over (#1840): the board's queued answer to this question for this session, claimed into
    // the wait as `send` claims one on the same-turn route. An answer bound to another turn stays queued.
    const box = codexBox(one.session)
    if (box === undefined || box.hostTurn !== one.hostTurn) return undefined
    const answer = state.messages.find(message => message.from === 'board' && message.to === address('codex', one.session) && message.answers === question
      && message.status === 'queued' && message.surface === SURFACE_IDS.codexApp && (message.boundTurn === undefined || message.boundTurn === one.hostTurn))
    if (answer === undefined) return undefined
    const candidate = { ...answer, target: box.id, turn: box.turn, boundTurn: one.hostTurn }
    const claimed = claimMessages({ ...state, messages: [candidate, ...state.messages.filter(message => message.id !== candidate.id)] }, box, now, randomBytes(3).toString('hex'), one.ref, true)
    const taken = claimed.messages[0]
    if (taken?.id !== candidate.id) return undefined
    // Put first only so the claim picks it; the store keeps the answer where it was.
    save({ ...claimed.state, messages: state.messages.map(message => message.id === taken.id ? taken : message) }, now)
    return taken
  }, (one, now) => {
    // A busy computer can lose a prompt hook's take, so the mailbox may still name an earlier turn (#1840). Each take renews
    // the mailbox for STALE_MS: one last renewed before this Stop started names no newer turn, so this Stop names its own.
    const box = codexBox(one.session)
    if (box?.hostTurn === undefined || box.hostTurn === one.hostTurn || box.expires - STALE_MS >= one.started) return
    save({ ...state, mailboxes: state.mailboxes!.map(other => other === box ? { ...box, hostTurn: one.hostTurn } : other) }, now)
  })
  // A store that cannot be read gives its lock back, so fixing the file is all a retry needs.
  try {
    // A hub killed between writing and renaming leaves its temp file; with the lock held, none is in use.
    for (const name of readdirSync(root)) {
      if (/^(?:messages\.json|server\.owner)\.\d+\.tmp$/.test(name)) try { unlinkSync(join(root, name)) } catch {}
      const torn = TORN_STORE.exec(name)
      if (torn === null) continue
      const at = Number(torn[1]), age = Date.now() - at
      if (age > TORN_KEPT_MS) try { unlinkSync(join(root, name)) } catch {}
      // A name from the future (the clock was set back) says nothing about when.
      if (age >= 0 && at > tornAt) tornAt = at
    }
    if (isTornStore(file)) {
      claim.check(root)
      const now = Date.now()
      // One that cannot be moved is refused below, as any other unreadable store.
      try { replaceFile(file, `${file}.torn-${now}-${process.pid}`); tornAt = now } catch {}
    }
    if (existsSync(file)) {
      if (!lstatSync(file).isFile() || lstatSync(file).isSymbolicLink()) throw new Error('UNSAFE_MESSAGE_FILE')
      state = parseStored(readFileSync(file, 'utf8'), Date.now())
      // Before a mailbox that ran out refuses what it held: a message a hook was handed reads Unsure, not undelivered (#1407).
      state = restartMessages(state, Date.now())
      state = expireMailboxes(state, Date.now())
      // A message an automatic receiver left queued keeps its stamp across a restart of the hub; expire() refuses it on time.
      // A lapsed mailbox's queued message stays queued for its session's return, with no time limit (#1432).
      // The ids the store recorded as live automatic receivers were cut off with the board: what they left is kept like a goodbye's: a queued
      // message with no stamp is stamped with this start, and one that has a stamp keeps it, so a restart never restarts its 10 minutes (#2634).
      const recorded = state.receivers ?? []
      for (const id of new Set(state.messages.map(one => one.target))) {
        const isLapsed = isMailboxTarget(id) && state.messages.some(one => one.target === id && one.status === 'queued' && one.lapsedAt !== undefined)
        if (!state.mailboxes?.some(one => one.id === id)) state = disconnectMessages(state, id, Date.now(), isLapsed ? 'lapsed' : recorded.includes(id) || state.messages.some(one => one.target === id && one.status === 'queued' && one.leftAt !== undefined))
      }
      const { receivers: _recorded, ...cleared } = state
      state = cleared
      // Persist reconciliation even if a server closes before a browser polls it again.
      const next = state
      state = { messages: [] }
      save(next, Date.now())
      // The board opens without it as well, and the next start or the next pause tries again.
      try { markPause(state.pausePeerMessages === true) } catch {}
    } else if (existsSync(paused)) save({ ...state, pausePeerMessages: true }, Date.now())
  } catch (error) {
    release()
    throw error
  }
  // A connection goes only once its messages' new states are on disk.
  const expire = (now: number): void => {
    const gone = [...connections.values()].filter(one => one.expires <= now)
    let next = gone.reduce((sum, one) => withReceiver(disconnectMessages(sum, one.id, now, keepsLeft(one)), one.id, false), state)
    // A message left queued is refused LEFT_MS after the stamp it carries. A later automatic receiver took over (and
    // unstamped) what it could; a save that failed here is tried again at the next request, which comes through here.
    for (const id of new Set(next.messages.filter(one => one.status === 'queued' && one.leftAt !== undefined && now - one.leftAt >= LEFT_MS).map(one => one.target))) next = disconnectMessages(next, id, now)
    save(expireMailboxes(next, now), now)
    for (const one of gone) connections.delete(one.id)
  }
  // A closed Codex terminal window's resume connection takes an agent's message only when the card would send it (#2037): the
  // same decision the board's own send makes, so a row at work, or ended another way, is refused. Other connections keep their
  // own rules.
  const checkCliResume = (target: { id: string; agent: string; surface?: string }, now: number): void => {
    if (!('surface' in target) || target.agent !== 'codex' || target.surface !== SURFACE_IDS.codexCli) return
    const liveOffered = offered()
    const decision = sendDecision(target.id, liveOffered, state.mailboxes ?? [], (agent, session) => gate?.stateOfSession(agent, session, liveOffered, now), gate?.routes ?? [], now)
    if (!decision.canSend) throw Object.assign(new Error(decision.reason === 'CONTESTED' ? 'CONTESTED' : decision.reason === 'OFFLINE' || decision.reason === 'NO_TARGET' ? 'OFFLINE' : 'NO_RECORDED_ROUTE'), { decision })
  }
  const authenticated = (id: unknown, secret: unknown, now: number): Live => {
    const one = connections.get(messageId(id))
    if (!one || typeof secret !== 'string' || !same(one.secret, secret) || one.expires <= now) throw new Error('CONNECTOR_NOT_CONNECTED')
    return one
  }
  return {
    // Whether a damaged message file was replaced within the last day, so a person who was away still reads it (#2771).
    hasLostMessages: (now: number): boolean => now - tornAt < TORN_SAID_MS,
    recordOwner: (port: number, url: string): void => {
      requireOpen()
      const temp = `${owner}.${process.pid}.tmp`
      try {
        try { unlinkSync(temp) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
        writeFileSync(temp, JSON.stringify({ pid: process.pid, port, url }), { mode: 0o600, flag: 'wx' })
        replaceFile(temp, owner)
      } finally {
        try { if (existsSync(temp)) unlinkSync(temp) } catch {}
      }
    },
    // The owner record goes out before the page is announced (#1472), so only an announced page keeps a folder this
    // start made: a start whose address file then fails still leaves nothing behind.
    markPublished: (): void => { isPublished = true },
    // What the connection's last poll said holds it (#1511), so the page server can wake open board requests when it changes.
    // A look from a hold: only a live agy TUI mailbox of this board counts, so a malformed id or any other mailbox changes nothing.
    // `run`: the hook's own hold ('' from a hook that names none); a session keeps at most HOLD_RUNS of them, the newest.
    holdLook: (id: unknown, now: number, isLong = false, run = ''): boolean => {
      if (typeof id !== 'string' || !isMailboxTarget(id) || !state.mailboxes?.some(one => one.id === id && one.agent === 'antigravity' && one.surface === SURFACE_IDS.antigravityTui && one.expires > now)) return false
      const runs = holdSeen.get(id) ?? new Map<string, { seen: number; isLong: boolean }>()
      runs.delete(run)
      while (runs.size >= HOLD_RUNS) runs.delete(runs.keys().next().value as string)
      runs.set(run, { seen: now, isLong })
      holdSeen.set(id, runs)
      return true
    },
    // A hold that says it ended: its session reads `nextTurn` again at once, unless a newer hold of the session still looks.
    holdEnd: (id: unknown, run = ''): boolean => {
      if (typeof id !== 'string') return false
      const runs = holdSeen.get(id)
      if (runs === undefined || !runs.delete(run)) return false
      if (runs.size === 0) holdSeen.delete(id)
      return true
    },
    // When a live hold stops reading `now` unless it looks again, or null when it is not live; a hold past its time is forgotten.
    holdUntil: (id: string, now: number): number | null => {
      const seen = holdsOn(now).includes(id) ? newestHold(id)?.seen : undefined
      return seen === undefined ? null : seen + HOLD_ALIVE_MS
    },
    // Whether a session's live hold is the long one, as its newest look says: the card's text changes with it (#2045).
    holdIsLong: (id: string, now: number): boolean => holdsOn(now).includes(id) && newestHold(id)?.isLong === true,
    holdReasonOf: (id: unknown): HoldReason | undefined => typeof id === 'string' ? connections.get(id)?.reason : undefined,
    turnRunningOf: (id: unknown, now?: number): boolean | undefined => {
      const one = typeof id === 'string' ? connections.get(id) : undefined
      return one !== undefined && !one.contested && (now === undefined || one.expires > now) ? one.turnRunning : undefined
    },
    codexWait,
    // Whether a message sent to a session is still open (queued, in doubt or accepted), read from memory: this server alone
    // writes the store while it runs. A receiver whose session has nothing waiting answers its poll without reading the
    // whole board, which every two seconds per session kept a core busy while nothing happened (idle CPU).
    hasWaitingFor: (agent: string, session: string): boolean => {
      const to = address(agent, session)
      return state.messages.some(one => one.to === to && !isFinished(one))
    },
    close: (): void => {
      if (isClosed) return
      codexWait.end(Date.now())
      // Quiesce every store method before releasing the lifetime claim.
      isClosed = true
      try {
        // A lock left behind keeps its owner record for explicit recovery.
        release()
        try { if (JSON.parse(readFileSync(owner, 'utf8')).pid === process.pid) unlinkSync(owner) } catch {}
      } finally {
        try { claim.release() } finally {
          // A default folder made by a start that never published its page leaves nothing behind.
          if (isFreshDefault && !isPublished) try { rmdirSync(root) } catch {}
        }
      }
    },
    // For the last answer of a board that moves (#2146): from memory, so also once closed.
    shown: () => shownMessages(state),
    // done: what the board reads of its Done tasks (doneSettle in hooks/serve.ts), given by a caller that has just read the
    // board, so a hook's take never waits on a read of the board file (#2431). An answer a finished task's last turn did not
    // take is refused here, saved as every other change is.
    snapshot: (now: number, reports: readonly ProgressBinding[] = [], done?: { reports: readonly DoneReport[]; isShown: (questionId: string) => boolean }) => {
      expire(now)
      if (done !== undefined) save(settleDone(state, done.reports, done.isShown, now), now)
      for (const [id, one] of expectations) expectations.set(id, observeSession(one, reports, now))
      const liveOffered = offered()
      const busyTargets = new Set(liveOffered.filter(one => !one.contested && (one.agent || 'claude') === 'claude' && one.turnRunning === true).map(one => one.id))
      return {
        enabled: true, mailboxes: state.mailboxes ?? [], connections: liveOffered.map(({ secret: _secret, keepsQueued: _keepsQueued, marksStart: _marksStart, ...one }) => one), messages: shownMessages(state, isSidecarOn(now), isSidecarOn(now) && gate?.turnsOfSession !== undefined ? heldWakes(state, now, gate.turnsOfSession) : undefined).map(one => one.status === 'queued' && busyTargets.has(one.target) ? { ...one, isTurnRunning: true as const } : one), sidecar: isSidecarOn(now), holds: holdsOn(now), longHolds: holdsOn(now).filter(id => newestHold(id)?.isLong === true),
        sessions: [
          ...[...expectations.values()].map(one => ({
            id: one.id, agent: one.agent, session: one.session, surface: one.surface,
            status: one.observed !== null ? 'reported' : now >= one.deadline ? 'timed_out' : 'waiting',
            progress: reports.some(report => report.agent === one.agent && report.session === one.session),
            receiving: [...connections.values()].some(live => live.agent === one.agent && live.session === one.session),
          })),
          ...[...connections.values()].filter(live => ![...expectations.values()].some(one => one.agent === live.agent && one.session === live.session)).map(one => ({
            id: one.id, agent: one.agent, session: one.session, surface: one.surface, status: 'connected',
            progress: reports.some(report => report.agent === one.agent && report.session === one.session), receiving: true,
          })),
        ],
      }
    },
    act: (action: string, body: Record<string, unknown>, now: number, reports: readonly ProgressBinding[] = [], isStopping = false) => {
      codexWait.tick(now)
      expire(now)
      if (action === 'peer-pause') {
        messageFields(body, ['isPaused'])
        if (typeof body.isPaused !== 'boolean') throw new Error('INVALID_PAUSE')
        // The file beside the store first: one that cannot go leaves the pause on.
        markPause(body.isPaused)
        save({ ...state, pausePeerMessages: body.isPaused }, now)
        return { ok: true }
      }
      if (action === 'targets') {
        messageFields(body, [])
        return {
          connections: offered().map(({ secret: _secret, keepsQueued: _keepsQueued, marksStart: _marksStart, ...one }) => one),
          mailboxes: state.mailboxes ?? [],
        }
      }
      if (action === 'peer-send') {
        messageFields(body, ['agent', 'session', 'text', 'id', 'from', 'folderDigest', 'crossProject'])
        const agent = messageId(body.agent), session = messageId(body.session)
        if (body.crossProject !== undefined && typeof body.crossProject !== 'boolean') throw new Error('INVALID_CROSS_PROJECT')
        const live = offered().filter(one => one.agent === agent && one.session === session && one.expires > now)
        const mailbox = state.mailboxes?.find(one => one.agent === agent && one.session === session)
        const named = peerSender(body.from)
        const target = live.length > 1 ? { ...live[0]!, contested: true } : live[0] ?? mailbox
        const existing = state.messages.find(one => one.id === body.id)
        // Once a non-moved stop has begun, new sends are refused before storing anything while retained ids keep answering (#2657).
        if (isStopping && !existing) throw new Error('BOARD_STOPPING')
        if (existing && existing.to !== address(agent, session)) throw new Error('ID_CONFLICT')
        // A closed Codex terminal window's resume connection: the card's decision (#2037).
        if (!existing && target !== undefined) checkCliResume(target, now)
        // Nothing here proves who a sender is: every caller holds the same token, so `from` is a claim. A name is kept only where main
        // kept it (#1776): to an MCP mailbox whose own folder digest the caller names, with no live connection to the session and no
        // `crossProject`. A digest taken from a report may let the message in, never a name.
        let from: string
        if (existing) {
          // A retry never works the sender out again: the target may have changed since, and so would the answer.
          if (existing.from !== 'unverified' && existing.from !== named) throw new Error('ID_CONFLICT')
          from = existing.from
        } else {
          if (body.crossProject !== true) {
            const boundDir = reports.find(report => report.agent === agent && report.session === session && typeof report.dir === 'string' && report.dir !== '')?.dir
            const targetDigest = target?.folderDigest ?? mailbox?.folderDigest ?? (boundDir ? workspaceDigest(boundDir) : undefined)
            if (!targetDigest) throw new Error('WORKSPACE_UNKNOWN')
            if (targetDigest !== body.folderDigest) throw new Error('WORKSPACE_MISMATCH')
          }
          from = live.length === 0 && mailbox?.folderDigest !== undefined && mailbox.folderDigest === body.folderDigest && body.crossProject !== true ? named : 'unverified'
        }
        const queued = queueMessage(state, { id: body.id, text: body.text, target: existing?.target ?? target?.id, turn: existing?.turn ?? target?.turn }, from, target, now, 'local', randomBytes(16).toString('hex'))
        save(queued.state, now)
        return shownMessage(queued.message)
      }
      if (action === 'expect') {
        messageFields(body, ['id', 'agent', 'session', 'surface', 'timeoutMs'])
        const id = messageId(body.id), agent = messageId(body.agent), session = messageId(body.session), surface = messageText(body.surface, 100)
        const timeoutMs = body.timeoutMs ?? 60_000
        if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 600_000) throw new Error('INVALID_EXPECTATION_TIMEOUT')
        const existing = expectations.get(id)
        if (existing) {
          if (existing.agent !== agent || existing.session !== session || existing.surface !== surface || existing.deadline - existing.created !== timeoutMs) throw new Error('ID_CONFLICT')
          return { id, deadline: existing.deadline }
        }
        if (expectations.size >= 100) throw new Error('EXPECTATION_LIMIT')
        const baseline = Math.max(-1, ...reports.filter(one => one.agent === agent && one.session === session).map(one => one.updated))
        expectations.set(id, { id, agent, session, surface, created: now, deadline: now + timeoutMs, baseline, observed: null })
        return { id, deadline: now + timeoutMs }
      }
      if (action === 'register') {
        messageFields(body, ['agent', 'session', 'surface', 'turn', 'scope', 'origin', 'connection', 'secret', 'unclaimed', 'marksStart'])
        const agent = messageId(body.agent), session = messageId(body.session), turn = messageId(body.turn), surface = messageText(body.surface, 100)
        const scope = body.scope ?? 'turn'
        if (scope !== 'turn' && scope !== 'session' || scope === 'session' && turn !== 'session') throw new Error('INVALID_CONNECTION_SCOPE')
        const origin = originOf(body.origin)
        // A receiver that restarts presents its old connection and secret: that connection is
        // ended as by a disconnect and the new one takes its place, instead of both being
        // contested. Old credentials whose lease already ran out are simply not needed.
        if ((body.connection === undefined) !== (body.secret === undefined)) throw new Error('CONNECTOR_NOT_CONNECTED')
        const previous = body.connection === undefined ? undefined : connections.get(messageId(body.connection))
        if (previous) {
          if (typeof body.secret !== 'string' || !same(previous.secret, body.secret)) throw new Error('CONNECTOR_NOT_CONNECTED')
          if (previous.agent !== agent || previous.session !== session) throw new Error('REPLACE_MISMATCH')
          save(withReceiver(disconnectMessages(state, previous.id, now, keepsLeft(previous)), previous.id, false), now)
          connections.delete(previous.id)
        }
        if (connections.size >= 100) throw new Error('CONNECTION_LIMIT')
        const matches = [...connections.values()].filter(one => address(one.agent, one.session) === address(agent, session))
        // An automatic receiver asks to join only a session nobody holds, so it never marks a person's own connection contested.
        if (body.unclaimed !== undefined && typeof body.unclaimed !== 'boolean' || body.marksStart !== undefined && typeof body.marksStart !== 'boolean') throw new Error('INVALID_CONNECTION_REQUEST')
        if (body.unclaimed === true && matches.length > 0) throw new Error('TARGET_CLAIMED')
        if (matches.length > 0) save(dropTurnHolds(state, new Set(matches.map(live => live.id))), now)
        for (const live of matches) {
          const { turnRunning: _turn, ...other } = live
          connections.set(live.id, { ...other, contested: true })
        }
        const one: Live = { id: randomBytes(16).toString('hex'), secret: randomBytes(24).toString('base64url'), agent, session, surface, turn, scope, origin, expires: now + LEASE_MS, contested: matches.length > 0, ...(body.unclaimed === true ? { keepsQueued: true } : {}), ...(body.marksStart === true ? { marksStart: true } : {}) }
        // It takes over what an earlier automatic receiver of this session left queued, before it can be polled.
        // Its id goes on the list in this save, before the connection exists: a save that fails leaves no connection (#2634).
        if (one.keepsQueued === true) save(withReceiver(rebindMessages(state, one, id => connections.has(id)), one.id, true), now)
        connections.set(one.id, one)
        // holds: a poll may name the claims its receiver holds (#2751). takesTurnRunning: a Claude session poll may say turnRunning (#2667).
        return { ...one, leaseMs: LEASE_MS, holds: true, takesTurnRunning: true }
      }
      if (action === 'send') {
        const { source, secret, hostTurn, ...input } = body
        if (source === undefined && secret !== undefined) throw new Error('UNKNOWN_FIELD')
        const sender = source === undefined ? undefined : authenticated(source, secret, now)
        const from = sender === undefined ? 'board' : address(sender.agent, sender.session)
        messageFields(input, ['id', 'target', 'turn', 'text', 'answers', 'question'])
        const isKnown = state.messages.some(one => one.id === input.id)
        if (isStopping && !isKnown) throw new Error('BOARD_STOPPING')
        let target = connections.get(String(input.target)) ?? state.mailboxes?.find(one => one.id === input.target)
        let line: RouteLine | undefined, surface: string | undefined
        if (from === 'board' && !isKnown) {
          const liveOffered = offered()
          const decision = sendDecision(String(input.target), liveOffered, state.mailboxes ?? [], (agent, session) => gate?.stateOfSession(agent, session, liveOffered, now), holdRoutes(sidecarRoutes(gate?.routes ?? [], isSidecarOn(now)), holdsOn(now).includes(String(input.target))), now)
          if (!decision.canSend) {
            const code = decision.reason === 'CONTESTED' ? 'CONTESTED' : decision.reason === 'OFFLINE' || decision.reason === 'NO_TARGET' ? 'OFFLINE' : 'NO_RECORDED_ROUTE'
            throw Object.assign(new Error(code), { decision })
          }
          target = decision.target
          line = decision.line
          surface = decision.target.surface
          // One open answer per question (#1843, B3.2): a second answer, from another page or the terminal, is refused with the
          // first one's receipt, so it shows what came of the first instead of starting the question's turn twice.
          if (isAnswersId(input.answers)) {
            const first = openAnswer(state, address(target.agent, target.session), input.answers, gate?.reportedAt?.(target.agent, target.session) ?? -1)
            if (first !== undefined) throw Object.assign(new Error('ANSWER_OPEN'), { receipt: shownMessage(first) })
          }
        }
        // An agent's send made with its own connection meets the same check (#2037).
        else if (from !== 'board' && target !== undefined && !isKnown) checkCliResume(target, now)
        const queued = queueMessage(state, input, from, target, now, sender?.origin ?? 'local', undefined, line, surface)
        if (from === 'board' && target?.agent === 'codex' && target.surface === SURFACE_IDS.codexApp && input.answers !== undefined && hostTurn !== undefined && queued.state !== state) {
          const box = codexBox(target.session)
          const wait = codexWait.current(target.session)
          if (!isHostTurn(hostTurn) || box?.hostTurn !== undefined && box.hostTurn !== hostTurn || wait !== undefined && wait.hostTurn !== hostTurn) throw new Error('TURN_MOVED')
          // Only the press on this question and turn can take the same-turn route. The stored route remains the quit
          // route so a closed connection before the printed mark can put the answer back there.
          if (wait?.question === input.answers && box && box.hostTurn === hostTurn) {
            const candidate = { ...queued.message, target: box.id, turn: box.turn, boundTurn: hostTurn }
            const claimable = { ...queued.state, messages: [candidate, ...queued.state.messages.filter(one => one.id !== candidate.id)] }
            const claimed = claimMessages(claimable, box, now, randomBytes(3).toString('hex'), wait.ref, true)
            const one = claimed.messages[0]
            if (one?.id === candidate.id) {
              save(claimed.state, now)
              codexWait.deliver(wait, one)
              return shownMessage(queued.message)
            }
          }
        }
        save(queued.state, now)
        // The nonce is the receiver's alone; a retried send never learns it. A message to a closed Codex terminal session says so
        // here too, as the board's snapshot does, so the press note reads the background turn's words (#2037).
        return { ...shownMessage(queued.message), ...(queued.message.surface === SURFACE_IDS.codexCli ? { isCliResume: true as const } : {}) }
      }
      if (action === 'dismiss') {
        messageFields(body, ['id'])
        save(dismissMessage(state, messageId(body.id), now), now)
        return { ok: true }
      }
      if (action === 'wake-poll' || action === 'wake-attempt' || action === 'wake-report') {
        // The log as the decision read it: its length is what the attempt compares with the log's size once its start is saved.
        let read: TurnLog | undefined
        if (action === 'wake-poll') {
          lookAtStops(now)
          const resolved = resolveBusyUnknown(state, now, gate?.turnsOfSession)
          if (resolved !== state) save(resolved, now)
        }
        const before = state
        const next = wakeAction(state, action, body, now, (agent, session) => (read = waitedTurns(agent, session)))
        if (action === 'wake-poll') sidecarSeen = now
        if (next.state === state) return next.result
        save(next.state, now)
        // An attempt that says yes has saved its start. The log only grows, so a log of the length the decision read has had no
        // line appended since: the start was saved before any line a turn start appends from here on, which comes after the
        // board's yes. A log of another length, or whose size cannot be read, had a line appended in between, so the start is
        // saved back and the attempt is refused, and the turn's take hands the message over. No lock is read or made (D2, #1396).
        // An undo that cannot be saved is the board's error, so the sidecar runs nothing and the saved start keeps the message
        // to the next turn's take.
        if (action === 'wake-attempt') {
          const one = state.messages.find(message => message.id === body.id)
          const box = one === undefined ? undefined : state.mailboxes?.find(mailbox => mailbox.id === one.target && mailbox.agent === 'antigravity')
          const length = box === undefined ? undefined : turnLogSize(root, box.agent, box.session)
          if (length === undefined || length !== read?.size) {
            save(before, now)
            return { ok: false, code: 'NOT_HELD' }
          }
        }
        return next.result
      }
      if (['mailbox-turn', 'mailbox-release', 'mailbox-attempt', 'mailbox-printed', 'mailbox-open', 'mailbox-accept', 'mailbox-end', 'mailbox-ack', 'mcp-enroll'].includes(action)) {
        if (action === 'mailbox-printed' && (typeof body.session !== 'string' || !codexWait.hasClaim(body.session, body.ref))) throw new Error('CLAIM_LOST')
        // A Stop hook whose printed mark it could not see confirmed gives the claim back as unsent (#1840): the mark may be saved,
        // but only this hook knows nothing reached the host, it asks only before it prints, and it prints nothing after. Only
        // the holder of the live wait's claim can; any other unsent release of a marked Codex app claim is still refused.
        if (action === 'mailbox-release' && body.agent === 'codex' && body.unsent === true && typeof body.session === 'string' && codexWait.hasClaim(body.session, body.ref)) {
          messageFields(body, ['agent', 'session', 'ref', 'unsent'])
          giveBackCodex(body.session, body.ref as string, now, true)
          return { ok: true }
        }
        if (action === 'mailbox-turn' && body.agent === 'codex' && typeof body.session === 'string' && isHostTurn(body.hostTurn)) codexWait.move(body.session, body.hostTurn, now)
        const next = mailboxAction(state, action, body, now, gate?.turnsOfSession)
        save(next.state, now)
        return next.result
      }
      messageFields(body, action === 'receipt' ? ['connection', 'secret', 'id', 'nonce', 'status', 'reply', 'error'] : action === 'poll' ? ['connection', 'secret', 'turn', 'receive', 'reason', 'holds', 'turnRunning'] : action === 'disconnect' ? ['connection', 'secret', 'turn', 'ended'] : ['connection', 'secret', 'turn'])
      const one = authenticated(body.connection, body.secret, now)
      if (action === 'receipt') {
        const { connection: _id, secret: _secret, ...receipt } = body
        save(messageReceipt(state, one, receipt, now), now)
        return { ok: true }
      }
      if (body.turn !== one.turn) throw new Error('STALE_TURN')
      if (action === 'disconnect') {
        // ended: the receiver read its session as ended, so what it leaves queued is refused as before.
        if (body.ended !== undefined && typeof body.ended !== 'boolean') throw new Error('INVALID_CONNECTION_REQUEST')
        save(withReceiver(disconnectMessages(state, one.id, now, keepsLeft(one, body.ended === true)), one.id, false), now)
        connections.delete(one.id)
        return { ok: true }
      }
      if (action !== 'poll') throw new Error('UNKNOWN_ACTION')
      if (body.receive !== undefined && typeof body.receive !== 'boolean') throw new Error('INVALID_RECEIVE')
      // A reason says why this poll claims nothing, so it comes only beside receive false (#1511). Each poll says it again: a poll
      // without one, or with receive true, leaves none on the connection.
      if (body.reason !== undefined && (body.receive !== false || !(HOLD_REASONS as readonly unknown[]).includes(body.reason))) throw new Error('INVALID_RECEIVE')
      // turnRunning says whether a connected Claude session's own turn is running (#2667); only Claude session receivers send it.
      if (body.turnRunning !== undefined && (typeof body.turnRunning !== 'boolean' || one.agent !== 'claude' || one.scope !== 'session' || body.turnRunning === true && body.receive === true)) throw new Error('INVALID_RECEIVE')
      // The claims this receiver's deliveries hold, each `<message id> <ACK code>` (#2751).
      const holds = body.holds as string[] | undefined
      if (holds !== undefined && !(Array.isArray(holds) && holds.length <= 8 && holds.every(one => typeof one === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127} [0-9a-f]{6}$/.test(one)))) throw new Error('INVALID_RECEIVE')
      const { reason: _said, turnRunning: _turn, ...rest } = one
      const next = { ...rest, expires: now + LEASE_MS, ...(body.reason === undefined ? {} : { reason: body.reason as HoldReason }), ...(!one.contested && body.turnRunning !== undefined ? { turnRunning: body.turnRunning } : {}) }
      const renewed = one.contested ? state : renewTurnHolds(state, one.id, one.turn, next.expires)
      // While a Codex app wait for this conversation can still take an answer (#1840), its app-quit receiver takes nothing: a
      // claim would hide the answer from the wait, and the Stop hook holds the app's turn, so a resume would only be refused.
      const isWaitedOn = one.agent === 'codex' && one.surface === SURFACE_IDS.codexApp && codexWait.isOpen(one.session)
      const swept = one.contested || body.turnRunning !== true && (holds === undefined || one.marksStart !== true) ? renewed : returnUnheld(renewed, next, holds ?? [], now)
      const claimed = one.contested || body.receive === false || body.turnRunning === true || isWaitedOn ? { state: swept, messages: [] } : claimMessages(swept, next, now, randomBytes(3).toString('hex'), undefined, one.marksStart === true)
      // Claim reaches disk before a connector can perform any external delivery.
      save(claimed.state, now)
      connections.set(one.id, next)
      return { messages: claimed.messages.map(message => ({ ...message, prompt: deliveryText(message) })), leaseMs: LEASE_MS, contested: one.contested === true, ...(swept === renewed ? {} : { putBack: true }) }
    },
  }
}

// The server's startup boundary retains the message alone, so preserve a safe errno there.
export const createMessaging = (directory: string, isDefault = false, gate?: MessageGate) => {
  try { return openMessaging(directory, isDefault, gate) }
  catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (error instanceof Error && !/^[A-Z][A-Z0-9_]{0,63}$/.test(error.message) && typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code)) {
      throw Object.assign(new Error(code, { cause: error }), { code })
    }
    throw error
  }
}

const CONTENTION_ERRNO = new Set(['EEXIST', 'EPERM', 'EBUSY', 'EAGAIN'])
const WRITE_CONTENTION_ERRNO = new Set(['EPERM', 'EBUSY', 'EAGAIN'])
const isClaimContention = (error: unknown): boolean => {
  if (!(error instanceof Error)) return false
  if (error.message === 'MESSAGE_STORE_IN_USE') return true
  if (error.message !== 'MESSAGE_STORE_CLAIM_BLOCKED') return false
  const cause = (error as { cause?: unknown }).cause as NodeJS.ErrnoException | null | undefined
  return cause == null || CONTENTION_ERRNO.has(String(cause.code ?? ''))
}
const isClaimDamaged = (error: unknown): boolean => error instanceof Error && error.message === 'MESSAGE_STORE_CLAIM_DAMAGED'
const errorLabel = (error: unknown): string => {
  const code = (error as NodeJS.ErrnoException | null)?.code
  if (error instanceof Error && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.message)) return error.message
  if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code)) return code
  const prefixed = error instanceof Error ? /^([A-Z][A-Z0-9_]{1,63}):/.exec(error.message)?.[1] : undefined
  if (prefixed !== undefined) return prefixed
  return 'MAILBOX_FAILED'
}

const mailboxAccess = (directory: string, budget: number, storeBudget = budget, writesRelease = false) => {
  const root = resolve(directory)
  let hasDeferred = false
  let lastError: string | null = null
  // The connection to the board failed after the request may have reached it: a failed take then hands back what the
  // board may have claimed, as after a timeout (#990), while the error itself is reported, not read as busy (#1631).
  let isCutOff = false
  // The last call failed on the connection to the board (refused, reset or cut), not on a timeout or the board's answer.
  let hasTransportError = false
  // The one place that decides "no folder": the first look at the root said ENOENT. Nothing at that path, so no board has run here;
  // a link (even a dead one), a file in its place or any other failure is not that, and no caller looks at the disk again.
  let isAbsent = false
  // A claim Windows would not let go of is still this hook's own, checked again before every write.
  // The next call reuses it, so the accept for a message already handed out is not refused by it.
  let held: MessageStoreClaim | null = null
  const livePid = (): number | null => {
    try {
      const raw = readFileSync(join(root, 'server.lock'), 'utf8')
      if (!/^[1-9][0-9]*$/.test(raw)) { hasDeferred = true; throw new Error('MESSAGE_STORE_IN_USE') }
      const pid = Number(raw)
      try { process.kill(pid, 0); return pid } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return null
        if ((error as NodeJS.ErrnoException).code === 'EPERM') return pid
        throw error
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }
  // Only a test process (it sets AGENT_BOARD_TEST_PID) may name a file that ends a take's wait for a running board: the take
  // stops waiting when the file appears, not after the wait, and sends a `before` the board never reads as passed, so a test
  // that never writes it shows what the hook does with the board's answer however slow the runner is (#2551).
  const takeGate = process.env.AGENT_BOARD_TEST_PID ? process.env.AGENT_BOARD_TEST_TAKE_GATE || undefined : undefined
  // isNamed: the sender gave the message's id itself, as one that asks again does.
  const call = async (action: string, body: Record<string, unknown>, now: number, isNamed = false): Promise<Record<string, unknown>> => {
    hasDeferred = false
    lastError = null
    isAbsent = false
    isCutOff = false
    hasTransportError = false
    const wait = budget
    try {
      const started = Date.now()
      let folder: ReturnType<typeof lstatSync>
      try { folder = lstatSync(root) } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') isAbsent = true
        throw error
      }
      if (!folder.isDirectory() || folder.isSymbolicLink()) throw new Error('BOARD_NOT_RUNNING')
      if (budget <= 0) {
        // The folder exists, so failing on a zero wait budget means busy/timed out rather than missing store.
        hasDeferred = true
        throw new Error('BOARD_NOT_RUNNING')
      }
      const pid = livePid()
      if (pid !== null) {
        let ownerRaw: string
        try { ownerRaw = readFileSync(join(root, 'server.owner'), 'utf8') } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            hasDeferred = true
            throw new Error('BOARD_NOT_RUNNING')
          }
          throw error
        }
        // Only the zero-byte file of a writer whose bytes have not landed yet is a hub still starting; no board writes
        // a record of spaces, so a damaged one is reported as such, not as a hub not yet running (#1448).
        if (ownerRaw === '') {
          hasDeferred = true
          throw new Error('BOARD_NOT_RUNNING')
        }
        let owner: { pid?: unknown; url?: unknown }
        try { owner = JSON.parse(ownerRaw) as { pid?: unknown; url?: unknown } } catch { throw new Error('INVALID_SERVER_OWNER') }
        if (!owner || typeof owner !== 'object' || owner.pid !== pid || typeof owner.url !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+\/\?t=[\w-]+$/.test(owner.url)) throw new Error('INVALID_SERVER_OWNER')
        // Looked at once a board runs: its start has put a damaged file aside by then, so nothing changes before the send (#2771).
        if (isNamed && isForgotten(root, String(body.id), now)) throw new Error('MESSAGE_HISTORY_LOST')
        return await new Promise<Record<string, unknown>>((done, fail) => {
          const url = new URL(owner.url as string)
          // This call ends the request itself when its time is up or the answer is too long to read. The error that ending
          // raises is no transport failure: the call stays deferred, as before #1631, and is not asked again.
          let isEndedHere = false
          const endHere = (): void => {
            isEndedHere = true
            clearTimeout(timer)
            req.destroy()
            hasDeferred = true
            fail(new Error('BOARD_NOT_RUNNING'))
          }
          const req = request(new URL(`/api/messages/${action}`, url), { method: 'POST', headers: { 'x-board-token': url.searchParams.get('t')!, 'content-type': 'application/json' } }, res => {
            let text = ''
            res.setEncoding('utf8')
            res.on('data', chunk => { text += chunk; if (text.length > 65_536 && !isEndedHere) endHere() })
            res.on('end', () => {
              clearTimeout(timer)
              try {
                const result = JSON.parse(text)
                if (res.statusCode !== 200) {
                  if (res.statusCode === 503 || result.error === 'MESSAGE_STORE_BUSY') hasDeferred = true
                  throw new Error(result.error ?? 'BOARD_NOT_RUNNING')
                }
                hasDeferred = false
                lastError = null
                done(result)
              } catch (error) { fail(error) }
            })
            res.on('error', error => { if (isEndedHere) return; clearTimeout(timer); isCutOff = true; hasTransportError = true; fail(error) })
          })
          const isGated = takeGate !== undefined && action === 'mailbox-turn'
          const timer = isGated ? setInterval(() => { if (existsSync(takeGate)) endHere() }, 10) : setTimeout(endHere, wait)
          // Only the timer above is a timeout; any other transport failure keeps its own code (ECONNREFUSED, ECONNRESET).
          // A refused connection never reached the board, so it claimed nothing to hand back.
          req.on('error', error => { if (isEndedHere) return; clearTimeout(timer); isCutOff = (error as NodeJS.ErrnoException).code !== 'ECONNREFUSED'; hasTransportError = true; fail(error) })
          req.end(JSON.stringify(action === 'mailbox-turn' ? { ...body, before: isGated ? Number.MAX_SAFE_INTEGER : started + wait } : body))
        })
      }
      // Only a running board claims after the hook stopped waiting; the store is written by the hook itself.
      // An in-process plugin hands a claim back through the store itself (writesRelease); a hook that stopped waiting leaves that to a running board.
      if (action === 'peer-send' || action === 'mailbox-printed' || (action === 'mailbox-release' || action === 'mailbox-attempt') && !writesRelease) throw new Error('BOARD_NOT_RUNNING')
      // A kept claim that is no longer on disk is gone, and a fresh one is taken.
      const kept = held
      held = null
      let claim: MessageStoreClaim
      if (kept !== null && (() => { try { kept.check(root); return true } catch { return false } })()) claim = kept
      else {
        try { claim = claimMessageStore(root) } catch (error) {
          if (isClaimContention(error)) hasDeferred = true
          throw error
        }
      }
      const file = join(root, 'messages.json'), temp = `${file}.${process.pid}.tmp`
      try {
        // An accept acknowledges output already written, so a slow claim must not discard it.
        if (action !== 'mailbox-accept' && Date.now() - started > storeBudget || livePid() !== null) {
          hasDeferred = true
          throw new Error('BOARD_NOT_RUNNING')
        }
        if (existsSync(file) && (!lstatSync(file).isFile() || lstatSync(file).isSymbolicLink())) throw new Error('UNSAFE_MESSAGE_FILE')
        let state = existsSync(file) ? parseStored(readFileSync(file, 'utf8'), now) : { messages: [] }
        const next = mailboxAction(state, action, body, now, (agentName, sessionId) => readTurnLog(root, agentName, sessionId))
        state = next.state
        // A recheck that fails on a damaged claim is a store error; any other failure defers,
        // so a message whose write never happened stays queued for the next turn (#1484). The
        // check itself names a read failure that is not a refusal Windows clears as damage.
        try { claim.check(root) } catch (error) {
          if (!isClaimDamaged(error)) hasDeferred = true
          throw error
        }
        try {
          writeFileSync(temp, JSON.stringify({ version: 2, ...storedMessageState(pruneMessages(state, now)) }), { flag: 'wx', mode: 0o600 })
          replaceFile(temp, file)
        } catch (error) {
          if (WRITE_CONTENTION_ERRNO.has(String((error as NodeJS.ErrnoException | null)?.code ?? ''))) hasDeferred = true
          throw error
        }
        hasDeferred = false
        lastError = null
        return next.result
      } finally {
        try { unlinkSync(temp) } catch {}
        // Cleanup cannot take back a saved delivery that the host still needs to read.
        try { claim.release() } catch { held = claim }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        hasDeferred = false
        if (action === 'mailbox-turn') {
          lastError = null
          return { message: null }
        }
        // Nothing at the messages folder means no board has run here, which is not a failure: the open a named take asks
        // first (#1366) reads as empty there, as an unnamed take does (#1448). Its caller still tells it apart by isAbsent.
        lastError = action === 'mailbox-open' && isAbsent ? null : 'BOARD_NOT_RUNNING'
        throw new Error('BOARD_NOT_RUNNING')
      }
      if (hasDeferred) lastError = null
      else lastError = errorLabel(error)
      throw error
    }
  }
  return { call, isDeferred: () => hasDeferred, isCutOff: () => isCutOff, hasTransportError: () => hasTransportError, isAbsent: () => isAbsent, error: () => lastError }
}
// The MCP server runs as long as its host, like an in-process plugin, so it hands a claim back through the store itself
// when no board is running (#1636).
export const mcpMailbox = (directory: string, budget = 1000) => mailboxAccess(directory, budget, budget, true).call

// No offline mailbox fallback: only the running page can admit a Stop wait.
export const waitForCodexAnswer = (directory: string, input: { session: string; hostTurn: string; started: number; questionToken: string }, until: number): Promise<{ message: Message; close: () => void } | null> => new Promise(done => {
  let url: URL
  try {
    const pid = Number(readFileSync(join(directory, 'server.lock'), 'utf8'))
    const one = JSON.parse(readFileSync(join(directory, 'server.owner'), 'utf8'))
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid !== one?.pid || typeof one?.url !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+\/\?t=[\w-]+$/.test(one.url) || until <= Date.now()) return done(null)
    url = new URL(one.url)
  } catch { return done(null) }
  const parent = process.ppid
  const close = (): void => { clearTimeout(timer); clearInterval(watch); req.destroy(); done(null) }
  const req = request(new URL('/api/messages/codex-wait', url), { method: 'POST', headers: { 'x-board-token': url.searchParams.get('t')!, 'content-type': 'application/json' } }, res => {
    if (res.statusCode !== 200) { res.resume(); return close() }
    res.setEncoding('utf8')
    let text = ''
    res.on('data', chunk => {
      text += chunk
      if (text.length > 65_536) return close()
      const end = text.indexOf('\n')
      if (end === -1) return
      try {
        const one = JSON.parse(text.slice(0, end)).message
        if (one && typeof one.id === 'string' && typeof one.text === 'string' && /^[0-9a-f]{6}$/.test(one.nonce) && isClaimRef(one.ref)) {
          clearTimeout(timer)
          done({ message: one as Message, close })
        } else close()
      } catch { close() }
    })
    res.once('end', close)
    res.once('error', close)
  })
  const timer = setTimeout(close, until - Date.now())
  const watch = setInterval(() => {
    try { process.kill(parent, 0) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EPERM') close() }
  }, 200)
  req.once('error', close)
  req.once('close', close)
  req.end(JSON.stringify(input))
})
// Antigravity's turn log (#1396, D2; turnsOfLog in hooks/hook-messages.ts): one append-only file per conversation in the
// messages folder, named by its mailbox id, so its name holds no session id. Its hooks append to it, each line one write on a
// descriptor opened for append and read from its own bytes only (#1890); the running board only reads it. A turn start
// appends `S <token>`; a Stop reads the log's size first and later appends `E <size> <at> <token>`, which ends the starts
// that begin before that size. There is no lock, no record and no order file: a Stop that dies before its line leaves the
// turn open until the next Stop, and one that dies after it is whole. Nothing is truncated or removed, since a rewrite
// would break "the size only grows" and every size a Stop named; the board reads at most 16 MB of a log (about 100,000
// turns of one model call, up to about 470,000 calls in long turns), and over that it reads as unreadable, which holds
// every wake. A file or folder in its place, or a read error, is unreadable too. Network folders are not supported.
const turnLogFile = (directory: string, agent: string, session: string): string => join(resolve(directory), `${mailboxId(agent, session)}.turns.log`)
const TURN_LOG_CAP = 16 * 1024 * 1024
// No line this long is ever built: one sector, a conservative habit and not a documented bound (a write is at most 70 bytes).
const TURN_LINE_MAX = 512
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0
const isTurnToken = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value)
const pauseFor = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) }
// The log's text, read as latin1 so a character index is a byte offset. It throws when the log cannot be read: not a plain
// file, over the cap, or a read error. A missing log throws ENOENT.
const readLogText = (file: string): string => {
  const found = lstatSync(file)
  if (!found.isFile() || found.size > TURN_LOG_CAP) throw new Error('TURN_LOG_UNREADABLE')
  const text = readFileSync(file).toString('latin1')
  if (text.length > TURN_LOG_CAP) throw new Error('TURN_LOG_UNREADABLE')
  return text
}
// Undefined when there is no log, or it is not a plain file, or it cannot be read: the board then holds the wake.
export const readTurnLog = (directory: string, agent: string, session: string): TurnLog | undefined => {
  try { return turnsOfLog(readLogText(turnLogFile(directory, agent, session))) } catch { return undefined }
}
// The log's size now; undefined when it is missing, no plain file or cannot be looked at.
export const turnLogSize = (directory: string, agent: string, session: string): number | undefined => {
  try {
    const found = lstatSync(turnLogFile(directory, agent, session))
    return found.isFile() ? found.size : undefined
  } catch { return undefined }
}
// One line appended with one write, whose return must equal the line's length, since a short write would leave a cut line.
// Nothing is written where no board has made the messages folder, since a folder made here would not be the private one a
// board makes. A log that is a link or has a second name is never written through: it is refused before it is opened, and the
// opened file must be the one the folder names, with one name, before the write (codex_788), as the hook worker does.
const appendTurnLine = (directory: string, agent: string, session: string, line: string): void => {
  const bytes = Buffer.from(line, 'latin1')
  if (bytes.length > TURN_LINE_MAX) throw new Error('LINE_TOO_LONG')
  const folder = lstatSync(resolve(directory))
  if (!folder.isDirectory() || folder.isSymbolicLink()) throw new Error('BOARD_NOT_RUNNING')
  const file = turnLogFile(directory, agent, session)
  let before: BigIntStats | undefined
  try { before = lstatSync(file, { bigint: true }) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  if (before !== undefined && (!before.isFile() || before.nlink !== 1n)) throw new Error('TURN_LOG_UNSAFE')
  const fd = openSync(file, 'a', 0o600)
  try {
    const opened = fstatSync(fd, { bigint: true }), named = lstatSync(file, { bigint: true })
    if (!opened.isFile() || !named.isFile() || opened.nlink !== 1n || opened.ino !== named.ino || opened.dev !== named.dev) throw new Error('TURN_LOG_UNSAFE')
    if (writeSync(fd, bytes, 0, bytes.length) !== bytes.length) throw new Error('SHORT_WRITE')
  } finally { try { closeSync(fd) } catch {} }
}
// Three tries, 10 and 25 ms apart, each with a new token, as the hook worker makes them. A cut start a failed try left reads
// as a start. Where no board has made the folder, or the log is a link or has a second name, nothing is retried.
const appendTurnLineTried = (directory: string, agent: string, session: string, makeLine: (token: string) => string): string | undefined => {
  for (const wait of [10, 25, undefined]) {
    const token = randomBytes(16).toString('hex')
    try { appendTurnLine(directory, agent, session, makeLine(token)); return token } catch (error) {
      if (wait === undefined || ['BOARD_NOT_RUNNING', 'TURN_LOG_UNSAFE'].includes((error as Error).message)) return undefined
      pauseFor(wait)
    }
  }
  return undefined
}
// A turn start's line, appended by the board script when the hook worker handed on none; undefined when no try landed.
export const appendTurnStart = (directory: string, agent: string, session: string): string | undefined =>
  appendTurnLineTried(directory, agent, session, token => `S ${token}\n`)
// A Stop's line `E <size> <at> <token>`. `size` is the one the hook worker read first and could not append, or undefined when
// no worker marked the Stop, and the log's size is read now. It is appended only if it is a whole number no larger than the
// log's current size, with a missing log counting as 0; a size past the log is a fault or a forgery, and nothing is appended.
// `own` is that worker's token, which its end mark will carry (#1890); without one the line gets a token no mark carries.
export const appendTurnStop = (directory: string, agent: string, session: string, size?: unknown, own?: string): boolean => {
  let current: number | undefined
  try {
    const found = lstatSync(turnLogFile(directory, agent, session))
    current = found.isFile() ? found.size : undefined
  } catch (error) { current = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 0 : undefined }
  const named = size === undefined ? current : size
  if (current === undefined || !isCount(named) || named > current) return false
  return appendTurnLineTried(directory, agent, session, token => `\nE ${named} ${Date.now()} ${isTurnToken(own) ? own : token}\n`) !== undefined
}
// The number a turn start sends with its take: the place of its own line among the log's starts, or, when no line of its own
// is there, the number of starts plus one, so the take alone holds the wake through `busySeq`. Undefined when the log cannot be
// read; a missing log has no starts.
export const startSeq = (directory: string, agent: string, session: string, token?: string): number | undefined => {
  let text = ''
  try { text = readLogText(turnLogFile(directory, agent, session)) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined }
  return (token === undefined ? undefined : startOrdinal(text, token)) ?? turnsOfLog(text).started + 1
}
// The hook worker marks the turn before it starts the board script (hooks/hook-safety.ts) and hands on what it wrote: the
// file, the mark and the token of its line, or, for a Stop that could not append, the size it read first with its token
// (`id`), or `none` when it could not read a size. It counts only for the file this board would write and for the same
// mark; a Stop mark for that file with no usable size reads as `none`; anything else is undefined, and the board script
// then appends the turn itself, so a turn counts once. A mark from an older worker names another file and is ignored.
export type WorkerMark = { token?: string; size?: number; id?: string; none?: boolean }
export const workerTurnMark = (handed: string | undefined, directory: string, agent: string, session: string, mark: 'start' | 'stop'): WorkerMark | undefined => {
  try {
    const found = JSON.parse(handed ?? 'null') as Record<string, unknown> | null
    if (found?.file !== turnLogFile(directory, agent, session) || found.mark !== mark) return undefined
    if (isTurnToken(found.token)) return { token: found.token }
    if (mark === 'stop' && isCount(found.size)) return { size: found.size, ...(isTurnToken(found.id) ? { id: found.id } : {}) }
    // A Stop the worker marked for this log with no usable size reads as none: the board script appends nothing, since a
    // size it read now could come after the next turn's start (codex_788).
    if (mark === 'stop') return { none: true }
    return undefined
  } catch { return undefined }
}
// A turn-start hook has little time, so its waits are short (150 ms for the board, 120 ms for the store). An
// in-process receiver that has seconds to spare may pass longer ones, so a busy board or store is waited for, and agy's
// turn-end hold passes a longer store wait (stopWaitMailbox in scripts/hook-delivery.ts).
export const hookMailbox = (directory: string, budget: number, boardWait = 150, storeWait = 120) => {
  const deadline = Date.now() + budget
  const access = mailboxAccess(directory, Math.min(boardWait, budget), Math.min(storeWait, budget))
  // The last take failed after the board may have claimed a message, and handing it back did not go through.
  let isHeld = false
  // The last take's own code where no call holds it: BOARD_OLDER when the board refused the claim's name (#1638).
  let takeError: string | null = null
  let lastRef: string | null = null
  const older = (): Error => { takeError = 'BOARD_OLDER'; return new Error('BOARD_OLDER') }
  const call = async (action: string, body: Record<string, unknown>, now: number): Promise<Message | null> => {
    try { return (await access.call(action, body, now)).message as Message ?? null } catch { return null }
  }
  // The take itself; a failure is thrown, so a caller that must tell it from an empty mailbox can.
  const takeTurn = async (agent: string, session: string, surface: string, now: number, named?: string, turn: TakeTurn = {}): Promise<Message | null> => {
    isHeld = false
    takeError = null
    const ref = named ?? randomBytes(6).toString('hex')
    lastRef = ref
    // A plugin that names its claim also marks its wake (attempt) and gives it back as unsent, which a board started before
    // the plugin existed refuses with UNKNOWN_FIELD, so a claim it took could never go back: it waits out 30 minutes and its text
    // is cleared. Such a board is told by open, which claims nothing, so nothing is taken there (#1366 review). An open that
    // fails any other way (a lost reply, a busy board) shows nothing either, so nothing is taken: the plugin asks again.
    // Only a missing folder (nothing at that path) means no board has run here, so nothing waits: that take is empty. A link,
    // a file in its place or any other failure is a failure, so the plugin logs it.
    if (named !== undefined) {
      try { await access.call('mailbox-open', { agent, session, surface }, now) } catch (error) {
        if ((error as Error).message === 'UNKNOWN_FIELD') throw older()
        if (access.isAbsent()) return null
        throw error
      }
    }
    const marks = { ...(turn.hostTurn === undefined ? {} : { hostTurn: turn.hostTurn }), ...(turn.isStepEnd === true ? { stepEnd: true } : {}) }
    // A board started before Antigravity's turn numbers (#1396) refuses `seq` until it restarts, so it is asked again with the
    // name only. A board that refuses the name too was started before claims had names: a claim with no name cannot be handed
    // back, so a cut or late answer would hold the message until its lease ran out and its text was cleared. Nothing is taken
    // there and the board is asked nothing more: the message stays queued until the board restarts (#319, #1638, plan B3.8).
    const seq = turn.seq
    // A turn start's own mark (`hostTurn`), which a board started before step ends (#319) refuses, is left off last, still
    // with the name; a step end keeps its mark, so a board that does not know it takes nothing there.
    const hasMarks = Object.keys(marks).length > 0
    const bodies: Record<string, unknown>[] = [...(seq === undefined ? [] : [{ agent, session, surface, ref, ...marks, seq }]), { agent, session, surface, ref, ...marks }, ...(hasMarks && turn.isStepEnd !== true ? [{ agent, session, surface, ref }] : [])]
    for (const [index, body] of bodies.entries()) {
      try { return (await access.call('mailbox-turn', body, index === 0 ? now : Date.now())).message as Message ?? null } catch (error) {
        if ((error as Error).message === 'UNKNOWN_FIELD') {
          if (index + 1 < bodies.length && deadline - Date.now() >= boardWait) continue
          if (index + 1 === bodies.length) throw older()
          throw error
        }
        // The board may have claimed a message after this hook stopped waiting: hand it back (#990).
        // Its own budget is what the hook has left; a claim not handed back waits out the lease.
        const left = deadline - Date.now()
        if (access.isDeferred() || access.isCutOff()) {
          isHeld = true
          if (left > 0) try { await mailboxAccess(directory, Math.min(boardWait, left)).call('mailbox-release', { agent, session, ref }, Date.now()); isHeld = false } catch {}
        }
        throw error
      }
    }
    throw new Error('UNKNOWN_FIELD')
  }
  return {
    get hasDeferred() { return access.isDeferred() },
    get error() { return takeError ?? access.error() },
    // True when the last call failed on the connection to the board itself (refused, reset or cut): its error is reported,
    // and a caller with time to spare may ask again, as after a deferred take (#1631).
    get hasTransportError() { return access.hasTransportError() },
    // True when the board may still hold a claim from the last take (handing it back failed): asking again would find
    // nothing while that message waits, so the caller reports the error instead (#1631).
    get hasHeldClaim() { return isHeld },
    // True only when the last call found nothing at the messages folder's path.
    get hasNoFolder() { return access.isAbsent() },
    // The name of the last take's claim, so a hook that took a message it can no longer hand over gives it back with release.
    get lastRef() { return lastRef },
    // An in-process plugin may name the claim (a 12-hex ref), so it can hand the claim back with release.
    // `turn.seq`: Antigravity's turn number for this start, which the board keeps (#1396). A hook also names its turn, and Codex's
    // Stop hook marks its take as a step end (#319).
    turn: (agent: string, session: string, surface: string, now: number, named?: string, turn?: TakeTurn): Promise<Message | null> => takeTurn(agent, session, surface, now, named, turn).catch(() => null),
    // The same take for a caller that must tell a failed take from an empty mailbox; a deferred claim is handed back first.
    turnOrThrow: takeTurn,
    // An in-process plugin's acceptance, explicit acknowledgement and send; a refusal keeps its code for the caller, so only a saved acceptance reads as done.
    acceptOrThrow: async (agent: string, session: string, id: string, nonce: string, now: number, awaitsAck = false): Promise<void> => { await access.call('mailbox-accept', { agent, session, id, nonce, ...(awaitsAck ? { awaitsAck: true } : {}) }, now) },
    ack: async (agent: string, session: string, id: string, nonce: string, reply: string, now: number): Promise<void> => { await access.call('mailbox-ack', { agent, session, id, nonce, reply }, now) },
    send: async (body: { agent: string; session: string; text: string; id: string; from: string; folderDigest: string }, now: number): Promise<void> => { await access.call('peer-send', body, now) },
    // A plugin that took a message and cannot hand it over gives the claim back at once instead of holding it.
    release: async (agent: string, session: string, ref: string, now: number, isUnsent = false): Promise<void> => {
      const left = deadline - Date.now()
      await mailboxAccess(directory, Math.min(boardWait, left), Math.min(storeWait, left), true).call('mailbox-release', { agent, session, ref, ...(isUnsent ? { unsent: true } : {}) }, now)
    },
    printed: async (agent: string, session: string, one: Message, now: number): Promise<void> => {
      await access.call('mailbox-printed', { agent, session, id: one.id, nonce: one.nonce, ref: one.ref }, now)
    },
    // An OpenCode plugin marks the wake it is about to start, in the store it can write itself when no board runs (#724).
    attempt: async (agent: string, session: string, ref: string, now: number): Promise<void> => {
      const left = deadline - Date.now()
      await mailboxAccess(directory, Math.min(boardWait, left), Math.min(storeWait, left), true).call('mailbox-attempt', { agent, session, ref }, now)
    },
    // An OpenCode plugin opens or renews a busy session's mailbox without taking anything (#1366).
    open: async (agent: string, session: string, surface: string, now: number): Promise<void> => { await access.call('mailbox-open', { agent, session, surface }, now) },
    // Whether the board took the accept: a caller that tells its host the message was delivered needs to know it did not (#1430).
    accept: async (agent: string, session: string, id: string, nonce: string, now: number): Promise<boolean> => {
      try { await access.call('mailbox-accept', { agent, session, id, nonce }, now); return true } catch { return false }
    },
    end: (agent: string, session: string, now: number) => call('mailbox-end', { agent, session }, now),
    // The same end for a caller that must tell a write that failed from one that worked.
    endOrThrow: async (agent: string, session: string, now: number): Promise<void> => { await access.call('mailbox-end', { agent, session }, now) },
  }
}
