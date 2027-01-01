import type { NativeAsk, ProgressAuto, ProgressMirror, ProgressProject, ProgressStep, ProgressStepStatus, ProgressTask, QuestionRecord } from '../types'
import { askOf, askRank, optionsGiven } from './ask'
import { ownNoteWords } from './board-note'
import { ZH_TW } from './i18n'
import type { Strings } from './i18n'
import { blockId } from './inbox'
import { agentLabel } from './strings'
import type { AskKind } from './ask'
import { confirmKey, matchesSpan, shortId, stepWords, upsertAutoBlock } from './blocks'
import type { ConfirmRef } from './blocks'
import { isLifecycleStep } from './codex'
import { isWorkDone } from './lifecycle-steps'
import { recordStepWords } from './digest'
import { ciWords, prWords } from './github'
import { doingTask, fallbackTitle, isAnswered, questionToken, refusesList, waitsOnYou } from './mirror'
import { MARK_GLYPH } from './palette'
import type { Tone } from './palette'
import { DONE_RECENT_MS } from './messaging'
import { countSteps, currentStepIndex, doneKey, FUTURE_SKEW_MS, futureTimeKey, isHereProject, isMarksComplete, isMaybeClosed, isStopped, isTaskComplete, observedTime, parseProgress, RESUME, STALE_MS, validOptions } from './parse'
import { cellsOf } from './progress-bar'
import type { Cell } from './progress-bar'
import { sha256 } from './sha256'
import { splitStepText } from './step-words'
import { emptyQuestions, inboxQuestionOrigin, isClosedInboxQuestion, isFrozenQuestion, observeQuestions, partsKey2, partsKey3, pendingQuestionSlot, questionScope, questionScopes, questionSlot, questionWords, sourceOptions, sourceSnapshot } from './questions'
import type { QuestionLedger, QuestionProofs } from './questions'
import { questionAge, questionTime } from './question-aging'
import { identity, isSilenceTask, isWorkingTask } from './grouping'
import { deriveRowState, livenessOf } from './row-state'
import type { RowState } from './row-state'
import { askWords, closedCopies, folderOf, mergeCopies, recordFolder, recordWords } from './question-merge'
import { foldRuns, mergeGroups, sessionIdentity, startersOf } from './runs'
import type { RunGroup } from './runs'
import type { PendingTurn } from './board'

// What the pane shows, worked out from the file and this session's own list, so the
// drawing code only lays it out.

export type { Tone }

// `number` is the step's place in its list (1-based), null on a folded summary line; `note`
// is what follows ` — ` in the step: what it waits on, why it is stuck. `line` is the file
// line the step came from and `raw` the exact line as read, so a press can tick exactly the
// line it showed; both are empty on a folded summary line, which is no step.
export type ViewStep = {
  text: string
  note: string
  status: ProgressStepStatus
  isReplyPending?: true
  depth: number
  isCurrent: boolean
  number: number | null
  line: number | null
  raw: string
}

export type CurrentView = {
  state: ProgressMirror['state']
  project: string
  branch: string
  title: string
  // One line of background, '' when there is none.
  context: string
  status: string
  tone: Tone
  done: number
  total: number
  steps: ViewStep[]
  // The active or next open step before foldSteps shortens long lists.
  currentStep?: string
  // One cell per step, unfolded, for the progress bar (#1085).
  cells: Cell[]
  // The runs this session started for itself, as one line; absent when it started none (#399).
  runs?: string
}

// A step of a hand-kept task, addressed so a press can tick exactly the line it showed.
export type StepRef = { project: string; title: string; step: string; line: number; raw: string; guard?: { task: ConfirmRef; steps: readonly number[]; lines: readonly number[] } }

// What a row's 封存 press takes out: a session's block by its id, or a hand-kept task by its
// heading line, checked against the title so a task that moved is still found once.
// `isDuplicate` marks the older block of two for one session (#399): its archive is allowed
// while it still looks live, once the file shows a newer block for the same agent and id.
export type TaskRef = { project: string; title: string; line: number; session: string | null; isDuplicate?: true }

// Another agent's session, as its block names it: its block id, the session id its hook gave
// (`resume=`), the folder it ran in (`dir=`), and whether it has closed (`state=ended`). The
// board's page can send a reply into a closed Grok Build or Codex session; the pane does not.
export type AgentTarget = { agent: string; session: string; resume: string | null; dir: string | null; isClosed: boolean }

const targetOf = (auto: ProgressAuto | null): AgentTarget | null =>
  auto === null || auto.agent === 'claude'
    ? null
    : { agent: auto.agent, session: auto.session, resume: auto.resume, dir: auto.dir, isClosed: auto.state === 'ended' }

// A question from a turn with no task has no title to name: its own words, on the next line, say what it is.
export const questionHead = (project: string, task: string): string => task === '' ? project : `${project} › ${task}`

export type WaitingItem = {
  askedAt?: number
  isApproval?: true
  questionId?: string
  questionToken?: string
  ageStage?: 'pending' | 'reminder' | 'older'
  nativeSession?: string
  at?: number
  dir?: string | null
  key: string
  project: string
  // The task it belongs to, its background, and what it needs from the person.
  task: string
  context: string
  text: string
  note: string
  when: string
  steps?: readonly ViewStep[]
  // What kind of answer it wants, and what the pane can offer for it (see ask.ts).
  kind: AskKind
  options: string[]
  command: string | null
  link: string | null
  // Answered in the agent's own window (a native prompt, a tool approval): the options are listed, and no reply is offered.
  native?: NativeAsk
  // From an agent's hook turn block (`source=turns`): its note is the question as asked (#1829).
  isNoteAsked?: true
  // here: this session's, answered from the pane · other: another live session's, answered
  // there · manual: a hand-kept step, ticked from the pane
  where: 'here' | 'other' | 'manual'
  // The agent of another session's block when it is not Claude, else ''.
  agent: string
  // The block id of the session that asked, named in the reply hint: several sessions often
  // share one folder, so the folder alone does not say where to answer. '' for a hand-kept step.
  session: string
  // The asking session's own id, for the person to copy and find that session in its agent: its
  // `resume=`, else for Claude Code its block id; null when the block left none, and for this
  // session's and hand-kept items. Anyone can write `session=`, so a block id that is not a plain
  // id is never offered for the clipboard.
  sessionId: string | null
  // How that agent reopens a session by this id (`codex resume`), when the id is the agent's own
  // and its command is known; null otherwise.
  resumeVia: string | null
  // That command whole, in the session's folder, ready to paste; null when there is none.
  reopen: string | null
  // What the person's Answered press keeps, to hide the question until the session asks
  // something else (`answeredKey`); '' for a hand-kept step, which is ticked instead.
  hideKey: string
  // A retained source without a current producer is available for review, not a new hide. One kept
  // from an archived block can be hidden (#400): hiding writes only the hidden list, never the source.
  canHide?: boolean
  // Kept for review after its session's block was archived: nothing is running that could be archived.
  isKept?: true
  // A hand-kept step can be ticked from the pane; another session's cannot.
  step: StepRef | null
  // Another agent's session the question came from; null for Claude's and hand-kept ones.
  target: AgentTarget | null
  // The state of that session's block as the row shows it (a stopped or silent one is ended), so the
  // receiver's route is read for the state the session is in, not always for idle (#1351).
  auto?: 'working' | 'waiting' | 'ended'
  isAnswerableEarlier?: true
  // A quiet Codex session without a process record (#1092) keeps its answers and Archive in Earlier.
  mayBeClosed?: true
  archive?: TaskRef
}

// Whether a question's own session may still be at work, so archiving it waits until it stops:
// "Still running" is said only of such a question, never of an ended, kept or review-only one,
// nor of one that can be archived now (#155).
export const isLiveAsk = (item: WaitingItem): boolean =>
  item.where !== 'manual' && item.isKept !== true && item.canHide !== false && item.archive === undefined && item.auto !== 'ended'

// The one thing the top of the pane puts in front of the person: the most pressing thing
// they can act on, chosen in this order: something to answer or do now, work due today or
// overdue, something stuck, then something that waits on someone else.
export type Focus =
  | { type: 'ask'; item: WaitingItem }
  | { type: 'due'; row: TaskRow }
  | { type: 'blocked'; row: TaskRow }

export type TaskRow = {
  nativeSession?: string
  // A Done row's session id under its own key, so sessionRows never reads it as a live row (#2504).
  doneOf?: string
  // idle when the Done row's block waits (state=waiting), is alive (neither stale nor its process gone) and is the only block of
  // its agent that names the session; done when a Claude block finished its Task list (state=done), is fresh and is the only block
  // of its agent that names the session, so serve.ts can check its live receiver's turnRunning word (#2667); absent otherwise.
  // serve.ts reads it only for a session with no live row, and sends from a Done row only when the session reads idle.
  doneState?: 'idle' | 'done'
  at?: number
  dir?: string | null
  key: string
  project: string
  title: string
  context: string
  done: number
  total: number
  status: string
  tone: Tone
  when: string
  isChatReplied?: true
  hasFutureTime?: boolean
  isHere: boolean
  auto: 'working' | 'waiting' | 'ended' | null
  // The row's one derived state (#1317): from hooks/row-state.ts, so the pane,
  // the page, the terminal board and --json all read the same state. Only
  // 'unsure' changes the rendering yet; the rest are computed, not shown.
  // The age is `at`/`when`, as before: now minus the block's last move.
  rowState?: RowState
  // The block itself says state=ended (its session closed). `auto` also reads 'ended' for a finished,
  // stale or silent block, which does not mean the session is closed.
  isRecordedEnded?: true
  // The process check found the session's process gone on this machine (#1595): a close signal, unlike staleness.
  isProcessGone?: true
  steps: ViewStep[]
  // Source positions before display folding, including a next step outside the shown list.
  stepLines?: readonly number[]
  // Every step of an agent's task as the file has it, also those the card folds away.
  written?: string
  // Ticking is available even when an untitled task has no Confirm done action.
  stepTask?: ConfirmRef
  // One cell per step, unfolded, for the progress bar (#1085).
  cells: Cell[]
  // Every open step, unfolded: what a take-over hands on.
  left: string[]
  next: StepRef | null
  due: { date: string; left: string; tone: Tone } | null
  // Another session's pull request, in words (`PR #12 · CI 失敗`), or ''.
  pr: string
  // That pull request's number, for the row that names it beside its project (#1893).
  prNumber?: number
  // The agent whose block this is, when it is not Claude (`codex`), else ''.
  agent: string
  // For an ended session: the command that reopens it, ready to paste.
  resume: string | null
  // The question its session still asks the person, as Waiting on you words it; null when none
  // does or the person marked it answered. A reply to the session is framed as its answer.
  question: string | null
  questions?: WaitingItem[]
  // The line its session left at its last compaction for whoever takes over.
  handoff: string
  // Set when the person may take the row out now: a hand-kept task, or a block whose session
  // ended or stopped. A live session's block is that session's to change.
  archive: TaskRef | null
  confirm?: ConfirmRef | null
  // Another agent's session the row is; null for Claude's and hand-kept ones.
  target: AgentTarget | null
  // The runs this session started for itself, as one line (`+3 runs by Codex, last 20 min ago`);
  // absent when it started none (#399).
  runs?: string
}

// This session's pull request, for the card.
export type PrView = { text: string; url: string; tone: Tone }

export type DoneItem = { key: string; project: string; title: string; when: string; questions?: WaitingItem[] }

// The page and terminal share which live rows need the person. Shelved sessions keep their
// last steps for reference without presenting a blocked step as a live request.
export const rowNeedsYou = (row: TaskRow, isShelved = false): { kind: 'stuck' | 'question'; reason: string } | null => {
  if (isShelved || row.auto === null || row.auto === 'ended') return null
  const blocked = row.steps.find(step => step.status === 'blocked')
  if (blocked !== undefined) return { kind: 'stuck', reason: (blocked.note || blocked.text).replace(/\s+/g, ' ').trim().slice(0, 80) }

  return row.question === null ? null : { kind: 'question', reason: row.question }
}

// Whether a row needs the person now. A question counts while it has its card, by the page's own
// match: copies of one question merge into one card and a later answer can cover an earlier copy,
// so a row's own question may have no card left. `cardIds`, when given, is the cards' identities
// worked out once by the caller, so checking every row does not rematch every card (#192).
export const rowNeedsNow = (row: TaskRow, cards: readonly WaitingItem[], isShelved = false, cardIds?: ReadonlySet<string>): ReturnType<typeof rowNeedsYou> => {
  const needs = rowNeedsYou(row, isShelved)
  if (needs?.kind !== 'question') return needs
  const own = identity(row.agent, false, row.project, row.title, row.dir)

  if (cardIds !== undefined) return cardIds.has(own) ? needs : null
  return cards.some(item => identity(item.agent, false, item.project, item.task, item.dir) === own) ? needs : null
}

// Other work, one group per project, this session's project first; `summary` says it in a
// line (`3 件 · 1 等你 · 1 已停`) for while the list is folded.
export type RowGroup = { project: string; isHere: boolean; rows: TaskRow[]; summary: string }

// The line of counts at the top: what waits on you (here and elsewhere), what is open,
// what is due within two weeks (the 快到期 list), and the steps finished today.
// `queued`: questions whose answer is queued for the session's next turn (#1296). The Claude Code pane sets it from
// the page's message store and leaves them out of `waiting`, as the page, --status and --json do.
export type Overview = { waiting: number; active: number; due: number; today: number; idle: number; stopped: number; queued?: number }

