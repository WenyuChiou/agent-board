import type { AskKind } from './ask'
import { answersOf, boardItems, fingerprint, guardStep, olderKey, remainingInbox } from './board'
import type { BoardItem, PendingTurn } from './board'
import { clipLine, LABEL_ROOM, LINE_ROOM, LIST_ROOM, REASON_MAX } from './clip'
import { groupBoard } from './grouping'
import { NEEDS_SHOWN } from './question-aging'
import type { Bucket, Card, GroupedQuestion, GroupedTask, Quiet, RepoOf } from './grouping'
import { AGENT_ALIASES, agentFade, agentMarkCss, agentRowCss, boardIcon, boardLogo, faviconLink, ICON_CSS, LOGO_CSS, LOGO_STATES, filterStore, GITHUB_PATH, htmlLang, motionCss, pageBaseCss, pageTokens, POWER_PATH, sheetCss, statusMark, statusMarkCss, themeHead } from './page-look'
import { settingsCss, settingsPanel, settingsScript, settingsToggle } from './page-settings'
import { startCss, startScript } from './page-start'
import { dockScript } from './board-dock'
import type { SettingsLang } from './board-settings'
import { ZH_TW } from './i18n'
import type { Strings } from './i18n'
import { messageStatus } from './message-status'
import { latestRowMessage, rowSessionAddresses } from './cli-send'
import { answersQuestion as boundAnswers, isFailedReceipt, isUncertainEnded, openInSession as openQuestions, receiptMessage, viewedStatus } from './receipt-view'
import type { StatusState, StatusTone } from './message-status'
import { agentLabel, STRINGS } from './strings'
import { sha256 } from './sha256'
import type { Tone } from './palette'
import { cellCode } from './progress-bar'
import { RESUME } from './parse'
import { isLiveAsk, PROJECT_SHOWN, relativeTime, replyHint, rowNeedsYou, wayBackText } from './view'
import type { RowState as DerivedRowState } from './row-state'
import type { AgentTarget, StepRef, TaskRef, TaskRow, View, WaitingItem } from './view'
import type { Connection, DoneReport, HoldReason, Message, ReceiverRoutes, RouteLine, RowState, SendDecision } from './messaging'
import { deliveryTargets } from './hook-messages'
import { address, CODEX_LEAST_VERSION, ENDED_UNCERTAIN_ERRORS, holdRoutes, isEndedUncertain, isMailboxSurfaceLost, isMailboxTarget, isOpen, isRecordedRoute, sendDecision, sidecarRoutes, SURFACE_IDS, UNCONFIRMED } from './messaging'
import { RECEIVER_ROUTES } from './receiver-routes'

// The board's page: what `agent-board` shows in a browser for agents other than
// Claude Code, and what a press on it does. It does what the pane does: tick a hand-kept step,
// archive, copy an answer, answer another agent, and tidy the board.
// Pure: scripts/board-serve.ts runs the server, writes the files and starts the agents.

// How a reply reaches the session a line belongs to. send: into the session, from the page (a
// Grok Build or Codex session that has closed, so the page is its only writer); open: in its
// own window, since it is still open and two writers on one session would mix up; claude: in
// that Claude Code session; none: copied, then pasted into the agent's chat.
export type SendMode = 'send' | 'connected' | 'mailbox' | 'open' | 'claude' | 'none'
// isAfterAppQuit: the connection is a Codex desktop app conversation, whose message waits for the app to be quit (#557).
type Delivery = { id: string; turn: string; agent: string; isAfterAppQuit?: true; hostTurn?: string }
// isAfterAppQuit: a message to a Codex desktop app conversation, which runs only once the app has let go of it (#557).
// isCliResume: a message to a closed Codex terminal session, whose resume runs in the background until the receipt (#2037).
// wake: what the card says of an Antigravity sidecar wake (shownWake in hooks/hook-messages.ts).
type ShownMessage = Omit<Message, 'nonce' | 'hash' | 'wake' | 'wakeError'> & { isSurfaceLost?: boolean; isAfterAppQuit?: boolean; isCliResume?: boolean; wake?: 'sent' | 'failed' | 'started' | 'off' | 'held' }
// shown: the card's one status line, from hooks/message-status.ts (#1843); none for a message taken back after it was handed out.
type Receipt = Pick<Message, 'id' | 'status' | 'reply' | 'error' | 'text' | 'hasAccepted' | 'line'> & { when: string; isMailbox: boolean; awaitsAck?: true; isSurfaceLost?: true; isFailed?: true; isAfterAppQuit?: true; wake?: ShownMessage['wake']; shown?: { state: StatusState; line: string; tone: StatusTone } }
// sidecar: whether the Antigravity sidecar polls the board now (#1396).
// holds: the mailboxes of the agy TUI turn-end holds that are looking at the board now (#2045); longHolds: those of them that end
// when the person types in agy (`StopHold`).
type Messaging = { connections: readonly Connection[]; mailboxes?: readonly Connection[]; surfaces?: { connections: readonly Connection[]; mailboxes: readonly Connection[] }; messages: readonly ShownMessage[]; sidecar?: boolean; holds?: readonly string[]; longHolds?: readonly string[]; codexWaits?: readonly { session: string; hostTurn: string; question?: string; questionToken?: string; until: number }[] }

const liveTarget = (agent: string, session: string | undefined, connections: readonly Connection[]): Connection | undefined => {
  const matches = session === undefined ? [] : connections.filter(one => address(one.agent, one.session) === address(agent || 'claude', session))
  return matches.length === 1 && !matches[0]?.contested ? matches[0] : undefined
}
// A mailbox waits for a next turn, and a session that has ended has none.
const reachable = (agent: string, session: string | undefined, target: AgentTarget | null, targets: readonly Connection[]): Connection | undefined => {
  const found = liveTarget(agent, session, targets)
  return found?.scope === 'mailbox' && target?.isClosed === true ? undefined : found
}
// reportedAt: when the card's session last reported, so an answer handed over before it reads Answered.
export const rowReceipt = (agent: string, session: string | undefined, messages: readonly ShownMessage[], now: number, s: Strings, answers?: string, isSurfaceLost: (one: ShownMessage) => boolean = one => one.isSurfaceLost === true, connections: readonly Connection[] = [], reportedAt?: number, routeLine = '', waiting: readonly WaitingItem[] = []): { receipt?: Receipt } => {
  // A kept question (no live session here) is found by the one message the board sent to answer it. On a live question's
  // card, an answer to another question is no receipt for this one (#725), and a message that answers no question is one
  // only while its session has this question alone open (hooks/receipt-view.ts, #2150).
  const one = receiptMessage(messages, agent, session, answers, waiting)
  if (one === undefined) return {}
  // A claim reads from its stored receipt alone (owner, #1843 answer 2); a running background turn keeps `holdUntil` in
  // the store while its receiver holds it, so `viewedStatus` reads it identically on every surface (#2221).
  const status = viewedStatus(one, now)
  const said = messageStatus({ ...one, status, isSurfaceLost: isSurfaceLost(one) }, now, s, reportedAt)
  // A message the receiver holds says why beside Queued, since a card with a receipt hides its route line (#1511). Only the
  // live connection it was sent to counts, and only while the receipt reads Queued (not Unsure, nor a wake's own line).
  // routeLine: the line a task row shows above its receipt; a reason that line already names is not said twice.
  const holder = one.status === 'queued' && said?.state === 'queued' && one.wake === undefined ? connections.find(c => c.id === one.target && !c.contested && c.expires > now) : undefined
  const held = holder?.reason === undefined ? '' : holdText(holder.reason, s)
  const shown = said !== null && held !== '' && !routeLine.includes(held) ? { ...said, line: `${said.line} ${held}` } : said
  return { receipt: { id: one.id, status, reply: one.reply, error: one.error, text: one.text, ...(one.line === undefined ? {} : { line: one.line }), ...(one.wake === undefined ? {} : { wake: one.wake }), ...(one.hasAccepted === true ? { hasAccepted: true } : {}), ...(one.awaitsAck === true ? { awaitsAck: true as const } : {}), ...(isSurfaceLost(one) ? { isSurfaceLost: true as const } : {}), ...(isFailedReceipt({ ...one, isSurfaceLost: isSurfaceLost(one) }) ? { isFailed: true as const } : {}), ...(one.isAfterAppQuit === true ? { isAfterAppQuit: true as const } : {}), isMailbox: isMailboxTarget(one.target), when: relativeTime(one.updated, now, s), ...(shown === null ? {} : { shown: { state: shown.state, line: shown.line, tone: shown.tone } }) } }
}
// The last message a row's session sent, while it is newer than any message to that session: the sender's card says how it
// went, as the terminal board does (`fallbackMessageLine`, hooks/board.ts). A line only, with no take back or Send again: the
// message is that session's, not the person's (#1903).
const sentLineOf = (row: Pick<TaskRow, 'agent' | 'nativeSession' | 'target'>, messages: readonly ShownMessage[], now: number, s: Strings, reportedAt?: number): Pick<ServeRow, 'sent'> => {
  const one = latestRowMessage(messages, row)
  if (one === undefined || !rowSessionAddresses(row).includes(one.from)) return {}
  const said = messageStatus({ ...one, status: viewedStatus(one, now) }, now, s, reportedAt)
  return said === null ? {} : { sent: { line: said.line, tone: said.tone } }
}
// The person's answer to this question reached its session: the session took it, or replied.
const isAnswerHanded = (messages: readonly Pick<ShownMessage, 'answers' | 'status' | 'hasAccepted'>[], questionId: string): boolean =>
  messages.some(message => message.answers === questionId && (message.status === 'acknowledged' || message.status === 'accepted' || message.status === 'uncertain' && message.hasAccepted === true))
const isClaudeAgent = (agent: string): boolean => agent === '' || agent.toLowerCase() === 'claude'
// The state a card's route is read for: a session whose progress record ended or whose target is closed is
// ended, one at work is working, any other (waiting on a question, done) is idle.
const stateOf = (auto: 'working' | 'waiting' | 'ended' | null | undefined, isClosed: boolean): RowState => isClosed || auto === 'ended' ? 'ended' : auto === 'working' ? 'working' : 'idle'
const rowState = (row: { auto: 'working' | 'waiting' | 'ended' | null; target: AgentTarget | null; isRecordedEnded?: true }): RowState => stateOf(row.auto, row.target?.isClosed === true || row.target === null && row.isRecordedEnded === true)
// Every row and question the view holds for a session, wherever it puts them: in the Needs you list, the
// provisional, hidden, reminder and older lists, a group, Idle, Stopped, Due, Active, or the questions under
// a row or a recent task. The view is read whole, not bucket by bucket, because each bucket added later
// would otherwise cost a session its route until someone remembered to list it here (#1351, twice).
const sessionRows = (value: unknown, found: Record<string, unknown>[] = [], seen = new Set<object>()): Record<string, unknown>[] => {
  if (value === null || typeof value !== 'object' || seen.has(value)) return found
  seen.add(value)
  if (typeof (value as Record<string, unknown>).nativeSession === 'string') found.push(value as Record<string, unknown>)
  for (const child of Array.isArray(value) ? value : Object.values(value)) sessionRows(child, found, seen)
  return found
}
// Conflicting rows cannot establish a session's state, even if one happens to appear first.
// The view is walked once, and each session's rows are kept under its agent and id (#2143): walking the
// whole view for every row made a board of a few hundred rows spend most of an answer here.
export const sessionStates = (view: View): ((agent: string, session: string) => RowState | undefined) => {
  const bySession = new Map<string, Record<string, unknown>[]>()
  for (const one of sessionRows(view)) {
    const id = `${(one.agent as string | undefined) || 'claude'}\n${one.nativeSession as string}`
    const held = bySession.get(id)
    if (held === undefined) bySession.set(id, [one])
    else held.push(one)
  }
  // A Done row names its session in `doneOf`, not as a live row, and says `doneState: 'idle'` only when its block waits, is alive and
  // is the only block that names the session (#2504). So a session with live rows reads only them, as before, and a session with
  // none reads idle only when every Done row of it says so; any other Done row leaves it with no state.
  const doneIdle = new Map<string, boolean>()
  for (const one of view.doneRows ?? []) {
    if (one.doneOf === undefined) continue
    const key = `${one.agent || 'claude'}\n${one.doneOf}`
    doneIdle.set(key, (doneIdle.get(key) ?? true) && one.doneState === 'idle')
  }
  return (agent, session) => {
    const key = `${agent || 'claude'}\n${session}`
    const states = (bySession.get(key) ?? [])
      // A task row has steps; a question has only the state its session was in when it asked.
      .map(one => 'steps' in one ? rowState(one as Parameters<typeof rowState>[0]) : stateOf(one.auto as Parameters<typeof stateOf>[0], (one.target as AgentTarget | null | undefined)?.isClosed === true))
    if (states.length === 0) return doneIdle.get(key) === true ? 'idle' : undefined
    return states.every(state => state === states[0]) ? states[0] : undefined
  }
}
export const sessionState = (view: View, agent: string, session: string): RowState | undefined => sessionStates(view)(agent, session)
// What the board's store needs to refuse an answer that a turn ended without taking (#2431, settleDone in
// hooks/messaging.ts): each agent session, its task Done or not, with the time its block said the turn was over, and whether
// a question still has a card that shows its answer's status (Needs you, or the kept shelves, which carry it by question id).
// A hidden card counts too: hiding a card (the page on the local network can) does not stop its question asking (#2445).
export const doneSettle = (view: View): { reports: DoneReport[]; isShown: (questionId: string) => boolean } => {
  const reports = view.turnEnds ?? []
  const shown = new Set([...view.waiting, ...view.hidden, ...(view.reminder ?? []), ...(view.older ?? [])].flatMap(item => item.questionId === undefined ? [] : [item.questionId]))
  return { reports, isShown: questionId => shown.has(questionId) }
}
const codexResumeHint = (agent: string, state: RowState | undefined, s: Strings): string => agent === 'codex' && state === 'ended' ? s.serveCodexResumePrompt : ''
// Enrollment can lag the board opening; Copy-only active Codex cards explain the same next-turn limit either way.
const codexCopyHint = (agent: string, state: RowState | undefined, s: Strings): string => agent === 'codex' && (state === 'idle' || state === 'working') ? s.serveCodexCopyHint : ''

const holdText = (hold: HoldReason, s: Strings): string => hold === 'busy' ? s.serveHoldBusy : hold === 'cannot-tell' ? s.serveHoldCannotTell : hold === 'needs-update' ? s.serveHoldNeedsUpdate(CODEX_LEAST_VERSION) : s.serveHoldWatching
// One honest line for a route: when the message arrives, chosen from the receiver's record (#1351). A route
// the record has not shown live also says only Copy is offered.
// hold: why the card's receiver says it holds messages (#1511). It names that instead of when a message goes in, on a live
// route whose line is only a time (now, afterWait); a line that asks for something (step end, next turn, reopen) keeps its words.
export const routeText = (line: RouteLine, canSend: boolean, agent: string, s: Strings, state: RowState = 'idle', reason?: Exclude<SendDecision, { canSend: true }>['reason'], surface?: string, hold?: HoldReason, isLongHold = false): string => {
  if (reason === 'STATE_UNKNOWN') return s.serveLineStateUnknown
  if (reason === 'SHADOWED') return s.serveLineShadowed
  if (reason === 'TURN_RUNNING') return s.serveSendBusy
  // A Codex that needs an update starts nothing until it is updated, so no turn of the person's can be joined (#2038).
  if (hold !== undefined && canSend && (line === 'now' || line === 'afterWait')) return line === 'afterWait' && hold !== 'needs-update' ? `${holdText(hold, s)} ${s.serveHoldMayJoin}` : holdText(hold, s)
  if (!canSend && line === 'nextTurn' && codexCopyHint(agent, state, s)) return s.serveCodexCopyHint
  if (line === 'none' && !canSend && agent === 'codex' && state === 'ended') return codexResumeHint(agent, state, s)
  // Codex's daemon receiver takes `afterWait` on idle because it starts a message within seconds with a Codex window open,
  // after a watch of up to about 10 minutes without one, before starting a message (#1578, #1814, #1652). Each route line maps cleanly to its own text.
  // The Antigravity app has no "send only if idle": a wake the board hands out just as the person starts a turn may
  // land in that turn, a window the owner accepted on 2026-11-18 on the condition that the card says so (#1396).
  const idleNow = agent === 'antigravity' ? `${s.serveLineNow} ${s.agyMayJoin}` : s.serveLineNow
  // `now` on the agy TUI comes only from its turn-end hold (#2045); the long one ends when the person types in agy, while the 30 s
  // one of an older config lets typed text wait, so only the long one says so.
  if (line === 'now' && canSend && isLongHold && agent === 'antigravity' && surface === SURFACE_IDS.antigravityTui) return s.agyHoldWaiting
  const text = line === 'now' ? (isClaudeAgent(agent) ? s.claudeSendNow : state === 'working' ? s.serveLineNowWorking : idleNow)
    : line === 'afterWait' ? s.serveLineSoon
    : line === 'stepEnd' ? (isClaudeAgent(agent) ? s.claudeSendWorking : s.serveLineStepEnd)
    : line === 'nextTurn' ? s.serveNextTurnHint
    : line === 'chatOpen' ? s.serveNextOpenHint
    // The Codex desktop app receiver runs the turn only once the app has let go of the conversation (#557): its card says so.
    // An OpenClaw chat that is open does not show a background turn until it is opened again (#2039).
    // A Codex terminal session whose window closed is resumed the same way, and its reply waits while Codex holds it (#2037).
    // One the daemon ended says what Send does, not that its window is closed, which the board cannot know.
    : line === 'reopen' ? (agent === 'codex' && surface === SURFACE_IDS.codexApp ? s.serveLineReopenCodexApp : agent === 'codex' && surface === SURFACE_IDS.codexCli ? (state === 'ended' ? s.serveLineReopenCodexEnded : s.serveLineReopenCodexCli) : agent === 'openclaw' ? s.serveLineReopenOpenClaw : s.serveLineReopen)
    : s.serveLineNone
  return canSend || line === 'none' ? text : `${text} ${s.serveLineUnrecorded}`
}

// One argument list per agent that takes a reply from outside. Every argument is a constant, a
// session id the parser checked (RESUME) or, for Grok, the reply as one argument with no shell
// in between, so nothing in the reply can start another command. Codex on Windows is a .cmd,
// which only runs through the shell, so its reply goes on stdin instead.
export type SendPlan = { agent: string; command: string; args: string[]; stdin: string | null; cwd: string | null; isShell: boolean }

// Both agents name a session by a UUID, and take anything else as a session's title, which can
// match another session.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const sendPlan = (target: AgentTarget, text: string, isWindows: boolean): SendPlan | null => {
  // Only by the session's own id: Grok's `-c` and Codex's `--last` take the newest session of
  // the folder or of the computer, which may be another one, even one still open.
  const resume = target.resume !== null && RESUME.test(target.resume) && UUID.test(target.resume) ? target.resume : null
  if (resume === null) return null
  if (target.agent === 'grok' && target.dir !== null) {
    // Grok keeps its sessions by folder, so a resume by id runs in the session's own folder
    // too. `--single=` keeps a reply that starts with a dash from reading as a flag.
    return { agent: 'grok', command: 'grok', args: ['-r', resume, `--single=${text}`], stdin: null, cwd: target.dir, isShell: false }
  }
  if (target.agent === 'codex' && target.dir !== null) {
    return { agent: 'codex', command: 'codex', args: ['exec', 'resume', '--skip-git-repo-check', resume, '-'], stdin: text, cwd: target.dir, isShell: isWindows }
  }

  return null
}

const SENDERS = new Set(['grok', 'codex'])

export const sendMode = (agent: string, target: AgentTarget | null): SendMode => {
  if (agent === '') return 'claude'
  if (target === null || sendPlan(target, '', false) === null) return SENDERS.has(agent) && target === null ? 'open' : 'none'

  return target.isClosed ? 'send' : 'open'
}

// One send at a time per session: the key the server holds while a reply is on its way.
export const sendKey = (target: AgentTarget): string => `${target.agent}:${target.session}`
// The card whose reply is being sent, kept beside the session's key: a session's other open question is not handed over by it (#1296).
export const cardSendKey = (cardKey: string): string => `card:${cardKey}`

export const idleTimeout = (value: string | undefined): number => {
  if (value === undefined) return 0
  if (!/^\d+(?:\.\d+)?$/.test(value) || !Number.isFinite(Number(value)) || Number(value) > 525600) throw new Error('INVALID_IDLE_MINUTES')
  return Number(value) * 60_000
}

// `line`, here and on the other texts below, is the text folded to one line (hooks/clip.ts) and
// capped; it is absent when that is the text itself. The browser cuts the line to its width with an
// ellipsis.
export type ServeStep = {
  text: string
  note: string
  status: string
  isCurrent: boolean
  line?: string
  // The file line the step came from, so a press can tick exactly the line it showed; absent
  // on a folded summary line, which is no step. `line` above is the clipped text it shows.
  fileLine?: number
  tickKey?: string
  tickFp?: string
}

export type ServeAsk = {
  askedAt?: number
  isApproval?: true
  isAnswerableEarlier?: true
  isUnsure?: true
  at?: number
  dir?: string | null
  when?: string
  questionId?: string
  codexWaitUntil?: number
  delivery?: Delivery
  receipt?: Receipt
  key: string
  project: string
  agent: string
  task: string
  text: string
  // The words of a Done button that ticks this question, clipped.
  label?: string
  note: string
  noteLine?: string
  context: string
  contextLine?: string
  kind: AskKind
  chip: string
  answers: string[]
  command: string | null
  link: string | null
  // Answered in the agent's own window: its options as plain text and the line that says where; the page draws no reply for it.
  native?: { options: string[]; line: string }
  // A hand-kept question, the person's own (its agent is '', as Claude Code's is); absent otherwise.
  isOwn?: true
  canTick: boolean
  fileLine: number | null
  canArchive?: true
  steps?: ServeStep[]
  stepKey?: string
  stepTickFp?: string
  // Another session's question can be marked answered: kept off the board until it changes.
  canHide: boolean
  unhideKey?: string
  archiveNote: string
  send: SendMode
  // Live delivery connection surface (used for CLI vs App interface filtering).
  surface?: string
  // The session a reply goes to: the page sends it back with the reply, so a line that now
  // belongs to another session is refused.
  session: string
  // The line's fingerprint (hooks/board.ts): the page sends it back with every press.
  fp: string
  tickFp: string
  // The folder a reply runs in, shown beside the box before it is sent.
  where: string
  // Why a reply cannot be sent from here, when it cannot.
  info: string
  // When a message from the board arrives, from the receiver's record (hooks/receiver-routes.ts): the line,
  // whether the page may offer Send on it, and the words. A card with no receiver has line none, no Send, no text.
  line: RouteLine
  canSend: boolean
  lineText: string
  // How to get back to the session that asked: its own id and, where known, the command that
  // reopens it; '' for a hand-kept question.
  back: string
  // That session's own id, to copy; null when it left none.
  sessionId: string | null
  // The command that reopens that session once it is closed, in its folder; never to a phone.
  reopen: string | null
  isSending: boolean
  isAskReset?: true
  // That session has ended, as its progress record says: the page shows its agent as offline when no other
  // session of it is open.
  isClosed?: true
  // A Codex card with no process record, quiet past two minutes (#1092): the card says the window may be closed
  // and offers Archive of its task. It still counts, and the session is not marked closed.
  mayBeClosed?: true
}

export type ServeRow = {
  // How the last message this row's session sent went, when nothing reached the session after it (#1903).
  sent?: { line: string; tone: StatusTone }
  at?: number
  dir?: string | null
  sessionId?: string
  stuck?: { reason: string }
  delivery?: Delivery
  receipt?: Receipt
  key: string
  project: string
  title: string
  context: string
  contextLine?: string
  status: string
  tone: Tone
  when: string
  agent: string
  auto?: 'working' | 'waiting' | 'ended' | null
  // The row's one derived state (#1317), from buildView; its age is `at`/`when`.
  // Only 'unsure' changes the rendering yet; the rest are computed, not shown.
  rowState?: DerivedRowState
  done: number
  total: number
  // One character per step for the progress bar (#1085, `hooks/progress-bar.ts` cellCode); '' with no steps.
  cells: string
  due: string | null
  dueTone: Tone | null
  pr: string
  steps: ServeStep[]
  next: string | null
  // The words of the Done button for `next`, clipped; `next` itself is what a press must send back.
  nextLabel?: string
  // The file line `next` came from, so a press can tick exactly the line it showed.
  nextFileLine?: number
  // A hand-kept task, the person's own (its agent is '', as Claude Code's is); absent otherwise.
  isOwn?: true
  surface?: string
  canArchive: boolean
  canConfirm: boolean
  archiveNote: string
  resume: string | null
  handoff: string
  // The runs this session started for itself, as one line; '' when none (#399).
  runs: string
  // Its session still asks the person something (not marked answered): the card opens by itself.
  isAsking: boolean
  // That question, as a reply from the page names it; '' when none.
  question: string
  send: SendMode
  session: string
  fp: string
  // A checkbox also binds the file lines drawn with the card, so a moved twin cannot replace it.
  tickFp: string
  where: string
  info: string
  line: RouteLine
  canSend: boolean
  lineText: string
  isSending: boolean
  isAskReset?: true
  // On the local network, where a reply that would be sent here is written and copied instead.
  hasCopyBox: boolean
  isClosed?: true
}

// A question marked answered, listed so it can be shown again.
export type ServeHidden = { key: string; project: string; agent: string; isOwn?: true; task: string; text: string; questionId?: string }
// key names the line in the action route; canHide is false for a retained source that is only for review.
// canArchive, fp: an ended session's question archives its task from the shelf, checked against the line as drawn (#155).
export type ServeRetained = { key: string; canHide: boolean; unhideKey?: string; canArchive?: true; fp?: string; project: string; agent: string; isOwn?: true; surface?: string; task: string; text: string; note: string; context: string; contextLine?: string; when: string; questionId?: string; at?: number; dir?: string | null; receipt?: Receipt }

export type ServeTurn = { key: string; project: string; agent: string; text: string; isQuestion: boolean; info: string; at?: number; isClosed?: true }

export type GroupOptions = { now: number; repoOf: RepoOf; versions: { board: string; package: string | null }; unreadable: readonly string[]; sendable?: ReadonlySet<string>; olderScript?: { update: 'setup' | 'plugin'; command?: string; lanCommand?: string }; update?: { latest: string }; updateLine?: string }
type ServeDone = { project: string; title: string; line?: string; when: string; questions?: string[]; key?: string; agent?: string; isOwn?: true; surface?: string; dir?: string | null; at?: number; canArchive?: boolean; canConfirm?: boolean; resume?: string | null; fp?: string; receipt?: Receipt; send?: SendMode; session?: string; where?: string; canSend?: boolean; lineText?: string; isSending?: boolean; delivery?: Delivery }
type PageRef = { key: string; kind: 'question' | 'stuck' | 'task'; agent: string; project: string; repo: string; at: number; sourceKey?: string; waitsOnOthers?: true; isAnswerableEarlier?: true }
type PageBucket = { counts: Bucket['counts']; cards: PageRef[]; open: PageRef[]; stopped: PageRef[]; done: PageRef[]; older: PageRef[]; olderLabel: string; waitingOthers: PageRef[]; waitingOthersLabel: string }
type PageView = {
  now: number
  n: number
  questions: number
  stuck: number
  versions: GroupOptions['versions']
  agents: Array<PageBucket & { agent: string; name: string; icon: string; last: number; isUnreadable: boolean }>
  needs: { n: number; questions: number; stuck: number; cards: PageRef[]; older: PageRef[]; olderLabel: string; waitingOthers: PageRef[]; waitingOthersLabel: string; handled: string[] }
  working: PageRef[]
  // Rows whose derived state is 'unsure' (#1317). They stay on their shelf in
  // the lists above; this only names them, and no count reads it.
  unsure: PageRef[]
  quiet: Quiet
  all: PageBucket & { isHidden: boolean }
  projects: Array<{ name: string; open: number }>
}

// Worktree metadata uses the writer's path syntax, even when the reader runs on another OS.
// The server checks that this repository still exists before using the returned name.
export const worktreeRepoName = (dir: string, gitFile: string, commonDir: string): string | null => {
  const git = /^gitdir:\s*(.+?)\s*$/.exec(gitFile.split(/\r?\n/)[0] ?? '')?.[1]
  const common = commonDir.split(/\r?\n/)[0]?.trim()
  if (!git || !common) return null
  const resolvePath = (base: string, path: string): string => {
    const normalized = path.replace(/\\/g, '/')
    const absolute = /^(?:[a-z]:\/|\/)/i.test(normalized) ? normalized : `${base.replace(/\\/g, '/')}/${normalized}`
    const parts: string[] = []
    for (const part of absolute.split('/')) {
      if (part === '..') parts.pop()
      else if (part !== '.' && part !== '') parts.push(part)
    }
    return parts.join('/')
  }
  const parts = resolvePath(resolvePath(dir, git), common).split('/')
  parts.pop()
  const name = parts.pop()
  return name && !/^[a-z]:$/i.test(name) ? name : null
}

export type ServeModel = {
  warning?: string
  isSharedLockBlocked?: true
  canRepairSharedLock?: true
  details?: string
  pruned?: string
  health?: string[]
  // The newer release the daily check found, for the computer's page (#1819).
  update?: { latest: string }
  isCleanable?: true
  // Runs agents started for themselves that no session is known for, as one folded line (#399).
  background?: string
  counts: { waiting: number; active: number; due: number; today: number }
  asks: ServeAsk[]
  hidden: ServeHidden[]
  reminder: ServeRetained[]
  older: ServeRetained[]
  stoppedAsking?: number
  idle: ServeRow[]
  stopped: ServeRow[]
  groups: Array<{ project: string; rows: ServeRow[] }>
  turns: ServeTurn[]
  // Finished in the last day, until it goes to the archive.
  recent: ServeDone[]
  finished?: ServeDone[]
  agents?: Array<{ agent: string; unreadable?: true }>
  holdingIds?: string[]
  view?: PageView
}

// `task` and `session` name the Claude Code session to answer in, the way the pane does.
const infoOf = (mode: SendMode, agent: string, task: string, session: string, s: Strings): string => {
  const name = isClaudeAgent(agent) ? 'Claude' : agentLabel(agent, s)
  if (mode === 'open') return s.serveSendOpen(name)
  if (mode === 'claude') return s.serveSendOpen(name)
  if (mode === 'none') return s.serveSendNone(name)

  return ''
}

// The text folded to one line and capped at `room` characters, or undefined when that is the text itself.
const clipped = (text: string | undefined, room: number): string | undefined => {
  if (!text) return undefined
  const { line } = clipLine(text, room)
  return line === text ? undefined : line
}
const lined = (text?: string): { line?: string } => {
  if (!text) return {}
  const line = clipped(text, LINE_ROOM)

  return line === undefined ? {} : { line }
}
const contextLined = (text?: string): { contextLine?: string } => {
  if (!text) return {}
  const line = clipped(text, LINE_ROOM)

  return line === undefined ? {} : { contextLine: line }
}
const noteLined = (text?: string): { noteLine?: string } => {
  if (!text) return {}
  const line = clipped(text, LINE_ROOM)

  return line === undefined ? {} : { noteLine: line }
}

// The keys are the terminal board's (`boardItems`), so a press names the line it was on.
// `isLan`: the page as a phone sees it on the local network, where a reply that would run an
// agent on the computer is offered as a copy instead.
// A question on the reminder or Older shelf. The page may hide it under the key the action route names,
// unless it is a retained source kept for review only.
const retainedOf = (item: WaitingItem, receipt: { receipt?: Receipt } = {}): ServeRetained => ({
  ...receipt,
  key: olderKey(item),
  canHide: item.hideKey !== '' && item.canHide !== false,
  ...(item.hideKey !== '' && item.canHide !== false ? { unhideKey: `hidden:${item.hideKey}` } : {}),
  project: item.project ?? '',
  agent: item.agent ?? '',
  ...(item.where === 'manual' ? { isOwn: true as const } : {}),
  task: item.task ?? '',
  text: item.text ?? '',
  note: item.note,
  context: item.context,
  ...contextLined(item.context),
  when: item.when ?? '',
  ...(item.questionId === undefined ? {} : { questionId: item.questionId }),
})

// An answer that was sent, or queued for the session's next turn, no longer waits for the person (#1296). A message
// that timed out, was refused, or ended its turn uncertain waits again (isFailedReceipt, hooks/receipt-view.ts).
// A question counts as handled by the message bound to it, not by any message to its session (#1296): with two
// questions in one session, one queued answer hands over one. `holder` is true when a message still held for
// the session's next turn answers this question. A message bound to no question answers one only when the session
// has exactly one open question (`openInSession`); with two or more it answers none, and the card keeps waiting.
const isUnconfirmedWake = (one: Pick<ShownMessage, 'status' | 'error' | 'to'>): boolean =>
  one.status === 'uncertain' && one.error === UNCONFIRMED && one.to.startsWith('opencode:')
const isHookHanded = (one: Pick<ShownMessage, 'status' | 'target' | 'awaitsAck'>): boolean =>
  one.status === 'accepted' && isMailboxTarget(one.target) && one.awaitsAck !== true
const holdsSession = (one: Pick<ShownMessage, 'status' | 'error' | 'to' | 'target' | 'awaitsAck'>): boolean =>
  isOpen(one) && !isUncertainEnded(one) && !isUnconfirmedWake(one) && !isHookHanded(one)
const answersQuestion = (one: ShownMessage, to: string | undefined, questionId: string | undefined, openInSession: number): boolean =>
  to !== undefined && one.from === 'board' && one.to === to && boundAnswers(one, questionId, openInSession)
const holdsAnswer = (messages: readonly ShownMessage[], to: string | undefined, questionId: string | undefined, openInSession: number): boolean =>
  messages.some(one => answersQuestion(one, to, questionId, openInSession) && holdsSession(one))
// Whether the board's latest message for this very question failed. A later message to the same session from
// anyone else says nothing about the answer being counted.
const answerFailed = (messages: readonly ShownMessage[], to: string | undefined, questionId: string | undefined, openInSession: number, isSurfaceLost: (one: ShownMessage) => boolean = one => one.isSurfaceLost === true): boolean => {
  const last = messages.filter(one => answersQuestion(one, to, questionId, openInSession)).at(-1)
  return last !== undefined && (isFailedReceipt(last) || isSurfaceLost(last))
}
const answerReset = (messages: readonly ShownMessage[], to: string | undefined, questionId: string | undefined, openInSession: number, isClaude: boolean, isSurfaceLost: (one: ShownMessage) => boolean = one => one.isSurfaceLost === true): boolean => {
  const last = messages.filter(one => answersQuestion(one, to, questionId, openInSession)).at(-1)
  return last !== undefined && (isSurfaceLost(last) || !holdsSession(last) && (last.error === 'DISMISSED' || !isClaude && (last.status === 'rejected' || isUncertainEnded(last) || isUnconfirmedWake(last))))
}
// What the page on the local network is given of the messaging state: enough to tell which answers are queued and which
// interface (CLI vs App) each session runs on, and no connection id, turn, owner, folder digest, text or reply.
const surfaceOnly = (list: readonly Connection[] = []): Connection[] => list.map(one => ({
  id: '',
  agent: one.agent,
  session: one.session,
  surface: one.surface,
  turn: '',
  ...(one.scope === undefined ? {} : { scope: one.scope }),
  expires: 0,
  ...(one.contested ? { contested: true } : {}),
}))
export const handledOnly = (messaging: Messaging): Messaging => ({
  connections: [],
  mailboxes: [],
  ...((messaging.connections?.length ?? 0) > 0 || (messaging.mailboxes?.length ?? 0) > 0
    ? { surfaces: { connections: surfaceOnly(messaging.connections), mailboxes: surfaceOnly(messaging.mailboxes) } }
    : messaging.surfaces === undefined ? {} : { surfaces: messaging.surfaces }),
  messages: messaging.messages.map(one => {
    const isSurfaceLost = isMailboxSurfaceLost(one, messaging.mailboxes)
    return {
      id: one.id,
      target: one.target,
      turn: '',
      from: one.from === 'board' ? 'board' : 'other',
      to: one.to,
      text: '',
      origin: one.origin,
      status: one.status,
      updated: one.updated,
      reply: '',
      error: /^(TIMEOUT|EXPIRED|DISMISSED)/.exec(one.error)?.[0] ?? (isUnconfirmedWake(one) ? UNCONFIRMED : isEndedUncertain(one) ? 'ENDED_UNCERTAIN' : /TIMEOUT/.test(one.error) ? 'TIMEOUT' : ''),
      ...(one.hasAccepted === true ? { hasAccepted: true } : {}),
      ...(one.awaitsAck === true ? { awaitsAck: true } : {}),
      ...(isSurfaceLost ? { isSurfaceLost: true as const } : {}),
      // A lapsed mailbox's message reads the same on the phone as on the computer: it waits for its session (#1432).
      ...(one.lapsedAt === undefined ? {} : { lapsedAt: one.lapsedAt }),
      hops: 0,
      claimed: 0,
      ...(one.answers === undefined ? {} : { answers: one.answers }),
    }
  }),
})
const handledKeys = (model: ServeModel, cards: readonly PageRef[], held: ReadonlyMap<string, boolean>, failed: ReadonlySet<string>): string[] => {
  const sources = new Map<string, { isSending?: boolean; receipt?: Receipt }>()
  for (const one of [...model.asks, ...model.reminder, ...model.older, ...model.idle, ...model.stopped, ...model.groups.flatMap(group => group.rows)]) {
    const isSending = held.get(one.key) ?? ('isSending' in one ? one.isSending : undefined)
    sources.set(one.key, { ...sources.get(one.key), ...(isSending === undefined ? {} : { isSending }), ...(one.receipt === undefined ? {} : { receipt: one.receipt }) })
  }
  return cards
    .filter(card => {
      const one = sources.get(card.sourceKey ?? card.key) ?? sources.get(card.key.replace(/^stuck:/, ''))
      // A question card is judged by the board's message for that question; a row, by the receipt it shows.
      const key = card.sourceKey ?? card.key
      const isFailed = held.has(key) ? failed.has(key) : held.has(card.key.replace(/^stuck:/, '')) ? failed.has(card.key.replace(/^stuck:/, '')) : isFailedReceipt(one?.receipt)
      return one?.isSending === true && !isFailed
    })
    .map(card => card.key)
}

// Whether a version number is newer than another (three numeric parts, as the launcher compares releases).
const isNewerVersion = (candidate: string, current: string): boolean => {
  const next = candidate.split('.').map(Number)
  const held = current.split('.').map(Number)
  for (let index = 0; index < 3; index += 1) {
    if ((next[index] ?? 0) !== (held[index] ?? 0)) return (next[index] ?? 0) > (held[index] ?? 0)
  }
  return false
}


// `routes`: the receivers' records, which say on each card when a message arrives and whether Send is offered.
const codexWaitTime = (until: number, now: number): string => {
  const seconds = Math.max(0, Math.ceil((until - now) / 1000))
  return String(Math.floor(seconds / 60)) + ':' + String(seconds % 60).padStart(2, '0')
}
export const codexWaitLine = (until: number, now: number, s: Strings) => ({ line: s.codexWaitCountdown(codexWaitTime(until, now)), control: s.codexWaitRelease })

export const serveModel = (view: View, pending: readonly PendingTurn[], s: Strings = ZH_TW, sending: ReadonlySet<string> = new Set(), isLan = false, messaging?: Messaging, allowResume = false, group?: GroupOptions, routes: readonly ReceiverRoutes[] = RECEIVER_ROUTES): ServeModel => {
  const isSending = (target: AgentTarget | null): boolean => target !== null && sending.has(sendKey(target))
  const stateOfSession = sessionStates(view)
  // A live connection hides its session's mailbox only on a route its record shows for the session's state now (#318).
  const offered = sidecarRoutes(routes, messaging?.sidecar === true)
  // A hold's route belongs to its own session, so it is left out here and added back for the one target that holds (decisionFor).
  const known = holdRoutes(offered, false)
  const targets = deliveryTargets(messaging?.connections ?? [], messaging?.mailboxes, live => isRecordedRoute(live, stateOfSession, known))
  const surfaceConnections = messaging?.surfaces ? messaging.surfaces.connections : (messaging?.connections ?? [])
  const surfaceMailboxes = messaging?.surfaces ? messaging.surfaces.mailboxes : messaging?.mailboxes
  const surfaceTargets = messaging?.surfaces ? deliveryTargets(surfaceConnections, surfaceMailboxes, live => isRecordedRoute(live, stateOfSession, known)) : targets
  const surfaceOf = (agent: string, session: string | undefined, target: AgentTarget | null): string | undefined =>
    reachable(agent, session, target, surfaceTargets)?.surface
    ?? liveTarget(agent, session, surfaceConnections)?.surface
    ?? (target?.isClosed === true ? undefined : liveTarget(agent, session, surfaceMailboxes ?? [])?.surface)
  const decisionFor = (target: Connection): SendDecision => sendDecision(target.id, messaging?.connections ?? [], messaging?.mailboxes ?? [], stateOfSession, holdRoutes(offered, messaging?.holds?.includes(target.id) === true), group?.now ?? 0)
  const isMessageSurfaceLost = (one: ShownMessage): boolean => isMailboxSurfaceLost(one, messaging?.mailboxes)
  const onLan = (mode: SendMode): SendMode => (isLan && mode === 'send' ? 'open' : mode)
  const lanInfo = (mode: SendMode, agent: string): string | null => (isLan && mode === 'send' ? s.serveLanSend(agentLabel(agent || 'claude', s)) : null)
  // A kept question still tells how the person's answer went: the message to its session keeps its receipt.
  // The shelf's lines as the server reads an Archive press on one of them (scripts/board-serve.ts).
  let shelfItems: ReturnType<typeof boardItems> | undefined
  const shelfArchive = (item: WaitingItem): { canArchive?: true; fp?: string } => {
    if (item.archive === undefined) return {}
    shelfItems ??= boardItems(view, pending, true, true)
    const line = shelfItems.find(one => one.key === olderKey(item))
    return line === undefined ? {} : { canArchive: true, fp: fingerprint(line, shelfItems) }
  }
  const retained = (item: WaitingItem): ServeRetained => {
    const keptSurface = item.where === 'manual' ? undefined : surfaceOf(item.agent, item.nativeSession, item.target)
    return {
      ...retainedOf(item, isLan || item.questionId === undefined ? {} : rowReceipt(item.agent, undefined, messaging?.messages ?? [], group?.now ?? 0, s, item.questionId, isMessageSurfaceLost, messaging?.connections, item.at)),
      ...(keptSurface === undefined ? {} : { surface: keptSurface }),
      ...shelfArchive(item),
    }
  }
  const asks: ServeAsk[] = []
  // Per ask card: whether an answer to this very question is held (the page's `isSending` is per session).
  const held = new Map<string, boolean>()
  const failed = new Set<string>()
  const groups = new Map<string, ServeRow[]>()
  const idle: ServeRow[] = []
  const idleKeys = new Set(view.idle.map(row => row.key))
  const stopped: ServeRow[] = []
  const stoppedKeys = new Set(view.stopped.map(row => row.key))
  const turns: ServeTurn[] = []
  const items = boardItems(view, pending)
  const unsureSessions = new Set(items.flatMap(item => item.type === 'row' && (item.row.rowState === 'unsure' || item.row.rowState === 'cannotTell') && item.row.nativeSession !== undefined
    ? [address(item.row.agent || 'claude', item.row.nativeSession)] : []))
  // The session an answer is held for, per ask: the live connection's address, else the ask's own session.
  const holderOf = (ask: WaitingItem): { heldBy: string | undefined; connection: ReturnType<typeof reachable> | undefined } => {
    const connection = ask.where === 'manual' || isLan ? undefined : reachable(ask.agent, ask.nativeSession, ask.target, targets)
    return { connection, heldBy: connection !== undefined ? address(connection.agent, connection.session) : ask.nativeSession === undefined ? undefined : address(ask.agent || 'claude', ask.nativeSession) }
  }
  for (const item of items) {
    if (item.type === 'ask') {
      const { ask } = item
      // A retained copy has lost its live source. An answer the session took settles that copy.
      if (ask.key.startsWith('retained::') && ask.questionId !== undefined && isAnswerHanded(messaging?.messages ?? [], ask.questionId)) continue
      const manualKey = ask.key.replace(/::\d+$/, '')
      const matchingRow = ask.key.startsWith('retained::')
        ? (ask.nativeSession !== undefined && ask.nativeSession !== ''
            ? items.find(one => one.type === 'row' && one.row.agent === ask.agent && one.row.nativeSession === ask.nativeSession)
            : undefined)
        : (ask.nativeSession !== undefined && ask.nativeSession !== ''
            ? items.find(one => one.type === 'row' && one.row.agent === ask.agent && one.row.nativeSession === ask.nativeSession)
            : items.find(one => one.type === 'row' && one.row.agent === ask.agent && one.row.key === manualKey)
              ?? items.find(one => one.type === 'row' && one.row.agent === ask.agent && (one.row.nativeSession ?? '') === '' && one.row.project === ask.project && one.row.title === ask.task))
      const rawSteps = ask.steps ?? (matchingRow?.type === 'row' ? matchingRow.row.steps : undefined)
      const extraSteps = rawSteps?.filter(step => !(step.status === 'waiting' && step.text === ask.text)) ?? []
      const askSteps = extraSteps.length > 0
        ? extraSteps.map(step => {
            const stepItem = step.line === null ? undefined
              : matchingRow?.type === 'row' && matchingRow.row.steps.some(one => one.line === step.line) ? matchingRow
              : items.find(one => one.type === 'ask' && one.ask.step?.line === step.line)
            return {
              text: step.text,
              note: step.note,
              status: step.status,
              isCurrent: step.isCurrent,
              ...lined(step.note ? `${step.text} — ${step.note}` : step.text),
              ...(step.line === null ? {} : { fileLine: step.line }),
              ...(stepItem === undefined ? {} : { tickKey: stepItem.key, tickFp: fingerprint(stepItem, items, true) }),
            }
          })
        : undefined
      const isManual = ask.where === 'manual'
      const found = isManual || isLan ? undefined : reachable(ask.agent, ask.nativeSession, ask.target, targets)
      const isContested = !isManual && !isLan && found === undefined && (messaging?.connections.some(one => one.agent === (ask.agent || 'claude') && one.session === ask.nativeSession) ?? false)
      const baseMode = isManual ? 'none' : sendMode(ask.agent, ask.target)
      // The receiver's record picks the line; a route it has not shown live keeps the card on Copy, and the
      // delivery is left off it so the page has nothing to send to.
      const askState = stateOfSession(ask.agent, ask.nativeSession ?? '')
      const route = found === undefined ? undefined : decisionFor(found)
      const connection = route?.canSend === true ? found : undefined
      const mode = connection ? (connection.scope === 'mailbox' ? 'mailbox' : 'connected') : found ? 'none' : isContested || !allowResume && baseMode === 'send' ? 'open' : baseMode
      const send = onLan(mode)
      const lineOf = found !== undefined && route !== undefined ? { line: route.line, canSend: route.canSend, lineText: routeText(route.line, route.canSend, ask.agent, s, askState, route.canSend ? undefined : route.reason, found.surface, found.reason, messaging?.longHolds?.includes(found.id) === true) }
        : send === 'send' ? { line: 'reopen' as const, canSend: true, lineText: routeText('reopen', true, ask.agent, s) } : { line: 'none' as const, canSend: false, lineText: '' }
      // A phone on the local network gets the id, but neither the command nor its folder.
      const hint = replyHint(ask, s, !isLan, true)
      const label = ask.step === null ? undefined : clipped(ask.text, LABEL_ROOM)
      const { heldBy } = holderOf(ask)
      const openInSession = heldBy === undefined ? 0 : openQuestions(view.waiting, heldBy)
      const isHanded = ask.questionId !== undefined && isAnswerHanded(messaging?.messages ?? [], ask.questionId)
      held.set(item.key, isHanded || sending.has(cardSendKey(item.key)) || holdsAnswer(messaging?.messages ?? [], heldBy, ask.questionId, openInSession))
      if (answerFailed(messaging?.messages ?? [], heldBy, ask.questionId, openInSession, isMessageSurfaceLost)) failed.add(item.key)
      const liveSurface = found?.surface ?? (isManual ? undefined : surfaceOf(ask.agent, ask.nativeSession, ask.target))
      const appWait = !isLan && ask.agent === 'codex' && connection?.surface === SURFACE_IDS.codexApp && ask.questionId !== undefined
        ? messaging?.codexWaits?.find(one => one.session === connection.session && one.questionToken === ask.questionToken && (one.question === undefined || one.question === ask.questionId)) : undefined
      asks.push({
        ...(group === undefined ? {} : { ...(ask.at === undefined ? {} : { at: ask.at }), ...(ask.askedAt === undefined ? {} : { askedAt: ask.askedAt }), dir: ask.dir ?? null, when: ask.when }),
        ...(connection === undefined ? {} : { delivery: { id: connection.id, turn: connection.turn, agent: connection.agent, ...(connection.surface === SURFACE_IDS.codexApp ? { isAfterAppQuit: true as const } : {}), ...(appWait === undefined ? {} : { hostTurn: appWait.hostTurn }) } }),
        ...(appWait?.question === undefined ? {} : { codexWaitUntil: appWait.until }),
        // A question the board knows gets the receipt of the answer sent to it, not of an earlier message
        // to the same session.
        ...(isLan ? {} : rowReceipt(ask.agent, ask.nativeSession, messaging?.messages ?? [], group?.now ?? 0, s, ask.questionId, isMessageSurfaceLost, messaging?.connections, ask.at, '', view.waiting)),
        key: item.key,
        ...(ask.questionId === undefined ? {} : { questionId: ask.questionId }),
        project: ask.project,
        agent: ask.agent,
        ...(isManual ? { isOwn: true as const } : {}),
        task: ask.task,
        text: ask.text,
        ...(label === undefined ? {} : { label }),
        note: ask.note,
        ...noteLined(ask.note),
        context: ask.context,
        ...contextLined(ask.context),
        kind: ask.kind,
        ...(ask.isApproval === true ? { isApproval: true as const } : {}),
        chip: s.chip(s.ask[ask.kind]),
        // A hand-kept question is the person's own: ticking it is the answer.
        answers: isManual ? [] : answersOf(ask, s),
        command: ask.command,
        link: ask.link,
        ...(ask.native === undefined ? {} : { native: { options: ask.native.options, line: s.nativeAnswerIn(agentLabel(ask.native.agent, s)) } }),
        canTick: ask.step !== null,
        fileLine: ask.step?.line ?? null,
        ...(ask.archive !== undefined ? { canArchive: true as const } : {}),
        ...(askSteps === undefined ? {} : { steps: askSteps }),
        ...(matchingRow?.type === 'row' ? { stepKey: matchingRow.key, stepTickFp: fingerprint(matchingRow, items, true) } : {}),
        canHide: ask.hideKey !== '' && ask.canHide !== false,
        ...(ask.hideKey !== '' && ask.canHide !== false ? { unhideKey: `hidden:${ask.hideKey}` } : {}),
        send,
        ...(liveSurface === undefined ? {} : { surface: liveSurface }),
        session: connection?.session ?? ask.target?.session ?? '',
        fp: fingerprint(item, items),
        tickFp: fingerprint(item, items, true),
        where: send === 'send' ? (ask.target?.dir ?? '') : '',
        archiveNote: isLiveAsk(ask) ? s.archiveLive : '',
        info: found || isManual ? '' : (lanInfo(baseMode, ask.agent) ?? ((!isLan ? codexCopyHint(ask.agent, askState, s) : '') || infoOf(send, ask.agent, ask.task, '', s))),
        ...lineOf,
        back: wayBackText(hint),
        sessionId: ask.where === 'other' ? ask.sessionId : null,
        reopen: hint.reopen,
        isSending: isSending(ask.target) || connection !== undefined && (messaging?.messages.some(one => one.to === address(connection.agent, connection.session) && holdsSession(one)) ?? false),
        ...(!isLan && answerReset(messaging?.messages ?? [], heldBy, ask.questionId, openInSession, isClaudeAgent(ask.agent), isMessageSurfaceLost) ? { isAskReset: true as const } : {}),
        ...(ask.target?.isClosed === true || ask.auto === 'ended' ? { isClosed: true as const } : {}),
        ...(ask.isAnswerableEarlier === true ? { isAnswerableEarlier: true as const } : {}),
        ...(ask.mayBeClosed === true ? { mayBeClosed: true as const } : {}),
        ...(ask.nativeSession !== undefined && unsureSessions.has(address(ask.agent || 'claude', ask.nativeSession)) ? { isUnsure: true as const } : {}),
      })
      continue
    }
    if (item.type === 'row') {
      const { row } = item
      if (view.recentAsking?.some(one => one.key === row.key) || view.doneRows?.some(one => one.key === row.key)) continue
      const needs = rowNeedsYou(row, idleKeys.has(row.key) || stoppedKeys.has(row.key))
      const found = isLan ? undefined : reachable(row.agent, row.nativeSession, row.target, targets)
      const isContested = !isLan && found === undefined && (messaging?.connections.some(one => one.agent === (row.agent || 'claude') && one.session === row.nativeSession) ?? false)
      const baseMode = row.target === null ? (row.auto === null ? 'none' : row.agent === '' ? 'claude' : 'none') : sendMode(row.agent, row.target)
      const state = stateOfSession(row.agent, row.nativeSession ?? '')
      const route = found === undefined ? undefined : decisionFor(found)
      const connection = route?.canSend === true ? found : undefined
      const mode = connection ? (connection.scope === 'mailbox' ? 'mailbox' : 'connected') : found ? 'none' : isContested || !allowResume && baseMode === 'send' ? 'open' : baseMode
      const send = onLan(mode)
      const lineOf = found !== undefined && route !== undefined ? { line: route.line, canSend: route.canSend, lineText: routeText(route.line, route.canSend, row.agent, s, state, route.canSend ? undefined : route.reason, found.surface, found.reason, messaging?.longHolds?.includes(found.id) === true) }
        : send === 'send' ? { line: 'reopen' as const, canSend: true, lineText: routeText('reopen', true, row.agent, s) } : { line: 'none' as const, canSend: false, lineText: isLan && allowResume && baseMode === 'send' ? '' : codexResumeHint(row.agent, state, s) }
      // A Claude session still at work that this board cannot reach: its card says so and copies.
      const isOpenClaude = !isLan && send === 'claude' && row.auto !== 'ended'
      const nextLabel = row.next === null ? undefined : clipped(row.next.step, LABEL_ROOM)
      // A row is handed over by the board's own message to its session, read from the messages alone (as a question
      // is), so the network page, which has no connection, counts it as the local page does. A message bound to no
      // question is the row's only when the session has no open question to take it.
      const heldBy = connection !== undefined ? address(connection.agent, connection.session) : row.nativeSession === undefined ? undefined : address(row.agent || 'claude', row.nativeSession)
      const rowTurn = heldBy !== undefined && openQuestions(view.waiting, heldBy) === 0 ? 1 : 0
      held.set(item.key, isSending(row.target) || holdsAnswer(messaging?.messages ?? [], heldBy, undefined, rowTurn))
      if (answerFailed(messaging?.messages ?? [], heldBy, undefined, rowTurn, isMessageSurfaceLost)) failed.add(item.key)
      const rows = idleKeys.has(row.key) ? idle : stoppedKeys.has(row.key) ? stopped : (groups.get(row.project) ?? [])
      if (!idleKeys.has(row.key) && !stoppedKeys.has(row.key)) groups.set(row.project, rows)
      const rowSurface = found?.surface ?? (row.auto === null ? undefined : surfaceOf(row.agent, row.nativeSession, row.target))
      rows.push({
        ...(group === undefined ? {} : {
          ...(row.at === undefined ? {} : { at: row.at }),
          dir: row.dir ?? null,
          ...(row.nativeSession === undefined ? {} : { sessionId: row.nativeSession }),
          // Run ownership is not reported by the current producer (#399).
          ...(needs?.kind === 'stuck'
            ? { stuck: { reason: needs.reason } }
            : {}),
          // The row's one derived state (#1317), with its age in `at`/`when`.
          ...(row.rowState === undefined ? {} : { rowState: row.rowState }),
        }),
        ...(connection === undefined ? {} : { delivery: { id: connection.id, turn: connection.turn, agent: connection.agent, ...(connection.surface === SURFACE_IDS.codexApp ? { isAfterAppQuit: true as const } : {}) } }),
        ...(isLan ? {} : rowReceipt(row.agent, row.nativeSession, messaging?.messages ?? [], group?.now ?? 0, s, undefined, isMessageSurfaceLost, messaging?.connections, row.at, lineOf.lineText)),
        ...(isLan ? {} : sentLineOf(row, messaging?.messages ?? [], group?.now ?? 0, s, row.at)),
        key: item.key,
        project: row.project,
        title: row.title,
        context: row.context,
        ...contextLined(row.context),
        status: row.status,
        tone: row.tone,
        when: row.when,
        agent: row.agent,
        ...(row.auto === null ? { isOwn: true as const } : { auto: row.auto }),
        done: row.done,
        total: row.total,
        cells: cellCode(row.cells ?? []),
        due: row.due?.left ?? null,
        dueTone: row.due?.tone ?? null,
        pr: row.pr,
        steps: row.steps.map(step => ({ text: step.text, note: step.note, status: step.status, isCurrent: step.isCurrent, ...lined(step.note ? `${step.text} — ${step.note}` : step.text), ...(step.line === null ? {} : { fileLine: step.line }) })),
        next: row.next?.step ?? null,
        ...(nextLabel === undefined ? {} : { nextLabel }),
        ...(row.next === null ? {} : { nextFileLine: row.next.line }),
        canArchive: row.archive !== null,
        canConfirm: row.confirm != null,
        archiveNote: row.archive === null && (row.auto === 'working' || row.auto === 'waiting') ? s.archiveLive : '',
        // The command to resume a session names its folder, and the account with it: the computer's only.
        resume: isLan ? null : row.resume,
        handoff: row.handoff,
        runs: row.runs ?? '',
        isAsking: row.question !== null,
        question: row.question ?? '',
        send,
        ...(rowSurface === undefined ? {} : { surface: rowSurface }),
        session: connection?.session ?? row.target?.session ?? '',
        fp: fingerprint(item, items),
        tickFp: fingerprint(item, items, true),
        where: send === 'send' ? (row.target?.dir ?? '') : '',
        // A row says why only when a reply could otherwise be expected here.
        info: found ? '' : lanInfo(baseMode, row.agent) ?? ((!isLan ? codexCopyHint(row.agent, state, s) : '') || (send === 'open' || isOpenClaude ? infoOf(send, row.agent, row.title, '', s) : '')),
        ...lineOf,
        isSending: isSending(row.target) || connection !== undefined && (messaging?.messages.some(one => one.to === address(connection.agent, connection.session) && holdsSession(one)) ?? false),
        // A stopped task with no question and no way to reach it has nothing to answer and nobody to take a reply (#260).
        hasCopyBox: !(row.auto === 'ended' && row.question === null && send === 'none') && (isContested || lanInfo(baseMode, row.agent) !== null || isOpenClaude || !allowResume && row.auto !== null && connection === undefined || found !== undefined && connection === undefined),
        // A Claude row has no target, so its closed session is the block's own state=ended. A row whose process the board
        // found gone is closed too, so the Agents list stops saying open (#1595).
        ...(row.target?.isClosed === true || row.target === null && row.isRecordedEnded === true || row.isProcessGone === true ? { isClosed: true as const } : {}),
      })
      continue
    }
    const { turn } = item
    turns.push({
      ...(group === undefined ? {} : { at: turn.sourceAt ?? turn.at }),
      ...(turn.isClosed === true ? { isClosed: true as const } : {}),
      key: item.key,
      project: turn.project,
      agent: turn.agent,
      text: turn.isQuestion ? turn.text : '',
      isQuestion: turn.isQuestion,
      // Connection closure does not answer an unresolved inbox question.
      info: turn.isQuestion ? infoOf(SENDERS.has(turn.agent) ? 'open' : 'none', turn.agent, '', '', s) : '',
    })
  }

  const askingByKey = new Map((view.recentAsking ?? []).map(one => [one.key, one]))
  const askingFp = (itemKey: string): { canArchive?: boolean; fp?: string } => {
    const asking = askingByKey.get(itemKey)
    if (asking === undefined) return {}
    const askingItem = items.find(one => one.type === 'row' && one.row.key === asking.key)
    return {
      canArchive: asking.archive !== null,
      ...(askingItem === undefined ? {} : { fp: fingerprint(askingItem, items) }),
    }
  }

  const model: ServeModel = {
    counts: { ...view.overview, waiting: view.overview.waiting + remainingInbox(view, pending).filter(turn => turn.isQuestion).length },
    warning: view.warning,
    ...(view.isSharedLockBlocked ? { isSharedLockBlocked: true, ...(!isLan ? { canRepairSharedLock: true } : {}) } : {}),
    ...(view.details === undefined ? {} : { details: view.details }),
    ...(view.pruned === undefined ? {} : { pruned: view.pruned }),
    ...(view.health === undefined ? {} : { health: [...view.health] }),
    ...(view.isCleanable ? { isCleanable: true } : {}),
    ...(view.background === undefined ? {} : { background: view.background }),
    asks,
    ...((view.stoppedAsking ?? 0) > 0 ? { stoppedAsking: view.stoppedAsking } : {}),
    idle,
    stopped,
    hidden: view.hidden.map(item => ({ key: `hidden:${item.hideKey}`, project: item.project, agent: item.agent, ...(item.where === 'manual' ? { isOwn: true as const } : {}), task: item.task, text: item.text, ...(item.questionId === undefined ? {} : { questionId: item.questionId }) })),
    reminder: (view.reminder ?? []).map(retained),
    older: (view.older ?? []).map(retained),
    groups: [...groups].map(([project, rows]) => ({ project, rows })),
    turns,
    recent: view.recent.map(item => ({ project: item.project, title: item.title, ...lined(item.title), when: item.when, questions: item.questions?.map(question => [question.text, question.note].filter(Boolean).join(' — ')), ...askingFp(item.key) })),
    ...(!isLan && messaging !== undefined ? { holdingIds: messaging.messages.filter(one => one.from === 'board' && holdsSession(one)).map(one => one.id) } : {}),
  }
  if (group === undefined) return model
  let doneItems: ReturnType<typeof boardItems> | undefined
  const doneFields = (itemKey: string): { canArchive?: boolean; canConfirm?: boolean; resume?: string | null; fp?: string } => {
    const existing = items.find(one => one.type === 'row' && one.row.key === itemKey)
    if (existing?.type === 'row') {
      const asking = askingByKey.get(itemKey)
      return {
        canArchive: asking !== undefined ? asking.archive !== null : existing.row.archive !== null,
        ...(existing.row.confirm != null ? { canConfirm: true } : {}),
        ...(isLan || existing.row.resume === null ? {} : { resume: existing.row.resume }),
        fp: fingerprint(existing, items),
      }
    }
    doneItems ??= boardItems(view, pending, true, false, true)
    const line = doneItems.find(one => one.type === 'row' && one.row.key === itemKey)
    if (line?.type !== 'row') return {}
    return {
      ...(line.row.archive !== null ? { canArchive: true } : {}),
      ...(line.row.confirm != null ? { canConfirm: true } : {}),
      ...(isLan || line.row.resume === null ? {} : { resume: line.row.resume }),
      fp: fingerprint(line, doneItems),
    }
  }
  const extra = (item: WaitingItem): ServeRetained => ({ ...retained(item), ...(item.at === undefined ? {} : { at: item.at }), dir: item.dir ?? null })
  model.reminder = (view.reminder ?? []).map(extra)
  model.older = (view.older ?? []).map(extra)
  model.finished = (view.finished ?? []).map(({ sessionId, ...item }) => {
    const doneSurface = item.isOwn ? undefined : surfaceOf(item.agent, sessionId, null)
    // A Done row stays Done. A live route of the messaging layer to its session, and only that (never the session id
    // alone), lets the page send it the next instruction, and only while the session's one state is idle (#2504, Claude
    // sessions only): a session at work or of unknown state gets nothing from a Done row.
    const doneRow = isLan || item.isOwn ? undefined : view.doneRows?.find(one => one.key === item.key)
    const doneOf = doneRow?.doneState === 'idle' && (item.agent || 'claude') === 'claude' && doneRow.doneOf !== undefined && stateOfSession(item.agent, doneRow.doneOf) === 'idle' ? doneRow.doneOf : undefined
    const found = doneRow === undefined || doneOf === undefined ? undefined : reachable(item.agent, doneOf, doneRow.target, targets)
    const route = found === undefined ? undefined : decisionFor(found)
    const doneSend = found !== undefined && route?.canSend === true ? {
      send: found.scope === 'mailbox' ? 'mailbox' as const : 'connected' as const,
      session: found.session,
      where: '',
      line: route.line,
      canSend: true,
      lineText: routeText(route.line, true, item.agent, s, 'idle', undefined, found.surface, undefined, messaging?.longHolds?.includes(found.id) === true),
      isSending: messaging?.messages.some(one => one.to === address(found.agent, found.session) && holdsSession(one)) ?? false,
      delivery: { id: found.id, turn: found.turn, agent: found.agent, ...(found.surface === SURFACE_IDS.codexApp ? { isAfterAppQuit: true as const } : {}) },
    } : {}
    return {
      ...item,
      ...doneSend,
      key: `row:${item.key}`,
      ...(doneSurface === undefined ? {} : { surface: doneSurface }),
      // A Done row keeps the status of the last message to its session, as every other row does (#2431): an answer its
      // last turn did not take reads Not delivered here once the board refuses it, instead of leaving with its card.
      ...(isLan || item.isOwn ? {} : rowReceipt(item.agent, sessionId, messaging?.messages ?? [], group?.now ?? 0, s, undefined, isMessageSurfaceLost, messaging?.connections, item.at)),
      questions: item.questions?.map(question => [question.text, question.note].filter(Boolean).join(' — ')),
      ...doneFields(item.key),
    }
  })
  const finishedByKey = new Map((model.finished ?? []).map(one => [one.key, one]))
  model.recent = view.recent.map((item, index) => {
    const finished = finishedByKey.get(`row:${item.key}`)
    return { ...model.recent[index]!, key: `row:${item.key}`, ...(finished === undefined ? {} : { agent: finished.agent, ...(finished.isOwn ? { isOwn: true as const } : {}), ...(finished.surface === undefined ? {} : { surface: finished.surface }), ...(finished.receipt === undefined ? {} : { receipt: finished.receipt }), dir: finished.dir, at: finished.at }), ...doneFields(item.key) }
  })
  model.agents = [...new Set(group.unreadable)].map(agent => ({ agent, unreadable: true }))
  const grouped = groupBoard(model, group.now, group.repoOf, s, group.sendable)
  const ref = (one: Card | GroupedTask | GroupedQuestion): PageRef => ({
    key: one.key,
    kind: 'type' in one ? one.type : 'stage' in one ? 'question' : 'task',
    agent: one.agent,
    project: one.project,
    repo: one.repo,
    at: one.at,
    ...('shelf' in one && one.source.key !== one.key ? { sourceKey: one.source.key } : {}),
    ...('waitsOnOthers' in one && one.waitsOnOthers ? { waitsOnOthers: true as const } : {}),
    ...('isAnswerableEarlier' in one && one.isAnswerableEarlier ? { isAnswerableEarlier: true as const } : {}),
  })
  const bucket = (one: Bucket): PageBucket => ({ counts: one.counts, cards: one.cards.map(ref), open: one.open.map(ref), stopped: one.stopped.map(ref), done: one.done.map(ref), older: one.older.map(ref), olderLabel: one.olderLabel, waitingOthers: one.waitingOthers.map(ref), waitingOthersLabel: one.waitingOthersLabel })
  const cards = grouped.needs.cards.map(ref)
  const older = grouped.needs.older.map(ref)
  const waitingOthers = grouped.needs.waitingOthers.map(ref)
  const handled = handledKeys(model, cards, held, failed)
  model.counts.waiting = cards.filter(card => !handled.includes(card.key)).length
  model.view = {
    now: group.now,
    n: grouped.needs.n,
    questions: grouped.needs.questions,
    stuck: grouped.needs.stuck,
    versions: group.versions,
    agents: grouped.agents.map(one => ({ ...bucket(one), agent: one.agent, name: one.name, icon: one.icon, last: one.last, isUnreadable: one.isUnreadable })),
    needs: { ...grouped.needs, cards, older, waitingOthers, handled },
    working: grouped.working.map(ref),
    unsure: grouped.unsure.map(ref),
    quiet: grouped.quiet,
    all: { ...bucket(grouped.all), isHidden: grouped.all.isHidden },
    projects: grouped.projects,
  }
  // The installed script is older than the package that started this server: the page says so and
  // how to update it (#1304). An edited script, or a newer one, shows nothing. The page on the
  // local network is plain HTTP, so its advice carries the command the board script built
  // without the data folder, beside the full command the local page shows (#1304).
  if (group?.olderScript !== undefined && group.versions.package !== null && isNewerVersion(group.versions.package, group.versions.board)) {
    const command = isLan ? group.olderScript.lanCommand ?? '' : group.olderScript.command ?? ''
    const notice = group.olderScript.update === 'plugin'
      ? s.serveOlderScriptPlugin(group.versions.board, group.versions.package)
      : s.serveOlderScriptSetup(group.versions.board, group.versions.package, command)
    model.health = [...(model.health ?? []), notice]
  }
  // One line, and the command to run, when the daily check found a newer release (#1819). The page on the network gets none.
  if (group?.update !== undefined && !isLan) {
    model.update = group.update
    if (group.updateLine !== undefined) model.health = [...(model.health ?? []), group.updateLine]
  }
  // Repository names are computed locally before folder paths are removed for a phone.
  if (isLan) {
    for (const item of [...model.asks, ...model.reminder, ...model.older, ...model.idle, ...model.stopped, ...model.groups.flatMap(one => one.rows), ...model.finished, ...model.recent]) delete item.dir
    for (const item of [...model.finished, ...model.recent]) delete item.resume
    for (const row of [...model.idle, ...model.stopped, ...model.groups.flatMap(one => one.rows)]) delete row.sessionId
    lanApprovals(model)
  }
  return model
}

// A Codex approval step names its command (#1798), and the command is the computer's only, like a resume command: the page on
// the local network gets the plain line. A key is built from the step's words and a press names it, so a key keeps a short
// hash of what was cut, and `lanKey` gives the same key from the computer's side to find the item the press names.
const APPROVAL_HEADS = Object.values(STRINGS).map(words => ({ head: words.codexApprovalCommand('', '').split('')[0]!, plain: words.codexApprovalStep }))
// The earliest heading in any language is the step's own: the command after it may hold another language's heading, and
// cutting at that one would keep the command words before it (#1805).
const lanWords = (text: string, isKey: boolean): string => {
  const found = APPROVAL_HEADS.map(one => ({ ...one, at: text.indexOf(one.head) })).filter(one => one.at >= 0).sort((a, b) => a.at - b.at)[0]
  if (found === undefined) return text
  return `${text.slice(0, found.at)}${found.plain}${isKey ? `#${sha256(text.slice(found.at + found.head.length)).slice(0, 8)}` : ''}`
}
const LAN_KEYS = new Set(['key', 'unhideKey', 'hideKey', 'questionId'])
const lanApprovals = (value: unknown): void => {
  if (typeof value !== 'object' || value === null) return
  const record = value as Record<string, unknown>
  // A note beside approval words comes from the same step, and so do the command and
  // link the question's words imply: the network must read none of them.
  const isApproval = Object.values(record).some(one => typeof one === 'string' && APPROVAL_HEADS.some(({ head }) => one.includes(head)))
  for (const name of Object.keys(record)) {
    const one = record[name]
    // The answer choices and the agent's own options are read from the same step's words, one string each and without
    // the heading, so the network gets none of them (codex_952 on #1805); a phone cannot answer an approval anyway.
    if (isApproval && name === 'answers' && Array.isArray(one)) { record[name] = []; continue }
    if (isApproval && name === 'native' && typeof one === 'object' && one !== null) { record[name] = { ...one, options: [] }; continue }
    if (typeof one !== 'string') { lanApprovals(one); continue }
    if (isApproval && (name === 'note' || name === 'noteLine')) record[name] = ''
    else if (isApproval && (name === 'command' || name === 'link')) record[name] = null
    else record[name] = lanWords(one, LAN_KEYS.has(name))
  }
}

// The items of a model, in every list the page reads: each list once, a project's rows by group.
const modelItems = (model: ServeModel): Record<string, unknown>[] =>
  [...model.asks, ...model.hidden, ...model.reminder, ...model.older, ...model.idle, ...model.stopped, ...model.groups.flatMap(one => one.rows), ...model.turns, ...model.recent, ...(model.finished ?? [])] as unknown as Record<string, unknown>[]

// A quick fingerprint of a text (two FNV-1a hashes of its UTF-16 units), by which the page tells changed notes from
// the ones it holds. It decides no action, so it need not be SHA-256, which took tens of milliseconds an answer.
const textFp = (text: string): string => {
  let first = 0x811c9dc5
  let second = 0x01000193 ^ text.length
  for (let at = 0; at < text.length; at++) {
    const unit = text.charCodeAt(at)
    first = Math.imul(first ^ unit, 0x01000193)
    second = Math.imul(second ^ unit, 0x5bd1e995)
  }
  return (first >>> 0).toString(16).padStart(8, '0') + (second >>> 0).toString(16).padStart(8, '0')
}

// The board's list as the page gets it (#2143): an item's notes are one line of LIST_ROOM characters, and the whole
// notes come from /api/item when the item opens. `contextFp` changes with the notes, so the page asks again only then;
// `isContextCut` says the line is not all of them. A task's notes can be hundreds of kilobytes, and one task's notes
// were sent with each of its questions and its row on every answer.
export const listModel = (model: ServeModel): ServeModel => {
  const list: ServeModel = { ...model, asks: model.asks.map(one => ({ ...one })), hidden: model.hidden.map(one => ({ ...one })), reminder: model.reminder.map(one => ({ ...one })), older: model.older.map(one => ({ ...one })), idle: model.idle.map(one => ({ ...one })), stopped: model.stopped.map(one => ({ ...one })), groups: model.groups.map(group => ({ ...group, rows: group.rows.map(one => ({ ...one })) })), turns: model.turns.map(one => ({ ...one })), recent: model.recent.map(one => ({ ...one })), ...(model.finished === undefined ? {} : { finished: model.finished.map(one => ({ ...one })) }) }
  for (const item of modelItems(list)) {
    if (!('context' in item)) continue
    const context = typeof item.context === 'string' ? item.context : ''
    delete item.context
    delete item.contextLine
    if (context === '') continue
    const { line } = clipLine(context, LIST_ROOM)
    item.contextLine = line
    if (line !== context) {
      item.isContextCut = true
      item.contextFp = textFp(context)
    }
  }
  return list
}

const SHELF_NAMES = ['stopped', 'done', 'waitingOthers', 'older'] as const
type ShelfName = typeof SHELF_NAMES[number]

const shelfNameOf = (name: string): ShelfName | undefined => SHELF_NAMES.find(one => one === name)
const sourceKeyOf = (ref: PageRef): string => ref.sourceKey ?? ref.key.replace(/^stuck:/, '')

// Membership comes from the same refs the page draws. A source shared with a visible row stays in the list.
const splitShelves = (model: ServeModel) => {
  const view = model.view!
  const visible = new Set([...view.needs.cards, ...view.all.open.filter(ref => !ref.waitsOnOthers)].map(sourceKeyOf))
  const refs = {
    stopped: view.all.stopped,
    done: view.all.done,
    waitingOthers: [...view.needs.waitingOthers, ...view.all.open.filter(ref => ref.waitsOnOthers)],
    older: view.needs.older,
  }
  const memberships = new Map<string, ShelfName[]>()
  for (const name of SHELF_NAMES) for (const ref of refs[name]) {
    const key = sourceKeyOf(ref)
    if (!visible.has(key)) memberships.set(key, [...(memberships.get(key) ?? []), name])
  }
  // Keep the page's source precedence, including a finished row that also has a recent entry.
  const items = new Map<string, Record<string, unknown>>()
  for (const item of modelItems(model)) if (typeof item.key === 'string' && memberships.has(item.key)) items.set(item.key, { ...items.get(item.key), ...item })
  const shelves: Record<ShelfName, Record<string, unknown>[]> = { stopped: [], done: [], waitingOthers: [], older: [] }
  for (const [key, item] of items) for (const name of new Set(memberships.get(key))) shelves[name].push(item)
  return { shelves, items }
}

const shelfRevision = (items: Record<string, unknown>[]): string => textFp(JSON.stringify(items))

export const shelfOf = (model: ServeModel, name: string) => {
  const shelf = shelfNameOf(name)
  if (shelf === undefined || model.view === undefined) return null
  const items = splitShelves(listModel(model)).shelves[shelf]
  return { items, revision: shelfRevision(items) }
}

export const pageListModel = (model: ServeModel) => {
  const list = listModel(model)
  const { view } = list
  if (!view) return list
  const { shelves, items } = splitShelves(list)
  const keep = (item: { key?: string }): boolean => item.key === undefined || !items.has(item.key)
  const revisions = Object.fromEntries(SHELF_NAMES.filter(name => shelves[name].length > 0).map(name => [name, shelfRevision(shelves[name])]))
  const { all, agents, working, unsure, ...rest } = view
  const workingKeys = new Set(working.map(ref => ref.key))
  const waitKeys = new Set([...view.needs.waitingOthers, ...all.open.filter(ref => ref.waitsOnOthers)].map(sourceKeyOf))
  const waitSources = new Map<string, Record<string, unknown>>()
  for (const item of modelItems(list)) if (typeof item.key === 'string' && waitKeys.has(item.key)) waitSources.set(item.key, { ...waitSources.get(item.key), ...item })
  // The page still needs enough information to count and filter a folded shelf without its rows.
  const presence: Record<string, { closed?: number; isOpen?: true }> = Object.create(null)
  for (const item of items.values()) {
    if (item.isOwn) continue
    const agent = String(item.agent || 'claude').toLowerCase()
    const state = presence[agent] ??= {}
    if (item.isClosed === true || item.state === 'ended') state.closed = Math.max(state.closed ?? 0, Number(item.at) || 0)
    else if (item.send === 'open' || item.send === 'claude' || item.send === 'connected' || item.send === 'mailbox') state.isOpen = true
  }
  const hint = (ref: PageRef) => {
    const key = sourceKeyOf(ref)
    const item = items.get(key)
    const wait = waitSources.get(key)
    if (!item && !wait) return ref
    const session = wait?.session || wait?.sessionId
    const waitMatch = wait === undefined ? undefined : [textFp(JSON.stringify([wait.project, wait.task || wait.title])), session ? textFp(String(session)) : '']
    if (!item) return { ...ref, waitMatch }
    const receipt = item.receipt as Receipt | undefined
    const isAnswered = receipt?.status === 'accepted' || receipt?.status === 'acknowledged' || receipt?.status === 'uncertain' && receipt.hasAccepted === true
    return {
      ...ref,
      ...(item.isOwn ? { isOwn: true } : {}),
      ...(item.surface ? { surface: item.surface } : {}),
      ...((item.delivery as { isAfterAppQuit?: boolean } | undefined)?.isAfterAppQuit ? { isAppDelivery: true } : {}),
      ...(isAnswered ? { isAnswered: true } : {}),
      ...(waitMatch === undefined ? {} : { waitMatch }),
    }
  }
  return {
    ...list,
    // Every question stays: the terminal board reads its answer routes from these asks (board-cli.ts updateRoutes),
    // and the page keeps a card's choice drafts by them, folded shelf or not.
    asks: list.asks,
    reminder: list.reminder.filter(keep),
    older: list.older.filter(keep),
    idle: list.idle.filter(keep),
    stopped: list.stopped.filter(keep),
    groups: list.groups.map(group => ({ ...group, rows: group.rows.filter(keep) })).filter(group => group.rows.length > 0),
    turns: list.turns.filter(keep),
    recent: list.recent.filter(keep),
    ...(list.finished === undefined ? {} : { finished: list.finished.filter(keep) }),
    shelves: revisions,
    shelfPresence: presence,
    view: {
      ...rest,
      agents: agents.map(({ agent, counts, name, icon, last, isUnreadable }) => ({ agent, counts, name, icon, last, isUnreadable })),
      working,
      unsure: unsure.map(ref => ref.key),
      needs: { ...view.needs, older: view.needs.older.map(hint), waitingOthers: view.needs.waitingOthers.map(hint) },
      all: { counts: all.counts, isHidden: all.isHidden, open: all.open.filter(ref => !workingKeys.has(ref.key)).map(hint), stopped: all.stopped.map(hint), done: all.done.map(hint) },
    },
  }
}

// Every note the list cuts, by its fingerprint, for a search on the page (/api/item?notes=cut): one build of the board
// answers them all, where one request per item would build it again for each.
export const cutNotes = (model: ServeModel): Record<string, string> => {
  const notes: Record<string, string> = {}
  for (const item of modelItems(model)) {
    const context = typeof item.context === 'string' ? item.context : ''
    if (context !== '' && clipLine(context, LIST_ROOM).line !== context) notes[textFp(context)] = context
  }
  return notes
}

// One item of the model by its key, whole, for /api/item: null when no item has that key.
// One item whole, with its notes' fingerprint as the list would send it now, so the page can tell notes that changed since
// its list from the ones its fingerprint names (#2143).
export const itemOf = (model: ServeModel, key: string): Record<string, unknown> | null => {
  const item = modelItems(model).find(one => one.key === key)
  if (!item) return null
  return typeof item.context === 'string' && item.context ? { ...item, contextFp: textFp(item.context) } : item
}

// `asked`: with a reply, the question the page showed it under ('' for none). `fp`: the line's
// fingerprint as the page drew it; a tick, an archive and a reply need it, hide and unhide do not.
// `line` is the file line the pressed step came from, so a tick can name the exact step
// when two open steps share a text; absent on a press that names the next step by text.
export type ServeRequest = { key: string; type: string; text: string; session: string; asked?: string; fp?: string; line?: number; connection?: string; turn?: string }

export type ServeAction =
  | { type: 'tick'; ref: StepRef }
  | { type: 'archive'; ref: TaskRef; title: string }
  | { type: 'done'; ref: import('./blocks').ConfirmRef; title: string }
  | { type: 'hide'; key: string; text: string }
  | { type: 'unhide'; key: string | null }
  | { type: 'send'; target: AgentTarget; text: string; title: string }
  | { type: 'message'; connection: Delivery; text: string; title: string; answers?: string }
  | { type: 'refuse'; note: string }

const MAX_REPLY = 4000

// A reply as it goes to the agent: one paragraph or more, no control characters. Nothing is cut from it: one over
// MAX_REPLY characters, which keeps it short enough for one command line on Windows, is refused whole (#2483).
// The page's script holds this same function, so it must not use anything outside itself.
export const replyText = (raw: string): string =>
  raw
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
    .trim()

// The refusal a reply too long to send gets, or '' when it fits.
export const tooLongNote = (text: string, s: Strings): string =>
  text.length > MAX_REPLY ? s.replyTooLong(text.length, MAX_REPLY) : ''

// What a press on the page does, worked out again from the file as it is now: a line that is
// gone or changed since the page drew it is refused, never taken for the one now in its place.
// From the local network (`isLan`) a reply to an agent is refused: it would run a program on
// the computer, and the network's page is plain HTTP that others on the network could read.
// A key the phone names is the hashed form `lanWords` gives a key holding approval
// words: the computer finds the item by the key it filed, or by that hashed form.
// Both the action and its final check resolve the same way, so a press on an approval
// card from the phone is checked against the line the phone drew.
const findItem = (items: readonly BoardItem[], key: string, isLan: boolean): BoardItem | undefined =>
  items.find(one => one.key === key) ?? (isLan ? items.find(one => lanWords(one.key, true) === key) : undefined)

export const serveAction = (items: readonly BoardItem[], request: ServeRequest, s: Strings = ZH_TW, isLan = false, connections: readonly Connection[] = [], isMessaging = false, allowResume = false, _routes: readonly ReceiverRoutes[] = RECEIVER_ROUTES, hiddenKeys: readonly string[] = []): ServeAction => {
  const action = actionOf(items, request, s, isLan, connections, isMessaging, allowResume, hiddenKeys)
  if (action.type === 'refuse' && action.note === '') return { type: 'refuse', note: s.pressNothing }
  if (action.type !== 'tick' && action.type !== 'archive' && action.type !== 'done' && action.type !== 'send' && action.type !== 'message') return action
  // The key is a project and a title, which another session's block can take over, and a step
  // can be reworded under it: the press goes through only on the block and words the page drew.
  const item = findItem(items, request.key, isLan)

  if (item === undefined || request.fp !== fingerprint(item, items, request.type === 'tick' && (item.type === 'ask' || request.line !== undefined))) return { type: 'refuse', note: s.boardLineChanged }
  return action.type === 'tick' ? { ...action, ref: guardStep(action.ref, items) } : action
}

const actionOf = (items: readonly BoardItem[], request: ServeRequest, s: Strings, isLan: boolean, connections: readonly Connection[], isMessaging: boolean, allowResume: boolean, hiddenKeys: readonly string[] = []): ServeAction => {
  // A hidden question is off the board: it is named by the key it was hidden under. That key
  // holds the step's words, so the key the phone names is the hashed form `lanWords` gives
  // it: file the press under the key the computer filed it under.
  if (request.type === 'unhide') {
    if (!request.key.startsWith('hidden:')) return { type: 'refuse', note: '' }
    const shown = request.key.slice('hidden:'.length)
    const filed = isLan ? hiddenKeys.find(key => key === shown || lanWords(`hidden:${key}`, true) === request.key) : undefined
    return { type: 'unhide', key: filed ?? shown }
  }
  const item = findItem(items, request.key, isLan)
  if (item === undefined) return { type: 'refuse', note: s.boardLineChanged }
  if (request.type === 'tick') {
    if (item.type === 'ask') {
      const ref = item.ask.step
      if (ref === null) return { type: 'refuse', note: s.boardTickGone }
      if (request.line !== ref.line) return { type: 'refuse', note: s.boardLineChanged }
      return { type: 'tick', ref }
    }
    if (item.type !== 'row') return { type: 'refuse', note: s.boardTickGone }
    // A press names the step it showed by its file line, so two open steps with the same
    // text are told apart; a press without a line ticks the next step, as before.
    if (request.line !== undefined) {
      const step = item.row.steps.find(one => one.line === request.line)
      if (step !== undefined && step.line !== null && request.text === step.text) {
        return { type: 'tick', ref: { project: item.row.project, title: item.row.title, step: step.text, line: step.line, raw: step.raw } }
      }
      // The primary Done button still names the next step when the step list folded it
      // out of view: the page then sends the next step's line and its full text, which
      // the folded list does not hold, so the next step's own ref answers the press.
      const next = item.row.next
      if (next !== null && next.line === request.line && request.text === next.step) return { type: 'tick', ref: next }
      return { type: 'refuse', note: s.boardLineChanged }
    }
    const ref = item.row.next
    // A task keeps its key while its next step moves on: only the step the page showed is ticked.
    if (ref !== null && request.text !== ref.step) return { type: 'refuse', note: s.boardLineChanged }
    return ref === null ? { type: 'refuse', note: s.boardTickGone } : { type: 'tick', ref }
  }
  // Marked answered sends nothing: only the hidden list is written.
  if (request.type === 'hide') return item.type === 'ask' && item.ask.hideKey !== '' && item.ask.canHide !== false ? { type: 'hide', key: item.ask.hideKey, text: item.ask.text } : { type: 'refuse', note: '' }
  if (request.type === 'archive') {
    if (item.type === 'row' && item.row.archive !== null) return { type: 'archive', ref: item.row.archive, title: item.row.title }
    // A card that says the window may be closed archives its task (#1092); the write guard checks again.
    if (item.type === 'ask' && item.ask.archive !== undefined) return { type: 'archive', ref: item.ask.archive, title: item.ask.task }
    const isLive = item.type === 'row' && (item.row.auto === 'working' || item.row.auto === 'waiting') || item.type === 'ask' && isLiveAsk(item.ask)
    return { type: 'refuse', note: isLive ? s.archiveLive : s.archiveGone }
  }
  if (request.type === 'done') {
    return item.type === 'row' && item.row.confirm != null ? { type: 'done', ref: item.row.confirm, title: item.row.title } : { type: 'refuse', note: s.boardLineChanged }
  }
  if (request.type !== 'send' && request.type !== 'message') return { type: 'refuse', note: '' }
  const text = replyText(request.text)
  if (text === '') return { type: 'refuse', note: s.pressEmpty }
  const tooLong = tooLongNote(text, s)
  if (tooLong !== '') return { type: 'refuse', note: tooLong }
  if (item.type === 'turn') return { type: 'refuse', note: infoOf(SENDERS.has(item.turn.agent) ? 'open' : 'none', item.turn.agent, '', '', s) }
  const { agent, target } = item.type === 'ask' ? item.ask : item.row
  // A hand-kept question is answered by ticking it: there is no one to send to.
  if (item.type === 'ask' && item.ask.where === 'manual') return { type: 'refuse', note: s.serveManualReply }
  const mode = target === null ? (agent === '' ? 'claude' : 'none') : sendMode(agent, target)
  const title = item.type === 'ask' ? item.ask.task : item.row.title
  // A Done row names its session as doneOf, so it is reached only through a live route, and only a Claude session its block left
  // idle (#2504); the board's send check then reads the session's one state before anything is sent.
  const native = item.type === 'ask' ? item.ask.nativeSession : item.row.nativeSession ?? (item.row.doneState === 'idle' && (agent || 'claude') === 'claude' ? item.row.doneOf : undefined)
  const connected = reachable(agent, native, target, connections)
  if (!isLan && !connected && connections.some(one => one.scope !== 'mailbox' && one.agent === (agent || 'claude') && one.session === native)) return { type: 'refuse', note: s.messagesContested }
  if (request.type === 'message') {
    const question = item.type === 'ask' ? item.ask.text : item.row.question ?? ''
    if (isLan || !connected || connected.id !== request.connection || connected.turn !== request.turn || connected.session !== request.session || (request.asked ?? '') !== question || !text) return { type: 'refuse', note: s.messagesFailed }
    return { type: 'message', connection: { id: connected.id, turn: connected.turn, agent: connected.agent, ...(connected.surface === SURFACE_IDS.codexApp ? { isAfterAppQuit: true as const } : {}) }, text, title, ...(item.type === 'ask' && item.ask.questionId !== undefined ? { answers: item.ask.questionId } : {}) }
  }
  if (connected) return { type: 'refuse', note: s.boardLineChanged }
  if (item.type === 'row' && item.row.auto === 'working') return { type: 'refuse', note: s.serveSendBusy }
  if (mode !== 'send' || target === null) return { type: 'refuse', note: infoOf(mode, agent, title, item.type === 'ask' ? item.ask.session : '', s) }
  if (isLan) return { type: 'refuse', note: s.serveLanSend(agentLabel(agent || 'claude', s)) }
  // A closed progress record is not a live receiver. Resuming a saved session is a
  // separate, explicitly enabled action, never a fallback for a disconnected adapter.
  if (!allowResume) return { type: 'refuse', note: s.messagesFailed }
  // Keys are a project and a title, which another session's block can take over between the
  // page's redraw and the press.
  if (request.session !== target.session) return { type: 'refuse', note: s.boardLineChanged }
  // An answer goes with the question it answers, the way the pane words one for Claude, and
  // only while that question is still the one asked: a task keeps its key while its question
  // is answered, reworded, replaced by another or marked answered here.
  const question = item.type === 'ask' ? item.ask.text : (item.row.question ?? undefined)
  if ((request.asked ?? '') !== (question ?? '')) return { type: 'refuse', note: s.boardLineChanged }
  return { type: 'send', target, text: question === undefined ? text : s.answerText(question, text), title }
}

export type PageRequest = { method: string; host: string; origin: string; contentType: string; token: string }

// One of the computer's network addresses, as Node lists them (`family` was a number in Node 18.0
// to 18.3).
export type NetAddress = { address: string; family: string | number; internal: boolean }

// Adapters a phone is not on: virtual machines, containers, WSL.
const VIRTUAL = /virtual|vmware|vmnet|vbox|vethernet|hyper-v|wsl|docker|^br-|^veth|virbr|bridge|vpn|^tun|^tap|^wg|^utun|tailscale|zerotier|wireguard/i

const privateRank = (address: string): number => {
  const [a, b] = address.split('.').map(Number)
  if (a === 192 && b === 168) return 0
  if (a === 10) return 1
  if (a === 172 && b !== undefined && b >= 16 && b <= 31) return 2
  return -1
}

// The address a phone on the same network reaches the page at: a private IPv4 address of this
// computer (192.168.x.x first, as home networks use, then 10.x.x.x, then 172.16-31.x.x), a real
// adapter's before a virtual one's. Never a public, link-local or loopback address, so `--lan`
// cannot put the page on the internet. `wanted` (`--lan <address>`) picks one of them by hand.
export const lanAddress = (interfaces: Record<string, readonly NetAddress[] | undefined>, wanted: string | null = null): string | null => {
  const found = Object.entries(interfaces)
    .flatMap(([name, list]) => (list ?? []).map(one => ({ ...one, name })))
    .filter(one => !one.internal && (one.family === 'IPv4' || one.family === 4) && privateRank(one.address) >= 0)
    .map(one => ({ address: one.address, rank: privateRank(one.address) + (VIRTUAL.test(one.name) ? 10 : 0) }))
    .sort((a, b) => a.rank - b.rank)
  if (wanted !== null) return found.some(one => one.address === wanted) ? wanted : null
  return found[0]?.address ?? null
}

export const isSame = (a: string, b: string): boolean => {
  if (b === '' || a.length !== b.length) return false
  let diff = 0
  for (let index = 0; index < a.length; index += 1) diff |= a.charCodeAt(index) ^ b.charCodeAt(index)

  return diff === 0
}

// The names the page answers to on the computer.
export const localHosts = (port: number): string[] => [`127.0.0.1:${port}`, `localhost:${port}`]

// What a request to the page's server is refused with, or null to serve it. The server listens
// on 127.0.0.1 (`localHosts`), and with `--lan` on one network address too, which takes only its
// own `address:port` and its own token. Any web page the person has open can still send it
// requests: the token stops one that does not know it, the Host check stops a name rebound to
// the address (DNS rebinding) from reading the answers, and a write must come from the page
// itself as JSON, which a form on another site cannot send.
export const requestProblem = (request: PageRequest, hosts: readonly string[], token: string): 403 | 405 | 415 | 421 | null => {
  if (!hosts.includes(request.host.toLowerCase())) return 421
  if (!isSame(request.token, token)) return 403
  if (request.method === 'GET') return null
  if (request.method !== 'POST') return 405
  if (request.origin !== '' && !hosts.some(host => request.origin.toLowerCase() === `http://${host}`)) return 403
  if (!/^application\/json\b/i.test(request.contentType)) return 415

  return null
}

// The words the page's script fills in itself, each with its blanks as \u0001 and \u0002.
const PAGE_WORDS = [
  'sharedLockBanner', 'sharedLockRepair', 'sharedLockRepairFailed',
  'importNoBlock', 'pasteReview',
  'claudeSendWorking', 'messageTakeBack', 'messageDismiss', 'boardQueuedCount',
  'serveLineStepEnd', 'serveReopenRunning', 'serveReopenWaitingCodexApp', 'serveQueueNextTurn', 'serveQueuingNextTurn', 'serveQueuedNextTurn', 'serveQueueNextOpen', 'serveQueuingNextOpen', 'serveQueuedNextOpen', 'pressFailed', 'messagesQueued', 'messagesFailed', 'statusSending', 'statusRetrying', 'statusUnreachable',
  'codexWaitCountdown', 'codexWaitRelease',
  'sessionsTitle', 'sessionsWaiting', 'sessionsTimedOut',
  'questionReviewOnly', 'hiddenCount', 'showAgain', 'answeredHide', 'answeredWaiting', 'rowUnsure', 'windowMayBeClosed',
  'archiveNow', 'archiveGone', 'archiveNoAnswer', 'cleanUp', 'stoppedCount',
  'tidyBulk', 'tidyStopped', 'tidyAgent', 'tidyOlder', 'tidyValue', 'tidyPreviewButton', 'tidyConfirmButton', 'tidyCancelButton', 'tidyCancelled', 'tidyExpired', 'tidyInvalid', 'tidyNeedsTerminal', 'tidyConfirmPrompt', 'tidyConfirmKey', 'tidyPreviewCount', 'tidyResult', 'tidyPartial',
  'serveClosed', 'serveMoved', 'serveMovedUnsent', 'serveClose', 'serveOffline', 'serveSessionLost', 'serveTickNext', 'serveArchive', 'confirmDone', 'serveUndo', 'serveCopyResume', 'serveCopyCommand',
  'serveOpenLink', 'serveMore', 'serveReplyPlaceholder', 'serveMessagePlaceholder', 'serveSend', 'serveSending',
  'copied', 'pressDone', 'pressFailed', 'pressTimedOut', 'pressEmpty', 'replyTooLong', 'pressPending', 'boardCopyFailedBelow',
  'pgNeeds', 'pgAgents', 'pgDone', 'pgTabTitle', 'pgWorking', 'pgNoWorking', 'pgQuietAsking', 'pgQuietStopped', 'pgNothing', 'pgNothingHint',
  'pgPulse', 'pgPulseNeeds', 'pgPulseWorking', 'pgPulseDone', 'pgSyncHint', 'pgStaleShort', 'pgStaleHint', 'pgRouteQueue', 'pgPasteNeeded', 'pgRowStaleHint', 'justNow', 'minutesAgo',
  'pgOlder', 'pgOlderOne', 'pgOlderAnswered', 'pgOlderAnsweredOne', 'pgSeeAll', 'pgMore', 'pgWriteOwn', 'pgCopyAnswer', 'pgStuck', 'pgTodo', 'pgLast', 'pgStoppedAt', 'pgBarLabel', 'barStyleInk', 'barStyleBlue', 'barStyleGreen', 'barStyleHead', 'themeLight', 'themeDark', 'themeSystem', 'themeMenu',
  'settingsLanguageChanged', 'settingsLanguageOverridden', 'settingsNotifications', 'settingsOn', 'settingsOff', 'settingsDenied', 'settingsUnavailable', 'settingsChanged', 'settingsLanguage',
  'pgConnectHere', 'pgNoAgents', 'settingsAgentSetup', 'settingsAgentRemove', 'settingsAgentConfirm', 'settingsAgentCancel', 'settingsAgentsBusy', 'settingsAgentsReadFailed',
  'awayForMinutes', 'awayForHours', 'awayAskedNamedOne', 'awayAskedNamed', 'awayAskedGenericOne', 'awayAskedGenericOneAgent', 'awayAskedGeneric',
  'awayFinished', 'awayFinishedOne', 'awayOfflineNamed', 'awayOffline', 'awayOfflineOne', 'awayUnreadableNamed', 'awayUnreadable', 'awayUnreadableOne', 'awayDismiss',
  'pgDoneSteps', 'pgDoneStepsOne', 'pgMoreSteps', 'pgMoreStepsOne', 'pgVersion', 'pgVersions', 'pgUnreadable', 'pgHowFix', 'pgFixAdvice',
  'groupOlderCount', 'groupMore', 'pgOverflow', 'pgStartSession', 'pgViewAll', 'pgViewWorking', 'markNeeds', 'markWorking', 'markNew', 'markFailed',
  'approvalHead', 'approvalAllow', 'approvalDeny', 'approvalDenyWhy', 'approvalReasonPlaceholder', 'approvalSendDeny', 'approvalReasonTooLong', 'approvalAskedInWindow', 'approvalSubagent', 'settingsApprovals', 'approvalSwitchFailed', 'settingsVersionCheck', 'versionSwitchFailed',
  'pgReady', 'pgUnreadableReply', 'pgUnknownAge', 'pgCopyChoice', 'pgSendChoice', 'pgPasteIn', 'pgSentTo', 'pgCopyAgain', 'pgCancel',
  'showAllQuestions', 'pgCopyFailed', 'pgOffline', 'pgNotSeen', 'pgNoOthers', 'pgNoOthersFor', 'clearFilters', 'pgStateOpen', 'pgWorkingHint', 'pgPasteLater', 'serveRetry', 'serveCopyMessage', 'serveSendBusy', 'pgNoQuestions', 'pgNoQuestionsElsewhere', 'pgOthers', 'pgStopped', 'pgDoneWeek', 'pgChipEmpty', 'pgStartIn', 'pgStartAny', 'pgConnect', 'pgConnected', 'pgTipNeeds', 'pgTipNeedsOne', 'pgTipWorking', 'pgTipOpen', 'pgTipOpenOne', 'pgTipCantRead', 'pgSideFold', 'pgSideOpen', 'sideClose', 'pgDetailRail',
  'pgSearchPlaceholder', 'pgSearchLabel', 'pgFilterBar', 'pgFilterAgent', 'pgFilterProject', 'pgFilterInterface', 'pgInterfaceCli', 'pgInterfaceApp', 'pgFilterClear', 'pgSearchEmpty', 'pgSearchNotesFailed', 'pgNotesLoading', 'pgShelfLoading', 'groupWaitOthersCount', 'groupMore',
] as const satisfies ReadonlyArray<keyof Strings>

export const pageWords = (s: Strings): Record<string, string> => ({
  ...Object.fromEntries(Object.entries(s.agentNames).map(([agent, name]) => [`agent:${agent}`, name])),
  ...Object.fromEntries(
    PAGE_WORDS.map(key => {
      const value = s[key] as unknown
      return [key, typeof value === 'function' ? String((value as (...blanks: string[]) => unknown)('\u0001', '\u0002')) : String(value)]
    }),
  ),
})

const esc = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

// The headers the page goes out with: its script and style run only with this page's nonce,
// it talks to its own server only, never sends the address (with its token) on to a link it
// opens, and cannot be framed by another page.
export const pagePolicy = (nonce: string): string =>
  `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`

const CLIP_CSS = `.clip{flex:1 1 0;min-width:0}.clip>summary,.clip[open]>summary{display:block;cursor:pointer}.clip>summary::before,.clip[open]>summary::before{content:none}.clip .short{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.clip .whole{display:none;white-space:pre-wrap;overflow-wrap:anywhere}.clip[open] .short{display:none}.clip[open] .whole{display:block}`

// The page: one column, a header, a row of agent icons, then what needs the person, what is moving,
// the rest by project and two closed shelves. Only the Needs you sheet is raised; everything else sits on
// the ground with hairlines. Sizes, spacing, motion and the derived states are tokens (page-look.ts); a
// phone (640px and narrower) lets the answers wrap two or three to a line at 48px and only the agent row stays pinned.
const PAGE_CSS = `
html{scrollbar-gutter:stable}
body{overflow-wrap:anywhere}
.col{width:100%;max-width:760px;margin:0 auto;padding-left:max(var(--s5),env(safe-area-inset-left,0px));padding-right:max(var(--s5),env(safe-area-inset-right,0px))}
.head .topbar{flex-wrap:nowrap;min-height:56px;padding-block:0;gap:var(--s3)}
.brand h1{white-space:nowrap}.brand h1 .ab-logo{display:block}
#offline{position:sticky;top:0;color:var(--alert);overflow-wrap:anywhere;padding:var(--s2) 0;border-bottom:1px solid var(--line)}
#offline:empty{display:none}
#offline:not(:empty){top:var(--head-h,56px);z-index:5;padding:var(--s3) max(var(--s4),calc((100vw - 760px)/2));border-color:color-mix(in srgb,var(--alert) 35%,var(--line));background:color-mix(in srgb,var(--alert) 9%,var(--ground))}
/* The away line: one line at the top of the content column, above the can't-read line. Each part stays whole when the line wraps, and the " · " separator ends a line, never starts one. It folds away on its own row track when the × is pressed. */
#away-line[hidden]{display:none}
#away-line .away-seg{white-space:nowrap}
#away-line .away-lead{color:var(--muted)}
#away-line .away-bold{font-weight:600;color:var(--ink)}
#away-line .away-x{flex:none;width:28px;height:28px;display:inline-grid;place-items:center;vertical-align:middle;padding:0;border:0;border-radius:var(--radius-m);background:transparent;color:var(--muted);cursor:pointer}
#away-line .away-x::before{content:"×";font-size:var(--text-sm);line-height:1}
#offline:not(:empty)::before{content:'!';display:inline-grid;place-items:center;width:20px;height:20px;border:1px solid currentColor;border-radius:var(--radius-round);margin-right:var(--s3);font-weight:600}
button,.btn{font:inherit;color:inherit}
button:hover,.btn:hover,summary:hover{background-color:var(--hover)}
button:active,.btn:active{background-color:var(--press)}
button:disabled,button[aria-disabled="true"]{color:var(--muted);border-color:var(--line);cursor:not-allowed}
${agentRowCss}
.link{border:0;background:none;padding:0;min-height:var(--hit);color:var(--ink);font-weight:600;cursor:pointer;text-decoration:underline;text-underline-offset:3px;text-decoration-thickness:1px}
.link:hover{background:none}
.page{flex:1;display:flex;flex-direction:column;gap:var(--s4);padding-top:var(--s4);padding-bottom:var(--s5)}
#board{display:flex;flex-direction:column;gap:0;min-width:0}
.shell[data-view="all"] #board>:not(.gone)~:not(.gone),.shell[data-view="needs"] #board>[data-sec="needs"]:not(.gone)~[data-sec="needs"]:not(.gone){margin-top:var(--s5)}
.sec>.fx.gone,.sheet>.fx.gone{display:none}
.fold-in>.fx.gone,.row-open>.fx.gone{display:none}
.sr-lbl,.drawer-btn .drawer-label,#settings-toggle>span,.c-meta .surf-pill .surf-lbl,.r-meta .surf-pill .surf-lbl{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.t-alert{color:var(--alert)}.t-quiet{color:var(--muted)}
${sheetCss}
.sheet-foot{display:grid;gap:var(--s2);padding:0 var(--s4) var(--s3)}
.sheet-foot:empty{display:none}
.sheet-foot p{margin:0;color:var(--muted)}
.cards,.rows{list-style:none;margin:0;padding:0}
.cards>li+li .card{border-top:1px solid var(--line)}
.card{display:grid;grid-template-columns:24px minmax(0,1fr);gap:var(--s2) var(--s3);padding:var(--s2) var(--s4);min-width:0}
.approvals .card{grid-template-columns:minmax(0,1fr)}
.arrived>.fx>.fx-in{animation:glow var(--dur-glow) var(--ease-out)}
.c-body{min-width:0;display:flex;flex-direction:column;gap:var(--s1)}
.approval-command{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font-family:var(--font-mono);font-size:var(--text-sm);max-height:40vh;overflow:auto}
.approval-why[hidden]{display:none}
.c-meta,.r-meta,.note,.context{overflow-wrap:anywhere}
.c-meta{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s1) var(--s3);font-size:var(--text-xs);line-height:1.4;color:var(--muted)}
.codex-wait-line{flex-wrap:nowrap;white-space:nowrap}
.c-meta .who{color:var(--ink);font-weight:600}
.q-toggle{display:flex;align-items:baseline;gap:var(--s2);width:100%;max-width:100%;min-width:0;padding:0;border:0;background:transparent;text-align:left;cursor:pointer}
.q-toggle:hover{background:transparent}
.q-toggle .q-arrow{flex:none;font-size:var(--text-xs);color:var(--muted);transition:transform var(--dur-base) var(--ease-out)}
.q-toggle[aria-expanded="true"] .q-arrow{transform:rotate(90deg)}
.q{margin:0;font-size:var(--text-sm);line-height:1.3;font-weight:600;overflow-wrap:anywhere}
.q-toggle .q{flex:1 1 auto;min-width:0;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;line-clamp:2;white-space:normal;overflow:hidden}
.card.open .q-toggle .q{display:block;-webkit-line-clamp:unset;line-clamp:unset;overflow:visible}
.route-pill{display:inline-flex;align-items:center;padding:0 var(--s1);border:1px solid var(--line-strong);border-radius:var(--radius-s);background:var(--inset);color:var(--muted);font:600 var(--text-xs)/1.3 var(--font-sans);white-space:nowrap;flex:none}
.route-pill.route-queue{border-color:color-mix(in srgb,var(--soon) 45%,var(--line-strong));color:var(--soon)}
.route-pill.route-paste{border-color:var(--line-strong);color:var(--muted)}
.route-pill.route-more{border-color:var(--line);color:var(--muted)}
.c-line2{display:flex;align-items:center;gap:var(--s2);min-width:0;font-size:var(--text-xs);line-height:1.4;color:var(--muted)}
.c-line2 .c-meta{flex:1 1 auto;min-width:min(56%,12rem);gap:0 var(--s2);white-space:nowrap}
.c-line2 .c-meta>span:not(.surf-pill,.ag){min-width:0;overflow:hidden;text-overflow:ellipsis}
.c-line2 .c-meta>.route-pill,.c-line2 .c-meta>span:not(.surf-pill,.ag,.c-project,.route-pill){flex:none;overflow:visible}
.card:not(.open) .c-line2:has(.route-pill){flex-wrap:wrap}
.card:not(.open) .c-line2:has(.route-pill) .c-meta{min-width:min(100%,12rem)}
.c-line2 .c-meta>span.c-project{flex:1 1 min(8em,54%);min-width:min(8em,54%);max-width:max-content}
.card.open .c-project{white-space:normal}
.c-line2 .answers{margin-left:auto;flex:none;padding-top:0;gap:var(--s1)}
.c-line2 .answers button{min-height:28px;padding:0 var(--s2);font-size:var(--text-xs)}
.c-line2 .answers button.quiet{padding:0 var(--s1)}
.card:not(.open) .c-body:has(>.q-toggle){display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);align-items:center}
.card:not(.open) .c-body:has(>.q-toggle)>:not(.q-toggle,.c-line2){grid-column:1/-1}
.card:not(.open) .c-line2>.fx:not(.gone):has(.answer-picks){min-width:0;max-width:100%;margin-left:auto}
.card:not(.open) .c-line2 .answers{min-width:0;max-width:100%;flex-wrap:nowrap}
.card:not(.open) .c-line2 .answer-picks{flex-wrap:wrap}
.approval-card .c-body{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr) auto;align-items:center;gap:var(--s2)}
.approval-card .c-meta{min-width:0;flex-wrap:nowrap;white-space:nowrap;overflow:hidden}
.approval-card .c-meta>span,.approval-card summary{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.approval-card .note,.approval-card .approval-why,.approval-card .approval-detail[open],.approval-card:has(.approval-detail[open]) .answers{grid-column:1/-1}
.card-fold>.fold-in{display:grid;gap:var(--s2);min-width:0}
.card.open .card-fold>.fold-in{padding-top:var(--s2)}
.c-task{margin:0;font-size:var(--text-sm);font-weight:600;color:var(--ink)}
.note,.context{margin:0;color:var(--muted)}
.native-options{margin:0;padding-left:var(--s5);color:var(--muted)}
.answers{display:flex;flex-wrap:wrap;gap:var(--s2);align-items:center;padding-top:var(--s1)}
.answers:has(.answer-picks){flex-wrap:nowrap}
.answer-picks{display:flex;flex:1 1 auto;min-width:0;flex-wrap:wrap;gap:var(--s2);align-items:center}
.c-line2 .answer-picks{gap:var(--s1);flex-wrap:nowrap}
.btn,.answers button,.acts button,.state button,.composer button,.shelf-head,.pfoot .btn{font:inherit;font-size:var(--text-sm);display:inline-flex;align-items:center;max-width:100%;min-height:var(--hit);padding:0 var(--s3);border:1px solid var(--btn-line);border-radius:var(--radius-m);background:var(--surface);color:var(--ink);cursor:pointer;text-align:left;overflow-wrap:anywhere;text-decoration:none;transition:background-color var(--dur-fast) var(--ease-out),border-color var(--dur-fast) var(--ease-out)}
button.primary{background:var(--act);border-color:var(--act);color:var(--on-act)}
button.quiet{border-color:transparent;background:transparent;color:var(--ink);text-decoration:underline;text-underline-offset:3px;text-decoration-thickness:1px}
.btn:hover:not(.primary):not(:disabled),.answers button:hover:not(.primary):not(:disabled),.acts button:hover:not(.primary):not(:disabled),.state button:hover:not(.primary):not(:disabled),.composer button:hover:not(.primary):not(:disabled){background-color:color-mix(in srgb,var(--ink) 6%,var(--surface))}
button.quiet:hover:not(:disabled),.side .pfoot .btn:hover:not(:disabled){background-color:var(--hover)}
button.primary:hover:not(:disabled){background:color-mix(in srgb,var(--ink) 84%,var(--surface));border-color:color-mix(in srgb,var(--ink) 84%,var(--surface))}
button.primary:disabled{background:var(--act);border-color:var(--act);color:var(--on-act);opacity:1;cursor:not-allowed}
button.chk{position:relative;width:20px;height:20px;margin:0;padding:0;border:1.5px solid var(--line-strong);border-radius:var(--radius-round);background:var(--surface);color:transparent;display:grid;place-items:center;cursor:pointer;font-size:var(--text-xs);line-height:1;transition:background-color var(--dur-fast) var(--ease-out),border-color var(--dur-fast) var(--ease-out),color var(--dur-fast) var(--ease-out)}
button.chk:hover,button.chk:focus-visible{border-color:var(--done);color:var(--done);background-color:color-mix(in srgb,var(--done) 10%,var(--surface))}
.ag.ag-sm{width:16px;height:16px;border-radius:var(--radius-s);font-size:var(--text-xs)}
.answers button.choice[aria-pressed="true"],.acts button.choice[aria-pressed="true"]{border-color:var(--act);background:color-mix(in srgb,var(--act) 12%,var(--hover))}
.answers button.answer-send{flex:0 0 var(--hit);width:var(--hit);min-width:var(--hit);justify-content:center;margin-left:auto;padding:0;background:var(--act);border-color:var(--act);color:var(--on-act);font-size:var(--text-sm)}
.c-line2 .answers button.answer-send{flex:0 0 28px;width:28px;min-width:28px;min-height:28px;padding:0}
.answers button.answer-send[data-copy="1"]{flex:0 0 auto;width:auto;min-width:var(--hit);gap:var(--s1);padding:0 var(--s3);background:var(--surface);border-color:var(--btn-line);color:var(--ink)}
.c-line2 .answers button.answer-send[data-copy="1"]{flex:0 0 auto;width:auto;min-width:28px;min-height:28px;padding:0 var(--s2)}
.answers button.answer-send[data-copy="1"] .sr-lbl{position:static;width:auto;height:auto;overflow:visible;clip-path:none;white-space:nowrap;font-size:var(--text-xs);font-weight:600}
.answers button.answer-send[data-copy="1"]:hover:not(:disabled){background:var(--hover);border-color:var(--btn-line);color:var(--ink)}
.answers button.answer-send[data-copy="1"]:disabled{background:var(--surface);border-color:var(--line);color:var(--muted);opacity:.65}
.answers button.answer-send:hover:not(:disabled){background:color-mix(in srgb,var(--ink) 84%,var(--surface));border-color:color-mix(in srgb,var(--ink) 84%,var(--surface))}
.answers button.answer-send:disabled{background:var(--act);border-color:var(--act);color:var(--on-act);opacity:.35;cursor:default}
.answers button.answer-send[data-sending="1"]:disabled{opacity:1;cursor:not-allowed}
.chev{display:inline-block;transition:transform var(--dur-base) var(--ease-out)}.chev::before{content:"▸"}
.open>.shelf-head .chev{transform:rotate(90deg)}
code{display:block;max-width:100%;overflow-x:auto;white-space:pre;font:var(--text-xs)/1.5 var(--font-mono);padding:var(--s1) var(--s2);border:1px solid var(--line);border-radius:var(--radius-s);background:var(--inset);color:var(--ink)}
.state{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s2) var(--s3)}
.state .msg{display:inline-flex;align-items:center;gap:var(--s2);min-width:0;line-break:strict}
.ok{color:var(--done)}.go{color:var(--ink)}
.dots{display:inline-flex;gap:var(--s1);margin-left:var(--s2)}.dots i{width:4px;height:4px;border-radius:var(--radius-round);background:currentColor;animation:dot var(--dur-dots) infinite ease-in-out}
.dots i:nth-child(2){animation-delay:.2s}.dots i:nth-child(3){animation-delay:.4s}
.composer{display:grid;gap:var(--s2)}
textarea{display:block;width:100%;min-width:0;font:inherit;font-size:var(--text-sm);line-height:1.5;padding:var(--s2) var(--s3);border:1px solid var(--line-strong);border-radius:var(--radius-m);background:var(--surface);color:var(--ink);resize:vertical;min-height:76px;transition:border-color var(--dur-fast) var(--ease-out)}
textarea:focus{border-color:var(--ink);outline:2px solid var(--ink);outline-offset:-1px}
.cf{display:flex;flex-wrap:wrap;gap:var(--s2);align-items:center;justify-content:flex-end}
.cf .where{margin-right:auto;font-size:var(--text-xs);color:var(--muted)}
.receipt,.said-line{margin:0;font-size:var(--text-sm);color:var(--muted)}
.receipt.t-alert{color:var(--alert)}.receipt-box{display:grid;gap:var(--s2)}
.press-result{font-size:var(--text-sm)}.press-result .acts{margin-top:var(--s2)}.press-result:empty{display:none}.press-result.done{color:var(--done)}.press-result.alert{color:var(--alert)}
.receipt,.press-result.wait,.press-result.done,.press-result.alert{position:relative;padding:var(--s2) var(--s3) var(--s2) calc(var(--s3) + 24px);border:1px solid var(--line);border-radius:var(--radius-s)}
.receipt::before,.press-result.wait::before,.press-result.done::before,.press-result.alert::before{content:"";position:absolute;left:var(--s3);top:calc(var(--s2) + 2px);width:16px;height:16px;background:currentColor}
.receipt.t-wait,.press-result.wait{color:var(--receipt-wait);background:var(--receipt-wait-bg);border-color:var(--receipt-wait-line)}
.receipt.t-wait::before,.press-result.wait::before{-webkit-mask:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none' stroke='black' stroke-width='1.7' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='8' cy='8' r='6'/%3E%3Cpath d='M8 4.8V8l2.4 1.6'/%3E%3C/svg%3E") center/contain no-repeat;mask:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none' stroke='black' stroke-width='1.7' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='8' cy='8' r='6'/%3E%3Cpath d='M8 4.8V8l2.4 1.6'/%3E%3C/svg%3E") center/contain no-repeat}
.receipt.t-done,.press-result.done{color:var(--receipt-done);background:var(--receipt-done-bg);border-color:var(--receipt-done-line)}
.receipt.t-done::before,.press-result.done::before{-webkit-mask:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none' stroke='black' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='8' cy='8' r='6'/%3E%3Cpath d='m5.4 8.2 1.8 1.8 3.6-3.8'/%3E%3C/svg%3E") center/contain no-repeat;mask:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none' stroke='black' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='8' cy='8' r='6'/%3E%3Cpath d='m5.4 8.2 1.8 1.8 3.6-3.8'/%3E%3C/svg%3E") center/contain no-repeat}
.receipt.t-alert,.press-result.alert{color:var(--receipt-fail);background:var(--receipt-fail-bg);border-color:var(--receipt-fail-line)}
.receipt.t-alert::before,.press-result.alert::before{-webkit-mask:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none' stroke='black' stroke-width='1.7' stroke-linecap='round'%3E%3Ccircle cx='8' cy='8' r='6'/%3E%3Cpath d='M8 4.8v3.6M8 11.2h.01'/%3E%3C/svg%3E") center/contain no-repeat;mask:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none' stroke='black' stroke-width='1.7' stroke-linecap='round'%3E%3Ccircle cx='8' cy='8' r='6'/%3E%3Cpath d='M8 4.8v3.6M8 11.2h.01'/%3E%3C/svg%3E") center/contain no-repeat}
.state.t-wait .msg{color:inherit}
.press-result textarea{margin-top:var(--s2);font-size:var(--text-sm)}
.empty{display:grid;gap:var(--s1);padding:var(--s4)}
.empty p{margin:0}.empty .sub{font-size:var(--text-xs);color:var(--muted)}.empty .btn{justify-self:start}
.sec{display:flex;flex-direction:column;gap:var(--s2)}
.sec-head{display:flex;align-items:center;gap:var(--s2);flex-wrap:wrap}
.view-title{margin:0 0 var(--s4);font-size:var(--text-lg);line-height:1.4}
.sec-head h2{margin:0;font-size:var(--text-2xs);line-height:1.4;font-weight:600;color:var(--muted)}
.sec-head .count,.shelf-head .count{min-width:20px;padding:0 var(--s1);border-radius:var(--radius-round);background:var(--inset);color:var(--muted);font-size:var(--text-2xs);font-weight:600;line-height:18px;text-align:center;font-variant-numeric:tabular-nums}
.sec-head .count:empty,.shelf-head .count:empty{display:none}
.sec-head .on-way{font-size:var(--text-2xs);color:var(--muted)}
.sec>p{margin:0;color:var(--muted)}
.proj{margin:var(--s3) 0 var(--s2);font-size:var(--text-xs);font-weight:600;color:var(--muted)}
.proj-more{margin:var(--s1) 0 var(--s2);font-size:var(--text-xs)}
.rows{border-top:1px solid var(--line)}
.rows.bare{border-width:0}
.row-btn:focus-visible{outline-offset:-2px}
div.row-btn{cursor:default}
.rows>li+li>.fx>.fx-in{border-top:1px solid var(--line)}
.row-btn{width:100%;display:grid;grid-template-columns:12px 24px minmax(0,1fr) auto 16px;gap:var(--s2);align-items:center;text-align:left;border:0;background:transparent;padding:var(--s1) var(--s2);min-height:var(--hit);cursor:pointer;border-radius:var(--radius-s);color:inherit;transition:background-color var(--dur-fast) var(--ease-out)}
.row.open .row-btn{background:var(--current);border-radius:var(--radius-s) var(--radius-s) 0 0}
.r-text{min-width:0}
.r-in{min-width:0;display:flex;flex-direction:column;gap:var(--s1)}
.r-title{font-size:var(--text-sm);line-height:1.3;font-weight:600;overflow-wrap:anywhere}
.row:not(.open) .r-title{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.row.open .r-title{white-space:normal;overflow:visible;text-overflow:clip}
.row.open .r-meta .r-step{white-space:normal;overflow:visible;text-overflow:clip}
.r-meta{font-size:var(--text-xs);line-height:1.4;color:var(--muted);display:flex;flex-wrap:wrap;align-items:center;gap:var(--s1) var(--s2)}
.r-meta>span+span{margin-left:0}
.surf-wrap{display:inline-flex;align-items:center;gap:var(--s1);flex:none}
.surf-pill{display:inline-flex;align-items:center;gap:var(--s1);padding:0 var(--s1);border:1px solid transparent;border-radius:var(--radius-s);font:600 var(--text-xs)/1.3 var(--font-sans);white-space:nowrap;flex:none}
.surf-pill svg.si{width:10px;height:10px;flex:none;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
.surf-cli{background:var(--surf-cli-bg);border-color:var(--surf-cli-line);color:var(--surf-cli-ink)}
.surf-app{background:var(--surf-app-bg);border-color:var(--surf-app-line);color:var(--surf-app-ink)}
.surf-pill.surf-icon{padding:0 var(--s1)}
.c-meta .surf-pill,.r-meta .surf-pill{position:relative;padding:0 var(--s1);gap:0;vertical-align:-1px}
.r-chev{width:16px;height:16px;color:var(--muted);transition:transform var(--dur-base) var(--ease-out)}
.r-chev::before{content:'';display:block;width:7px;height:7px;margin:var(--s1) 0 0 0;border-top:2px solid currentColor;border-right:2px solid currentColor;transform:rotate(45deg)}
.row-btn[aria-expanded="true"] .r-chev{transform:rotate(90deg)}
div.row-btn .r-chev{visibility:hidden}
.r-meta .st{color:var(--ink)}
.r-meta .st.t-quiet{color:var(--muted)}
.r-meta .r-step{color:var(--ink);font-weight:600;min-width:0;max-width:min(40ch,100%);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.r-meta .r-step.r-quiet{color:inherit;font-weight:inherit}
.r-meta .r-proj{white-space:nowrap;max-width:20ch;overflow:hidden;text-overflow:ellipsis}
.done-acts{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:var(--s2);padding:0 var(--s2) var(--s1)}
.r-meta .prog{display:inline-flex;align-items:center;gap:var(--s2);vertical-align:-1px}
.r-meta .prog span{margin-left:0}
.pbar{display:inline-flex;align-items:center;gap:2px;width:96px;height:8px;flex:none}
.pbar i,.sw i{flex:1 1 0;min-width:5px;height:6px;border-radius:var(--radius-round);background:var(--bar-done);transition:background-color var(--dur-layout) var(--ease-out),height var(--dur-layout) var(--ease-out)}
.pbar .c-c,.sw .c-c{height:8px;background:var(--bar-now)}
.pbar .c-w{background:var(--waiting)}
.pbar .c-b{background:var(--alert)}
.pbar .c-r{background:var(--alive)}
.pbar .c-t,.sw .c-t{background:transparent;border:1px solid var(--line-strong)}
.pbar .c-n{background:transparent;border:1px solid var(--line)}
.pbar.cont{position:relative;display:block;height:6px;border-radius:var(--radius-round);border:1px solid var(--line-strong)}
.pbar.cont b{position:absolute;left:0;top:0;bottom:0;border-radius:var(--radius-round);background:var(--bar-done);transition:width var(--dur-layout) var(--ease-out)}
.pbar.cont u{position:absolute;top:-2px;bottom:-2px;width:2px;background:var(--bar-now)}
.pbar.cont u.c-w{background:var(--waiting)}
.pbar.cont u.c-b{background:var(--alert)}
.pbar.cont u.c-r{background:var(--alive)}
[data-bar="blue"] .pbar .c-x,[data-bar="blue"] .pbar .c-c,[data-bar="blue"] .pbar.cont b,[data-bar="blue"] .pbar.cont u.c-c,[data-sw="blue"] .sw .c-x,[data-sw="blue"] .sw .c-c{background:var(--accent)}
[data-bar="green"] .pbar .c-x,[data-bar="green"] .pbar .c-c,[data-bar="green"] .pbar.cont b,[data-bar="green"] .pbar.cont u.c-c,[data-sw="green"] .sw .c-x,[data-sw="green"] .sw .c-c{background:var(--done)}
.pcount{font-variant-numeric:tabular-nums;color:var(--ink)}
.sw{display:inline-flex;align-items:center;gap:2px;width:36px;height:8px;flex:none}
@media (max-width:560px){.pbar{width:auto;min-width:72px}.pbar.cont{width:72px}}
.r-right.t-alert{color:var(--alert)}
.r-right.t-stale{color:var(--soon);font-weight:600}
.r-right{font-family:var(--font-mono);font-size:var(--text-xs);color:var(--muted);font-variant-numeric:tabular-nums;white-space:nowrap;max-width:9em;overflow:hidden;text-overflow:ellipsis}
.row-open{background:var(--current);border-radius:0 0 var(--radius-s) var(--radius-s);padding:var(--s1) var(--s2) var(--s3) calc(var(--s2) + 36px);display:grid;gap:var(--s3);min-width:0;opacity:0;transition:opacity var(--dur-base) var(--ease-out)}
.row.open .row-open{opacity:1}
.steps{list-style:none;margin:0;padding:0;display:grid;gap:var(--s1)}
.steps li{display:grid;grid-template-columns:22px minmax(0,1fr);gap:var(--s2);align-items:baseline}
/* A step's Done button sits under its text, one line wide at most; the whole step is its title. */
.steps li>button{grid-column:2;justify-self:start;max-width:100%;min-width:0}
.steps li>button>span{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.steps .now .t{font-weight:600}
.steps .mk{text-align:center}
.t-quiet .short,.t-quiet .whole{color:var(--muted)}
.row-open details:not(.clip)>summary{cursor:pointer;color:var(--muted);list-style:none}
.row-open details:not(.clip)>summary::before{content:"▸ ";color:var(--muted)}.row-open details[open]:not(.clip)>summary::before{content:"▾ "}
.row-open details:not(.clip)>summary::-webkit-details-marker{display:none}
.acts{display:flex;flex-wrap:wrap;gap:var(--s2);align-items:center}
.s-doing,.k-input,.k-reply,.n-active{color:var(--ink)}
.s-waiting,.k-confirm,.k-choose,.n-waiting{color:var(--waiting-text)}
.s-blocked{color:var(--alert)}.n-today{color:var(--done)}.s-running{color:var(--alive)}.s-done,.s-todo,.s-cancelled{color:var(--muted)}
.shelf{display:block}
.shelf-head{display:flex;gap:var(--s2);width:100%;border-width:1px 0;border-color:var(--line);border-radius:0;background:transparent;color:var(--muted);min-height:var(--hit);padding:var(--s2);font-size:var(--text-2xs);line-height:1.4;font-weight:600}
.shelf .rows{border-top:0}
.shelf-body{display:grid;gap:var(--s2);padding:var(--s3) var(--s2);min-width:0}
.shelf-body .quiet{margin:0;color:var(--muted)}
.shelf-body textarea{font-family:var(--font-mono);min-height:72px}
.hid{display:grid;gap:var(--s2);padding:var(--s2) 0;min-width:0}
.hid+.hid{border-top:1px solid var(--line)}
.hid p{margin:0}
.fresh{display:grid;grid-template-columns:auto minmax(0,1fr);gap:var(--s1) var(--s4);padding:var(--s6) 0;max-width:560px}
.fresh p{grid-column:2;margin:0;color:var(--muted)}
.fresh p:first-of-type{font-weight:600;color:var(--ink)}
.fresh .ab-icon{display:block;grid-row:1/span 2;align-self:center}
.pfoot{display:flex;flex-wrap:wrap;gap:var(--s2) var(--s4);align-items:center;border-top:1px solid var(--line);padding-top:var(--s4);font-size:var(--text-xs);color:var(--muted)}
.pfoot p{margin:0}.pfoot .press-result{flex-basis:100%}
#note{position:sticky;bottom:0;padding:var(--s3) 0;background:var(--ground);border-top:1px solid var(--line);overflow-wrap:anywhere}
#note:empty{display:none}#note.done{color:var(--done)}#note.alert{color:var(--alert)}
.lost{display:grid;gap:var(--s2);padding:var(--s3) var(--s4);border:1px solid var(--line-strong);border-radius:var(--radius-m)}
.lost .where{font-weight:600}
.notices{display:grid;gap:var(--s2)}.notices p{margin:0}
${CLIP_CSS}
/* The sidebar, the rail and the work beside them. */
.shell{display:block}
.side{display:none}
.stage{min-width:0}
.detail-rail{display:none}
.view-tabs,.detail-backdrop{display:none}
.d-head{display:flex;align-items:center;gap:var(--s2);padding:var(--s3) var(--s3) var(--s3) var(--s4);border-bottom:1px solid var(--line);font-size:var(--text-xs);color:var(--muted)}
.d-head .ag{flex:none}
.d-meta{flex:1 1 auto;min-width:0;overflow-wrap:anywhere}
.d-close{flex:none;width:32px;height:32px;display:inline-grid;place-items:center;padding:0;border:0;border-radius:var(--radius-m);background:transparent;color:var(--muted);cursor:pointer;transition:background-color var(--dur-fast) var(--ease-out),color var(--dur-fast) var(--ease-out)}
.d-close:hover{background:var(--hover);color:var(--ink)}
.d-close:active{background:var(--press)}
.d-close>svg.i{width:16px;height:16px}
.d-body{padding:var(--s4);display:grid;gap:var(--s3);min-width:0}
.d-title{margin:0;font-size:var(--text-sm);line-height:1.4;font-weight:600;overflow-wrap:anywhere}
.d-body .row-open{opacity:1;background:transparent;padding:0;border-radius:0}
.row.selected .row-btn,.card.selected{background:var(--current)}
.card-detail-btn{display:none}
.s-brand{display:flex;align-items:center;gap:var(--s2);min-height:40px;padding:0 var(--s2)}
.s-brand .b-logo{flex:1 1 auto;display:flex;align-items:center;min-width:0}.s-brand .b-logo svg,.s-brand .b-icon svg{display:block}
.s-brand .b-icon{display:none}
/* the logo and the icon: the light is the board's status (is-idle, is-working, is-waiting, is-offline) */
${LOGO_CSS}
${ICON_CSS}
.ab-icon.is-arriving .ab-board{transform-box:view-box;transform-origin:32px 32px}
.s-toggle{flex:none;width:32px;height:32px;display:inline-grid;place-items:center;padding:0;border:0;border-radius:var(--radius-m);background:transparent;color:var(--muted);cursor:pointer;transition:background-color var(--dur-fast) var(--ease-out),color var(--dur-fast) var(--ease-out)}
.s-toggle:hover{background:var(--hover);color:var(--ink)}
.s-toggle:active{background:var(--press)}
.s-group{display:flex;flex-direction:column;gap:var(--s1)}
.s-label{margin:0 0 var(--s1);padding:0 var(--s2);font-size:var(--text-xs);font-weight:600;color:var(--muted)}
.s-item{position:relative;display:flex;align-items:center;gap:var(--s3);width:100%;max-width:none;min-height:36px;padding:4px var(--s2);border:0;border-radius:var(--radius-m);background:transparent;color:var(--ink);font-size:var(--text-sm);line-height:1.3;text-align:left;cursor:pointer;transition:background-color var(--dur-fast) var(--ease-out)}
.s-item:hover{background:var(--hover)}
.s-item:active{background:var(--press)}
.s-item[aria-pressed="true"]{background:var(--current);font-weight:600}
.s-item>svg.i{width:18px;height:18px;margin-inline:var(--s1)}
.s-item .ag{position:relative;width:24px;height:24px;border-radius:var(--radius-s);flex:none}

.s-item>.stmk{width:18px;height:18px;margin-inline:var(--s1)}
.s-item>.stmk[data-mark][data-on]{-webkit-mask-size:14px;mask-size:14px}
.list-more{margin:var(--s1) var(--s2);align-self:start}
.s-project::before{content:"";flex:none;width:18px;height:18px;margin-inline:var(--s1);background:var(--muted);-webkit-mask:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none' stroke='black' stroke-width='1.6' stroke-linejoin='round'%3E%3Cpath d='M2 4.5h4l1.5 1.5H14v6.5H2z'/%3E%3C/svg%3E") center/contain no-repeat;mask:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none' stroke='black' stroke-width='1.6' stroke-linejoin='round'%3E%3Cpath d='M2 4.5h4l1.5 1.5H14v6.5H2z'/%3E%3C/svg%3E") center/contain no-repeat}
.s-txt{flex:1 1 auto;min-width:0;overflow-wrap:anywhere}
.s-agent{gap:var(--s2)}
.s-agent .s-txt{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.s-n{flex:none;font-size:var(--text-xs);color:var(--muted);font-variant-numeric:tabular-nums}
.s-n:empty{display:none}
.s-n.hot,.side .badge{position:static;flex:none;min-width:22px;height:22px;padding:0 var(--s1);border:0;border-radius:var(--radius-round);background:var(--inset);color:var(--ink);font-size:var(--text-2xs);font-weight:600;line-height:22px;text-align:center;font-variant-numeric:tabular-nums}
.side .badge:not(.bad)::before{content:"";display:inline-block;margin-right:var(--s1);width:7px;height:7px;border-radius:var(--radius-round);background:var(--waiting)}
.side .badge{margin-left:auto}
.side .badge.bad{background:var(--alert);color:var(--on-accent)}
.s-agent[data-presence] .ag::after,.s-agent.working .ag::after{content:"";position:absolute;right:-5px;bottom:-5px;width:9px;height:9px;border:2px solid var(--ground);border-radius:var(--radius-round)}
.s-agent[data-presence="open"] .ag::after,.s-agent[data-presence="connected"] .ag::after{border-color:var(--alive);background:var(--ground)}
.s-agent[data-presence="offline"] .ag::after{border-radius:var(--radius-s);background:var(--muted)}
.s-agent[data-presence="notseen"] .ag::after{background:linear-gradient(var(--muted),var(--muted)) center/6px 2px no-repeat var(--ground)}
.s-agent.working .ag::after{border-color:var(--ground);border-radius:var(--radius-round);background:var(--alive)}
.s-agent[aria-pressed="true"].working .ag::after,.s-agent[aria-pressed="true"][data-presence="offline"] .ag::after,.s-agent[aria-pressed="true"][data-presence="notseen"] .ag::after{border-color:var(--current)}
.shell[data-empty="1"] :is(.s-views,.s-projects,.s-search,.f-bar,.pulse-bar,.hud-filter-btn){display:none}
.hud-filter-btn{margin-left:auto}
.hud-filter-btn[data-active="1"],.hud-filter-btn[aria-expanded="true"]{background:var(--current);color:var(--ink)}
.context-loading{margin:var(--s1) 0 0;color:var(--muted);font-size:var(--text-xs)}
.context-loading[hidden]{display:none}
.s-search-retry{align-self:flex-start;padding:0 var(--s2);border:0;background:none;color:var(--muted);font:inherit;font-size:var(--text-xs);text-align:left;text-decoration:underline;cursor:pointer}
.s-search-retry[hidden]{display:none}
.s-search{position:relative;display:flex;align-items:center;gap:var(--s2);min-height:var(--hit);padding:0 var(--s2);border:1px solid var(--line-strong);border-radius:var(--radius-m);background:var(--inset)}
.s-search:focus-within{border-color:var(--ink);outline:2px solid var(--ink);outline-offset:-1px}
.s-search svg.i{flex:none;width:16px;height:16px;color:var(--muted)}
.s-search input{flex:1 1 auto;width:100%;min-width:0;border:0;background:transparent;color:var(--ink);font:inherit;font-size:var(--text-sm);line-height:1.4;padding:0;outline:none}
.s-search input::placeholder{color:var(--muted)}
.s-search-key{flex:none;padding:0 var(--s1);border:1px solid var(--line);border-radius:var(--radius-s);color:var(--muted);font-family:var(--font-sans);font-size:var(--text-xs);line-height:1.4}
.f-bar{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s2);min-width:0}
.f-group{position:relative}
button.f-chip{display:inline-flex;align-items:center;gap:var(--s1);min-height:var(--hit);padding:0 var(--s3);border:1px solid var(--btn-line);border-radius:var(--radius-round);background:var(--surface);color:var(--ink);font:inherit;font-size:var(--text-xs);line-height:1.4;cursor:pointer;transition:background-color var(--dur-fast) var(--ease-out),border-color var(--dur-fast) var(--ease-out)}
button.f-chip:hover{background:var(--hover)}
button.f-chip[data-active="1"]{border-color:var(--ink);background:var(--current);font-weight:600}
button.f-chip::after{content:"";width:6px;height:6px;margin-left:var(--s1);border-right:1.5px solid var(--muted);border-bottom:1.5px solid var(--muted);transform:translateY(-1px) rotate(45deg)}
button.f-chip[aria-expanded="true"]::after{transform:translateY(2px) rotate(-135deg)}
.f-menu{position:absolute;top:calc(100% + var(--s1));left:0;z-index:6;min-width:184px;max-width:260px;max-height:280px;overflow:auto;display:grid;gap:var(--s1);padding:var(--s1);border:1px solid var(--line-strong);border-radius:var(--radius-m);background:var(--ground)}
.f-menu[hidden]{display:none}
.f-opt{display:flex;align-items:center;justify-content:space-between;gap:var(--s3);width:100%;min-height:var(--hit);padding:var(--s1) var(--s2);border:0;border-radius:var(--radius-s);background:transparent;color:var(--ink);font:inherit;font-size:var(--text-xs);line-height:1.4;text-align:left;cursor:pointer;transition:background-color var(--dur-fast) var(--ease-out)}
.f-opt:hover{background:var(--hover)}
.f-opt[aria-checked="true"]{background:var(--current);font-weight:600}
.f-opt-n{flex:none;color:var(--muted);font-variant-numeric:tabular-nums}
.f-bar .quiet{min-height:var(--hit);padding:0 var(--s2);font-size:var(--text-xs)}
/* #1023: the first line. The filter chips on the left; on the right, a count per view and the board's freshness, each one press away. */
.f-row{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s2);min-width:0}
.pulse-bar{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s1);margin-left:auto}
.pulse-bar button{display:inline-flex;align-items:center;gap:var(--s1);min-height:28px;padding:0 var(--s2);border:1px solid var(--line-strong);border-radius:var(--radius-round);background:var(--surface);color:var(--muted);font:inherit;font-size:var(--text-xs);font-weight:600;line-height:1.4;font-variant-numeric:tabular-nums;white-space:nowrap;cursor:pointer;transition:background-color var(--dur-fast) var(--ease-out),border-color var(--dur-fast) var(--ease-out),color var(--dur-fast) var(--ease-out)}
.pulse-bar button:hover{border-color:var(--muted);color:var(--ink)}
.pulse-bar button[aria-pressed="true"]{border-color:var(--ink);color:var(--ink);background:var(--current)}
.pulse-bar svg.i{width:12px;height:12px}
.pulse-bar .p-need::before{content:"";width:7px;height:7px;border-radius:var(--radius-round);background:var(--waiting)}
.pulse-bar .sync-btn{font-weight:500}
.pulse-bar .sync-btn.is-stale{border-color:var(--waiting-text);color:var(--waiting-text);font-weight:600}
.pulse-bar .sync-btn.is-spin svg.i{animation:sync-spin var(--dur-layout) var(--ease-out)}
@keyframes sync-spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.pulse-bar .sync-btn.is-spin svg.i{animation:none}}
/* A page that has not heard from the board dims its rows until the next good answer; the first line stays clear. */
#board.stale :is(.rows,.cards){opacity:.55;transition:opacity var(--dur-fast) var(--ease-out)}
/* Settings occupies the reserved sidebar row and follows the work when the sidebar folds. */
.s-foot{margin-top:auto;position:sticky;bottom:0;background:var(--ground);padding:var(--s1) 0 max(var(--s1),env(safe-area-inset-bottom,0px));border-top:1px solid var(--line)}
.side .pfoot{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-start;gap:var(--s1) var(--s2);border-top:0;padding:0 0 0 var(--s2)}
.side .pfoot .set-row{margin-left:auto}
.side .pfoot .grow{display:none}
/* Close the board shows its name beside the icon (#1145): an X alone did not say it stops the board */
.pfoot #close,.pfoot #settings-toggle{display:inline-flex;gap:var(--s1);width:auto;height:var(--hit);min-width:var(--hit);min-height:var(--hit);padding:0 var(--s2);font:inherit;font-size:var(--text-xs)}
/* Close the board is a red power sign with no words: its name is the tooltip and what a screen reader says. */
.pfoot #close{justify-content:center;align-items:center;padding:0;color:var(--alert)}.pfoot #close svg.i{width:18px;height:18px;stroke-width:2}
.pfoot #close:hover{color:var(--alert);background-color:color-mix(in srgb,var(--alert) 12%,transparent)}
.pfoot #settings-toggle{justify-content:center;align-items:center;padding:0}.pfoot #settings-toggle svg.i{width:17px;height:17px}
.side .pfoot .btn{min-height:24px;padding-inline:var(--s2);font-size:var(--text-xs);color:var(--muted)}
.side .pfoot .btn:hover{color:var(--ink)}
.side .pfoot p{order:3;flex-basis:100%}
.ver-link{display:inline-flex;align-items:center;gap:var(--s1);color:color-mix(in srgb,var(--muted) 75%,var(--surface));font-size:var(--text-xs);line-height:1.2;text-decoration:none;border-radius:var(--radius-s);white-space:nowrap}
.ver-link:hover{color:var(--ink);text-decoration:underline;text-underline-offset:3px}
.ver-link svg.i{width:16px;height:16px;fill:currentColor;stroke:none}
.set-row{display:inline-flex;align-items:center;gap:var(--s1)}
.pfoot .grow{flex:1 1 auto}
/* The drawer button in the header (an outlined button, so it reads on the ground) and the drawer's Close button.
   The header is hidden from 560px, so the button only ever shows on a narrow window; the Close button only inside the open drawer. */
.drawer-btn{gap:var(--s2);flex:none}
.drawer-btn>svg.i{width:18px;height:18px}
.drawer-close{display:none}
.drawer-backdrop{display:none}
/* one view at a time; Overview shows them all */
.shell[data-view="needs"] #board>[data-sec]:not([data-sec="needs"]),
.shell[data-view="working"] #board>[data-sec]:not([data-sec="working"]){display:none}

@media (max-width:639px){
  .view-tabs{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:var(--s1)}
  .view-tabs .s-item{justify-content:center;gap:var(--s2);min-height:44px}
  .view-tabs .s-item[aria-selected="true"]{background:var(--current);color:var(--ink)}
  .shell[data-empty="1"] .view-tabs{display:none}
  body:has(.shell[data-sheet="1"]){overflow:hidden}
  .shell[data-sheet="1"] .detail-backdrop{display:block;position:fixed;inset:0;z-index:9;background:color-mix(in srgb,var(--ink) 45%,transparent)}
  .shell[data-sheet="1"] .detail-rail:not([hidden]){display:flex;flex-direction:column;position:fixed;inset:auto 0 0;max-height:85dvh;overflow:auto;overscroll-behavior:contain;z-index:10;border-top:1px solid var(--line-strong);border-radius:var(--radius-m) var(--radius-m) 0 0;background:var(--ground);padding-bottom:env(safe-area-inset-bottom,0px)}
  .detail-rail :is(.answers button,.acts button,.composer button,.d-close){min-height:44px}
  .detail-rail .answers .answer-send{min-width:44px}
}
@media (min-width:560px) and (max-width:639px){#side-views{display:none}}

@media (min-width:560px){
  .shell{display:grid;grid-template-columns:232px minmax(0,1fr);align-items:start;transition:grid-template-columns var(--dur-layout) var(--ease-out)}
  .shell[data-rail="1"]{grid-template-columns:64px minmax(0,1fr)}
  .side{display:flex;flex-direction:column;gap:var(--s4);position:sticky;top:0;height:100dvh;overflow-x:hidden;overflow-y:auto;scrollbar-width:thin;padding:var(--s4) var(--s3) 0;border-right:1px solid var(--line);background:var(--ground)}
  .head,.agents-in{display:none}
  .agents{position:static;border-bottom:0}
  #offline:not(:empty){top:0;padding:var(--s3) var(--s5)}
  /* the rail: the views and the agents as 44px icons with their badges; names in the tooltip; the project link, the theme and Close the board in the footer */
  .shell[data-rail="1"] .side{padding:var(--s3) var(--s2);align-items:center}
  .shell[data-rail="1"] :is(.s-label,.s-projects,.s-foot,.s-brand .b-logo,.s-search){display:none}
  .shell[data-rail="1"] .s-brand .b-icon{display:block}
  .shell[data-rail="1"] .s-brand{flex-direction:column;gap:var(--s2);padding:0}
  .shell[data-rail="1"] .s-group{align-items:center;width:100%}
  .shell[data-rail="1"] :is(.s-views,.s-views+.s-group){border-top:1px solid var(--line);padding-top:var(--s3)}
  .shell[data-rail="1"] .s-item{width:44px;height:44px;min-height:44px;padding:0;justify-content:center}
  .shell[data-rail="1"] .s-item>:is(svg.i,.stmk){margin:0}
  .shell[data-rail="1"] .s-txt{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
  .shell[data-rail="1"] .s-agent .surf-wrap{display:none}
  .shell[data-rail="1"] .s-n:not(.hot){display:none}
  .shell[data-rail="1"] :is(.s-n.hot,.side .badge){position:absolute;top:-3px;right:-5px;margin-left:0;border:2px solid var(--ground);line-height:18px}
}
@media (max-width:559px){
  /* A narrow window shows the same sidebar as a drawer from the left, over the work, with a backdrop behind it.
     It stays hidden and off screen until opened, so closed offscreen controls never catch focus or visibility checks. */
  .side{display:flex;flex-direction:column;gap:var(--s4);position:fixed;top:0;left:0;bottom:0;width:min(300px,84vw);overflow-x:hidden;overflow-y:auto;padding:var(--s4) var(--s3) 0;border-right:1px solid var(--line);background:var(--ground);z-index:8;transform:translateX(-102%);pointer-events:none;visibility:hidden;transition:transform var(--dur-layout) var(--ease-out),visibility var(--dur-layout) step-end}
  .shell[data-drawer="1"] .side{transform:none;pointer-events:auto;visibility:visible;transition:transform var(--dur-layout) var(--ease-out),visibility var(--dur-layout) step-start}
  .drawer-backdrop{display:block;position:fixed;inset:0;z-index:7;background:color-mix(in srgb,var(--ink) 45%,transparent);opacity:0;pointer-events:none;transition:opacity var(--dur-layout) var(--ease-out)}
  .shell[data-drawer="1"] .drawer-backdrop{opacity:1;pointer-events:auto}
  .shell[data-drawer="1"] .drawer-close{display:flex}
  /* The rail toggle has nothing to fold in a drawer; the Close button is the way out. */
  .shell[data-drawer="1"] .s-toggle{display:none}
  /* Narrow right-1/4 cockpit HUD: hide idle filter bar behind #hud-filter-btn and trim top chrome padding. */
  .f-bar[data-hud-idle="1"]{display:none}
  .head .topbar{min-height:46px}
  .agents-in{padding-top:var(--s1);padding-bottom:var(--s1)}
  .pbar{min-width:52px}
  .pbar.cont{width:52px}
  .r-meta .r-proj{max-width:13ch}
}
@media (min-width:1440px){
  .shell[data-detail="1"]{grid-template-columns:232px minmax(0,1fr) 340px}
  .shell[data-rail="1"][data-detail="1"]{grid-template-columns:64px minmax(0,1fr) 340px}
  .shell[data-detail="1"] .detail-rail{display:flex;flex-direction:column;position:sticky;top:0;height:100dvh;overflow-x:hidden;overflow-y:auto;scrollbar-width:thin;border-left:1px solid var(--line);background:var(--ground);width:340px;max-width:340px}
  .card[data-rail-item="1"]{cursor:pointer}
  .card-detail-btn{display:inline-grid;place-items:center;margin-left:auto;width:26px;height:26px;min-height:26px;padding:0;border:0;border-radius:var(--radius-s);background:transparent;color:var(--muted);cursor:pointer;transition:background-color var(--dur-fast) var(--ease-out),color var(--dur-fast) var(--ease-out)}
  .card-detail-btn svg.i{width:14px;height:14px}
  .card-detail-btn:hover{background:var(--hover);color:var(--ink)}
  .card-detail-btn:active{background:var(--press)}
}
@media (max-width:799px){
  .col{padding-left:max(var(--s4),env(safe-area-inset-left,0px));padding-right:max(var(--s4),env(safe-area-inset-right,0px))}
  .c-line2{flex-wrap:wrap}
  .c-line2 .c-meta{min-width:min(100%,11rem)}
  .page{gap:var(--s3);padding-top:var(--s2);padding-bottom:var(--s3)}
  .shell[data-view="all"] #board>:not(.gone)~:not(.gone),.shell[data-view="needs"] #board>[data-sec="needs"]:not(.gone)~[data-sec="needs"]:not(.gone){margin-top:var(--s4)}
  .row-btn{padding:var(--s2)}
  .r-meta .r-step{order:2;flex:1 1 100%;max-width:100%}
  .pfoot{padding-top:var(--s3)}
  #tidy-bulk:not([open]){display:none}
}
/* A folded row has a width budget, so the number of steps sizes nothing: its bar is 52 px and draws no cancelled step. */
.row:not(.open) .r-meta .pbar{width:52px}
.row:not(.open) .r-meta .pbar:not(.cont){overflow:hidden}
.row:not(.open) .r-meta .pbar i{min-width:0}
.row:not(.open) .r-meta .pbar .c-n{display:none}
@media (max-width:639px){.row:not(.open) .r-meta .pbar{display:none}}
/* Narrow is the default for every direct child of a folded row's meta line: it may shrink, is capped, and ends in an ellipsis.
   Wide is named: the bar and count, the surface mark, and the current step (which has a floor of its own below). */
.row:not(.open) .r-meta>*{flex:0 10000 auto;min-width:0;max-width:24ch;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.row:not(.open) .r-meta>.prog,.row:not(.open) .r-meta>.surf-pill{flex:none;max-width:none;overflow:visible}
.row:not(.open) .r-meta{flex-wrap:nowrap}
.row:not(.open) .r-meta>.r-step{flex:1 1 10ch;min-width:10ch;max-width:100%}
.row:not(.open) .r-meta>.r-step.r-quiet{max-width:24ch}
/* A folded row's text area is a size container, so the row decides by its own width, in the units of its own font, whether
   its parts fit on one line. Above the gate they do; below it the row keeps two lines, a title and a meta line. The gate is the sum of the floors on
   that line with a margin: the title's 16ch, the step's 10ch and the count's digits (about 30ch of the row's font, with room
   for a three-digit count), plus what does not scale with the font: the 52 px bar, the 20 px mark and the gaps (128 px). It
   is in ch, so a wider font raises it by the same share. */
.row:not(.open) .r-text{container-type:inline-size}
@container (min-width:calc(34ch + 128px)){
  /* One line: the title and the meta parts share it, so each gives way in turn: the project first, then the title down
     to its floor, then the current step. The step starts at 10ch and takes what is left. */
  .row:not(.open) .r-in{flex-direction:row;align-items:center;gap:var(--s2);overflow:hidden}
  .row:not(.open) .r-title{flex:0 100 auto;min-width:16ch;max-width:50%}
  .row:not(.open) .r-meta{display:contents;white-space:nowrap}
  .row:not(.open) .r-meta .r-step{max-width:max-content}
  .row:not(.open) .r-meta .r-proj{flex:0 10000 auto;min-width:0}
  .row:not(.open) .r-meta>.r-ctx{flex-shrink:100000}
  .row:not(.open) .r-meta>.st{flex-shrink:1000}
}
@media (max-width:640px){
  .col{padding-left:max(var(--s3),env(safe-area-inset-left,0px));padding-right:max(var(--s3),env(safe-area-inset-right,0px))}
  .head{position:static}
  .agents{top:0}
  #offline:not(:empty){top:0}
  .card{padding:var(--s3)}
  .card:not(.open) .c-body:has(>.q-toggle){grid-template-columns:minmax(0,1fr)}
  .row-open{padding-left:var(--s2)}
  .pfoot{gap:var(--s2)}
}
/* A finger, not the width, decides target size: a narrow window with a mouse keeps the desktop sizes. */
@media (pointer:coarse){
  .btn,.acts button,.state button,.composer button,.shelf-head,.row-btn,.pfoot #close,.s-item,.f-chip,.f-opt,.f-bar .quiet,.pulse-bar button{min-height:44px}
  .link{min-height:44px}
  button.chk::after{content:"";position:absolute;top:50%;left:50%;width:44px;height:44px;transform:translate(-50%,-50%)}
  .card{padding-top:var(--s3);padding-bottom:var(--s3)}
  .answers button,.answers .btn,.c-line2 .answers button{flex:1 1 auto;min-height:48px;justify-content:flex-start}
  .answers button.quiet,.c-line2 .answers button.quiet{flex:0 0 auto;min-height:44px}
  .answers button.answer-send,.c-line2 .answers button.answer-send{flex:0 0 48px;width:48px;min-width:48px;min-height:48px;justify-content:center}
  .answers button.answer-send[data-copy="1"],.c-line2 .answers button.answer-send[data-copy="1"]{flex:0 0 auto;width:auto;min-width:48px;min-height:48px;justify-content:center;gap:var(--s1);padding:0 var(--s3)}
  .answers button.answer-send[data-copy="1"] .sr-lbl,.done-archive-btn .sr-lbl,.pfoot #settings-toggle>span{position:static;width:auto;height:auto;overflow:visible;clip-path:none;white-space:nowrap;font-size:var(--text-xs);font-weight:600}
  .pfoot #close,.pfoot #settings-toggle{width:auto;height:48px;min-width:48px;min-height:48px;gap:var(--s1);padding:0 var(--s3)}
  .pfoot #close::after{content:attr(aria-label);font-size:var(--text-xs);font-weight:600;white-space:nowrap}
  .s-toggle,.d-close,.card-detail-btn,.done-archive-btn{width:44px;height:44px}
  .done-archive-btn{width:auto;min-width:44px;padding:0 var(--s3);gap:var(--s1)}
  #away-line .away-x{width:44px;height:44px}
  textarea{min-height:96px}
}
${motionCss}
`

const ALL_ICON = '<svg class="i" viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1"/><rect x="9" y="2.5" width="4.5" height="4.5" rx="1"/><rect x="2.5" y="9" width="4.5" height="4.5" rx="1"/><rect x="9" y="9" width="4.5" height="4.5" rx="1"/></svg>'
type ViewId = 'needs' | 'working' | 'all'
// Needs you and In progress lead with their status mark (#2270); All keeps its grid icon.
const viewMark = (s: Strings, id: ViewId, where: 'side' | 'tab'): string =>
  id === 'all' ? (where === 'side' ? ALL_ICON : '') : statusMark(id, `${where}-mark-${id}`, esc(id === 'needs' ? s.markNeeds : s.markWorking))

// One view in the sidebar: pressing it selects the matching view. It works without the server.
const sideView = (s: Strings, id: ViewId, label: string): string =>
  `<button type="button" class="s-item v-${id}" id="view-${id}" data-view="${id}" data-local data-nav title="${esc(label)}" aria-pressed="${id === 'needs'}">${viewMark(s, id, 'side')}<span class="s-txt">${esc(label)}</span>${id === 'all' ? '' : `<span class="s-n${id === 'needs' ? ' hot' : ''}" id="count-${id}"></span>`}</button>`

// One view in the narrow window's tabs: its mark, its label and, above 0, its count.
const viewTab = (s: Strings, id: ViewId, label: string): string =>
  `<button type="button" class="s-item" id="tab-${id}" role="tab" aria-controls="board" aria-selected="${id === 'needs'}" tabindex="${id === 'needs' ? 0 : -1}" data-local data-nav>${viewMark(s, id, 'tab')}<span>${esc(label)}</span>${id === 'all' ? '' : `<span class="s-n" id="tab-count-${id}"></span>`}</button>`

// `isLan`: the page a phone opens on the local network, which closes sooner.
export const servePage = (s: Strings, nonce: string, isLan = false, idleMs = 0, language: SettingsLang = 'auto', isLangOverridden = false, pageSession = ''): string => `<!doctype html>
<html lang="${htmlLang(s)}" translate="no">
<head>
<meta charset="utf-8">
<meta name="google" content="notranslate">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Agent Board</title>
${faviconLink}
<script nonce="${nonce}">${themeHead}</script>
<style nonce="${nonce}">
${pageTokens('56px')}
${pageBaseCss}
${agentMarkCss()}
${statusMarkCss}
${PAGE_CSS}
${settingsCss}
${startCss}
</style>
</head>
<body>
<div class="shell" id="shell" data-view="needs">
<aside class="side" id="side" aria-label="Agent Board">
<button type="button" class="s-item drawer-close" id="drawer-close" data-local><svg class="i" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg><span class="s-txt">${esc(s.sideClose)}</span></button>
<div class="s-brand"><span class="b-logo">${boardLogo(esc(s.serveLiveHint))}</span><span class="b-icon">${boardIcon(28, esc(s.serveLiveHint))}</span><button type="button" class="s-toggle" id="side-toggle" data-local aria-expanded="true" aria-label="${esc(s.pgSideFold)}" title="${esc(s.pgSideFold)}"><svg class="i" viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="2.5" width="12" height="11" rx="2"/><path d="M6.5 2.5v11"/></svg></button></div>
<div class="s-search" id="side-search-wrap"><svg class="i" viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5 14 14"/></svg><input type="search" id="side-search" autocomplete="off" spellcheck="false" placeholder="${esc(s.pgSearchPlaceholder)}" aria-label="${esc(s.pgSearchLabel)}"><kbd class="s-search-key" aria-hidden="true">/</kbd></div>
<button type="button" class="s-search-retry" id="side-search-retry" hidden>${esc(s.pgSearchNotesFailed)}</button>
<nav class="s-group s-views" id="side-views" aria-label="${esc(s.pgViews)}">${sideView(s, 'needs', s.pgNeeds)}${sideView(s, 'working', s.pgViewWorking)}${sideView(s, 'all', s.pgViewAll)}</nav>
<div class="s-group s-agents" id="side-agent-group" role="group" aria-labelledby="side-agents-label" hidden><p class="s-label" id="side-agents-label">${esc(s.pgAgents)}</p><div class="s-group" id="side-agents"></div></div>
<div class="s-group s-projects" id="side-project-group" role="group" aria-labelledby="side-projects-label" hidden><p class="s-label" id="side-projects-label">${esc(s.pgProjects)}</p><div class="s-group" id="side-projects"></div></div>
<div class="s-foot" id="side-foot"></div>
</aside>
<div class="drawer-backdrop" id="drawer-backdrop"></div>
<div class="stage" id="stage">
<header class="head" id="head"><div class="col topbar"><button type="button" class="icon-btn drawer-btn" id="drawer-btn" data-local aria-expanded="false" aria-controls="side" aria-label="${esc(s.sideTitle)}" title="${esc(s.sideTitle)}"><svg class="i" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 4h11M2.5 8h11M2.5 12h11"/></svg><span class="drawer-label">${esc(s.sideTitle)}</span></button><div class="brand"><h1>${boardLogo(esc(s.serveLiveHint))}</h1></div><button type="button" class="icon-btn hud-filter-btn" id="hud-filter-btn" data-local aria-expanded="false" aria-controls="filter-bar" aria-label="${esc(s.pgFilterBar)}" title="${esc(s.pgFilterBar)}"><svg class="i" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 4h11M4.5 8h7M6.5 12h3"/></svg></button></div></header>
<template id="fresh-mark">${boardIcon(44, '', true, ' is-arriving')}</template>
<div id="offline" role="status" aria-live="polite"></div>
<nav class="agents" id="agents" aria-label="${esc(s.pgAgents)}" hidden><div class="col agents-in" id="chips"></div><div class="col agent-note fx gone" id="away-line" role="status" hidden><div class="fx-in" id="away-line-in"></div></div><div class="col agent-note" id="agent-note"></div></nav>
<main class="col page">
<div class="view-tabs" role="tablist" aria-label="${esc(s.pgViews)}">${viewTab(s, 'needs', s.pgNeeds)}${viewTab(s, 'working', s.pgViewWorking)}${viewTab(s, 'all', s.pgViewAll)}</div>
<div class="f-row"><div class="f-bar" id="filter-bar" role="region" aria-label="${esc(s.pgFilterBar)}"></div><div class="pulse-bar" id="pulse" role="group" aria-label="${esc(s.pgPulse)}"></div></div>
<h1 id="view-title" class="view-title">${esc(s.pgNeeds)}</h1>
<div id="board"></div>
<details id="tidy-bulk"><summary>${esc(s.tidyBulk)}</summary><div class="fold-in"><p><label>${esc(s.tidyBulk)} <select id="tidy-kind"><option value="stopped">${esc(s.tidyStopped)}</option><option value="agent">${esc(s.tidyAgent)}</option><option value="older">${esc(s.tidyOlder)}</option></select> <input id="tidy-value" type="text" inputmode="text" placeholder="${esc(s.tidyValue)}" aria-label="${esc(s.tidyValue)}"></label></p><div class="acts"><button type="button" id="tidy-preview" data-local>${esc(s.tidyPreviewButton)}</button><button type="button" id="tidy-confirm" data-local disabled>${esc(s.tidyConfirmButton)}</button><button type="button" id="tidy-cancel" data-local disabled>${esc(s.tidyCancelButton)}</button></div></div></details><footer class="pfoot" id="pfoot"><a class="ver-link" href="https://github.com/WenyuChiou/agent-board" target="_blank" rel="noopener" title="${esc(s.pgGithub)}"><svg class="i" viewBox="0 0 16 16" role="img" aria-label="GitHub"><path d="${GITHUB_PATH}"/></svg><span id="versions"></span></a><span class="grow"></span>${isLan ? `<p>${esc(s.serveLanIdle)}</p>` : idleMs > 0 ? `<p>${esc(s.serveIdleTimed(idleMs / 60_000))}</p>` : ''}<span class="set-row">${settingsToggle(s)}</span><button type="button" class="icon-btn" id="close" data-static aria-label="${esc(s.serveClose)}" title="${esc(s.serveClose)}"><svg class="i" viewBox="0 0 16 16" aria-hidden="true"><path d="${POWER_PATH}"/></svg></button></footer>
<div id="note" role="status" aria-live="polite"></div>
</main>
</div>
<div class="detail-backdrop" id="detail-backdrop" aria-hidden="true"></div>
<aside class="detail-rail" id="detail-rail" aria-label="${esc(s.pgDetailRail)}" hidden></aside>
<template id="pulse-run-icon"><svg class="i" viewBox="0 0 16 16" aria-hidden="true"><path d="M5 3.6 12.2 8 5 12.4Z" fill="currentColor" stroke="none"/></svg></template>
<template id="pulse-stop-icon"><svg class="i" viewBox="0 0 16 16" aria-hidden="true"><rect x="3.8" y="3.8" width="8.4" height="8.4" rx="1.6" fill="currentColor" stroke="none"/></svg></template>
<template id="pulse-done-icon"><svg class="i" viewBox="0 0 16 16" aria-hidden="true"><path d="m3 8.5 3.2 3.2L13 4.8"/></svg></template>
<template id="pulse-sync-icon"><svg class="i" viewBox="0 0 16 16" aria-hidden="true"><path d="M13.2 8a5.2 5.2 0 1 1-1.3-3.4"/><path d="M13.4 2.6v2.6h-2.6"/></svg></template>
<template id="pulse-warn-icon"><svg class="i" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.4 14 13H2Z"/><path d="M8 6.4v3.1"/><circle cx="8" cy="11.3" r=".8" fill="currentColor" stroke="none"/></svg></template>
<template id="detail-close-icon"><svg class="i" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg></template>
<template id="surf-cli-icon"><svg class="si" viewBox="0 0 16 16" aria-hidden="true"><path d="m3.5 5 3.5 3-3.5 3M8 11h4.5"/></svg></template>
<template id="surf-app-icon"><svg class="si" viewBox="0 0 16 16" aria-hidden="true"><rect x="2.2" y="2.8" width="11.6" height="10.4" rx="2"/><path d="M2.2 6h11.6"/></svg></template>
<template id="copy-icon"><svg class="i" viewBox="0 0 16 16" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5V3.8A1.3 1.3 0 0 0 9.2 2.5H3.8A1.3 1.3 0 0 0 2.5 3.8v5.4a1.3 1.3 0 0 0 1.3 1.3h1.7"/></svg></template>
<template id="rail-peek-icon"><svg class="i" viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="2.5" width="12" height="11" rx="2"/><path d="M9.5 2.5v11"/></svg></template>
<template id="archive-icon"><svg class="i" viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="2.8" width="12" height="3" rx="1"/><path d="M3.2 5.8v6.4a1.2 1.2 0 0 0 1.2 1.2h7.2a1.2 1.2 0 0 0 1.2-1.2V5.8M6.5 8.8h3"/></svg></template>
</div>
${settingsPanel(s, language, isLan, isLangOverridden)}
<script type="application/json" id="words">${JSON.stringify(pageWords(isLan ? { ...s, serveOffline: s.serveOfflineLan, serveSessionLost: s.serveOfflineLan } : s)).replace(/</g, '\\u003c')}</script>
${pageSession === '' ? '' : `<script type="application/json" id="page-session">${JSON.stringify(pageSession).replace(/</g, '\\u003c')}</script>\n`}<script nonce="${nonce}">${PAGE_SCRIPT}</script>
</body>
</html>
`

export const MOVED_LINK = /^http:\/\/127\.0\.0\.1:\d{1,5}\/open\/[A-Za-z0-9_-]{16,}$/

const PAGE_SCRIPT = String.raw`
(function () {
  'use strict';
  var W = JSON.parse(document.getElementById('words').textContent);
  var sessionEl = document.getElementById('page-session');
  var pageSession = sessionEl && sessionEl.textContent ? JSON.parse(sessionEl.textContent) : '';
  if (sessionEl && sessionEl.parentNode) sessionEl.parentNode.removeChild(sessionEl);
  var isOpenPath = /^\/open\//.test(location.pathname || '');
  // The board's own window carries its one-use code after the # (#2273), so no title shows it: the
  // page trades it for its session before anything else, and with a code to trade it uses no session
  // the tab held before, nor one in the address.
  var hashOpen = /^#o=([\w-]{16,128})(?:&k=([\w-]+))?$/.exec(location.hash || '');
  var openCode = hashOpen ? hashOpen[1] : '';
  var redeeming = null;
  // How long the trade may take (#2273). Set here: the trade starts before the rest of the script runs.
  var REDEEM_MS = 10000;
  // A one-use link the board did not take (used, expired, unknown) ends the tab's session as well:
  // the screen that follows says to get a fresh link, whatever this tab held before (#1650).
  var isDeadLink = isOpenPath && !pageSession;
  var storedSession = '';
  try {
    if (typeof sessionStorage !== 'undefined') {
      if (pageSession) sessionStorage.setItem('agent_board_session', pageSession);
      else if (isDeadLink) sessionStorage.removeItem('agent_board_session');
      else storedSession = sessionStorage.getItem('agent_board_session') || '';
    }
  } catch (error) {}
  var urlToken = isDeadLink || openCode ? '' : new URLSearchParams(location.search).get('t') || '';
  var token = openCode ? '' : pageSession || urlToken || (isDeadLink ? '' : storedSession) || '';
  // A token from the page session (not from ?t= in the address) is the one the tab's storage holds: a
  // page the browser shows again from its cache checks that storage again (#1650).
  var isSessionToken = token !== '' && token !== urlToken;
  // Approvals (D3, #1318): a page the board opened itself carries a one-time key after its #. It is
  // traded once for this page's secret, which lives in this variable only: never in the tab's
  // storage, which the browser writes to disk where a program could read it. The key leaves the
  // address. A page opened any other way, or reloaded, shows the requests with no button.
  var approveSecret = '';
  var pairKey = hashOpen ? (hashOpen[2] ? [hashOpen[0], hashOpen[2]] : null) : /^#k=([\w-]+)$/.exec(location.hash || '');
  if (pairKey || isOpenPath || hashOpen) { try { history.replaceState(null, '', (isOpenPath ? '/' : location.pathname) + (location.search || '')); } catch (error) {} }
  // Sent at once: a call made before the answer waits for it (call, refresh).
  var redeemed = redeemOpen();
  var board = document.getElementById('board');
  var note = document.getElementById('note');
  var offline = document.getElementById('offline');
  var presence = null;
  var GLYPH = { done: '✓', doing: '▸', todo: '•', waiting: '●', running: '◐', blocked: '!', cancelled: '–' };
  var last = '';
  var boardEtag = '';
  // A press is a press and a release on the same button. A redraw between them puts a new button under the pointer and
  // the click is lost without a word (#1468), so while a pointer is down the board keeps what it shows and draws from
  // the next answer. The flag clears after the click that follows the release has run.
  // Each held pointer is kept by its id with the number of its press, so a second finger does not end the first
  // finger's hold, and a release timer from an earlier press (a mouse reuses one id) cannot end a later press.
  var heldPointers = {};
  var pressCount = 0;
  function isHeld() { return Object.keys(heldPointers).length > 0; }
  // A lost-results rebuild skipped under a press waits here until the hold ends (#1473). The flush keeps the
  // copy focus like the other rebuild paths, so a selected copy field survives it.
  var lostResultsStale = false;
  // A search's redraw once its notes loaded (#2143) waits for the hold to end the same way.
  var searchStale = false;
  function drawLostResultsIfStale() {
    if (isHeld()) return;
    if (searchStale) { searchStale = false; if (pg.model) keepCopyFocus(function () { draw(pg.model); }); }
    if (lostResultsStale) { lostResultsStale = false; keepCopyFocus(drawLostResults); }
  }
  function pointerReleased(event) {
    var id = String(event && event.pointerId);
    var press = heldPointers[id];
    setTimeout(function () { if (heldPointers[id] === press) { delete heldPointers[id]; drawLostResultsIfStale(); } }, 0);
  }
  if (typeof document.addEventListener === 'function') {
    document.addEventListener('pointerdown', function (event) { pressCount += 1; heldPointers[String(event.pointerId)] = pressCount; }, true);
    document.addEventListener('pointerup', pointerReleased, true);
    document.addEventListener('pointercancel', pointerReleased, true);
    // A move with no button held means the release was lost (a context menu, a scrollbar drag): the board draws again.
    document.addEventListener('pointermove', function (event) { if (!event.buttons) { delete heldPointers[String(event.pointerId)]; drawLostResultsIfStale(); } }, true);
  }
  // Losing focus loses every release that was still to come.
  if (typeof window.addEventListener === 'function') window.addEventListener('blur', function () { heldPointers = {}; drawLostResultsIfStale(); });
  var opened = {};
  var liveDetails = [];
  // Read live <details>.open before redraw because HTML queues the toggle event asynchronously.
  function syncDetails() {
    for (var i = 0; i < liveDetails.length; i += 1) {
      var entry = liveDetails[i];
      entry.stale = true;
      var isOpen = entry.box.open === true;
      if (isOpen !== entry.wasOpen) opened[entry.ref] = isOpen;
    }
    liveDetails = [];
  }
  function detailsBox(ref, cls) {
    var box = el('details', cls || '');
    var initial = opened[ref] === true;
    var entry = { ref: ref, box: box, wasOpen: initial, stale: false };
    box.open = initial;
    liveDetails.push(entry);
    box.addEventListener('toggle', function () {
      if (entry.stale) return;
      var isOpen = box.open === true;
      opened[ref] = isOpen;
      entry.wasOpen = isOpen;
    });
    return box;
  }
  var timer = null;
  // The open board request (#359): its number, so an answer to one that was replaced is dropped, and what aborts it.
  var boardAsk = 0;
  var boardAbort = null;
  var isClosed = false;
  var isUnreachable = false;
  // #1023: when the page last heard from the board. It is stale after 10 s of failed polls, or 2 minutes with no
  // answer at all (a held request answers within 10 s), and then says so and dims its rows until the next good answer.
  var lastGood = Date.now();
  var STALE_FAILED_MS = 10000, STALE_QUIET_MS = 120000;
  // A read that failed: the board unreachable, or an answer with a note and no board (progress.md unreadable).
  var isReadFailing = false;
  function isStale() {
    var age = Date.now() - lastGood;
    return age >= STALE_QUIET_MS || ((isUnreachable || isReadFailing) && age >= STALE_FAILED_MS);
  }
  var offlineButtons = [];
  var since = null;
  var messageAttempts = {};
  // The words of each message this page sent, by its id, for as long as the page is open: the store lets go of a finished
  // message's words, and a row other than the one it was sent from (a Done row, #2431) has no sentLast of its own.
  var sentText = {};
  // Each send of this page, in order, and whether its agent has the words for certain (#2146), which only a read of the board
  // says: a message by its id, once its agent answered it, and a reply the board ran itself by its press, once the run ended
  // well. The answers to the sends come late, twice or never, so they do not say it.
  var ownSends = [];
  function readSends(data) {
    var said = {};
    (data.messaging && data.messaging.messages || []).forEach(function (one) { said[one.id] = one.status === 'acknowledged'; });
    (data.replies || []).forEach(function (one) { said[one.press] = one.ok; });
    ownSends.forEach(function (one) { if (one.id in said) one.isTaken = said[one.id]; });
  }
  // A send that gets no answer is tried again every 2 s for 30 s, the first try included (#1843, B3.1).
  var SEND_RETRY_MS = 2000, SEND_TRIES = 15;
  var latest = null;
  var awaySnap = null;
  var connections = [];
  ${filterStore}
  ${agentFade}
  var fadeChips = agentFade(document.getElementById('chips'));
  function w(key, a, b) {
    var template = String(W[key]);
    return template.split('\u0001').join(a === undefined ? '' : String(a)).split('\u0002').join(b === undefined ? '' : String(b));
  }
  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null && text !== '') node.textContent = String(text);
    return node;
  }
  function add(parent) {
    for (var i = 1; i < arguments.length; i += 1) if (arguments[i]) parent.appendChild(arguments[i]);
    return parent;
  }
  function hasClass(node, name) { return (' ' + (node.className || '') + ' ').indexOf(' ' + name + ' ') !== -1; }
  function toggleClass(node, name, on) {
    var names = String(node.className || '').split(' ').filter(function (one) { return one && one !== name; });
    if (on) names.push(name);
    node.className = names.join(' ');
  }
  // Motion: the page moves things only after its first draw, and never when the person asked for less.
  var reduce = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  var hasDrawn = false;
  function moving() { return hasDrawn && !!reduce && !reduce.matches && typeof requestAnimationFrame === 'function'; }
  // A block opens and closes by its row track, so what is next to it follows. done runs once it has finished.
  function reveal(block, isShown, done) {
    if (!block) return;
    var was = !hasClass(block, 'gone');
    toggleClass(block, 'gone', !isShown);
    block.inert = !isShown;
    if (!done) return;
    if (was === isShown || !moving()) { done(); return; }
    var finished = false;
    var end = function () { if (!finished) { finished = true; done(); } };
    block.addEventListener('transitionend', function (event) { if (event.target === block) end(); });
    setTimeout(end, 420);
  }
  function fx(content, isShown) {
    var wrap = el('div', 'fx gone');
    wrap.inert = true;
    add(wrap, add(el('div', 'fx-in'), content));
    reveal(wrap, isShown !== false);
    return wrap;
  }
  var results = {};
  // The hidden-list key of each hide press still waiting for its answer (#1830).
  var hideWaiting = {};
  var ACT_WAIT_MS = 10000;
  var UNDO_MS = 8000, UNDO_MAX_MS = 30000, undoTimer = 0, undoKey = '', pressSeq = 0;
  // Undo stays the time it takes to read the notice beside it (60 ms a letter, 200 ms a Chinese character) and then
  // 8 s to decide, up to 30 s in all (#2578). A press held down on the page keeps it until the press ends (isHeld).
  function undoTime(text) {
    var ms = 0;
    String(text || '').replace(/\S/g, function (ch) { ms += /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(ch) ? 200 : 60; return ch; });
    return Math.min(UNDO_MAX_MS, UNDO_MS + ms);
  }
  // The last message sent from each card or row, so a failed one can go again or be copied.
  var sentLast = {};
  // The board's answer to a card's last press, its status line and tone, until the board's next read brings the receipt (#1843, B4).
  var pressNotes = {};
  // The id of the message each card sent last, so its card can tell that message's receipt from an earlier one (#1579).
  var sentIds = {};
  var storedIds = {};
  var agentPresence = {};
  var resultSlots = {};
  var lostResults = [];
  resultSlot(document.querySelector('.pfoot'), 'close', '', w('serveClose'));
  resultSlot(document.getElementById('tidy-bulk'), 'tidy', '', w('tidyBulk'));
  function resultSlot(card, key, revision, label) {
    card.setAttribute('data-card-key', key);
    var previous = results[key];
    // A result whose card was gone for a whole update belongs to the showing that went
    // away: when the card comes back, its line is drawn fresh, without the old notice (#815).
    if (previous && previous.orphaned && !previous.pending && !previous.canUndo) delete results[key];
    else if (previous && previous.awaitingRefresh) { previous.revision = revision; previous.awaitingRefresh = false; }
    else if (previous && !previous.pending && previous.tone !== 'alert' && previous.revision && revision && previous.revision !== revision) delete results[key];
    var slot = el('div', 'press-result');
    slot.setAttribute('role', 'status');
    resultSlots[key] = { node: slot, revision: revision, label: label };
    card.appendChild(slot);
    if (results[key]) paintResult(key);
  }
  function paintResult(key) {
    var slot = resultSlots[key];
    var result = results[key];
    if (!slot || !result) return;
    slot.node.textContent = result.text;
    slot.node.className = 'press-result ' + result.tone;
    slot.node.setAttribute('role', result.tone === 'alert' ? 'alert' : 'status');
    restoreNotice(slot.node, result);
    if (result.tone === 'alert' && result.canRetry && sentLast[key]) {
      var again = sentLast[key];
      slot.node.appendChild(add(el('div', 'acts'), button(w('serveRetry'), function () { again.again(); }), button(w('serveCopyMessage'), function () { copy(again.text, key); }, '', true)));
    }
    if (result.copyText) {
      var area = el('textarea');
      area.value = result.copyText;
      area.setAttribute('readonly', '');
      slot.node.appendChild(area);
      result.area = area;
      if (!result.focused) {
        area.focus({ preventScroll: true });
        area.select();
        if (area.scrollIntoView) area.scrollIntoView({ block: 'nearest' });
        result.focused = true;
      }
    }
  }
  function isSlotHidden(node) {
    if (!node || node.isConnected === false) return true;
    for (var cur = node; cur; cur = cur.parentNode) {
      if (cur.hidden || cur.inert || hasClass(cur, 'gone')) return true;
      if (cur === document.body || (node.isConnected === undefined && (cur === board || cur.id === 'detail-rail'))) return false;
    }
    return true;
  }
  function clearUndoOffer() { clearTimeout(undoTimer); undoTimer = 0; undoKey = ''; }
  function expireUndo() {
    if (!undoKey) return;
    if (isHeld()) { undoTimer = setTimeout(expireUndo, 200); return; }
    var key = undoKey;
    clearUndoOffer();
    if (results[key] && results[key].canUndo) {
      results[key].canUndo = false;
      if (resultSlots[key]) paintResult(key);
      keepCopyFocus(drawLostResults);
    }
  }
  function undoAction(targetKey, label, token, go) {
    if (isUnreachable) return;
    busyOn(go);
    if (targetKey && label && !results[targetKey]) results[targetKey] = { label: label };
    say(w('pressPending'), 'wait', targetKey);
    call('/api/undo', { token: token }).then(function (data) {
      var ok = !!(data && data.ok);
      var retry = !ok && data && data.retryUndo && token;
      say(data && data.note || w(ok ? 'pressDone' : 'pressFailed'), ok ? 'done' : 'alert', targetKey, undefined, undefined, undefined, retry ? targetKey : undefined, retry ? token : undefined);
      busyOff(go, ok);
      refresh();
    }, function () {
      say(w('serveOffline'), 'alert', targetKey); busyOff(go, false); unreachable(); refresh();
    });
  }
  function restoreNotice(node, result) {
    var acts = el('div', 'acts');
    if (result.canUndo) { var undoBtn = button(w('serveUndo'), function () { undoAction(result.undoTargetKey || '', result.label || '', result.undoToken || '', undoBtn); }); acts.appendChild(undoBtn); }
    if (typeof result.unhideKey === 'string' && result.unhideKey.indexOf('hidden:') === 0) acts.appendChild(button(w('showAgain'), function () { act(result.unhideKey, 'unhide'); }));
    if (acts.firstChild) add(node, acts);
  }
  function hideQuestion(key, unhideKey) {
    return act(key, 'hide', '', '', '', '', '', null, undefined, unhideKey);
  }
  function beginPress() {
    pressSeq += 1;
    clearUndoOffer();
    resetTidy(false);
    note.textContent = '';
    note.className = '';
    if (lockRepair.refusal) {
      lockRepair.refusal = '';
      if (!lockRepair.feedback) lockRepair.note = '';
      paintLockRepair();
    }
    lostResults.forEach(function (card) { card.remove(); });
    lostResults = [];
    Object.keys(results).forEach(function (key) {
      if (results[key].pending) return;
      delete results[key];
      var slot = resultSlots[key];
      if (slot) slot.node.textContent = '';
    });
  }
  // unhideKey: a written hide's Show again. It is part of the result before the first paint, because a card the
  // board already drew away paints the result once, as a lost card, and never again (#1786).
  function say(text, tone, key, copyText, canRetry, unhideKey, undoTargetKey, undoToken) {
    if (key) {
      var slot = resultSlots[key];
      var previous = results[key];
      var canUndo = typeof undoTargetKey === 'string' && undoTargetKey !== '' && typeof undoToken === 'string' && undoToken !== '';
      if (canUndo) { undoKey = key; clearTimeout(undoTimer); undoTimer = setTimeout(expireUndo, undoTime(text)); }
      else if (undoKey === key) clearUndoOffer();
      results[key] = { text: text || w('pressFailed'), tone: tone || '', copyText: copyText, canRetry: canRetry === true, pending: tone !== 'done' && tone !== 'alert', awaitingRefresh: tone === 'done', revision: previous ? previous.revision : slot ? slot.revision : '', label: previous ? previous.label : slot ? slot.label : '', unhideKey: unhideKey, canUndo: canUndo, undoTargetKey: undoTargetKey || '', undoToken: undoToken || '' };
      paintResult(key);
      if (!slot || (canUndo && isSlotHidden(slot.node))) keepCopyFocus(drawLostResults);
      return;
    }
    note.textContent = text || '';
    note.className = tone || '';
  }
  function unreachable() {
    boardEtag = '';
    isUnreachable = true;
    paintLight();
    paintFresh();
    if (offline.textContent !== w('serveOffline')) offline.textContent = w('serveOffline');
    // Each call adds the buttons made since the last one, so that all of them come back with the board.
    document.querySelectorAll('button:not([data-local])').forEach(function (node) { if (!node.disabled) { offlineButtons.push(node); node.disabled = true; } });
  }
  function reachable() {
    if (!isUnreachable) return;
    isUnreachable = false;
    paintLight();
    offline.textContent = '';
    document.querySelectorAll('button[data-static]').forEach(function (node) { node.disabled = false; });
    offlineButtons.forEach(function (node) { node.disabled = false; });
    offlineButtons = [];
    if (approvalsToggle && isApprovalsLocked) approvalsToggle.disabled = true;
    // A press that met the offline server keeps its failure, no longer the offline advice.
    Object.keys(results).forEach(function (key) { if (results[key].text === w('serveOffline')) { results[key].text = w('pressFailed'); paintResult(key); } });
    // Redraw even an unchanged model to restore each action's own sending state.
    last = '';
  }
  // The light in the logo is the board's status: offline when the page has lost the board, or stopped because the
  // board closed or a newer page took over; waiting when something needs the person; working when an agent is busy;
  // else idle. The tab icon turns amber only for waiting, so a page that stops never keeps an amber tab.
  var LIGHT_STATES = ${JSON.stringify(LOGO_STATES)};
  function lightState() {
    if (isUnreachable || isClosed || isStale()) return 'is-offline';
    if (pg.waitingNow > 0) return 'is-waiting';
    var view = pg.model && pg.model.view;
    return view && view.working && view.working.length ? 'is-working' : 'is-idle';
  }
  function paintLight() {
    var next = lightState();
    document.querySelectorAll('.ab-logo,.ab-icon').forEach(function (node) {
      var names = String(node.getAttribute('class') || '').split(' ').filter(function (one) { return one && LIGHT_STATES.indexOf(one) === -1; });
      var value = names.concat(next).join(' ');
      if (node.getAttribute('class') !== value) node.setAttribute('class', value);
    });
    var tab = document.querySelector('link[rel="icon"]');
    if (!tab) return;
    if (!tab.getAttribute('data-calm')) tab.setAttribute('data-calm', tab.getAttribute('href') || '');
    var href = next === 'is-waiting' ? tab.getAttribute('data-needs') : tab.getAttribute('data-calm');
    if (href && tab.getAttribute('href') !== href) tab.setAttribute('href', href);
  }
  // Names this page to the board, so it can tell one open page from another (#265).
  function newPageId() { try { return 'p' + crypto.randomUUID(); } catch (error) { return 'p' + String(Math.random()).slice(2, 14); } }
  var pageId = newPageId();
  var codexDrawn = '';
  var codexCountdownTimer = null;
  var codexWaitTime = ${codexWaitTime.toString()};
  function tickCodexCountdown() {
    document.querySelectorAll('[data-codex-wait-until]').forEach(function (node) {
      node.textContent = w('codexWaitCountdown', codexWaitTime(Number(node.getAttribute('data-codex-wait-until')), Date.now()));
    });
  }
  function codexCardsDrawn() {
    var drawn = Array.from(board.querySelectorAll('[data-codex-wait-card]'), function (node) { return JSON.parse(node.getAttribute('data-codex-wait-card')); });
    var stamp = JSON.stringify([pageId, !!document.hidden, drawn]);
    if (stamp === codexDrawn || (!codexDrawn && !drawn.length)) return;
    codexDrawn = stamp;
    call('/api/codex-wait-page', { drawn: drawn }, undefined, false, true).catch(function () { if (codexDrawn === stamp) codexDrawn = ''; });
    clearInterval(codexCountdownTimer);
    tickCodexCountdown();
    if (drawn.length) codexCountdownTimer = setInterval(tickCodexCountdown, 1000);
  }
  // isQuiet: a send that will be tried again does not mark the page offline when one try gets no answer.
  function call(path, body, signal, isNow, isQuiet) {
    // A call made while the code after the # is being traded waits for the session it brings.
    if (redeeming) return redeeming.then(function () { return isClosed ? new Promise(function () {}) : call(path, body, signal, isNow, isQuiet); });
    if (isUnreachable && body !== undefined) return Promise.reject();
    var requestPage = pageId;
    var headers = { 'x-board-token': token, 'x-board-page': requestPage, 'x-board-visible': document.hidden ? '0' : '1' };
    if (approveSecret) headers['x-board-approve'] = approveSecret;
    // A page that holds the board asks the server to answer when it changes, instead of at once (#359).
    if (path === '/api/board' && body === undefined && boardEtag) { headers['if-none-match'] = boardEtag; if (!isNow) headers['x-board-wait'] = '1'; }
    if (body !== undefined) headers['content-type'] = 'application/json';
    var init = { method: body === undefined ? 'GET' : 'POST', headers: headers, body: body === undefined ? undefined : JSON.stringify(body), cache: 'no-store' };
    if (signal) init.signal = signal;
    return fetch(path, init).then(function (res) {
      if (path === '/api/board' && res.status === 304) return { ok: true, unchanged: true };
      // isUnread: the body was cut off or was not JSON, so a send knows it got no answer it can trust (#1843).
      return res.json().catch(function () { return { isUnread: true }; }).then(function (data) {
        // A refusal with no reason is the board no longer knowing this page's session (its link
        // used, the board restarted, the session pushed out): whichever call meets it ends on the
        // one screen that asks for a fresh link, and nothing after it runs (#1650). Approval
        // refusals carry a note.
        if (res.status === 403 && !data.note) { endSession(); return new Promise(function () {}); }
        data.ok = res.ok && data.ok !== false;
        if (requestPage === pageId && path === '/api/board') boardEtag = data.ok && data.model && res.headers ? res.headers.get('etag') || '' : '';
        return data;
      });
    }).catch(function (error) {
      // A request started under an earlier pageId (before persisted pageshow switched ids) must not mark the restored page offline (#1475).
      // Nor does an open board request this page replaced and aborted.
      if (requestPage === pageId && !(signal && signal.aborted) && !isQuiet) unreachable();
      throw error;
    });
  }
  ${settingsScript}
  ${startScript}
  ${dockScript}
  // The progress bar's style (#1085): the root's data-bar picks the colours, so a pick shows on every
  // bar at once. A pick in Settings goes to the board, which keeps it for the pane and the
  // terminal board too; one that does not land goes back to what it was.
  function barStyleShown(style) {
    var root = document.documentElement;
    if (!root || (style !== 'ink' && style !== 'blue' && style !== 'green')) return;
    if (root.getAttribute('data-bar') !== style) root.setAttribute('data-bar', style);
    document.querySelectorAll('[data-bar-set]').forEach(function (item) { item.setAttribute('aria-checked', String(item.getAttribute('data-bar-set') === style)); });
  }
  document.querySelectorAll('[data-bar-set]').forEach(function (node) {
    node.addEventListener('click', function () {
      var before = document.documentElement && document.documentElement.getAttribute('data-bar') || 'ink';
      var style = node.getAttribute('data-bar-set');
      barStyleShown(style);
      node.disabled = true;
      call('/api/style', { style: style }).then(function (data) {
        if (!data.ok) { barStyleShown(before); settingsSay(data.note || w('pressFailed'), true); }
        else settingsSay(w('settingsChanged', w('barStyleHead'), w(style === 'blue' ? 'barStyleBlue' : style === 'green' ? 'barStyleGreen' : 'barStyleInk')) + (data.note ? ' ' + data.note : ''));
      }, function () { barStyleShown(before); settingsSay(w('pressFailed'), true); }).finally(function () { node.disabled = false; });
    });
  });
  // Keeps what is typed in each reply box, on the board and in the detail rail, before the page under it changes.
  function keepDrafts(onText) {
    [board, document.getElementById('detail-rail')].forEach(function (rootEl) {
      if (rootEl) rootEl.querySelectorAll('textarea[data-key]').forEach(function (box) {
        pg.drafts[box.getAttribute('data-key')] = box.value;
        if (onText) onText(box.value);
      });
    });
  }
  // The words typed in a box belong to its card, not to the box: they are kept as they are typed, and a box built by a
  // redraw starts with them, also after a search or a filter kept the card off the page (#2734).
  function holdDraft(box, key, onTyped) {
    box.setAttribute('data-key', key);
    box.value = pg.drafts[key] || '';
    box.addEventListener('input', function () {
      pg.drafts[key] = box.value;
      if (onTyped) onTyped();
    });
  }
  // Every box on the page shows the words its card holds, so one that comes back does not show words sent meanwhile.
  function fillDrafts(onBox) {
    [board, document.getElementById('detail-rail')].forEach(function (rootEl) {
      if (rootEl) rootEl.querySelectorAll('textarea[data-key]').forEach(function (box) {
        var key = box.getAttribute('data-key');
        if (Object.prototype.hasOwnProperty.call(pg.drafts, key) && box.value !== pg.drafts[key]) box.value = pg.drafts[key];
        if (onBox) onBox(box, key);
      });
    });
  }
  // The person's words that may be only in this page (#2146): typed and not sent, or sent and not known to be taken. The
  // new board's page would not have them, so when in doubt they count.
  function unsentWords() {
    var found = [];
    // As typed, spaces and line breaks included; the drafts come first, so the same words trimmed for a send add nothing.
    function keep(value) {
      var text = String(value || '');
      if (text.trim() && !found.some(function (one) { return one.trim() === text.trim(); })) found.push(text);
    }
    keepDrafts(keep);
    Object.keys(pg.drafts).forEach(function (key) { keep(pg.drafts[key]); });
    // The same words from the same card, sent again and taken, stand for the send that failed.
    ownSends.forEach(function (one, i) {
      if (!one.isTaken && !ownSends.slice(i + 1).some(function (later) { return later.isTaken && later.key === one.key && later.text === one.text; })) keep(one.text);
    });
    return found;
  }
  function showMoved(isSuperseded) {
    var unsent = unsentWords();
    isClosed = true;
    approveSecret = '';
    clearTimeout(timer);
    if (drawerOpen) setDrawer(false, true);
    paintLight();
    var movedMain = document.querySelector('main');
    movedMain.textContent = '';
    add(movedMain, el('p', '', w('serveMoved')));
    if (unsent.length) {
      // The note line says whether a copy worked.
      note.textContent = '';
      note.className = '';
      add(movedMain, el('p', '', w('serveMovedUnsent')), note);
      unsent.forEach(function (text) {
        var area = el('textarea');
        area.value = text;
        area.setAttribute('readonly', '');
        add(movedMain, area, add(el('div', 'acts'), button(w('serveCopyMessage'), function () { copy(text); }, '', true, true)));
      });
    }
    document.getElementById('side').hidden = true;
    clearClosedDetail();
    // Only a tab a newer page took over closes itself (#2141); a tab of a replaced server stays, as #2146 reloads it.
    // A browser that refuses (a tab with history, Firefox) leaves the line above.
    // A tab with words listed stays open, or they would go with it.
    if (isSuperseded && !unsent.length) { try { window.close(); } catch (error) {} }
  }
  function endSession() {
    token = '';
    try { if (typeof sessionStorage !== 'undefined' && typeof sessionStorage.removeItem === 'function') sessionStorage.removeItem('agent_board_session'); } catch (error) {}
    showSessionLost();
  }
  function showSessionLost() {
    isClosed = true;
    approveSecret = '';
    clearTimeout(timer);
    if (drawerOpen) setDrawer(false, true);
    paintLight();
    offline.textContent = '';
    var lostMain = document.querySelector('main');
    lostMain.textContent = '';
    add(lostMain, el('p', '', w('serveSessionLost')));
    document.getElementById('side').hidden = true;
    clearClosedDetail();
  }
  function clearClosedDetail() {
    // The wide-window detail panel sits outside main, with the reply controls of the row it shows: it
    // goes too. Clearing the selection also releases the phone sheet and prevents a resize reopening it.
    selectedKey = '';
    renderDetailRail();
    // Settings covers the page: open, it would hide the sentence that says what to do now (#2705).
    if (!settings.hidden) closeSettings();
  }
  // A page that is going away tells the board, so opening the board again opens a window instead of pointing at this one (#265).
  if (typeof window.addEventListener === 'function') window.addEventListener('pagehide', function () {
    try { fetch('/api/page-gone', { method: 'POST', keepalive: true, headers: { 'x-board-token': token, 'x-board-page': pageId, 'content-type': 'application/json' }, body: '{}' }).catch(function () {}); } catch (error) {}
  });
  // A page the browser kept in its back/forward cache and shows again is the same document, but the board forgot its id
  // and retired its secret when it left: it names itself anew, drops any approval secret and asks at once (#1028, #1378).
  if (typeof window.addEventListener === 'function') window.addEventListener('pageshow', function (event) {
    if (!event || !event.persisted || isClosed) return;
    // The tab may have followed a used link since, which ended its session in storage: a page that
    // came back with that session in memory must not poll with it. A page opened by ?t= has its token
    // in its address. Storage that cannot be read cannot vouch for the session, so it ends it too, as
    // a reload with storage blocked does.
    if (isSessionToken) {
      var kept = '';
      try { kept = sessionStorage.getItem('agent_board_session') || ''; } catch (error) {}
      if (kept !== token) { token = ''; showSessionLost(); return; }
    }
    pageId = newPageId();
    approveSecret = '';
    boardEtag = '';
    last = '';
    refresh();
  });
  // onCopied: what to do once the text is on the clipboard; the card then says where to paste it. Without it the
  // result line says Copied. That line, and the card's after-copy line, show only after a copy was confirmed
  // (the clipboard promise resolved, or the older copy command on a page the clipboard is closed to, such as
  // one opened over plain http on the network). If neither worked, the answer stays unanswered and one line in
  // the alert colour says so; a copy that carries no card (a command) shows its text to select instead.
  function copy(text, key, onCopied) {
    say(w('pressPending'), '', key);
    function landed() {
      if (!onCopied) { say(w('copied'), 'done', key); return; }
      // The card's own line says where to paste, so the line that said the press was under way goes.
      delete results[key];
      var slot = resultSlots[key];
      if (slot) { slot.node.textContent = ''; slot.node.className = 'press-result'; }
      onCopied();
    }
    function failed() { if (onCopied) say(w('pgCopyFailed'), 'alert', key); else say(w('boardCopyFailedBelow'), 'alert', key, text); }
    function fallback() {
      var area = el('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.focus({ preventScroll: true });
      area.select();
      var isCopied = false;
      try { isCopied = document.execCommand('copy'); } catch (e) {}
      document.body.removeChild(area);
      if (isCopied) landed();
      else failed();
    }
    if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(text).then(landed, fallback);
    else fallback();
  }
  // isView: a filter or view button changes only what is shown, so finished results stay.
  function button(label, onPress, cls, isLocal, isView) {
    var node = el('button', cls || '', label);
    node.type = 'button';
    if (isLocal) node.setAttribute('data-local', '');
    node.addEventListener('click', function () { if (!isLocal && isUnreachable) return; if (!isView) beginPress(); onPress(); });
    return node;
  }
  // A button that only opens or reveals something already on the page: it works without the server and is no action on a card.
  function navButton(label, onPress) {
    var node = button(label, onPress, '', true, true);
    node.setAttribute('data-nav', '');
    return node;
  }
  // The pressed button shows the dots and is off while its message is on its way.
  function busyOn(node) {
    if (!node) return;
    node.disabled = true;
    if (node.setAttribute) node.setAttribute('data-sending', '1');
    if (!node.dotsNode) { node.dotsNode = add(el('span', 'dots'), el('i'), el('i'), el('i')); node.appendChild(node.dotsNode); }
  }
  function busyOff(node, stillOff) {
    if (!node) return;
    node.disabled = stillOff === true;
    if (node.removeAttribute) node.removeAttribute('data-sending');
    else if (node.setAttribute) node.setAttribute('data-sending', '');
    if (node.dotsNode) { node.dotsNode.remove(); node.dotsNode = null; }
  }
  // fp: the fingerprint the line was drawn with, which the server checks before it writes. go: the button
  // that sent it. A failed send keeps the message for Send again and Copy message.
  function act(key, type, text, waiting, session, asked, fp, go, line, unhideKey) {
    if (isUnreachable) return Promise.resolve();
    var myPress = pressSeq;
    busyOn(go);
    say(waiting || w('pressPending'), 'wait', key);
    // A hide the board wrote may be drawn away before its answer comes: that draw settles it (#1830).
    if (type === 'hide' && unhideKey) hideWaiting[key] = unhideKey;
    // A press that gets no answer says so and reads the board again, so "Working…" never stays with nothing pending (#1830).
    // Its answer, if it comes later, still replaces this line. A send to an agent runs for as long as the agent does.
    var answered = false;
    // The result of a reply the board runs itself names this press, so the page knows its own.
    var press = type === 'send' ? newPageId() : undefined;
    if (press) ownSends.push({ id: press, key: key, text: text, isTaken: false });
    var waitTimer = type === 'send' ? 0 : setTimeout(function actTimedOut() {
      // A hide the draw already showed on the hidden shelf is settled: no warning after it.
      if (answered || (type === 'hide' && unhideKey && !hideWaiting[key])) return;
      say(w('pressTimedOut'), 'alert', key);
      busyOff(go, false);
      refresh(true);
    }, ACT_WAIT_MS);
    return call('/api/act', { key: key, type: type, text: text || '', session: session || '', asked: asked || '', fp: fp || '', press: press, ...(line === undefined ? {} : { line: line }) }).then(function (data) {
      answered = true;
      clearTimeout(waitTimer);
      delete hideWaiting[key];
      var offerUndo = myPress === pressSeq && data.ok && data.canUndo && (type === 'archive' || type === 'done') && data.undoToken;
      if (data.isSharedLockBlocked) {
        clearResultSlot(key);
        lockRepair.note = data.note || '';
        lockRepair.refusal = lockRepair.note;
        paintLockRepair();
      } else say(data.note || w(data.ok ? 'pressDone' : 'pressFailed'), data.ok ? 'done' : 'alert', key, undefined, type === 'send' && !data.ok, data.ok && type === 'hide' && unhideKey ? unhideKey : undefined, offerUndo ? key : undefined, offerUndo ? data.undoToken : undefined);
      busyOff(go, data.ok);
      return data.ok;
    }, function () {
      answered = true;
      clearTimeout(waitTimer);
      delete hideWaiting[key];
      say(w('serveOffline'), 'alert', key);
      busyOff(go, false);
      unreachable();
      return false;
    }).then(function (ok) { refresh(); return ok; });
  }
  // Reconcile both a fresh render and an enqueue response that arrives after its receipt.
  function clearResultSlot(key) {
    if (!key) return;
    delete results[key];
    var slot = resultSlots[key];
    if (slot) { slot.node.textContent = ''; slot.node.className = 'press-result'; }
  }
  // The board drew this message's stored receipt on the card: a line the press would write over it says less.
  function isReceiptShown(key, id) {
    var one = key && pg.sources[key];
    return !!(one && one.receipt && one.receipt.id === id);
  }
  function clearEnqueueResult(key, receipt) {
    var result = key && results[key];
    if (!result || !receipt || result.messageId !== receipt.id) return;
    clearResultSlot(key);
  }
  // A queued background turn: a Codex desktop app conversation waits for the app to be quit; any other starts at once (#557).
  function reopenQueued(isAfterAppQuit) {
    return isAfterAppQuit ? w('serveReopenWaitingCodexApp') : w('serveReopenRunning');
  }
  // A send that gets no answer within 2 s is sent again under the same id, while the earlier tries may still answer: the
  // first answer wins, and the board answers an id it knows with the message it stored, so a lost or late answer never
  // makes a second message. After 15 tries and 30 s with no answer the board cannot be reached. It stops when the page
  // has moved, or when the person pressed other words (#1843, B3.1). The first try again calls onRetry (B4).
  function sendTries(attempt, body, onRetry) {
    return new Promise(function (resolve, reject) {
      var tries = 0, isSettled = false, wait = 0;
      function settle(isAnswer, data) {
        if (isSettled) return;
        isSettled = true;
        clearTimeout(wait);
        attempt.sending = null;
        if (isAnswer) resolve(data); else reject();
      }
      function tryOnce() {
        if (isSettled) return;
        if (attempt.isStopped || isClosed) { settle(true, null); return; }
        if (tries >= SEND_TRIES) { settle(false); return; }
        if (tries === 1 && onRetry) onRetry();
        tries++;
        call('/api/act', body, undefined, false, true).then(function (data) {
          // A body cut off on its way is no answer the page can trust; a refusal with one is an answer.
          if (!(data.isUnread && data.ok)) settle(true, data);
        }, function () {});
        wait = setTimeout(function retrySend() { tryOnce(); }, SEND_RETRY_MS);
      }
      tryOnce();
    });
  }
  // isAnswer marks a picked answer: only a message that is not an answer is remembered for the card's reset (#1579),
  // so a picked answer stays answered while the session works on it.
  function nativeAct(key, text, delivery, session, asked, fp, go, line, isAnswer) {
    if (isUnreachable) return Promise.resolve(false);
    // One press, one message: the same words to the same question of the same session keep their id, whatever connection
    // or line the card shows by then, so a press made again after the receiver reconnected is the same message (#1843, B3.1).
    var slot = JSON.stringify([key, session, asked]);
    var attempt = messageAttempts[slot];
    if (!attempt || attempt.text !== text) {
      // Other words are another message: a send of the earlier words still trying stops, and its answer says nothing.
      if (attempt) attempt.isStopped = true;
      attempt = messageAttempts[slot] = { id: 'AB-' + crypto.randomUUID(), text: text };
      sentText[attempt.id] = text;
      ownSends.push({ id: attempt.id, key: key, text: text, isTaken: false });
    }
    // Until the board answers, the card reads Sending, the same word for every route and agent (#1843, B4). The line it
    // leaves names this message, so the message's stored receipt replaces it on the next read of the board.
    busyOn(go);
    say(w('statusSending'), 'wait', key);
    if (results[key]) results[key].messageId = attempt.id;
    var body = { key: key, type: 'message', id: attempt.id, text: text, connection: delivery.id, turn: delivery.turn, session: session, asked: asked || '', fp: fp };
    if (delivery.hostTurn) body.hostTurn = delivery.hostTurn;
    // A press made again while its send still tries joins that send: one send per message on this page (#1843, B3.1).
    if (!attempt.sending) attempt.sending = sendTries(attempt, body, function () {
      if (attempt.isStopped || isReceiptShown(key, attempt.id)) return;
      say(w('statusRetrying'), 'wait', key);
      if (results[key]) results[key].messageId = attempt.id;
    });
    var hasStoredReceipt = false;
    return attempt.sending.then(function (data) {
      if (attempt.isStopped || !data) { busyOff(go, false); return false; }
      hasStoredReceipt = !!(data.ok && data.receipt && data.receipt.id === attempt.id);
      if (data.ok && data.receipt) releaseFinishedAttempt(data.receipt, isClaudeAgent(delivery && delivery.agent), delivery && delivery.agent);
      var receiptStatus = data.receipt && data.receipt.status;
      var tone = !data.ok || receiptStatus === 'rejected'
        ? 'alert'
        : receiptStatus === 'accepted' || receiptStatus === 'acknowledged'
          ? 'done'
          : 'wait';
      var fallback = !data.ok
        ? w('messagesFailed')
        : line === 'nextTurn'
          ? w('serveQueuedNextTurn')
          : line === 'chatOpen'
            ? w('serveQueuedNextOpen')
            : line === 'reopen'
              ? reopenQueued(delivery.isAfterAppQuit === true)
              : w('messagesQueued');
      var noteText = data.note && !(data.ok && line === 'nextTurn' && data.note === w('messagesQueued')) ? data.note : fallback;
      say(noteText, tone, key, undefined, !data.ok);
      if (data.ok) {
        pressNotes[key] = { text: noteText, tone: tone };
        if (!isAnswer) sentIds[key] = attempt.id;
      }
      if (data.ok && results[key]) {
        results[key].messageId = attempt.id;
        clearEnqueueResult(key, pg.sources[key] && pg.sources[key].receipt);
      }
      busyOff(go, (data.ok && !!messageAttempts[slot]) || isUnreachable);
      return data.ok;
    }, function () {
      // No answer in 30 s, but a read of the board drew this message's receipt: the board has it and answers, so the
      // press went in and the page stays online. The receipt is this message's, so remember its id when it is not a
      // picked answer: the card's reset matches it once the receipt is acknowledged, the same as the POST-reply path (#1579).
      if (isReceiptShown(key, attempt.id)) { storedIds[attempt.id] = true; attempt.isStored = true; if (!isAnswer) sentIds[key] = attempt.id; busyOff(go, false); return true; }
      // No answer in 30 s: the board cannot be reached, the words stay in the box, and the board may still have stored
      // the message, so its receipt replaces this line once the board answers again (owner, #1843 B4).
      say(w('statusUnreachable'), 'alert', key, undefined, true);
      if (results[key]) results[key].messageId = attempt.id;
      busyOff(go, false);
      unreachable();
      return false;
    }).then(function (ok) {
      if (ok && !attempt.isStopped) {
        attempt.isAnsweredOk = true;
        if (hasStoredReceipt) {
          storedIds[attempt.id] = true;
          if (messageAttempts[slot] === attempt) attempt.isStored = true;
        }
      }
      refresh();
      return ok;
    });
  }
  // A draft that was sent is gone from the box on the page now, whatever redraw happened since it was pressed.
  // Only text equal to what was sent goes: words typed after the press, or kept across a new connection, stay (#782).
  // A card can be drawn in the board and in the detail rail: when one of its boxes keeps newer words, the other
  // boxes take those words instead of being emptied, so the next draw cannot copy an empty box over them (#1906).
  // The same words typed again after the press are newer words too: when the card's last typing came after pressedAt
  // and left the sent words, every box keeps what it holds and an empty box of the card takes them, so the next draw
  // keeps them (#2484). Typing that a later press sent again is used up: the answer of an older send that ends after
  // it cannot bring those words back. Typing that left anything else is handled as before.
  function clearDraft(draftKey, sentText, pressedAt) {
    var detailRailEl = document.getElementById('detail-rail');
    var boxes = [];
    [board, detailRailEl].forEach(function (rootEl) {
      if (rootEl) rootEl.querySelectorAll('textarea[data-key]').forEach(function (box) {
        if (box.getAttribute('data-key') === draftKey) boxes.push(box);
      });
    });
    var kept = null;
    boxes.forEach(function (box) { if (box.value.trim() !== sentText && (kept === null || box.value.trim() !== '')) kept = box.value; });
    var typed = draftTyped[draftKey];
    var pressed = draftPressed[draftKey];
    var resent = typed && pressed && pressed.at > typed.at && pressed.text === typed.text.trim();
    if (typed && typed.at > pressedAt && typed.text.trim() === sentText && !resent) {
      boxes.forEach(function (box) { if (box.value.trim() === '') box.value = typed.text; });
      pg.drafts[draftKey] = typed.text;
      return;
    }
    boxes.forEach(function (box) { if (box.value.trim() === sentText) box.value = kept === null ? '' : kept; });
    if (kept !== null) pg.drafts[draftKey] = kept;
    else if (String(pg.drafts[draftKey] || '').trim() === sentText || pg.drafts[draftKey] === undefined) pg.drafts[draftKey] = '';
  }
  function brand(agent) {
    if (!agent) return '';
    var key = 'agent:' + agent.toLowerCase();
    return Object.prototype.hasOwnProperty.call(W, key) ? W[key] : agent;
  }
  function isClaudeAgent(agent) { return !agent || String(agent).toLowerCase() === 'claude'; }
  function agentName(agent) { return brand(agent || 'claude'); }
  // Take back and Dismiss both end a message on the hub, and free the session for the next one.
  // Take back is offered only while the message waits, when it does keep it from Claude. Once
  // delivered, Dismiss clears the card and stops nothing in Claude's window.
  function dismissButton(label, receipt, key) {
    return button(label, function () {
      call('/api/messages/dismiss', { id: receipt.id }).then(function (data) {
        if (!data.ok) say(w('pressFailed'), 'alert', key, undefined, true);
        else if (key && cardState[key] && (cardState[key].mode === 'sent' || cardState[key].mode === 'queued')) setMode(key, 'ask');
        refresh();
      }, function () { say(w('pressFailed'), 'alert', key, undefined, true); });
    });
  }
  // A finished message's attempt id is done with, so the next send of the same words is a new message. Transport
  // timeouts or uncertain mid-flight failures preserve the attempt id so Retry returns the existing receipt rather than
  // executing the same request twice; confirmed turn-ended uncertain receipts release it for an explicit new send (#1486).
  var ENDED_UNCERTAIN_ERRORS = ${JSON.stringify(ENDED_UNCERTAIN_ERRORS)};
  function isEndedUncertainReceipt(receipt, agent) {
    var isOpenCode = String(agent || '').toLowerCase() === 'opencode' || !!receipt && String(receipt.to || '').indexOf('opencode:') === 0;
    return !!receipt && receipt.status === 'uncertain' && (receipt.error === 'EXPIRED' || receipt.error === 'DISMISSED' || receipt.error === 'ENDED_UNCERTAIN' || isOpenCode && receipt.error === 'UNCONFIRMED' || ENDED_UNCERTAIN_ERRORS.indexOf(receipt.error || '') !== -1);
  }
  function releaseFinishedAttempt(receipt, isClaude, agent) {
    var isMailbox = !!(receipt && (receipt.isMailbox === true || /^mailbox_[0-9a-f]{24}$/.test(receipt.target || '')));
    var isDone = !!receipt && (receipt.status === 'rejected'
      || receipt.status === 'acknowledged'
      || isMailbox && receipt.status === 'accepted' && receipt.awaitsAck !== true
      || isEndedUncertainReceipt(receipt, agent));
    if (isDone) Object.keys(messageAttempts).forEach(function (slot) { if (messageAttempts[slot].id === receipt.id) delete messageAttempts[slot]; });
  }
  // The card's one status line, as the server read it from the stored receipt (hooks/message-status.ts, #1843): the same
  // words for every agent. A message taken back after it was handed out has none.
  function shownLine(receipt) {
    var shown = receipt.shown;
    if (!shown) return null;
    var line = el('p', 'receipt' + (shown.tone === 'alert' ? ' t-alert' : shown.tone === 'wait' ? ' t-wait' : ' t-done'), shown.line);
    line.setAttribute('role', shown.tone === 'alert' ? 'alert' : 'status');
    return line;
  }
  // The status of the last message the card's own session sent: a line, with no buttons (#1903).
  function sentShown(sent) {
    var line = el('p', 'receipt' + (sent.tone === 'alert' ? ' t-alert' : sent.tone === 'wait' ? ' t-wait' : ' t-done'), sent.line);
    line.setAttribute('role', 'status');
    return line;
  }
  // The buttons under a message to a Claude session, by what its receipt says (#316).
  function claudeReceipt(receipt, key, canSend) {
    var error = receipt.error || '';
    var isSurfaceLost = receipt.isSurfaceLost === true;
    // Whether it failed, and so offers a retry, is the server's to say (hooks/receipt-view.ts, #2150, #2220).
    var isStopped = !isSurfaceLost && receipt.isFailed === true;
    var isReplied = receipt.status === 'acknowledged';
    // Whatever went nowhere can be sent again, under an id of its own.
    releaseFinishedAttempt(receipt, true, 'claude');
    var line = shownLine(receipt);
    if (!line) return null;
    var isUnconfirmed = receipt.status === 'uncertain' || receipt.status === 'accepted' && error === 'DISCONNECTED';
    var last = key && sentLast[key];
    // The hub lets go of a finished message's words; this page may still hold them.
    var words = receipt.text || (last ? last.text : '') || sentText[receipt.id] || '';
    var copyIt = words ? button(w('serveCopyMessage'), function () { copy(words, key); }, '', true) : null;
    var acts = isSurfaceLost ? add(el('div', 'acts'), copyIt, dismissButton(w('messageTakeBack'), receipt, key))
      : isStopped ? add(el('div', 'acts'), last && canSend ? button(w('serveRetry'), function () { last.again(); }) : null, copyIt)
      // The hub has already let go of an expired message: nothing is left to dismiss.
      : isUnconfirmed ? add(el('div', 'acts'), copyIt, error === 'EXPIRED' ? null : dismissButton(w('messageDismiss'), receipt, key))
      : isReplied ? null
      : add(el('div', 'acts'), dismissButton(w(receipt.status === 'queued' ? 'messageTakeBack' : 'messageDismiss'), receipt, key));
    return acts ? add(el('div', 'receipt-box'), line, acts) : line;
  }
  function receiptLine(receipt, key, agent, canSend) {
    if (!receipt) return null;
    clearEnqueueResult(key, receipt);
    if (isClaudeAgent(agent)) return claudeReceipt(receipt, key, canSend);
    // A mailbox message that was handed over gets no ACK, so its id is done with here: the next send is a new message.
    releaseFinishedAttempt(receipt, false, agent);
    var lineEl = shownLine(receipt);
    if (!lineEl) return null;
    var isSurfaceLost = receipt.isSurfaceLost === true;
    // Whether it failed, and so offers a retry, is the server's to say (hooks/receipt-view.ts, #2150).
    var isFailed = receipt.isFailed === true;
    // A wake the board saw start and nothing confirmed after 30 minutes (OpenCode): it is not sent again, and its words stay to copy.
    var isSentUnconfirmed = receipt.status === 'uncertain' && receipt.error === 'UNCONFIRMED';
    var last = key && sentLast[key];
    var words = receipt.text || (last ? last.text : '') || sentText[receipt.id] || '';
    if (isSurfaceLost) {
      var acts = add(el('div', 'acts'), words ? button(w('serveCopyMessage'), function () { copy(words, key); }, '', true) : null, dismissButton(w('messageTakeBack'), receipt, key));
      return add(el('div', 'receipt-box'), lineEl, acts);
    }
    if (isSentUnconfirmed) {
      return words ? add(el('div', 'receipt-box'), lineEl, add(el('div', 'acts'), button(w('serveCopyMessage'), function () { copy(words, key); }, '', true))) : lineEl;
    }
    if (!isFailed) return lineEl;
    // A row the message was not sent from, such as the Done row of a task that finished without taking it (#2431), has no
    // send of its own to repeat; the words this page sent stay to copy.
    if (!last) return words ? add(el('div', 'receipt-box'), lineEl, add(el('div', 'acts'), button(w('serveCopyMessage'), function () { copy(words, key); }, '', true))) : lineEl;
    return add(el('div', 'receipt-box'), lineEl, add(el('div', 'acts'), button(w('serveRetry'), function () { last.again(); }), button(w('serveCopyMessage'), function () { copy(last.text, key); }, '', true)));
  }
  // The server's own rule for a reply's words and limit, so the box and the server count the same.
  var replyText = ${replyText};
  var MAX_REPLY = ${MAX_REPLY};
  // The one reply box, on a card and in an open task: send modes go to the session (nativeAct or act), the rest copy.
  // extras.onCancel adds a Cancel button; extras.onDone(text) runs once the text was sent or copied.
  // Each card's last typing in a reply box and its last press whose send went: when, by one count, and the words (#2484).
  var draftTyped = Object.create(null);
  var draftPressed = Object.create(null);
  var typedCount = 0;
  function replyBox(key, placeholder, mode, agent, where, isSending, session, asked, fp, delivery, extras) {
    var done = extras && extras.onDone;
    var box = el('div', 'composer');
    var input = el('textarea');
    input.rows = 2;
    input.placeholder = placeholder;
    input.setAttribute('aria-label', placeholder);
    // A draft belongs to its session and its question: a redraw that puts another session's
    // line under the same key starts an empty box, so the text is never sent to that session.
    // The connection id and turn are not part of it: a receiver that goes away and registers again
    // changes them, and the person's text stays; a send reads the connection that is drawn at that moment (#782).
    var draftKey = [key, session || '', asked || ''].join('\u0001');
    holdDraft(input, draftKey, function () { draftTyped[draftKey] = { at: ++typedCount, text: input.value }; });
    // The card's route, from its receiver's record, says what the button is called and whether Copy sits beside it:
    // a route that waits for a turn or for the chat to open keeps Copy, one that goes in now, at a step's end,
    // or runs in the background does not.
    var line = extras && extras.line;
    var isWaiting = mode === 'mailbox' && line !== 'now' && line !== 'afterWait' && line !== 'stepEnd' && line !== 'reopen';
    var go = mode === 'send' || mode === 'connected' || mode === 'mailbox'
      ? button(w(isWaiting ? (line === 'chatOpen' ? 'serveQueueNextOpen' : 'serveQueueNextTurn') : 'serveSend', mode === 'connected' && isClaudeAgent(agent) ? 'Claude' : agentName(agent)), function () {
        var text = input.value.trim();
        if (!text) { say(w('pressEmpty'), 'alert', key); return; }
        // A text over the limit is not sent and stays in the box, with how long it is (#2483). The server refuses it too;
        // asking here as well also covers a paste too big for one request (64 KB), which gets no answer to show.
        var size = replyText(text).length;
        if (size > MAX_REPLY) { say(w('replyTooLong', size, MAX_REPLY), 'alert', key); return; }
        // The same text goes again through the same path; the box keeps it until it was sent.
        var run = function () {
          var pressedAt = ++typedCount;
          var sent = mode === 'connected' || mode === 'mailbox' ? nativeAct(key, text, delivery, session, asked, fp, go, line) : act(key, 'send', text, w('serveSending', agentName(agent)), session, asked, fp, go);
          return sent.then(function (ok) {
            if (ok) {
              // Only a send that went counts as sending the words again (#2484).
              if (!draftPressed[draftKey] || draftPressed[draftKey].at < pressedAt) draftPressed[draftKey] = { at: pressedAt, text: text };
              clearDraft(draftKey, text, pressedAt);
              if (done) done(text);
            }
            return ok;
          });
        };
        sentLast[key] = { text: text, again: run };
        run();
      }, 'primary')
      : button(w('pgCopyAnswer'), function () {
        var text = input.value.trim();
        if (text) copy(text, key, done ? function () { done(text); } : undefined);
        else say(w('pressEmpty'), 'alert', key);
      }, 'primary', true);
    go.disabled = isSending === true;
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); go.click(); }
    });
    var footer = el('div', 'cf');
    if (isSending === true && mode !== 'mailbox' && !results[key] && !(mode === 'connected' && isClaudeAgent(agent))) add(box, el('p', 'receipt t-wait', w('serveSendBusy')));
    if (where) add(footer, el('div', 'where', where));
    if (extras && extras.onCancel) add(footer, navButton(w('pgCancel'), extras.onCancel));
    add(box, input, add(footer, go));
    if (isWaiting) {
      add(footer, button(w('pgCopyAnswer'), function () {
        var text = input.value.trim();
        if (text) copy(text, key); else say(w('pressEmpty'), 'alert', key);
      }, '', true));
    }
    return box;
  }
  // A text shows as one line, cut to the width it has with an ellipsis (the style does that);
  // pressing it, or Enter on it, opens the whole text in its place. An open one stays open across
  // a redraw (opened[ref]). The short text is the folded, capped copy when the model sent one.
  function clipped(short, whole, cls, ref) {
    var box = detailsBox(ref, 'clip ' + cls);
    add(box, add(el('summary'), el('span', 'short', short || whole), el('span', 'whole', whole)));
    return box;
  }
  // An item's notes (#2143): the board's list carries one line of them. The whole notes come from /api/item the first
  // time a box of them opens, or when a search needs them, once for each fingerprint (contextFp): items that share
  // notes share one request, and every box that waits on it is filled when it answers.
  var contexts = Object.create(null);
  function wholeContext(item) {
    var kept = item.contextFp ? contexts[item.contextFp] : null;
    return item.context || (kept && kept.text) || item.contextLine || '';
  }
  // A notes request that has not answered in this long counts as failed, so the open box offers its press again.
  var CONTEXT_WAIT_MS = 15000;
  // The answer is the item's notes as the board holds them now, with their fingerprint: a box shows them only when that
  // fingerprint is its own. Notes kept under a fingerprint are always the notes it names.
  function loadContext(item) {
    var fp = item.contextFp;
    var kept = contexts[fp];
    if (kept) return kept.pending || Promise.resolve({ text: kept.text, fp: fp, key: item.key });
    var abort = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = 0;
    var asked = call('/api/item?key=' + encodeURIComponent(item.key), undefined, abort ? abort.signal : undefined, false, true).then(function (data) {
      var text = data && data.ok && data.item && typeof data.item.context === 'string' ? data.item.context : '';
      if (!text) throw new Error('no notes');
      var answered = typeof data.item.contextFp === 'string' ? data.item.contextFp : '';
      if (answered === fp) {
        contexts[fp] = { text: text };
        contextsLoaded += 1;
      }
      return { text: text, fp: answered, key: item.key };
    });
    var waited = new Promise(function (resolve, reject) {
      timer = setTimeout(function contextTimedOut() {
        if (abort) abort.abort();
        reject(new Error('notes took too long'));
      }, CONTEXT_WAIT_MS);
    });
    var pending = Promise.race([asked, waited]);
    pending.then(function () { clearTimeout(timer); }, function () { clearTimeout(timer); });
    asked.catch(function () {});
    contexts[fp] = { pending: pending };
    // A failed, slow or changed answer is forgotten, so the next open or search asks again.
    pending.then(function () {
      if (contexts[fp] && contexts[fp].pending === pending) delete contexts[fp];
    }, function () {
      if (contexts[fp] && contexts[fp].pending === pending) delete contexts[fp];
    });
    return pending;
  }
  function contextBox(item, ref) {
    var box = detailsBox(ref, 'clip context');
    var whole = el('span', 'whole', wholeContext(item));
    add(box, add(el('summary'), el('span', 'short', clean(item.contextLine || item.context)), whole));
    if (item.context || !item.isContextCut) return box;
    // While the whole notes are on their way the open box says so; notes that did not come, or came changed, say so
    // too, with a press that asks again.
    var loading = el('p', 'context-loading', w('pgNotesLoading'));
    loading.hidden = true;
    add(box, loading);
    var retry = null;
    var failed = function () {
      loading.hidden = true;
      if (!retry) {
        retry = button(w('pressFailed'), function () { load(); }, 'context', false, true);
        add(box, retry);
      }
      retry.hidden = false;
    };
    var load = function (isAgain) {
      var kept = contexts[item.contextFp];
      if (box.open !== true) return;
      // Notes another box of the same fingerprint loaded since this one was drawn fill it from the cache.
      if (kept && kept.text) { setText(whole, kept.text); loading.hidden = true; if (retry) retry.hidden = true; return; }
      if (retry) retry.hidden = true;
      loading.hidden = false;
      loadContext(item).then(function (answer) {
        if (answer.fp !== item.contextFp && answer.key !== item.key && isAgain !== true) {
          // Another item's request, with the same fingerprint, answered with notes that changed: this box asks for its own.
          load(true);
          return;
        }
        if (answer.fp !== item.contextFp) {
          // The notes changed, or the key now names another item: this box was drawn from an older board. It keeps its
          // line, and the board is asked again so the box comes back with the notes it names.
          failed();
          refresh(true);
          return;
        }
        loading.hidden = true;
        setText(whole, answer.text);
      }, failed);
    };
    box.addEventListener('toggle', function () { load(); });
    load();
    return box;
  }
  // A search reads the whole notes (#2143): while one is typed, the notes the list cut come in one request, and the
  // board is drawn again once they are in, or once the hold on a button ends. Notes that loaded since the board was last
  // drawn (one the person opened) are searched too: the board is drawn again for them.
  var contextsLoaded = 0;
  var contextsDrawn = 0;
  var searchLoad = null;
  var shelfLoads = Object.create(null);
  // The rows each shelf last loaded. A shelf whose rows changed on a tick keeps drawing them until its new rows
  // come, so an open shelf does not empty, close the side panel on its row and drop the keyboard focus (#2291).
  var shelfLast = Object.create(null);
  // Which shelf's last rows gave a row its data in this draw, when the answer did not: a row that moved to another
  // shelf is not drawn there from its old copy (#2291).
  var shelfCached = Object.create(null);
  // The search and filters each folded shelf was last on the board under, so a shelf whose rows all wait for their load
  // stays only where the person already saw it (#2291).
  var shelfSeen = Object.create(null);
  function filterKey() { return JSON.stringify([queryTokens(), pg.filters.agents, pg.filters.projects, pg.filters.interfaces]); }
  function shelfRevision(name) { return pg.model && pg.model.shelves && pg.model.shelves[name]; }
  function shelfLoad(name) {
    var revision = shelfRevision(name);
    var load = shelfLoads[name];
    return revision && load && load.revision === revision ? load : null;
  }
  function shelfItems(name) { var load = shelfLoad(name); return load && load.items || shelfLast[name] || null; }
  function shelfReady(name) { return !shelfRevision(name) || !!shelfItems(name); }
  // A load of the shelf's current rows that has not answered yet.
  function shelfLoading(name) { var load = shelfLoad(name); return !!load && !load.items && !load.failed; }
  function shelfFailed(name) { var load = shelfLoad(name); return !!load && !!load.failed; }
  // A row whose own data the answer brought (a question stays in the answer's asks while its shelf is folded), not a
  // copy from a shelf's last rows: a search can read it before its shelf loads (#2467).
  function hasOwnData(one) {
    return [one.ref.sourceKey || one.ref.key, one.ref.key.replace(/^stuck:/, '')].some(function (key) {
      return !!pg.sources[key] && shelfCached[key] === undefined;
    });
  }
  // A row of an open shelf that came after the rows the shelf still draws waits, hidden, for the shelf's new rows: the
  // answer did not bring its data, or only another shelf's old rows did. A closed shelf hides none: its rows are not on
  // screen, and its count keeps counting them until it opens and loads them.
  function shelfWaits(one) {
    var load = shelfLoad(one.list);
    if (opened['shelf:' + one.list] !== true || !shelfRevision(one.list) || !shelfLast[one.list] || load && load.items) return false;
    return [one.ref.sourceKey || one.ref.key, one.ref.key.replace(/^stuck:/, '')].every(function (key) {
      return !pg.sources[key] || shelfCached[key] !== undefined && shelfCached[key] !== one.list;
    });
  }
  function loadShelf(name, retry) {
    var revision = shelfRevision(name);
    var prior = shelfLoad(name);
    if (!revision || prior && !(retry && prior.failed)) return;
    var load = { revision: revision };
    shelfLoads[name] = load;
    // A load that does not answer in time ends as failed, with the retry press, like a search's notes (#2467).
    var abort = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = 0;
    var failed = function () {
      clearTimeout(timer);
      if (shelfLoad(name) !== load || load.failed) return;
      load.failed = true;
      drawForSearch();
    };
    timer = setTimeout(function shelfTimedOut() {
      if (abort) abort.abort();
      failed();
    }, CONTEXT_WAIT_MS);
    call('/api/item?shelf=' + encodeURIComponent(name), undefined, abort ? abort.signal : undefined, false, true).then(function (data) {
      clearTimeout(timer);
      if (shelfLoad(name) !== load || load.failed) return;
      if (!data.ok || !Array.isArray(data.items)) { failed(); return; }
      if (data.revision !== revision) { failed(); refresh(true); return; }
      load.items = data.items;
      shelfLast[name] = data.items;
      drawForSearch();
    }, failed);
  }
  function searchShelves(retry) {
    if (!pg.query.trim()) return;
    Object.keys(pg.model && pg.model.shelves || {}).forEach(function (name) { loadShelf(name, retry); });
  }
  function shelfStatus(name) {
    var load = shelfLoad(name);
    // A failed load says so above the rows the shelf still draws, with a press that asks again.
    if (load && load.failed) return button(w('pressFailed'), function () { loadShelf(name, true); drawForSearch(); }, 'link', false, true);
    if (shelfReady(name)) return null;
    var status = el('p', 't-quiet', w('pgShelfLoading'));
    status.setAttribute('role', 'status');
    return status;
  }
  // A search whose notes did not come says so under the search box, with a press that asks again.
  var searchFailed = false;
  function showSearchFailed(isFailed) {
    searchFailed = isFailed;
    var node = document.getElementById('side-search-retry');
    var shelfFailed = Object.keys(pg.model && pg.model.shelves || {}).some(function (name) { var load = shelfLoad(name); return load && load.failed; });
    if (node) {
      setText(node, w(shelfFailed ? 'pressFailed' : 'pgSearchNotesFailed'));
      node.hidden = !((isFailed || shelfFailed) && pg.query.trim());
    }
  }
  function drawForSearch() {
    if (isHeld()) { searchStale = true; return; }
    if (pg.model) keepCopyFocus(function () { draw(pg.model); });
  }
  function searchTyped() {
    searchShelves(false);
    // The notes load starts before the layout, so the layout knows the search still waits for them (#2467).
    loadSearchContexts();
    if (pg.query.trim() && contextsDrawn !== contextsLoaded) drawForSearch();
    else layout();
    showSearchFailed(searchFailed);
  }
  function loadSearchContexts() {
    if (!pg.query.trim() || searchLoad) return;
    var isMissing = Object.keys(pg.sources).some(function (key) {
      var one = pg.sources[key];
      return one && !one.context && one.isContextCut && one.contextFp && !(contexts[one.contextFp] && contexts[one.contextFp].text);
    });
    if (!isMissing) return;
    // A search's notes that do not answer in time count as failed too, so a later search can ask again (#2143).
    var abort = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = 0;
    var load = null;
    var failed = function () {
      clearTimeout(timer);
      if (searchLoad !== load) return;
      searchLoad = null;
      showSearchFailed(true);
      // The search no longer waits for these notes, so its empty line can show (#2467).
      layout();
    };
    load = call('/api/item?notes=cut', undefined, abort ? abort.signal : undefined, false, true).then(function (data) {
      if (searchLoad !== load) return;
      if (!data || !data.ok || !data.notes || typeof data.notes !== 'object') { failed(); return; }
      clearTimeout(timer);
      searchLoad = null;
      showSearchFailed(false);
      var notes = data.notes;
      var count = 0;
      Object.keys(notes).forEach(function (fp) {
        if (typeof notes[fp] !== 'string' || contexts[fp] && contexts[fp].text) return;
        contexts[fp] = { text: notes[fp] };
        count += 1;
      });
      if (count) { contextsLoaded += 1; drawForSearch(); } else layout();
    }, failed);
    searchLoad = load;
    timer = setTimeout(function searchTimedOut() {
      if (abort) abort.abort();
      failed();
    }, CONTEXT_WAIT_MS);
  }
  function agentMark(agent, label) {
    var first = String(agent || '').toLowerCase().split(/\s+/)[0];
    var aliases = ${JSON.stringify(AGENT_ALIASES)};
    var hasIcon = Object.prototype.hasOwnProperty.call(aliases, first);
    var key = hasIcon ? aliases[first] : first ? 'other' : 'own';
    var node = el('span', 'ag ag-' + key, !hasIcon && first ? Array.from(first)[0].toUpperCase() : '');
    if (label) {
      node.setAttribute('title', label);
      node.setAttribute('role', 'img');
      node.setAttribute('aria-label', label);
    } else {
      node.setAttribute('aria-hidden', 'true');
    }
    return node;
  }
  var pg = { filter: '', project: '', query: '', filters: { agents: [], projects: [], interfaces: [] }, openMenu: '', view: 'needs', chips: Object.create(null), sideChips: Object.create(null), projectNodes: Object.create(null), openShelf: {}, sentBy: Object.create(null), sentTotal: 0, ids: [], model: null, sources: {}, order: {}, lis: [], groups: [], drafts: {}, keptReasons: {}, shown: {}, nodes: {}, items: {}, mores: [], cardNodes: {}, cardList: null, rowKeys: {}, doneKeys: null, unseen: Object.create(null) };
  var cardState = {};
  var cardParts = {};
  var cardChoices = Object.create(null);
  var selectedKey = '';
  var railTriggerKind = '';
  var railTransferredKey = '';
  var railItems = Object.create(null);
  function isWideDetail() { return typeof window.innerWidth === 'number' && window.innerWidth >= 1440; }
  function isPhoneDetail() { return typeof window.innerWidth === 'number' && window.innerWidth < 640; }
  function hasCardPanel() { return isWideDetail() || isPhoneDetail(); }
  function hasDetailPanel(entry) { return isWideDetail() || (isPhoneDetail() && entry && entry.kind === 'card'); }
  function detailLayout() { return isWideDetail() ? 'rail' : isPhoneDetail() ? 'sheet' : 'inline'; }
  var lastDetailLayout = detailLayout();
  var railDraftFocus = null;
  function syncRailDraftFocus() {
    var rail = document.getElementById('detail-rail');
    var active = document.activeElement;
    if (rail && active && active.getAttribute && active.getAttribute('data-key')) {
      for (var node = active; node; node = node.parentNode) {
        if (node === rail) {
          railDraftFocus = { key: active.getAttribute('data-key'), start: active.selectionStart, end: active.selectionEnd };
          return;
        }
      }
    }
  }
  if (typeof document.addEventListener === 'function') {
    document.addEventListener('focusin', function (event) {
      var rail = document.getElementById('detail-rail');
      var target = event && event.target;
      var inRail = false;
      if (rail && target) for (var node = target; node; node = node.parentNode) if (node === rail) { inRail = true; break; }
      if (!inRail) { railDraftFocus = null; return; }
      syncRailDraftFocus();
    });
    ['input', 'keyup', 'mouseup', 'select', 'selectionchange'].forEach(function (name) {
      document.addEventListener(name, syncRailDraftFocus);
    });
    document.addEventListener('pointerdown', function (event) {
      var rail = document.getElementById('detail-rail');
      var target = event && event.target;
      if (rail && target) for (var node = target; node; node = node.parentNode) if (node === rail) return;
      railDraftFocus = null;
    }, true);
  }
  function resetRailWriteState(key) {
    var item = key && railItems[key];
    var stateKey = item && item.stateKey || key;
    if (stateKey && cardState[stateKey] && cardState[stateKey].mode === 'write') {
      cardState[stateKey] = { mode: 'ask', text: cardState[stateKey].text || '' };
    }
  }
  function closeDetailRail(restoreFocus) {
    var prevKey = selectedKey;
    resetRailWriteState(prevKey);
    var rail = document.getElementById('detail-rail');
    var active = document.activeElement;
    var wasInRail = false;
    if (rail && active) {
      for (var node = active; node; node = node.parentNode) if (node === rail) { wasInRail = true; break; }
    }
    selectedKey = '';
    if (prevKey) delete opened['card:' + prevKey];
    if (railTransferredKey) { delete opened[railTransferredKey]; railTransferredKey = ''; }
    if (pg.model) draw(pg.model);
    else { renderDetailRail(); keepCopyFocus(drawLostResults); }
    var restored = prevKey && railItems[prevKey];
    if (restoreFocus && (wasInRail || isPhoneDetail()) && restored && restored.trigger && typeof restored.trigger.focus === 'function') {
      restored.trigger.focus({ preventScroll: true });
    }
    railTriggerKind = '';
  }
  function selectDetailRail(key, focusRail, triggerKind) {
    if (selectedKey === key) {
      if (triggerKind !== undefined) railTriggerKind = triggerKind;
      closeDetailRail(false);
      var restored = railItems[key];
      if (focusRail && restored && restored.trigger && typeof restored.trigger.focus === 'function') {
        restored.trigger.focus({ preventScroll: true });
      }
      railTriggerKind = '';
      return;
    }
    if (selectedKey) {
      resetRailWriteState(selectedKey);
      delete opened['card:' + selectedKey];
      if (railTransferredKey === 'card:' + selectedKey || railTransferredKey === selectedKey) {
        delete opened[railTransferredKey];
        railTransferredKey = '';
      }
    }
    railTriggerKind = triggerKind || '';
    selectedKey = key;
    if (pg.model) draw(pg.model);
    else { renderDetailRail(); keepCopyFocus(drawLostResults); }
    if (focusRail) {
      var closeBtn = document.getElementById('detail-close');
      if (closeBtn && typeof closeBtn.focus === 'function') closeBtn.focus({ preventScroll: true });
    }
  }
  function renderDetailRail() {
    var shell = document.getElementById('shell');
    var rail = document.getElementById('detail-rail');
    if (!shell || !rail) return;
    document.querySelectorAll('.row.selected, .card.selected').forEach(function (node) { toggleClass(node, 'selected', false); });
    var entry = selectedKey && railItems[selectedKey];
    var isSheet = Boolean(entry && isPhoneDetail() && entry.kind === 'card');
    shell.setAttribute('data-sheet', isSheet ? '1' : '');
    document.getElementById('stage').inert = isSheet;
    document.getElementById('side').inert = isSheet || (window.innerWidth < 560 && !drawerOpen);
    if (isSheet) {
      rail.setAttribute('role', 'dialog');
      rail.setAttribute('aria-modal', 'true');
      rail.setAttribute('aria-labelledby', 'detail-title');
    } else if (rail.getAttribute('role') === 'dialog') {
      rail.removeAttribute('role');
      rail.removeAttribute('aria-modal');
      rail.removeAttribute('aria-labelledby');
    }
    if (!entry || !hasDetailPanel(entry)) {
      rail.textContent = '';
      rail.hidden = true;
      shell.setAttribute('data-detail', '');
      return;
    }
    rail.textContent = '';
    var closeBtn = button('', function () { closeDetailRail(true); }, 'd-close', true, true);
    closeBtn.id = 'detail-close';
    closeBtn.setAttribute('aria-label', w('sideClose'));
    closeBtn.title = w('sideClose');
    var tpl = document.getElementById('detail-close-icon');
    if (tpl && tpl.content) closeBtn.appendChild(tpl.content.cloneNode(true));
    var head = add(el('div', 'd-head'), markOf(entry.ref), surfaceBadge(interfaceOf(entry.ref), false), el('span', 'd-meta', entry.meta || ''), closeBtn);
    var body = el('div', 'd-body');
    var title = el('h2', 'd-title', entry.title);
    title.id = 'detail-title';
    add(body, title);
    if (entry.renderBody) add(body, entry.renderBody());
    add(rail, head, body);
    rail.hidden = false;
    shell.setAttribute('data-detail', '1');
    if (entry.node) toggleClass(entry.node, 'selected', true);
    if (entry.trigger) entry.trigger.setAttribute('aria-expanded', 'true');
  }
  // The first screen describes work, so diagnostic identifiers and logs stay out of its labels.
  function clean(value, maxLen) {
    var text = String(value || '').trim();
    if (/^[{[]/.test(text)) {
      try {
        var data = JSON.parse(text);
        text = typeof data === 'string' ? data : ['text', 'message', 'summary', 'content', 'reply'].map(function (key) { return data && data[key]; }).find(function (one) { return typeof one === 'string'; }) || w('pgUnreadableReply');
      } catch (e) {}
    }
    var limit = typeof maxLen === 'number' && maxLen > 0 ? maxLen : 220;
    return Array.from(text.replace(/\{\s*"[^"\n]*"\s*:[\s\S]*/g, '…')
      .replace(/\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{0,12}/gi, '…')
      .replace(/\bsession\s*[=:]\s*[\da-f]{8,}/gi, '…')
      .replace(/\b[\da-f]{7,}\b/gi, function (one) { return one.length === 40 || /\d/.test(one) && /[a-f]/i.test(one) ? '…' : one; })
      .replace(/(?:[A-Z]:[\\/]|\/(?:Users|home)\/)[^\s<>"'\x60|]*/gi, '…')
      .replace(/\s+/g, ' ').trim()).slice(0, limit).join('');
  }
  function cloneIcon(id) {
    var tpl = document.getElementById(id);
    return tpl && tpl.content && tpl.content.firstChild ? tpl.content.firstChild.cloneNode(true) : null;
  }
  function clipShort(text, max) {
    var flat = String(text || '').replace(/\s+/g, ' ').trim();
    var chars = Array.from(flat);
    if (chars.length <= max) return flat;
    return chars.slice(0, Math.max(1, max - 1)).join('').trimEnd() + '…';
  }
  function compactStep(raw) {
    var text = clean(raw, Infinity);
    if (Array.from(text).length <= 72) return text;
    if (/\s+->\s+|\s*→\s*/.test(text)) {
      var parts = text.split(/\s+->\s+|\s*→\s*/).map(function (one) { return one.trim(); }).filter(Boolean);
      if (parts.length > 1) {
        var last = parts[parts.length - 1];
        var prev = parts[parts.length - 2];
        var combine = Array.from(last).length <= 24 || /—\s*transferred$/i.test(prev);
        if (combine) {
          var prefix = parts.length > 2 ? '… → ' : '';
          var end = clipShort(last, 24);
          var head = clipShort(prev, Math.max(12, 69 - Array.from(prefix).length - Array.from(end).length));
          return prefix + head + ' → ' + end;
        }
        return clipShort('… → ' + last, 72);
      }
    }
    return clipShort(text, 72);
  }
  function source(ref) { return pg.sources[ref.sourceKey || ref.key] || pg.sources[ref.key.replace(/^stuck:/, '')] || {}; }
  function fullTitle(ref) { var one = source(ref); return String(one.title || one.task || one.text || ''); }
  // A row with a due date and no age (a hand-kept task) shows the date where the age would be; an
  // agent's row keeps its age, so how fresh its status is stays on the row.
  function dueOf(ref) { var one = source(ref); return one.when ? '' : clean(one.due || ''); }
  // A hand-kept task has no time of its own, so it shows none rather than "Unknown time" (#1145).
  function ageOf(ref) { return clean(source(ref).when || (source(ref).isOwn || ref.isOwn ? '' : w('pgUnknownAge'))); }
  // '?' for an item whose agent the model did not say.
  function agentOf(ref) { return ref.agent || '?'; }
  function markOf(ref) {
    var id = agentOf(ref);
    var own = !!(source(ref).isOwn || ref.isOwn);
    var label = id !== '?' || !own ? agentName(ref.agent) : '';
    return agentMark(id !== '?' ? ref.agent : own ? '' : '?', label);
  }
  // isSameName in view.ts: a row whose title is its project's name names it once (#612).
  function sameName(project, title) {
    var key = function (name) { return String(name || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase(); };
    return key(project) !== '' && key(project) === key(title);
  }
  // An agent that waits on the person, or stopped a moment ago, is not "nothing" (#612).
  function quietLine(quiet, now) {
    // The questions whose answer is on its way are not asked of the person any more (#1296).
    if (quiet && quiet.kind === 'asking') {
      var left = Math.max(0, quiet.n - pg.sentTotal);
      if (left > 0) return w('pgQuietAsking', left);
      // Every question has its answer on the way: an agent that stopped a moment ago is still said to have stopped.
      if (quiet.stopped) return w('pgQuietStopped', agentName(quiet.stopped.agent), Math.max(1, Math.round((now - quiet.stopped.at) / 60000)));
      return w('pgNoWorking');
    }
    if (quiet && quiet.kind === 'stopped') return w('pgQuietStopped', agentName(quiet.agent), Math.max(1, Math.round((now - quiet.at) / 60000)));
    return w('pgNoWorking');
  }
  function nameOf(id) { return agentName(id); }
  // The project a card or a row belongs to, as the page names it.
  function projectOf(ref) { return clean(ref.repo || source(ref).project || ref.project || ''); }
  // Interface classification: app/IDE/web vs CLI/TUI. Cursor shares 'IDE (Composer)' between its IDE and
  // cursor-agent CLI, so shared/unqualified Cursor surfaces stay unclassified ('') rather than misreporting CLI work as App.
  function interfaceOf(ref) {
    var one = source(ref);
    if (ref.isAppDelivery || one.delivery && one.delivery.isAfterAppQuit) return 'app';
    var surface = String(one.surface || ref.surface || '');
    if (surface === 'IDE (Composer)') return '';
    if (surface === 'Codex desktop app' || surface === 'Claude Desktop Code' || surface === 'IDE' || surface === 'Web') return 'app';
    if (surface && surface !== 'unknown') return 'cli';
    var id = agentOf(ref);
    if (one.isOwn || ref.isOwn || !id || id === '?' || id === 'cursor') return '';
    if (id === 'antigravity' || id === 'claude-web' || id === 'chatgpt' || id === 'gemini-web' || id === 'grok-web') return 'app';
    return 'cli';
  }
  function surfaceBadge(iface, iconOnly) {
    if (iface !== 'cli' && iface !== 'app') return null;
    var label = w(iface === 'app' ? 'pgInterfaceApp' : 'pgInterfaceCli');
    var pill = el('span', 'surf-pill surf-' + iface + (iconOnly ? ' surf-icon' : ''));
    pill.setAttribute('translate', 'no');
    if (iconOnly) pill.setAttribute('aria-hidden', 'true');
    else pill.setAttribute('title', label);
    var tpl = document.getElementById('surf-' + iface + '-icon');
    if (tpl && tpl.content && tpl.content.firstChild) pill.appendChild(tpl.content.firstChild.cloneNode(true));
    if (!iconOnly) add(pill, el('span', 'surf-lbl', label));
    return pill;
  }
  function agentSurfaces(id) {
    if (!id || id === 'own' || id === '?') return [];
    var view = pg.model && pg.model.view;
    var activeRefs = view ? [].concat(view.needs && view.needs.cards || [], view.needs && view.needs.waitingOthers || [], view.working || [], view.all && view.all.open || []) : [];
    var fallbackRefs = view ? [].concat(view.needs && view.needs.older || [], view.all && view.all.stopped || [], view.all && view.all.done || []) : [];
    var seen = { cli: false, app: false };
    var scan = function (refs) {
      refs.forEach(function (ref) {
        if (!ref || agentOf(ref) !== id) return;
        var one = source(ref);
        if (one.isOwn || ref.isOwn) return;
        var iface = interfaceOf(ref);
        if (iface === 'cli' || iface === 'app') seen[iface] = true;
      });
    };
    scan(activeRefs);
    if (!seen.cli && !seen.app) {
      scan(fallbackRefs);
      if (!seen.cli && !seen.app) {
        Object.keys(pg.sources).forEach(function (key) {
          var one = pg.sources[key];
          if (!one || one.isOwn) return;
          var a = one.agent || 'claude';
          if (String(a).toLowerCase() !== id) return;
          var iface = interfaceOf({ key: key, agent: a });
          if (iface === 'cli' || iface === 'app') seen[iface] = true;
        });
      }
    }
    var out = [];
    if (seen.cli) out.push('cli');
    if (seen.app) out.push('app');
    return out;
  }
  // Search folding adapted from T3 Code (paletteSearch): NFKD + strip combining marks + apostrophe fold + case-fold.
  function foldSearchText(value) {
    var text = String(value || '');
    if (typeof text.normalize === 'function') text = text.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
    return text.replace(/[\u2018\u2019]/g, "'").toLowerCase();
  }
  function searchHaystack(ref) {
    var one = source(ref);
    var chunks = [projectOf(ref), ref.project, one.project, one.title, one.task, one.text, one.note, wholeContext(one)];
    if (Array.isArray(one.steps)) one.steps.forEach(function (step) { chunks.push(step.text, step.note); });
    if (Array.isArray(one.questions)) one.questions.forEach(function (q) { chunks.push(q); });
    return foldSearchText(chunks.filter(Boolean).join(' '));
  }
  function queryTokens() {
    var raw = foldSearchText(pg.query).trim();
    return raw ? raw.split(/\s+/) : [];
  }
  function matchesTokens(haystack, tokens) {
    if (!tokens || !tokens.length) return true;
    var hay = haystack || '';
    return tokens.every(function (tok) { return hay.indexOf(tok) !== -1; });
  }
  function matchesAgent(id) { return !pg.filters.agents.length || pg.filters.agents.indexOf(id) !== -1; }
  function matchesProject(project) { return !pg.filters.projects.length || pg.filters.projects.indexOf(project) !== -1; }
  function matchesInterface(iface) { return !pg.filters.interfaces.length || pg.filters.interfaces.indexOf(iface) !== -1; }
  function hasActiveFilters() {
    return !!(pg.query.trim() || pg.filters.agents.length || pg.filters.projects.length || pg.filters.interfaces.length);
  }
  function matches(id, project, iface, hay, tokens) {
    return matchesAgent(id) && matchesProject(project) && matchesInterface(iface) && matchesTokens(hay, tokens !== undefined ? tokens : queryTokens());
  }
  // A sent answer is on its way: its card stays on the sheet with its line, but it no longer waits for the person.
  // A message that timed out or was refused waits for the person again.
  function isSent(ref) {
    var handled = pg.model && pg.model.view && pg.model.view.needs.handled;
    return !!handled && handled.indexOf(ref.key) !== -1;
  }
  function hasOlderAnswer(ref) {
    var receipt = source(ref).receipt;
    return ref.isAnswerableEarlier !== true && (ref.isAnswered || !!receipt && (receipt.status === 'accepted' || receipt.status === 'acknowledged' || receipt.status === 'uncertain' && receipt.hasAccepted === true));
  }
  function byTime(a, b) { return (b.at || 0) - (a.at || 0); }
  function keepCopyFocus(redraw) {
    var active = document.activeElement;
    var copyFocus = null;
    var copyCaret = null;
    Object.keys(results).forEach(function (key) {
      if (results[key].area === active) {
        copyFocus = key;
        copyCaret = [active.selectionStart, active.selectionEnd];
      }
    });
    redraw();
    if (copyFocus !== null && results[copyFocus] && results[copyFocus].area) {
      var copyArea = results[copyFocus].area;
      copyArea.setSelectionRange(copyCaret[0], copyCaret[1]);
      copyArea.focus({ preventScroll: true });
    }
  }
  // A card answers in place: its question and answers (ask), the box for its own words (write), then one line
  // saying what happened (copied or sent). The mode outlives a redraw; the parts slide when it changes.
  function paintMode(key) {
    var parts = cardParts[key];
    var state = cardState[key] || { mode: 'ask', text: '' };
    if (!parts) return;
    var hasReceiptAfter = parts.hasReceipt && (state.mode === 'sent' || state.mode === 'queued');
    var isAfter = state.mode === 'copied' || state.mode === 'sent' || state.mode === 'queued';
    if (state.mode === 'write' && !hasCardPanel() && parts.openCard) parts.openCard();
    reveal(parts.ask, state.mode === 'ask');
    reveal(parts.askDetail, state.mode === 'ask');
    if (parts.askMore) reveal(parts.askMore, state.mode === 'ask');
    reveal(parts.reply, state.mode === 'write');
    reveal(parts.routeNote, !isAfter && !parts.hasReceipt);
    if (parts.routePill) parts.routePill.hidden = isAfter || parts.hasReceipt;
    reveal(parts.after, isAfter && !hasReceiptAfter);
    if (isAfter && parts.hideBtn) {
      var target = hasReceiptAfter && parts.receiptActs ? parts.receiptActs : parts.afterRow;
      toggleClass(parts.hideBtn, 'primary', target === parts.afterRow);
      if (parts.hideBtn.parentNode !== target) {
        if (parts.hideBtn.parentNode) parts.hideBtn.parentNode.removeChild(parts.hideBtn);
        if (target === parts.afterRow) parts.afterRow.insertBefore(parts.hideBtn, parts.again);
        else target.appendChild(parts.hideBtn);
      }
    } else if (!isAfter && parts.hideBtn && parts.detailActs && parts.hideBtn.parentNode !== parts.detailActs) {
      toggleClass(parts.hideBtn, 'primary', false);
      if (parts.hideBtn.parentNode) parts.hideBtn.parentNode.removeChild(parts.hideBtn);
      parts.detailActs.appendChild(parts.hideBtn);
    }
    if (!isAfter || hasReceiptAfter) return;
    var isQueuedState = state.mode === 'queued';
    // A sent card says what the board answered, in the status line's words; its own words only with no answer kept.
    var pressNote = isQueuedState ? pressNotes[key] : undefined;
    if (parts.afterRow) parts.afterRow.className = isQueuedState ? 'state receipt t-' + (pressNote && pressNote.tone === 'done' ? 'done' : pressNote && pressNote.tone === 'alert' ? 'alert' : 'wait') : 'state';
    if (parts.afterMk) parts.afterMk.hidden = isQueuedState;
    parts.msg.className = isQueuedState ? 'msg' : 'msg ok';
    parts.msg.textContent = pressNote ? pressNote.text : isQueuedState
      ? (parts.line === 'stepEnd'
          ? (isClaudeAgent(parts.agent) ? w('claudeSendWorking') : w('serveLineStepEnd'))
          : parts.line === 'nextTurn'
            ? w('serveQueuedNextTurn')
            : parts.line === 'chatOpen'
              ? w('serveQueuedNextOpen')
              : parts.line === 'reopen'
                ? reopenQueued(parts.isAfterAppQuit)
                : w('messagesQueued'))
      : state.mode === 'sent' ? w('pgSentTo', agentName(parts.agent), state.text)
      : parts.canHide ? w(parts.late ? 'pgPasteLater' : 'pgPasteIn', state.text, agentName(parts.agent)) : w('copied');
    parts.again.hidden = state.mode !== 'copied';
  }
  function setMode(key, mode, text) {
    var previous = cardState[key];
    cardState[key] = { mode: mode, text: text === undefined ? previous ? previous.text : '' : text };
    if (mode !== 'queued') delete pressNotes[key];
    if ((mode === 'sent' || mode === 'queued') && results[key] && results[key].messageId) clearResultSlot(key);
    paintMode(key);
    if (mode === 'write') {
      var parts = cardParts[key];
      if (hasCardPanel() && parts && parts.openCard) { parts.openCard(); parts = cardParts[key]; }
      var box = parts && parts.reply.querySelector('textarea');
      if (box) { if (moving()) setTimeout(function () { box.focus({ preventScroll: true }); }, 120); else box.focus({ preventScroll: true }); }
    }
  }
  function stepList(steps, row) {
    var list = el('ol', 'steps');
    steps.forEach(function (step) {
      var line = el('li', step.isCurrent ? 'now' : '');
      var whole = step.note ? step.text + ' — ' + step.note : step.text;
      var cls = 't' + (step.status === 'done' || step.status === 'cancelled' ? ' t-quiet' : '');
      add(line, el('span', 'mk s-' + step.status, GLYPH[step.status] || '•'), clipped(clean(step.line || whole), whole, cls, 'step:' + row.key + ':' + row.steps.indexOf(step)));
      // The next step's Done button is the primary one in the actions row, so the step list
      // does not tick it again: each step has exactly one Done button. Steps are told apart
      // by the file line they came from, so two open steps with the same text each keep one;
      // a step with no line (a folded summary) falls back to its text.
      var isNext = step.fileLine !== undefined ? step.fileLine === row.nextFileLine : step.text === row.next;
      if (row.isOwn && step.status !== 'done' && step.status !== 'cancelled' && !isNext) {
        // The page's button, as Confirm done and Copy; the label sits in a span so one line can end in an ellipsis.
        var stepFp = step.tickFp || row.tickFp || '';
        var tick = button('', function () { act(step.tickKey || row.key, 'tick', step.text, '', '', '', stepFp, undefined, step.fileLine); }, 'btn');
        if (step.fileLine !== undefined && step.fileLine !== null) tick.setAttribute('data-step-line', String(step.fileLine));
        if (stepFp) tick.setAttribute('data-step-fp', String(stepFp));
        add(tick, el('span', '', w('serveTickNext', clean(step.text))));
        tick.title = step.text;
        add(line, tick);
      }
      add(list, line);
    });
    return list;
  }
  function plural(key, n) { return w(n === 1 ? key + 'One' : key, n); }
  // A fold of finished or further steps stays open across a redraw (opened[ref]), like a clipped text: the page
  // redraws whenever the board changes or the minute turns, and a fold the person opened must not close under them.
  function folded(label, list, ref) {
    return add(detailsBox(ref), el('summary', '', label), list);
  }
  function sends(mode) { return mode === 'send' || mode === 'connected' || mode === 'mailbox'; }
  // One question or stuck task on the Needs you sheet, answerable where it is.
  // isOlder: a question kept for review (its chat has stopped): nothing to answer here, only to hide once answered.
  function buildCard(ref, isOlder) {
    var ask = source(ref);
    var isStuck = ref.kind === 'stuck';
    var key = ask.key || ref.key;
    var id = agentOf(ref);
    var agent = ref.agent;
    var isOwnCard = !isStuck && !isOlder && !ask.native && !!ask.isOwn;
    var cardOpenKey = 'card:' + ref.key;
    var isCardRailSelected = !isOlder && hasCardPanel() && selectedKey === ref.key;
    var isCardSheetSelected = isCardRailSelected && isPhoneDetail();
    var isCardOpen = !isOlder && !isCardRailSelected && opened[cardOpenKey] === true;
    var card = el('article', 'card' + (isCardOpen ? ' open' : ''));
    card.setAttribute('data-ref-key', ref.key);
    if (!isOlder && ask.questionId && ask.delivery && ask.delivery.hostTurn) {
      card.setAttribute('data-codex-wait-card', JSON.stringify({ session: ask.session, hostTurn: ask.delivery.hostTurn, question: ask.questionId }));
    }
    if (isOwnCard && ask.canTick) {
      card.setAttribute('data-card-key', key);
      var chk = button('', function () { act(key, 'tick', '', '', '', '', ask.tickFp, undefined, ask.fileLine); }, 'chk');
      chk.setAttribute('aria-label', w('pgDone'));
      chk.setAttribute('title', w('pgDone'));
      var tickGlyph = el('span', 'chk-mark', '✓');
      tickGlyph.setAttribute('aria-hidden', 'true');
      add(chk, tickGlyph);
      add(card, chk);
    } else {
      add(card, markOf(ref));
    }
    var body = el('div', 'c-body');
    var project = clean(ref.repo || ask.project, Infinity);
    var projectName = project ? el('span', 'c-project', project) : null;
    if (projectName) projectName.title = project;
    var text = clean(isStuck ? ask.title : ask.text);
    var question = el('p', 'q', text);
    question.setAttribute('title', text);
    var qToggle = null;
    var cardFold = null;
    var detailBtn = null;
    var moveChoicePicker = null;
    if (!isOlder) {
      card.setAttribute('data-rail-item', '1');
      detailBtn = navButton('', function () {
        selectDetailRail(ref.key, true, '');
      });
      detailBtn.className = 'card-detail-btn';
      detailBtn.hidden = !isWideDetail();
      detailBtn.setAttribute('aria-expanded', String(isWideDetail() && selectedKey === ref.key));
      detailBtn.setAttribute('aria-label', w('pgDetailRail') + ': ' + text);
      detailBtn.setAttribute('title', w('pgDetailRail'));
      var peekSvg = cloneIcon('rail-peek-icon');
      if (peekSvg) detailBtn.appendChild(peekSvg);
      detailBtn.appendChild(el('span', 'sr-lbl', w('pgDetailRail')));
    }
    var setCardOpen = function (next) {
      if (isOlder) return;
      toggleClass(card, 'open', next);
      if (cardFold) cardFold.inert = !next;
      if (moveChoicePicker) moveChoicePicker(next);
      opened[cardOpenKey] = next;
      if (qToggle) qToggle.setAttribute('aria-expanded', String(next));
    };
    if (isOlder) {
      add(body, question);
    } else {
      qToggle = navButton('', function () {
        if (hasCardPanel()) {
          selectDetailRail(ref.key, true, 'q');
          return;
        }
        setCardOpen(!hasClass(card, 'open'));
      });
      qToggle.className = 'q-toggle';
      qToggle.setAttribute('aria-expanded', String(isCardOpen || isCardRailSelected));
      var arrow = el('span', 'q-arrow', '▸');
      arrow.setAttribute('aria-hidden', 'true');
      add(qToggle, question, arrow);
      add(body, qToggle);
    }
    var cardSurf = surfaceBadge(interfaceOf(ref), false);
    var mode = ask.send;
    var routePill = null;
    var morePill = null;
    if (!isStuck && !isOlder && !ask.native && !ask.isOwn) {
      var isDeferredRoute = sends(mode) && ((ask.line ? ask.line !== 'now' : mode === 'mailbox') || !!(ask.delivery && ask.delivery.isAfterAppQuit));
      if (!sends(mode)) {
        routePill = el('span', 'route-pill route-paste', w('pgPasteNeeded'));
        if (ask.info) routePill.setAttribute('title', ask.info);
      } else if (isDeferredRoute && !ask.codexWaitUntil) {
        routePill = el('span', 'route-pill route-queue', w('pgRouteQueue'));
        if (ask.lineText) routePill.setAttribute('title', ask.lineText);
      }
      if (Array.isArray(ask.answers) && ask.answers.length > 2) {
        morePill = el('span', 'route-pill route-more', '+' + (ask.answers.length - 2));
      }
    }
    var meta;
    if (isOwnCard) {
      var smallMark = agent ? agentMark(agent, agentName(agent)) : null;
      if (smallMark) smallMark.className += ' ag-sm';
      var age = ageOf(ref);
      meta = add(el('div', 'c-meta'), smallMark, cardSurf, projectName, age ? el('span', '', age) : null, detailBtn);
    } else {
      meta = add(el('div', 'c-meta'), cardSurf, routePill, morePill, projectName, el('span', '', ageOf(ref)), detailBtn);
    }
    var detailIn = el('div', isCardRailSelected ? 'row-open' : 'fold-in');
    var detailHost = isOlder ? body : detailIn;
    if (!isOlder) {
      var rawAskTask = String(ask.task || '');
      var askTitle = clean(rawAskTask, Infinity);
      if (askTitle && askTitle !== text) {
        if (Array.from(askTitle).length > 90) add(detailHost, clipped(clipShort(askTitle, 90), askTitle, 'c-task', 'ctask:' + key));
        else add(detailHost, el('p', 'c-task', askTitle));
      }
    }
    if (isStuck) add(detailHost, el('p', 'note', clean(ask.stuck && ask.stuck.reason)));
    else {
      if (ask.note) add(detailHost, clipped(clean(ask.noteLine || ask.note), ask.note, 'note', 'note:' + key));
      var askTask = clean(String(ask.task || ''));
      if ((ask.context || ask.contextLine) && (!ask.note || askTask && (pg.titleCounts && pg.titleCounts[askTask] || 0) > 1)) add(detailHost, contextBox(ask, 'context:' + key));
    }
    if ((!isStuck || isCardRailSelected) && !isOlder && Array.isArray(ask.steps) && ask.steps.length) {
      add(detailHost, stepList(ask.steps, isCardRailSelected ? { key: ask.stepKey || key, steps: ask.steps, isOwn: ask.isOwn, nextFileLine: ask.nextFileLine, next: ask.next, tickFp: ask.stepTickFp || ask.tickFp } : { key: ask.stepKey || key, steps: ask.steps, isOwn: false, nextFileLine: null, next: null, tickFp: ask.stepTickFp || ask.tickFp }));
    }
    if (!isStuck && !isOlder && ask.command) add(detailHost, el('code', '', '$ ' + ask.command));
    var answers = el('div', 'answers');
    // A Codex card with no process to check, quiet past thirty minutes (#1092): it may be closed, never closed.
    if (!isStuck && ask.mayBeClosed === true) {
      add(detailHost, el('p', 'note', w('windowMayBeClosed')));
    }
    var detailAnswers = null;
    var choicePicks = null;
    var overflowPicks = null;
    var overflowChoices = [];
    var extraWrite = null;
    var others = [];
    var canWrite = false;
    var hideBtn = null;
    if (isStuck) {
      if (ask.resume) add(answers, button(w('serveCopyResume'), function () { copy(ask.resume, key); }, '', true));
    } else if (isOlder) {
      if (ask.canHide) add(answers, button(w('answeredHide'), function () { hideQuestion(key, ask.unhideKey); }));
      else add(detailHost, el('p', 'note', w('questionReviewOnly')));
      // An ended session's question archives its task here, as its stopped row does (#155).
      if (ask.canArchive) add(answers, button(w('serveArchive'), function () { act(key, 'archive', '', '', '', '', ask.fp); }));
    } else if (ask.native) {
      // Answered in the agent's own window: the options are only listed, so no button, reply box or copy is offered.
      if (ask.native.options.length) {
        var choices = el('ul', 'native-options');
        ask.native.options.forEach(function (option) { add(choices, el('li', '', String(option))); });
        add(detailHost, choices);
      }
      add(detailHost, el('p', 'note', ask.native.line));
      if (ask.canHide) add(answers, button(w('answeredHide'), function () { hideQuestion(key, ask.unhideKey); }));
    } else if (ask.isOwn) {
      // Hand-kept do-now steps are ticked from the leading round check on line 1.
    } else {
      var options = ask.answers || [];
      canWrite = true;
      // When a message from the board reaches this agent, from its receiver's record. A question the board has
      // no receiver for (not connected, or on the local network) has no such line: its own words say why it is only copied.
      var routeNote = ask.lineText && !ask.codexWaitUntil ? fx(el('p', 'note', ask.lineText), true) : null;
      if (routeNote) add(detailHost, routeNote);
      else if (ask.info) add(detailHost, el('p', 'note', ask.info));
      if (options.length) {
        var identity = JSON.stringify([ask.session || '', ask.text || '', ask.fp || '', ask.delivery ? [ask.delivery.id, ask.delivery.turn] : '', options]);
        var savedChoice = cardChoices[key];
        var selected = savedChoice && savedChoice.identity === identity ? savedChoice.index : -1;
        var choiceNodes = [];
        var sendNodes = [];
        var isPickerBusy = false;
        var isCopyMode = !sends(mode);
        // The wide rail and the row answer one question, so they share its selection and pending send.
        var syncPickers = function () {
          var isSending = !isCopyMode && (isPickerBusy || ask.isSending === true);
          choiceNodes.forEach(function (entry) {
            entry.node.setAttribute('aria-pressed', String(entry.index === selected));
            entry.node.disabled = isSending;
          });
          sendNodes.forEach(function (node) {
            node.disabled = selected < 0 || isSending || !isCopyMode && isUnreachable;
          });
        };
        var addChoicePicker = function (container, limit, overflow) {
          var picks = el('div', 'answer-picks');
          // Keep the exact choice text: cleaning it could make "Fix #123" and "Fix #456" read the same (#1629).
          (overflow ? options : options.slice(0, limit)).forEach(function (answer, index) {
            var node = navButton(String(answer), function () {
              selected = index;
              cardChoices[key] = { identity: identity, index: index };
              syncPickers();
            });
            node.className = 'choice';
            choiceNodes.push({ node: node, index: index });
            if (overflow && index >= 2) overflowChoices.push(node);
            add(index < limit ? picks : overflow, node);
          });
          var send = button(isCopyMode ? '' : '↑', function () {
            if (selected < 0 || isPickerBusy) return;
            if (isCopyMode) { pressAnswer(ask, key, options[selected], send); return; }
            isPickerBusy = true;
            syncPickers();
            pressAnswer(ask, key, options[selected], send).finally(function () {
              isPickerBusy = false;
              syncPickers();
            });
          }, 'answer-send', isCopyMode);
          var label = w(isCopyMode ? 'pgCopyChoice' : 'pgSendChoice');
          send.setAttribute('aria-label', label);
          send.title = label;
          if (isCopyMode) {
            send.setAttribute('data-copy', '1');
            add(send, cloneIcon('copy-icon'), el('span', 'sr-lbl', label));
          }
          sendNodes.push(send);
          add(container, picks, send);
          return picks;
        };
        if (!isCardRailSelected) overflowPicks = el('div', 'acts');
        choicePicks = addChoicePicker(answers, isCardOpen || isCardSheetSelected ? options.length : 2, overflowPicks);
        if (isCardRailSelected && !isCardSheetSelected) {
          detailAnswers = el('div', 'answers');
          addChoicePicker(detailAnswers, options.length, null);
        }
        syncPickers();
      }
      var write = navButton(w('pgWriteOwn'), function () { setMode(key, 'write'); });
      write.className = 'quiet';
      if (options.length) {
        extraWrite = write;
      } else {
        add(answers, write);
      }
      if (ask.command) others.push(button(w('serveCopyCommand'), function () { copy(ask.command, key); }, '', true));
      if (ask.link && /^https:\/\//i.test(ask.link)) {
        var link = el('a', 'btn', w('serveOpenLink'));
        link.href = ask.link;
        link.target = '_blank';
        link.rel = 'noreferrer noopener';
        others.push(link);
      }
      if (ask.reopen) others.push(button(w('serveCopyResume'), function () { copy(ask.reopen, key); }, '', true));
      if (ask.mayBeClosed === true || ask.canArchive === true) {
        others.push(button(w('serveArchive'), function () { act(key, 'archive', '', '', '', '', ask.fp); }));
      }
      hideBtn = ask.canHide ? button(w('answeredHide'), function () { hideQuestion(key, ask.unhideKey); }) : null;
      if (hideBtn) others.push(hideBtn);
    }
    var detailActs = null;
    var parts = {
      agent: agent,
      line: ask.line || '',
      isAfterAppQuit: !!(ask.delivery && ask.delivery.isAfterAppQuit),
      canHide: ask.canHide === true,
      late: lateWord(agentPresence[id]) !== '',
      routeNote: routeNote || null,
      routePill: routePill || null,
      hideBtn: hideBtn || null,
      askDetail: null,
      askMore: null,
      detailActs: null,
      hasReceipt: false,
      receiptActs: null,
      openCard: function () {
        if (hasCardPanel()) {
          if (selectedKey !== ref.key) selectDetailRail(ref.key, isPhoneDetail(), isPhoneDetail() ? 'q' : '');
          return;
        }
        setCardOpen(true);
      },
    };
    if (!isOlder) cardParts[key] = parts;
    parts.ask = fx(answers);
    var line2 = add(el('div', 'c-line2'), meta);
    add(body, line2);
    add(isCardSheetSelected || isCardOpen && choicePicks ? detailHost : line2, parts.ask);
    if (detailAnswers) {
      parts.askDetail = fx(detailAnswers);
      add(detailHost, parts.askDetail);
    }
    if (extraWrite) {
      parts.askMore = fx(add(overflowPicks || el('div', 'acts'), extraWrite), true);
      add(detailHost, parts.askMore);
    }
    if (others.length) {
      detailActs = add.apply(null, [el('div', 'acts')].concat(others));
      parts.detailActs = detailActs;
      add(detailHost, detailActs);
    }
    var postMode = mode === 'connected' || mode === 'mailbox' || ask.line === 'stepEnd' ? 'queued' : sends(mode) ? 'sent' : 'copied';
    if (canWrite) {
      parts.reply = fx(replyBox(key, w('serveReplyPlaceholder'), sends(mode) ? mode : 'copy', agent, sends(mode) ? ask.where : '', ask.isSending, ask.session, ask.text, ask.fp, ask.delivery, {
        line: ask.line,
        onCancel: function () { setMode(key, 'ask'); },
        onDone: function (value) { setMode(key, postMode, value); },
      }), false);
    } else parts.reply = fx(el('div'), false);
    if (choicePicks && overflowPicks && !isOlder) {
      moveChoicePicker = function (isOpen) {
        var parent = isOpen ? detailHost : line2;
        if (parts.ask.parentNode === parent) return;
        parts.ask.parentNode.removeChild(parts.ask);
        parent.insertBefore(parts.ask, isOpen ? parts.askMore || parts.reply : null);
        overflowChoices.forEach(function (choice) {
          choice.parentNode.removeChild(choice);
          if (isOpen) choicePicks.appendChild(choice);
          else overflowPicks.insertBefore(choice, extraWrite);
        });
      };
    }
    var after = el('div', 'state');
    after.setAttribute('role', 'status');
    var afterMk = el('span', 'mk ok', '✓');
    parts.msg = el('span', 'msg ok');
    parts.again = button(w('pgCopyAgain'), function () {
      var state = cardState[key];
      if (state) copy(state.text, key);
    }, 'quiet', true);
    parts.afterMk = afterMk;
    parts.afterRow = after;
    add(after, afterMk, parts.msg, parts.again);
    parts.after = fx(after, false);
    add(detailHost, parts.reply);
    if (!isOlder) {
      cardFold = el('div', 'fold card-fold');
      cardFold.inert = !isCardOpen;
      if (!isCardRailSelected) add(cardFold, detailIn);
      add(body, cardFold);
      if (qToggle) pg.mores.push({ openKey: cardOpenKey, key: ref.key, box: card, fold: cardFold, toggle: qToggle });
    }
    add(isCardSheetSelected ? detailHost : body, parts.after);
    if ((ask.isAskReset === true || ask.receipt && (ask.receipt.error === 'DISMISSED' || ask.receipt.isSurfaceLost === true || !isClaudeAgent(ask.agent) && (ask.receipt.status === 'rejected' || isEndedUncertainReceipt(ask.receipt, ask.agent)))) && cardState[key] && (cardState[key].mode === 'sent' || cardState[key].mode === 'queued')) delete cardState[key];
    // Once the session takes a free-text message, its still-open question offers answers again (#1579).
    // A picked answer keeps its receipt and hide control. Only Write your own records sentIds.
    var isOwnSentSettled = sentIds[key] && (ask.receipt && ask.receipt.status === 'acknowledged' && ask.receipt.id === sentIds[key] || storedIds[sentIds[key]] && Array.isArray(pg.model && pg.model.holdingIds) && pg.model.holdingIds.indexOf(sentIds[key]) === -1);
    if (isOwnSentSettled && !isSent(ref) && cardState[key] && (cardState[key].mode === 'sent' || cardState[key].mode === 'queued')) {
      delete cardState[key];
      delete pressNotes[key];
      delete sentIds[key];
    }
    var receiptEl = ask.receipt ? receiptLine(ask.receipt, key, ask.agent, !!ask.delivery) : null;
    if (receiptEl) {
      parts.hasReceipt = true;
      parts.receiptActs = receiptEl.querySelector('.acts');
      if (hideBtn && !parts.receiptActs && cardState[key] && (cardState[key].mode === 'sent' || cardState[key].mode === 'queued')) {
        parts.receiptActs = el('div', 'acts');
        receiptEl = add(el('div', 'receipt-box'), receiptEl, parts.receiptActs);
      }
      add(isCardSheetSelected ? detailHost : body, receiptEl);
    }
    if (!isOlder) paintMode(key);
    resultSlot(isCardRailSelected ? detailIn : body, key, ask.fp || ask.text, ask.task || ask.title || ref.repo);
    if (ask.codexWaitUntil) {
      var countdown = el('span', '', w('codexWaitCountdown', codexWaitTime(ask.codexWaitUntil, Date.now())));
      countdown.setAttribute('data-codex-wait-until', String(ask.codexWaitUntil));
      var letGo = button(w('codexWaitRelease'), function () {
        call('/api/codex-wait-release', { question: ask.questionId, hostTurn: ask.delivery.hostTurn }).then(function () { refresh(true); }, function () {});
      }, 'quiet', true);
      add(body, add(el('div', 'c-meta codex-wait-line'), countdown, letGo));
    }
    add(card, body);
    if (!isOlder) {
      railItems[ref.key] = {
        kind: 'card',
        stateKey: key,
        ref: ref,
        node: card,
        trigger: railTriggerKind === 'q' ? qToggle : detailBtn,
        title: text,
        meta: [project, ageOf(ref)].filter(Boolean).join(' · '),
        renderBody: function () { return detailIn; },
      };
      card.addEventListener('click', function (event) {
        if (!hasCardPanel()) return;
        var target = event && event.target;
        if (target && target.closest && target.closest('button, a, input, textarea, select, summary, label, details')) return;
        var sel = typeof window.getSelection === 'function' ? window.getSelection() : null;
        if (sel && String(sel)) return;
        selectDetailRail(ref.key, isPhoneDetail(), isPhoneDetail() ? 'q' : '');
      });
    }
    return card;
  }
  function pressAnswer(ask, key, answer, node) {
    var mode = ask.send;
    if (mode !== 'connected' && mode !== 'mailbox' && mode !== 'send') { copy(answer, key, function () { setMode(key, 'copied', answer); }); return; }
    var run = function () {
      var sent = mode === 'connected' || mode === 'mailbox' ? nativeAct(key, answer, ask.delivery, ask.session, ask.text, ask.fp, node || el('button'), ask.line, true) : act(key, 'send', answer, w('serveSending', agentName(ask.agent)), ask.session, ask.text, ask.fp, node);
      return sent.then(function (ok) { if (ok) setMode(key, mode === 'connected' || mode === 'mailbox' || ask.line === 'stepEnd' ? 'queued' : 'sent', answer); return ok; });
    };
    sentLast[key] = { text: answer, again: run };
    return run();
  }
  // A task as one row: its mark, title, one line (the step, with the project where no heading stands above it,
  // and a status word only when the section does not already say it) and its age. Pressing it opens its steps and
  // actions in place; the message box for a connected or sendable session is inside the open row.
  // The progress bar (#1085): one cell per step up to 12, above that one fill with a mark at the
  // current step, "n/m" beside it. One step: the text alone. The bar is aria-hidden; the label says it.
  var BAR_CELLS = { x: 'c-x', '~': 'c-c', '?': 'c-w', '!': 'c-b', '>': 'c-r', ' ': 'c-t', '-': 'c-n' };
  function progressNode(code, done, total, step) {
    var node = el('span', 'prog');
    node.setAttribute('role', 'img');
    node.setAttribute('aria-label', step ? w('pgBarLabel', done + '/' + total, step) : done + '/' + total);
    var cells = String(code).split('');
    var live = cells.filter(function (one) { return one !== '-'; }).length;
    // Past 12 cells the cancelled steps get none, so the bar never holds more than 12 cells, open or folded (#2203).
    if (cells.length > 12) cells = cells.filter(function (one) { return one !== '-'; });
    if (live > 1 && live <= 12) {
      var bar = el('span', 'pbar');
      cells.forEach(function (one) { add(bar, el('i', BAR_CELLS[one] || 'c-t')); });
      bar.setAttribute('aria-hidden', 'true');
      add(node, bar);
    } else if (live > 12) {
      var counted = cells.filter(function (one) { return one !== '-'; });
      var open = counted.indexOf('~');
      if (open < 0) counted.some(function (one, index) { if (one !== 'x') { open = index; return true; } return false; });
      var finished = counted.filter(function (one) { return one === 'x'; }).length;
      var track = el('span', 'pbar cont');
      var fill = el('b');
      fill.style.width = (counted.length ? Math.round(finished / counted.length * 1000) / 10 : 0) + '%';
      add(track, fill);
      if (open >= 0) {
        var mark = el('u', BAR_CELLS[counted[open]] === 'c-t' ? 'c-c' : BAR_CELLS[counted[open]] || 'c-c');
        mark.style.left = 'calc(' + Math.round(open / counted.length * 1000) / 10 + '% - 1px)';
        add(track, mark);
      }
      track.setAttribute('aria-hidden', 'true');
      add(node, track);
    }
    var count = el('span', 'pcount', done + '/' + total);
    count.setAttribute('aria-hidden', 'true');
    add(node, count);
    return node;
  }
  function buildRow(ref, section, showProject) {
    var row = source(ref);
    var key = row.key || ref.key;
    var isTask = Array.isArray(row.steps);
    var steps = row.steps || [];
    var inner = el('div', 'row-open');
    var isRailSelected = isWideDetail() && selectedKey === ref.key;
    var isOpen = !isRailSelected && opened[ref.key] === true;
    var acts = el('div', 'acts');
    if (isTask) {
      if (row.context || row.contextLine) add(inner, contextBox(row, 'context:' + key));
      if (row.pr) add(inner, el('p', 'context', row.pr));
      var completed = steps.filter(function (one) { return one.status === 'done' || one.status === 'cancelled'; });
      if (completed.length) add(inner, folded(plural('pgDoneSteps', completed.length), stepList(completed, row), 'done:' + key));
      var left = steps.filter(function (one) { return one.status !== 'done' && one.status !== 'cancelled' && one.status !== 'waiting'; });
      var primary = left.find(function (one) { return one.isCurrent; }) || left[0];
      if (primary) add(inner, stepList([primary], row));
      var rest = left.filter(function (one) { return one !== primary; });
      if (rest.length) add(inner, folded(plural('pgMoreSteps', rest.length), stepList(rest, row), 'more:steps:' + key));
      if (row.handoff) add(inner, el('p', 'context', row.handoff));
      if (row.runs) add(inner, el('p', 'context', row.runs));
      if (row.lineText) add(inner, el('p', 'context', row.lineText));
      if (sends(row.send)) add(inner, replyBox(row.key, w('serveMessagePlaceholder', agentName(row.agent)), row.send, row.agent, row.where, row.isSending, row.session, row.question, row.fp, row.delivery, { line: row.line }));
      else if (row.hasCopyBox) add(inner, replyBox(row.key, w('serveReplyPlaceholder'), 'copy', row.agent, '', false, row.session, row.question));
      if (row.isOwn && section !== 'done' && row.next) {
        // The press names the next step by its file line and its shown text, the same way
        // the step list names a step, so the server can tell it from a twin with the same text.
        var nextStep = null;
        for (var index = 0; index < row.steps.length; index += 1) if (row.nextFileLine !== undefined && row.steps[index].fileLine === row.nextFileLine) { nextStep = row.steps[index]; break; }
        var tickNext = button(w('serveTickNext', clean(row.nextLabel || row.next)), function () { act(key, 'tick', nextStep ? nextStep.text : row.next, '', '', '', row.tickFp, undefined, row.nextFileLine); }, 'primary');
        // A long step is named by its first words; the whole step is its title (#463).
        if (row.nextLabel) tickNext.title = row.next;
        add(acts, tickNext);
      }
      if (row.resume && !row.isOwn) add(acts, button(w('serveCopyResume'), function () { copy(row.resume, key); }, '', true));
      // A task still running keeps its Archive button; the board refuses and the line says why only after it is pressed.
      if (row.canArchive || row.archiveNote) add(acts, button(w('serveArchive'), function () { act(key, 'archive', '', '', '', '', row.fp); }));
      if (row.canConfirm) add(acts, button(w('confirmDone'), function () { act(key, 'done', '', '', '', '', row.fp); }));
      if (acts.firstChild) add(inner, acts);
      if (row.receipt) add(inner, receiptLine(row.receipt, key, row.agent, !!row.delivery));
      if (row.sent) add(inner, sentShown(row.sent));
      if (row.info) add(inner, el('p', 'context', row.info));
    } else {
      (row.questions || []).forEach(function (question) { add(inner, el('p', 'context', clean(question))); });
      // A Done row whose session the board can reach now takes the next instruction in the same box an idle row has, with the
      // same line on how it arrives (#2504).
      if (sends(row.send) && row.lineText) add(inner, el('p', 'context', row.lineText));
      if (sends(row.send)) add(inner, replyBox(row.key, w('serveMessagePlaceholder', agentName(row.agent)), row.send, row.agent, row.where, row.isSending, row.session, '', row.fp, row.delivery, { line: row.line }));
      if (row.resume && !row.isOwn) add(acts, button(w('serveCopyResume'), function () { copy(row.resume, key); }, '', true));
      if (row.canArchive || row.archiveNote) add(acts, button(w('serveArchive'), function () { act(key, 'archive', '', '', '', '', row.fp); }));
      if (row.canConfirm) add(acts, button(w('confirmDone'), function () { act(key, 'done', '', '', '', '', row.fp); }));
      if (acts.firstChild) add(inner, acts);
      // A Done row keeps the status of the last message to its session, as a task row does (#2431).
      if (row.receipt) add(inner, receiptLine(row.receipt, key, row.agent, false));
    }
    var isExpandable = inner.childNodes.length > 0;
    if (isExpandable) resultSlot(inner, key, row.fp, row.title || row.task);
    var current = steps.filter(function (one) { return one.isCurrent; })[0] || steps.filter(function (one) { return one.status !== 'done' && one.status !== 'cancelled'; })[0];
    var currentWhole = current ? (current.note ? current.text + ' — ' + current.note : current.text) : '';
    var stepRaw = currentWhole ? clean(currentWhole, Infinity) : '';
    var step = currentWhole ? compactStep(currentWhole) : '';
    // "Last:" names the last finished step, not the next one: a task with nothing finished yet shows no Last: line.
    var lastDone = steps.filter(function (one) { return one.status === 'done' || one.status === 'cancelled'; });
    var lastStep = lastDone.length ? lastDone[lastDone.length - 1] : null;
    var lastWhole = lastStep ? (lastStep.note ? lastStep.text + ' — ' + lastStep.note : lastStep.text) : '';
    var lastFinishedRaw = lastWhole ? clean(lastWhole, Infinity) : '';
    var lastFinished = lastWhole ? compactStep(lastWhole) : '';
    var rawTitleText = fullTitle(ref);
    var title = clean(rawTitleText);
    var titleFull = clean(rawTitleText, Infinity);
    // A plan-tool block with no title takes its current step as the title; only omit the step line when that title says all of it.
    if (sameName(stepRaw, title)) { step = ''; stepRaw = ''; }
    var isAnsweredWaiting = row.status === w('answeredWaiting');
    var rawDetail = isAnsweredWaiting ? w('answeredWaiting') : section === 'others' ? (lastFinishedRaw ? w('pgLast', lastFinishedRaw) : '') : !stepRaw ? '' : section === 'working' ? stepRaw : section === 'stopped' ? w('pgStoppedAt', stepRaw) : '';
    var detail = isAnsweredWaiting ? w('answeredWaiting') : section === 'others' ? (lastFinished ? w('pgLast', lastFinished) : '') : !step ? '' : section === 'working' ? step : section === 'stopped' ? w('pgStoppedAt', step) : '';
    // The same guard the terminal uses: a row the collapse already reads as
    // ended keeps today's stopped wording, not the grey unsure label.
    var isUnsureRow = row.rowState === 'unsure' && row.auto !== 'ended';
    var status = isUnsureRow ? w('rowUnsure', row.when) : ref.kind === 'stuck' || row.stuck ? w('pgStuck') : row.isOwn && section !== 'done' && section !== 'stopped' ? w('pgTodo') : '';
    var sameTitle = (pg.titleCounts && pg.titleCounts[title] || 0) > 1 ? clean(row.contextLine || row.context) : '';
    var project = showProject ? clean(ref.repo || row.project) : '';
    if (sameName(project, title)) project = '';
    var progress = isTask && row.total > 0 && (section === 'working' || section === 'stopped' || section === 'others') ? progressNode(row.cells || '', row.done, row.total, current ? clean(current.text) : '') : null;
    var rowSurf = surfaceBadge(interfaceOf(ref), false);
    var stepNode = detail ? el('span', section === 'working' ? 'r-step' : 'r-step r-quiet', detail) : null;
    if (stepNode && rawDetail) stepNode.setAttribute('title', rawDetail);
    var statusNode = status ? el('span', 'st' + (isUnsureRow ? ' t-quiet' : ''), status) : null;
    var projectNode = project ? el('span', 'r-proj', project) : null;
    var sameNode = sameTitle ? el('span', 'r-ctx', sameTitle) : null;
    var meta = section === 'working'
      ? add(el('span', 'r-meta'), progress, stepNode, statusNode, projectNode, sameNode, rowSurf)
      : add(el('span', 'r-meta'), progress, rowSurf, statusNode, projectNode, sameNode, stepNode);
    var titleNode = el('span', 'r-title', title);
    titleNode.setAttribute('title', titleFull || title);
    var li = el('li', 'row' + (isOpen && isExpandable ? ' open' : ''));
    li.setAttribute('data-k', ref.key);
    var fold = el('div', 'fold');
    fold.inert = !isOpen;
    if (!isRailSelected) add(fold, add(el('div', 'fold-in'), inner));
    var head = isExpandable ? navButton('', function () {
      if (isWideDetail()) {
        selectDetailRail(ref.key, true);
        return;
      }
      var now = !hasClass(li, 'open');
      toggleClass(li, 'open', now);
      head.setAttribute('aria-expanded', String(now));
      fold.inert = !now;
      opened[ref.key] = now;
    }) : el('div');
    head.className = 'row-btn';
    if (isExpandable) head.setAttribute('aria-expanded', String(isOpen || isRailSelected));
    var isStaleWorking = section === 'working' && !dueOf(ref) && (isUnsureRow || (ref.at > 0 && pg.model && pg.model.view && pg.model.view.now - ref.at >= 10 * 60 * 1000));
    var rightCls = 'r-right' + (dueOf(ref) && source(ref).dueTone === 'alert' ? ' t-alert' : isStaleWorking ? ' t-stale' : '');
    var rightEl = el('span', rightCls, dueOf(ref) || ageOf(ref));
    if (isStaleWorking) rightEl.setAttribute('title', w('pgRowStaleHint'));
    // The row's status mark (#2270): failed or stuck, in progress for a task the board has heard from
    // lately, new for a Done task that finished while the person was away (only Done rows, as markUnseen repaints
    // them); an idle or quiet row has none.
    var markKind = ref.kind === 'stuck' || row.stuck ? 'failed' : section === 'working' && !isStaleWorking && !isUnsureRow ? 'working' : section === 'done' && pg.unseen[ref.key] ? 'fresh' : '';
    var rowMarkNode = paintRowMark(el('span', 'stmk'), li, markKind);
    add(head, rowMarkNode, markOf(ref), add(el('span', 'r-text'), add(el('span', 'r-in'), titleNode, meta)), rightEl, el('span', 'r-chev'));
    var block = el('div', 'fx');
    add(block, add(el('div', 'fx-in'), head, isExpandable ? fold : null));
    add(li, block);
    if (isExpandable) pg.mores.push({ openKey: ref.key, key: ref.key, box: li, fold: fold, toggle: head });
    var railProject = clean(ref.repo || row.project);
    if (sameName(railProject, title)) railProject = '';
    railItems[ref.key] = {
      kind: 'row',
      ref: ref,
      node: li,
      trigger: head,
      title: title,
      meta: [railProject, dueOf(ref) || ageOf(ref)].filter(Boolean).join(' · '),
      renderBody: isExpandable ? function () { return inner; } : null,
    };
    return { li: li, block: block, mark: rowMarkNode };
  }
  var MARK_NAMES = { needs: 'markNeeds', working: 'markWorking', fresh: 'markNew', failed: 'markFailed' };
  function paintRowMark(mark, li, kind) {
    li.setAttribute('data-mark', kind);
    mark.setAttribute('data-mark', kind);
    mark.setAttribute('data-on', '1');
    mark.setAttribute('role', 'img');
    mark.setAttribute('aria-label', kind ? w(MARK_NAMES[kind]) : '');
    mark.setAttribute('aria-hidden', String(!kind));
    return mark;
  }
  function setText(node, text) { if (node && node.textContent !== String(text)) node.textContent = String(text); }
  // The pieces of the agent row: one icon button per agent on the board and one for the person's own to-dos.
  // Whether an agent can be reached from here, from what the model already holds. connected: a session of it has a
  // delivery connection. open: a session is open in its own window or in the pane, or it worked in the last 30
  // minutes without an ended session. offline: the board can tell its sessions are closed (a line whose session ended) and
  // none is open.
  // notseen: the board cannot tell (it has no line of that agent that says either). An agent that reported in the
  // last 30 minutes is open unless its newest line closed the session: a waiting turn next to an older ended session stays open (#587, #616).
  function presenceMap(view) {
    var map = {};
    pg.ids.forEach(function (id) {
      var group = view.agents.filter(function (one) { return one.agent === id; })[0];
      var isWorking = view.working.some(function (ref) { return agentOf(ref) === id; });
      var isRecent = !!group && group.last > 0 && view.now - group.last <= 30 * 60 * 1000;
      var shelf = pg.model.shelfPresence && pg.model.shelfPresence[id] || {};
      var isOpen = isWorking || shelf.isOpen;
      var isClosed = shelf.closed !== undefined;
      var closedAt = shelf.closed || 0;
      Object.keys(pg.sources).forEach(function (key) {
        var one = pg.sources[key];
        // A row kept from a folded shelf's last load only draws that shelf while it loads: the answer's shelfPresence
        // speaks for every folded row, so an old copy says nothing about who is open (#2466).
        if (!one || one.isOwn || shelfCached[key] !== undefined || String(one.agent || 'claude').toLowerCase() !== id) return;
        var at = Number(one.at) || 0;
        if (one.isClosed === true || one.state === 'ended') {
          isClosed = true;
          if (at > closedAt) closedAt = at;
        } else if (one.send === 'open' || one.send === 'claude' || one.send === 'connected' || one.send === 'mailbox') {
          isOpen = true;
        }
      });
      var closedIsNewest = isClosed && (closedAt >= (group ? group.last : 0) || !isRecent);
      if (!isOpen && isRecent && !closedIsNewest) isOpen = true;
      var isConnected = connections.some(function (one) { return String(one.agent || '').toLowerCase() === id; });
      map[id] = isConnected ? 'connected' : isOpen ? 'open' : isClosed ? 'offline' : 'notseen';
    });
    return map;
  }
  // The word when the board cannot reach the agent: closed, or not heard from in the last 30 minutes.
  function lateWord(state) { return state === 'offline' ? w('pgOffline') : state === 'notseen' ? w('pgNotSeen') : ''; }
  // An agent's icon keeps its colours in every state, so the state is this word and the mark beside the icon (#870).
  function stateWord(entry) {
    if (entry.working > 0) return w('pgTipWorking');
    return entry.presence === 'open' || entry.presence === 'connected' ? w('pgStateOpen') : lateWord(entry.presence);
  }
  function chipLabel(entry) {
    var parts = [];
    if (entry.needs === 1) parts.push(w('pgTipNeedsOne'));
    else if (entry.needs > 1) parts.push(w('pgTipNeeds', entry.needs));
    if (entry.id === 'own' && entry.open > 0) {
      if (entry.open === 1) parts.push(w('pgTipOpenOne'));
      else parts.push(w('pgTipOpen', entry.open));
    }
    if (entry.unreadable) parts.push(w('pgTipCantRead'));
    var surf = (entry.surfaces || []).filter(function (v) { return v === 'cli' || v === 'app'; }).map(function (v) { return w(v === 'app' ? 'pgInterfaceApp' : 'pgInterfaceCli'); }).join(' · ');
    var state = stateWord(entry);
    var head = entry.name + (surf ? ' · ' + surf : '') + (state ? ' · ' + state : '');
    if (entry.working > 0 && !parts.length) return head;
    return head + ': ' + (parts.length ? parts.join(', ') : w('pgChipEmpty'));
  }
  // One button per agent, twice: in the icon row (phones) and in the sidebar (the rail and wider). Same label, count, dot and filter.
  function newChip(entry, isSide) {
    var node = navButton('', function () { setFilter(pg.filter === entry.id ? '' : entry.id); });
    node.setAttribute('data-agent', entry.id);
    var surf = el('span', 'surf-wrap');
    if (!isSide) surf.setAttribute('aria-hidden', 'true');
    var chip = { node: node, name: el('span', isSide ? 's-txt' : 'c-name'), surf: surf, badge: null, isSide: isSide };
    add(node, agentMark(entry.agent), chip.name, surf);
    return chip;
  }
  function paintChip(chip, entry, label) {
    chip.node.setAttribute('aria-label', label);
    chip.node.setAttribute('title', label);
    chip.node.className = (chip.isSide ? 's-item s-agent' : 'chip') + (entry.working > 0 ? ' working' : '');
    if (entry.presence) chip.node.setAttribute('data-presence', entry.presence);
    setText(chip.name, stateWord(entry) ? entry.name + ' · ' + stateWord(entry) : entry.name);
    if (chip.surf) {
      chip.surf.textContent = '';
      (entry.surfaces || []).forEach(function (iface) { add(chip.surf, surfaceBadge(iface, !chip.isSide)); });
      chip.surf.hidden = !chip.surf.firstChild;
    }
    var text = entry.unreadable ? '!' : entry.needs > 0 ? String(entry.needs) : '';
    if (text && !chip.badge) { chip.badge = el('span', 'badge'); chip.node.appendChild(chip.badge); }
    if (!text && chip.badge) { chip.node.removeChild(chip.badge); chip.badge = null; }
    if (chip.badge) { setText(chip.badge, text); chip.badge.className = 'badge' + (entry.unreadable ? ' bad' : ''); }
    chip.unreadable = entry.unreadable;
    chip.title = entry.name;
  }
  function drawChips(view) {
    var nav = document.getElementById('agents');
    var row = document.getElementById('chips');
    var sideList = document.getElementById('side-agents');
    var sideGroup = document.getElementById('side-agent-group');
    var entries = [];
    // A sent answer no longer waits for the person, so it leaves the count on its agent's badge.
    var waiting = function (count, id) { return Math.max(0, count - (pg.sentBy[id] || 0)); };
    pg.ids.forEach(function (id) {
      var group = view.agents.filter(function (one) { return one.agent === id; })[0];
      if (!group) return;
      entries.push({ id: id, name: agentName(id), agent: id, needs: waiting(group.counts.needs, id), working: view.working.filter(function (ref) { return agentOf(ref) === id; }).length, unreadable: group.isUnreadable, presence: agentPresence[id], surfaces: agentSurfaces(id) });
    });
    if (pg.filters.agents.length) {
      pg.filters.agents = pg.filters.agents.filter(function (id) { return entries.some(function (one) { return one.id === id; }); });
      syncFilterMirrors();
    }
    nav.hidden = entries.length === 0;
    if (sideGroup) sideGroup.hidden = entries.length === 0;
    var ids = entries.map(function (one) { return one.id; });
    [pg.chips, pg.sideChips].forEach(function (set) {
      Object.keys(set).forEach(function (id) {
        if (ids.indexOf(id) === -1) { set[id].node.remove(); delete set[id]; }
      });
    });
    entries.forEach(function (entry) {
      var label = chipLabel(entry);
      [[pg.chips, row, false], [pg.sideChips, sideList, true]].forEach(function (pair) {
        var chip = pair[0][entry.id];
        if (!chip) {
          chip = pair[0][entry.id] = newChip(entry, pair[2]);
          add(pair[1], chip.node);
        }
        paintChip(chip, entry, label);
      });
    });
    paintFilter();
    drawNote(entries);
    fadeChips();
  }
  function paintFilter() {
    [pg.chips, pg.sideChips].forEach(function (set) {
      Object.keys(set).forEach(function (id) {
        var pressed = pg.filters.agents.indexOf(id) !== -1;
        set[id].node.setAttribute('aria-pressed', String(pressed));
      });
    });
  }
  // A pressed icon widens to show its name; once it has, the row brings it into view and the edge fade is worked out again.
  function peekChip() {
    var chip = pg.filter && pg.chips[pg.filter];
    var settle = function () {
      if (chip && chip.node.scrollIntoView) chip.node.scrollIntoView({ inline: 'nearest', block: 'nearest', behavior: moving() ? 'smooth' : 'auto' });
      fadeChips();
    };
    if (moving()) setTimeout(settle, 280);
    else settle();
  }
  // The line under the row for an agent the board cannot read: while that agent is pressed, or for all of them when nothing is.
  // The away line: when the tab is hidden, the page records a snapshot of the world it
  // shows (the open questions by agent, the tasks already done, each agent's presence and
  // whether it can be read). When the tab is visible again after 5 minutes or more, the
  // next refresh compares the world with the snapshot and shows one line with what
  // changed. Nothing is kept across reloads, and the line never shows on the first load.
  // It never hides by itself: only the × on the line folds it away.
  var AWAY_MS = 5 * 60 * 1000;
  // An officer is an agent the board knows by name (its guarded name); any other agent is
  // counted but never named on the line.
  function isOfficer(id) { return Object.prototype.hasOwnProperty.call(W, 'agent:' + String(id).toLowerCase()); }
  // The agents that are unreadable or offline now, by id: 'unreadable' when the board
  // cannot read the agent, 'offline' when its sessions are closed and none is open.
  // Maps keyed by agent name have no prototype: a custom agent may be named constructor
  // or valueof, and a plain object would read Object's own members for it.
  function awayBadNow() {
    var bad = Object.create(null);
    var unreadable = Object.create(null);
    latest.view.agents.forEach(function (one) { if (one.isUnreadable) unreadable[String(one.agent).toLowerCase()] = true; });
    Object.keys(agentPresence).forEach(function (id) {
      if (unreadable[id]) bad[id] = 'unreadable';
      else if (agentPresence[id] === 'offline') bad[id] = 'offline';
    });
    return bad;
  }
  function awaySnapshot() {
    if (!latest || !latest.view) return null;
    var questions = Object.create(null);
    latest.view.needs.cards.forEach(function (ref) {
      var id = agentOf(ref);
      if (!questions[id]) questions[id] = {};
      questions[id][ref.key] = true;
    });
    var done = {};
    latest.view.all.done.forEach(function (ref) { done[ref.key] = true; });
    return { at: Date.now(), questions: questions, done: done, bad: awayBadNow() };
  }
  function awayDiff(snap) {
    if (!latest || !latest.view) return null;
    var view = latest.view;
    var seen = {};
    Object.keys(snap.questions).forEach(function (id) { Object.keys(snap.questions[id]).forEach(function (key) { seen[key] = true; }); });
    var questions = Object.create(null);
    var newKeys = [];
    view.needs.cards.forEach(function (ref) {
      if (seen[ref.key]) return;
      var id = agentOf(ref);
      questions[id] = (questions[id] || 0) + 1;
      newKeys.push(ref.key);
    });
    // Finished tasks count within the current filter, and never name the task. Their keys
    // are kept so the Done list can light up the rows that finished while away.
    var finished = 0;
    var finishedKeys = [];
    view.all.done.forEach(function (ref) {
      if (snap.done[ref.key]) return;
      if (!matches(agentOf(ref), projectOf(ref), interfaceOf(ref), searchHaystack(ref))) return;
      finished += 1;
      finishedKeys.push(ref.key);
    });
    // The line reports the agents that are unreadable or offline now, and shows for
    // presence only when that set changed. An agent coming online leaves the set, and
    // with nothing to name the line stays away.
    var bad = awayBadNow();
    var badKeys = Object.keys(bad).sort();
    var snapKeys = Object.keys(snap.bad).sort();
    var badChanged = badKeys.length !== snapKeys.length || badKeys.some(function (id, index) { return id !== snapKeys[index] || bad[id] !== snap.bad[id]; });
    return { questions: questions, newKeys: newKeys, finished: finished, finishedKeys: finishedKeys, bad: bad, badChanged: badChanged };
  }
  function awayParts(diff, minutes) {
    var segs = [{ text: minutes < 60 ? w('awayForMinutes', minutes) : w('awayForHours', Math.floor(minutes / 60)), bold: false }];
    var agents = Object.keys(diff.questions);
    var total = 0;
    agents.forEach(function (id) { total += diff.questions[id]; });
    if (agents.length === 1) {
      var id = agents[0];
      var n = diff.questions[id];
      if (isOfficer(id)) segs.push({ text: n === 1 ? w('awayAskedNamedOne', agentName(id)) : w('awayAskedNamed', agentName(id), n), bold: true });
      else segs.push({ text: n === 1 ? w('awayAskedGenericOne') : w('awayAskedGenericOneAgent', n), bold: true });
    } else if (agents.length > 1) segs.push({ text: w('awayAskedGeneric', agents.length, total), bold: true });
    if (diff.finished > 0) segs.push({ text: plural('awayFinished', diff.finished), bold: true, done: true });
    // Agents that can't be read or are offline: officers by name, any others counted.
    var badIds = Object.keys(diff.bad);
    if (badIds.length) {
      var named = [];
      var unreadable = 0;
      var offline = 0;
      badIds.forEach(function (id) {
        if (isOfficer(id)) named.push(diff.bad[id] === 'unreadable' ? w('awayUnreadableNamed', agentName(id)) : w('awayOfflineNamed', agentName(id)));
        else if (diff.bad[id] === 'unreadable') unreadable += 1;
        else offline += 1;
      });
      if (unreadable > 0) named.push(plural('awayUnreadable', unreadable));
      if (offline > 0) named.push(plural('awayOffline', offline));
      segs.push({ text: named.join(', '), bold: true });
    }
    return segs;
  }
  // The rows that finished while the person was away carry the new mark until the away line goes (#2270).
  function markUnseen(keys) {
    pg.unseen = Object.create(null);
    (keys || []).forEach(function (key) { pg.unseen[key] = true; });
    pg.lis.forEach(function (one) {
      if (one.list !== 'done' || !one.li || !one.mark) return;
      var kind = one.li.getAttribute('data-mark');
      if (kind === 'failed' || kind === 'working') return;
      var next = pg.unseen[one.key] ? 'fresh' : '';
      if (kind !== next) paintRowMark(one.mark, one.li, next);
    });
  }
  function clearAwayLine() {
    markUnseen([]);
    var box = document.getElementById('away-line');
    var inner = document.getElementById('away-line-in');
    if (inner) inner.textContent = '';
    if (box) box.hidden = true;
  }
  // The × folds the line away with the page's fold motion; the next return replaces it.
  function dismissAwayLine() {
    var box = document.getElementById('away-line');
    if (!box) return;
    reveal(box, false, function () { clearAwayLine(); });
  }
  // The finished part opens the Done list: Overview first, then the list, scrolled into
  // view, with the rows that finished while away lit with the arrive glow.
  function openDoneFromAway(keys) {
    if (pg.view !== 'all') setView('all');
    if (pg.openShelf.done) pg.openShelf.done(true);
    if (moving()) (keys || []).forEach(function (key) {
      pg.lis.forEach(function (one) {
        if (one.list === 'done' && one.key === key && one.li) toggleClass(one.li, 'arrived', true);
      });
    });
    var done = pg.sections.filter(function (one) { return one.list === 'done'; })[0];
    if (done && done.block && typeof done.block.scrollIntoView === 'function') done.block.scrollIntoView();
  }
  function showAway(segs, diff) {
    var box = document.getElementById('away-line');
    var inner = document.getElementById('away-line-in');
    if (!box || !inner) return;
    inner.textContent = '';
    box.setAttribute('title', segs.map(function (seg) { return seg.text; }).join(' · '));
    segs.forEach(function (seg, index) {
      // The separator lives inside the part's own span, so it ends a line and never starts one.
      var wrap = el('span', 'away-seg' + (seg.bold ? ' away-bold' : ' away-lead'));
      if (seg.done) add(wrap, button(seg.text, function () { openDoneFromAway(diff.finishedKeys); }, 'link', true, true));
      else add(wrap, document.createTextNode(seg.text));
      if (index < segs.length - 1) add(wrap, document.createTextNode(' · '));
      add(inner, wrap);
    });
    var close = button('', dismissAwayLine, 'away-x', true, true);
    close.setAttribute('aria-label', w('awayDismiss'));
    close.setAttribute('title', w('awayDismiss'));
    add(inner, close);
    box.hidden = false;
    reveal(box, true);
  }
  function maybeShowAway() {
    if (!awaySnap) return;
    // A background poll can run while the tab is hidden; the snapshot is only for the return, so leave it alone until the tab is visible again.
    if (document.hidden) return;
    var snap = awaySnap;
    awaySnap = null;
    // The time away ends when the tab became visible again; the refresh only triggers the line (#715).
    var awayMs = (snap.back || Date.now()) - snap.at;
    if (awayMs < AWAY_MS) { clearAwayLine(); return; }
    var minutes = Math.floor(awayMs / 60000);
    var diff = awayDiff(snap);
    var hasChange = !!diff && (Object.keys(diff.questions).length > 0 || diff.finished > 0 || (Object.keys(diff.bad).length > 0 && diff.badChanged));
    if (!hasChange) { clearAwayLine(); return; }
    showAway(awayParts(diff, minutes), diff);
    markUnseen(diff.finishedKeys);
    // New question cards get the arrive glow once.
    if (moving()) diff.newKeys.forEach(function (key) {
      var li = pg.cardNodes[key];
      if (li) toggleClass(li, 'arrived', true);
    });
  }
  function drawNote(entries) {
    var box = document.getElementById('agent-note');
    var shown = entries.filter(function (one) { return one.unreadable && (!pg.filters.agents.length || pg.filters.agents.indexOf(one.id) !== -1); });
    var signature = JSON.stringify(shown.map(function (one) { return one.id; }));
    if (box.getAttribute('data-sig') === signature) return;
    box.setAttribute('data-sig', signature);
    box.textContent = '';
    shown.forEach(function (one) {
      var how = el('details');
      add(how, el('summary', '', w('pgHowFix')), el('p', '', w('pgFixAdvice')));
      add(box, add(el('div'), el('p', '', w('pgUnreadable', one.name)), how));
    });
  }
  function syncFilterMirrors() {
    pg.filter = pg.filters.agents.length === 1 ? pg.filters.agents[0] : '';
    pg.project = pg.filters.projects.length === 1 ? pg.filters.projects[0] : '';
  }
  function setFilter(id) {
    pg.filters.agents = !id || (pg.filters.agents.length === 1 && pg.filters.agents[0] === id) ? [] : [id];
    syncFilterMirrors();
    saveFilter(pg.filter);
    paintFilter();
    if (latest && latest.view) drawNote(chipEntries(latest.view));
    layout();
    peekChip();
    // A pick made in the drawer applies at once and closes it.
    if (drawerOpen) setDrawer(false);
  }
  function toggleFilterValue(kind, value) {
    var list = pg.filters[kind];
    if (!list) return;
    var index = list.indexOf(value);
    if (index === -1) list.push(value);
    else list.splice(index, 1);
    syncFilterMirrors();
    if (kind === 'agents') {
      saveFilter(pg.filter);
      paintFilter();
      if (latest && latest.view) drawNote(chipEntries(latest.view));
    }
    layout();
  }
  function resetAllFilters() {
    pg.query = '';
    var search = document.getElementById('side-search');
    if (search) search.value = '';
    pg.filters.agents = [];
    pg.filters.projects = [];
    pg.filters.interfaces = [];
    pg.openMenu = '';
    syncFilterMirrors();
    saveFilter('');
    paintFilter();
    if (latest && latest.view) drawNote(chipEntries(latest.view));
    layout();
    // A line about the search's notes goes with the search (#2467).
    showSearchFailed(searchFailed);
  }
  var filterUi = null;
  var hudFilterOpen = false;
  function syncHudFilter() {
    var bar = filterUi ? filterUi.bar : document.getElementById('filter-bar');
    var btn = document.getElementById('hud-filter-btn');
    var active = hasActiveFilters() || Boolean(pg.openMenu);
    var shown = hudFilterOpen || active;
    if (bar) bar.setAttribute('data-hud-idle', shown ? '0' : '1');
    if (btn) {
      btn.setAttribute('aria-expanded', String(shown));
      btn.setAttribute('data-active', active ? '1' : '0');
    }
  }
  function ensureFilterBar() {
    var bar = document.getElementById('filter-bar');
    if (!bar) return null;
    if (filterUi && filterUi.bar === bar) return filterUi;
    var groups = Object.create(null);
    [
      { kind: 'agent', filterKey: 'agents', labelKey: 'pgFilterAgent' },
      { kind: 'project', filterKey: 'projects', labelKey: 'pgFilterProject' },
      { kind: 'interface', filterKey: 'interfaces', labelKey: 'pgFilterInterface' },
    ].forEach(function (spec) {
      var wrap = el('div', 'f-group');
      wrap.setAttribute('data-filter-kind', spec.kind);
      var chip = navButton(w(spec.labelKey), function () {
        pg.openMenu = pg.openMenu === spec.kind ? '' : spec.kind;
        paintFilterMenus();
      });
      chip.className = 'f-chip';
      chip.setAttribute('aria-haspopup', 'menu');
      chip.setAttribute('aria-expanded', 'false');
      var menu = el('div', 'f-menu');
      menu.setAttribute('role', 'menu');
      menu.hidden = true;
      add(wrap, chip, menu);
      add(bar, wrap);
      groups[spec.kind] = { kind: spec.kind, filterKey: spec.filterKey, labelKey: spec.labelKey, wrap: wrap, chip: chip, menu: menu, opts: Object.create(null) };
    });
    var clearBtn = navButton(w('pgFilterClear'), function () { resetAllFilters(); });
    clearBtn.id = 'filter-clear';
    clearBtn.className = 'quiet';
    clearBtn.hidden = true;
    add(bar, clearBtn);
    filterUi = { bar: bar, groups: groups, clearBtn: clearBtn };
    syncHudFilter();
    return filterUi;
  }
  function paintFilterMenus() {
    if (!filterUi) return;
    Object.keys(filterUi.groups).forEach(function (kind) {
      var g = filterUi.groups[kind];
      var isOpen = pg.openMenu === kind;
      g.menu.hidden = !isOpen;
      g.chip.setAttribute('aria-expanded', String(isOpen));
    });
    syncHudFilter();
  }
  function drawFilterBar(tokens) {
    var ui = ensureFilterBar();
    if (!ui) return;
    var agentCounts = Object.create(null);
    var projectCounts = Object.create(null);
    var ifaceCounts = Object.create(null);
    pg.ids.forEach(function (id) { agentCounts[id] = 0; });
    ifaceCounts.cli = 0;
    ifaceCounts.app = 0;
    pg.lis.forEach(function (one) {
      if (!matchesTokens(one.hay, tokens)) return;
      if (matchesProject(one.project) && matchesInterface(one.iface)) agentCounts[one.id] = (agentCounts[one.id] || 0) + 1;
      if (one.project && matchesAgent(one.id) && matchesInterface(one.iface)) projectCounts[one.project] = (projectCounts[one.project] || 0) + 1;
      if (one.iface && matchesAgent(one.id) && matchesProject(one.project)) ifaceCounts[one.iface] = (ifaceCounts[one.iface] || 0) + 1;
    });
    pg.filters.projects.forEach(function (name) {
      if (!(name in projectCounts)) projectCounts[name] = 0;
    });
    var agentOpts = Object.keys(agentCounts).filter(function (id) { return agentCounts[id] > 0 || pg.filters.agents.indexOf(id) !== -1 || pg.ids.indexOf(id) !== -1; }).map(function (id) {
      return { value: id, label: nameOf(id), count: agentCounts[id] || 0 };
    });
    var projectOpts = Object.keys(projectCounts).sort().map(function (name) {
      return { value: name, label: name, count: projectCounts[name] || 0 };
    });
    var ifaceOpts = [
      { value: 'cli', label: w('pgInterfaceCli'), count: ifaceCounts.cli || 0 },
      { value: 'app', label: w('pgInterfaceApp'), count: ifaceCounts.app || 0 },
    ];
    [
      { group: ui.groups.agent, options: agentOpts },
      { group: ui.groups.project, options: projectOpts },
      { group: ui.groups.interface, options: ifaceOpts },
    ].forEach(function (spec) {
      var g = spec.group;
      var selected = pg.filters[g.filterKey];
      setText(g.chip, selected.length ? w(g.labelKey) + ' · ' + selected.length : w(g.labelKey));
      g.chip.setAttribute('data-active', selected.length ? '1' : '0');
      var wanted = [];
      spec.options.forEach(function (opt) {
        var btn = g.opts[opt.value];
        if (!btn) {
          btn = g.opts[opt.value] = navButton('', (function (filterKey, value) {
            return function () { toggleFilterValue(filterKey, value); };
          })(g.filterKey, opt.value));
          btn.className = 'f-opt';
          btn.setAttribute('role', 'menuitemcheckbox');
          add(btn, el('span', 'f-opt-lbl'), el('span', 'f-opt-n'));
        }
        var checked = selected.indexOf(opt.value) !== -1;
        btn.setAttribute('aria-checked', String(checked));
        setText(btn.childNodes[0], opt.label);
        setText(btn.childNodes[1], opt.count);
        wanted.push(btn);
      });
      Object.keys(g.opts).forEach(function (value) {
        if (wanted.indexOf(g.opts[value]) === -1) { g.opts[value].remove(); delete g.opts[value]; }
      });
      wanted.forEach(function (node, index) {
        if (g.menu.childNodes[index] !== node) g.menu.insertBefore(node, g.menu.childNodes[index] || null);
      });
    });
    ui.clearBtn.hidden = !hasActiveFilters();
    paintFilterMenus();
  }
  function chipEntries(view) {
    var entries = [];
    pg.ids.forEach(function (id) {
      var group = view.agents.filter(function (one) { return one.agent === id; })[0];
      if (group) entries.push({ id: id, name: agentName(id), unreadable: group.isUnreadable });
    });
    return entries;
  }
  // What the filter shows: rows, cards and shelves of that agent only; the rest closes up. Counts, empty
  // lines and headings follow what is left, so every number on the page agrees with what is shown.
  function layout() {
    var count = { cards: 0, shown: 0, older: 0, waitingOthers: 0, working: 0, others: 0, stopped: 0, done: 0 };
    var waiting = Object.create(null);
    var olderAnswered = 0;
    var projects = [];
    var byProject = Object.create(null);
    var allProjects = Object.create(null);
    var tokens = queryTokens();
    var isFiltered = hasActiveFilters();
    pg.lis.forEach(function (one) {
      // A row that waits for its shelf's load has no data of its own yet, so it is neither a match nor a non-match: its
      // shelf's place on the board is decided below from what the person already saw, never from an old copy (#2291).
      // Under a search, so does a row of a shelf that has no rows yet, unless the answer brought its data: it has no words
      // to match. Once that load has failed the row shows again, so its shelf's retry press is on the board (#2467).
      var isKnown = shelfReady(one.list) || hasOwnData(one);
      var waits = shelfWaits(one) || tokens.length > 0 && !isKnown && !shelfFailed(one.list);
      if (waits) {
        waiting[one.list] = true;
        // With no filter and no search nothing can leave a waiting row out, so its shelf keeps counting it (#2467).
        if (!isFiltered) count[one.list] += 1;
      }
      one.show = !waits && matches(one.id, one.project, one.iface, one.hay, isKnown ? tokens : []);
      if (one.show) {
        // cards: the number that waits for the person leaves out an answer already sent; shown counts every card on the sheet
        if (one.list === 'cards') count.shown += 1;
        if (!(one.list === 'cards' && one.sent)) count[one.list] += 1;
        if (one.list === 'older' && hasOlderAnswer(one.ref)) olderAnswered += 1;
      }
      if (one.project) allProjects[one.project] = true;
      // the sidebar lists every project with something open, and counts it for the agent that is pressed
      if (one.project && !one.sent && (one.list === 'cards' || one.list === 'working' || one.list === 'others' || (one.list === 'waitingOthers' && one.soloWait))) {
        var held = byProject['p:' + one.project];
        if (!held) { held = byProject['p:' + one.project] = { name: one.project, n: 0 }; projects.push(held); }
        if (matchesAgent(one.id)) held.n += 1;
      }
    });
    pg.groups.forEach(paintList);
    fillDrafts();
    var approvalWaiting = approvalsWaiting(latestApprovals);
    var needsCount = count.cards + approvalWaiting;
    setText(pg.nodes.needsCount, needsCount);
    if (pg.nodes.needsCount) pg.nodes.needsTitle.setAttribute('data-needs-count', String(needsCount));
    if (pg.nodes.needsOnWay) {
      var onWay = count.shown - count.cards;
      setText(pg.nodes.needsOnWay, onWay > 0 ? w('boardQueuedCount', onWay) : '');
      pg.nodes.needsOnWay.hidden = onWay <= 0;
    }
    // A folded shelf whose rows all wait for their load (#2291): with no filter it stays, since no filter can leave its rows
    // out; under a search or filter it stays only if it was on the board under the same ones while its rows had their data,
    // so a row's old copy never brings back a shelf the filter hid. While any row the view counts waits, nothing says it is empty.
    var seenKey = filterKey();
    var kept = Object.create(null);
    var pending = false;
    ['older', 'waitingOthers', 'stopped', 'done'].forEach(function (name) {
      // Where the shelf was seen is read from layouts whose rows had their data, so a filter pressed and undone while its
      // rows wait does not lose a place the person saw it (#2467).
      // A shelf the view leaves off the board is not seen there, so the view adds nothing to where it was seen (#2412).
      var inView = pg.view !== 'working' && (pg.view !== 'needs' || name === 'older' || name === 'waitingOthers');
      var seen = shelfSeen[name];
      if (waiting[name] !== true) {
        var revision = shelfRevision(name) || '';
        if (!seen || seen.revision !== revision) seen = shelfSeen[name] = { revision: revision, keys: Object.create(null) };
        if (count[name] > 0 && inView) seen.keys[seenKey] = true;
        else if (inView) delete seen.keys[seenKey];
      }
      kept[name] = count[name] === 0 && waiting[name] === true && (!isFiltered || !!seen && seen.keys[seenKey] === true);
      // A search says nothing matches only once every shelf it covers has answered (#2467). A shelf whose load failed has
      // answered: its rows will not come until it changes or is retried (#2412).
      if ((waiting[name] === true && !shelfFailed(name) || tokens.length > 0 && shelfLoading(name)) && inView) pending = true;
    });
    // Nor while the whole notes it reads are on their way (#2467).
    if (tokens.length > 0 && searchLoad) pending = true;
    // A filter that hides every question must not read as "nothing needs you" while some wait elsewhere (#1144).
    var scope = pg.filters.agents.length
      ? pg.filters.agents.map(nameOf).join(', ')
      : pg.filters.projects.length
        ? pg.filters.projects.join(', ')
        : pg.filters.interfaces.map(function (v) { return w(v === 'app' ? 'pgInterfaceApp' : 'pgInterfaceCli'); }).join(', ');
    var elsewhere = isFiltered ? Math.max(0, (pg.waitingNow || 0) - count.cards) : 0;
    var searchOnly = pg.query.trim() && !scope;
    var hasNeedsMatch = count.shown + count.older + count.waitingOthers > 0;
    var hasBoardMatch = hasNeedsMatch || count.working + count.others + count.stopped + count.done > 0;
    var hasViewMatch = pg.view === 'needs' ? hasNeedsMatch : pg.view === 'working' ? count.working > 0 : hasBoardMatch;
    var filterIsEmpty = isFiltered && !hasViewMatch && !pending;
    var emptyText = filterIsEmpty ? (searchOnly ? w('pgSearchEmpty', pg.query.trim()) : w('pgNoOthersFor', scope)) : '';
    var showNeedsEmpty = pg.view !== 'working' && !!pg.nodes.needsEmpty;
    var showFilterEmpty = filterIsEmpty && !showNeedsEmpty;
    setText(pg.nodes.filterText, showFilterEmpty ? emptyText : '');
    reveal(pg.nodes.filterEmpty, showFilterEmpty);
    pg.nodes.filterClear = clearFilters(pg.nodes.filterEmpty, pg.nodes.filterClear, showFilterEmpty);
    var needsText = elsewhere > 0 ? w('pgNoQuestionsElsewhere', scope, elsewhere) : w('pgNoQuestions', scope);
    var withScopeHint = !searchOnly && elsewhere > 0;
    // A filter that leaves no current question keeps its scoped empty line, also when an older one matches (#1144);
    // a search alone names no scope, so it says nothing while something matches.
    var needsIsEmpty = showNeedsEmpty && (isFiltered ? filterIsEmpty || count.shown === 0 && !searchOnly : count.shown === 0 && !approvalsWaiting(latestApprovals));
    setText(pg.nodes.needsText, !needsIsEmpty ? '' : !isFiltered ? w('pgNothing') : filterIsEmpty ? emptyText : needsText);
    setText(pg.nodes.needsSub, !needsIsEmpty ? '' : !isFiltered ? w('pgNothingHint') : filterIsEmpty && withScopeHint ? needsText : '');
    reveal(pg.nodes.needsEmpty, needsIsEmpty);
    pg.nodes.needsClear = clearFilters(pg.nodes.needsEmpty, pg.nodes.needsClear, isFiltered && needsIsEmpty);
    // The tab title counts what the page shows, so a filter that hides questions is not a count the page lacks.
    var waitingShown = isFiltered ? needsCount : pg.waitingNow;
    document.title = waitingShown ? w('pgTabTitle', waitingShown) : 'Agent Board';
    frontTitle();
    if (pg.model && pg.model.view) setText(pg.nodes.workingEmpty, quietLine(pg.model.view.quiet, pg.model.view.now));
    reveal(pg.nodes.workingEmpty, count.working === 0 && !isFiltered);
    // A handed-over answer leaves the count of waiting questions, and its receipt stays in the fold (#1137).
    if (pg.nodes.olderToggle) {
      var waitingOlder = count.older - olderAnswered;
      setText(pg.nodes.olderToggle, !olderAnswered ? w('groupOlderCount', waitingOlder) : waitingOlder ? plural('pgOlder', count.older - olderAnswered) : plural('pgOlderAnswered', olderAnswered));
    }
    reveal(pg.nodes.olderBlock, count.older > 0 || kept.older === true);
    if (pg.nodes.waitingOthersToggle) setText(pg.nodes.waitingOthersToggle, w('groupWaitOthersCount', count.waitingOthers));
    reveal(pg.nodes.waitingOthersBlock, count.waitingOthers > 0 || kept.waitingOthers === true);
    Object.keys(pg.nodes.counts).forEach(function (name) { setText(pg.nodes.counts[name], name === 'done' ? w('pgDoneWeek', count.done) : count[name]); });
    pg.sections.forEach(function (section) {
      reveal(section.block, count[section.list] > 0 || kept[section.list] === true || section.list === 'working' && !isFiltered);
    });
    drawSide(Object.assign({}, count, { cards: needsCount }), projects, allProjects);
    drawFilterBar(tokens);
    paintPulse(count);
  }
  // #1023: the first line. A count for each view, the same counts as the sidebar's, each one press from its list,
  // and the board's freshness, which refreshes on a press. Built once; each layout only sets its numbers.
  var pulse = null;
  var pulseCount = null;
  function pulseIcon(name) {
    var tpl = document.getElementById('pulse-' + name + '-icon');
    return tpl && tpl.content && tpl.content.firstChild ? tpl.content.firstChild.cloneNode(true) : null;
  }
  function pulseButton(cls, icon, onPress) {
    var node = navButton('', onPress);
    node.className = cls;
    var mark = icon ? pulseIcon(icon) : null;
    if (mark) node.appendChild(mark);
    node.numberNode = el('span', 'p-n');
    node.appendChild(node.numberNode);
    return node;
  }
  function jumpShelf(name) {
    opened['shelf:' + name] = true;
    setView('all');
    var node = pg.nodes.counts && pg.nodes.counts[name];
    while (node && !hasClass(node, 'shelf')) node = node.parentNode;
    if (node && typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'start', behavior: moving() ? 'smooth' : 'auto' });
  }
  function ensurePulse() {
    var bar = document.getElementById('pulse');
    if (!bar) return null;
    if (pulse && pulse.bar === bar) return pulse;
    pulse = { bar: bar };
    pulse.needs = pulseButton('p-need', '', function () { setView('needs'); });
    pulse.needs.id = 'jump-needs';
    pulse.run = pulseButton('p-pill', 'run', function () { setView('working'); });
    pulse.run.id = 'jump-run';
    // The count holds idle and stopped rows, so the press opens both shelves in All.
    pulse.stop = pulseButton('p-pill', 'stop', function () {
      opened['shelf:others'] = true;
      jumpShelf('stopped');
    });
    pulse.stop.id = 'jump-stop';
    pulse.done = pulseButton('p-pill', 'done', function () { jumpShelf('done'); });
    pulse.done.id = 'jump-done';
    pulse.sync = navButton('', function () {
      toggleClass(pulse.sync, 'is-spin', true);
      setTimeout(function () { toggleClass(pulse.sync, 'is-spin', false); }, 400);
      refresh(true);
    });
    pulse.sync.id = 'sync';
    pulse.sync.className = 'sync-btn';
    pulse.syncIcon = null;
    pulse.syncText = el('span', '');
    add(bar, pulse.needs, pulse.run, pulse.stop, pulse.done, add(pulse.sync, pulse.syncText));
    return pulse;
  }
  function setPill(node, n, label) {
    setText(node.numberNode, n);
    if (node.getAttribute('aria-label') !== label) { node.setAttribute('aria-label', label); node.setAttribute('title', label); }
  }
  function paintPulse(count) {
    var ui = ensurePulse();
    if (count) pulseCount = count;
    count = pulseCount;
    if (!ui || !count) return;
    setPill(ui.needs, count.cards, w('pgPulseNeeds', count.cards));
    ui.needs.hidden = pg.view === 'needs' || count.cards === 0;
    setPill(ui.run, count.working, w('pgPulseWorking', count.working));
    ui.run.setAttribute('aria-pressed', String(pg.view === 'working'));
    var others = count.others + count.stopped;
    setPill(ui.stop, others, w('pgOthers') + ' ' + others);
    setPill(ui.done, count.done, w('pgPulseDone', count.done));
    paintFresh();
  }
  // Seconds and minutes as 12s, 2m: the short form the stale pill uses in every language.
  function shortAge(ms) {
    if (ms < 60000) return Math.floor(ms / 1000) + 's';
    if (ms < 3600000) return Math.floor(ms / 60000) + 'm';
    return Math.floor(ms / 3600000) + 'h';
  }
  var wasStale = false;
  function paintFresh() {
    var ui = pulse;
    var age = Math.max(0, Date.now() - lastGood);
    var stale = isStale();
    toggleClass(board, 'stale', stale);
    if (stale !== wasStale) { wasStale = stale; paintLight(); }
    if (!ui) return;
    var when = age < 60000 ? w('justNow') : w('minutesAgo', Math.floor(age / 60000));
    var label = stale ? w('pgStaleShort', shortAge(age)) : when;
    var hint = stale ? w('pgStaleHint', shortAge(age)) : w('pgSyncHint', when);
    toggleClass(ui.sync, 'is-stale', stale);
    var icon = stale ? 'warn' : 'sync';
    if (!ui.syncIcon || ui.syncIcon.kind !== icon) {
      var mark = pulseIcon(icon);
      if (ui.syncIcon && ui.syncIcon.node) ui.syncIcon.node.remove();
      if (mark) ui.sync.insertBefore(mark, ui.syncText);
      ui.syncIcon = { kind: icon, node: mark };
    }
    setText(ui.syncText, label);
    if (ui.sync.getAttribute('aria-label') !== hint) { ui.sync.setAttribute('aria-label', hint); ui.sync.setAttribute('title', hint); }
  }
  function heardFromBoard() {
    isReadFailing = false;
    lastGood = Date.now();
    paintFresh();
  }
  // The sidebar's numbers come from the same counts as the headings, so every number on the page agrees.
  function drawSide(count, projects, allProjects) {
    var shown = { needs: count.cards, working: count.working };
    // Each view's mark is coloured, and named for screen readers, only while it counts something (#2270).
    Object.keys(shown).forEach(function (name) {
      ['count-', 'tab-count-'].forEach(function (prefix) { setText(document.getElementById(prefix + name), shown[name] > 0 ? shown[name] : ''); });
      ['side-mark-', 'tab-mark-'].forEach(function (prefix) {
        var mark = document.getElementById(prefix + name);
        if (!mark) return;
        mark.setAttribute('data-on', shown[name] > 0 ? '1' : '0');
        mark.setAttribute('aria-hidden', String(!(shown[name] > 0)));
      });
    });
    var group = document.getElementById('side-project-group');
    var list = document.getElementById('side-projects');
    if (!list) return;
    if (pg.filters.projects.length) {
      var validProjects = allProjects || Object.create(null);
      pg.filters.projects = pg.filters.projects.filter(function (name) { return !!validProjects[name] || projects.some(function (one) { return one.name === name; }); });
      syncFilterMirrors();
    }
    projects.sort(function (a, b) { return a.name < b.name ? -1 : a.name > b.name ? 1 : 0; });
    var wanted = projects.map(function (one) {
      var held = pg.projectNodes['p:' + one.name];
      if (!held) {
        var node = navButton('', function () { setProject(one.name); });
        node.className = 's-item s-project';
        node.setAttribute('data-project', one.name);
        node.setAttribute('title', one.name);
        held = pg.projectNodes['p:' + one.name] = { node: node, name: el('span', 's-txt', one.name), n: el('span', 's-n') };
        add(node, held.name, held.n);
      }
      setText(held.n, one.n > 0 ? one.n : '');
      held.node.setAttribute('aria-pressed', String(pg.filters.projects.indexOf(one.name) !== -1));
      return held.node;
    });
    Object.keys(pg.projectNodes).forEach(function (key) {
      if (wanted.indexOf(pg.projectNodes[key].node) === -1) { pg.projectNodes[key].node.remove(); delete pg.projectNodes[key]; }
    });
    wanted.forEach(function (node, index) { if (list.childNodes[index] !== node) list.insertBefore(node, list.childNodes[index] || null); });
    if (group) group.hidden = wanted.length === 0;
  }
  // Next to an empty list while a filter is on: a filter kept from an earlier visit is plain to see and one press clears it (#809).
  // It exists only while a filter is on, so an unfiltered page offers the same buttons as before.
  function clearFilters(holder, node, isFiltered) {
    if (!holder) return null;
    // The holder is fx's wrap: wrap > fx-in > the empty box the button goes in.
    var box = holder.firstChild && holder.firstChild.firstChild || holder;
    if (!isFiltered) {
      if (node) node.remove();
      return null;
    }
    if (node) return node;
    // Local, so it works without the server, but not a navigation button: those are the sheet's own See all and Show all.
    var made = button(w('clearFilters'), function () {
      resetAllFilters();
    }, 'btn', true, true);
    add(box, made);
    return made;
  }
  function setProject(name) {
    pg.filters.projects = !name || (pg.filters.projects.length === 1 && pg.filters.projects[0] === name) ? [] : [name];
    syncFilterMirrors();
    layout();
    // A pick made in the drawer applies at once and closes it.
    if (drawerOpen) setDrawer(false);
  }
  // A view leaves the agent and project filters as they were (#809).
  var VIEWS = ['needs', 'working', 'all'];
  function enter(node) {
    if (!node || !moving()) return;
    toggleClass(node, 'enter', false);
    node.offsetWidth;
    toggleClass(node, 'enter', true);
    node.addEventListener('animationend', function () { toggleClass(node, 'enter', false); }, { once: true });
  }
  function setView(name) {
    pg.view = name;
    var shell = document.getElementById('shell');
    shell.setAttribute('data-view', name);
    VIEWS.forEach(function (one) {
      var selected = one === name;
      document.getElementById('view-' + one).setAttribute('aria-pressed', String(selected));
      var tab = document.getElementById('tab-' + one);
      tab.setAttribute('aria-selected', String(selected));
      tab.setAttribute('tabindex', selected ? '0' : '-1');
    });
    if (isPhoneDetail()) board.setAttribute('aria-labelledby', 'tab-' + name);
    setText(document.getElementById('view-title'), w(name === 'needs' ? 'pgNeeds' : name === 'working' ? 'pgViewWorking' : 'pgViewAll'));
    if (pg.model) draw(pg.model);
    enter(board);
    if (typeof window.scrollTo === 'function') window.scrollTo(0, 0);
    // A pick made in the drawer applies at once and closes it.
    if (drawerOpen) setDrawer(false);
  }
  // The sidebar folds to a rail of icons at any width from 560px up; the pick is kept. Below 800px it starts folded.
  // The footer (version link, theme, Close the board) lives at the foot of the full sidebar, and under the work otherwise.
  function savedSide() {
    var kept = '';
    try { kept = localStorage.getItem('agent-board.side') || ''; } catch (e) {}
    return kept === 'rail' || kept === 'full' ? kept : '';
  }
  var sidePick = savedSide();
  // A narrow window has no sidebar on the page, so the same aside opens as a drawer over the work: the shell
  // says it is open, the backdrop covers the rest, and the page behind does not scroll. Focus moves into the
  // drawer when it opens and back to its button when it closes; Tab stays inside while it is open.
  var drawerOpen = false;
  function focusablesIn(node, list) {
    if (!node || !node.childNodes) return list;
    node.childNodes.forEach(function (child) {
      if (child.tagName === 'BUTTON' || (child.tagName === 'A' && child.getAttribute && child.getAttribute('href'))) list.push(child);
      focusablesIn(child, list);
    });
    return list;
  }
  function drawerFocusable() {
    var list = [];
    var shell = document.getElementById('shell');
    var isEmpty = shell && shell.getAttribute('data-empty') === '1';
    var close = document.getElementById('drawer-close');
    if (close) list.push(close);
    var search = document.getElementById('side-search');
    if (!isEmpty && search) list.push(search);
    if (!isEmpty) VIEWS.forEach(function (name) { var node = document.getElementById('view-' + name); if (node) list.push(node); });
    var agents = document.getElementById('side-agents');
    if (agents) agents.querySelectorAll('[data-agent]').forEach(function (node) { list.push(node); });
    var projects = document.getElementById('side-projects');
    if (!isEmpty && projects) projects.querySelectorAll('[data-project]').forEach(function (node) { list.push(node); });
    var foot = document.getElementById('pfoot');
    var footHome = document.getElementById('side-foot');
    if (foot && footHome && foot.parentNode === footHome) focusablesIn(foot, list);
    return list.filter(function (node) { return !node.disabled && !(node.closest ? node.closest('[hidden]') : node.hidden); });
  }
  function setDrawer(open, keepFocus) {
    var shell = document.getElementById('shell');
    var side = document.getElementById('side');
    var btn = document.getElementById('drawer-btn');
    if (!shell || !side || !btn) return;
    // A wide window shows the sidebar itself, so there is no drawer to open.
    if (open && typeof window.innerWidth === 'number' && window.innerWidth >= 560) return;
    if (drawerOpen === open) return;
    drawerOpen = open;
    document.body.style.overflow = open ? 'hidden' : '';
    fitSide();
    if (open) {
      var first = drawerFocusable()[0];
      if (first) first.focus({ preventScroll: true });
    } else if (!keepFocus) {
      btn.focus({ preventScroll: true });
    }
  }
  function isFreshAiRef(ref, now) {
    return !(source(ref).isOwn || ref.isOwn) && ref.at > 0 && now - ref.at <= 15 * 60 * 1000;
  }
  function fitSide() {
    var width = window.innerWidth;
    var shell = document.getElementById('shell');
    if (typeof width !== 'number' || !shell) return;
    var hasSide = width >= 560;
    // A wide window shows the sidebar itself, so a drawer left open by a resize closes without taking focus.
    if (hasSide && drawerOpen) { setDrawer(false, true); return; }
    var isRail = hasSide && (sidePick === 'rail' || (sidePick !== 'full' && width < 800));
    shell.setAttribute('data-rail', isRail ? '1' : '');
    shell.setAttribute('data-drawer', drawerOpen ? '1' : '');
    var toggle = document.getElementById('side-toggle');
    var label = w(isRail ? 'pgSideOpen' : 'pgSideFold');
    toggle.setAttribute('aria-expanded', String(!isRail));
    toggle.setAttribute('aria-label', label);
    toggle.setAttribute('title', label);
    var drawerBtn = document.getElementById('drawer-btn');
    if (drawerBtn) drawerBtn.setAttribute('aria-expanded', String(drawerOpen));
    var side = document.getElementById('side');
    if (side) side.inert = shell.getAttribute('data-sheet') === '1' || (!hasSide && !drawerOpen);
    if (isPhoneDetail()) {
      board.setAttribute('role', 'tabpanel');
      board.setAttribute('aria-labelledby', 'tab-' + pg.view);
    } else if (board.getAttribute('role') === 'tabpanel') {
      board.removeAttribute('role');
      board.removeAttribute('aria-labelledby');
    }
    var layoutNow = detailLayout();
    if (layoutNow !== lastDetailLayout) {
      lastDetailLayout = layoutNow;
      if (board) board.querySelectorAll('.card-detail-btn').forEach(function (b) { b.hidden = layoutNow !== 'rail'; });
      if (selectedKey) {
        var selectedItem = railItems[selectedKey];
        var hasPanel = hasDetailPanel(selectedItem);
        if (!hasPanel && selectedItem) {
          var openKey = selectedItem.kind === 'card' ? 'card:' + selectedKey : selectedKey;
          if (!opened[openKey]) {
            opened[openKey] = true;
            railTransferredKey = openKey;
          }
        } else if (hasPanel && railTransferredKey) {
          delete opened[railTransferredKey];
          railTransferredKey = '';
        }
        if (pg.model) draw(pg.model);
      } else if (layoutNow !== 'inline' && railTransferredKey) {
        delete opened[railTransferredKey];
        railTransferredKey = '';
      }
    }
    var foot = document.getElementById('pfoot');
    // The footer lives at the foot of the sidebar when it is shown full, or in the drawer when that is open; otherwise under the work.
    var inSide = (hasSide && !isRail) || (!hasSide && drawerOpen);
    var home = inSide ? document.getElementById('side-foot') : document.querySelector('main');
    if (!foot || !home || foot.parentNode === home) return;
    if (inSide) home.appendChild(foot);
    else home.insertBefore(foot, document.getElementById('note'));
  }
  // While a row is open the list it is in keeps its order, so what is being read does not move; anything new comes first.
  function settle(name, refs) {
    var before = pg.order[name] || [];
    var ordered = refs;
    if (refs.some(function (ref) { return opened[ref.key] === true; })) {
      var place = {};
      before.forEach(function (key, index) { place[key] = index; });
      ordered = refs.map(function (ref, index) { return { ref: ref, index: index }; }).sort(function (a, b) {
        var left = a.ref.key in place ? place[a.ref.key] : -1;
        var right = b.ref.key in place ? place[b.ref.key] : -1;
        return left === right ? a.index - b.index : left - right;
      }).map(function (one) { return one.ref; });
    }
    pg.order[name] = ordered.map(function (ref) { return ref.key; });
    return ordered;
  }
  function entry(ref, list) {
    var one = { ref: ref, id: agentOf(ref), project: projectOf(ref), iface: interfaceOf(ref), hay: searchHaystack(ref), list: list, key: ref.key, sent: list === 'cards' && isSent(ref) };
    pg.lis.push(one);
    return one;
  }
  function listGroup(ul, refs, name, build, options) {
    var group = Object.assign({ ul: ul, entries: refs.map(function (ref) { return entry(ref, name); }), build: build }, options);
    pg.groups.push(group);
    return group;
  }
  // Counts and filters see every entry. The DOM only gets the rows the open list can show.
  function paintList(group) {
    var shown = group.entries.filter(function (one) { return one.show; });
    var limit = group.more && !opened[group.foldKey] ? group.limit : shown.length;
    var extra = group.more && !opened[group.foldKey] ? (group.extra || 0) : 0;
    if (group.more) {
      var rest = Math.max(0, shown.length - limit) + extra;
      setText(group.more, rest ? w(group.moreWord || 'pgOverflow', rest) : '');
      group.more.hidden = rest === 0;
    }
    var isShown = (!group.isOpen || group.isOpen()) && (!group.sec || pg.view === 'all' || pg.view === group.sec);
    var chosen = shown.slice(0, limit);
    if (group.isNewest && shown.length > limit) {
      var newest = new Set(shown.slice().sort(function (a, b) { return byTime(a.ref, b.ref); }).slice(0, limit));
      chosen = shown.filter(function (one) { return newest.has(one); });
    }
    var nodes = isShown ? chosen.map(function (one) {
      if (!one.li) Object.assign(one, group.build(one.ref));
      if (hasClass(one.block, 'gone')) reveal(one.block, true);
      return one.li;
    }) : [];
    var keep = new Set(nodes);
    var leaving = new Set();
    // A filter lets mounted rows fold out and makes them inert at once. A closed shelf still draws no rows.
    if (isShown && moving()) group.entries.forEach(function (one) {
      if (one.show || !one.li || one.li.parentNode !== group.ul) return;
      leaving.add(one.li);
      if (!hasClass(one.block, 'gone')) reveal(one.block, false, function () {
        if (!one.show) one.li.remove();
      });
    });
    Array.from(group.ul.childNodes).forEach(function (node) {
      if (!keep.has(node) && !leaving.has(node)) node.remove();
    });
    var attached = Array.from(group.ul.childNodes).filter(function (node) { return keep.has(node); });
    nodes.forEach(function (node, index) {
      if (attached[index] === node) return;
      if (node.parentNode === group.ul) {
        attached.splice(attached.indexOf(node), 1);
        node.remove();
      }
      group.ul.insertBefore(node, attached[index] || null);
      attached.splice(index, 0, node);
    });
    if (group.heading) reveal(group.heading, shown.length > 0);
    if (hasClass(group.ul, 'rows')) toggleClass(group.ul, 'bare', !nodes.length);
  }
  function layoutFold() {
    keepCopyFocus(function () {
      layout();
      if (lostResults.length) drawLostResults();
    });
  }
  function capButton(foldKey, redraw) {
    var more = navButton('', function () {
      opened[foldKey] = true;
      if (redraw) draw(pg.model);
      else layout();
    });
    more.className = 'link list-more';
    return more;
  }
  function cardItem(ref, isOlder) {
    var li = el('li');
    li.setAttribute('data-k', ref.key);
    var block = add(el('div', 'fx'), add(el('div', 'fx-in'), buildCard(ref, isOlder)));
    add(li, block);
    if (!isOlder) pg.cardNodes[ref.key] = li;
    return { li: li, block: block };
  }
  function cardShelf(refs, name, isOlder, extra) {
    if (!refs.length && !extra) return null;
    var key = 'shelf:' + name;
    var list = el('ul', 'cards');
    var wrap = el('div', opened[key] ? 'open' : '');
    var fold = el('div', 'fold');
    var toggle = navButton('', function () {
      opened[key] = !opened[key];
      toggleClass(wrap, 'open', opened[key]);
      toggle.setAttribute('aria-expanded', String(opened[key]));
      fold.inert = !opened[key];
      if (opened[key]) loadShelf(name, true);
      layoutFold();
    });
    toggle.className = 'link';
    toggle.setAttribute('data-shelf', name);
    toggle.setAttribute('aria-expanded', String(opened[key] === true));
    var isOpen = function () { return opened[key] === true; };
    listGroup(list, refs, name, function (ref) { return cardItem(ref, isOlder && ref.isAnswerableEarlier !== true); }, { sec: 'needs', isOpen: function () { return isOpen() && shelfReady(name); } });
    pg.nodes[name + 'Toggle'] = toggle;
    fold.inert = !isOpen();
    var block = fx(add(wrap, add(el('div', 'older-line'), toggle), add(fold, add(el('div', 'fold-in'), shelfStatus(name), list, extra))));
    pg.nodes[name + 'Block'] = block;
    return block;
  }
  function sectionHead(title, name) {
    var count = el('span', 'count');
    pg.nodes.counts[name] = count;
    var heading = el('h2', '', title);
    if (name === 'working') heading.setAttribute('title', w('pgWorkingHint'));
    return add(el('div', 'sec-head'), heading, count);
  }
  function needsSection(view) {
    var wrap = el('section', 'needs-wrap');
    wrap.id = 'needs';
    wrap.setAttribute('data-sec', 'needs');
    var needsTitle = el('h2', '', w('pgNeeds'));
    var total = el('span', 'count', String(Math.max(0, view.needs.n - pg.sentTotal)));
    // A question whose answer is on its way leaves the count (#1296); the heading row says how many, in the status
    // line's words, so a 0 does not read as the question gone (#1579).
    var onWay = el('span', 'on-way', pg.sentTotal ? w('boardQueuedCount', pg.sentTotal) : '');
    onWay.hidden = !pg.sentTotal;
    needsTitle.setAttribute('data-needs-count', String(Math.max(0, view.needs.n - pg.sentTotal)));
    pg.nodes.needsCount = total;
    pg.nodes.needsOnWay = onWay;
    pg.nodes.needsTitle = needsTitle;
    var sheet = el('div', 'sheet');
    var list = el('ul', 'cards');
    pg.cardList = list;
    pg.cardNodes = {};
    var more = capButton('needs:all', true);
    var current = view.needs.cards.filter(function (ref) { return !isSent(ref); });
    listGroup(list, settle('cards', current), 'cards', cardItem, {
      sec: 'needs', foldKey: 'needs:all', more: more, moreWord: 'groupMore', limit: Math.max(0, ${NEEDS_SHOWN} - pg.approvalCount), extra: Math.max(0, pg.approvalCount - ${NEEDS_SHOWN}),
    });
    pg.nodes.needsText = el('p', '');
    pg.nodes.needsSub = el('p', 'sub');
    pg.nodes.needsEmpty = fx(add(el('div', 'empty'), pg.nodes.needsText, pg.nodes.needsSub));
    add(sheet, list, more, pg.nodes.needsEmpty);
    var handled = view.needs.cards.filter(isSent);
    if (handled.length) {
      var receipts = el('ul', 'cards');
      listGroup(receipts, handled, 'cards', cardItem, { sec: 'needs' });
      add(sheet, receipts);
    }
    var foot = el('div', 'sheet-foot');
    var soloWaitKeys = Object.create(null);
    var waitOpenRows = [];
    ((view.all && view.all.open) || []).forEach(function (ref) {
      if (ref.key.indexOf('waiting:') === 0 && ref.sourceKey) soloWaitKeys[ref.sourceKey] = true;
      else if (ref.waitsOnOthers) waitOpenRows.push(ref);
    });
    var matchesWaitRow = function (askRef, rowRef) {
      if ((askRef.agent || '') !== (rowRef.agent || '')) return false;
      if (askRef.waitMatch && rowRef.waitMatch) return askRef.waitMatch[0] === rowRef.waitMatch[0] && (!askRef.waitMatch[1] || !rowRef.waitMatch[1] || askRef.waitMatch[1] === rowRef.waitMatch[1]);
      var askSrc = source(askRef);
      var rowSrc = source(rowRef);
      if (askSrc.project !== rowSrc.project || askSrc.task !== rowSrc.title) return false;
      var askSess = askSrc.session || askSrc.sessionId || '';
      var rowSess = rowSrc.session || rowSrc.sessionId || '';
      return !askSess || !rowSess || askSess === rowSess;
    };
    var waits = view.needs.waitingOthers || [];
    add(foot, cardShelf(settle('waitingOthers', waits), 'waitingOthers', false));
    pg.lis.filter(function (one) { return one.list === 'waitingOthers'; }).forEach(function (one) {
      var ref = one.ref;
      if (soloWaitKeys[ref.key]) one.soloWait = true;
      else {
        var index = waitOpenRows.findIndex(function (row) { return matchesWaitRow(ref, row); });
        if (index >= 0) {
          one.soloWait = true;
          waitOpenRows.splice(index, 1);
        }
      }
    });
    add(foot, cardShelf(view.needs.older, 'older', true));
    add(sheet, foot);
    add(wrap, add(el('div', 'sec-head'), needsTitle, total, onWay), sheet);
    return wrap;
  }
  function workingSection(view, workingKeys) {
    var refs = settle('working', view.working.slice());
    refs.forEach(function (ref) { workingKeys[ref.key] = true; });
    var sec = el('section', 'sec');
    sec.id = 'working-now';
    var list = el('ul', 'rows');
    var more = capButton('working:all', false);
    listGroup(list, refs, 'working', function (ref) { return buildRow(ref, 'working', true); }, {
      sec: 'working', limit: 5, more: more, foldKey: 'working:all',
    });
    pg.nodes.workingEmpty = fx(el('p', '', w('pgNoWorking')));
    add(sec, sectionHead(w('pgWorking'), 'working'), list, more, pg.nodes.workingEmpty);
    return sec;
  }
  function othersSection(view, workingKeys) {
    var refs = settle('others', view.all.open.filter(function (ref) {
      return !workingKeys[ref.key] && !ref.waitsOnOthers;
    }).sort(byTime));
    return shelf('others', w('pgOthers'), refs, 'others', null, true);
  }
  function shelf(name, title, refs, section, extra, byProject) {
    if (!refs.length && !extra) return null;
    var key = 'shelf:' + name;
    var isOpen = function () { return opened[key] === true; };
    var box = el('section', 'shelf' + (isOpen() ? ' open' : ''));
    var count = el('span', 'count');
    pg.nodes.counts[name] = count;
    var fold = el('div', 'fold');
    fold.inert = !isOpen();
    var setOpen = function (now) {
      opened[key] = now;
      toggleClass(box, 'open', now);
      head.setAttribute('aria-expanded', String(now));
      fold.inert = !now;
      if (now) loadShelf(name, true);
      layoutFold();
    };
    var head = navButton('', function () { setOpen(!isOpen()); });
    pg.openShelf[name] = setOpen;
    head.className = 'shelf-head';
    head.setAttribute('data-shelf', name);
    head.setAttribute('aria-expanded', String(isOpen()));
    add(head, el('span', 'chev'), el('span', '', title), count);
    head.firstChild.setAttribute('aria-hidden', 'true');
    var body = add(el('div', 'fold-in'), shelfStatus(name));
    var groups = new Map();
    refs.forEach(function (ref) {
      var project = byProject ? clean(ref.repo || source(ref).project || '') : '';
      if (!groups.has(project)) groups.set(project, []);
      groups.get(project).push(ref);
    });
    groups.forEach(function (rows, project) {
      var list = el('ul', 'rows');
      var heading = project ? fx(el('p', 'proj', project)) : null;
      var options = { sec: 'all', isOpen: function () { return isOpen() && shelfReady(name); }, heading: heading };
      if (byProject && rows.length > ${PROJECT_SHOWN}) {
        options.foldKey = 'more:project:' + project;
        options.more = capButton(options.foldKey, false);
        options.moreWord = 'groupMore';
        options.limit = ${PROJECT_SHOWN};
        options.isNewest = true;
      }
      listGroup(list, rows, name, function (ref) { return buildRow(ref, section, !byProject); }, options);
      add(body, heading, list, options.more);
    });
    add(box, head, add(fold, add(body, extra)));
    return box;
  }
  function doneExtra() {
    var wrap = el('div', 'done-acts');
    // Made as a view button: archiveShown begins the press itself, so a press it refuses while one is in flight changes nothing.
    var archiveBtn = button('', archiveShown, 'icon-btn done-archive-btn', false, true);
    archiveBtn.setAttribute('aria-label', w('archiveNow'));
    archiveBtn.setAttribute('title', w('archiveNow'));
    var archiveSvg = cloneIcon('archive-icon');
    if (archiveSvg) archiveBtn.appendChild(archiveSvg);
    archiveBtn.appendChild(el('span', 'sr-lbl', w('archiveNow')));
    add(wrap, archiveBtn);
    resultSlot(wrap, 'recent', '', w('pgDone'));
    return wrap;
  }
  function hasActiveRestore(unhideKey) {
    return Object.keys(results).some(function (key) {
      var result = results[key];
      return result && result.unhideKey === unhideKey && !resultSlots[key] && (result.pending || result.tone === 'alert' || result.tone === 'done');
    });
  }
  function hiddenShelf(model) {
    var items = model.hidden || [];
    if (!items.length) return null;
    var box = el('section', 'shelf' + (opened['shelf:hidden'] ? ' open' : ''));
    box.setAttribute('data-sec', 'needs');
    var fold = el('div', 'fold');
    fold.inert = opened['shelf:hidden'] !== true;
    var head = navButton('', function () {
      var now = !hasClass(box, 'open');
      toggleClass(box, 'open', now);
      head.setAttribute('aria-expanded', String(now));
      fold.inert = !now;
      opened['shelf:hidden'] = now;
    });
    head.className = 'shelf-head';
    head.setAttribute('aria-expanded', String(opened['shelf:hidden'] === true));
    add(head, el('span', 'chev'), el('span', '', w('hiddenCount', items.length)));
    head.firstChild.setAttribute('aria-hidden', 'true');
    var body = el('div', 'shelf-body');
    items.forEach(function (one) {
      var item = el('div', 'hid');
      var hidAgent = one.isOwn && !one.agent ? '' : (one.agent || 'claude');
      var hidMark = agentMark(hidAgent, hidAgent ? agentName(hidAgent) : '');
      hidMark.className += ' ag-sm';
      var line = [one.project, one.task].filter(Boolean).join(' › ');
      add(item, add(el('div', 'c-meta'), hidMark, line ? el('span', '', line) : null), el('p', 'q', one.text));
      if (!hasActiveRestore(one.key)) add(item, add(el('div', 'acts'), button(w('showAgain'), function () { act(one.key, 'unhide'); })));
      resultSlot(item, one.key, one.text, one.task);
      add(body, item);
    });
    add(box, head, add(fold, add(el('div', 'fold-in'), body)));
    return box;
  }
  // The Done icon archives the rows the section shows under the project, agent and search now on (#2499), and offers Undo.
  var ARCHIVE_WAIT_MS = 30000;
  var isArchivingShown = false;
  function archiveShown() {
    // One request per press while one is in flight: a second press would find the rows gone, and its answer would replace the
    // first answer's Undo (#2552).
    if (isArchivingShown) return;
    beginPress();
    var rows = [];
    pg.lis.forEach(function (one) {
      var row = one.list === 'done' && one.show ? source(one.ref) : null;
      if (row && row.canArchive && row.fp) rows.push({ key: row.key || one.ref.key, fp: row.fp });
    });
    if (!rows.length) { say(w('archiveGone'), 'alert', 'recent'); return; }
    say(w('pressPending'), '', 'recent');
    isArchivingShown = true;
    // Any later press (another archive, Undo, a row's button) advances pressSeq and may replace the board's one Undo.
    var press = pressSeq;
    // A request that never answers must not lock the icon for the life of the page: after ARCHIVE_WAIT_MS the page stops waiting,
    // frees the icon and says so; the rows may still have been archived, so it also reads the board again (#2552).
    var isTimedOut = false;
    var timer = setTimeout(function archiveTimedOut() {
      isTimedOut = true;
      isArchivingShown = false;
      say(w('archiveNoAnswer'), 'alert', 'recent');
      refresh();
    }, ARCHIVE_WAIT_MS);
    // The request is not cancelled: an answer that comes after the page stopped waiting still archived the rows, so when it
    // succeeded and no press of any kind was made since, its note and Undo are shown (#2552). A press made since may have
    // replaced the board's Undo, so a late answer after one is not shown at all, and an answer in time after one shows its
    // note without the Undo, as a row's archive does.
    call('/api/archive-shown', { rows: rows }).then(function (data) {
      clearTimeout(timer);
      if (isTimedOut && (press !== pressSeq || !data.ok)) return;
      isArchivingShown = false;
      var offer = press === pressSeq && data.ok && data.canUndo && data.undoToken;
      say(data.note || w(data.ok ? 'pressDone' : 'pressFailed'), data.ok ? 'done' : 'alert', 'recent', undefined, undefined, undefined, offer ? 'recent' : undefined, offer ? data.undoToken : undefined);
      refresh();
    }, function () {
      clearTimeout(timer);
      if (isTimedOut) return;
      isArchivingShown = false;
      say(w('serveOffline'), 'alert', 'recent');
      unreachable();
    });
  }
  // Clean up runs the sweep --tidy runs.
  function tidyBoard(key, route) {
    say(w('pressPending'), '', key);
    call(route, {}).then(function (data) {
      say(data.note || w(data.ok ? 'pressDone' : 'pressFailed'), data.ok ? 'done' : 'alert', key);
      refresh();
    }, function () {
      say(w('serveOffline'), 'alert', key);
      unreachable();
    });
  }
  function connectedIds(view) {
    var ids = [];
    var push = function (id) { id = String(id || '').toLowerCase(); if (id && ids.indexOf(id) === -1) ids.push(id); };
    view.agents.forEach(function (one) { push(one.agent); });
    connections.forEach(function (one) { push(one.agent); });
    return ids;
  }
  // The first run's mark: its light drops into the corner once, the first time this page shows the empty board.
  var isFreshPlayed = false;
  function freshMark() {
    var holder = document.getElementById('fresh-mark');
    var mark = holder && holder.content && holder.content.firstChild;
    if (!mark) return el('span');
    var copy = mark.cloneNode(true);
    if (isFreshPlayed) copy.setAttribute('class', String(copy.getAttribute('class')).split(' ').filter(function (one) { return one !== 'is-arriving'; }).join(' '));
    isFreshPlayed = true;
    return copy;
  }
  function freshPage(view) {
    askStartAgents();
    drawStart(connectedIds(view));
    return add(el('section', 'fresh'), freshMark(), el('p', '', w('pgStartSession')), startLine, startList);
  }
  function sectionBlock(section, list) {
    var block = fx(section);
    block.setAttribute('data-sec', list === 'stopped' ? 'others' : list);
    pg.sections.push({ block: block, list: list });
    return block;
  }
  // Approvals on the board (D3, #1318): what the host asks to run, with Allow once, Deny, and Deny and
  // say why where the host takes a reason. The buttons show only on a request this page drew and the
  // board then marked shown; the page on the network gets one line and no command.
  var latestApprovals = null;
  var drawnSent = {};
  var reasonOpen = {};
  var approvalsToggle = document.getElementById('settings-approvals-toggle');
  var isApprovalsOff = false;
  var isApprovalsLocked = false;
  var isApprovalsSwitching = false;
  function approvalsSwitchShown(approvals) {
    isApprovalsOff = Boolean(approvals && approvals.isOff);
    isApprovalsLocked = Boolean(approvals && approvals.isLockdown);
    if (!approvalsToggle) return;
    var nextOn = !isApprovalsOff && !isApprovalsLocked;
    approvalsToggle.setAttribute('aria-checked', String(nextOn));
    approvalsToggle.textContent = w(nextOn ? 'settingsOn' : 'settingsOff');
    approvalsToggle.disabled = isApprovalsLocked || isUnreachable;
  }
  if (approvalsToggle) approvalsToggle.addEventListener('click', function () {
    if (isApprovalsLocked || isApprovalsSwitching) return;
    var nextEnabled = isApprovalsOff;
    isApprovalsSwitching = true;
    call('/api/approvals/switch', { enabled: nextEnabled }).then(function (data) {
      if (!data.ok) { settingsSay(data.note || w('approvalSwitchFailed'), true); return; }
      approvalsSwitchShown({ isOff: Boolean(data.isOff), isLockdown: false });
      settingsSay(data.note || w('settingsChanged', w('settingsApprovals'), w(data.isOff ? 'settingsOff' : 'settingsOn')));
      refresh(true);
    }, function () { settingsSay(w('approvalSwitchFailed'), true); }).finally(function () {
      isApprovalsSwitching = false;
    });
  });
  // The daily check for a new version (#1819): its own switch, drawn from what the board says.
  var versionToggle = document.getElementById('settings-version-check-toggle');
  var isVersionOff = false;
  var isVersionSwitching = false;
  function versionSwitchShown(state) {
    isVersionOff = Boolean(state && state.isOff);
    if (!versionToggle) return;
    versionToggle.setAttribute('aria-checked', String(!isVersionOff));
    versionToggle.textContent = w(isVersionOff ? 'settingsOff' : 'settingsOn');
    versionToggle.disabled = isUnreachable;
  }
  if (versionToggle) versionToggle.addEventListener('click', function () {
    if (isVersionSwitching) return;
    isVersionSwitching = true;
    call('/api/version-check/switch', { enabled: isVersionOff }).then(function (data) {
      // A 200 whose body could not be read has no isOff: the page does not know what was switched, so it says it failed.
      if (!data.ok || typeof data.isOff !== 'boolean') { settingsSay(data.note || w('versionSwitchFailed'), true); return; }
      versionSwitchShown({ isOff: Boolean(data.isOff) });
      settingsSay(data.note || w('settingsChanged', w('settingsVersionCheck'), w(data.isOff ? 'settingsOff' : 'settingsOn')));
      refresh(true);
    }, function () { settingsSay(w('versionSwitchFailed'), true); }).finally(function () {
      isVersionSwitching = false;
    });
  });
  function approvalsWaiting(approvals) {
    if (!approvals) return 0;
    if (!approvals.cards) return approvals.waiting || 0;
    return approvals.cards.filter(function (card) { return card.state !== 'window'; }).length;
  }
  function confirmDrawn(items) {
    var fresh = items.filter(function (one) { return !drawnSent[one.id]; });
    if (!fresh.length) return;
    fresh.forEach(function (one) { drawnSent[one.id] = true; });
    call('/api/approvals/drawn', { items: fresh }).then(function () { refresh(); }, function () {});
  }
  function pressApproval(card, behavior, reason, go, isConfirmed) {
    if (isUnreachable) return;
    busyOn(go);
    say(w('pressPending'));
    call('/api/approvals/press', { id: card.id, turn: card.turn, state: card.state, behavior: behavior, reason: reason || '', confirmed: isConfirmed === true }).then(function (data) {
      busyOff(go);
      // The first press for a session asks once, here, before anything reaches the agent.
      if (data.needsConfirm) {
        say('');
        if (window.confirm(data.note || '')) pressApproval(card, behavior, reason, go, true);
        return;
      }
      say(data.note || w(data.ok ? 'pressDone' : 'pressFailed'), data.ok ? 'done' : 'alert');
      // Answered from this page: its reason, if any, has nothing left to keep (#2496).
      if (data.ok) delete pg.keptReasons[card.id];
      refresh();
    }, function () { busyOff(go); say(w('serveOffline'), 'alert'); });
  }
  function approvalHeading(approvals) {
    var n = approvalsWaiting(approvals);
    return add(el('div', 'sec-head'), el('h2', '', w('approvalHead')), el('span', 'count', n > 0 ? String(n) : ''));
  }
  // A reason typed for an approval this page can no longer press: the press time ran out and the host asks in its own
  // window, or the board has since let the card go. The reason stays under Needs, read-only, to copy there, until the
  // person closes it, whatever the server still lists (#2496).
  function keptReasons(approvals) {
    var pressable = {};
    ((approvals && approvals.cards) || []).forEach(function (card) { if (card.canPress) pressable[card.id] = true; });
    return Object.keys(pg.keptReasons).filter(function (id) {
      return !pressable[id] && String(pg.drafts['approval:' + id] || '').trim() !== '';
    });
  }
  function approvalSection(approvals, isEarlier) {
    var kept = isEarlier || (approvals && !approvals.cards) ? [] : keptReasons(approvals);
    if (!approvals && !kept.length) return null;
    approvals = approvals || { cards: [] };
    if (!approvals.cards) {
      var lanWrap = el('section', 'needs-wrap approvals');
      lanWrap.setAttribute('data-sec', 'needs');
      add(lanWrap, approvalHeading(approvals));
      return add(lanWrap, el('p', 't-quiet', approvals.note));
    }
    var cards = approvals.cards.filter(function (card) { return (card.state === 'window') === !!isEarlier; });
    var hasCards = cards.length > 0;
    var showNote = Boolean(approvals.note && (approvals.isLockdown || !approvals.isOff));
    if (!hasCards && !approvals.refusal && !showNote && !kept.length) return null;
    var wrap = el('section', 'needs-wrap approvals');
    wrap.setAttribute('data-sec', isEarlier ? 'others' : 'needs');
    add(wrap, approvalHeading(approvals));
    // Approvals turned off on key-replay lockdown: said once above any waiting cards or hook refusal.
    if (showNote) add(wrap, el('p', 't-alert', approvals.note));
    if (approvals.refusal) {
      var refusal = el('p', 't-alert', approvals.refusal.note);
      refusal.setAttribute('data-approval-refusal', approvals.refusal.reason);
      add(wrap, refusal);
    }
    if (!hasCards && !kept.length) return wrap;
    var list = el('ul', 'cards');
    var drawn = [];
    (isEarlier || opened['needs:all'] ? cards : cards.slice(0, ${NEEDS_SHOWN})).forEach(function (card) {
      var box = el('article', 'card approval-card');
      var body = el('div', 'c-body');
      add(body, add(el('div', 'c-meta'), el('span', 'who', agentName(card.agent)), el('span', '', card.title), card.isSubagent ? el('span', '', w('approvalSubagent')) : null));
      var command = add(el('details', 'approval-detail'), el('summary', '', card.tool + ' · ' + clean(card.command)), el('pre', 'approval-command', card.command));
      if (card.command) add(body, command);
      else add(body, el('p', 'q', card.tool));
      if (!isEarlier && card.canPress) {
        var acts = el('div', 'answers');
        var allow = button(w('approvalAllow'), function () { pressApproval(card, 'allow', '', allow); });
        var deny = button(w('approvalDeny'), function () { pressApproval(card, 'deny', '', deny); });
        add(acts, allow, deny);
        add(body, acts);
        if (card.canMessage) {
          pg.keptReasons[card.id] = { agent: card.agent, title: card.title, tool: card.tool };
          var why = el('div', 'approval-why');
          why.hidden = !reasonOpen[card.id];
          var area = el('textarea');
          holdDraft(area, 'approval:' + card.id);
          area.setAttribute('placeholder', w('approvalReasonPlaceholder'));
          area.setAttribute('aria-label', w('approvalDenyWhy'));
          // No maxLength: the box keeps all of a paste, and the press says when it is too long (#2496).
          var sendDeny = button(w('approvalSendDeny'), function () {
            var reason = area.value.trim();
            if (reason.length > ${REASON_MAX}) { say(w('approvalReasonTooLong', reason.length, ${REASON_MAX}), 'alert'); return; }
            pressApproval(card, 'deny', reason, sendDeny);
          });
          add(why, area, add(el('div', 'answers'), sendDeny));
          add(acts, navButton(w('approvalDenyWhy'), function () { reasonOpen[card.id] = true; why.hidden = false; area.focus(); }));
          add(body, why);
        }
      } else if (card.state === 'asking' && approveSecret) drawn.push({ id: card.id, turn: card.turn, state: card.state });
      if (card.note) add(body, el('p', 'note', card.note));
      add(list, add(el('li'), add(box, body)));
    });
    kept.forEach(function (id) {
      var one = pg.keptReasons[id];
      var keptBody = el('div', 'c-body');
      add(keptBody, add(el('div', 'c-meta'), el('span', 'who', agentName(one.agent)), el('span', '', one.title)), el('p', 'q', one.tool), el('p', 'note', w('approvalAskedInWindow')));
      var keptBox = el('textarea');
      keptBox.readOnly = true;
      keptBox.setAttribute('data-key', 'approval:' + id);
      keptBox.setAttribute('aria-label', w('approvalDenyWhy'));
      var close = button(w('awayDismiss'), function () {
        delete pg.keptReasons[id];
        delete pg.drafts['approval:' + id];
        keptBox.value = '';
        if (pg.model) draw(pg.model);
      });
      add(keptBody, keptBox, add(el('div', 'answers'), close));
      add(list, add(el('li'), add(el('article', 'card approval-card approval-kept'), keptBody)));
    });
    add(wrap, add(el('div', 'sheet'), list));
    // The board waits for a press only once this page says it drew the request.
    if (drawn.length) setTimeout(function () { confirmDrawn(drawn); }, 0);
    return wrap;
  }
  var lockRepair = { note: '', refusal: '', isPending: false, button: null, feedback: null };
  var lockRefusal = el('div', 'press-result alert gone');
  lockRefusal.setAttribute('role', 'status');
  // Beside the board, not in it: a press refused while no banner is drawn shows its note even when the next read is
  // unchanged and nothing is redrawn, and the hidden note is never the board's first child.
  board.insertAdjacentElement('beforebegin', lockRefusal);
  function paintLockRepair() {
    if (lockRepair.feedback) lockRepair.feedback.textContent = lockRepair.note || lockRepair.refusal;
    if (lockRepair.button) lockRepair.button.disabled = lockRepair.isPending || isUnreachable;
    // A healthy read can remove the banner while the refused press still needs its answer.
    var refusal = lockRepair.feedback ? '' : lockRepair.refusal;
    if (lockRefusal.textContent !== refusal) {
      lockRefusal.textContent = refusal;
      toggleClass(lockRefusal, 'gone', !refusal);
    }
  }
  function sharedLockBanner(isBlocked, canRepair) {
    lockRepair.button = null;
    lockRepair.feedback = null;
    if (!isBlocked) { lockRepair.note = ''; paintLockRepair(); return null; }
    var banner = add(el('div', 'notices'), el('p', 't-alert', w('sharedLockBanner')));
    lockRepair.feedback = el('p', 't-alert');
    lockRepair.feedback.setAttribute('role', 'status');
    if (canRepair) {
      lockRepair.button = button(w('sharedLockRepair'), function () {
        if (lockRepair.isPending) return;
        lockRepair.isPending = true;
        lockRepair.note = '';
        lockRepair.refusal = '';
        paintLockRepair();
        call('/api/repair-lock', {}, undefined, false, true).then(function (data) {
          lockRepair.note = data.note || w('sharedLockRepairFailed');
        }, function () {
          lockRepair.note = w('sharedLockRepairFailed');
        }).then(function () {
          lockRepair.isPending = false;
          paintLockRepair();
          refresh(true);
        });
      }, 'btn', false, true);
      add(banner, add(el('div', 'acts'), lockRepair.button));
    }
    add(banner, lockRepair.feedback);
    paintLockRepair();
    return banner;
  }
  function draw(model) {
    if (!model.view) return;
    syncDetails();
    var view = model.view;
    var detailRailEl = document.getElementById('detail-rail');
    keepDrafts();
    var active = document.activeElement;
    var shelfFocus = active && active.getAttribute && active.getAttribute('data-shelf');
    var focused = active && active.getAttribute && active.getAttribute('data-key');
    var railFocus = null;
    var boardTriggerFocus = null;
    if (detailRailEl && active && !focused) {
      var inRailNow = false;
      for (var dn = active; dn; dn = dn.parentNode) if (dn === detailRailEl) { inRailNow = true; break; }
      if (inRailNow) {
        var railTag = String(active.tagName || active.tag || '').toUpperCase();
        if (active.id === 'detail-close') railFocus = { id: 'detail-close' };
        else if (railTag === 'BUTTON' || railTag === 'A') {
          var rCls = active.className || '';
          var rText = String(active.textContent || '').trim();
          var rHref = active.getAttribute ? (active.getAttribute('href') || '') : '';
          var rOcc = -1;
          var rDup = 0;
          var curBtns = detailRailEl.querySelectorAll(railTag.toLowerCase());
          for (var ci = 0; ci < curBtns.length; ci++) {
            var cur = curBtns[ci];
            var curHref = cur.getAttribute ? (cur.getAttribute('href') || '') : '';
            if ((cur.className || '') === rCls && String(cur.textContent || '').trim() === rText && curHref === rHref) {
              if (cur === active) rOcc = rDup;
              rDup += 1;
            }
          }
          railFocus = {
            tag: railTag.toLowerCase(),
            cls: rCls,
            text: rText,
            stepLine: active.getAttribute ? (active.getAttribute('data-step-line') || '') : '',
            stepFp: active.getAttribute ? (active.getAttribute('data-step-fp') || '') : '',
            href: rHref,
            occ: rOcc,
            dupCount: rDup,
          };
        }
      }
    }
    if (board && active && !focused && !railFocus && String(active.tagName || active.tag || '').toUpperCase() === 'BUTTON' && (active.className === 'row-btn' || active.className === 'card-detail-btn' || active.className === 'q-toggle')) {
      for (var bn = active; bn && bn !== board; bn = bn.parentNode) {
        var refAttr = bn.getAttribute ? (bn.getAttribute('data-ref-key') || bn.getAttribute('data-k') || '') : '';
        if (refAttr) { boardTriggerFocus = { key: refAttr, cls: active.className }; break; }
      }
    }
    var caret = focused ? [active.selectionStart, active.selectionEnd] : null;
    // Clean up is drawn again with each changed board; a keyboard user on it keeps it (#2144).
    var cleanFocus = Boolean(active && active.getAttribute && active.getAttribute('data-clean'));
    var startFocus = active && active.getAttribute && active.getAttribute('data-start') ? active : null;
    if (!focused && railDraftFocus && selectedKey && !hasDetailPanel(railItems[selectedKey])) {
      focused = railDraftFocus.key;
      caret = [railDraftFocus.start, railDraftFocus.end];
      railDraftFocus = null;
    }
    pg.model = model;
    latest = model;
    if (Array.isArray(model.holdingIds)) model.holdingIds.forEach(function (id) { storedIds[id] = true; });
    view.agents.forEach(function (agent) { if (pg.ids.indexOf(agent.agent) === -1) pg.ids.push(agent.agent); });
    pg.sources = {};
    [].concat(model.asks || [], model.reminder || [], model.older || [], model.idle || [], model.stopped || [], (model.groups || []).flatMap(function (group) { return group.rows; }), model.turns || [], model.recent || [], model.finished || []).forEach(function (item) { if (item.key) pg.sources[item.key] = Object.assign({}, pg.sources[item.key], item); });
    shelfCached = Object.create(null);
    Object.keys(model.shelves || {}).forEach(function (name) {
      var load = shelfLoad(name);
      if (load && load.items) load.items.forEach(function (item) { pg.sources[item.key] = item; delete shelfCached[item.key]; });
      else {
        // The rows it last loaded fill in only what this answer left out: a row that moved off the shelf keeps its new copy.
        if (shelfLast[name]) shelfLast[name].forEach(function (item) { if (!pg.sources[item.key]) { pg.sources[item.key] = item; shelfCached[item.key] = name; } });
        if (opened['shelf:' + name]) loadShelf(name, false);
      }
    });
    searchShelves(false);
    showSearchFailed(searchFailed);
    contextsDrawn = contextsLoaded;
    loadSearchContexts();
    var questionKeys = Object.create(null);
    (model.asks || []).forEach(function (ask) { questionKeys[ask.key] = true; });
    Object.keys(cardChoices).forEach(function (key) { if (!questionKeys[key]) delete cardChoices[key]; });
    if (!hasDrawn) {
      var initialAgent = savedFilter();
      pg.filter = initialAgent;
      pg.filters.agents = initialAgent ? [initialAgent] : [];
    }
    // An answer that was sent stops counting as waiting for the person (tab title, inbox dot, agent badges) until it comes back.
    pg.sentBy = Object.create(null);
    pg.sentTotal = 0;
    view.needs.cards.forEach(function (ref) {
      if (!isSent(ref)) return;
      var who = agentOf(ref);
      pg.sentTotal += 1;
      pg.sentBy[who] = (pg.sentBy[who] || 0) + 1;
    });
    var waitingNow = Math.max(0, view.needs.n - pg.sentTotal) + approvalsWaiting(latestApprovals);
    pg.waitingNow = waitingNow;
    document.title = waitingNow ? w('pgTabTitle', waitingNow) : 'Agent Board';
    frontTitle();
    var version = view.versions;
    document.getElementById('versions').textContent = !version.package || version.package === version.board ? w('pgVersion', version.board) : w('pgVersions', version.board, version.package);
    var priorCards = pg.cardNodes;
    var priorOrder = pg.order.cards || [];
    var priorRows = pg.rowKeys;
    var priorDone = pg.doneKeys;
    pg.lis = [];
    pg.groups = [];
    pg.sections = [];
    pg.openShelf = {};
    pg.mores = [];
    pg.nodes = { counts: {} };
    pg.cardNodes = {};
    railItems = Object.create(null);
    cardParts = {};
    var closeSlot = resultSlots.close;
    var tidySlot = resultSlots.tidy;
    resultSlots = {};
    if (closeSlot) resultSlots.close = closeSlot;
    if (tidySlot) resultSlots.tidy = tidySlot;
    agentPresence = presenceMap(view);
    drawChips(view);
    var parts = [];
    var lockBanner = sharedLockBanner(model.isSharedLockBlocked, model.canRepairSharedLock);
    if (lockBanner) parts.push(lockBanner);
    if (model.warning) parts.push(el('p', 't-alert', String(model.warning)));
    pg.approvalCount = latestApprovals && latestApprovals.cards ? approvalsWaiting(latestApprovals) : 0;
    pg.hasEarlierWait = view.needs.older.some(function (ref) { return !hasOlderAnswer(ref); });
    pg.cardList = null;
    var asked = pg.view === 'working' ? null : approvalSection(latestApprovals);
    var inWindow = approvalSection(latestApprovals && latestApprovals.cards ? { cards: latestApprovals.cards } : null, true);
    if (asked) parts.push(asked);
    var hasWork = Object.keys(view.all.counts).some(function (key) { return view.all.counts[key] > 0; });
    document.getElementById('shell').setAttribute('data-empty', !view.agents.length && !hasWork && !inWindow ? '1' : '');
    if (!view.agents.length && !hasWork && !asked) {
      parts.push(freshPage(view));
      pg.doneKeys = Object.create(null);
    } else {
      var titleCounts = Object.create(null);
      var seenKeys = Object.create(null);
      view.needs.cards.concat(view.needs.waitingOthers || [], view.working, view.all.open, view.all.stopped, view.all.done).forEach(function (ref) {
        var one = source(ref);
        var id = one.session ? 's:' + one.session : String(ref.sourceKey || ref.key).replace(/^(?:stuck:|row:|ask:)+/, '').replace(/@[^@]*$/, '').replace(/::\d+$/, '');
        if (seenKeys[id]) return;
        seenKeys[id] = true;
        var name = clean(String(one.title || one.task || ''));
        if (name) titleCounts[name] = (titleCounts[name] || 0) + 1;
      });
      pg.titleCounts = titleCounts;
      var workingKeys = {};
      if (hasWork || view.agents.length || (model.hidden || []).length || (latestApprovals && (latestApprovals.cards || []).length)) parts.push(needsSection(view));
      parts.push(sectionBlock(workingSection(view, workingKeys), 'working'));
      var others = othersSection(view, workingKeys);
      if (others) parts.push(sectionBlock(others, 'others'));
      var stopped = shelf('stopped', w('pgStopped'), view.all.stopped.slice().sort(byTime), 'stopped');
      if (stopped) parts.push(sectionBlock(stopped, 'stopped'));
      var finished = view.all.done.slice().sort(byTime);
      var nextDone = Object.create(null);
      finished.forEach(function (ref) { nextDone[ref.key] = true; });
      // Auto-surface freshly completed AI tasks while respecting any manual collapse by the user.
      if (opened['shelf:done'] === undefined && finished.length) {
        var justFinishedAi = priorDone !== null && finished.some(function (ref) {
          return !priorDone[ref.key] && isFreshAiRef(ref, view.now);
        });
        if (justFinishedAi) opened['shelf:done'] = true;
      }
      if (opened['shelf:done']) loadShelf('done', false);
      var done = shelf('done', w('pgDone'), finished, 'done', finished.length ? doneExtra() : null);
      if (done) parts.push(sectionBlock(done, 'done'));
      var hidden = hiddenShelf(model);
      if (hidden) parts.push(hidden);
      pg.rowKeys = workingKeys;
      pg.doneKeys = nextDone;
    }
    if (inWindow) parts.push(inWindow);
    if (view.agents.length || hasWork || asked) {
      pg.nodes.filterText = el('p', '');
      pg.nodes.filterEmpty = fx(add(el('div', 'empty'), pg.nodes.filterText));
      parts.push(pg.nodes.filterEmpty);
    }
    var notices = el('div', 'notices');
    if (model.details) add(notices, el('p', 't-quiet', model.details));
    if (model.pruned) add(notices, el('p', 't-quiet', model.pruned));
    (model.health || []).forEach(function (line) { add(notices, el('p', 't-alert', line)); });
    if (model.background) add(notices, el('p', 't-quiet', model.background));
    var cleanButton = null;
    if (model.isCleanable) {
      cleanButton = button(w('cleanUp'), function () { tidyBoard('cleanup', '/api/clean'); });
      cleanButton.setAttribute('data-clean', '1');
      var cleanup = add(el('div', 'acts'), cleanButton);
      add(notices, cleanup);
      resultSlot(cleanup, 'cleanup', '', w('cleanUp'));
    } else if (results.cleanup) resultSlot(notices, 'cleanup', '', w('cleanUp'));
    if (notices.firstChild) parts.push(notices);
    // The filter is applied before anything is on the page, so a redraw never plays it.
    layout();
    var arriving = moving() ? pg.lis.filter(function (one) { return one.list === 'working' && one.li && !priorRows[one.key]; }) : [];
    arriving.forEach(function (one) { reveal(one.block, false); });
    board.textContent = '';
    parts.forEach(function (part) { add(board, part); });
    if (moving()) {
      // A card that left the sheet folds away where it was; its task arrives lit in Working now.
      priorOrder.forEach(function (key, index) {
        var node = priorCards[key];
        if (!node || pg.cardNodes[key] || !pg.cardList || pg.view === 'working' || view.needs.cards.some(function (ref) { return ref.key === key; }) || hasClass(node.firstChild, 'gone')) return;
        pg.cardList.insertBefore(node, pg.cardList.childNodes[index] || null);
        node.firstChild.offsetHeight;
        reveal(node.firstChild, false, function () { node.remove(); });
      });
      if (arriving.length) arriving[0].block.offsetHeight;
      arriving.forEach(function (one) { reveal(one.block, true); toggleClass(one.li, 'arrived', true); });
    }
    // A hide the board has already written moved its card to the hidden list: that is its answer, so no
    // "Working…" is drawn apart from the card (#1830). The reply's own note still shows when it comes.
    Object.keys(hideWaiting).forEach(function (key) {
      var written = (model.hidden || []).some(function (one) { return one.key === hideWaiting[key]; });
      if (!written) return;
      delete hideWaiting[key];
      if (!resultSlots[key] && results[key] && (results[key].pending || results[key].text === w('pressTimedOut'))) delete results[key];
    });
    if (selectedKey && !railItems[selectedKey] && !pg.lis.some(function (one) { return one.key === selectedKey && !shelfReady(one.list); })) selectedKey = '';
    renderDetailRail();
    drawLostResults();
    // A folded or filtered row can lack a slot while its card still exists. Keep the result
    // for reopening it. A card gone from the model still gets a fresh notice when it returns.
    Object.keys(results).forEach(function (key) {
      var slot = resultSlots[key];
      var hasCard = slot || pg.lis.some(function (one) { return (source(one.ref).key || one.key) === key; });
      if (!hasCard || (slot && results[key].canUndo && isSlotHidden(slot.node))) results[key].orphaned = true;
    });
    if (railFocus && selectedKey && hasDetailPanel(railItems[selectedKey]) && detailRailEl) {
      var nextRailTarget = railFocus.id ? document.getElementById(railFocus.id) : null;
      if (!nextRailTarget && !railFocus.id) {
        var nextBtns = detailRailEl.querySelectorAll(railFocus.tag || 'button');
        var nextMatches = [];
        for (var bi = 0; bi < nextBtns.length; bi++) {
          var candidate = nextBtns[bi];
          var candHref = candidate.getAttribute ? (candidate.getAttribute('href') || '') : '';
          if ((candidate.className || '') === railFocus.cls && String(candidate.textContent || '').trim() === railFocus.text && candHref === railFocus.href) {
            nextMatches.push(candidate);
          }
        }
        var occMatch = nextMatches.length === railFocus.dupCount && railFocus.occ >= 0 ? nextMatches[railFocus.occ] : null;
        var occStep = occMatch && occMatch.getAttribute ? (occMatch.getAttribute('data-step-line') || '') : '';
        var occFp = occMatch && occMatch.getAttribute ? (occMatch.getAttribute('data-step-fp') || '') : '';
        if (occMatch && occStep === railFocus.stepLine && occFp === railFocus.stepFp) nextRailTarget = occMatch;
        if (!nextRailTarget) nextRailTarget = document.getElementById('detail-close');
      }
      if (nextRailTarget && typeof nextRailTarget.focus === 'function') nextRailTarget.focus({ preventScroll: true });
    }
    if (cleanFocus && cleanButton) cleanButton.focus({ preventScroll: true });
    if (startFocus) startFocus.focus({ preventScroll: true });
    if (shelfFocus) {
      var shelfHead = board.querySelector('button[data-shelf="' + shelfFocus + '"]');
      if (shelfHead) shelfHead.focus({ preventScroll: true });
    }
    if (boardTriggerFocus && !railFocus && railItems[boardTriggerFocus.key] && railItems[boardTriggerFocus.key].node) {
      var trgBtns = railItems[boardTriggerFocus.key].node.querySelectorAll('button');
      for (var ti = 0; ti < trgBtns.length; ti++) {
        if ((trgBtns[ti].className || '') === boardTriggerFocus.cls && !trgBtns[ti].hidden) { trgBtns[ti].focus({ preventScroll: true }); break; }
      }
    }
    fillDrafts(function (box, key) {
      if (key !== focused) return;
      box.focus({ preventScroll: true });
      if (caret) box.setSelectionRange(caret[0], caret[1]);
    });
    paintLight();
    hasDrawn = true;
    codexCardsDrawn();
  }
  function render(model) {
    keepCopyFocus(function () { draw(model); });
  }
  function drawLostResults() {
    // A rebuild under a press would replace the button being held, so it waits for the release (#1473).
    if (isHeld()) { lostResultsStale = true; return; }
    lostResultsStale = false;
    lostResults.forEach(function (card) { card.remove(); });
    lostResults = [];
    Object.keys(results).reverse().forEach(function (key) {
      var result = results[key];
      if (resultSlots[key] && !(result && result.canUndo && isSlotHidden(resultSlots[key].node))) return;
      if (!result.pending && result.tone !== 'alert' && result.tone !== 'done') { delete results[key]; return; }
      var card = add(el('article', 'lost'), el('div', 'where', result.label));
      var slot = el('div', 'press-result');
      slot.setAttribute('role', 'status');
      slot.textContent = result.text;
      slot.className += ' ' + result.tone;
      restoreNotice(slot, result);
      add(card, slot);
      if (result.copyText) {
        var area = el('textarea');
        area.value = result.copyText;
        area.setAttribute('readonly', '');
        add(slot, area);
        result.area = area;
      }
      board.insertBefore(card, board.firstChild);
      lostResults.push(card);
    });
  }
  // A board command brings this window forward (#2141): the board's mark sits in the title for a moment, so the command
  // finds this window and not another board's. It goes when the window comes forward, or after 10 s; until then a redraw
  // that sets the title puts it back (frontTitle).
  var frontMark = null;
  function frontTitle() {
    if (!frontMark) return;
    if (Date.now() >= frontMark.until) { clearFront(frontMark.mark); return; }
    if (document.title.indexOf(frontMark.mark) < 0) document.title = document.title + ' ' + frontMark.mark;
  }
  function clearFront(mark) {
    if (!frontMark || (mark && frontMark.mark !== mark)) return;
    var gone = ' ' + frontMark.mark;
    frontMark = null;
    document.title = document.title.split(gone).join('');
  }
  // A mark is shown once: one the board still hands after it went (focus, 10 s) stays gone.
  var frontSeen = '';
  function showFront(mark) {
    if (typeof mark !== 'string' || mark === frontSeen) return;
    frontSeen = mark;
    // A second command within 10 s: the first mark leaves the title now, since its own timer and the focus no longer
    // match it once it is replaced.
    if (frontMark) clearFront(frontMark.mark);
    frontMark = { mark: mark, until: Date.now() + 10000 };
    frontTitle();
    setTimeout(function () { clearFront(mark); }, 10000);
    if (typeof window.addEventListener === 'function') window.addEventListener('focus', function () { clearFront(''); }, { once: true });
  }
  function reconcileAttempts(model, isChanged) {
    if (!model) return;
    [].concat(model.asks || [], model.reminder || [], model.older || [], model.idle || [], model.stopped || [], (model.groups || []).flatMap(function (group) { return group.rows; }), model.turns || [], model.recent || [], model.finished || []).forEach(function (item) {
      if (!item || !item.receipt) return;
      storedIds[item.receipt.id] = true;
      Object.keys(messageAttempts).forEach(function (slot) { if (messageAttempts[slot].id === item.receipt.id) messageAttempts[slot].isStored = true; });
      releaseFinishedAttempt(item.receipt, isClaudeAgent(item.agent), item.agent);
    });
    if (!Array.isArray(model.holdingIds)) return;
    model.holdingIds.forEach(function (id) { storedIds[id] = true; });
    if (isChanged) Object.keys(sentIds).forEach(function (k) { if (sentIds[k]) storedIds[sentIds[k]] = true; });
    Object.keys(messageAttempts).forEach(function (slot) {
      var one = messageAttempts[slot];
      if (model.holdingIds.indexOf(one.id) !== -1) { one.isStored = true; return; }
      if (isChanged && one.isAnsweredOk) one.isStored = true;
      if (one.isStored && !one.sending) delete messageAttempts[slot];
    });
  }
  // isNow: the answer is wanted at once (a tab coming back), not when the board next changes.
  function refresh(isNow) {
    if (isClosed || redeeming) return;
    if (!token) { showSessionLost(); return; }
    clearTimeout(timer);
    var pollPage = pageId;
    // One open board request at a time: a refresh after a press replaces the waiting one, so held requests never
    // use up the browser's few connections to the board.
    var ask = ++boardAsk;
    if (boardAbort) boardAbort.abort();
    boardAbort = typeof AbortController === 'function' ? new AbortController() : null;
    call('/api/board', undefined, boardAbort ? boardAbort.signal : undefined, isNow === true).then(function (data) {
      if (isClosed || pollPage !== pageId || ask !== boardAsk) return;
      readSends(data);
      // Words only this page has keep it here, with the moved notice; the link then expires, and the launcher opens a window.
      var isNextHere = data.moved && data.superseded !== true && typeof data.next === 'string' && ${MOVED_LINK}.test(data.next);
      if (isNextHere && !unsentWords().length) { isClosed = true; location.replace(data.next); return; }
      // A newer page took over: this one stops asking and says so, once (#265).
      if (data.moved) { showMoved(data.superseded === true); return; }
      if (data.unchanged) { reconcileAttempts(latest, false); reachable(); heardFromBoard(); maybeShowAway(); return; }
      if (!data.ok || !data.model) {
        // The board answered, but with no board to show: the rows on the page are as old as the last good read.
        if (data.note) { reachable(); isReadFailing = true; paintFresh(); say(data.note, 'alert'); }
        else unreachable();
        return;
      }
      reachable();
      heardFromBoard();
      if (data.barStyle) barStyleShown(data.barStyle);
      if (data.lang && !settingsLanguage.disabled) { languageKept = data.lang; settingsLanguage.value = data.lang; }
      notifyWaiting(data.model);
      connections = data.messaging && data.messaging.connections || [];
      latestApprovals = data.approvals || null;
      approvalsSwitchShown(latestApprovals);
      versionSwitchShown(data.versionCheck);
      var text = JSON.stringify([data.model, data.messaging && data.messaging.sessions, connections.map(function (one) { return one.agent; }), latestApprovals], function (key, value) { return key === 'now' ? Math.floor(value / 60000) : value; });
      reconcileAttempts(data.model, text !== last);
      // Under a press this answer is not drawn, and the next poll asks for the whole board again (#1468).
      if (text !== last && isHeld()) {
        boardEtag = '';
      }
      else if (text !== last) {
        last = text;
        render(data.model);
        if (presence) { presence.remove(); presence = null; }
        // Show actionable progress delays, never transport inventory or native identifiers.
        var sessions = (data.messaging && data.messaging.sessions || []).filter(function (one) { return one.status === 'waiting' || one.status === 'timed_out'; });
        if (sessions.length) {
          presence = el('section', 'notices');
          add(presence, el('h2', '', w('sessionsTitle')));
          sessions.forEach(function (one) {
            var state = one.status === 'timed_out' ? w('sessionsTimedOut') : w('sessionsWaiting');
            add(presence, add(el('div'), el('div', 'c-meta', agentName(one.agent)), el('div', one.status === 'timed_out' ? 't-alert' : 't-quiet', state)));
          });
          board.insertAdjacentElement('afterend', presence);
        }
      }
      // After any render, which sets the title.
      if (data.front) showFront(data.front);
      // The world on this refresh is the one the return is compared with.
      maybeShowAway();
      // A reply runs in the background; its answer comes with the board once the agent is done.
      if (since === null) since = data.now;
      var seenAt = since;
      (data.replies || []).forEach(function (reply) {
        if (reply.at > seenAt) { since = Math.max(since, reply.at); say(reply.note, reply.ok ? 'done' : 'alert', reply.key, undefined, !reply.ok); }
      });
    }, function () {
      if (pollPage === pageId && ask === boardAsk) unreachable();
    }).then(function () {
      if (isClosed || pollPage !== pageId || ask !== boardAsk) return;
      // Holding the board, the page asks again at once and the server answers when it changes (#359). Without it
      // (offline, a file it could not read, a press under way) it asks again in 2 s, inside the three-second ask deadline.
      timer = setTimeout(refresh, boardEtag ? 0 : 2000);
    });
  }
  // Wider than the parser's start marker, so a block it would take is never dropped here.
  var blockStart = /\x3c!--\s*auto\s/;
  // The report on its way comes first. One at a time, so a question about one is answered before the next is sent.
  var importQueue = [];
  // What the reports of one run said, so a later one's result does not hide an earlier refusal.
  var importLines = [];
  var isImportRefused = false;
  function importSaid(text, tone, key) {
    if (importLines.indexOf(text) < 0) importLines.push(text);
    if (tone === 'alert') isImportRefused = true;
    say(importLines.join(' '), isImportRefused ? 'alert' : tone, key);
    importQueue.shift();
    if (importQueue.length) {
      importNext();
      return;
    }
    importLines = [];
    isImportRefused = false;
  }
  function importNext() {
    var text = importQueue[0].text;
    var key = importQueue[0].key;
    call('/api/paste', { text: text }).then(function (data) {
      if (data.review && window.confirm(w('pasteReview', data.review.current, data.review.incoming))) {
        return call('/api/paste', { text: text, reviewToken: data.review.token });
      }
      return data;
    }).then(function (data) {
      importSaid(data.note || w(data.ok ? 'pressDone' : 'pressFailed'), data.ok ? 'done' : 'alert', key);
      refresh();
    }, function () { importSaid(w('pressFailed'), 'alert', key); unreachable(); });
  }
  // A paste may come with the footer off screen: its result goes in the sticky note line.
  function importBlock(text, isPaste) {
    var key = isPaste ? null : 'close';
    if (!blockStart.test(text)) {
      say(w('importNoBlock'), 'alert', key);
      return;
    }
    if (importQueue.some(function (report) { return report.text === text; })) return;
    importQueue.push({ text: text, key: key });
    if (importQueue.length === 1) importNext();
  }
  if (typeof document.addEventListener === 'function') document.addEventListener('paste', function (event) {
    if (isUnreachable || isClosed) return;
    var target = event.target;
    var tag = target && target.tagName ? target.tagName.toLowerCase() : '';
    if (tag === 'input' || tag === 'textarea' || target && target.isContentEditable) return;
    var text = event.clipboardData ? event.clipboardData.getData('text/plain') : '';
    if (!blockStart.test(text)) return;
    event.preventDefault();
    beginPress();
    importBlock(text, true);
  });
  var sideSearchInput = document.getElementById('side-search');
  var sideSearchRetry = document.getElementById('side-search-retry');
  if (sideSearchRetry && typeof sideSearchRetry.addEventListener === 'function') {
    // The board is laid out again once the new loads are out, so the search waits for them again (#2467).
    sideSearchRetry.addEventListener('click', function () { searchShelves(true); showSearchFailed(false); loadSearchContexts(); layout(); });
  }
  if (sideSearchInput && typeof sideSearchInput.addEventListener === 'function') {
    sideSearchInput.addEventListener('input', function () {
      pg.query = sideSearchInput.value || '';
      searchTyped();
    });
    sideSearchInput.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape') return;
      if (typeof e.stopPropagation === 'function') e.stopPropagation();
      if (sideSearchInput.value) {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        sideSearchInput.value = '';
        pg.query = '';
        layout();
        showSearchFailed(searchFailed);
      } else {
        sideSearchInput.blur();
      }
    });
  }
  if (typeof document.addEventListener === 'function') document.addEventListener('click', function (event) {
    if (!pg.openMenu || !filterUi) return;
    for (var node = event.target; node; node = node.parentNode) if (node === filterUi.bar) return;
    pg.openMenu = '';
    paintFilterMenus();
  });
  if (typeof document.addEventListener === 'function') document.addEventListener('keydown', function (event) {
    // Let Settings own Escape and Tab while it sits modal above an open drawer.
    var settings = document.getElementById('settings');
    if (event.defaultPrevented || (settings && !settings.hidden)) return;
    if (selectedKey && isPhoneDetail() && document.getElementById('shell').getAttribute('data-sheet') === '1') {
      if (event.key === 'Escape') { event.preventDefault(); closeDetailRail(true); }
      if (event.key === 'Tab') {
        var rail = document.getElementById('detail-rail');
        var controls = Array.from(rail.querySelectorAll('button, a[href], input, textarea, select, summary')).filter(function (node) {
          return !node.disabled && node.getClientRects().length && !node.closest('[inert]');
        });
        var index = controls.indexOf(document.activeElement);
        var end = event.shiftKey ? 0 : controls.length - 1;
        if (controls.length && (index === -1 || index === end)) {
          event.preventDefault();
          controls[event.shiftKey ? controls.length - 1 : 0].focus();
        }
      }
      return;
    }
    var activeFocus = document.activeElement;
    var activeFocusTag = activeFocus && activeFocus.tagName ? activeFocus.tagName.toLowerCase() : '';
    var editing = activeFocusTag === 'input' || activeFocusTag === 'textarea' || activeFocusTag === 'select' || (activeFocus && activeFocus.isContentEditable);
    var shortcut = !editing && !event.ctrlKey && !event.metaKey && !event.altKey;
    if (event.key === '/' && shortcut) {
      var searchBox = document.getElementById('side-search');
      if (searchBox) {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        var width = window.innerWidth;
        if (typeof width === 'number' && width < 560 && !drawerOpen) setDrawer(true, true);
        else if (sidePick === 'rail' || (sidePick !== 'full' && typeof width === 'number' && width < 800)) {
          sidePick = 'full';
          fitSide();
        }
        searchBox.focus();
        return;
      }
    }
    // The drawer takes Esc to close and keeps Tab inside it; the page behind is not reachable while it is open.
    if (drawerOpen) {
      if (event.key === 'Escape') { setDrawer(false); return; }
      if (event.key !== 'Tab') return;
      var list = drawerFocusable();
      if (!list.length) return;
      var at = list.indexOf(document.activeElement);
      var wrap = null;
      if (event.shiftKey) { if (at <= 0) wrap = list[list.length - 1]; }
      else if (at === -1 || at === list.length - 1) { wrap = list[0]; }
      if (!wrap) return;
      wrap.focus({ preventScroll: true });
      if (typeof event.preventDefault === 'function') event.preventDefault();
      return;
    }
    if (shortcut && !pg.openMenu && (event.key === 'j' || event.key === 'k')) {
      var items = Array.from(board.querySelectorAll('.q-toggle, button.row-btn')).filter(function (node) {
        return !node.disabled && node.getClientRects().length && !node.closest('[inert]');
      });
      var current = items.indexOf(activeFocus);
      var forward = event.key === 'j';
      var next = current < 0 ? (forward ? 0 : items.length - 1) : current + (forward ? 1 : -1);
      if (items[next]) {
        event.preventDefault();
        items[next].focus();
      }
      return;
    }
    if (event.key !== 'Escape') return;
    if (pg.openMenu && filterUi) {
      var openGroup = filterUi.groups[pg.openMenu];
      pg.openMenu = '';
      paintFilterMenus();
      var collapsedNarrow = filterUi.bar.getAttribute('data-hud-idle') === '1' && typeof window.innerWidth === 'number' && window.innerWidth < 560;
      var focusTarget = collapsedNarrow ? document.getElementById('hud-filter-btn') : (openGroup && openGroup.chip);
      if (focusTarget && typeof focusTarget.focus === 'function') focusTarget.focus();
      return;
    }
    if (selectedKey && isWideDetail()) {
      closeDetailRail(true);
      return;
    }
    // Only the panel the focus is in (or its More button) closes; with no focus anywhere, every open one does.
    // A reply being typed elsewhere is left alone.
    var active = document.activeElement;
    var activeTag = active && String(active.tagName || active.tag || '').toUpperCase();
    if (activeTag === 'TEXTAREA' || activeTag === 'INPUT') return;
    var isIdle = !active || active === document.body;
    pg.mores.forEach(function (one) {
      if (!hasClass(one.box, 'open')) return;
      var isInside = false;
      for (var node = active; node; node = node.parentNode) if (node === one.box || node === one.toggle) isInside = true;
      if (!isInside && !isIdle) return;
      toggleClass(one.box, 'open', false);
      one.fold.inert = true;
      one.toggle.setAttribute('aria-expanded', 'false');
      opened[one.openKey || ('more:' + one.key)] = false;
      if (isInside && active !== one.toggle) one.toggle.focus();
    });
  });
  // Going away starts a new away period: the line from before is gone, and the world as
  // it stands now is the snapshot the return is compared with.
  if (typeof document.addEventListener === 'function') document.addEventListener('visibilitychange', function () {
    codexCardsDrawn();
    // The open request told the board whether this tab was in sight; a new one tells it now, and a tab coming back
    // gets its away line at once instead of when the board next changes (#359).
    if (!document.hidden) {
      if (awaySnap && !awaySnap.back) awaySnap.back = Date.now();
      // Answered at once, not held, so the away line comes with it as before.
      refresh(true);
      return;
    }
    clearAwayLine();
    var snap = awaySnapshot();
    if (snap) awaySnap = snap;
    refresh();
  });
  if (typeof ResizeObserver === 'function' && document.documentElement) {
    var head = document.getElementById('head');
    new ResizeObserver(function () { document.documentElement.style.setProperty('--head-h', head.offsetHeight + 'px'); }).observe(head);
  }
  VIEWS.forEach(function (name, index) {
    document.getElementById('view-' + name).addEventListener('click', function () { setView(name); });
    var tab = document.getElementById('tab-' + name);
    tab.addEventListener('click', function () { setView(name); });
    tab.addEventListener('keydown', function (event) {
      var next = index;
      if (event.key === 'ArrowRight') next = (index + 1) % VIEWS.length;
      else if (event.key === 'ArrowLeft') next = (index + VIEWS.length - 1) % VIEWS.length;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = VIEWS.length - 1;
      else return;
      event.preventDefault();
      setView(VIEWS[next]);
      document.getElementById('tab-' + VIEWS[next]).focus();
    });
  });
  document.getElementById('side-toggle').addEventListener('click', function () {
    sidePick = document.getElementById('shell').getAttribute('data-rail') === '1' ? 'full' : 'rail';
    try { localStorage.setItem('agent-board.side', sidePick); } catch (e) {}
    fitSide();
  });
  // The drawer: its button toggles it, its Close button and the backdrop shut it.
  document.getElementById('drawer-btn').addEventListener('click', function () { setDrawer(!drawerOpen); });
  document.getElementById('drawer-close').addEventListener('click', function () { setDrawer(false); });
  document.getElementById('drawer-backdrop').addEventListener('click', function () { setDrawer(false); });
  document.getElementById('detail-backdrop').addEventListener('click', function () { closeDetailRail(true); });
  var hudFilterBtn = document.getElementById('hud-filter-btn');
  if (hudFilterBtn) hudFilterBtn.addEventListener('click', function () {
    hudFilterOpen = !hudFilterOpen;
    if (!hudFilterOpen && pg.openMenu) { pg.openMenu = ''; paintFilterMenus(); }
    else syncHudFilter();
  });
  if (typeof window.addEventListener === 'function') window.addEventListener('resize', fitSide);
  fitSide();
  document.getElementById('close').addEventListener('click', function () {
    if (isUnreachable) return;
    beginPress();
    say(w('pressPending'), '', 'close');
    var shut = function () {
      isClosed = true;
      if (drawerOpen) setDrawer(false, true);
      paintLight();
      clearTimeout(timer);
      var main = document.querySelector('main');
      main.textContent = '';
      add(main, el('p', '', w('serveClosed')));
      document.getElementById('side').hidden = true;
      // The panel beside main stays: it may hold an answer that was typed and not sent (#2705).
      if (!settings.hidden) closeSettings();
    };
    call('/api/close', {}).then(function (data) {
      if (data.ok) shut();
      else {
        say(data.note || w('serveOffline'), 'alert', 'close');
        if (!data.note) unreachable();
        refresh();
      }
    }, function () { say(w('serveOffline'), 'alert', 'close'); unreachable(); });
  });
  // A bulk archive previews first and archives only on a second, separate press. Any
  // other press drops the preview; the token on the server then simply expires.
  var tidyToken = '';
  var tidyPreview = null;
  var tidyBusy = false;
  var tidyCommitting = false;
  function resetTidy(cancel) {
    if (tidyCommitting) return;
    if (cancel && tidyToken) call('/api/tidy-bulk', { kind: 'cancel', token: tidyToken }).catch(function () {});
    tidyToken = '';
    tidyPreview = null;
    var confirm = document.getElementById('tidy-confirm');
    var cancelButton = document.getElementById('tidy-cancel');
    if (confirm) confirm.disabled = true;
    if (cancelButton) cancelButton.disabled = true;
  }
  function tidySelector() {
    var kind = document.getElementById('tidy-kind').value;
    if (kind === 'agent') return { kind: kind, value: document.getElementById('tidy-value').value.trim() };
    if (kind === 'older') return { kind: kind, days: Number(document.getElementById('tidy-value').value.trim()) };
    return { kind: 'stopped' };
  }
  document.getElementById('tidy-preview').addEventListener('click', function () {
    if (isUnreachable || tidyBusy) return;
    var selector = tidySelector();
    if (selector.kind === 'agent' && !/^[a-z][a-z0-9-]{0,63}$/.test(selector.value || '')) { say(w('tidyInvalid'), 'alert', 'tidy'); return; }
    if (selector.kind === 'older' && !(Number.isSafeInteger(selector.days) && selector.days >= 1 && selector.days <= 365000)) { say(w('tidyInvalid'), 'alert', 'tidy'); return; }
    tidyBusy = true;
    say(w('pressPending'), '', 'tidy');
    call('/api/tidy-bulk', { kind: 'preview', selector: selector }).then(function (data) {
      tidyBusy = false;
      if (!data.token || !data.preview) { say(data.note || w('pressFailed'), 'alert', 'tidy'); return; }
      tidyToken = data.token;
      tidyPreview = data.preview;
      document.getElementById('tidy-confirm').disabled = false;
      document.getElementById('tidy-cancel').disabled = false;
      say(data.note || '', 'quiet', 'tidy');
    }, function () { tidyBusy = false; say(w('serveOffline'), 'alert', 'tidy'); unreachable(); });
  });
  document.getElementById('tidy-confirm').addEventListener('click', function () {
    if (isUnreachable || tidyBusy || !tidyToken || !tidyPreview) return;
    tidyBusy = true;
    tidyCommitting = true;
    say(w('pressPending'), '', 'tidy');
    call('/api/tidy-bulk', { kind: 'confirm', token: tidyToken, preview: tidyPreview }).then(function (data) {
      tidyBusy = false;
      tidyCommitting = false;
      tidyToken = '';
      tidyPreview = null;
      document.getElementById('tidy-confirm').disabled = true;
      document.getElementById('tidy-cancel').disabled = true;
      say(data.note || w(data.ok ? 'pressDone' : 'pressFailed'), data.ok ? 'done' : 'alert', 'tidy');
      refresh();
    }, function () { tidyBusy = false; tidyCommitting = false; say(w('serveOffline'), 'alert', 'tidy'); unreachable(); });
  });
  document.getElementById('tidy-cancel').addEventListener('click', function () {
    if (tidyBusy) return;
    resetTidy(true);
    say(w('tidyCancelled'), '', 'tidy');
  });
  // The trade of the code after the # (#2273): one try, as a second would be a replay. A refusal, no
  // answer, or no answer within REDEEM_MS ends on the session-lost screen, and nothing is paired or
  // polled; an answer after that is ignored.
  function redeemOpen() {
    if (!openCode) return Promise.resolve();
    var code = openCode;
    openCode = '';
    var isSettled = false;
    var limit = null;
    function lost() { pairKey = null; endSession(); }
    redeeming = new Promise(function (done) {
      function settle(then) {
        if (isSettled) return;
        isSettled = true;
        clearTimeout(limit);
        then();
        done();
      }
      limit = setTimeout(function () { settle(lost); }, REDEEM_MS);
      fetch('/api/redeem', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: code }), cache: 'no-store' }).then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (data) {
          settle(function () {
            if (res.status === 410 && data.moved) { pairKey = null; showMoved(false); return; }
            if (!res.ok || typeof data.session !== 'string' || !data.session) { lost(); return; }
            token = data.session;
            isSessionToken = true;
            try { if (typeof sessionStorage !== 'undefined') sessionStorage.setItem('agent_board_session', token); } catch (error) {}
          });
        });
      }).catch(function () { settle(lost); });
    }).then(function () { redeeming = null; });
    return redeeming;
  }
  function pairApprovals() {
    if (!pairKey || isClosed) return Promise.resolve();
    return call('/api/approvals/pair', { key: pairKey[1] }).then(function (data) {
      if (!data.ok || typeof data.secret !== 'string') return;
      approveSecret = data.secret;
    }, function () {});
  }
  redeemed.then(pairApprovals).then(function () { refresh(); });
  // A clock, not a transition: between answers it keeps the line's age current and finds a held request that never
  // came back (a sleeping laptop, a half-open connection), which no failure would report.
  if (typeof setInterval === 'function') setInterval(function () { if (!isClosed) paintFresh(); }, 5000);
})();
`