export type View = {
  waitingOthers?: WaitingItem[]
  handledQuestions?: string[]
  now: number
  warning?: string
  isSharedLockBlocked?: true
  // A board script read that kept no copy of the questions it found (a companion file could not be read, or the board
  // had not settled): the server's keep timer reads again instead of counting the board as kept (#2529).
  isUnsaved?: true
  // What happened to a damaged file (#2771). It only explains: no line to act on is replaced or joined by it.
  told?: string
  // The finished hand-kept tasks Clean up can archive (#464).
  details?: string
  // Due finished tasks make Clean up available on the page and pane.
  isCleanable?: true
  // What the board cleared in the last 7 days (retention.ts); absent when it cleared nothing.
  pruned?: string
  current: CurrentView | null
  pr: PrView | null
  overview: Overview
  focus: Focus | null
  waiting: WaitingItem[]
  // Still-open questions the person replied to in chat. The pane can Resolve
  // them from their row, outside the shared Needs you list and count.
  provisional?: WaitingItem[]
  // Questions the person marked answered, until their session asks something else.
  hidden: WaitingItem[]
  reminder?: WaitingItem[]
  older?: WaitingItem[]
  // Unanswered questions of stopped sessions, each counted once; Waiting shows one line.
  stoppedAsking?: number
  hasPendingQuestions?: boolean
  // The runs agents started for themselves that no session is known for, as one folded line
  // (`Background runs: 4, last 20 min ago`); absent when there are none (#399).
  background?: string
  idle: TaskRow[]
  stopped: TaskRow[]
  due: TaskRow[]
  active: TaskRow[]
  groups: RowGroup[]
  recent: DoneItem[]
  recentAsking?: TaskRow[]
  doneRows?: TaskRow[]
  finished?: Array<DoneItem & { at: number; agent: string; isOwn?: true; dir: string | null; sessionId?: string }>
  // Each agent session whose block last said its turn was over (not at work, or its process found gone), Done or not, with that
  // time by the writer's own clock; none for a stamp ahead of the board's. The board refuses an answer queued before it, that
  // no turn took, as moved on (#2431, settleDone in hooks/messaging.ts).
  turnEnds?: Array<{ agent: string; session: string; at: number }>
  unreadable?: string[]
  health?: string[]
}

// The questions an archive of `ref` left on the older shelves. A kept copy holds its project as the
// file had it, so a block under no heading is ''; a hand-kept task has no session.
export const keptQuestionCount = (view: View, ref: TaskRef, s: Strings): number =>
  [...(view.reminder ?? []), ...(view.older ?? [])].filter(item => (item.project || s.uncategorized) === ref.project && item.task === ref.title && (item.session ?? '') === (ref.session ?? '')).length

const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
export const IDLE_MS = 7 * DAY
export const OLDER_SHOWN = 10
// Under each project the most recent blocks show; the rest fold under one "+N more" that opens in place (#922).
export const PROJECT_SHOWN = 5

// A session titled by its folder has its project's name for a title; a row then names it once.
// Case and the path separator do not make two names (#612). The page's script keeps a copy.
export const isSameName = (project: string, title: string): boolean => {
  const key = (name: string): string => name.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

  return key(project) !== '' && key(project) === key(title)
}

export const relativeTime = (then: number, now: number, s: Strings = ZH_TW): string => {
  if (then <= 0) return ''
  const gap = Math.max(0, now - then)
  if (gap < MINUTE) return s.justNow
  if (gap < HOUR) return s.minutesAgo(Math.floor(gap / MINUTE))
  if (gap < DAY) return s.hoursAgo(Math.floor(gap / HOUR))
  if (gap < 2 * DAY) return s.yesterday

  return s.daysAgo(Math.floor(gap / DAY))
}

// `10-31` or `2026-10-31`; a date with no year is the nearest one, at most two months back. Today is the computer's own day.
export const dueDays = (due: string, now: number): number | null => {
  const parts = due.split('-').map(Number)
  const today = new Date(now)
  const [year, month, day] =
    parts.length === 3 ? parts : [today.getFullYear() - 1, parts[0] ?? Number.NaN, parts[1] ?? Number.NaN]
  if (year === undefined || month === undefined || day === undefined) return null
  if ([year, month, day].some(Number.isNaN)) return null
  if (month < 1 || month > 12 || day < 1 || day > 31) return null
  // Both ends are counted as days of UTC, so a change to summer time never makes a day longer or shorter.
  const midnight = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate())
  let target = Date.UTC(year, month - 1, day)
  if (parts.length === 2) for (let next = year + 1; target < midnight - 60 * DAY; next += 1) target = Date.UTC(next, month - 1, day)

  return Math.round((target - midnight) / DAY)
}

const dueLabel = (days: number, s: Strings): { left: string; tone: Tone } => {
  if (days < 0) return { left: s.overdue(-days), tone: 'alert' }
  if (days === 0) return { left: s.dueToday, tone: 'alert' }
  if (days <= 3) return { left: s.daysLeft(days), tone: 'alert' }

  return { left: s.daysLeft(days), tone: days <= 7 ? 'soon' : 'quiet' }
}

// `推薦信 — 等教授回覆` is the step 推薦信 with the note 等教授回覆.
export const splitNote = (text: string): { text: string; note: string } => splitStepText(text)

const DUE_WORDS = /(?:截止|\bdue)[:：\s]*(?:\d{4}[-/])?\d{1,2}[-/]\d{1,2}/gi
// A block's background note, in any language the pane writes: 背景： / Context: / Background:
const CONTEXT = /^(?:背景|Context|Background)\s*[:：]\s*/i

// A block's handoff note, written at its session's last compaction: 交接： / Handoff:
const HANDOFF = /^(?:交接|Handoff)\s*[:：]\s*/i

export const handoffOf = (task: ProgressTask): string => task.notes.find(note => HANDOFF.test(note))?.replace(HANDOFF, '') ?? ''

// A task's background: its `> 背景：` line; for a hand-kept task, its other notes.
export const contextOf = (task: ProgressTask): string => {
  const marked = task.notes.find(note => CONTEXT.test(note))
  if (marked !== undefined) return marked.replace(CONTEXT, '')
  if (task.auto !== null) return ''

  return task.notes
    .filter(note => !HANDOFF.test(note))
    .map(note => note.replace(DUE_WORDS, '').replace(/^[\s·・,，]+|[\s·・,，]+$/g, ''))
    .filter(note => note !== '')
    .join(' · ')
}

// A row cannot certify a different cached task, even when their clocks tie. Compare
// the owner's rendered meaning; translated lifecycle prose is not task content.
export const mirrorMatchesTask = (mirror: ProgressMirror, project: string, task: ProgressTask, s: Strings = ZH_TW): boolean => {
  const rendered = parseProgress(upsertAutoBlock('', mirror, s))[0]
  const source = rendered?.tasks[0]
  if (source === undefined || rendered?.name !== project || source.auto?.session !== task.auto?.session || source.auto?.agent !== task.auto?.agent) return false
  const steps = (one: ProgressTask): string => JSON.stringify(one.steps.filter(step => step.status !== 'cancelled').map(step => [step.text, step.status, step.depth]))
  return source.title === task.title && steps(source) === steps(task) && contextOf(source) === contextOf(task) && handoffOf(source) === handoffOf(task)
}

// The words a step shows. A step an agent wrote as a whole JSON record has none of its own
// (`recordStepWords`), so the person reads its text field or a plain line, never the braces,
// ids and paths inside. A hand-kept task's steps are the person's own words and stay as written,
// which also keeps a press on one matching the line the file holds.
const shownStep = (task: ProgressTask, step: ProgressStep, s: Strings): { text: string; note: string } => {
  const words = task.auto === null ? null : recordStepWords(step.text, s)

  return words === null ? splitNote(ownNoteWords(task, step, s)) : { text: words, note: '' }
}

// `isAsked` leaves out a question the person marked answered.
const stepPhrase = (task: ProgressTask, s: Strings, isAsked: (index: number) => boolean = () => true): { status: string; tone: Tone } => {
  const blocked = task.steps.find(step => step.status === 'blocked')
  if (blocked !== undefined) return { status: s.stuck(shownStep(task, blocked, s).text), tone: 'alert' }
  const waiting = task.steps.find((step, index) => step.status === 'waiting' && isAsked(index))
  if (waiting !== undefined) return { status: s.waitsOnYou(shownStep(task, waiting, s).text), tone: 'warn' }
  const running = task.steps.find(step => step.status === 'running')
  if (running !== undefined) return { status: s.runningStep(shownStep(task, running, s).text), tone: 'running' }
  const current = task.steps[currentStepIndex(task)]
  if (current === undefined) return { status: s.noSteps, tone: 'quiet' }
  const words = task.auto === null ? current.text : recordStepWords(current.text, s) ?? ownNoteWords(task, current, s)

  return { status: current.status === 'doing' ? s.doingStep(words) : s.nextStep(words), tone: 'quiet' }
}

// Every status a glyph carries is also said in words.
const suffixOf = (status: ProgressStepStatus, s: Strings): string => {
  if (status === 'cancelled') return s.suffixCancelled
  if (status === 'waiting') return s.suffixWaiting
  if (status === 'running') return s.suffixRunning
  if (status === 'blocked') return s.suffixBlocked

  return ''
}

// Long lists keep the open steps in view: finished ones fold into one line, and past
// `room` open steps the rest fold into a count. The step at work and the first stuck one
// are never among the rest: each surface looks for them in this list.
export const foldSteps = (steps: readonly ViewStep[], room = 6, s: Strings = ZH_TW): ViewStep[] => {
  if (steps.length <= room + 1) return [...steps]
  const done = steps.filter(step => step.status === 'done' || step.status === 'cancelled')
  const open = steps.filter(step => step.status !== 'done' && step.status !== 'cancelled')
  const kept = [open.find(step => step.isCurrent), open.find(step => step.status === 'blocked')]
  const others = open.filter(step => !kept.includes(step))
  const places = room - (open.length - others.length)
  const shown = open.filter(step => kept.includes(step) || others.indexOf(step) < places)
  const rest = open.length - shown.length

  return [
    ...(done.length === 0
      ? []
      : [{ text: s.foldedDone(done.length), note: '', status: 'done' as const, depth: 0, isCurrent: false, number: null, line: null, raw: '' }]),
    ...shown,
    ...(rest === 0 ? [] : [{ text: s.foldedRest(rest), note: '', status: 'todo' as const, depth: 0, isCurrent: false, number: null, line: null, raw: '' }]),
  ]
}

const currentOf = (mirror: ProgressMirror, s: Strings): CurrentView | null => {
  if (mirror.tasks.length === 0) return null
  const doing = doingTask(mirror)
  const isReplied = mirror.replied !== undefined && Number.isFinite(mirror.replied) && (mirror.updated === null || mirror.replied >= (mirror.updated ?? 0))
  const hasChatReply = (task: ProgressMirror['tasks'][number]): boolean => isReplied && task.native === undefined && waitsOnYou(mirror, task)
  const waitingYou = mirror.tasks.find(task => waitsOnYou(mirror, task) && !hasChatReply(task))
  const blocked = mirror.tasks.find(task => task.status !== 'completed' && task.blocked !== null)
  const done = mirror.tasks.filter(task => task.status === 'completed' && !task.handoffTo).length
  // A session that only stopped asked nothing, so its line is quiet; a question has a line of its own below (#221).
  let status = s.waitingNext
  let tone: Tone = 'quiet'
  if (mirror.state === 'done') {
    status = s.allDone
  } else if (waitingYou !== undefined) {
    status = s.waitsOnYou(waitingYou.subject)
    tone = 'warn'
  } else if (blocked !== undefined) {
    status = s.stuck(blocked.blocked || blocked.subject)
    tone = 'alert'
  } else if (isReplied) {
    status = mirror.isTurnRunning ? s.answeredWorking : s.answeredWaiting
  } else if (mirror.state === 'working') {
    status = doing === undefined ? ((mirror.backgroundJobs ?? 0) > 0 && !mirror.isTurnRunning ? s.backgroundRunning : s.claudeWorking) : s.doingStep(doing.activeForm || doing.subject)
    tone = 'accent'
  }
  const steps = mirror.tasks.map((task, index) => {
    const hasAnswer = isAnswered(mirror, task) || hasChatReply(task)
    let stepStatus: ProgressStepStatus = task.handoffTo ? 'cancelled' : task.status === 'completed' ? 'done' : 'todo'
    if (task.status !== 'completed') {
      if (task.blocked !== null) stepStatus = 'blocked'
      else if (task.waiting === 'you' && !hasAnswer) stepStatus = 'waiting'
      else if (task.waiting === 'run') stepStatus = 'running'
      else if (task.status === 'in_progress') stepStatus = 'doing'
    }
    const note = task.handoffTo ? s.transferredTo(task.handoffTo) : stepStatus === 'blocked' ? (task.blocked ?? '') : stepStatus === 'done' ? '' : hasAnswer ? s.answeredNote : (task.why ?? '')
    return {
      text: `${task.subject}${suffixOf(stepStatus, s)}`,
      note,
      status: stepStatus,
      ...(hasChatReply(task) ? { isReplyPending: true as const } : {}),
      depth: 0,
      isCurrent: task === doing,
      number: index + 1,
      line: null,
      raw: '',
    }
  })

  const active =
    steps.find(one => one.isCurrent)?.text ??
    steps.find(one => one.status !== 'done' && one.status !== 'cancelled')?.text

  return {
    state: mirror.state,
    project: mirror.project,
    branch: mirror.branch,
    title: mirror.title || fallbackTitle(mirror),
    context: contextFor(mirror),
    status,
    tone,
    done,
    total: mirror.tasks.filter(task => !task.handoffTo).length,
    steps: foldSteps(steps, 6, s),
    ...(active === undefined ? {} : { currentStep: active }),
    cells: cellsOf(withCurrent(steps)),
  }
}

// How each agent reopens one of its sessions by the id its hook reports: the words before the
// id. Only where that id is the one the command takes; other agents' ids are offered to find the
// session in their own list.
// A Map, so an agent named like an object's own property (`constructor`) finds nothing.
const RESUME_VIA: ReadonlyMap<string, string> = new Map([
  ['claude', 'claude --resume'],
  ['codex', 'codex resume'],
  ['grok', 'grok -r'],
  ['gemini', 'gemini --resume'],
  ['hermes', 'hermes --resume'],
  ['opencode', 'opencode -s'],
])

export const resumeVia = (agent: string): string | null => RESUME_VIA.get(agent === '' ? 'claude' : agent) ?? null

// How another agent's session is named at a glance: the start of its own id, or for an id in
// parts (Hermes Agent's date_time_code, OpenCode's ses_…) the start of its last part, since the
// first part is the same for many sessions.
const sessionName = (id: string): string => {
  const last = id.slice(id.lastIndexOf('_') + 1)
  return shortId(last === '' ? id : last)
}

// The agent as the person knows it, in the words that tell them where to look.
export const agentName = (agent: string): string => (agent === '' || agent === 'claude' ? 'Claude Code' : agent)

// User-facing hints name tasks and agents. Exact ids stay in internal bindings and in the
// resume command copied on demand. `withCommand` false omits it on the LAN page. `hasBrand`: the
// agent is named by its brand name (the pane and the page), else by its slug (the terminal board).
export type ReplyHint = { where: string; back: string; note: string; reopen: string | null }
export const replyHint = (item: WaitingItem, s: Strings, withCommand = true, hasBrand = false): ReplyHint => {
  if (item.where !== 'other') return { where: '', back: '', note: '', reopen: null }
  const reopen = withCommand && item.sessionId !== null ? item.reopen : null

  return {
    where: s.replyElsewhere(item.task, '', hasBrand ? agentLabel(item.agent, s) : item.agent),
    back: '',
    note: '',
    reopen,
  }
}

// The way back as one run of words, for a surface that wraps them; a Chinese sentence runs on
// after its full stop with no space.
export const wayBackText = (hint: ReplyHint): string =>
  hint.note === '' ? hint.back : `${hint.back}${hint.back.endsWith('。') ? '' : ' '}${hint.note}`

// Reopens an ended session where it ran: PowerShell for a Windows folder, a POSIX shell
// otherwise. Both quote the folder, so spaces and quotes in it survive; PowerShell takes the
// curly single quotes for quotes too, so those are doubled as well. A folder that is not a
// whole path is left out, so `cd` never reads it as a flag (`-`). Null for an agent whose
// resume by id is not known.
export const resumeCommand = (sessionId: string, dir: string | null, agent = 'claude'): string | null => {
  const via = resumeVia(agent)
  if (via === null) return null
  const resume = `${via} ${sessionId}`
  if (dir === null || dir === '') return resume
  if (/^[A-Za-z]:[\\/]|\\/.test(dir)) return `Set-Location -LiteralPath '${dir.replace(/['\u2018-\u201b]/g, '$&$&')}'; ${resume}`
  if (!dir.startsWith('/')) return resume

  return `cd '${dir.replace(/'/g, "'\\''")}' && ${resume}`
}

const autoPr = (auto: ProgressAuto | null, s: Strings): string => {
  if (auto === null || auto.pr === null) return ''
  return [`PR #${auto.pr}`, ciWords(auto.ci, 0, s)].filter(part => part !== '').join(' · ')
}

const prView = (mine: ProgressMirror | null, s: Strings): PrView | null => {
  const pr = mine?.pr ?? null
  if (pr === null) return null
  const tone: Tone =
    pr.state !== 'open'
      ? 'quiet'
      : pr.ci === 'fail'
        ? 'alert'
        : pr.review === 'changes'
          ? 'warn'
          : pr.ci === 'pending'
            ? 'accent'
            : 'quiet'

  return { text: prWords(pr, s), url: pr.url, tone }
}

// Until the model writes a background, the request itself stands in, cut to one line.
const firstLine = (text: string): string => {
  const line = text.split(/\r?\n/).find(one => one.trim() !== '')?.trim() ?? ''
  const chars = [...line]
  return chars.length > 60 ? `${chars.slice(0, 59).join('')}…` : line
}

// The model's background, else the request itself, unless that is what the title says.
const contextFor = (mirror: ProgressMirror): string => {
  if (mirror.context) return mirror.context
  const request = firstLine(mirror.firstPrompt)
  const title = mirror.title || fallbackTitle(mirror)
  if (title === '') return request

  return request === title || request.startsWith(title.replace(/…$/, '')) ? '' : request
}

// A plan with no step in progress still shows where it stands: its first open step is the current one.
const withCurrent = (steps: readonly ViewStep[]): ViewStep[] => {
  if (steps.some(step => step.isCurrent)) return [...steps]
  const open = steps.findIndex(step => step.status !== 'done' && step.status !== 'cancelled')
  return steps.map((step, index) => (index === open ? { ...step, isCurrent: true } : step))
}

const isRepliedStep = (step: ProgressStep, isReplied: boolean): boolean => isReplied && step.status === 'waiting' && step.native === undefined

const rowCells = (task: ProgressTask, isReplied = false): Cell[] => {
  const current = currentStepIndex(task)

  return cellsOf(task.steps.map((step, index) => ({ status: isRepliedStep(step, isReplied) ? 'todo' : step.status, isCurrent: index === current })))
}

const rowSteps = (task: ProgressTask, s: Strings, isReplied = false): ViewStep[] => {
  const current = currentStepIndex(task)

  return foldSteps(
    task.steps.map((step, index): ViewStep => {
      const isReplyPending = isRepliedStep(step, isReplied)
      return {
        ...shownStep(task, step, s),
        status: isReplyPending ? 'todo' : step.status,
        ...(isReplyPending ? { isReplyPending: true as const } : {}),
        depth: step.depth,
        isCurrent: index === current,
        number: index + 1,
        line: step.line,
        raw: step.raw,
      }
    }),
    5,
    s,
  )
}

// This session's own steps that wait on the person: answered right from the pane.
const ownWaiting = (mine: ProgressMirror, stable?: Readonly<Record<string, string>>, scope = questionScope(mine.project, mine.agent || 'claude', shortId(mine.sessionId))): WaitingItem[] => {
  const title = mine.title || fallbackTitle(mine)
  const context = contextFor(mine)
  // Keyed on the steps this session's block marks [?]: a blocked one is written [!], which no
  // other reader lists as a question, so it cannot be marked answered.
  const keys = askKeys(
    shortId(mine.sessionId),
    mine.tasks.map(task => (waitsOnYou(mine, task) && task.blocked === null ? stepWords(task).trim() : null)),
  )

  return mine.tasks
    .map((task, index) => ({ task, hideKey: stable?.[questionSlot(scope, index)] ?? keys[index] ?? '' }))
    .filter(({ task }) => waitsOnYou(mine, task))
    .map(({ task, hideKey }) => ({
      key: `mine::${task.id}`,
      ...(task.id === 'approval' ? { isApproval: true as const } : {}),
      project: mine.project,
      dir: mine.cwd || null,
      task: title,
      context,
      text: task.subject,
      note: task.why ?? '',
      when: '',
      ...askOf(task.subject, task.why ?? '', {
        ask: task.ask ?? undefined,
        // A list the task gave and the board refuses is its own state: `askOf` then offers no
        // answer buttons, neither choices nor a yes and no read from the question's words (#1277).
        // An explicitly refused list routes through the same refusal, so the gate never falls
        // through to a wait action for a refused "Wait for…" subject (#1500).
        options: refusesList(task) ? optionsGiven([]) : (task.options ?? []).length > 0 ? optionsGiven(validOptions(task.options)) : undefined,
        command: task.command ?? undefined,
        link: task.link ?? undefined,
        // Choices guessed from the task's own words, bound to them: without the binding the
        // question gets the reply box, never buttons read from its words (#1500).
        guessed: task.guessed,
        producer: questionToken(task),
      }),
      ...(task.native === undefined ? {} : { native: task.native }),
      where: 'here' as const,
      agent: '',
      session: shortId(mine.sessionId),
      sessionId: null,
      nativeSession: mine.sessionId,
      resumeVia: null,
      reopen: null,
      hideKey,
      step: null,
      target: null,
    }))
}

// Each step's key when it asks the person ('' when it does not): the session that asked, the
// step's place in that block (from 1) and its words as the block holds them. The same in the
// asking session's pane (from its Task list) and in every other reader (from its block); new as
// soon as the session words the step anew, and never another step's, even one worded alike.
export const askKeys = (session: string, texts: ReadonlyArray<string | null>): string[] =>
  texts.map((text, index) => (text === null ? '' : `${session} ${index + 1} ${text}`))

const blockKeys = (task: ProgressTask): string[] =>
  task.auto === null ? task.steps.map(() => '') : askKeys(task.auto.session, task.steps.map(step => (step.status === 'waiting' ? step.text : null)))

// The questions marked answered live beside progress.md (`progress-answered.json`), so every
// pane on this machine and the board script read the same list; nothing goes into the blocks,
// which stay their sessions' to change.
export const answeredPath = (path: string): string => `${path.replace(/\.md$/i, '')}-answered.json`

// How long a list that is not JSON is taken for another write caught half-way.
const HALF_WRITE_MS = 5000

// Null for text that is not JSON and was written less than HALF_WRITE_MS ago (`age`): read it
// again rather than write over it. Older, or dated well ahead of this clock, it is broken: it
// reads as none, so it only shows the questions again, and the next press writes over it. So
// does anything but a list of strings.
export const parseAnswered = (text: string, age = 0): string[] | null => {
  if (text.trim() === '') return []
  try {
    const data: unknown = JSON.parse(text)
    const list = data !== null && typeof data === 'object' && 'answered' in data ? data.answered : null
    return Array.isArray(list) ? list.filter((one): one is string => typeof one === 'string' && one !== '') : []
  } catch {
    return Math.abs(age) < HALF_WRITE_MS ? null : []
  }
}

// The marks still wanted: one whose session's block is in the file but no longer asks it goes,
// so the same words asked again later show. A session with no block in the file yet keeps its
// marks (the pane can show its own question before its block is written).
export const keptAnswered = (answered: readonly string[], projects: readonly ProgressProject[]): string[] => {
  const sessions = new Set<string>()
  const asked = new Set<string>()
  for (const project of projects) {
    for (const task of project.tasks) {
      if (task.auto === null) continue
      sessions.add(task.auto.session)
      for (const key of blockKeys(task)) if (key !== '') asked.add(key)
    }
  }

  return answered.filter(key => !sessions.has(key.slice(0, key.indexOf(' '))) || asked.has(key))
}

// The list after one press: only the pressed questions change. A press can come from a view a
// moment old, so marks whose question left the file are dropped by keptAnswered once the file
// holds still, not here.
export const withAnswered = (answered: readonly string[], keys: readonly string[], isHidden: boolean): string[] => {
  const kept = answered.filter(one => !keys.includes(one))

  return isHidden ? [...kept, ...keys] : kept
}

export const answeredJson = (answered: readonly string[]): string => `${JSON.stringify({ answered }, null, 2)}\n`

export const seenPath = (path: string): string => `${path.replace(/\.md$/i, '')}-seen.json`

const SEEN_MAX = 500
// One reserved entry in progress-seen.json (#464): when a reader that records first ran with the 3-day
// rule. A finished hand-kept task's 3 days count from the later of this and its own first observation,
// so tasks an earlier release saw done long ago get their 3 days from the upgrade. Absent = unknown.
export const SWEEP_ARMED_KEY = sha256('hand-kept-sweep-armed')
const hasTime = (time: unknown): time is number => typeof time === 'number' && Number.isFinite(time) && time > 0
const isFutureKey = (key: string): boolean => /^future:[0-9a-f]{64}$/.test(key)

// Notes and indentation do not mean the task's work changed.
export const taskFingerprint = (project: string, task: ProgressTask): string =>
  sha256(JSON.stringify([project, task.title, task.steps.map(step => [step.status, step.text.trim()])]))

// Whether the text is a seen file this reader understands: empty, or JSON holding a `seen` object. A
// sweep that must write nothing on a file it cannot read (the page's, #464) stops on anything else.
export const isSeenText = (text: string): boolean => {
  if (text.trim() === '') return true
  try {
    const data: unknown = JSON.parse(text)
    const list = data !== null && typeof data === 'object' && 'seen' in data ? data.seen : null
    return list !== null && typeof list === 'object' && !Array.isArray(list)
  } catch {
    return false
  }
}

export const parseSeen = (text: string, age = 0): Record<string, number> | null => {
  if (text.trim() === '') return {}
  try {
    const data: unknown = JSON.parse(text)
    const list = data !== null && typeof data === 'object' && 'seen' in data ? data.seen : null
    if (list === null || typeof list !== 'object' || Array.isArray(list)) return {}
    const entries = Object.entries(list).filter(([, time]) => hasTime(time))
    // The writer bounds absent clock entries. A present update's baseline must survive
    // decoding even when the board has more rows than the manual observation cache.
    return Object.fromEntries([
      ...entries.filter(([key]) => key === SWEEP_ARMED_KEY || isFutureKey(key)),
      ...entries.filter(([key]) => key !== SWEEP_ARMED_KEY && /^[0-9a-f]{64}$/.test(key)).slice(0, SEEN_MAX),
    ])
  } catch {
    return Math.abs(age) < HALF_WRITE_MS ? null : {}
  }
}

// Earliest wins when two readers merge: a lost race only makes a task look fresher,
// never hides it early. Keep this reader's observations across write retries.
// Tasks the file no longer holds are kept, after the ones it holds, unless `isSettled`: one
// read of a file caught empty or half-written must not reset every task's age, so they are
// dropped only once the file has held still.
export const withSeen = (
  seen: Readonly<Record<string, number>>,
  projects: readonly ProgressProject[],
  now: number,
  other: Readonly<Record<string, number>> = {},
  isSettled = false,
  isArming = false,
): Record<string, number> => {
  const entries = new Map<string, number>()
  const presentClocks = new Set<string>()
  const earliest = (key: string): number | undefined => {
    const times = [seen[key], other[key]].filter(hasTime)
    return times.length > 0 ? Math.min(...times) : undefined
  }
  // A time on a clock that ran ahead would keep every task from ever being due: it counts as unknown.
  const held = earliest(SWEEP_ARMED_KEY)
  const armedBefore = held !== undefined && held - now <= FUTURE_SKEW_MS ? held : undefined
  for (const project of projects) {
    for (const task of project.tasks) {
      if (task.auto !== null && hasTime(task.auto.updated)) {
        // The same update keeps its first local observation through clock catch-up.
        const key = futureTimeKey(task.auto)
        const first = earliest(key)
        if (first !== undefined || task.auto.updated - now > FUTURE_SKEW_MS) {
          entries.set(key, first ?? now)
          presentClocks.add(key)
        }
        continue
      }
      const key = taskFingerprint(project.name, task)
      const time = earliest(key) ?? now
      if (hasTime(time)) entries.set(key, time)
    }
  }
  if (!isSettled) {
    for (const key of [...Object.keys(seen), ...Object.keys(other)]) {
      const time = earliest(key)
      if (!entries.has(key) && time !== undefined) entries.set(key, time)
    }
  }
  const clocks = [...entries].filter(([key]) => isFutureKey(key))
  // An empty read proves no update disappeared and cannot add new clock observations.
  const keptClocks = projects.length === 0 && !isSettled ? clocks : [
    ...clocks.filter(([key]) => presentClocks.has(key)),
    ...clocks.filter(([key]) => !presentClocks.has(key)).slice(0, SEEN_MAX),
  ]
  const rest = [
    ...keptClocks,
    ...[...entries].filter(([key]) => key !== SWEEP_ARMED_KEY && !isFutureKey(key)).slice(0, SEEN_MAX),
  ]
  // The reserved entry is first written with an observation it belongs to, so a board with
  // nothing to observe leaves no file behind.
  const armed = armedBefore ?? (isArming && rest.length > 0 ? now : undefined)
  return Object.fromEntries([...(armed === undefined ? [] : [[SWEEP_ARMED_KEY, armed] as const]), ...rest])
}

// When a finished hand-kept task counts as seen done for the 3-day rule; undefined while either time
// is unknown or in the future, so nothing is counted or moved on a guess.
export const handKeptSeenAt = (seen: Readonly<Record<string, number>>, project: string, task: ProgressTask, now: number): number | undefined => {
  const armed = seen[SWEEP_ARMED_KEY]
  if (!hasTime(armed) || armed > now) return undefined
  const observed = seen[taskFingerprint(project, task)]
  return hasTime(observed) && observed <= now ? Math.max(observed, armed) : undefined
}

export const seenJson = (seen: Readonly<Record<string, number>>): string => `${JSON.stringify({ seen }, null, 2)}\n`

// The sidecar remembers task fingerprints; the completion view uses legacy title keys.
// Missing times stay unknown, and a shared title keeps the oldest possible observation.
export const manualDoneSeen = (projects: readonly ProgressProject[], seen: Readonly<Record<string, number>>, now: number, s: Strings = ZH_TW): Record<string, number | null> => {
  const done: Record<string, number | null> = {}
  for (const project of projects) for (const task of project.tasks) {
    if (task.auto !== null || !isTaskComplete(task)) continue
    const key = doneKey(project.name || s.uncategorized, task.title || s.unnamed)
    const held = seen[taskFingerprint(project.name, task)]
    const at = hasTime(held) && held <= now ? held : null
    const previous = done[key]
    done[key] = previous === null || at === null ? null : Math.min(previous ?? at, at)
  }
  return done
}

const whereRank = (item: WaitingItem): number => (item.where === 'here' ? 0 : 1)

// The agents of some runs as a person names them (`Codex / Claude Code`), the busiest first.
const runAgents = (group: RunGroup, s: Strings): string => group.agents.map(agent => s.agentNames[agent] ?? agentName(agent)).join(' / ')
const runsText = (group: RunGroup, now: number, s: Strings): string => s.runsLine(group.count, runAgents(group, s), relativeTime(group.last, now, s))

// What one view build saved by count, for the budget test: the per-view indexes
// answer lookups with one hash probe each instead of rescanning the ledger, and
// the per-task memos answer a repeated question once instead of once per scan.
// Only filled when the caller asks for it; nothing else reads it.
export type ViewIndexCounts = {
  indexRecords: number
  indexLookups: number
  memoReused: number
}

export const buildView = (
  projects: readonly ProgressProject[],
  here: readonly string[],
  mine: ProgressMirror | null,
  now: number,
  today = 0,
  // When the pane first saw each hand-kept task done (by doneKey); one it has not seen counts
  // as done just now. An explicit null means its completion time is unknown.
  doneSeen: Readonly<Record<string, number | null>> = {},
  s: Strings = ZH_TW,
  // Questions the person marked answered on this machine (by answeredKey): kept out of Waiting
  // on you, its count and the focus, and listed under `hidden` instead.
  answered: readonly string[] = [],
  seen: Readonly<Record<string, number>> = {},
  questions?: QuestionLedger,
  proofs: QuestionProofs | null = { retired: [], consumed: [] },
  pending: readonly PendingTurn[] = [],
  frozen: ReadonlySet<string> = new Set(),
  observe: typeof observeQuestions = observeQuestions,
  staleMs: number = STALE_MS,
  counts?: ViewIndexCounts,
  // Blocks whose claimed live process is gone on this machine (#1092): their
  // rows are treated as stopped/ended, like stale ones. The set holds block
  // keys built by blockKey(auto), worked out per read by the shell and passed
  // in as data.
  gone: ReadonlySet<string> = new Set(),
  // Block questions a Hide on their folded card acknowledged (#1829): read as hidden, as if the block's own
  // card had been hidden. Only buildView's second pass passes these.
  alsoHidden: ReadonlySet<string> = new Set(),
): View => {
  // How many blocks of one agent name each session, counted before the fold below drops a twin or a run and before a quiet
  // block reads as ended (#2504): a Done row speaks for its session only when its block is the only one that names it.
  // A Claude Done row can send, so a Claude block is counted by the short id of every id it carries (its block id and its
  // full id): a block that names the session by its full id, its short id or both always shares it (round cap of #2515),
  // and two Claude sessions whose ids share their first eight characters offer no Send from Done. The page sends to no other
  // agent's Done row by itself (an ended Codex or Grok one can be resumed with `--allow-resume`), so blocks with a full id
  // (resume= or a session= longer than eight characters) are counted by that id and do not collide on a shared
  // eight-character prefix (#2668). A block with a short id only still shares it with every block whose resume= has it as its
  // first eight characters or that has the same session=, and a full id that is also the whole session= of another block names
  // two of them.
  const claudeNames = new Map<string, number>()
  const fullNames = new Map<string, number>()
  const fullShortAliases = new Map<string, number>()
  const shortOnlyNames = new Map<string, number>()
  const blockNames = new Map<string, number>()
  const bumpName = (map: Map<string, number>, key: string): void => { map.set(key, (map.get(key) ?? 0) + 1) }
  const blockShape = (auto: ProgressAuto) => {
    const agent = auto.agent || 'claude'
    if (agent === 'claude') {
      return { kind: 'claude' as const, keys: new Set([auto.resume, auto.session].flatMap(id => id === null ? [] : [`claude\n${shortId(id)}`])) }
    }
    if (auto.resume === null && auto.session.length <= 8) {
      return { kind: 'short' as const, key: `${agent}\n${auto.session}` }
    }
    const full = new Set((auto.resume === null ? [auto.session] : auto.session.length > 8 ? [auto.resume, auto.session] : [auto.resume]).map(id => `${agent}\n${id}`))
    const aliases = new Set((auto.resume === null ? [] : [shortId(auto.resume), ...(auto.session.length > 8 ? [] : [auto.session])]).map(id => `${agent}\n${id}`))
    return { kind: 'full' as const, full, aliases, block: `${agent}\n${auto.session}` }
  }
  for (const project of projects) {
    for (const task of project.tasks) {
      if (task.auto === null) continue
      const shape = blockShape(task.auto)
      if (shape.kind === 'claude') for (const key of shape.keys) bumpName(claudeNames, key)
      else if (shape.kind === 'short') bumpName(shortOnlyNames, shape.key)
      else {
        for (const key of shape.full) bumpName(fullNames, key)
        for (const key of shape.aliases) bumpName(fullShortAliases, key)
        bumpName(blockNames, shape.block)
      }
    }
  }
  const isOnlyBlock = (auto: ProgressAuto): boolean => {
    const shape = blockShape(auto)
    if (shape.kind === 'claude') return [...shape.keys].every(key => claudeNames.get(key) === 1)
    if (shape.kind === 'short') return shortOnlyNames.get(shape.key) === 1 && (fullShortAliases.get(shape.key) ?? 0) === 0
    return [...shape.full].every(key => fullNames.get(key) === 1 && (blockNames.get(key) ?? 0) === (key === shape.block ? 1 : 0))
      && [...shape.aliases].every(key => (shortOnlyNames.get(key) ?? 0) === 0)
  }
  // A run an agent started for itself is no row and asks no one (#399); the older block of a twin
  // pair is no second row. What is left is what the rows, the questions and the counts read.
  const folded = foldRuns(projects, { now, staleMs, gone, seen })
  const twinsByWinner = new Map<ProgressTask, Array<{ project: ProgressProject; task: ProgressTask }>>()
  const winnerProjects = new Map<ProgressTask, ProgressProject>()
  const extraByProject = new Map<string, ProgressTask[]>()
  for (const dup of folded.duplicates) {
    if (dup.winner === undefined) continue
    const list = twinsByWinner.get(dup.winner.task)
    winnerProjects.set(dup.winner.task, dup.winner.project)
    if (list === undefined) twinsByWinner.set(dup.winner.task, [{ project: dup.project, task: dup.task }])
    else list.push({ project: dup.project, task: dup.task })
    if (dup.winner.task.auto?.state !== 'done' && !isTaskComplete(dup.winner.task) && dup.task.steps.some(step => step.status === 'waiting')) {
      const extra = extraByProject.get(dup.project.name)
      if (extra === undefined) extraByProject.set(dup.project.name, [dup.task])
      else extra.push(dup.task)
    }
  }
  const observeProjects = extraByProject.size === 0 ? folded.projects : [
    ...folded.projects.map(p => ({ ...p, tasks: [...p.tasks, ...(extraByProject.get(p.name) ?? [])] })),
    ...[...extraByProject.entries()].filter(([n]) => folded.projects.every(p => p.name !== n)).map(([name, tasks]) => ({ name, tasks })),
  ]
  const observed = questions === undefined ? null : observe(questions, observeProjects, mine, answered, now, false, 'preview', proofs ?? { retired: [], consumed: [] }, pending, [], frozen)
  const scopeOf = questionScopes(projects, mine, observed?.ledger ?? questions)
  // A kept copy of a question its block has since dropped is answered when another block of the
  // twin pair ticked it in a write at or after the question was asked (#1829). An older tick
  // answers no later ask. A question a block still asks is never hidden by a twin's tick: the board
  // has no time for the tick itself, only for the block's last write (#2102).
  const twinAnswered = new Map<string, Map<string, number>>()
  for (const [winner, losers] of twinsByWinner) {
    const winnerProject = winnerProjects.get(winner)
    if (winnerProject === undefined) continue
    const pair = [{ project: winnerProject, task: winner }, ...losers]
    const done = new Map<string, number>()
    for (const { task } of pair) {
      const at = task.auto?.updated
      if (at === undefined || !Number.isFinite(at)) continue
      for (const step of task.steps) {
        if (step.status !== 'done') continue
        const parts = splitNote(step.text)
        for (const words of askWords(parts.text, parts.note, task.auto?.source === 'turns')) done.set(words, Math.max(done.get(words) ?? at, at))
      }
    }
    if (done.size === 0) continue
    for (const { project, task } of pair) {
      if (task.auto === null) continue
      twinAnswered.set(scopeOf(project.name, task.auto.agent, task.auto.session, task.auto.resume), done)
    }
  }
  // When a question was asked: its block's write time in the saved copy, else when the board first saw it.
  const askedAt = (record: QuestionRecord): number => {
    const source = record.source
    const written = source?.kind === 'block' ? sourceSnapshot(source.data)?.auto?.updated : undefined
    const sourceAt = source === undefined ? undefined : inboxQuestionOrigin(source)?.at
    const known = questionTime(written ?? sourceAt, record.firstObserved)
    return record.firstObserved > 0 ? Math.min(known, record.firstObserved) : known
  }
  const marked = new Set([...(proofs === null ? [] : observed?.marked ?? answered), ...alsoHidden])
  const records = observed?.ledger.records ?? []
  const recordsById = new Map(records.map(record => [record.id, record]))
  // Bindings only: with no saved ledger, one more pass over an empty one supplies the guessed
  // bindings the ask sites read, and nothing else reads it — keys, counts and the hidden list
  // keep the ledger-less shape they always had, keyed by the block's own words (#1500).
  const bound = observed ?? observe(emptyQuestions(), observeProjects, mine, answered, now, false, 'preview', proofs ?? { retired: [], consumed: [] }, pending, [], frozen)
  const boundById = new Map(bound.ledger.records.map(record => [record.id, record]))
  const guessedFor = (key: string | undefined) => key === undefined ? undefined : (recordsById.get(key) ?? boundById.get(key))?.guessed
  if (counts !== undefined) counts.indexRecords += records.length
  // The frozen-scope lookup, built once: filtering the whole ledger for every frozen task
  // rescanned the ledger once per task (#192). Scope, like the other record keys, never
  // changes during a view build, so the lists stay correct for the whole call.
  const recordsByScope = frozen.size === 0 ? null : new Map<string, QuestionRecord[]>()
  if (recordsByScope !== null) for (const record of records) {
    const list = recordsByScope.get(record.scope)
    if (list === undefined) recordsByScope.set(record.scope, [record])
    else list.push(record)
  }
  if (counts !== undefined && recordsByScope !== null) counts.indexRecords += records.length
  const waiting: WaitingItem[] = []
  const provisional: WaitingItem[] = []
  const inactiveHidden: WaitingItem[] = []
  const due: Array<TaskRow & { days: number }> = []
  const active: Array<TaskRow & { rank: number; order: number }> = []
  const recent: Array<DoneItem & { at: number }> = []
  const finished: NonNullable<View['finished']> = []
  const turnEnds: NonNullable<View['turnEnds']> = []
  const doneRows: TaskRow[] = []
  const idle: TaskRow[] = []
  const stopped: Array<{ row: TaskRow; updated: number }> = []
  const completed: Array<{ row: TaskRow; updated: number; recent: DoneItem & { at: number } | null }> = []
  const inactiveScopes = new Map<string, number>()
  const liveScopes = new Set<string>()
  const unreadable = new Set<string>()
  for (const scope of frozen) {
    try {
      const parts: unknown = JSON.parse(scope)
      if (!Array.isArray(parts) || parts.length !== 3 || !parts.every(part => typeof part === 'string')) continue
      unreadable.add(parts[1] || 'claude')
    } catch {}
  }
  let order = 0
  // The parents whose rows carry their runs line; the runs of any other go to the background line.
  const placed = new Set<ProgressTask>()
  // The runs of the session this view belongs to: its row is the current card, not a listed row.
  let ownRuns: RunGroup | null = null
  // A run's own question is no question for anyone: its saved records stay in the ledger but are not asked again.
  const keptTasks = new Set(folded.projects.flatMap(project => project.tasks))
  const keptScopes = new Set(folded.projects.flatMap(project => project.tasks.flatMap(task => task.auto === null ? [] : [scopeOf(project.name, task.auto.agent, task.auto.session, task.auto.resume)])))
  const foldedScopes = new Set(projects.flatMap(project => project.tasks.flatMap(task => task.auto === null || keptTasks.has(task) ? [] : [scopeOf(project.name, task.auto.agent, task.auto.session, task.auto.resume)])).filter(scope => !keptScopes.has(scope)))
  const repeats = new Map<string, number>()
  const usedKeys = new Set<string>()
  const nextKey = (base: string): string => {
    let repeat = repeats.get(base) ?? 0
    let key = repeat === 0 && !usedKeys.has(base) ? base : `${base}#${Math.max(2, repeat + 1)}`
    while (usedKeys.has(key)) {
      repeat = Math.max(repeat + 1, Number(key.slice(key.lastIndexOf('#') + 1)) || 0) + 1
      key = `${base}#${repeat}`
    }
    repeats.set(base, repeat || 1)
    usedKeys.add(key)
    return key
  }
  const repliedQuestions = new Set<string>()
  const replyRows = new Map<string, { key: string; at: number }>()
  const replyFor = (agent: string, id: string, session: string | undefined, at: number) => {
    const row = session === undefined || replyRows.size === 0 ? undefined : replyRows.get(partsKey3(agent, id, session))
    return row !== undefined && row.at > at ? row : undefined
  }
  // How many tasks share each project and title, counted once rather than for every row (#371).
  const twins = new Map<string, number>()
  for (const project of projects) {
    for (const task of project.tasks) {
      const twin = partsKey2(project.name || s.uncategorized, task.title)
      twins.set(twin, (twins.get(twin) ?? 0) + 1)
    }
  }
  // The AI that wrote a hand-kept task: the trailer's `agent=` when it has one (#2142), else its
  // `<!-- session=<id> -->` matched to the block with that session (or its full resume id). A Claude
  // block gives 'claude', not '', because '' on a hand-kept task means no writer. An id that blocks of
  // two different AIs carry names no one, so the task stays in Needs you under no AI (#1916). A plain id
  // that matches no block was written before `agent=` existed, when only Claude Code wrote trailers by
  // hand, so it reads as Claude Code (#2142); nothing more is guessed, and a task with no trailer names
  // no one. The name only places the task in a group: it gives no AI a way to deliver to it.
  const writerAgents = new Map<string, string>()
  for (const project of projects) {
    for (const task of project.tasks) {
      if (task.auto === null) continue
      for (const id of [task.auto.session, task.auto.resume]) {
        if (id === null || id === '') continue
        const known = writerAgents.get(id)
        writerAgents.set(id, known === undefined || known === task.auto.agent ? task.auto.agent : '')
      }
    }
  }
  const agentOf = (task: ProgressTask): string =>
    task.auto === null ? (task.writer === undefined ? '' : task.writerAgent ?? writerAgents.get(task.writer) ?? 'claude') : task.auto.agent === 'claude' ? '' : task.auto.agent

  for (const project of folded.projects) {
    const name = project.name || s.uncategorized
    const isHere = isHereProject(name, here)
    for (const task of project.tasks) {
      if (mine !== null && task.auto !== null && matchesSpan(task.auto, { ...mine, agent: mine.agent || 'claude' })) {
        const own = folded.runs.get(task)
        if (own !== undefined) {
          ownRuns = own
          placed.add(task)
        }
        continue
      }
      order += 1
      const title = task.title || s.unnamed
      // An AI's task goes by its session, so its row is the same one when its title changes, or when another task with that
      // title comes or goes (#1418). A hand-kept task has only its title; a repeated one gets #2, #3, … (#940).
      const base = task.auto === null ? `${name}::${title}` : `${name}::~${blockId(task.auto.agent, task.auto.resume ?? task.auto.session)}`
      const key = nextKey(base)
      const clock = observedTime(task.auto, now, seen)
      const updated = clock.updated
      const when = clock.isFuture ? updated > now ? s.futureTimeUnknown : s.futureTime(relativeTime(updated, now, s)) : relativeTime(updated, now, s)
      // A hook-written block still holds its own placeholder step open at turn end (state=waiting), so its finished work
      // counts without it (#1839). Ended, stale, and process-gone blocks whose work is finished also move to Done
      // rather than Stopped, where Done offers Archive, Confirm done, and resume. One at work keeps its row.
      const isGone = isStopped(task.auto, now, updated, staleMs, gone)
      // A block at work counts only when the board found its process gone: one quiet past the stale time may still be
      // running its turn, which can still take the answer (#2431).
      if (task.auto !== null && (task.auto.state !== 'working' || livenessOf(task.auto, gone) === 'dead') && !clock.isFuture && Number.isFinite(updated) && updated > 0) {
        turnEnds.push({ agent: agentOf(task), session: task.auto.resume ?? task.auto.session, at: updated })
      }
      const isWorkFinished = task.auto !== null && (task.auto.state === 'waiting' || task.auto.state === 'ended') && isWorkDone(task.steps)
      const isComplete = isTaskComplete(task) || task.auto?.state === 'done' || isWorkFinished
      const isManual = task.auto === null
      const scope = scopeOf(project.name, task.auto?.agent ?? 'manual', task.auto?.session ?? task.title, task.auto?.resume)
      // With nothing frozen, neither half can match, so the scope string is never built.
      const isFrozen = frozen.size > 0 && (frozen.has(scope) || frozen.has(questionScope(project.name, task.auto?.agent ?? 'manual', task.auto?.session ?? task.title)))
      const lastActive = hasTime(updated) ? updated : seen[taskFingerprint(project.name, task)]
      const days = task.due === null ? null : dueDays(task.due, now)
      const isDue = task.due !== null && days !== null && days <= 14
      const isIdle = !isComplete && !isDue && hasTime(lastActive) && now - lastActive > IDLE_MS
      const context = contextOf(task)
      // A task's confirm key hashes its notes and steps; its row asks for it twice, so it is worked out once (#2143).
      let expected: string | undefined
      const expectedKey = (): string => expected ??= confirmKey(name, task, twins.get(partsKey2(name, task.title)) ?? 0)
      // Questions travel with an inactive or gone session rather than asking for a live reply.
      const isSilence = task.auto?.state === 'working' && isSilenceTask(task.steps, hasTime(lastActive) ? lastActive : 0, now)
      const isInactive = !isManual && (isComplete || isGone || isSilence || task.auto?.state === 'ended')
      const mayBeClosed = !isInactive && task.auto !== null && isMaybeClosed(task.auto, task.steps, now, updated, clock.isFuture)
      const repliedAt = task.auto?.replied
      const isRepliedTask = repliedAt !== undefined && Number.isFinite(repliedAt) && repliedAt >= (task.auto?.updated ?? 0)
      if (isRepliedTask && !isInactive && !isFrozen && task.auto !== null && task.auto.resume !== null && repliedAt <= now) {
        const binding = partsKey3(task.auto.agent, task.auto.session, task.auto.resume)
        if (repliedAt > (replyRows.get(binding)?.at ?? 0)) replyRows.set(binding, { key, at: repliedAt })
      }
      if (isInactive) inactiveScopes.set(scope, updated)
      else if (!isManual) liveScopes.add(scope)
      const taskQuestions: WaitingItem[] = []
      // A step's slot string is built once per task and shared by the key list, the
      // question id and the age lookup below, which each asked for it separately.
      // Nothing they read changes during a view build, so sharing it stays correct.
      const slots: (string | undefined)[] = []
      const slotAt = (index: number): string => {
        const held = slots[index]
        if (held !== undefined) {
          if (counts !== undefined) counts.memoReused += 1
          return held
        }
        return slots[index] ??= questionSlot(scope, index)
      }
      const keys = task.auto === null || observed === null
        ? blockKeys(task)
        : task.steps.map((step, index) => step.status === 'waiting' ? observed.keys[slotAt(index)] ?? '' : '')
      // A cut-off block's question records stay as they were, but its steps still show. A step a
      // saved question of its scope covers (the same words, or the start of them the cut left) is
      // shown by that saved question in the loop over the ledger below, or not at all once it is
      // answered or hidden. Any other [?] step asks as written, with no question id, as before the
      // ledger first sees it.
      if (counts !== undefined && isFrozen) counts.indexLookups += 1
      const scopeRecords = isFrozen ? (recordsByScope?.get(scope) ?? []) : []
      // A question that should show but does not is worse than one shown twice. Only one saved
      // candidate covers a step, and an answer needs the same token or saved source revisions.
      const savedFor = (index: number) => {
        const step = task.steps[index]!
        const words = questionWords(step.text)
        const token = step.questionToken ?? ''
        const covering = scopeRecords.filter(record => {
          if (record.producer && token !== '' && record.producer !== token) return false
          if (record.isUnresolved) return record.source !== undefined
          return token !== '' && token === record.producer || pending.some(turn => turn.isQuestion && turn.id !== undefined && questionScope(turn.project, turn.agent, turn.id) === scope && questionWords(turn.text) === record.words && turn.sourceRevisions !== undefined && turn.sourceRevisions.length > 0 && turn.sourceRevisions.every(revision => record.producerRevisions?.includes(revision)))
        })
        const same = covering.filter(record => record.words === words)
        const candidates = same.length > 0 || words === '' || index !== task.steps.length - 1 ? same : covering.filter(record => record.words.startsWith(words))
        return candidates.length === 1 ? candidates[0] : undefined
      }
      // A step's saved record, asked state, age stage and prompt state are asked for
      // again and again within one row — the phrase, the question finder and the step
      // list each scan the steps — so each is worked out once per task rather than
      // once per scan. Nothing they read (the keys, the records, the answered marks,
      // the frozen set) changes during a view build, so the memos stay correct.
      const savedMemo = new Map<number, QuestionRecord | undefined>()
      const savedAt = (index: number): QuestionRecord | undefined => {
        if (savedMemo.has(index)) {
          if (counts !== undefined) counts.memoReused += 1
          return savedMemo.get(index)
        }
        const saved = savedFor(index)
        savedMemo.set(index, saved)
        return saved
      }
      const askedMemo: (boolean | undefined)[] = []
      const isAsked = (index: number): boolean => {
        const held = askedMemo[index]
        if (held !== undefined) {
          if (counts !== undefined) counts.memoReused += 1
          return held
        }
        let value: boolean
        if (isRepliedTask && task.steps[index]?.native === undefined) {
          value = false
        } else if (isFrozen) {
          const saved = savedAt(index)
          value = saved === undefined ? true : saved.isUnresolved === true && saved.source !== undefined && !marked.has(saved.id)
        } else if (marked.has(keys[index] ?? '')) {
          value = false
        } else {
          if (counts !== undefined) counts.indexLookups += 1
          value = recordsById.get(keys[index] ?? '')?.isUnresolved !== false
        }
        askedMemo[index] = value
        return value
      }
      const stageMemo: (ReturnType<typeof questionAge>['stage'] | undefined)[] = []
      const stageOf = (index: number) => {
        const held = stageMemo[index]
        if (held !== undefined) {
          if (counts !== undefined) counts.memoReused += 1
          return held
        }
        const id = observed?.keys[slotAt(index)]
        if (counts !== undefined) counts.indexLookups += 1
        const record = recordsById.get(id ?? '')
        const stage = questionAge(record === undefined ? updated : askedAt(record), now).stage
        stageMemo[index] = stage
        return stage
      }
      const promptMemo: (boolean | undefined)[] = []
      const isPrompt = (index: number): boolean => {
        const held = promptMemo[index]
        if (held !== undefined) {
          if (counts !== undefined) counts.memoReused += 1
          return held
        }
        const value = isFrozen ? savedAt(index) === undefined && isAsked(index) && stageOf(index) === 'pending' : isAsked(index) && stageOf(index) === 'pending'
        promptMemo[index] = value
        return value
      }

      const losers = [...(twinsByWinner.get(task) ?? [])].sort((a, b) => (b.task.auto?.updated ?? 0) - (a.task.auto?.updated ?? 0))
      const effectiveDir = task.auto === null ? null : task.auto.dir ?? losers.find(one => one.task.auto?.dir !== null)?.task.auto?.dir ?? null
      const effectiveTarget = targetOf(task.auto === null ? null : { ...task.auto, dir: effectiveDir })
      const taskSteps = task.steps.some(step => step.status === 'waiting') ? rowSteps(task, s, isRepliedTask) : undefined
      const lastProgressIndex = isManual ? task.steps.findLastIndex(step => step.status === 'doing' || step.status === 'done' || step.status === 'running') : -1
      task.steps.forEach((step, index) => {
        if (step.status !== 'waiting') return
        if (isFrozen && savedAt(index) !== undefined) return
        const parts = splitNote(step.text)
        taskQuestions.push({
          key: `${key}::${index}`,
          project: name,
          task: title,
          context,
          ...parts,
          when,
          ...(lastActive === undefined ? {} : { at: lastActive }),
          ...(updated > 0 && updated <= now ? {} : { askedAt: 0 }),
          dir: effectiveDir,
          ...(taskSteps !== undefined && taskSteps.length > 0 ? { steps: taskSteps } : {}),
          ...askOf(parts.text, parts.note, step.options === undefined ? { guessed: guessedFor(bound.keys[slotAt(index)]), producer: step.questionToken ?? '' } : { options: optionsGiven(validOptions(step.options)) }),
          ...(step.native === undefined ? {} : { native: step.native }),
          ...(task.auto?.source === 'turns' ? { isNoteAsked: true as const } : {}),
          where: isManual ? 'manual' : 'other',
          agent: agentOf(task),
          // Another agent's block id is a hash of its session; its own id is what its session
          // list shows.
          session: task.auto === null ? '' : task.auto.agent !== 'claude' && task.auto.resume !== null ? sessionName(task.auto.resume) : task.auto.session,
          sessionId:
            task.auto === null
              ? null
              : (task.auto.resume ?? (task.auto.agent === 'claude' && RESUME.test(task.auto.session) ? task.auto.session : null)),
          resumeVia: task.auto?.resume ? resumeVia(task.auto.agent) : null,
          reopen: task.auto?.resume ? resumeCommand(task.auto.resume, effectiveDir, task.auto.agent) : null,
          hideKey: isFrozen ? '' : keys[index] ?? '',
          questionId: isFrozen ? undefined : observed?.keys[slotAt(index)],
          ...(step.questionToken === undefined ? {} : { questionToken: step.questionToken }),
          step: isManual ? { project: name, title, step: step.text, line: step.line, raw: step.raw } : null,
          target: effectiveTarget,
          ...(index < lastProgressIndex ? { isAnswerableEarlier: true as const } : {}),
          ...(task.auto === null ? {} : { auto: task.auto.state === 'done' || isComplete || isGone || isSilence ? 'ended' as const : task.auto.state, nativeSession: task.auto.resume ?? task.auto.session }),
          ...(mayBeClosed && task.auto !== null ? { mayBeClosed: true as const, archive: { project: name, title: task.title, line: task.line, session: task.auto.session } } : {}),
          // An ended session's question archives its task where it is shown, as the row's Archive
          // does under the same rule (#155): nothing is running that it could wait for.
          ...(isInactive && task.auto !== null && (!isSilence || isGone) ? { archive: { project: name, title: task.title, line: task.line, session: task.auto.session } } : {}),
        })
      })
      const carriedAsks: WaitingItem[] = []
      const carriedUnresolvedItems: WaitingItem[] = []
      let firstCarriedText: string | null = null
      if (!isComplete && !isManual && task.auto !== null && losers.length > 0) {
        // One turn's question in a skill report and in the hooks' turn block is one card (#1829).
        const stepAsk = (text: string, auto: { source?: string }): string[] => {
          const parts = splitNote(text)
          return askWords(parts.text, parts.note, auto.source === 'turns')
        }
        const winnerWords = new Set(task.steps.filter(step => step.status === 'waiting').flatMap(step => stepAsk(step.text, task.auto ?? {})))
        const winnerAuto = task.auto
        const winnerReplied = winnerAuto.replied !== undefined && Number.isFinite(winnerAuto.replied) ? winnerAuto.replied : null
        for (const { project: loserProject, task: loser } of losers) {
          const loserAuto = loser.auto
          if (loserAuto === null || loserAuto.state === 'done' || isTaskComplete(loser) || loserAuto.state === 'ended') continue
          const loserClock = observedTime(loserAuto, now, seen)
          if (isStopped(loserAuto, now, loserClock.updated, staleMs, gone)) continue
          if (loserAuto.replied !== undefined && Number.isFinite(loserAuto.replied) && loserAuto.replied >= loserAuto.updated) continue
          if (winnerReplied !== null && winnerReplied >= loserAuto.updated) continue
          const loserScope = scopeOf(loserProject.name, loserAuto.agent, loserAuto.session, loserAuto.resume)
          const isLoserFrozen = frozen.size > 0 && (frozen.has(loserScope) || frozen.has(questionScope(loserProject.name, loserAuto.agent, loserAuto.session)))
          const loserLastActive = hasTime(loserClock.updated) ? loserClock.updated : seen[taskFingerprint(loserProject.name, loser)]
          const loserWhen = loserClock.isFuture ? loserClock.updated > now ? s.futureTimeUnknown : s.futureTime(relativeTime(loserClock.updated, now, s)) : relativeTime(loserClock.updated, now, s)
          const fallbackKeys = observed === null ? blockKeys(loser) : null
          loser.steps.forEach((step, index) => {
            if (step.status !== 'waiting') return
            const words = questionWords(step.text)
            const asked = stepAsk(step.text, loserAuto)
            if (asked.some(one => winnerWords.has(one))) return
            for (const one of asked) winnerWords.add(one)
            if (isLoserFrozen && observed !== null && (recordsByScope?.get(loserScope) ?? []).some(r => r.words === words)) return
            const questionId = isLoserFrozen ? undefined : observed?.keys[questionSlot(loserScope, index)]
            const hideKey = isLoserFrozen ? '' : (fallbackKeys !== null ? fallbackKeys[index] : questionId) ?? ''
            const parts = splitNote(step.text)
            const item: WaitingItem = {
              key: `${key}::twin-${loserAuto.session}-${index}`, project: name, task: title, context, ...parts, when: loserWhen,
              ...(loserLastActive === undefined ? {} : { at: loserLastActive }), dir: effectiveDir,
              ...askOf(parts.text, parts.note, step.options === undefined ? { guessed: guessedFor(isLoserFrozen ? undefined : bound.keys[questionSlot(loserScope, index)]), producer: step.questionToken ?? '' } : { options: optionsGiven(validOptions(step.options)) }),
              ...(step.native === undefined ? {} : { native: step.native }), ...(loserAuto.source === 'turns' ? { isNoteAsked: true as const } : {}), where: 'other', agent: agentOf(task),
              session: loserAuto.agent !== 'claude' && loserAuto.resume !== null ? sessionName(loserAuto.resume) : loserAuto.session,
              sessionId: winnerAuto.resume ?? (winnerAuto.agent === 'claude' && RESUME.test(winnerAuto.session) ? winnerAuto.session : null),
              resumeVia: winnerAuto.resume ? resumeVia(winnerAuto.agent) : null, reopen: winnerAuto.resume ? resumeCommand(winnerAuto.resume, effectiveDir, winnerAuto.agent) : null,
              hideKey, questionId, step: null, target: effectiveTarget, nativeSession: winnerAuto.resume ?? winnerAuto.session,
              auto: winnerAuto.state === 'done' || isComplete || isGone || isSilence ? 'ended' as const : winnerAuto.state,
              ...(mayBeClosed ? { mayBeClosed: true as const, archive: { project: name, title: task.title, line: task.line, session: winnerAuto.session } } : {}),
            }
            carriedAsks.push(item)
            if (!isInactive) waiting.push(item)
            if (!marked.has(hideKey)) {
              if (counts !== undefined) counts.indexLookups += 1
              if (recordsById.get(questionId ?? '')?.isUnresolved !== false) {
                carriedUnresolvedItems.push(item)
                if (firstCarriedText === null) firstCarriedText = parts.text
              }
            }
          })
        }
      }
      const unresolved = taskQuestions.filter(item => {
        if (marked.has(item.hideKey)) return false
        if (counts !== undefined) counts.indexLookups += 1
        return recordsById.get(item.questionId ?? '')?.isUnresolved !== false
      })
      const carriedUnresolved = carriedUnresolvedItems.length > 0
      const allUnresolved = carriedUnresolvedItems.length === 0 ? unresolved : [...unresolved, ...carriedUnresolvedItems]
      if (isInactive) inactiveHidden.push(...[...taskQuestions, ...carriedAsks].filter(item => {
        if (!marked.has(item.hideKey)) return false
        if (counts !== undefined) counts.indexLookups += 1
        return recordsById.get(item.questionId ?? '')?.isUnresolved !== false
      }))
      for (const item of taskQuestions) {
        if (isRepliedTask && item.native === undefined) {
          if (item.questionId) repliedQuestions.add(item.questionId)
          if (item.hideKey) repliedQuestions.add(item.hideKey)
          if (!isInactive) provisional.push(item)
        } else if (!isInactive) waiting.push(item)
      }

      let completion: DoneItem & { at: number } | null = null
      let inFinished = false
      const isUnconfirmedDone = task.auto !== null && task.auto.state !== 'done' && (task.auto.state === 'ended' || isGone || isWorkFinished)
      if (isComplete) {
        const doneAt = doneSeen[doneKey(name, title)]
        const seen = isManual ? doneAt === null ? null : doneAt ?? now : updated
        if (seen !== null && (now - seen < DONE_RECENT_MS || isUnconfirmedDone)) {
          inFinished = true
          finished.push({
            key,
            project: name,
            title,
            when: clock.isFuture ? when : relativeTime(seen, now, s),
            at: seen,
            agent: agentOf(task),
            ...(isManual ? { isOwn: true as const } : {}),
            ...(task.auto === null ? {} : { sessionId: task.auto.resume ?? task.auto.session }),
            dir: effectiveDir,
            questions: isInactive ? unresolved : [],
          })
        }
        if (seen !== null && now - seen < DAY) {
          completion = { key, project: name, title, when: clock.isFuture ? when : relativeTime(seen, now, s), at: seen, questions: isInactive ? unresolved : [] }
          recent.push(completion)
        }
      }
      const isCompletedAsking = isComplete && isInactive && (unresolved.length > 0 || task.steps.some(step => step.status === 'waiting'))
      if (isComplete && !isCompletedAsking && !inFinished) continue

      const isDoneRow = isComplete && !isCompletedAsking
      const auto = task.auto === null ? null : (isDoneRow ? task.auto.state === 'done' || task.auto.state === 'ended' || isGone || isSilence || isWorkFinished : task.auto.state === 'done' || isComplete || isGone || isSilence) ? 'ended' : task.auto.state
      // The row's one derived state (#1317). The mirror is this session's own
      // list, so another session's row carries none. The open ask is the
      // ledger-resolved one: an open ask keeps its card in Needs you even on
      // an unsure session (Q5), since 'unsure' is not confirmed ended.
      const derivedRowState = deriveRowState({
        auto: task.auto,
        steps: task.steps,
        mirror: null,
        events: { hasSessionEnd: task.auto?.state === 'ended', lastEventAt: hasTime(lastActive) ? lastActive : 0, host: task.auto?.agent ?? '' },
        liveness: livenessOf(task.auto, gone),
        now,
        staleMs,
        hasOpenAsk: task.steps.some((step, index) => step.status === 'waiting' && isAsked(index)) || carriedUnresolved,
      })
      // A session whose turn ended on a question is in 等你處理 by its [?] steps. One whose
      // turn simply ended (`state=waiting` is written at every turn's end), or that waits on
      // CI or another agent, asks the person nothing: it stays with the work in progress.
      // One whose questions were all marked answered is back with the work in progress.
      // A blocked step keeps its row beside an open question: the card shows the ask, the row shows the blocker (#224).
      const isBlocked = task.steps.some(step => step.status === 'blocked')
      if (!isIdle && !isBlocked && auto === 'waiting' && (task.steps.some((step, index) => step.status === 'waiting' && isAsked(index)) || carriedUnresolved)) continue

      // A hook's placeholder step says the session waits; while it works the row shows no step (#612).
      const shown = auto === 'working' ? { ...task, steps: task.steps.filter(step => !isLifecycleStep(step.text)) } : task
      const { done, total } = countSteps(shown)
      const isAnsweredWaiting = !isBlocked && (auto === 'waiting' || isRepliedTask) && (task.steps.some((step, index) => step.status === 'waiting' && !isAsked(index)) || (carriedAsks.length > 0 && !carriedUnresolved) || isRepliedTask)
      // A reply starts the agent's turn, and it works on the answer until its next report. Hiding a question starts nothing,
      // and a turn the person stopped leaves the session waiting.
      const isCarryingOn = isRepliedTask && auto === 'working' && isWorkingTask(task.steps, repliedAt, now)
      const phrase =
        // An unsure row keeps its shelf (Q3) and its lifecycle step text (Q4);
        // only its status line changes, to the unsure wording with its age.
        // A row the collapse already reads as ended keeps today's rendering:
        // a working silence row already says "session stopped" on that shelf.
        derivedRowState === 'unsure' && auto !== 'ended'
          ? { status: s.rowUnsure(when), tone: 'quiet' as const }
          : auto === 'working' && isBlocked
          ? stepPhrase(task, s, isPrompt)
          : isAnsweredWaiting
            ? isCarryingOn ? { status: s.answeredWorking, tone: 'accent' as const } : { status: s.answeredWaiting, tone: 'quiet' as const }
            : auto === 'working'
            ? { status: task.auto?.agent === 'claude' ? s.claudeWorking : s.agentWorking(agentLabel(task.auto?.agent ?? '', s)), tone: 'accent' as const }
            : auto === 'ended'
              ? { status: isGone || isSilence ? s.sessionStopped(when) : s.sessionEnded, tone: 'warn' as const }
              : !isBlocked && task.steps.some((step, index) => step.status === 'waiting' && isAsked(index)) && !task.steps.some((step, index) => step.status === 'waiting' && isPrompt(index))
                ? { status: task.steps.some((step, index) => step.status === 'waiting' && stageOf(index) === 'reminder') ? s.sectionQuestionReminders : s.sectionOlderQuestions, tone: 'quiet' as const }
                : stepPhrase(task, s, isPrompt)
      const open = task.steps[currentStepIndex(task)]
      const group = folded.runs.get(task)
      const row: TaskRow = {
        key,
        project: name,
        title,
        context,
        done,
        total,
        ...phrase,
        when: isIdle && !clock.isFuture ? relativeTime(lastActive ?? 0, now, s) : when,
        ...(isRepliedTask ? { isChatReplied: true as const } : {}),
        ...(lastActive === undefined ? {} : { at: lastActive }),
        dir: effectiveDir,
        ...(clock.isFuture ? { hasFutureTime: true } : {}),
        isHere,
        auto,
        rowState: derivedRowState,
        steps: rowSteps(shown, s, isRepliedTask),
        ...(isManual || isDoneRow ? { ...(isManual ? { stepLines: task.steps.map(step => step.line) } : {}), stepTask: { project: name, title: task.title, line: task.line, session: task.auto?.session ?? null, expected: expectedKey() } } : {}),
        ...(task.auto === null || task.steps.length === 0 ? {} : { written: task.steps.map(step => step.raw).join('\n') }),
        cells: rowCells(shown, isRepliedTask),
        left: task.steps.filter(step => step.status !== 'done' && step.status !== 'cancelled').map(step => step.text),
        questions: isInactive ? allUnresolved : [],
        question: isInactive ? allUnresolved.find(item => !marked.has(item.hideKey))?.text ?? null : ((asked: ProgressStep | undefined) => (asked === undefined ? firstCarriedText : splitNote(asked.text).text))(
          task.steps.find((step, index) => step.status === 'waiting' && isPrompt(index)),
        ),
        next:
          isManual && open !== undefined
            ? { project: name, title, step: open.text, line: open.line, raw: open.raw }
            : null,
        due: null,
        pr: autoPr(task.auto, s),
        ...(task.auto?.pr == null ? {} : { prNumber: task.auto.pr }),
        agent: agentOf(task),
        ...(task.auto?.state === 'ended' ? { isRecordedEnded: true as const } : {}),
        // The process check proved the session's process gone (#1092, #1595): it is closed, as one whose block says ended.
        ...(livenessOf(task.auto, gone) === 'dead' ? { isProcessGone: true as const } : {}),
        // Only an agent whose resume by id is known gets a command.
        resume: task.auto?.resume && (isDoneRow ? task.auto.state === 'ended' || task.auto.state === 'done' || isGone : auto === 'ended') ? resumeCommand(task.auto.resume, effectiveDir, task.auto.agent) : null,
        handoff: handoffOf(task),
        // A hand-kept task with no open step has nothing to confirm: confirmTask refuses it,
        // so the press could only say the line changed (#142). Nor does a row whose block state is
        // already done offer confirm (#876).
        // A finished auto block with all steps already ticked still confirms `state=done` (#1839),
        // and a silence row past the stale time is accepted by both write guards (blocks.ts, #898).
        confirm: ((isManual && task.line >= 0 && task.steps.some(step => step.status !== 'done' && step.status !== 'cancelled'))
          || (task.auto !== null && task.auto.state !== 'done' && auto === 'ended' && (!isSilence || isGone)
            && (isDoneRow ? task.steps.length > 0 : task.steps.some(step => step.status !== 'done' && step.status !== 'cancelled'))))
          ? { project: name, title: task.title, line: task.line, session: task.auto?.session ?? null, expected: expectedKey() }
          : null,
        archive:
          isManual && task.line >= 0
            ? { project: name, title: task.title, line: task.line, session: null }
            : auto === 'ended' && (!isSilence || isGone) && task.auto !== null
              ? { project: name, title: task.title, line: task.line, session: task.auto.session }
              // A working row quiet past the Working now limit is no longer at work: the
              // person can archive it instead of waiting out the 12 h stale time (#1000).
              // A row waiting on the person keeps today's refusal. The gate reads the
              // writer time, like the write guard: an unknown age never archives, and
              // the local observation the display falls back to proves nothing here.
              : auto === 'working' && !isSilence && task.auto !== null && hasTime(updated) && !isWorkingTask(task.steps, updated, now)
                ? { project: name, title: task.title, line: task.line, session: task.auto.session }
                : null,
        target: effectiveTarget,
        ...(task.auto === null ? {} : { nativeSession: task.auto.resume ?? task.auto.session }),
        ...(group === undefined ? {} : { runs: runsText(group, now, s) }),
      }

      if (isDoneRow) {
        // A Done row names its session as doneOf, never as nativeSession, so it is not a live row. It says the session is idle
        // (doneState: 'idle') while its block waits, is alive, and is the only block that names the session (#2504), or 'done'
        // for a fresh, unique Claude state=done block so serve.ts can check its live receiver's turnRunning word (#2667);
        // else nothing.
        const { nativeSession, ...doneRow } = row
        const doneState = task.auto === null || !isOnlyBlock(task.auto) ? undefined
          : task.auto.state === 'waiting' ? (!isGone ? 'idle' as const : undefined)
          : (task.auto.agent || 'claude') === 'claude' && task.auto.state === 'done' && updated > 0 && now - updated <= staleMs ? 'done' as const
          : undefined
        doneRows.push(nativeSession === undefined ? doneRow : { ...doneRow, doneOf: nativeSession, ...(doneState === undefined ? {} : { doneState }) })
        continue
      }
      if (isComplete) {
        completed.push({ row, updated, recent: completion })
        continue
      }
      // A finished session draws no row, so its runs are counted with the background runs instead.
      if (group !== undefined) placed.add(task)
      if (auto === 'ended' && allUnresolved.length > 0) {
        stopped.push({ row, updated })
        continue
      }
      // Work with a date close by is listed once, under 快到期.
      if (task.due !== null && days !== null && days <= 14) {
        due.push({ ...row, due: { date: task.due, ...dueLabel(days, s) }, days })
        continue
      }
      if (isIdle) {
        idle.push(row)
        continue
      }
      if (auto === 'ended') {
        stopped.push({ row, updated })
        continue
      }
      active.push({ ...row, rank: isHere ? 0 : 1, order })
    }
  }

  // Duplicate blocks sharing one `(agent, resume)` fold into their winning row (#1832),
  // rather than showing as a second Stopped (`ended`) row; `takeTask`/`takeArchivable` archive
  // hidden older copies along with their winner.
  let background: RunGroup | null = folded.background
  for (const [task, group] of folded.runs) {
    if (!placed.has(task)) background = mergeGroups(background, group)
  }

  due.sort((a, b) => a.days - b.days)
  active.sort((a, b) => a.rank - b.rank || a.order - b.order)
  recent.sort((a, b) => b.at - a.at)
  finished.sort((a, b) => b.at - a.at)
  doneRows.sort((a, b) => (b.at ?? 0) - (a.at ?? 0))
  const shownRecent = recent.slice(0, 3)
  for (const item of completed) {
    if (item.recent === null || !shownRecent.includes(item.recent)) stopped.push({ row: item.row, updated: item.updated })
  }
  stopped.sort((a, b) => b.updated - a.updated)

  const rows = active.map(({ rank: _rank, order: _order, ...row }) => row)
  const groups: RowGroup[] = []
  for (const row of rows) {
    const group = groups.find(one => one.project === row.project)
    if (group === undefined) groups.push({ project: row.project, isHere: row.isHere, rows: [row], summary: '' })
    else group.rows.push(row)
  }

  for (const turn of pending) {
    if (turn.isQuestion && turn.id !== undefined && turn.replied !== undefined && turn.replied > turn.at) {
      const scope = questionScope(turn.project, turn.agent, turn.id ?? '')
      const id = observed?.keys[pendingQuestionSlot(scope, turn.text)] ?? observed?.ledger.records.find(record => record.scope === scope && record.isUnresolved && record.producerSources?.includes(JSON.stringify(turn)))?.id
      if (id !== undefined) repliedQuestions.add(id)
    }
  }

  // A turn block's open question and its own session's inbox capture of it are one question: the
  // block's card has the task and the label, so the capture adds no second card, and the card's Hide
  // acknowledges the newer of the two records, as a merged card's does, so neither comes back once the
  // block moves on. Copies of different sessions merge later, in mergeCopies (#1829).
  // Only copies in one folder fold: a closed copy covers the other by agent, folder and words, read from
  // each record's own source, while a card is keyed by its own folder. So the block's card, the block's
  // record, the capture and its record all name the same folder, or one Hide could not close both, and the
  // copies stay two cards, as copies with no folder do (a row can take its folder from a twin).
  type Seen = { scope: string; folder: string | null; at: number; rank: number }
  const folderKey = (dir: string | null | undefined): string | null => dir === null || dir === undefined || dir.trim() === '' ? null : folderOf(dir)
  const seenAt = (record: QuestionRecord, rank: number): Seen => ({ scope: record.scope, folder: folderKey(recordFolder(record)), at: record.firstObserved, rank })
  const seenOf = (id: string): Seen | undefined => {
    const records = observed?.ledger.records ?? []
    const rank = records.findIndex(record => record.id === id)
    const record = records[rank]
    return record === undefined ? undefined : seenAt(record, rank)
  }
  const isNewer = (a: Seen, b: Seen): boolean => a.at > b.at || (a.at === b.at && a.rank > b.rank)
  const blockIds = new Set(waiting.flatMap(item => item.where === 'other' && item.questionId !== undefined ? [item.questionId] : []))
  const blockSeen = new Map<string, Seen>()
  for (const [rank, record] of blockIds.size === 0 ? [] : (observed?.ledger.records ?? []).entries()) {
    if (blockIds.has(record.id) && !blockSeen.has(record.id) && record.isUnresolved) blockSeen.set(record.id, seenAt(record, rank))
  }
  const blockAsking = (seen: Seen, dir: string | undefined, words: readonly string[]): WaitingItem | undefined =>
    blockSeen.size === 0 || seen.folder === null || folderKey(dir) !== seen.folder ? undefined : waiting.find(item => {
      const own = item.questionId === undefined ? undefined : blockSeen.get(item.questionId)
      return own !== undefined && own.scope === seen.scope && own.folder === seen.folder && folderKey(item.dir) === seen.folder && askWords(item.text, item.note, item.isNoteAsked === true).some(asked => words.includes(asked))
    })
  const shownInBlock = new Set<string>()
  const foldedHide = new Map<string, Seen & { id: string }>()
  const pendingIdOf = (turn: PendingTurn): string | undefined => {
    const scope = questionScope(turn.project, turn.agent, turn.id ?? '')
    return observed?.keys[pendingQuestionSlot(scope, turn.text)] ?? observed?.ledger.records.find(record => record.scope === scope && record.isUnresolved && record.producerSources?.includes(JSON.stringify(turn)))?.id
  }
  // Every pending question's record, read once: one the inbox loop skips as replied or superseded is still the
  // inbox's, so the pass for captures that have left the inbox leaves it alone.
  const pendingIds = new Map(pending.flatMap(turn => turn.isQuestion && turn.id !== undefined ? [[turn, pendingIdOf(turn)] as const] : []))
  const inboxIds = new Set([...pendingIds.values()].filter(id => id !== undefined))
  const foldInto = (block: WaitingItem, seen: Seen, id: string): void => {
    shownInBlock.add(id)
    const newest = foldedHide.get(block.questionId ?? '') ?? blockSeen.get(block.questionId ?? '')
    if (block.questionId !== undefined && newest !== undefined && isNewer(seen, newest)) foldedHide.set(block.questionId, { ...seen, id })
  }
  const inbox = pending.filter(turn => turn.isQuestion && turn.id !== undefined && !(turn.replied !== undefined && turn.replied > turn.at)).flatMap(turn => {
    if (replyFor(turn.agent, turn.id!, turn.session, turn.sourceAt ?? turn.at) !== undefined) return []
    const updated = inactiveScopes.get(questionScope(turn.project, turn.agent, turn.id ?? ''))
    if (updated !== undefined && turn.at <= updated) return []
    const id = pendingIds.get(turn)
    if (id === undefined || waiting.some(item => item.questionId === id)) return []
    const parts = splitNote(turn.text)
    const seen = seenOf(id)
    const block = seen === undefined ? undefined : blockAsking(seen, turn.dir, askWords(parts.text, parts.note))
    if (block?.questionId !== undefined && seen !== undefined) {
      foldInto(block, seen, id)
      return []
    }
    // The list or refusal its block gave stays with the question after the block is gone (#1630).
    // Without one, only a guessed binding the ledger holds for these exact words offers buttons;
    // a first-seen inbox turn gets the reply box (#1500).
    const keptRecord = observed?.ledger.records.find(record => record.id === id)
    const kept = keptRecord?.options
    return [{ key: `inbox::${id}`, questionId: id, dir: turn.dir ?? null, project: turn.project, task: '', context: '', ...parts, when: '', at: turn.at, askedAt: turn.sourceAt ?? turn.at, ...(turn.isClosed === true ? { auto: 'ended' as const } : {}), ...askOf(parts.text, parts.note, kept === undefined ? { guessed: keptRecord?.guessed } : { options: optionsGiven(validOptions(kept)) }), where: 'other' as const, agent: turn.agent, session: turn.id ?? '', sessionId: null, resumeVia: null, reopen: null, hideKey: id, step: null, target: null }]
  })
  // A capture that has left the inbox keeps its open record, which the block's card still shows: it folds
  // as the live capture did, or the record would come back under Older as a second card.
  const checked = new Set<string>()
  for (const [rank, record] of blockSeen.size === 0 ? [] : (observed?.ledger.records ?? []).entries()) {
    if (checked.has(record.id)) continue
    checked.add(record.id)
    if (!record.isUnresolved || record.source?.kind !== 'inbox' || inboxIds.has(record.id) || blockSeen.has(record.id)) continue
    // A stopped capture is listed as stopped under Older; folded, it would lend its time to a live card.
    if (record.isArchived === true || inactiveScopes.has(record.scope) || isClosedInboxQuestion(record.source)) continue
    const parts = splitNote(record.source.text)
    const seen = seenAt(record, rank)
    const block = blockAsking(seen, recordFolder(record) ?? undefined, askWords(parts.text, parts.note))
    if (block !== undefined) foldInto(block, seen, record.id)
  }
  const isRepliedMine = mine !== null && mine.replied !== undefined && Number.isFinite(mine.replied) && (mine.updated === null || mine.replied >= (mine.updated ?? 0))
  const own = mine === null || mine.isRun === true ? [] : ownWaiting(mine, observed?.keys, scopeOf(mine.project, mine.agent || 'claude', shortId(mine.sessionId), mine.resume ?? (mine.sessionId.length > 8 ? mine.sessionId : null))).flatMap(item => {
    if (!isRepliedMine || item.native !== undefined) return [{ ...item, questionId: item.hideKey }]
    if (item.hideKey) {
      repliedQuestions.add(item.hideKey)
      provisional.push({ ...item, questionId: item.hideKey })
    }
    return []
  })
  // Each record by its id, once: a board holds hundreds of questions and thousands of records.
  const recordOf = new Map<string, QuestionRecord>()
  const rankOf = new Map<string, number>()
  for (const [index, record] of (observed?.ledger.records ?? []).entries()) {
    if (recordOf.has(record.id)) continue
    recordOf.set(record.id, record)
    rankOf.set(record.id, index)
  }
  const isResolved = (item: WaitingItem): boolean => recordOf.get(item.questionId ?? '')?.isUnresolved === false
  const recordScopeOf = (item: WaitingItem): string => recordOf.get(item.questionId ?? '')?.scope ?? ''
  // A folded card is its session's newest ask: the merge with other sessions reads the capture's record.
  const foldedIds = new Set([...foldedHide.values()].map(fold => fold.id))
  const seenAs = (item: WaitingItem) => {
    const id = item.hideKey !== '' && foldedIds.has(item.hideKey) ? item.hideKey : item.questionId ?? ''
    return { at: recordOf.get(id)?.firstObserved ?? 0, rank: rankOf.get(id) ?? -1, scope: recordScopeOf(item) }
  }
  const aged = (item: WaitingItem): WaitingItem => {
    const record = recordOf.get(item.questionId ?? '')
    const own = record === undefined ? questionTime(item.askedAt ?? item.at) : questionTime(item.askedAt !== undefined && item.askedAt <= now ? item.askedAt : undefined, askedAt(record))
    // A folded card is the question as last asked: a newer copy gives it its time, so words asked again today are not
    // filed under Older by the block's first ask (#1829).
    const capture = item.hideKey !== '' && foldedIds.has(item.hideKey) ? recordOf.get(item.hideKey) : undefined
    const at = capture === undefined ? own : Math.max(own, askedAt(capture))
    const age = questionAge(at, now)
    // Waiting on others has its own shelf in the shared board model.
    return { ...item, askedAt: at, ageStage: item.kind === 'wait' ? 'pending' : age.stage, when: age.age === null ? s.questionAgeUnknown : relativeTime(at, now, s), ...(item.at === undefined && record !== undefined ? { at: record.firstObserved } : {}), dir: item.dir ?? recordFolder(record) ?? null }
  }
  const blockCards = waiting.map(item => {
    const hideKey = foldedHide.get(item.questionId ?? '')?.id
    return hideKey === undefined ? item : { ...item, hideKey }
  })
  const all = [...own, ...blockCards, ...inbox].filter(item => !isResolved(item)).map(aged).sort(
    (a, b) => whereRank(a) - whereRank(b) || askRank(a.kind) - askRank(b.kind),
  )
  const isMarked = (item: WaitingItem): boolean => item.hideKey !== '' && marked.has(item.hideKey)
  const hidden: WaitingItem[] = [...all.filter(isMarked), ...inactiveHidden]
  const liveQuestions = new Set(all.flatMap(item => item.questionId === undefined ? [] : [item.questionId]))
  for (const { row } of stopped) {
    row.questions = row.questions?.filter(item => item.questionId === undefined || !liveQuestions.has(item.questionId))
    row.question = row.questions?.[0]?.text ?? null
  }
  for (const item of shownRecent) item.questions = item.questions?.filter(question => question.questionId === undefined || !liveQuestions.has(question.questionId))
  const onShelf = new Set([...stopped.flatMap(({ row }) => row.questions ?? []), ...shownRecent.flatMap(item => item.questions ?? [])].flatMap(item => item.questionId === undefined ? [] : [item.questionId]))
  // A capture its block's card shows is shown, so it is not listed again under Older.
  const shownQuestions = new Set([...shownInBlock, ...[...all, ...hidden].flatMap(item => item.questionId === undefined ? [] : [item.questionId])])
  const retained: WaitingItem[] = []
  const stoppedQuestions = new Set<string>()
  const keptSessions = new Set([...keptTasks].flatMap(task => task.auto === null ? [] : [sessionIdentity(task.auto)]).filter(identity => identity !== null))
  const runSessions = new Set(projects.flatMap(project => project.tasks.flatMap(task => task.auto?.isRun === true ? [sessionIdentity(task.auto)] : [])).filter(identity => identity !== null))
  const starterOf = startersOf(projects)
  for (const record of observed?.ledger.records ?? []) {
    if (!record.isUnresolved || record.source === undefined || onShelf.has(record.id) || shownQuestions.has(record.id) || foldedScopes.has(record.scope) || repliedQuestions.has(record.id) || recordWords(record).some(words => (twinAnswered.get(record.scope)?.get(words) ?? -Infinity) >= askedAt(record))) continue
    const source = record.source
    const saved = source.kind === 'block' ? sourceSnapshot(source.data) : null
    let agent = source.agent
    // A kept question whose block is gone is folded by its saved copy, as the live block was (#399): a
    // copy of a session that is a row on the board today is that row's, which shows its own question;
    // a copy of a run is listed under the agent of the session that started it, when that one is on
    // the board.
    if (saved !== null && saved.auto !== null && !liveScopes.has(record.scope) && !keptScopes.has(record.scope)) {
      const identity = sessionIdentity(saved.auto)
      if (identity !== null && keptSessions.has(identity)) continue
      const isRun = saved.auto.isRun === true || identity !== null && runSessions.has(identity)
      const starter = isRun ? starterOf(saved.auto) : null
      if (starter !== null) agent = starter.agent
    }
    const parts = splitNote(source.text)
    const at = askedAt(record)
    const age = questionAge(at, now)
    // A source copy still knows a stopped session after its block was removed or replaced.
    // Keep that orphaned copy for review without offering it as a live question again.
    let isInactiveSource = false
    if (source.kind === 'block' && !liveScopes.has(record.scope)) {
      // Unknown historical source shapes retain the existing review behavior.
      isInactiveSource = saved !== null && saved.auto !== null && (saved.auto.state === 'ended' || saved.auto.state === 'done' || isStopped(saved.auto, now, observedTime(saved.auto, now, seen).updated, staleMs, gone) || isMarksComplete(saved.steps))
    }
    // The task loop leaves matching frozen questions to their saved copies.
    const isFrozen = isFrozenQuestion(record, frozen)
    const isMissingManualAsk = !isFrozen && source.kind === 'manual'
    const rowStopped = record.isArchived || isInactiveSource || inactiveScopes.has(record.scope) || isClosedInboxQuestion(source)
    const stage = rowStopped || isMissingManualAsk ? 'older' : age.stage
    // An inbox turn carries no list, so its card reads the one its block gave (#1630); any other source reads its own.
    const retainedOptions = sourceOptions(source, record.occurrence) ?? (source.kind !== 'inbox' || record.options === undefined ? undefined : validOptions(record.options) ?? [])
    const item: WaitingItem = { key: `retained::${record.id}`, questionId: record.id, dir: recordFolder(record) ?? saved?.auto?.dir ?? null, ageStage: stage, project: source.project, task: source.task, context: source.context, ...parts, when: age.age === null ? s.questionAgeUnknown : relativeTime(at, now, s), at: record.firstObserved, askedAt: at, ...askOf(parts.text, parts.note, retainedOptions === undefined ? { guessed: record.guessed } : { options: optionsGiven(retainedOptions) }), where: 'other', agent: agent === 'claude' ? '' : agent, session: source.session, sessionId: null, resumeVia: null, reopen: null, hideKey: record.id, canHide: record.isArchived === true, ...(saved?.auto?.source === 'turns' ? { isNoteAsked: true as const } : {}), ...(record.isArchived === true ? { isKept: true as const } : {}), step: null, target: null }
    // The inbox file can be gone while its ledger copy still waits for the report.
    // Require the full binding and a newer source clock before moving its Resolve action.
    const origin = replyRows.size > 0 && !rowStopped ? inboxQuestionOrigin(source) : null
    const reply = origin === null ? undefined : replyFor(source.agent, source.session, origin.session, origin.at)
    if (reply !== undefined && !marked.has(record.id)) {
      provisional.push({ ...item, key: `${reply.key}::inbox-${sha256(record.id)}` })
      continue
    }
    if (marked.has(record.id)) hidden.push(item)
    else {
      retained.push(item)
      if (rowStopped) stoppedQuestions.add(record.id)
    }
  }
  // A question that sits on a Stopped or recent row is also listed under Older, with the age it was
  // first asked, so the stopped-sessions line in Waiting has one list to open (#400). The row keeps its
  // own copy. A question the ledger loop already put there is not listed twice, and every stopped
  // question is counted once by its id. A board that first looks at a long-quiet block cannot have
  // seen the question before the block's last write, so the question is at least that old: the age
  // is taken from the earlier of the two, and never reads "just now" for a month-old block.
  const olderIds = new Set([...all.filter(item => !isMarked(item)), ...retained].flatMap(item => item.ageStage === 'older' && item.questionId !== undefined ? [item.questionId] : []))
  const askedOn = [...stopped.map(({ row, updated }) => ({ questions: row.questions ?? [], updated })), ...shownRecent.map(item => ({ questions: item.questions ?? [], updated: 0 }))]
  const onRows: WaitingItem[] = []
  for (const { questions, updated } of askedOn) {
    for (const question of questions) {
      const id = question.questionId
      if (marked.has(id ?? question.hideKey)) continue
      if (counts !== undefined) counts.indexLookups += 1
      const record = recordsById.get(id ?? '')
      if (record?.isUnresolved === false) continue
      if (id !== undefined) {
        stoppedQuestions.add(id)
        if (olderIds.has(id)) continue
        olderIds.add(id)
      }
      const at = record === undefined ? questionTime(question.at, updated) : askedAt(record)
      onRows.push({ ...question, dir: question.dir ?? recordFolder(record), key: `older::${question.key}`, ageStage: 'older', askedAt: at, when: record?.firstObserved ? relativeTime(at, now, s) : s.questionAgeUnknown })
    }
  }
  // The same question asked in several blocks or captures is one card (#463): the newest copy that
  // can be acted on, with its own time (#861). The copies a stopped session's row lists under
  // Older are in the mix, so a live card does not repeat them; the other copies stay in the
  // question list, and the row keeps its own.
  const merged = mergeCopies([...all.filter(item => !isMarked(item)), ...retained, ...onRows].map(item => ({ item, ...seenAs(item), isStopped: item.questionId !== undefined && stoppedQuestions.has(item.questionId) })), closedCopies(observed?.ledger.records ?? [], marked))
  const asks: WaitingItem[] = merged.filter(item => item.ageStage === 'pending')
  // The pending cards' identities, worked out once for every row's needs check below (#192).
  const askIds = new Set(asks.map(item => identity(item.agent, false, item.project, item.task, item.dir)))
  for (const group of groups) {
    const count = (test: (row: TaskRow) => boolean, word: (n: number) => string): string => {
      const n = group.rows.filter(test).length
      return n === 0 ? '' : word(n)
    }
    group.summary = [
      s.groupCount(group.rows.length),
      count(row => row.tone === 'warn', s.groupWaiting),
      count(row => row.tone === 'alert', s.groupStuck),
      count(row => row.auto === 'working' && rowNeedsNow(row, asks, false, askIds) === null, s.groupWorking),
    ]
      .filter(part => part !== '')
      .join(' · ')
  }
  const reminder: WaitingItem[] = merged.filter(item => item.ageStage === 'reminder')
  const older: WaitingItem[] = merged.filter(item => item.ageStage === 'older')
  const stoppedAsking = older.filter(item => item.questionId !== undefined && stoppedQuestions.has(item.questionId)).length
  const dueRows = due.map(({ days: _days, ...row }) => row)
  const now1 = asks.find(item => askRank(item.kind) < 2)
  const today1 = due.find(row => row.days <= 1)
  const stuck = rows.find(row => row.tone === 'alert' && row.auto === null)
  const later = asks[0]
  const focus: Focus | null =
    now1 !== undefined
      ? { type: 'ask', item: now1 }
      : today1 !== undefined
        ? { type: 'due', row: dueRows[due.indexOf(today1)] ?? today1 }
        : stuck !== undefined
          ? { type: 'blocked', row: stuck }
          : later !== undefined
            ? { type: 'ask', item: later }
            : null

  const current = mine === null ? null : currentOf(mine, s)
  if (ownRuns !== null) {
    if (current === null) background = mergeGroups(background, ownRuns)
    else current.runs = runsText(ownRuns, now, s)
  }
  if (current !== null && !asks.some(item => item.where === 'here') && all.some(item => item.where === 'here' && item.ageStage !== 'pending')) {
    current.status = reminder.some(item => item.where === 'here') ? s.sectionQuestionReminders : s.sectionOlderQuestions
    current.tone = 'quiet'
  } else if (current !== null && (own.some(isResolved) || isRepliedMine) && !all.some(item => item.where === 'here')) {
    current.status = !isRepliedMine ? s.answeredNote : mine?.isTurnRunning ? s.answeredWorking : s.answeredWaiting
    current.tone = 'quiet'
  }
  const replyActions = provisional.filter(item => {
    const record = recordsById.get(item.questionId ?? '')
    return record?.isUnresolved === true && record.source !== undefined
  })
  // A Hide on a folded card marks the capture's record, the newer copy. The block's own question is hidden too,
  // so the task's row comes back as on a Hide of the block alone: read the board again with it hidden.
  const acked = [...foldedHide].flatMap(([block, fold]) => marked.has(fold.id) && !marked.has(block) ? [block] : [])
  if (acked.length > 0) return buildView(projects, here, mine, now, today, doneSeen, s, answered, seen, questions, proofs, pending, frozen, observe, staleMs, counts, gone, new Set([...alsoHidden, ...acked]))
  return {
    now,
    current,
    pr: prView(mine, s),
    overview: { waiting: asks.length, active: rows.length + due.length, due: due.length, today, idle: idle.length, stopped: stopped.length },
    focus,
    waiting: asks,
    ...(replyActions.length === 0 ? {} : { provisional: replyActions }),
    hidden,
    reminder,
    older,
    ...(stoppedAsking > 0 ? { stoppedAsking } : {}),
    hasPendingQuestions: questions !== undefined,
    ...(background === null ? {} : { background: s.backgroundRuns(background.count, relativeTime(background.last, now, s)) }),
    idle,
    stopped: stopped.map(item => item.row),
    due: dueRows,
    active: rows,
    groups,
    recent: shownRecent.map(({ at: _at, ...item }) => item),
    // A finished task reaches `completed` only with a step that still asks, even a hidden one. It has
    // nothing left to confirm, so it offers Archive alone. In the order Done recently draws them, so the cursor moves down the list.
    recentAsking: shownRecent.flatMap(recent => completed.filter(item => item.recent === recent && item.row.archive !== null)).map(item => ({ ...item.row, confirm: null })),
    ...(doneRows.length === 0 ? {} : { doneRows }),
    finished,
    ...(turnEnds.length === 0 ? {} : { turnEnds }),
    ...(unreadable.size === 0 ? {} : { unreadable: [...unreadable] }),
  }
}

const clip = (text: string, room: number): string => {
  const chars = [...text]
  return chars.length > room ? `${chars.slice(0, room - 1).join('')}…` : text
}

// The session's active step on the line under the prompt: step count + live current step (instead of the static
// task title or proportional-font box-drawing bars), so what is running right now stays readable in narrow strips.
const currentPart = (current: CurrentView): string => {
  if (current.tone === 'alert') {
    return current.total > 0
      ? `${current.done}/${current.total} · ${clip(current.status, 24)}`
      : clip(current.status, 24)
  }
  const step =
    current.currentStep ??
    current.steps.find(one => one.isCurrent)?.text ??
    current.steps.find(one => one.status !== 'done' && one.status !== 'cancelled')?.text ??
    ''
  const focus = step !== '' && step !== current.title ? step : (current.title || current.status)
  if (current.total > 0) return `${current.done}/${current.total} · ${clip(focus, 20)}`
  return [clip(current.title, 16), clip(current.status, 18)].filter(Boolean).join(' · ')
}

// One compact HUD line under the prompt: cross-session needs-you / due / queued alerts come first so
// waiting sessions are never truncated behind this session's current step and PR status.
export const statusLine = (view: View, s: Strings = ZH_TW): string | undefined => {
  const current = view.current
  const urgent = view.overview.due
  const parts = [
    view.overview.waiting > 0 ? `${MARK_GLYPH.needs} ${s.statusWaiting(view.overview.waiting)}` : '',
    urgent > 0 ? s.statusDue(urgent) : '',
    (view.overview.queued ?? 0) > 0 ? s.boardQueuedCount(view.overview.queued ?? 0) : '',
    current === null || current.state === 'done' ? '' : currentPart(current),
    view.pr === null ? '' : view.pr.text,
  ].filter(part => part !== '')

  return parts.length === 0 ? undefined : parts.join(' · ')
}

// The board's view, built once for the same inputs (#373). After each change of the file the pane,
// the line under the prompt and the reminders each asked for it, and on a big board each build took
// a third of a second. Inputs are compared by value, so a copy read again counts as the same; the
// strings table by its language. It keeps the last `size` views, so the dashboard's view (no
// session) does not push the session's out. A view it hands out is shared: callers copy, never
// change it.
export const viewCache = (size = 2): { view: (...args: Parameters<typeof buildView>) => View; built: () => number } => {
  let kept: Array<{ args: readonly unknown[]; key: string; view: View }> = []
  let built = 0
  const keyOf = (args: readonly unknown[]): string => JSON.stringify(args.map((arg, index) => (index === 6 ? (arg as Strings | undefined)?.lang ?? null : arg instanceof Set ? [...arg] : arg ?? null)))

  return {
    view: (...args) => {
      const same = kept.find(one => one.args.length === args.length && one.args.every((arg, index) => arg === args[index]))
      if (same !== undefined) return same.view
      const key = keyOf(args)
      const found = kept.find(one => one.key === key)
      if (found !== undefined) {
        kept = [{ ...found, args }, ...kept.filter(one => one !== found)]
        return found.view
      }
      built += 1
      const view = buildView(...args)
      kept = [{ args, key, view }, ...kept].slice(0, size)
      return view
    },
    built: () => built,
  }
}
