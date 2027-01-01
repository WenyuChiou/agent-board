import { BOARD_SCRIPT } from './board-script'
import { connectRecordPath, hasOwnConnectData, recoveryUnreadableCode } from './connect-pure'
import { addressFileName, addressFolder, addressKey, createReceiver, emptyReceiver, parseAddress, RECEIVER_MS } from './receiver'
import type { BoardAddress, Receiver } from './receiver'
import { sha256 } from './sha256'
import { pagePortOf, sshTargetOf } from './surface'
import { CONNECT_BOOTSTRAP, CONNECT_EXECUTE, workerRequest, workerStage } from './connect-worker'
import { SETTINGS_CHANGED, SETTINGS_LOCKED, SETTINGS_LOCK_LEFT, SETTINGS_READ, SETTINGS_UNSAFE, SETTINGS_WRITE } from './settings-script'
import { FLUSH_DONE, LEDGER_FLUSH, LEDGER_LINK, LEDGER_RENAMES, LINK_EXISTS, LINK_KEPT_SOURCE, PENDING_COMMIT, PENDING_STAGE, pendingStage } from './ledger-move'
import type { PendingStage } from './ledger-move'
import type { LegacyConnectRequest, ConnectState } from '../scripts/connect-transaction'
import { atom, memberOf, read, update } from 'claude-code'
import type { EngineInterface, PluginOptions, PromptSubmitResult, Register } from 'claude-code'

import type { RenderSurface } from 'claude-code'

import type { CutBlock, ProgressAnswer, ProgressMirror, ProgressPr, ProgressSnapshot, ResolveResult } from '../types'
import { isSameAskDrawn } from './ask'
import {
  addManualTask,
  confirmMatches,
  confirmTask,
  confirmedTarget,
  CUT_SETTLE_MS,
  cutBlockLines,
  cutOffBlocks,
  cutOffSpans,
  extractAutoBlock,
  manualTaskCount,
  countManualDone,
  isHandKeptMoveOn,
  removeAutoBlock,
  setManualStep,
  shortId,
  linesOf,
  matchesSpan,
  scanBlocks,
  takeArchivable,
  archivableAsking,
  takeManualDone,
  takeTask,
  upsertAutoBlock,
  cutEntries,
} from './blocks'
import type { ConfirmedTask, ConfirmRef } from './blocks'
import { addNotes, archivedNotesOf, archivedNotesPath, dropNotes, dropOwnNotes, hasNote } from './archived-block'
import type { NoteKey } from './archived-block'
import { HISTORY_DAYS, historyDaysOf, settingsPath, sharedLock, sweepHistory } from './history'
import { isSharedLockStuck, lockOwnerOf } from './lock-state'
import type { LockOwnerState } from './lock-state'
import { barStyleFrom, barStyleName, barStyleOf, DEFAULT_BAR_STYLE, withBarStyle } from './progress-bar'
import type { BarStyle } from './progress-bar'
import { isCodeTabEnv, isShellChildEnv, readEntryPoint, readMarker, type SessionEnv, withRunMark } from './runs'
import { SURFACE_IDS } from './messaging'
import { ciFinished, GH_FIELDS, prFromGh } from './github'
import {
  appendJournal,
  countDay,
  journalLine,
  archivePath,
  journalPath,
  localDay,
  parseJournal,
  previousMonth,
  progressReport,
  nextPendingArchive,
  parsePendingArchive,
  pendingArchivePath,
  unwrittenEntries,
} from './journal'
import type { JournalEntry, JournalRecord } from './journal'
import {
  applyTaskCreate,
  applyTaskUpdate,
  applyTodoWrite,
  asData,
  clip,
  completedSince,
  applyCompletionOverlay,
  completionKey,
  completionOverlay,
  completionOfBlock,
  completionPrefix,
  isCompletionOverlay,
  dataBlock,
  emptyMirror,
  fallbackTitle,
  isAllDone,
  fromTaskList,
  markAnswered,
  nameReply,
  noticesOf,
  questionToken,
  resumeNote,
  stateOf,
  withAgentIdentity,
} from './mirror'
import type { ListedTask } from './mirror'
import { baseName, doneKey, isCrashDamaged, isTaskComplete, parseProgress, progressTail, STALE_MS } from './parse'
import { othersNote, sessionPushNote } from './others'
import type { AgentClaim } from './session-liveness'
import { claimOfSessionRecords, goneBlocks, hostHashOf, turnClaim, withoutProcessIdentity } from './session-liveness'
import type { ProgressProject, ProgressTask } from '../types'
import { boardRun } from './board-commands'
import { guardViewStep, peekInbox, redact, turnsFor } from './board'
import type { PendingTurn, TurnCache } from './board'
import { paletteFor } from './palette'
import { drawPane, pressTarget, reviseKey } from './pane'
import type { PaneActions, PaneModel, PaneUi, PressResult } from './pane'
import type { PressOutcome } from '../types'
import { isQuickAdd, parseQuickAdd, quickAddWords } from './quick'
import type { Lang, Strings } from './i18n'
import { RULE_ID, RULES } from './rule'
import { chosenLang, langOf, plainReadReason, plainReason, resolveLang, STRINGS } from './strings'
import { BOX_TOOL, answerTurns, applyDigest, applyLateDigest, boxDigest, boxQuestion, clearBackgroundJobs, cleanHandoff, endBackgroundJob, finishBackgroundJob, isPersonsAnswer, isReplyNoted, isWork, lastQuestion, markAsked, needsRefresh, noteChatReply, parseDigest, replyData, requestData, settleBoardAnswer, settleChatReply, startBackgroundJob, closeToolQuestions, clearApproval, closeApproval, retainApproval, markApproval, raiseApproval, toolQuestions, turnTools, withBackgroundJobs, withReplyQuestion } from './digest'
import type { Digest } from './digest'
import { isNodeSupported, isOwnBoard, isSameBoard, isSetupState,isWindowsHost, nodeVersionOf, openclawPrinted, openclawSavedBy, openclawTooOld, psQuote, setupLines, setupProblemText, setupSeed } from './connect'
import type { SetupProblem } from './connect'
import { boardRead, boardReadArgv, boardToolInput } from './board-read'
import { liveBoardArgv, liveBoardNote, liveBoardPage, liveBoardRefusal, liveBoardScript, pageDoneHash, pageDonePath, pageStatePath, readPageDone, readPageState } from './live-page'
import {
  ANSWER_KEEP,
  answerKey,
  answerAgentPrompt,
  restoreAgentBoardQuestion,
  withAgentPrompts,
  claimAction,
  CLAIM_MS,
  failedName,
  inboxOrder,
  isInboxFile,
  isQuestionHold,
  isQuestionStale,
  isTextLog,
  isTranscriptPath,
  keepInboxDone,
  keepInboxFailed,
  MAX_TRIES,
  RETAKE_TRY,
  RETAKE_PER_LOOK,
  promptKey,
  setAsideOf,
  readClaim,
  readTurn,
  retakenFailedName,
  takenName,
  turnOrder,
  normalizeTurnOrder,
  isBoardTurn,
  transcriptTail,
  turnsToDigest,
} from './inbox'
import type { AgentTurn } from './inbox'
import { keepRecent, liveToldKeys, remindersOf } from './remind'
import { oldMonthFiles, OLD_MONTHS_FOLDER } from './old-months'
import { makeFolderCommand, moveFileCommand } from './old-months-run'
import { addPruned, boardRecords, boardTag, companionKeys, countPruned, currentPart, doneRecord, inboxDropped, isExpiredRecord, isSameWrite, monthParts, overCapKeys, pruneBatch, prunedNote, prunedSince, prunedTotal, readMonthParts, RETENTION, storageDetails, staleFailedInbox, staleInboxTemps, staleStoreTemps, storeBytes, STORE_FILE, unseenFailedInbox } from './retention'
import type { ListedFile, StoreRecord } from './retention'
import { INBOX_DROPPED_FILE } from './hook-reporters'
import { withQueuedAnswers } from './board-status'
import { messagesFolder, queuedMessagingOf } from './queued-store'
import { agentName, answeredJson, answeredPath, buildView, handKeptSeenAt, isSeenText, keptQuestionCount, mirrorMatchesTask, parseAnswered, parseSeen, seenJson, seenPath, splitNote, statusLine, SWEEP_ARMED_KEY, viewCache, withAnswered, withSeen } from './view'
import type { StepRef, TaskRef, TaskRow, View, WaitingItem } from './view'
import { acknowledgementKeys, answeredToken, archiveQuestionsKept, isAnsweredBy, isTurnRecorded, refTasks, captureCovers, captureHashOf, captureJson, capturePath, copiesToKeep, cutOffScopes, emptyQuestions, identitiesToRetire, parseCapture, withCaptures, isAskedBy, isKeptQuestion, isQuestionProof, isQuestionSnapshot, isTornLedger, ledgerLeftovers, migratedAnswered, observeQuestions, ownQuestionsKey, parseQuestions, prunableProofs, questionProofJson, questionProofOf, questionProofPath, questionScope, questionStatsKey, questionWords, questionsJson, questionsPath, resolveQuestion, resolvedQuestionsToRetire, QUESTION_FILES_KEPT } from './questions'
import type { HeldCapture, HeldProof, QuestionAnswerEvidence, QuestionCapture, QuestionLedger, QuestionProofs, QuestionRecord } from './questions'

const PANE = 'agent-board'
const POLL_MS = 2000
const TICK_MS = 30 * 1000
// How often the inbox of other agents' turns is looked at: a stat, and a read when it changed.
const INBOX_MS = 5 * 1000
// How often a pull request whose checks are still running is looked at again.
const PR_MS = 2 * 60 * 1000
// How often a session looks for work old enough to archive, besides at its start.
const ARCHIVE_MS = 60 * 60 * 1000
const DAY = 24 * 60 * 60 * 1000
// How long a model call may take before it counts as no answer: one that never comes back
// must not hold the inbox, or a task's name, for good.
const MODEL_MS = 30 * 1000
// takeAgentTurns can ask three times when the block moves under it:
// ten files at three 30-second calls just fit CLAIM_MS.
const QUEUE_MAX = 10
// Why an inbox file is still there, kept in the store's `inboxFailed`.
const NO_SUMMARY = 'the model gave no summary and the reply asks nothing'
const NOT_KEPT = 'the block was not on the board when read back'

const EMPTY: ProgressSnapshot = { path: '', isMissing: true, error: null, mtimeMs: 0, size: 0, projects: [] }

const snapshot = atom({ plugin: 'agent-board', key: 'snapshot' } as const, EMPTY)
const here = atom({ plugin: 'agent-board', key: 'here' } as const, [] as string[])
const mine = atom({ plugin: 'agent-board', key: 'mine' } as const, null as ProgressMirror | null)
const mineAfter = atom({ plugin: 'agent-board', key: 'mineAfter' } as const, null as ProgressMirror | null)
const now = atom({ plugin: 'agent-board', key: 'now' } as const, 0)
const hasTaskTools = atom({ plugin: 'agent-board', key: 'hasTaskTools' } as const, true)

const expanded = atom({ plugin: 'agent-board', key: 'expanded' } as const, '')
const pressResults = atom({ plugin: 'agent-board', key: 'pressResults' } as const, {} as Record<string, PressResult>)
const answer = atom({ plugin: 'agent-board', key: 'answer' } as const, null as ProgressAnswer | null)
const resolveResult = atom({ plugin: 'agent-board', key: 'resolveResult' } as const, null as ResolveResult | null)
const isNotifyOn = atom({ plugin: 'agent-board', key: 'isNotifyOn' } as const, true)
const receiverState = atom({ plugin: 'agent-board', key: 'receiver' } as const, emptyReceiver())
// The person's /config theme, which picks the dark or light 和色 set.
const theme = atom({ plugin: 'agent-board', key: 'theme' } as const, 'dark')
// Steps finished today, from the journal.
const today = atom({ plugin: 'agent-board', key: 'today' } as const, 0)
const isSharedLockBlocked = atom({ plugin: 'agent-board', key: 'isSharedLockBlocked' } as const, false)
const isLegendOpen = atom({ plugin: 'agent-board', key: 'isLegendOpen' } as const, false)
// The progress bar's style (#1085), as the board's settings file last said: the page, the pane and
// the terminal board all write it there, and each poll looks again.
const barStyle = atom({ plugin: 'agent-board', key: 'barStyle' } as const, DEFAULT_BAR_STYLE as BarStyle)
// The page's message store as text, as the last poll read it (#1296): the answers queued for a session's next turn,
// which the pane counts as handled, as the page does. Null when there is none or it cannot be read.
const queuedStore = atom({ plugin: 'agent-board', key: 'queuedStore' } as const, null as string | null)
// The language the pane speaks (strings.ts resolveLang), settled at session start.
const lang = atom({ plugin: 'agent-board', key: 'lang' } as const, 'zh-TW')
// Which folded sections the person opened; kept across sessions in $.store.
const opened = atom({ plugin: 'agent-board', key: 'opened' } as const, [] as string[])
// When the pane first saw each hand-kept task done (by doneKey), to archive it a day later.
const doneSeen = atom({ plugin: 'agent-board', key: 'doneSeen' } as const, {} as Record<string, number>)
// Questions the person marked answered (view.ts askKeys), read from progress-answered.json
// beside progress.md, which every session on this machine and the board script share.
const hiddenAsks = atom({ plugin: 'agent-board', key: 'hiddenAsks' } as const, [] as string[])
const questionLedger = atom({ plugin: 'agent-board', key: 'questionLedger' } as const, emptyQuestions())
const goneSessions = atom({ plugin: 'agent-board', key: 'goneSessions' } as const, [] as string[])
const hasQuestionsProblem = atom({ plugin: 'agent-board', key: 'hasQuestionsProblem' } as const, false)
const hasPendingQuestionsProblem = atom({ plugin: 'agent-board', key: 'hasPendingQuestionsProblem' } as const, false)
const firstSeen = atom({ plugin: 'agent-board', key: 'firstSeen' } as const, {} as Record<string, number>)
// The review whose reply box Needs changes opened.
const revising = atom({ plugin: 'agent-board', key: 'revising' } as const, '')

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

// `$.state` starts empty after a /clear. The language and whether notifications are off hold for the process, so the next
// conversation takes them from here.
let langInUse = ''
let isNotifyOff: boolean | null = null
// Both are still read: what is drawn from them is drawn again when they change.
const currentLang = async ($: EngineInterface): Promise<Lang> => {
  const held = await read($, lang)
  return langOf(langInUse || held) ?? 'zh-TW'
}
const isNotifying = async ($: EngineInterface): Promise<boolean> => (await read($, isNotifyOn)) && isNotifyOff !== true
const wordsOf = async ($: EngineInterface): Promise<Strings> => STRINGS[await currentLang($)]

// The step for an approval that has waited long enough, only in a session that keeps a Task list (the
// same rule as a closing question); a failed save leaves the tool's own dialog untouched.
const showApproval = async ($: EngineInterface, own: Conversation, id: string, tool: string): Promise<void> => {
  const mirror = await mineOf($, own)
  if (mirror === null || mirror.source !== 'tasks' || mirror.tasks.length === 0) return
  const step = (await wordsOf($)).claudeApprovalStep(tool)
  // The dialog can end while the words are read: the save checks again, and the flag is set first
  // so a turn ending during the save still takes the step back.
  if (!own.pendingApprovals.has(id)) return
  own.hasApprovalStep = true
  own.approvalRevision += 1
  // Another question may hold the board now: saveMine raises this step once that one clears (#1106).
  own.readyApprovals.set(id, step)
  await saveMine($, own, one => own.pendingApprovals.has(id) ? markApproval(one, step) : one)
  await settle($, own)
}

// A failed closure must leave its source available to the next ledger pass. Retry outside
// the write queue, since settling the mirror itself queues a write and a poll.
const finishApproval = async ($: EngineInterface, own: Conversation): Promise<void> => {
  if (!own.hasApprovalStep || own.pendingApprovals.size > 0 || own.isClosingApproval) return
  const revision = own.approvalRevision
  const isCurrent = (): boolean => own.approvalRevision === revision && own.pendingApprovals.size === 0
  own.isClosingApproval = true
  try {
    await saveMine($, own, one => isCurrent() ? closeApproval(one) : one)
    await settle($, own)
    if (!isCurrent()) return
    const path = await progressPath($)
    if (!(await pollQuestions($, path, parseProgress(await readText($, path))))) return
    // A new approval can arrive during any engine call, including the mirror update.
    if (!isCurrent()) return
    await saveMine($, own, one => {
      if (!isCurrent()) return one
      own.hasApprovalStep = false
      return clearApproval(one)
    })
    await settle($, own)
  } catch {
    // The stored or rendered closure and the retry flag survive a denied write.
  } finally {
    own.isClosingApproval = false
  }
}

// An input as text, the same for any order of its keys.
const inputText = (input: unknown): string | undefined => JSON.stringify(input, (_key, one: unknown) =>
  typeof one === 'object' && one !== null && !Array.isArray(one) ? Object.fromEntries(Object.entries(one).sort(([a], [b]) => a < b ? -1 : 1)) : one)

// Claude Code shows its own dialog. Its request names no call, so it stands for each call it can be about: those with its
// tool and input, or all of its tool when another plugin changed the input. A subagent's call never has a step.
const askedPerson = ($: EngineInterface, e: { agent_id?: unknown; tool_name: string; tool_input: unknown }): void => {
  if (typeof e.agent_id === 'string' && e.agent_id !== '') return
  const own = conversation
  const input = inputText(e.tool_input)
  const ofTool = [...own.checkedCalls].filter(([, call]) => call.tool === e.tool_name)
  const equal = ofTool.filter(([, call]) => inputText(call.input) === input)
  for (const [id, { tool }] of equal.length > 0 ? equal : ofTool) {
    if (own.pendingApprovals.has(id)) continue
    own.pendingApprovals.set(id, tool)
    $.clock.after(APPROVAL_MS, () => {
      if (own.pendingApprovals.has(id)) showApproval($, own, id, tool).catch(() => undefined)
    })
  }
}

// No id means the turn or session ended, whatever approvals were pending.
const dropApproval = async ($: EngineInterface, own: Conversation, id?: string): Promise<void> => {
  if (id === undefined) {
    own.checkedCalls.clear()
    own.pendingApprovals.clear()
    own.readyApprovals.clear()
  } else {
    own.pendingApprovals.delete(id)
    own.readyApprovals.delete(id)
  }
  await finishApproval($, own)
}

// Module state: reset by a reload, which only happens between turns.
let isPolling = false
const APPROVAL_MS = 3000
let receiver: Receiver | null = null
let receiverTimer: { cancel: () => void } | null = null
// A hub that does not answer within this holds no tick up: it is a poll that failed.
const HUB_MS = 5000
const RECEIVER_END_MS = 500
let writes: Promise<unknown> = Promise.resolve()
let questionTrims: Promise<void> = Promise.resolve()
let settingSaves: Promise<unknown> = Promise.resolve()
let askSeq = 0
let pressSeq = 0
let isPaneOpen = false
let hasNoPaneSurface = false
let hasPaneOpenAnswer = false
// /progress runs still starting the board page; the footer says so until each one answers.
let startingPages = 0
// The model's name for the board tool: the host prefixes the registered name, so it is the host's answer.
let boardToolName: string | null = null
let lastStatus: string | undefined
let isCheckingPr = false
// gh is tried until it fails to start (not installed) or says it is signed out.
let hasGh = true
let countedDay = ''
// Set once the questions and due dates already on file at the start are counted as told.
let isReminderSeeded = false
let isReminding = false
// What is kept for one conversation. This process has one open at a time, and after a /clear it goes on with the next one, for
// which no session.start is raised. Hooks, timers and presses take `conversation` first, before they wait for anything, and pass
// it on, so that what comes late for one that was left stays out of the next one (#2911). Only `submitOwn` and the receiver's
// `isBusy` read it at the moment they run: both are about the session as it is then.
const newConversation = (after = '', isResumed = false) => ({
  // The session id that a /clear or a /resume left behind. '' for a conversation that Claude Code started.
  after,
  // What a /resume goes back to can have its row in the store.
  isResumed,
  // The name `$.state` holds its row under after a /clear or a /resume: its own, since one conversation can be left more than once.
  rowName: after === '' ? '' : Array.from({ length: 16 }, () => Math.floor(Math.random() * 16).toString(16)).join(''),
  // After a /resume the prompts of the person, until the next turn starts: when each was typed, and whether it is through.
  typed: [] as { at: number; isIn: boolean }[],
  isTurnRunning: false,
  // When its last turn here ended; 0 before the first one, and Infinity until the clock has said it.
  turnEnd: 0,
  // Calls whose check says that a person has to approve them, under their tool_use_id. In auto mode a classifier answers that and
  // nobody is asked, so a call waits here for the permission request that says so (#2505).
  checkedCalls: new Map<string, { tool: string; input: unknown }>(),
  // Tools the person is being asked to approve (#1048): tool_use_id to tool name. One that is still here
  // after APPROVAL_MS puts a waiting step on the board; its tool.call ending, or the turn or session
  // ending, takes the step back. `hasApprovalStep` is whether this session has written one.
  pendingApprovals: new Map<string, string>(),
  hasApprovalStep: false,
  // Approvals that have waited APPROVAL_MS, with their steps: one may sit behind another question until that one clears.
  readyApprovals: new Map<string, string>(),
  approvalRevision: 0,
  isClosingApproval: false,
  // What the person said this turn, for summing the turn up when it ends.
  turnPrompt: '',
  // Whether the prompt starting the next turn is the person's own message, as prompt.submit
  // saw it.
  // turn.start has no origin; undefined alone permits its legacy text fallback.
  nextTurnNotification: undefined as boolean | undefined,
  hasTurnBackgroundLaunch: false,
  observedTurnTools: [] as string[],
  // What this turn asks in the desktop app's own question box, as the last call that filled the box has it (#2506).
  turnAsk: null as string | null,
  // How many turns ended on a question of that box. In a session without a Task list, a summary of a turn that ended before the
  // newest of them, or that asked it, adds what the turn did and leaves the question alone.
  boxAsks: 0,
  // What the end of a turn that read the board goes by (#884): that it did, whether a question of its own was answered in
  // Claude's dialog, whether the person wrote again while it ran, and which turn it is.
  hasReadBoard: false,
  hasTurnDialog: false,
  hasLaterReply: false,
  mainTurn: undefined as string | undefined,
  turnBackgroundJobIds: new Set<string>(),
  turnBackgroundLaunchesWithoutId: 0,
  // The background jobs of this session, of which only the four background fields count. Each start and each end changes them
  // at once, so their order is the order of the events, and every save of the mirror carries them as they are then
  // (saveMine). No hook waits for one of those saves and none depends on another: one that is late, runs twice or never comes
  // back leaves no wrong count (#2838). Undefined until the session is loaded: a reload takes them from the mirror.
  background: undefined as ProgressMirror | undefined,
  // Numbers the saves of the mirror in the order they changed it, and says which is the newest one stored.
  saves: 0,
  lastStored: 0,
  // Counts the sessions this process has ended: a job started in one of them is not one of the next.
  endedSessions: 0,
  // From the end of a session to its next turn, or the first one of the session that goes on after it.
  isSessionOver: false,
  // The save of a turn's summary. The next turn's start and end and the end of the session wait for it, since a summary stored
  // after them would stand over what they record; but only so long. One that takes longer is left out: `summaryRound` moves on.
  summarySave: null as Promise<unknown> | null,
  summaryRound: 0,
  // The background subagents that count, by name, each with its job's id. In auto mode no notice names the job when a
  // subagent has finished: only the end of its own run is told, and that carries its name alone (#2840).
  subagentJobs: new Map<string, string>(),
  // The jobs taken off at such an end. A notice of one can still come.
  endedJobs: new Set<string>(),
  // The starts not answered yet. The answer is what tells a subagent's name, so each holds the names whose runs have
  // ended since it was asked for: its own can be among them.
  openStarts: new Set<Set<string>>(),
})
type Conversation = ReturnType<typeof newConversation>
let conversation = newConversation()
// A first turn's wait for its project and folder.
const PLACE_MS = 1000
const SUMMARY_MS = 5000
const SUMMARY_END_MS = 500
let isDraining = false
// Other agents' turns are summed up one session's files at a time, after the drain that took
// them has let go of the inbox.
let digests: Promise<unknown> = Promise.resolve()
const inboxQueued = new Set<string>()
// Set once this session has made sure the store has a record of the inbox (see drainInbox).
let hasInboxRecord = false
let inboxSeen = -1
let inboxListed = 0
// Each retained file and reason is named once, so two stuck files cannot take turns notifying.
const inboxNoticesShown = new Set<string>()
const inboxRetakeRefused = new Map<string, number>()
const inboxHoldMissing = new Map<string, number>()
const pendingJournals = new Map<string, Record<string, string[]>>()
const pendingInboxQuestions = new Map<string, PendingTurn>()
const heldInboxQuestions = new Set<string>()
let heldInboxQuestionsAt: number | null = null
const droppingInboxQuestions = new Set<string>()
let pendingQuestionRetry: Promise<PendingTurn[]> | null = null
let hasRestoredInboxQuestions = false
const journalNoticesShown = new Set<string>()
let journalNoticeKey = ''
const pushedBySession = new Map<string, Set<string>>()

// CLAUDE_PROGRESS_FILE wins; then CLAUDE_CONFIG_DIR, where Claude Code keeps its own files
// when moved; otherwise ~/.claude/progress.md. USERPROFILE comes before HOME because that is
// where Claude Code keeps ~/.claude on Windows even when HOME is set (Git Bash, MSYS); it is
// unset on macOS and Linux.
// Worked out once per session (session.start); the 2-second poll and the inbox look reuse it.
let knownPath: string | null = null

const progressPath = async ($: EngineInterface): Promise<string> => {
  if (knownPath === null) knownPath = await findProgressPath($)

  return knownPath
}

// One cheap trip to the host and back. The hooks worker answers Claude Code's heartbeat only
// while it waits on the host, and Claude Code unloads a mod whose worker has not answered for
// 5 s (#371), so a long run of the board's own work (a big board's view, many store reads)
// stops here between its parts. A failed look changes nothing.
const breathe = async ($: EngineInterface): Promise<void> => {
  await $.fs.exists(await progressPath($)).catch(() => false)
}

const findProgressPath = async ($: EngineInterface): Promise<string> => {
  const explicit = await $.env.get('CLAUDE_PROGRESS_FILE')
  if (explicit !== undefined && explicit !== '') return explicit
  const config = (await $.env.get('CLAUDE_CONFIG_DIR'))?.replace(/[\\/]+$/, '')
  if (config !== undefined && config !== '') return [config, 'progress.md'].join(config.includes('\\') ? '\\' : '/')
  const home = ((await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME')) ?? '').replace(/[\\/]+$/, '')
  const sep = home.includes('\\') ? '\\' : '/'

  return [home, '.claude', 'progress.md'].join(sep)
}

// One archive file per month (progress-archive-2026-10.md), so none grows past what one
// read can hold.

// Where other agents' hooks leave their turns: a folder beside progress.md.
const inboxPath = (path: string): string => {
  const sep = path.includes('\\') ? '\\' : '/'

  return `${path.replace(/[\\/][^\\/]*$/, '')}${sep}progress-inbox`
}

// Windows decides which shell runs a command and which reporter script an agent gets; the
// path alone does not say (`CLAUDE_PROGRESS_FILE=C:/Users/me/progress.md`).
const isWindows = async ($: EngineInterface, path: string): Promise<boolean> => isWindowsHost(await $.env.get('OS'), path)

const sepOf = (path: string): string => (path.includes('\\') ? '\\' : '/')

// The engine's file calls cannot rename or delete; the system's own commands do. A file another
// session already removed must not stop the rest of the batch (Remove-Item would stop at it with
// -ErrorAction Stop). Windows ignores the command's exit code, including a missing path's error;
// the look at the files afterwards says what went. POSIX still checks rm -f's exit code.
const removeFiles = async ($: EngineInterface, files: readonly string[], isWin: boolean): Promise<boolean> => {
  if (files.length === 0) return true
  const argv = isWin
    ? ['powershell', '-NoProfile', '-Command', `Remove-Item -Force -LiteralPath ${files.map(psQuote).join(',')} -ErrorAction SilentlyContinue; exit 0`]
    : ['rm', '-f', ...files]
  const ran = await $.process.run(argv, { timeoutMs: 10000 }).catch(() => null)
  if (ran === null || (!isWin && ran.exitCode !== 0)) return false
  for (const file of files) if (await $.fs.exists(file)) return false

  return true
}

// A rename either happens or fails as a whole, so two sessions renaming one file cannot both
// succeed: true for the one that did.
const moveFile = async ($: EngineInterface, from: string, to: string, isWin: boolean): Promise<boolean> => {
  const argv = isWin
    ? ['powershell', '-NoProfile', '-Command', `Move-Item -LiteralPath ${psQuote(from)} -Destination ${psQuote(to)} -ErrorAction Stop`]
    : ['mv', from, to]
  const ran = await $.process.run(argv, { timeoutMs: 10000 }).catch(() => null)

  return ran !== null && ran.exitCode === 0
}

// A short Node child avoids a cold PowerShell start on Windows. Linking this session's own file
// refuses an existing target, so another session's ledger is never replaced. The move command
// stays for volumes without hard links and computers without Node on their path. `mv -n` also
// answers 0 when it skips a target, so success requires the source to be gone.
const placeFile = async ($: EngineInterface, from: string, to: string, isWin: boolean): Promise<boolean> => {
  const linked = await $.process.run(['node', '-e', LEDGER_LINK, '--', from, to], { timeoutMs: 10000 }).catch(() => null)
  if (linked?.exitCode === 0) return !(await $.fs.exists(from))
  // Codes 70 to 72 are also common exit codes of other programs, so a `node` wrapper failing on
  // its own reaches the move command unless the ledger is really there.
  if (linked?.exitCode === LINK_EXISTS && await $.fs.exists(to)) return false
  // The ledger is in place but this session's temp could not be removed at once (another program
  // held it open). It is only a second name for the same bytes, so removing it again is safe.
  if (linked?.exitCode === LINK_KEPT_SOURCE && await $.fs.exists(to)) return await removeFiles($, [from], isWin)

  const argv = isWin
    ? ['powershell', '-NoProfile', '-Command', `Move-Item -LiteralPath ${psQuote(from)} -Destination ${psQuote(to)} -ErrorAction Stop`]
    : ['mv', '-n', from, to]
  const ran = await $.process.run(argv, { timeoutMs: 10000 }).catch(() => null)

  return ran !== null && ran.exitCode === 0 && !(await $.fs.exists(from))
}

// The completed temp file goes to disk before it replaces the ledger (#2628): the engine has no flush call, so a Node child
// makes it. True when the child said it flushed. Anything else is a flush that did not happen and the old ledger stays: a child
// that started and did not finish (a timeout, a kill), one that failed, or a Node that could not be launched (EACCES, EAGAIN).
// Only positive proof of no Node moves the file unflushed, as before: a run rejected with ENOENT or "command not found", or the
// shell's 127 with no output and that same text on stderr.
const NO_PROGRAM = /\bENOENT\b|command not found|is not recognized/i
const flushFile = async ($: EngineInterface, file: string): Promise<boolean> => {
  let isAbsent = false
  const ran = await $.process.run(['node', '-e', LEDGER_FLUSH, '--', file], { timeoutMs: 10000 }).catch((error: unknown) => {
    isAbsent = NO_PROGRAM.test(messageOf(error))
    return null
  })
  if (ran === null) return isAbsent
  return ran.exitCode === 0 && ran.stdout === FLUSH_DONE || ran.exitCode === 127 && ran.stdout === '' && NO_PROGRAM.test(ran.stderr)
}

// The temp file is complete before it replaces the ledger, so readers never see half a write. On
// Windows a reader can still find no ledger for a moment while the replace runs.
const replaceFile = async ($: EngineInterface, from: string, to: string, isWin: boolean): Promise<boolean> => {
  const argv = isWin
    ? ['powershell', '-NoProfile', '-Command', `Move-Item -Force -LiteralPath ${psQuote(from)} -Destination ${psQuote(to)} -ErrorAction Stop`]
    : ['mv', '-f', from, to]
  const ran = await $.process.run(argv, { timeoutMs: 10000 }).catch(() => null)

  return ran !== null && ran.exitCode === 0
}

// A batch of replacements in one Node start: each PowerShell start can take over 10 s on a slow
// Windows machine, and 50 of them in a row made a receipt batch fail half way. The argv of one
// run stays under ARGV_BUDGET characters, well inside Windows' 32,767-character command line with
// the script itself, so a batch of 50 deep paths is still one start. A pair still not placed
// afterwards (a failed rename, a missing or failing `node`) goes through the per-file move. The
// answer is what the files hold, so the exit code alone never counts. True for each pair whose
// source is gone.
const ARGV_BUDGET = 24000
const replaceFiles = async ($: EngineInterface, pairs: readonly (readonly [string, string])[], isWin: boolean): Promise<boolean[]> => {
  const chunks: (readonly [string, string])[][] = []
  let used = 0
  for (const pair of pairs) {
    const size = pair[0].length + pair[1].length + 4
    if (chunks.length === 0 || used + size > ARGV_BUDGET) {
      chunks.push([])
      used = 0
    }
    chunks[chunks.length - 1]?.push(pair)
    used += size
  }
  const placed: boolean[] = []
  for (const chunk of chunks) {
    await $.process.run(['node', '-e', LEDGER_RENAMES, '--', ...chunk.flat()], { timeoutMs: 10000 }).catch(() => null)
    for (const [from, to] of chunk) {
      if (await $.fs.exists(from)) placed.push(await replaceFile($, from, to, isWin) && !(await $.fs.exists(from)))
      else placed.push(true)
    }
  }

  return placed
}

type Completion = Awaited<ReturnType<EngineInterface['model']['complete']>>

// A model call that gives up after MODEL_MS, answering undefined as a failed call does.
const complete = ($: EngineInterface, request: Parameters<EngineInterface['model']['complete']>[0]): Promise<Completion | undefined> =>
  new Promise(resolve => {
    $.clock.after(MODEL_MS, () => resolve(undefined))
    $.model.complete(request).then(resolve, () => resolve(undefined))
  })

// Another session on this machine, or the board script, may mark a question answered: its file
// is a stat per poll too. A read that fails, or that catches a write half-way, is tried again on
// the next poll, and the list in hand stays until then.
// Null until the first look, so a list kept in the store is checked against the file even when
// the file is gone.
let answeredSeen: string | null = null
// The stat it took, for the idle question key, so the key does not stat the file again.
const pollAnswered = async ($: EngineInterface, path: string): Promise<{ mtimeMs: number; size: number } | null> => {
  const file = answeredPath(path)
  const stat = await $.fs.stat(file).catch(() => undefined)
  const seen = stat === undefined ? '' : `${stat.mtimeMs}:${stat.size}`
  const taken = stat === undefined ? null : { mtimeMs: stat.mtimeMs, size: stat.size }
  if (seen === answeredSeen) return taken
  const now = await $.clock.now()
  const list = stat === undefined ? [] : await $.fs.read(file).then(text => parseAnswered(text, now - stat.mtimeMs), () => null)
  if (list === null) return taken
  answeredSeen = seen
  await update($, hiddenAsks, () => list)
  // Before progress.md is first read the snapshot is empty; that first read draws both.
  if ((await read($, snapshot)).path !== path) return taken
  await refreshStatus($)
  return taken
}

// Marks whose question has left the file go, so the same words asked again later show. Run once
// the file has held still for a poll, so a write caught half-way never drops one, and only while
// it still holds still (`mtimeMs`, `size`), on disk as well as in this session's last look: a
// file another session or the board changed meanwhile waits for its own turn.
let isPrunePending = false
let questionWrite = 0
let questionFailures = 0
let questionRaces = 0
let questionFailedSince: number | null = null
// Board writes and prompt receipts are already committed when settling can race.
// Keep their evidence through ordinary polls rather than replaying intake without it.
const answeredPending = new Map<string, QuestionAnswerEvidence>()
// When a successful pass first carried each entry. Settling is safe to repeat, so evidence stays
// ten minutes after that instead of until any inbox record of its session shows up: a record
// another session writes late still settles, and sessions that never ask do not pile up.
const answeredKeptSince = new Map<string, number>()
// How many answers were ever added or updated. The idle question key holds this count rather than
// the answers themselves, so a new answer moves the key and one aging out does not: the pass before
// already carried it, and dropping it gives a pass nothing new to do (#416).
let answersAdded = 0
const rememberAnswered = (turns: readonly AgentTurn[]): void => {
  for (const turn of turns) {
    if (turn.event !== 'turn' || turn.answer.trim() === '' || turn.at === undefined || !Number.isFinite(turn.at)) continue
    const key = JSON.stringify([turn.agent, turn.id, turn.session])
    if ((answeredPending.get(key)?.at ?? -Infinity) >= turn.at) continue
    answeredPending.set(key, { agent: turn.agent, id: turn.id, session: turn.session, event: turn.event, at: turn.at })
    answeredKeptSince.delete(key)
    answersAdded += 1
  }
}
const pendingQuestionProofs = new Map<string, { path: string; kind: keyof QuestionProofs; hash: string }>()
// A capture or proof file is named by the hash of what it holds, so a name never changes
// meaning: each is read and checked the first time it is listed, and again only if its size or
// time moves (#156). A file that fails the check is not remembered, so it fails as it always has
// and a write caught half-way is looked at again.
const capturesRead = new Map<string, { stamp: string; capture: QuestionCapture }>()
const proofsRead = new Map<string, string>()
const stampOf = (entry: { size: number; mtimeMs: number }): string => `${entry.size}:${entry.mtimeMs}`
// What the listing did not show is forgotten, so the memory follows the folder.
const forgetUnlisted = (known: Map<string, unknown>, family: string, listed: ReadonlySet<string>): void => {
  for (const file of known.keys()) if (file.startsWith(family) && !listed.has(file)) known.delete(file)
}
const heldCaptures = async ($: EngineInterface, path: string): Promise<HeldCapture[] | null> => {
  try {
    const held: HeldCapture[] = []
    const listed = new Set<string>()
    for (const entry of await $.fs.list(path.replace(/[\\/][^\\/]*$/, ''))) {
      const hash = captureHashOf(path, entry.name)
      if (hash === null) continue
      const file = capturePath(path, hash)
      listed.add(file)
      const remembered = capturesRead.get(file)
      let capture = entry.kind === 'file' && remembered?.stamp === stampOf(entry) ? remembered.capture : null
      if (capture === null) {
        capture = entry.kind === 'file' ? parseCapture(await $.fs.read(file), hash) : null
        if (capture === null) return null
        capturesRead.set(file, { stamp: stampOf(entry), capture })
      }
      held.push({ hash, mtimeMs: entry.mtimeMs, capture })
    }
    forgetUnlisted(capturesRead, `${path.replace(/\.md$/i, '')}-questions-source-`, listed)
    return held
  } catch {
    return null
  }
}
const questionCapturesFor = async ($: EngineInterface, path: string): Promise<QuestionCapture[] | null> => (await heldCaptures($, path))?.map(one => one.capture) ?? null
const keepQuestionCapture = async ($: EngineInterface, path: string, record: QuestionRecord, disposition: QuestionCapture['disposition']): Promise<void> => {
  const text = captureJson(record, disposition)
  const file = capturePath(path, sha256(text))
  if (!(await $.fs.exists(file))) await $.fs.write(file, text)
  if (await $.fs.read(file) !== text) throw new Error('QUESTION_RETENTION_FAILED')
}
const heldProofs = async ($: EngineInterface, path: string): Promise<HeldProof[] | null> => {
  try {
    const held: HeldProof[] = []
    const listed = new Set<string>()
    for (const entry of await $.fs.list(path.replace(/[\\/][^\\/]*$/, ''))) {
      const proof = questionProofOf(path, entry.name)
      if (proof === null) continue
      const file = questionProofPath(path, proof.kind, proof.hash)
      listed.add(file)
      if (entry.kind !== 'file') return null
      if (proofsRead.get(file) !== stampOf(entry)) {
        if (!isQuestionProof(await $.fs.read(file), proof.kind, proof.hash)) return null
        proofsRead.set(file, stampOf(entry))
      }
      held.push({ ...proof, mtimeMs: entry.mtimeMs })
    }
    forgetUnlisted(proofsRead, `${path.replace(/\.md$/i, '')}-questions-`, listed)
    return held
  } catch {
    return null
  }
}
const questionProofsFor = async ($: EngineInterface, path: string): Promise<QuestionProofs | null> => {
  if ([...pendingQuestionProofs.values()].some(proof => proof.path === path)) return null
  const held = await heldProofs($, path)
  if (held === null) return null
  const proofs: QuestionProofs = { retired: [], consumed: [] }
  for (const one of held) proofs[one.kind].push(one.hash)

  return proofs
}

const keepQuestionProof = async ($: EngineInterface, path: string, kind: keyof QuestionProofs, hash: string): Promise<void> => {
  const file = questionProofPath(path, kind, hash)
  pendingQuestionProofs.set(file, { path, kind, hash })
  const text = questionProofJson(kind, hash)
  if (await $.fs.exists(file)) {
    // A copy a crash cut short is written again whole; the name already says what the proof proves (#2625).
    if (!isQuestionProof(await $.fs.read(file), kind, hash)) await $.fs.write(file, text)
  } else {
    await $.fs.write(file, text)
  }
  if (await $.fs.read(file) !== text) throw new Error('QUESTION_PROOF_NOT_KEPT')
  pendingQuestionProofs.delete(file)
}
// The capture and proof files grow with every question, so the archive sweep (session start,
// hourly, tidy; never the poll) trims them to the newest 16 of each kind (#156). Which of the
// older ones can go is decided in `captureCovers` and `prunableProofs`: only what the ledger
// file or a newer file already holds. The listing alone says whether there is anything to trim,
// so an hour with nothing over the floor reads no file. The choice is made outside the write
// queue from what the polls remember of each file by its size and time, so it never holds up the
// inbox and a sweep with nothing to remove reads nothing (#416). Before anything goes, each file
// to remove and the file that lets it go (the retirement proof, or the newest newer copy that
// holds what it holds) is read again from disk; one that fails its check stops the sweep and is
// forgotten, so the next look reads it afresh. Only the removal goes through the queue, and only
// while the ledger and the acknowledgement list are still the ones the choice was made from.
// The 200 removals per sweep are shared with torn ledgers and temporary copies, which go first,
// in the write queue; a failed leftover sweep ends the sweep because it may already have removed
// files.
const PRUNED_PER_SWEEP = 200
const pruneQuestionFiles = async ($: EngineInterface, path: string): Promise<void> => {
  if ([...pendingQuestionProofs.values()].some(proof => proof.path === path)) return
  const dir = path.replace(/[\\/][^\\/]*$/, '')
  const entries = await $.fs.list(dir)
  // A sweep with no leftover in the listing takes no turn in the write queue.
  const leftovers = ledgerLeftovers(path, entries, await $.clock.now())
  const left = leftovers.torn.length === 0 && leftovers.temps.length === 0 ? 0 : await enqueue(() => sweepLedgerLeftovers($, path, dir, entries)).catch(() => PRUNED_PER_SWEEP)
  if (left >= PRUNED_PER_SWEEP) return
  const allowance = PRUNED_PER_SWEEP - left
  const names = entries.map(entry => entry.name)
  const proofsOf = (kind: keyof QuestionProofs): number => names.filter(name => questionProofOf(path, name)?.kind === kind).length
  if (names.filter(name => captureHashOf(path, name) !== null).length <= QUESTION_FILES_KEPT && proofsOf('retired') <= QUESTION_FILES_KEPT && proofsOf('consumed') <= QUESTION_FILES_KEPT) return
  const captures = await heldCaptures($, path)
  const proofs = await heldProofs($, path)
  if (captures === null || proofs === null) return
  const file = questionsPath(path)
  const text = await readText($, file)
  const ledger = parseQuestions(text)
  const answeredText = await readText($, answeredPath(path))
  const answered = parseAnswered(answeredText)
  if (ledger === null || answered === null) return
  const covers = captureCovers(ledger, captures, proofs.filter(one => one.kind === 'retired').map(one => one.hash))
  const doomedProofs = prunableProofs(ledger, captures.map(one => one.capture), answered, proofs)
  const sweep = [
    ...covers.map(one => capturePath(path, one.hash)),
    ...doomedProofs.map(one => questionProofPath(path, one.kind, one.hash)),
  ].slice(0, allowance)
  if (sweep.length === 0) return
  const checks = new Map<string, { hash: string; kind: keyof QuestionProofs | null }>()
  for (const one of covers.slice(0, allowance)) {
    checks.set(capturePath(path, one.hash), { hash: one.hash, kind: null })
    if (one.cover !== null) checks.set(capturePath(path, one.cover), { hash: one.cover, kind: null })
    if (one.retired !== null) checks.set(questionProofPath(path, 'retired', one.retired), { hash: one.retired, kind: 'retired' })
  }
  for (const proof of doomedProofs.slice(0, Math.max(0, allowance - covers.length))) {
    checks.set(questionProofPath(path, proof.kind, proof.hash), { hash: proof.hash, kind: proof.kind })
  }
  // Each read is a trip to the host, so the mod answers its heartbeat between any two of them.
  for (const [checked, check] of checks) {
    const body = await $.fs.read(checked).catch(() => null)
    const isValid = body !== null && (check.kind === null ? parseCapture(body, check.hash) !== null : isQuestionProof(body, check.kind, check.hash))
    if (!isValid) {
      capturesRead.delete(checked)
      proofsRead.delete(checked)
      return
    }
  }
  const isWin = await isWindows($, file)
  await enqueue(async () => {
    if ([...pendingQuestionProofs.values()].some(proof => proof.path === path) || await readText($, file) !== text || await readText($, answeredPath(path)) !== answeredText) return
    // A bounded sweep lets waiting writes through before the next trim; a few dozen paths to
    // each process also keeps its command line far below the system's limit.
    for (let from = 0; from < sweep.length; from += 50) if (!(await removeFiles($, sweep.slice(from, from + 50), isWin))) return
  })
}
// Trims serialize separately so a tidy waits for an earlier trim without holding the write queue.
const trimQuestionFiles = ($: EngineInterface): Promise<void> => {
  const run = questionTrims.then(async () => pruneQuestionFiles($, await progressPath($)))
  questionTrims = run.catch(() => undefined)

  return run
}
// Torn ledgers past the newest few or over a week old, and temporary copies of a ledger write a
// day old (#156), sharing the sweep's 200 removals with captures and proofs. The
// ledger is read only when a temporary copy is old enough to go, since one goes only while the
// ledger itself reads. A torn file is read first: when putting a moved-aside ledger back failed,
// a whole ledger keeps the torn name.
const sweepLedgerLeftovers = async ($: EngineInterface, path: string, dir: string, entries: ReadonlyArray<{ name: string; mtimeMs: number }>): Promise<number> => {
  // The shared allowance keeps thousands of leftovers from holding the write queue or being
  // read all at once; the rest goes at the next sweep.
  const leftovers = ledgerLeftovers(path, entries, await $.clock.now())
  const torn = leftovers.torn.slice(0, PRUNED_PER_SWEEP)
  const temps = leftovers.temps.slice(0, PRUNED_PER_SWEEP - torn.length)
  const fileOf = (name: string): string => `${dir}${sepOf(dir)}${name}`
  const isLedgerRead = temps.length > 0 && await readText($, questionsPath(path)).then(text => parseQuestions(text) !== null, () => false)
  const tornText = await Promise.all(torn.map(name => readText($, fileOf(name)).then(text => isTornLedger(text), () => false)))
  const doomed = [...torn.filter((_, n) => tornText[n]), ...(isLedgerRead ? temps : [])].map(fileOf)
  if (doomed.length === 0) return 0
  const isWin = await isWindows($, path)
  for (let from = 0; from < doomed.length; from += 50) if (!(await removeFiles($, doomed.slice(from, from + 50), isWin))) return doomed.length
  return doomed.length
}
const pruneAnswered = async ($: EngineInterface, path: string, projects: readonly ProgressProject[], mtimeMs: number, size: number): Promise<void> => {
  // The ledger retires identities; old acknowledgement bytes remain available for migration.
  const disk = await $.fs.stat(path).catch(() => undefined)
  if (disk?.mtimeMs !== mtimeMs || disk.size !== size) return
  await pollQuestions($, path, projects, true)
}

let questionsRunning: Promise<boolean> | null = null
const passQuestions = async ($: EngineInterface, path: string, projects: readonly ProgressProject[], isSettled = false, captured: readonly PendingTurn[] = [], answeredTurns: readonly QuestionAnswerEvidence[] = [], resolveId?: string): Promise<boolean> => {
  const file = questionsPath(path)
  let outcome: 'ok' | 'race' | 'fault' = 'fault'
  let at = 0
  try {
    at = await $.clock.now()
    const mirror = await mineOf($)
    const answered = await read($, hiddenAsks)
    const pending = [...(await pendingTurns($)), ...captured]
    // A delayed save keeps the turn's age, including when a normal poll saw its block first. Each
    // turn is serialised once, not once for every record (#416).
    const capturedAt = new Map<string, number>()
    for (const turn of captured) {
      const time = turn.sourceAt ?? turn.at
      if (!Number.isFinite(time) || time < 0) continue
      const json = JSON.stringify(turn)
      capturedAt.set(json, Math.min(capturedAt.get(json) ?? time, time))
    }
    const observe = (current: ReturnType<typeof emptyQuestions>, proofs: QuestionProofs | undefined): ReturnType<typeof emptyQuestions> => {
      const observed = observeQuestions(current, projects, mirror, answered, at, isSettled, incarnation, proofs, pending, answeredTurns, frozen).ledger
      return { ...observed, records: observed.records.map(record => {
        // A running minimum: a record can hold more sources than a call takes arguments.
        let first = record.firstObserved
        for (const source of record.producerSources ?? []) first = Math.min(first, capturedAt.get(source) ?? first)
        return first === record.firstObserved ? record : { ...record, firstObserved: first }
      }) }
    }
    const session = await $.session.id()
    const incarnation = `${session}:${at}:${questionWrite++}`
    const isWin = await isWindows($, file)
    // A ledger that is not JSON at all was cut off by a write that never finished: moved aside,
    // it is rebuilt from the source copies as a missing one is. JSON in a shape this version does
    // not know may be a newer version's, so parseQuestions leaves that alone.
    const quarantine = async (): Promise<boolean> => {
      const aside = `${file}.torn-${at}-${session}`
      if (!(await moveFile($, file, aside, isWin))) {
        // Another session moved it aside first or wrote a good one: that is a race, not a fault.
        if (!isTornLedger(await readText($, file))) outcome = 'race'
        return false
      }
      if (isTornLedger(await readText($, aside))) {
        return true
      }
      // A good ledger another session wrote between the read and the move goes back, unless a
      // rebuild already took its place; the rebuild comes from the same source copies.
      await placeFile($, aside, file, isWin)
      outcome = 'race'
      return false
    }
    if (isTornLedger(await readText($, file)) && !(await quarantine())) return false
    for (const proof of [...pendingQuestionProofs.values()]) {
      if (proof.path === path) await keepQuestionProof($, path, proof.kind, proof.hash)
    }
    let proofs = await questionProofsFor($, path)
    if (proofs === null) {
      outcome = 'race'
      return false
    }
    const source = await readText($, path)
    const isCutSettled = progressChangedAt !== null && at - progressChangedAt >= CUT_SETTLE_MS
    if (!isQuestionSnapshot(source, isCutSettled) || JSON.stringify(parseProgress(source)) !== JSON.stringify(projects)) {
      outcome = 'race'
      return false
    }
    const frozen = cutOffScopes(projects, cutOffSpans(source, isCutSettled))
    let expected = ''
    let wasMissing = false
    await rewrite($, file, async before => {
      if (await readText($, path) !== source) return AGAIN
      wasMissing = before.trim() === '' && !(await $.fs.exists(file))
      const parsed = parseQuestions(before, wasMissing)
      if (parsed === null && isTornLedger(before)) {
        if (!(await quarantine())) throw new Error('QUESTION_LEDGER_MOVE_FAILED')
        return AGAIN
      }
      const captures = await questionCapturesFor($, path)
      if (parsed === null || captures === null) return AGAIN
      const current = withCaptures(parsed, captures)
      const baseline = resolveId === undefined ? current : resolveQuestion(current, resolveId, at)
      let observed = observe(baseline, proofs ?? undefined)
      await breathe($)
      for (const copy of copiesToKeep(current, observed, captures)) await keepQuestionCapture($, path, copy.record, copy.disposition)
      for (const id of identitiesToRetire(current, observed, resolvedQuestionsToRetire(baseline, projects, mirror, pending, frozen), proofs?.retired)) await keepQuestionProof($, path, 'retired', sha256(id))
      proofs = await questionProofsFor($, path)
      if (proofs === null) return AGAIN
      const keptCaptures = await questionCapturesFor($, path)
      if (keptCaptures === null) return AGAIN
      // The retirement proof must not outrun the resolution just captured above.
      const kept = withCaptures(current, keptCaptures)
      observed = observe(resolveId === undefined ? kept : resolveQuestion(kept, resolveId, at), proofs)
      await breathe($)
      expected = questionsJson(observed)
      return questionsJson(observed) === questionsJson(parsed) ? null : questionsJson(observed)
    }, undefined, async (target, text, before) => {
      const temporary = `${target}.tmp-${session}-${questionWrite++}`
      await $.fs.write(temporary, text)
      if (!(await flushFile($, temporary))) {
        // The old ledger stays; the temp file only holds bytes that never reached the disk.
        await removeFiles($, [temporary], isWin)
        throw new Error('QUESTION_LEDGER_FLUSH_FAILED')
      }
      // The flush gave another session time to write the ledger: a temp file made from the old one never replaces theirs.
      // The read-back then finds the ledger without this change, and the change is made again on top of it.
      if (!wasMissing && await readText($, target) !== before) {
        await removeFiles($, [temporary], isWin)
        return
      }
      // A ledger rebuilt because none was there never replaces one another session put in place
      // meanwhile (on Windows the ledger is also missing for a moment while a replace runs): the
      // read back then sees theirs, and the change is made again on top of it.
      if (wasMissing ? await placeFile($, temporary, target, isWin) : await replaceFile($, temporary, target, isWin)) return
      // A failed replace on Windows may already have deleted the old ledger: the new one takes its place.
      const isGone = !(await $.fs.exists(target))
      if (isGone && await placeFile($, temporary, target, isWin)) return
      // With no ledger left, the temp file is the only complete copy, so it stays.
      if (isGone) throw new Error('QUESTION_LEDGER_WRITE_FAILED')
      await removeFiles($, [temporary], isWin)
      if (!wasMissing) throw new Error('QUESTION_LEDGER_WRITE_FAILED')
    })
    const parsed = parseQuestions(await readText($, file), !(await $.fs.exists(file)))
    const captures = await questionCapturesFor($, path)
    const kept = parsed === null || captures === null ? null : withCaptures(parsed, captures)
    if (parsed === null || kept === null) return false
    if (expected !== questionsJson(parsed)) {
      outcome = 'race'
      return false
    }
    await update($, questionLedger, () => kept)
    if (isSettled) {
      await rewrite($, answeredPath(path), async before => {
        const stat = await $.fs.stat(answeredPath(path)).catch(() => undefined)
        const current = parseAnswered(before, stat === undefined ? 0 : at - stat.mtimeMs)
        if (current === null) return AGAIN
        const latestProofs = await questionProofsFor($, path)
        if (latestProofs === null) return AGAIN
        const next = migratedAnswered(current, kept, latestProofs.consumed)
        const nextKeys = new Set(next)
        const consumed = new Set(latestProofs.consumed)
        for (const key of current) {
          if (nextKeys.has(key) && Object.hasOwn(kept.legacy, key) && !consumed.has(sha256(key))) await keepQuestionProof($, path, 'consumed', sha256(key))
        }
        return answeredJson(next) === answeredJson(current) ? null : answeredJson(next)
      })
      const current = parseAnswered(await readText($, answeredPath(path)))
      if (current !== null) await update($, hiddenAsks, () => current)
    }
    outcome = 'ok'
    return true
  } catch {
    return false
  } finally {
    // Another session's write landing between two reads is not a fault: only a ledger that stays
    // unreadable or unwritable for ten minutes and at least three faults (or fifteen races) is
    // worth telling the person about.
    if (outcome === 'ok') {
      questionFailures = 0
      questionRaces = 0
      questionFailedSince = null
    } else {
      // A clock moved back starts the ten-minute wait again from now.
      if (at > 0 && (questionFailedSince === null || at < questionFailedSince)) questionFailedSince = at
      if (outcome === 'race') questionRaces += 1
      else questionFailures += 1
    }
    // A pass that did not go through, from any caller, is made again at the next poll.
    if (outcome !== 'ok') questionsSeen = null
    // Written only when it changes, so a quiet poll does not redraw every pane.
    const wasProblem = await read($, hasQuestionsProblem)
    const isProblem = outcome !== 'ok' && (wasProblem || ((questionFailures >= 3 || questionRaces >= 15) && at - (questionFailedSince ?? at) >= 10 * 60 * 1000))
    if (isProblem !== wasProblem) await update($, hasQuestionsProblem, () => isProblem)
  }
}

// A question kept only for review (#155): its block is gone and it was not archived, so the pane
// can only resolve it, keeping its copy in the ledger.
const isReviewOnly = (item: { key: string }): boolean => item.key.startsWith('retained::')
const reviewOnly = (view: View): WaitingItem[] => [...view.waiting, ...(view.reminder ?? []), ...(view.older ?? [])].filter(item => isReviewOnly(item) && item.canHide === false)

const pollQuestions = async ($: EngineInterface, path: string, projects: readonly ProgressProject[], isSettled = false, captured: readonly PendingTurn[] = [], answeredTurns: readonly QuestionAnswerEvidence[] = [], resolveId?: string): Promise<boolean> => {
  const deadline = (await $.clock.now()) + HUNG_MS
  while (questionsRunning !== null) {
    const waiting = questionsRunning
    // Successive passes share this caller's wait, rather than each starting it over.
    const remaining = deadline - (await $.clock.now())
    if (remaining <= 0 || !(await isDoneWithin($, waiting, remaining))) {
      questionsSeen = null
      return false
    }
  }
  const run = passQuestions($, path, projects, isSettled, captured, answeredTurns, resolveId)
  questionsRunning = run
  // The run keeps the gate after its caller gives up, including when its finally rejects.
  const release = (): void => {
    if (questionsRunning === run) questionsRunning = null
  }
  run.then(release, release)
  // A timer callback that rejects would go unhandled in the worker, so the store calls end in a catch.
  $.clock.after(HUNG_MS, () => {
    if (questionsRunning !== run) return
    read($, hasQuestionsProblem)
      .then(async wasProblem => {
        if (questionsRunning === run && !wasProblem) await update($, hasQuestionsProblem, () => true)
      })
      .catch(() => undefined)
  })
  if (!(await isDoneWithin($, run, HUNG_MS))) {
    questionsSeen = null
    return false
  }
  return await run
}

// What an idle question pass is made from (#156): the files beside progress.md it reads
// (`questionStatsKey`), the inbox turns, the questions of this session's list
// (`ownQuestionsKey`), the asks it hides and how many answers were added. A pass that went
// through cleanly is not made again until one of them moves, so a quiet poll lists two folders
// instead of reading the question files. Null, so the pass is made, while a file there was just
// written or the folder does not stat: a pass that cannot stat still counts toward the questions
// problem, as before.
let questionsSeen: string | null = null
// The idle check, without listing the folder beside progress.md (#422): the stats of the three
// files a pass reads and the folder's own time, which moves when a capture or a proof is added,
// removed or renamed. The poll already stats progress.md and the answered file, so their stats
// arrive here; a caller that has none leaves them undefined and each is stat'ed here instead.
// A stat that is null says the file does not stat, so it is left out of the key.
const questionsKey = async ($: EngineInterface, path: string, added: number, progress?: { mtimeMs: number; size: number } | null, answered?: { mtimeMs: number; size: number } | null): Promise<string | null> => {
  const at = await $.clock.now()
  const dir = path.replace(/[\\/][^\\/]*$/, '')
  const dirStat = await $.fs.stat(dir).catch(() => undefined)
  if (dirStat === undefined) return null
  const progressStat = progress !== undefined ? progress : await $.fs.stat(path).catch(() => undefined)
  const ledgerStat = await $.fs.stat(questionsPath(path)).catch(() => undefined)
  const answeredStat = answered !== undefined ? answered : await $.fs.stat(answeredPath(path)).catch(() => undefined)
  const files = questionStatsKey(
    path,
    answeredPath(path),
    {
      progress: progressStat === undefined || progressStat === null ? null : { size: progressStat.size, mtimeMs: progressStat.mtimeMs },
      ledger: ledgerStat === undefined ? null : { size: ledgerStat.size, mtimeMs: ledgerStat.mtimeMs },
      answered: answeredStat === undefined || answeredStat === null ? null : { size: answeredStat.size, mtimeMs: answeredStat.mtimeMs },
      dirMtimeMs: dirStat.mtimeMs,
    },
    at,
    POLL_MS,
  )
  if (files === null) return null

  return JSON.stringify([path, files, await pendingTurns($), ownQuestionsKey(await mineOf($)), await read($, hiddenAsks), added])
}

const pollAnsweredQuestions = async ($: EngineInterface, path: string, projects: readonly ProgressProject[] | undefined, evidence: readonly AgentTurn[] = [], progress?: { mtimeMs: number; size: number } | null, answered?: { mtimeMs: number; size: number } | null): Promise<void> => {
  rememberAnswered(evidence)
  if (evidence.length > 0 && questionsRunning !== null) return
  try {
    const matches = isAnsweredBy
    const batch = [...answeredPending.entries()]
    // Counted with the batch, so an answer remembered while the key is read is not taken as carried.
    const added = answersAdded
    if (evidence.length > 0) {
      if (batch.length === 0) return
      const ledger = await read($, questionLedger)
      if (!batch.some(([, turn]) => ledger.records.some(record => record.isUnresolved && matches(record, turn)))) return
    }
    // Taken before the pass, so a write that lands while it runs makes the next poll pass again.
    const key = evidence.length > 0 ? null : await questionsKey($, path, added, progress, answered)
    // A pass skipped as unchanged had no answer added since the clean pass it stands for, which
    // carried every answer in this batch, so they still age out below.
    if (key === null || key !== questionsSeen) {
      if (!(await pollQuestions($, path, projects ?? parseProgress(await readText($, path)), false, [], batch.map(([, turn]) => turn)))) return
      questionsSeen = key
    }
    const now = await $.clock.now()
    for (const [key, turn] of batch) {
      if (answeredPending.get(key) !== turn) continue
      const since = answeredKeptSince.get(key) ?? now
      answeredKeptSince.set(key, since)
      if (now - since > 10 * 60_000) {
        answeredPending.delete(key)
        answeredKeptSince.delete(key)
      }
    }
  } catch {
    // Intake is committed already. A failed read or settlement retries on an ordinary poll.
  }
}

// Marks one question answered, or lists it again: only progress-answered.json changes, never a
// block, and nothing is sent to any session. Read, changed, written and read back in the write
// queue, so a press in another session or the board script is kept. A failure says why it did not stick.
const setAnswered = async ($: EngineInterface, item: WaitingItem, isHidden: boolean): Promise<{ isDone: true } | { isDone: false; reason: 'notFound' | 'progressUnreadable' | 'ledgerUnreadable' | 'writeFailed' }> => {
  if (item.hideKey === '') return { isDone: false, reason: 'notFound' }
  const snap = await read($, snapshot)
  try {
    await readText($, snap.path || (await progressPath($)))
  } catch {
    return { isDone: false, reason: 'progressUnreadable' }
  }
  if (!(await pollQuestions($, snap.path || (await progressPath($)), snap.projects))) return { isDone: false, reason: 'ledgerUnreadable' }
  const ledger = await read($, questionLedger)
  const gone = await pluginGoneBlocks($, snap.projects)
  const currentView = boardView(snap.projects, [], await mineOf($), await $.clock.now(), 0, {}, await wordsOf($), await read($, hiddenAsks), {}, ledger, await questionProofsFor($, snap.path || (await progressPath($))), await pendingTurns($), cutOffScopes(snap.projects, snap.cutSpans ?? []), gone)
  if (![...currentView.waiting, ...(currentView.reminder ?? []), ...(currentView.older ?? []), ...currentView.hidden].some(one => (!isHidden || one.canHide !== false) && one.hideKey === item.hideKey && one.project === item.project && one.text === item.text && one.note === item.note)) return { isDone: false, reason: 'notFound' }
  const file = answeredPath(snap.path || (await progressPath($)))
  let reason: 'notFound' | 'progressUnreadable' | 'ledgerUnreadable' | 'writeFailed' = 'writeFailed'
  const list = await enqueue(async () => {
    let fresh: ProgressProject[]
    let source: string
    try {
      source = await readText($, snap.path || (await progressPath($)))
      fresh = parseProgress(source)
    } catch {
      reason = 'progressUnreadable'
      return null
    }
    if (!(await pollQuestions($, snap.path || (await progressPath($)), fresh))) {
      reason = 'ledgerUnreadable'
      return null
    }
    const latest = await read($, questionLedger)
    const at = await $.clock.now()
    const frozen = cutOffScopes(fresh, cutOffSpans(source, progressChangedAt !== null && at - progressChangedAt >= CUT_SETTLE_MS))
    const retryGone = await pluginGoneBlocks($, fresh)
    const current = boardView(fresh, [], await mineOf($), at, 0, {}, await wordsOf($), await read($, hiddenAsks), {}, latest, await questionProofsFor($, snap.path || (await progressPath($))), await pendingTurns($), frozen, retryGone)
    if (![...current.waiting, ...(current.reminder ?? []), ...(current.older ?? []), ...current.hidden].some(one => (!isHidden || one.canHide !== false) && one.hideKey === item.hideKey && one.project === item.project && one.text === item.text && one.note === item.note)) { reason = 'notFound'; return null }
    await rewrite(
      $,
      file,
      async before => {
        const stat = await $.fs.stat(file).catch(() => undefined)
        const now = parseAnswered(before, stat === undefined ? 0 : (await $.clock.now()) - stat.mtimeMs)
        const proofs = await questionProofsFor($, snap.path || (await progressPath($)))
        // A question kept from an archived block has a retired identity by then, and can still be hidden (#400).
        if (proofs === null || (isHidden && proofs.retired.includes(sha256(item.hideKey)) && !isKeptQuestion(latest, item.hideKey))) return AGAIN
        return now === null ? AGAIN : answeredJson(withAnswered(now, isHidden ? [item.hideKey] : acknowledgementKeys(observeQuestions(latest, fresh, await mineOf($), now, await $.clock.now(), true, 'preview', undefined, [], [], frozen).ledger, item.hideKey), isHidden))
      },
      check => parseAnswered(check)?.includes(item.hideKey) === isHidden,
    )
    return parseAnswered(await readText($, file))
  }).catch(() => null)
  if (list === null || list.includes(item.hideKey) !== isHidden) return { isDone: false, reason }
  await update($, hiddenAsks, () => list)
  await refreshStatus($)

  return { isDone: true }
}

// A task with no time of its own is aged from when its words were first seen, kept in
// progress-seen.json beside progress.md, which the board script keeps too. It is read when it
// changed (a stat per poll, as the answered list is) and written when progress.md changed. A
// failure leaves the record empty, so an undated task shows rather than hides; a record caught
// half-written keeps the one in hand, which is safe because changed words make a new key.
// Tasks gone from progress.md leave the record only once that file has held still for a poll
// (`still`), and only while it still does, on disk as well (as answered marks do).
// A write that fails is tried again on a later change, or after a minute.
const SEEN_RETRY_MS = 60_000
let seenStat: string | null = null
let hasSeenPending = false
let seenRetryAt = 0
const pollSeen = async (
  $: EngineInterface,
  path: string,
  projects: readonly ProgressProject[],
  isChanged: boolean,
  still: { mtimeMs: number; size: number } | null = null,
): Promise<void> => {
  const file = seenPath(path)
  const before = await read($, firstSeen)
  const set = async (seen: Record<string, number>): Promise<void> => {
    if (seenJson(seen) === seenJson(before)) return
    await update($, firstSeen, () => seen)
    // A changed progress.md redraws both after this; otherwise only the record moved.
    if (isChanged || (await read($, snapshot)).path !== path) return
    await refreshStatus($)

  }
  let at = 0
  let record: Record<string, number> | null = null
  try {
    at = await $.clock.now()
    const stat = await $.fs.stat(file).catch(() => undefined)
    const key = stat === undefined ? '' : `${stat.mtimeMs}:${stat.size}`
    const isRetry = hasSeenPending && at >= seenRetryAt
    if (!isChanged && !isRetry && still === null && key === seenStat) return
    // Read again at the next poll after anything but a clean read with nothing to write.
    seenStat = null
    record = parseSeen(await readText($, file), stat === undefined ? 0 : at - stat.mtimeMs)
    if (record === null) {
      hasSeenPending = hasSeenPending || isChanged
      return
    }
    const isStale = still !== null && projects.length > 0 && seenJson(withSeen(record, projects, at, {}, true)) !== seenJson(withSeen(record, projects, at))
    // A record that is missing the reserved entry is written to add it, but only where there is an observation to write it with.
    const isUnarmed = record[SWEEP_ARMED_KEY] === undefined && withSeen(record, projects, at, {}, false, true)[SWEEP_ARMED_KEY] !== undefined
    if (isChanged || isRetry || isStale || (isUnarmed && at >= seenRetryAt)) {
      hasSeenPending = true
      let observed = withSeen(record, projects, at, {}, false, true)
      await rewrite($, file, async text => {
        const disk = await $.fs.stat(file).catch(() => undefined)
        const current = parseSeen(text, disk === undefined ? 0 : at - disk.mtimeMs)
        if (current === null) return AGAIN
        const held = still === null ? undefined : await $.fs.stat(path).catch(() => undefined)
        const isSettled = isStale && held !== undefined && held.mtimeMs === still?.mtimeMs && held.size === still.size
        observed = withSeen(current, projects, at, observed, isSettled, true)
        return seenJson(observed) === seenJson(current) ? null : seenJson(observed)
      })
      const kept = parseSeen(await readText($, file))
      if (kept === null || seenJson(kept) !== seenJson(observed)) {
        seenRetryAt = at + SEEN_RETRY_MS
        // Another writer's record is as good as ours: its new tasks show until ours lands.
        if (kept !== null) await set(kept)
        return
      }
      hasSeenPending = false
      await set(kept)
    } else {
      seenStat = key
      await set(record)
    }
  } catch {
    hasSeenPending = hasSeenPending || isChanged
    seenRetryAt = at + SEEN_RETRY_MS
    // A record read but not written still holds the times it had; one not read holds none.
    await set(record ?? {})
  }
}

// No file call has a time limit of its own, and one that never returns (a drive that went away,
// say) held `isPolling` for good, so the pane stopped redrawing (#156). A poll still running
// after HUNG_MS is taken as hung: the next one starts in its place, and what the hung one would
// still write is dropped. While a poll that was taken over is still held, no other is taken over.
// Every caller shares one question pass at a time; the poll and the timer's retain skip while
// one runs. A press, the drain's question or the archive waits behind other passes for HUNG_MS
// in total, then gives its own pass HUNG_MS. Giving up releases the caller and the write queue,
// while the run keeps the gate until it settles. A run held for HUNG_MS shows the question-list
// error; its finally clears it after success. Pending inbox questions stay saved until the
// ledger records their source and words, while the status line and pane still draw.
const HUNG_MS = 15 * 1000
let pollRun = 0
let pollStartedAt = 0
let replacedPoll: number | null = null
let progressChangedAt: number | null = null
let progressCutSettled = false
let questionPassing: Promise<void> | null = null

// True when the work settled within `ms`; false when it is still running then, which it may go on doing.
const isDoneWithin = ($: EngineInterface, work: Promise<unknown>, ms: number): Promise<boolean> =>
  new Promise(resolve => {
    $.clock.after(ms, () => resolve(false))
    work.then(() => resolve(true), () => resolve(true))
  })

// The poll skips a running question pass instead of piling up reads behind a held file. Waiting
// for at most one poll here lets the pane draw while that pass is held.
const questionPass = async ($: EngineInterface, path: string, projects: readonly ProgressProject[], progress?: { mtimeMs: number; size: number } | null, answered?: { mtimeMs: number; size: number } | null): Promise<void> => {
  if (questionPassing !== null || questionsRunning !== null) return
  const pass: Promise<void> = pollAnsweredQuestions($, path, projects, [], progress, answered).finally(() => {
    if (questionPassing === pass) questionPassing = null
  })
  questionPassing = pass
  await isDoneWithin($, pass, POLL_MS)
}

// A stat per poll; the file is read only when it changed. A pick made on the page or the terminal
// board redraws the pane at the next poll.
let barStyleSeen = ''
const pollBarStyle = async ($: EngineInterface, path: string): Promise<void> => {
  const file = settingsPath(path)
  const stat = await $.fs.stat(file).catch(() => undefined)
  const seen = stat === undefined ? '' : `${stat.mtimeMs}:${stat.size}`
  if (seen === barStyleSeen) return
  const style = barStyleOf(stat === undefined ? null : await readSettingsText($, file).catch(() => null))
  barStyleSeen = seen
  if ((await read($, barStyle)) === style) return
  await update($, barStyle, () => style)
  $.ui.invalidate('ui.render')
}

// The page's message store for this progress.md, read like the settings file: a stat per inbox look (5 s), read only when it
// changed, through the guarded script, which refuses a link or a file that is not a plain one. A folder that is a
// link is not read (the page's server refuses it too). Nothing there, or nothing readable: every question waits.
let queuedStoreSeen = ''
let queuedFolder: { path: string; folder: string | null } | null = null
// One look at a time: a read slower than 5 s is not joined by the next look.
let isLookingAtStore = false
const pollQueuedStore = async ($: EngineInterface, path: string): Promise<void> => {
  if (isLookingAtStore) return
  isLookingAtStore = true
  try { await lookAtStore($, path) } finally { isLookingAtStore = false }
}
const lookAtStore = async ($: EngineInterface, path: string): Promise<void> => {
  if (queuedFolder?.path !== path) {
    const isWin = await isWindows($, path)
    const home = ((await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME')) ?? '')
    const runtime = await $.env.get('XDG_RUNTIME_DIR')
    const isRuntimeOwn = !isWin && runtime !== undefined && runtime !== '' && await isOwnAddress($, runtime)
    queuedFolder = { path, folder: messagesFolder(isWin, path, home, runtime, isRuntimeOwn) }
  }
  const folder = queuedFolder.folder
  const dir = folder === null ? undefined : await $.fs.stat(folder).catch(() => undefined)
  const file = folder === null ? '' : `${folder}${sepOf(folder)}messages.json`
  const stat = dir === undefined || dir.isLink || dir.kind !== 'dir' ? undefined : await $.fs.stat(file).catch(() => undefined)
  const seen = stat === undefined ? '' : `${file}:${stat.mtimeMs}:${stat.size}`
  if (seen === queuedStoreSeen) return
  // A read that failed (the script exited badly or ran out of time) is not remembered as seen, so the next look reads
  // again even when the file has not changed; until then every question waits.
  const text = stat === undefined || stat.isLink || stat.kind !== 'file' ? '' : await readSettingsText($, file).catch(() => null)
  queuedStoreSeen = text === null ? '' : seen
  const kept = text === '' || text === null ? null : text
  if ((await read($, queuedStore)) === kept) return
  await update($, queuedStore, () => kept)
  $.ui.invalidate('ui.render')
  await refreshStatus($)
}

// The view with the answers queued for a session's next turn counted as handled (#1296), from the store the last poll
// read. A store that does not parse counts nothing as queued.
// The last answer is kept for the same view and the same text: the view cache hands back one view for the same
// inputs, so a redraw parses nothing again.
let queuedLast: { view: View; text: string | null; lang: string; shown: View } | null = null
const withQueued = async ($: EngineInterface, view: View, s: Strings, turns: readonly PendingTurn[]): Promise<View> => {
  const text = await read($, queuedStore)
  if (queuedLast !== null && queuedLast.view === view && queuedLast.text === text && queuedLast.lang === s.lang) return queuedLast.shown
  let shown = view
  try { shown = withQueuedAnswers(view, turns, s, text === null ? undefined : queuedMessagingOf(text, view.now)) } catch {
    shown = withQueuedAnswers(view, turns, s, undefined)
  }
  queuedLast = { view, text, lang: s.lang, shown }
  return shown
}

// The messages the board sent, from the store the last look read, for the pane's status lines (#232). Undefined with no
// store, or one that does not parse: the pane then draws as it did before.
const storedMessages = async ($: EngineInterface, now: number): Promise<PaneModel['messages']> => {
  const text = await read($, queuedStore)
  if (text === null) return undefined
  try { return queuedMessagingOf(text, now).messages } catch { return undefined }
}

// This pane's own session as the board addresses it, as its own questions carry it (view.ts), for its card's status line,
// with when it last reported: an answer handed over before that reads Answered, as on its row elsewhere.
const ownSessionOf = async ($: EngineInterface): Promise<Pick<PaneModel, 'ownSession'>> => {
  const own = await mineOf($)
  return own === null || own.sessionId === '' ? {} : { ownSession: { agent: own.agent ?? '', session: own.sessionId, at: own.updated } }
}

// Re-reads the file only when its mtime or size moved, so the 2s timer is a stat. Only the 2s
// timer (`canReplace`) takes a held poll's place: the polls the write queue runs return at once,
// as before, so no write waits behind a second held read.
const poll = async ($: EngineInterface, canReplace = false): Promise<void> => {
  if (isPolling) {
    if (!canReplace || replacedPoll !== null) return
    const held = pollRun
    if ((await $.clock.now()) - pollStartedAt < HUNG_MS || !isPolling || pollRun !== held || replacedPoll !== null) return
    replacedPoll = held
  }
  const run = ++pollRun
  const isCurrent = (): boolean => run === pollRun
  isPolling = true
  // Until this poll has its time, no other takes it for hung.
  pollStartedAt = Number.POSITIVE_INFINITY
  try {
    pollStartedAt = await $.clock.now()
    const path = await progressPath($)
    const answeredStat = await pollAnswered($, path).catch(() => undefined)
    await pollBarStyle($, path).catch(() => undefined)
    const previous = await read($, snapshot)
    const stat = await $.fs.stat(path).catch(() => undefined)
    if (!isCurrent()) return
    if (stat === undefined) {
      progressChangedAt = null
      progressCutSettled = false
      if (Object.keys(await read($, firstSeen)).length > 0) await update($, firstSeen, () => ({}))
      if (!previous.isMissing || previous.path !== path) {
        await update($, resolveResult, () => null)
        await update($, snapshot, () => ({ ...EMPTY, path }))
      }
      return
    }
    const isSame = previous.path === path && previous.mtimeMs === stat.mtimeMs && previous.size === stat.size
    if (isSame && previous.error === null && !previous.isMissing) {
      if (progressChangedAt === null) progressChangedAt = pollStartedAt
      if (!progressCutSettled && pollStartedAt - progressChangedAt >= CUT_SETTLE_MS) {
        const source = await $.fs.read(path).catch(() => null)
        if (!isCurrent()) return
        if (source !== null) {
          progressCutSettled = true
          const cutBlocks = cutOffBlocks(source, true)
          const cutSpans = cutOffSpans(source, true)
          if (JSON.stringify(cutBlocks) !== JSON.stringify(previous.cutBlocks ?? []) || JSON.stringify(cutSpans) !== JSON.stringify(previous.cutSpans ?? [])) {
            await update($, snapshot, snap => ({ ...snap, cutBlocks, cutSpans }))
            await refreshStatus($)

          }
        }
      }
      await pollSeen($, path, previous.projects, false, isPrunePending ? { mtimeMs: stat.mtimeMs, size: stat.size } : null)
      if (!isCurrent()) return
      await questionPass($, path, previous.projects, stat, answeredStat)
      if (!isCurrent()) return
      const gone = [...(await pluginGoneBlocks($, previous.projects))].sort()
      if (!isCurrent()) return
      if (JSON.stringify(gone) !== JSON.stringify(await read($, goneSessions))) {
        await update($, goneSessions, () => gone)
        await refreshStatus($)
        await remind($)
      }
      if (!isCurrent()) return
      if (isPrunePending) {
        isPrunePending = false
        // Not waited on: poll also runs inside queued jobs, which the prune would queue behind.
        pruneAnswered($, path, previous.projects, stat.mtimeMs, stat.size).catch(() => undefined)
      }
      return
    }
    try {
      const source = await $.fs.read(path)
      const projects = parseProgress(source)
      // Every view of this change (the pane, the line under the prompt, the reminders) is built
      // for the same moment, so it is built once (viewCache).
      const changedAt = await $.clock.now()
      if (!isCurrent()) return
      progressChangedAt = changedAt
      progressCutSettled = cutOffSpans(source, true).length === 0
      await update($, now, () => changedAt)
      await update($, snapshot, () => ({
        path,
        isMissing: false,
        error: null,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        projects,
        tornTail: progressTail(source),
        isDamaged: isCrashDamaged(source),
        cutBlocks: cutOffBlocks(source),
        cutSpans: cutOffSpans(source),
      }))
      await pollSeen($, path, projects, true)
      if (!isCurrent()) return
      await questionPass($, path, projects, stat, answeredStat)
      if (!isCurrent()) return
      const gone = [...(await pluginGoneBlocks($, projects))].sort()
      if (!isCurrent()) return
      if (JSON.stringify(gone) !== JSON.stringify(await read($, goneSessions))) await update($, goneSessions, () => gone)
      const result = await read($, resolveResult)
      if (result !== null) {
        const at = await $.clock.now()
        const frozen = cutOffScopes(projects, cutOffSpans(source, at - changedAt >= CUT_SETTLE_MS))
        const view = boardView(projects, [], await mineOf($), at, 0, {}, await wordsOf($), await read($, hiddenAsks), {}, await read($, questionLedger), await questionProofsFor($, path), await pendingTurns($), frozen, new Set(gone))
        const rows = [...view.stopped, ...view.recent]
        // A kept copy's result stays while that copy is drawn, and a "changed" one also while a card
        // with its id is: the session came back, and the result says why the copy went.
        const isDrawn = isReviewOnly(result)
          ? reviewOnly(view).some(question => question.key === result.key) || result.kind === 'changed' && [...view.waiting, ...(view.reminder ?? []), ...(view.older ?? []), ...rows.flatMap(row => row.questions ?? [])].some(question => question.questionId === result.questionId)
          : result.kind === 'changed'
          ? rows.some(row => result.key.startsWith(`${row.key}::`))
          : rows.flatMap(row => row.questions ?? []).some(question => question.questionId === result.questionId)
        if (!isDrawn) await update($, resolveResult, () => null)
      }
      if (!isCurrent()) return
      await noteDone($, projects, progressTail(source) === null)
      isPrunePending = true
      await refreshStatus($)

      await remind($)
    } catch (error) {
      if (!isCurrent()) return
      await update($, resolveResult, () => null)
      await update($, snapshot, () => ({ ...EMPTY, path, isMissing: false, error: messageOf(error) }))
    }
  } finally {
    if (isCurrent()) isPolling = false
    if (run === replacedPoll) replacedPoll = null
  }
}



// Pending turns are optional: an unavailable inbox must not stop the board or its reminders.
let pendingCache: TurnCache = null
let pageStateFailure: string | null = null
let pageBacklogDueAt: number | null = null
let publishedPageDone: string | null = null
let publishedPageState: string | null = null
const verifiedPageDone = new Set<string>()
const pendingTurns = async ($: EngineInterface): Promise<PendingTurn[]> => {
  try {
    const path = await progressPath($)
    const dir = inboxPath(path)
    const done = await readInboxRecord($, 'inboxDone').catch(() => ({} as Record<string, string>))
    const now = await $.clock.now()
    if (publishedPageDone !== JSON.stringify(done) || pageStateFailure !== null || (pageBacklogDueAt !== null && now >= pageBacklogDueAt)) await syncPageState($, done)
    const entries = (await $.fs.list(dir))
      .filter(entry => entry.kind === 'file' && isInboxFile(entry.name) && done[entry.name] === undefined)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, 30)
    const s = await wordsOf($)
    const listing = [path, entries.map(entry => [entry.name, entry.mtimeMs, entry.size]), done]
    const result = await turnsFor(pendingCache, listing, s, async () => {
      const files: Array<{ name: string; body: string; at: number }> = []
      let isComplete = true
      for (const entry of entries) {
        const body = await $.fs.read(`${dir}${sepOf(dir)}${entry.name}`).catch(() => {
          isComplete = false
          return ''
        })
        files.push({ name: entry.name, body, at: entry.mtimeMs })
      }
      const home = ((await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME')) ?? '').replace(/[\\/]+$/, '')
      const isWin = await isWindows($, path)
      return { files, scrub: (text: string) => redact(text, home, isWin), isComplete }
    })
    pendingCache = result.cache
    return result.turns
  } catch {
    return []
  }
}

const views = viewCache()
// Sole `buildView` / `views.view` caller in `register.tsx` (#1092), so every view reads `gone`.
const boardView = (
  projects: readonly ProgressProject[],
  hereProjects: readonly string[],
  own: ProgressMirror | null,
  at: number,
  todayCount: number,
  doneSeenMap: Readonly<Record<string, number>>,
  s: Strings,
  answeredList: readonly string[],
  seenMap: Readonly<Record<string, number>>,
  questions: QuestionLedger | undefined,
  proofs: QuestionProofs | null,
  turns: readonly PendingTurn[],
  frozen: ReadonlySet<string>,
  gone: ReadonlySet<string>,
  cached = false,
): View => {
  const args: Parameters<typeof buildView> = [projects, hereProjects, own, at, todayCount, doneSeenMap, s, answeredList, seenMap, questions, proofs, turns, frozen, undefined, undefined, undefined, gone]
  return cached ? views.view(...args) : buildView(...args)
}
// The store file's size at the last sweep (sweepFiles), for the warning above the board.
let measuredStore = 0
// What the board cleared in the last 7 days, read at the last sweep and after each prune (refreshPruned).
let measuredPruned = { agent: 0, mirror: 0, turns: 0 }

// A stale counts snapshot cannot undo an acknowledgement: each is verified in its own immutable
// file before the snapshot is published. The old snapshot's acknowledgements migrate the same way.
const syncPageState = async ($: EngineInterface, done?: Record<string, string>): Promise<void> => {
  try {
    const at = await $.clock.now()
    if (pageStateFailure === null && pageBacklogDueAt !== null && at < pageBacklogDueAt) return
    const path = await progressPath($)
    const processed = done ?? await readInboxRecord($, 'inboxDone')
    const pruned = addPruned(await $.store.get('prunedCounts'), { agent: 0, mirror: 0 }, at)
    const publication = JSON.stringify([path, keepInboxDone(processed, at), measuredStore, pruned])
    if (pageStateFailure === null && publishedPageState === publication) return
    const previous = readPageState(await readText($, pageStatePath(path)))
    const kept = keepInboxDone({ ...previous.inboxDone, ...processed }, at)
    // The snapshot keeps the whole map while bounded batches migrate its newest receipts.
    // Verified immutable files need no further read in this session.
    const receipts = Object.entries(kept)
      .filter(([name]) => isInboxFile(name))
      .sort((a, b) => Number(b[1].split(':').at(-1)) - Number(a[1].split(':').at(-1)))
      .map(([name, stamp]) => {
        const text = JSON.stringify({ version: 1, name, stamp })
        return { text, file: pageDonePath(path, sha256(text)) }
      })
      .filter(({ file }) => !verifiedPageDone.has(file))
    const dir = path.replace(/[\\/][^\\/]*$/, '')
    const existing = receipts.length === 0 ? new Set<string>() : new Set((await $.fs.list(dir)).filter(entry => entry.kind === 'file').map(entry => entry.name))
    const isWin = await isWindows($, path)
    const pending: { text: string; file: string; temporary: string }[] = []
    for (const { text, file } of receipts.slice(0, 50)) {
      if (!existing.has(file.replace(/^.*[\\/]/, '')) || await readText($, file) !== text) pending.push({ text, file, temporary: `${file}.tmp-${await $.session.id()}-${questionWrite++}` })
      else verifiedPageDone.add(file)
    }
    // Every temp is written and read back first; one process then places the whole batch.
    try {
      let isWhole = true
      for (const { text, temporary } of pending) {
        await $.fs.write(temporary, text)
        if (await $.fs.read(temporary) !== text) isWhole = false
      }
      if (isWhole) await replaceFiles($, pending.map(one => [one.temporary, one.file] as const), isWin)
      let isVerified = isWhole
      for (const { text, file } of pending) {
        if (await $.fs.read(file).catch(() => null) === text) verifiedPageDone.add(file)
        else isVerified = false
      }
      if (!isVerified) throw Object.assign(new Error('PAGE_STATE_NOT_VERIFIED'), { code: 'PAGE_STATE_NOT_VERIFIED' })
    } finally {
      const left: string[] = []
      for (const { temporary } of pending) if (await $.fs.exists(temporary)) left.push(temporary)
      await removeFiles($, left, isWin)
    }
    let before = ''
    let hasLanded = false
    await rewrite($, pageStatePath(path), text => {
      before = text
      const after = JSON.stringify({
        version: 1,
        inboxDone: keepInboxDone({ ...readPageState(before).inboxDone, ...kept }, at),
        store: measuredStore,
        pruned,
      })
      hasLanded = after === before
      return after
    }, (check, after) => {
      // A torn or foreign read-back is no successor: readPageState would read it as an empty snapshot.
      const invalid = { inboxDone: {}, store: 0, pruned: {} }
      const parsed = readPageState(check, invalid)
      const saved = parsed.inboxDone
      const times = Object.values(saved).map(stamp => Number(stamp.split(':')[1] ?? 0))
      const oldest = times.length === 2000 ? Math.min(...times) : -Infinity
      // A peer may replace stamps or prune older names at the cap; its own counts
      // still describe a valid successor when every acknowledgement is accounted for.
      hasLanded = check === after || (check !== before && parsed !== invalid && Object.entries(kept).every(([name, stamp]) => {
        const time = Number(stamp.split(':')[1] ?? 0)
        return saved[name] !== undefined || at - time >= 3 * 24 * 60 * 60 * 1000 || oldest >= time
      }))
      return hasLanded
    })
    if (!hasLanded) throw Object.assign(new Error('PAGE_STATE_NOT_VERIFIED'), { code: 'PAGE_STATE_NOT_VERIFIED' })
    pageStateFailure = null
    // A backlog migrates one batch per poll because session start calls this many times.
    if (receipts.length > 50) {
      pageBacklogDueAt = at + POLL_MS
      publishedPageState = null
      return
    }
    pageBacklogDueAt = null
    publishedPageDone = JSON.stringify(processed)
    publishedPageState = publication
  } catch (error) {
    // Publication is retried at the next poll. Its warning must not replace the authoritative inbox.
    const code = (error as { code?: unknown } | null)?.code
    pageStateFailure = typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : inboxFailure(error)
  }
}

// The moment a view is built for: the pane's, which the 30 s tick and each change of the file move.
const viewTime = async ($: EngineInterface): Promise<number> => (await read($, now)) || (await $.clock.now())

// What the pane and the page say above the board when the file is cut off, the line
// saying what the board cleared lately (its own, since it is not a warning), and the health
// section at the bottom when a block has no end marker.
const warningOf = (snap: { projects: readonly ProgressProject[]; tornTail?: { tasks: number } | null; isDamaged?: boolean; cutBlocks?: readonly CutBlock[] }, s: Strings, seen: Readonly<Record<string, number>>, at: number): { warning?: string; isCleanable?: true; details?: string; pruned?: string; health?: string[] } => {
  const lines = [...(snap.isDamaged ? [s.boardDamagedHere] : []), ...(snap.tornTail ? [s.progressIncomplete(snap.tornTail.tasks)] : []), ...(pageStateFailure === null ? [] : [s.pageStateFailed(pageStateFailure)])]
  const finished = countManualDone(snap.projects, at, (_key, project, task) => handKeptSeenAt(seen, project, task, at))
  const details = storageDetails(finished, s)
  const pruned = prunedNote(measuredPruned, s)
  const health = cutBlockLines(snap.cutBlocks ?? [], s)
  return { ...(lines.length === 0 ? {} : { warning: lines.join(' · ') }), ...(finished === 0 ? {} : { isCleanable: true }), ...(details === undefined ? {} : { details }), ...(pruned === null ? {} : { pruned }), ...(health.length === 0 ? {} : { health }) }
}

let isInteractiveSession = true
let hasDesktopSurface = false
// Set at session.start for a run Claude Code started from one of its shells (`isShellChildEnv`).
let isShellChild = false
// A session that writes no block: a `claude -p` run (#501). The Claude desktop app's Code tab starts its sessions with
// isInteractive: false too, but a person types into it, so its desktop surface makes it the person's session (#1833).
let isRunSession = false

type LiveResult = { page: { url: string; isKept: boolean; opened?: 'window'; note?: string } | null; needsInstall: boolean; reason?: string; refusal?: string }

// One loopback request to a board that proved itself: null when it gave no answer in `ms` or the request failed.
const askRunning = ($: EngineInterface, address: BoardAddress, route: string, ms: number, body?: unknown): Promise<{ status: number; text: string } | null> => {
  const asked = $.http.fetch(`${address.origin}${route}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'x-board-token': address.token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }).then(({ status, text }) => ({ status, text }), () => null)
  return Promise.race([asked, $.clock.sleep(ms).then(() => null)])
}

const isJson = (text: string): boolean => {
  try { JSON.parse(text); return true } catch { return false }
}

const objectOf = (text: string): Record<string, unknown> | null => {
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
  } catch { return null }
}

// The board's ping when it answers 200 within 1.5 s with JSON whose path is this progress file's; else null.
const pingBoard = async ($: EngineInterface, address: BoardAddress, path: string): Promise<Record<string, unknown> | null> => {
  const answer = await askRunning($, address, '/api/ping', 1500)
  const body = answer?.status === 200 ? objectOf(answer.text) : null
  return body !== null && isSameBoard(body.path, path) ? body : null
}

// A running board opened without the script on disk (#2154), for a window whose copy of the plugin file is not that
// one. The address file and the board's own ping must both name this progress file; any failure is the install, as
// before, and nothing more is sent. It starts no browser of its own.
const openRunningBoard = async ($: EngineInterface, path: string, s: Strings, isInteractive: boolean): Promise<LiveResult> => {
  const install: LiveResult = { page: null, needsInstall: true }
  const address = await readAddress($, path).catch(() => null)
  const ping = address === null ? null : await pingBoard($, address, path)
  if (address === null || ping === null) return install
  const refuse = (text: string): LiveResult => ({ page: null, needsInstall: false, reason: text, refusal: text })
  const stopped = async (): Promise<boolean> => (await pingBoard($, address, path)) === null
  const link = await askRunning($, address, '/api/open-link', 5000, {})
  if (link === null) return (await stopped()) ? install : refuse(s.serveBusy)
  if (link.status === 404) return refuse(s.serveKeptNoLink)
  const url = link.status === 200 ? objectOf(link.text)?.url : undefined
  if (typeof url !== 'string' || !url.startsWith(`${address.origin}/open/`) || !/^[\w-]+$/.test(url.slice(address.origin.length + 6))) return refuse(s.serveBusy)
  const shown = (note?: string): LiveResult => ({ page: { url, isKept: false, ...(note === undefined ? {} : { note }) }, needsInstall: false })
  const sshConnection = await $.env.get('SSH_CONNECTION')
  const isRemote = Boolean(sshConnection) || Boolean(await $.env.get('SSH_TTY'))
  // Over SSH the bare link opens the person's own loopback, so the line that forwards the port goes with it (#2154).
  if (isRemote) return shown(s.serveSshHint(pagePortOf(url), sshTargetOf({ SSH_CONNECTION: sshConnection, HOSTNAME: await $.env.get('HOSTNAME') }, s.serveSshYours), url))
  if (!isInteractive) return shown()
  // A page already open, as the board command reads it (openPageState).
  const { pageHeardAgo, pageAgo, wantsKeyedPage } = ping
  const ago = typeof pageHeardAgo === 'number' ? pageHeardAgo : pageAgo
  const isOpen = typeof ago === 'number' && ago >= 0 && ago < (typeof pageHeardAgo === 'number' ? 150_000 : 10_000)
  const isUnkeyed = isOpen && wantsKeyedPage === true
  if (isOpen && !isUnkeyed) return shown(s.boardPageAlreadyOpenLink(url))
  const open = await askRunning($, address, '/api/open', 20_000, { asApp: true, waitRedeem: true, skipIfLaunching: true })
  const reply = open?.status === 200 ? objectOf(open.text) : null
  // Only no answer, or a body that does not parse, is a failed request; valid JSON with no known fields is an answer.
  if (open === null || (open.status === 200 && reply === null && !isJson(open.text))) return (await stopped()) ? install : shown(s.boardPageLaunchedLink(url))
  if (reply?.isRedeemed === true) return { page: { url: '', isKept: false, opened: 'window' }, needsInstall: false }
  if (reply?.isOpen === true) return shown(s.boardPageLaunchedLink(url))
  if (open.status === 503 && objectOf(open.text)?.error === 'busy') return refuse(s.serveBusy)
  if (isUnkeyed) return shown(s.boardPageAlreadyOpenLink(url))
  return reply?.hasTried === true ? shown(s.serveBrowserNone(url)) : shown()
}

const openLiveBoard = async ($: EngineInterface, path: string, s: Strings, isInteractive: boolean): Promise<LiveResult> => {
  // Use the connector's installed file so sessions and agents share the same script
  // and the CLI's existing running-page check.
  const script = liveBoardScript(path)
  const installed = await readText($, script).catch(() => '')
  if (!isOwnBoard(installed, path)) return openRunningBoard($, path, s, isInteractive)
  try {
    // Worst case: 2 s for the 0.19.0 address check + 8.5 s of checks + 10 s child
    // wait + 8.5 s of checks = 29 s, plus Node start. Going over is safe: the
    // command reports the failure, and a late child is reused next time.
    const ran = await $.process.run(liveBoardArgv(script, s.lang, isInteractive), { timeoutMs: 35000 })
    if (ran.isStdoutTruncated) return { page: null, needsInstall: false, reason: s.livePageTruncated }
    if (ran.exitCode !== 0) {
      const output = `${ran.stdout}\n${ran.stderr}`
      const refusal = liveBoardRefusal(ran.stdout, s)
      if (refusal !== null) return { page: null, needsInstall: false, reason: refusal, refusal }
      const code = /\b(EACCES|EPERM|EROFS|ENOSPC|EBUSY|EAGAIN)\b/.exec(output)?.[1]
      const reason = output.includes(s.serveRuntimePrivate) ? s.serveRuntimePrivate : code ? plainReason(s, code) : s.livePageExit(ran.exitCode)
      return { page: null, needsInstall: false, reason }
    }
    const page = liveBoardPage(ran.stdout, s)
    if (page === null) return { page, needsInstall: false, reason: s.livePageNoAddress }
    // What became of the window, which the board says beside its link (#1650).
    const note = page.url === '' ? null : liveBoardNote(ran.stderr, page.url, s)
    return { page: note === null ? page : { ...page, note }, needsInstall: false }
  } catch (error) {
    const text = messageOf(error)
    const code = /\b(EACCES|EPERM|EROFS|ENOSPC|EBUSY|EAGAIN)\b/.exec(text)?.[1]
    return { page: null, needsInstall: false, reason: /ETIMEDOUT|timeout|timed out/i.test(text) ? s.livePageTimeout : code ? plainReason(s, code) : s.livePageRunFailed }
  }
}

const showBoardPage = async ($: EngineInterface, progress: string, s: Strings, headline: string, isInteractive = false): Promise<{ text: string }> => {
  // Starting the page can take half a minute; the footer says it is on its way meanwhile.
  startingPages += 1
  try {
    await refreshStatus($)
    const connecting = backgroundConnect
    let live = await openLiveBoard($, progress, s, isInteractive)
    if (live.needsInstall && connecting !== null) {
      // A first open can race the existing upgrade; never run the old file while waiting.
      await isDoneWithin($, connecting, 5000)
      live = await openLiveBoard($, progress, s, isInteractive)
    }
    const { page, needsInstall, reason, refusal } = live
    if (page !== null && page.url === '') return { text: `${s.boardPageWindowOpened}${page.isKept ? `\n${s.serveKept}` : ''}` }
    if (page !== null) return { text: `${headline}\n${page.note === undefined ? `<${page.url}>` : page.note.replace(page.url, `<${page.url}>`)}${page.isKept ? `\n${s.serveKept}` : ''}` }
    // The board said what to do next; a command from here would only repeat it.
    if (refusal !== undefined) return { text: refusal }
    return { text: `${s.livePageFallback}\n${needsInstall ? `${s.livePageNeedsInstall}\n` : `${s.serveFailed(reason ?? s.serveNotStarted)}\n`}${s.livePageCommand(boardRun(liveBoardScript(progress), ['--serve']))}` }
  } finally {
    startingPages -= 1
    // A footer that cannot be redrawn must not take away the link the person waited for.
    await refreshStatus($).catch(() => undefined)
  }
}

// What /agent-board and the agent's board tool both run: start or reuse the board page, answer with its link.
const openBoard = async ($: EngineInterface): Promise<{ text: string }> => {
  const s = await wordsOf($)
  const { path } = await read($, snapshot)
  const progress = path || (await progressPath($))
  return showBoardPage($, progress, s, s.boardPageOpened, true)
}

// What the agent reads when the person asks what needs them (#884): the installed board's own document. Nothing opens.
const answerFromBoard = async ($: EngineInterface, isWhole: boolean): Promise<{ result: string; isError?: true }> => {
  const s = await wordsOf($)
  const progress = (await read($, snapshot)).path || (await progressPath($))
  const script = liveBoardScript(progress)
  const isInstalled = async (): Promise<boolean> => isOwnBoard(await readText($, script).catch(() => ''), progress)
  // A first read can race the existing upgrade, as a first open can.
  if (!(await isInstalled())) {
    if (backgroundConnect !== null) await isDoneWithin($, backgroundConnect, 5000)
    if (!(await isInstalled())) return { result: s.boardReadNeedsInstall, isError: true }
  }
  let code: string
  try {
    const ran = await $.process.run(boardReadArgv(script, s.lang), { timeoutMs: 20000 })
    const board = ran.isStdoutTruncated ? null : boardRead(ran.stdout, isWhole, s)
    if (board?.isError === true) return { result: board.text, isError: true }
    if (board !== null && ran.exitCode === 0) {
      // The message that asked took this conversation's own question off the board for now.
      const mirror = await mineOf($)
      return { result: mirror !== null && isReplyNoted(mirror) ? `${s.boardReadOwnQuestion}\n${board.text}` : board.text }
    }
    code = ran.isStdoutTruncated ? 'TOO_LONG' : ran.exitCode === 0 ? 'NOT_JSON' : `EXIT_${ran.exitCode}`
  } catch (error) {
    const text = messageOf(error)
    code = /timeout|timed out/i.test(text) ? 'ETIMEDOUT' : /\bE[A-Z]{3,}\b/.exec(text)?.[0] ?? 'NOT_RUN'
  }
  return { result: s.boardReadFailed(code), isError: true }
}

// A refused registration must not hide the entry (a name clash did, silently), nor stop the plugin
// starting: it goes to the debug log, where the host's own refusal text says why. The call is made
// inside the try, so a host without the API (an older Claude Code has no $.tool) is logged too.
const registerOrLog = async <T,>($: EngineInterface, what: string, registering: () => Promise<T>): Promise<T | null> => {
  try {
    return await registering()
  } catch (error) {
    try {
      await $.ui.log(`agent-board: ${what} was not registered: ${messageOf(error)}`, { to: 'debug' })
    } catch {
      // Nowhere left to say it; the plugin still starts.
    }
    return null
  }
}

// Hand-kept tasks seen done for the first time get a timestamp, so they leave a day later. A
// time kept for a task that is no longer done in the whole file (archived, or ticked open again)
// is let go, so a later task of the same name starts its own day. Every save keeps only the tasks
// done now, so a time another session brought back goes too; a file read cut short says nothing
// about the tasks after the cut, so nothing is let go then.
const noteDone = async ($: EngineInterface, projects: readonly ProgressProject[], isWhole: boolean): Promise<void> => {
  const seen = await read($, doneSeen)
  const fresh: Record<string, number> = {}
  const done = new Set<string>()
  const at = await $.clock.now()
  for (const project of projects) {
    for (const task of project.tasks) {
      if (task.auto !== null || task.line < 0 || !isTaskComplete(task)) continue
      const key = doneKey(project.name, task.title)
      done.add(key)
      if (seen[key] === undefined) fresh[key] = at
    }
  }
  const isClean = isWhole && projects.length > 0
  const hasGone = isClean && Object.keys(seen).some(key => !done.has(key))
  if (Object.keys(fresh).length === 0 && !hasGone) return
  const without = (times: Record<string, number>): Record<string, number> => (isClean ? Object.fromEntries(Object.entries(times).filter(([key]) => done.has(key))) : times)
  await update($, doneSeen, old => without({ ...old, ...fresh }))
  // A time already in the store for a task first seen done now is one that came back for an
  // earlier task of that name (another session's save): the new time wins, so the later task
  // gets its full day.
  await saveDoneSeen($, at, kept => without({ ...kept, ...fresh }))
}

// When each hand-kept task was first seen done, in one store value `doneSeen` (#373). It was a
// key per task, read one by one at every session start: a start's reads grew with the tasks
// waiting to be archived. Keys an earlier release kept are moved in once and removed. This
// session's saves go one after another. Two sessions saving at once can lose one's change: a
// lost new time is seen done again later, so that task is archived later, never early; a removed
// time that comes back is let go at the next look at the file (noteDone), where its task is no
// longer done. Times older than 30 days go, as the keys did.
const DONE_SEEN = 'doneSeen'
const loadDoneSeen = async ($: EngineInterface, keys: readonly string[], at: number): Promise<Record<string, number>> => {
  const legacy = keys.filter(key => key.startsWith('done:'))
  if (legacy.length === 0) return doneRecord(await $.store.get(DONE_SEEN), at)
  const moved: Record<string, number> = {}
  for (const key of legacy) {
    const value = await $.store.get(key)
    if (typeof value === 'number') moved[key] = value
  }
  const seen = await saveDoneSeen($, at, kept => ({ ...moved, ...kept }))
  for (const key of legacy) await $.store.delete(key)
  return seen
}

let doneSeenSaves: Promise<unknown> = Promise.resolve()
const saveDoneSeen = ($: EngineInterface, at: number, change: (seen: Record<string, number>) => Record<string, number>): Promise<Record<string, number>> => {
  const saved = doneSeenSaves.then(async () => {
    const next = doneRecord(change(doneRecord(await $.store.get(DONE_SEEN), at)), at)
    await $.store.set(DONE_SEEN, next)
    return next
  })
  doneSeenSaves = saved.catch(() => undefined)
  return saved
}

const hasNoPaneSurfaceIn = (opened: { isPlaced: boolean; reason?: string }): boolean =>
  !opened.isPlaced && /^(?:no-surface:|no attached surface places panes\b)/i.test(opened.reason ?? '')

// "No surface is attached" is only as current as the roster, which a terminal can join later; an
// answer from an attached surface that cannot place panes outranks the roster.
const isPlacementAnswer = (opened: { isPlaced: boolean; reason?: string }): boolean => !/^no-surface:/i.test(opened.reason ?? '')

// Older engines may lack the roster or answer something else: null means unknown, never empty.
const surfacesOf = async ($: EngineInterface): Promise<readonly unknown[] | null> =>
  Promise.resolve()
    .then(() => $.session.surfaces())
    .then(surfaces => (Array.isArray(surfaces) ? surfaces : null))
    .catch(() => null)

// The line under the prompt, for when the pane is not on screen; written only when it
// changes.
const refreshStatus = async ($: EngineInterface): Promise<void> => {
  // A terminal may bind after startup; a placement answer is more specific than its roster.
  if (!isPaneOpen && hasNoPaneSurface && !hasPaneOpenAnswer) {
    const surfaces = await surfacesOf($)
    // An open that answered during the read keeps authority over the hint.
    if (!hasPaneOpenAnswer && surfaces !== null) hasNoPaneSurface = surfaces.length === 0
  }
  const s = await wordsOf($)
  const snap = await read($, snapshot)
  const turns = isPaneOpen ? [] : await pendingTurns($)
  let text = isPaneOpen
    ? undefined
    : statusLine(
        await withQueued($, boardView(
          snap.projects,
          await read($, here),
          await mineOf($),
          await viewTime($),
          await read($, today),
          await read($, doneSeen),
          s,
          await read($, hiddenAsks),
          await read($, firstSeen),
          await read($, questionLedger),
          await questionProofsFor($, await progressPath($)),
          turns,
          cutOffScopes(snap.projects, snap.cutSpans ?? []),
          new Set(await read($, goneSessions)),
          true,
        ), s, turns),
        s,
      )
  if (!isPaneOpen) {
    await breathe($)
    // The pane opened during that trip: its own refresh clears the line, so this one is stale.
    if (isPaneOpen) return
  }
  if (!isPaneOpen && hasNoPaneSurface) text = [text, startingPages > 0 ? s.livePageStarting : s.statusBoardPage].filter(Boolean).join(' · ')
  if (text === lastStatus) return
  lastStatus = text
  $.ui.status(text)
}

// A file that is not there reads as empty; one that is there and cannot be read (too big,
// locked) rejects, so nothing is written over it.
const readText = async ($: EngineInterface, path: string): Promise<string> => {
  try {
    return await $.fs.read(path)
  } catch (error) {
    if (!(await $.fs.exists(path))) return ''
    throw error
  }
}

// The producer of the ledger question a board answer names, when the record is this session's own by its full id
// (`answeredToken`, #2015); null when it is not, or when no copy of the ledger can be read. The copy this session's last
// pass kept answers first, since the record's scope, words and producer never change once written. Otherwise the disk
// ledger is read up to three times, a pass of another session may be replacing it, and a ledger that does not parse is
// unknown, never "not there". Nothing is kept for a later poll: the answer settles at this turn end or not at all.
const answeredBy = async ($: EngineInterface, id: string, mirror: ProgressMirror): Promise<string | null> => {
  const kept = await read($, questionLedger)
  if (kept.records.some(one => one.id === id)) return answeredToken(kept, id, mirror)
  const path = await progressPath($).then(one => questionsPath(one), () => null)
  if (path === null) return null
  for (let tries = 0; tries < 3; tries += 1) {
    if (tries > 0) await breathe($)
    const text = await readText($, path).then(one => one, () => null)
    const ledger = text === null ? null : parseQuestions(text)
    if (ledger !== null) return answeredToken(ledger, id, mirror)
  }
  return null
}

// The board's settings file as text, read by the guarded script: the host's own read follows a link and waits on a
// FIFO (#1276). A missing file, a link or a file that is not a plain one read as empty, as nothing to read; a read
// that fails throws. A process starts only when the caller reads, which the callers do on a change or a sweep.
const readSettingsText = async ($: EngineInterface, file: string): Promise<string> => {
  // No file, no process: a board with no settings file starts nothing to read it.
  if (!(await $.fs.exists(file))) return ''
  const found = await $.process.run(['node', '-e', SETTINGS_READ, '--', file], { timeoutMs: 10000 })
  if (found.exitCode !== 0 || found.isStdoutTruncated) throw new Error('SETTINGS_UNREADABLE')
  const body = JSON.parse(found.stdout) as { kind?: unknown; text?: unknown }
  return body.kind === 'ok' && typeof body.text === 'string' ? body.text : ''
}

// Every write this session makes (its block, a tick, an archive) goes through one queue,
// so none reads the file while another is on its way and writes over it.
const enqueue = <T,>(job: () => Promise<T>): Promise<T> => {
  const run = writes.then(job, job)
  writes = run.catch(() => undefined)

  return run
}

// What a change answers to have the file read again before it is made: a write caught half-way.
const AGAIN = Symbol('again')
const WRITE_RACE = Symbol('write race')
// How many times `rewrite` makes a change; it tells the change which try is the last.
const REWRITE_TRIES = 3

// Read, change, read again just before the write, write, read back. Earlier file changes are
// kept by making the change again over the new text within the same tries. Other writers take
// no lock, so a change between the last read and the write can still be lost. `change` must be
// safe to make twice, is told when it runs for the last time, and answers null to leave the file
// as it is. `isKept` says whether the read-back still holds the change (by default: is exactly
// what was written). The last attempt's written text comes back even if its read-back differs,
// so an undone final write may still be reported as made.
const rewrite = async (
  $: EngineInterface,
  path: string,
  change: (before: string, isLast: boolean) => Promise<string | null | typeof AGAIN> | string | null | typeof AGAIN,
  isKept: (check: string, after: string) => boolean = (check, after) => check === after,
  writer: (path: string, text: string, before: string) => Promise<void> = (path, text) => $.fs.write(path, text),
): Promise<string | null> => {
  let wrote: string | null = null
  for (let attempt = 0; attempt < REWRITE_TRIES; attempt += 1) {
    const before = await readText($, path)
    const after = await change(before, attempt === REWRITE_TRIES - 1)
    if (after === AGAIN) {
      wrote = null
      continue
    }
    if (after === null || after === before) break
    wrote = null
    if (await readText($, path) !== before) continue
    await writer(path, after, before)
    wrote = after
    if (isKept(await readText($, path), after)) break
  }

  return wrote
}

// Whether the board archived this very block for this session (#2548), by the note it keeps beside progress.md. A note that
// cannot be read says nothing, and the block is written.
const isArchivedBlock = async ($: EngineInterface, path: string, mirror: ProgressMirror, s: Strings): Promise<boolean> => {
  try {
    return hasNote(await readText($, archivedNotesPath(path)), mirror, s)
  } catch {
    return false
  }
}

// A change to the note file, read again just before it is written and made again over the new text when the board's own script
// (or another session) wrote it meanwhile, so neither one's note is lost. The file has no lock the pane can take (the board's
// lock covers progress.md and its journals only): what is left is a write landing between the last read and the write itself.
// A file that cannot be read, or that `change` leaves as it is (null), is not written, and a failure here is never an error:
// the block only comes back, as it did before this fix.
const changeNotes = async ($: EngineInterface, path: string, change: (text: string) => string | null): Promise<void> => {
  try {
    await rewrite($, archivedNotesPath(path), before => change(before))
  } catch {}
}

// The note of each session block an archive write is about to take out, saved where the archive entry is appended and before
// progress.md is replaced: the session's write in between finds the block still there and its note already made (#2548).
const noteArchivedBlocks = (added: readonly NoteKey[], $: EngineInterface, path: string, at: number): Promise<void> =>
  added.length === 0 ? Promise.resolve() : changeNotes($, path, text => addNotes(text, added, at))

// The replace did not happen: the blocks are still on the board, so their notes go again.
const dropArchivedNotes = (added: readonly NoteKey[], $: EngineInterface, path: string): Promise<void> =>
  added.length === 0 ? Promise.resolve() : changeNotes($, path, text => dropNotes(text, added))

// The archive entry is made, the note is made, then progress.md is replaced (what `write` does); a write that fails takes the note back.
const replaceNoted = async ($: EngineInterface, path: string, before: string, after: string, at: number, write: () => Promise<void>): Promise<void> => {
  const added = archivedNotesOf(before, after)
  await noteArchivedBlocks(added, $, path, at)
  try {
    await write()
  } catch (error) {
    await dropArchivedNotes(added, $, path)
    throw error
  }
}

// Whether a person pressed Done on this block, on the page or in the terminal board, after the last turn of its conversation, and
// the list has nothing else to say: the same steps, all of them ticked, and the same questions with their choices. A question has
// a number of its own, which tells it from one asked again in the same words. Those boards cannot reach the list, so a write while
// no turn runs, such as the one at the end of a conversation, would only take the press back (#2918).
const isMarkedDone = (before: string, own: Conversation, mirror: ProgressMirror, s: Strings): boolean => {
  if (own.isTurnRunning || (mirror.backgroundJobs ?? 0) > 0) return false
  const lines = linesOf(before), span = scanBlocks(lines).find(one => matchesSpan(one, mirror))
  // `reported` is the mark of a press, and `updated` beside it its time. A short id alone can be another conversation's.
  if (span?.state !== 'done' || span.reported === undefined || span.updated <= own.turnEnd || span.resume !== mirror.sessionId) return false
  const stepsOf = (block: readonly string[]): string[] => block.filter(line => /^(?:- \[.\] |<!-- (?:question|native|options)=)/.test(line))
  const steps = stepsOf(linesOf(upsertAutoBlock('', mirror, s))).map(line => line.replace(/^- \[[ ~?>!]\]/, '- [x]'))

  return steps.join('\n') === stepsOf(lines.slice(span.start, span.end + 1)).join('\n')
}

// This session's block, written over whatever is there now, and kept when another session
// writes its own block in between.
const writeMine = async ($: EngineInterface, own: Conversation): Promise<void> => {
  const mirror = await mineOf($, own)
  if (mirror === null || mirror.isRun === true) return
  const s = await wordsOf($)
  const path = await progressPath($)
  const wrote = await rewrite(
    $,
    path,
    async before => {
      // Zero bytes from a file the last poll saw with content is most likely another write
      // caught half-way: look again rather than write a file holding only this block.
      if (before === '' && (await read($, snapshot)).size > 0) {
        await poll($)
        return AGAIN
      }
      if (mirror.tasks.length === 0) return removeAutoBlock(before, mirror)
      // The board archived this finished block while the session was open (#2548): what is written now is that very block
      // with a newer updated time, so it stays archived. Any changed line is a new block and is written as before.
      if (extractAutoBlock(before, mirror) === null && await isArchivedBlock($, path, mirror, s)) return null
      if (isMarkedDone(before, own, mirror, s)) return null
      return upsertAutoBlock(before, mirror, s)
    },
    (check, after) => extractAutoBlock(check, mirror) === extractAutoBlock(after, mirror),
  )
  // The session wrote a block that differs from the one the board archived: that note has done its work (#2548).
  if (wrote !== null && await $.fs.exists(archivedNotesPath(path)).catch(() => false)) await changeNotes($, path, text => dropOwnNotes(text, mirror, s))
  await poll($)
}

// The full words of a title or step the block shortens (#922) go to the journal once, before
// the shortened block is written. A set remembers what this session saved; the month's journal
// answers for an earlier session or a restart (the same line minus its minute stamp).
const journaledCuts = new Set<string>()
const saveCutTextNow = async ($: EngineInterface, own: Conversation): Promise<void> => {
  const mirror = await mineOf($, own)
  if (mirror === null || mirror.isRun === true || mirror.tasks.length === 0) return
  const s = await wordsOf($)
  const fresh = cutEntries(mirror, s).filter(entry => !journaledCuts.has(JSON.stringify(entry)))
  if (fresh.length === 0) return
  const at = await $.clock.now()
  const past = await readText($, await partFor($, journalPath(await progressPath($), at))).catch(() => '')
  const tail = (line: string): string => line.replace(/^(?:> )?- \d{4}-\d{2}-\d{2} \d{2}:\d{2} · /, '')
  const seen = new Set(past.split(/\r?\n/).map(tail))
  const isNew = fresh.filter(entry => !seen.has(tail(journalLine(entry, at, s))))
  if (isNew.length > 0) await journal($, isNew.map(entry => ({ ...entry, isEvidence: true })))
  for (const entry of fresh) journaledCuts.add(JSON.stringify(entry))
}

// One at a time, so two writes in a row cannot both find a line missing and save it twice.
let cutSaves: Promise<unknown> = Promise.resolve()
const saveCutText = ($: EngineInterface, own: Conversation): Promise<void> => {
  const run = cutSaves.then(() => saveCutTextNow($, own))
  cutSaves = run.catch(() => undefined)
  return run
}

// The full words are handed to the journal before the shortened block is written. journal() keeps
// lines it could not save pending for a retry, and a failing check here never stops the block write.
const queueWrite = ($: EngineInterface, own: Conversation): Promise<void> => saveCutText($, own).catch(() => undefined).then(() => enqueue(() => writeMine($, own))).catch(() => undefined)

const notify = async ($: EngineInterface, text: string, project: string): Promise<void> => {
  if (!(await isNotifying($))) return
  await $.ui.notify(text, { title: (await wordsOf($)).notifyTitle(project) }).catch(() => undefined)
}

// The part of a month's journal or archive that new lines go to: the month's file until it reaches
// 1 MB, then `-2`, and so on (retention.ts, #373). A stat per part; a second part is rare.
const partFor = async ($: EngineInterface, base: string): Promise<string> => {
  const sizes = await readMonthParts(base, async path => (await $.fs.stat(path).catch(() => undefined))?.size ?? null)
  return currentPart(base, path => sizes.get(path) ?? null)
}

// Every part of a month that is there, oldest first.
const partsOf = async ($: EngineInterface, base: string): Promise<string[]> => {
  // An existing part is given the full size so the walk continues to the next part.
  const sizes = await readMonthParts(base, async path => await $.fs.exists(path).catch(() => false) ? RETENTION.monthPartBytes : null)
  return monthParts(base, path => sizes.get(path) !== null && sizes.has(path))
}

// Recounts today's finished steps from this month's journal, from its last part only, so the
// count costs at most one part's read however long the month (#373).
const countToday = async ($: EngineInterface): Promise<void> => {
  const at = await $.clock.now()
  const parts = await partsOf($, journalPath(await progressPath($), at))
  const last = parts.at(-1)
  let text = last === undefined ? '' : await readText($, last).catch(() => null)
  // A part that began today leaves the start of today in the part before it.
  const before = parts.at(-2)
  if (text !== null && before !== undefined && !parseJournal(text).some(entry => entry.at < localDay(at))) text = `${await readText($, before).catch(() => '')}\n${text}`
  if (text === null) {
    if (localDay(at) !== countedDay) await update($, today, () => 0)
    return
  }
  countedDay = localDay(at)
  await update($, today, () => countDay(text, at))
}

const sharedLockOwner = (pid: number | undefined): LockOwnerState => {
  if (pid === undefined) return 'unreadable'
  if (typeof process === 'undefined' || typeof process.kill !== 'function') return 'unknown'
  try {
    process.kill(pid, 0)
    return 'alive'
  } catch (error) {
    return (error as { code?: string }).code === 'ESRCH' ? 'dead' : 'unknown'
  }
}

const hasStuckSharedLock = async ($: EngineInterface, file: string, at: number): Promise<boolean> => {
  const stat = await $.fs.stat(file).catch(() => undefined)
  if (stat?.kind !== 'file' || stat.isLink) return false
  const text = await $.fs.read(file).catch(() => null)
  if (text === null) return false
  // Do not pair the old lock's timestamp with a new writer's record.
  const latest = await $.fs.stat(file).catch(() => undefined)
  if (latest?.kind !== 'file' || latest.isLink || latest.mtimeMs !== stat.mtimeMs || latest.size !== stat.size) return false
  return isSharedLockStuck(sharedLockOwner(lockOwnerOf(text).pid), at - stat.mtimeMs)
}

// Keep the original month and timestamp across retries, including a module reload.
const journal = ($: EngineInterface, entries: ReadonlyArray<JournalRecord> = [], storedKey?: string, outcome?: { isSaved: boolean; isDeferred?: boolean }): Promise<void> => {
  let hasPending = entries.length > 0
  let hasLockFailure = false
  let hasFailed = false
  let key = storedKey ?? ''
  return enqueue(async () => {
    const at = await $.clock.now()
    const s = await wordsOf($)
    if (key === '') key = `pendingJournal:${await $.session.id()}`
    const pending = { ...pendingJournals.get(key) }
    hasPending ||= Object.values(pending).some(lines => lines.length > 0)
    let isStoreReadable = true
    let stored: unknown
    try {
      stored = await $.store.get(key)
    } catch {
      isStoreReadable = false
    }
    if (stored !== undefined && stored !== null && (typeof stored !== 'object' || Array.isArray(stored) || Object.values(stored).some(lines => !Array.isArray(lines) || lines.some(line => typeof line !== 'string')))) {
      try {
        await $.store.set(key.replace('pendingJournal:', 'pendingJournalBad:'), stored)
        await $.store.delete(key)
      } catch {
        isStoreReadable = false
      }
    } else {
      for (const [path, lines] of Object.entries((stored ?? {}) as Record<string, string[]>)) {
        pending[path] = [...new Set([...(pending[path] ?? []), ...lines])]
      }
    }
    if (entries.length > 0) {
      const path = await partFor($, journalPath(await progressPath($), at))
      pending[path] = [...new Set([...(pending[path] ?? []), ...entries.map(entry => journalLine(entry, at, s))])]
    }
    hasPending ||= Object.values(pending).some(lines => lines.length > 0)
    // A broken store must not prevent the file write or a retry in this module.
    if (hasPending) {
      pendingJournals.set(key, pending)
      if (isStoreReadable && storedKey === undefined) await $.store.set(key, { ...pending }).catch(() => undefined)
    }
    const verified: Record<string, string[]> = {}
    // Keep pending history while a reporter or the live board is writing under the shared lock.
    const lock = hasPending ? sharedLock(await progressPath($)) : null
    if (lock !== null) hasLockFailure = await $.fs.exists(lock).catch(() => false)
    for (const [path, lines] of Object.entries(pending)) {
      if (hasLockFailure) break
      try {
        await rewrite($, path, before => {
          const saved = new Set(before.split(/\r?\n/))
          return appendJournal(before, lines.filter(line => !saved.has(line)), s)
        })
        const saved = new Set((await readText($, path)).split(/\r?\n/))
        if (lines.some(line => !saved.has(line))) throw new Error('JOURNAL_NOT_VERIFIED')
        verified[path] = lines
        delete pending[path]
      } catch (error) {
        if ((error as { code?: string } | null)?.code === 'LOCK_BUSY' || messageOf(error) === 'LOCK_BUSY') hasLockFailure = true
        else hasFailed = true
      }
    }
    if (Object.keys(pending).length === 0) {
      pendingJournals.delete(key)
    }
    if (isStoreReadable) {
      try {
        // The owner may have added lines while this session was saving its earlier ones.
        const latest = await $.store.get(key)
        if (latest === undefined || latest === null || typeof latest === 'object' && !Array.isArray(latest) && Object.values(latest).every(lines => Array.isArray(lines) && lines.every(line => typeof line === 'string'))) {
          const remaining = { ...pending }
          for (const [path, lines] of Object.entries((latest ?? {}) as Record<string, string[]>)) {
            const saved = new Set(verified[path])
            const rest = [...new Set([...(remaining[path] ?? []), ...lines])].filter(line => !saved.has(line))
            if (rest.length > 0) remaining[path] = rest
            else delete remaining[path]
          }
          if (Object.keys(remaining).length === 0) await $.store.delete(key)
          else await $.store.set(key, remaining)
        }
      } catch {
        // Unsaved lines stay in memory when the store cannot be updated.
      }
    }
    if (lock !== null) {
      const isBlocked = hasLockFailure && await hasStuckSharedLock($, lock, at)
      if ((await read($, isSharedLockBlocked)) !== isBlocked) await update($, isSharedLockBlocked, () => isBlocked)
    }
    if (hasFailed || hasLockFailure) throw new Error('JOURNAL_NOT_VERIFIED')
    if (hasPending) {
      await countToday($)
      if (key === `pendingJournal:${await $.session.id()}`) {
        await update($, pressResults, results => Object.fromEntries(Object.entries(results).filter(([, result]) => !Object.values(STRINGS).some(words => result.text === words.journalFailed))))
      }
      journalNoticesShown.delete(key)
      if (journalNoticeKey === key) {
        await update($, answer, current => Object.values(STRINGS).some(words => current?.text === words.journalFailed) ? null : current)
        journalNoticeKey = ''
      }
    }
  }).catch(async () => {
    if (outcome !== undefined) outcome.isSaved = false
    try {
      if (outcome !== undefined) {
        const current = await read($, answer)
        outcome.isDeferred = (hasLockFailure && !hasFailed) || current?.isAsking === true || current?.copied !== undefined
      }
      if (hasLockFailure && !hasFailed) return
      if (!hasPending || key !== `pendingJournal:${await $.session.id()}` || journalNoticesShown.has(key)) return
      const s = await wordsOf($)
      let isShown = false
      await update($, answer, current => {
        if (current?.isAsking || current?.copied !== undefined) {
          if (outcome !== undefined) outcome.isDeferred = true
          return current
        }
        isShown = true
        return { question: s.journalNoticeTitle, text: s.journalFailed, isAsking: false }
      })
      if (isShown) {
        journalNoticesShown.add(key)
        journalNoticeKey = key
      }
    } catch {
      // Even a notice that cannot be drawn must not reject the turn or completion.
    }
  })
}

// The theme as /config shows it; the palette follows it.
const readTheme = async ($: EngineInterface): Promise<void> => {
  const rows = await $.config.list().catch(() => [])
  const value = rows.find(row => row.key === 'theme')?.value
  await update($, theme, () => (typeof value === 'string' ? value : 'dark'))
}

const withJobs = (own: Conversation, mirror: ProgressMirror): ProgressMirror => own.background === undefined ? mirror : withBackgroundJobs(mirror, own.background)
const mineOf = ($: EngineInterface, own = conversation): Promise<ProgressMirror | null> =>
  own.rowName === '' ? read($, mine) : read($, memberOf(mineAfter, { requestId: own.rowName }))
const updateMine = ($: EngineInterface, own: Conversation, change: (held: ProgressMirror | null) => ProgressMirror | null): Promise<ProgressMirror | null> =>
  own.rowName === '' ? update($, mine, change) : update($, memberOf(mineAfter, { requestId: own.rowName }), change)
const readMine = async ($: EngineInterface, own: Conversation): Promise<ProgressMirror | null> => {
  const mirror = await mineOf($, own)
  return mirror === null ? null : withJobs(own, mirror)
}

const updateMirror = async (
  $: EngineInterface,
  own: Conversation,
  change: (mirror: ProgressMirror) => ProgressMirror,
): Promise<{ current: ProgressMirror | null; next: ProgressMirror | null }> => {
  let current = null as ProgressMirror | null
  const next = await updateMine($, own, value => {
    current = value
    return value === null ? null : change(value)
  })
  return { current, next }
}

// Saves the mirror for this session (the pane redraws) and across restarts ($.store). What
// changed is journaled and, when it needs the person, notified; `quiet` skips both, for a
// re-read of a list whose changes happened while the mod was not looking.
const saveMine = async (
  $: EngineInterface,
  own: Conversation,
  change: (mirror: ProgressMirror) => ProgressMirror,
  quiet = false,
): Promise<void> => {
  let order = 0
  const { current, next } = await updateMirror($, own, stored => {
    order = own.saves += 1
    const one = withJobs(own, stored)
    const changed = change(one)
    const kept = own.hasApprovalStep ? retainApproval(one, changed) : changed
    // An approval that waited behind another question goes up on the first save after that one clears.
    const ready = [...own.readyApprovals].find(([id]) => own.pendingApprovals.has(id))
    return ready === undefined ? kept : raiseApproval(kept, ready[1])
  })
  if (next === null || current === null) return
  // The stored mirror drops the process identity (finding 5): only the progress
  // file may carry it. The in-memory mirror keeps it, and the next load stamps
  // the current process's identity again.
  await $.store.set(`mirror:${next.sessionId}`, { ...withoutProcessIdentity(next), board: boardTag(await progressPath($)) })
  // A save can be stored after a newer one: then what is current is saved once more.
  if (order > own.lastStored) own.lastStored = order
  else await saveMine($, own, one => ({ ...one }), true)
  if (!quiet) {
    const finished = completedSince(current, next)
    const title = next.title || fallbackTitle(next)
    if (finished.length > 0) {
      await journal(
        $,
        finished.map(task => ({ project: next.project, task: title, step: task.subject })),
      )
    }
    for (const text of noticesOf(current, next, await wordsOf($))) await notify($, text, next.project)
  }
  await refreshStatus($)
}

const noJobs = (): ProgressMirror => emptyMirror('', '', 0)
// Changes the jobs, and stores them beside the hook that calls it.
const changeJobs = ($: EngineInterface, own: Conversation, change: (jobs: ProgressMirror) => ProgressMirror): void => {
  const jobs = own.background ?? noJobs()
  const changed = change(jobs)
  if (changed === jobs) return
  own.background = changed
  saveMine($, own, one => one).catch(() => undefined)
}
// A background tool call or agent of the running turn has started. `session` is what endedSessions was before the call.
const jobStarted = ($: EngineInterface, own: Conversation, id: string | undefined, session: number): void => {
  if (session !== own.endedSessions) return
  own.hasTurnBackgroundLaunch = true
  if (id) own.turnBackgroundJobIds.add(id)
  else own.turnBackgroundLaunchesWithoutId += 1
  changeJobs($, own, jobs => startBackgroundJob(jobs, id || undefined))
}
const subagentEnded = ($: EngineInterface, own: Conversation, name: string): void => {
  const id = own.subagentJobs.get(name)
  if (id === undefined) {
    for (const ended of own.openStarts) ended.add(name)
    return
  }
  own.subagentJobs.delete(name)
  own.endedJobs.add(id)
  changeJobs($, own, jobs => endBackgroundJob(jobs, id))
}
const subagentStarted = ($: EngineInterface, own: Conversation, name: string, id: string, session: number, ended: ReadonlySet<string>): void => {
  if (session !== own.endedSessions) return
  // One that is started again is still one job, now under its newest call.
  if (own.subagentJobs.has(name)) subagentEnded($, own, name)
  jobStarted($, own, id, session)
  own.subagentJobs.set(name, id)
  if (ended.has(name)) subagentEnded($, own, name)
}

// The project this session writes under: the remote's repo name, else the folder's.
const projectName = async ($: EngineInterface): Promise<string> => {
  const repo = await $.session.repo().catch(() => null)
  if (repo?.remote) return baseName(repo.remote).replace(/\.git$/, '')
  if (repo !== null) return baseName(repo.root)

  return baseName(await $.session.root().catch(() => '')) || (await wordsOf($)).uncategorized
}

const branchName = async ($: EngineInterface): Promise<string> => {
  const root = await $.session.root().catch(() => undefined)
  const ran = await $.process
    .run(['git', 'branch', '--show-current'], root === undefined ? undefined : { cwd: root })
    .catch(() => undefined)

  return ran?.exitCode === 0 ? ran.stdout.trim() : ''
}

// Names this session's project may go by: repo name, main worktree folder, session folder.
const detectHere = async ($: EngineInterface): Promise<void> => {
  const names = new Set<string>()
  const root = await $.session.root().catch(() => undefined)
  if (root !== undefined) names.add(baseName(root))
  const repo = await $.session.repo().catch(() => null)
  if (repo !== null) {
    names.add(baseName(repo.root))
    if (repo.name !== null) names.add(baseName(repo.name))
    if (repo.remote !== null) names.add(baseName(repo.remote).replace(/\.git$/, ''))
  }
  await update($, here, () => [...names].filter(name => name !== ''))
}

// The reading machine's host hash, from the environment, as agentIdentity reads
// it (COMPUTERNAME on Windows, HOSTNAME elsewhere). A missing name leaves the
// session without an identity, so it keeps the 12 h backstop.
const readingHostHash = async ($: EngineInterface): Promise<string | null> => {
  const platform = typeof process !== 'undefined' && typeof process.platform === 'string' ? process.platform : ''
  const computer = await $.env.get('COMPUTERNAME').catch(() => undefined)
  const hostnameEnv = await $.env.get('HOSTNAME').catch(() => undefined)
  return hostHashOf(platform, platform === 'win32' ? computer : hostnameEnv)
}

// The worker Claude Code runs a mod in has no `process` object (a plugin test shows it), so the
// pid comes from Claude Code's own record of the session, `sessions/<pid>.json` in its config
// folder, when one names this session (#2550).
const sessionRecordClaim = async ($: EngineInterface): Promise<AgentClaim | null> => {
  const config = (await $.env.get('CLAUDE_CONFIG_DIR').catch(() => undefined))?.replace(/[\\/]+$/, '')
  const home = ((await $.env.get('USERPROFILE').catch(() => undefined)) ?? (await $.env.get('HOME').catch(() => undefined)) ?? '').replace(/[\\/]+$/, '')
  const root = config !== undefined && config !== '' ? config : home === '' ? '' : [home, '.claude'].join(sepOf(home))
  if (root === '') return null
  const dir = [root, 'sessions'].join(sepOf(root))
  const entries = await $.fs.list(dir).catch(() => [])
  const texts: string[] = []
  for (const entry of entries) {
    if (entry.kind !== 'file' || entry.isLink || !/^\d+\.json$/.test(entry.name) || entry.size > 16384) continue
    const text = await $.fs.read([dir, entry.name].join(sepOf(dir))).catch(() => null)
    if (text !== null) texts.push(text)
  }
  return claimOfSessionRecords(texts, await $.session.id())
}

// The agent process identity for liveness (#1092): Claude Code's own record of the session first
// (above), else, where a worker does have a `process`, its pid and `performance.timeOrigin`. A
// missing global, record or name leaves the session without an identity, so it keeps the 12 h
// backstop; nothing here throws.
const agentIdentity = async ($: EngineInterface): Promise<AgentClaim | null> =>
  (await sessionRecordClaim($).catch(() => null)) ?? workerClaim($)

// The worker's own process, where the worker has a `process` (Claude Code's has none).
const workerClaim = async ($: EngineInterface): Promise<AgentClaim | null> => {
  const pid = typeof process !== 'undefined' && typeof process.pid === 'number' && Number.isSafeInteger(process.pid) && process.pid > 0 ? process.pid : null
  if (pid === null) return null
  const host = await readingHostHash($)
  if (host === null) return null
  const started = typeof performance !== 'undefined' && typeof performance.timeOrigin === 'number' && Number.isFinite(performance.timeOrigin) && performance.timeOrigin > 0 ? Math.round(performance.timeOrigin) : undefined
  return { pid, ...(started === undefined ? {} : { started }), host }
}

// The gone blocks this plugin can prove from its own process (#1092): a pid
// `process.kill` says is gone, on this host. No start-time check — the plugin
// cannot read one without a spawn (PM Q5) — so a reused pid keeps the card, and
// only a gone pid folds. Inside hosts where `process` is unavailable, nothing
// is proven gone and the 12 h backstop remains. A kill that refuses for any reason
// other than ESRCH is a live or uncertain process, so the card is kept.
const pluginGoneBlocks = async ($: EngineInterface, projects: readonly ProgressProject[]): Promise<ReadonlySet<string>> => {
  const hostHash = await readingHostHash($)
  if (hostHash === null) return new Set()
  const probe = (claim: AgentClaim) => {
    if (typeof process === 'undefined' || typeof process.kill !== 'function') return { alive: true, actual: null }
    try {
      process.kill(claim.pid, 0)
      return { alive: true, actual: null }
    } catch (error) {
      return { alive: (error as { code?: string }).code !== 'ESRCH', actual: null }
    }
  }
  return goneBlocks(projects, probe, hostHash)
}

// A conversation's row as the store has it, or a new one. A mirror stored by an older version gets the fields it lacks from a
// fresh one.
const storedRow = async ($: EngineInterface, sessionId: string, cwd: string): Promise<ProgressMirror> => {
  const key = `mirror:${sessionId}`
  const stored = (await completedMirror($, key, await $.store.get(key) as ProgressMirror | undefined)).mirror
  const fresh = emptyMirror(sessionId, await projectName($), await $.clock.now(), cwd)
  // Background processes belong to the old host, even when the conversation resumes.
  // A print-mode session (`claude -p`) is a run an agent started for itself, not a conversation a person
  // typed into (#501); its mirror stays local and writeMine writes no block.
  // A resumed session is stamped with this process's identity, so the old pid never
  // outlives the process that wrote it (#1092).
  const identity = await agentIdentity($)
  return withAgentIdentity(withRunMark(stored === undefined ? fresh : { ...clearBackgroundJobs({ ...fresh, ...stored }), isTurnRunning: false, cwd: stored.cwd || cwd }, isRunSession), identity)
}
const hasApproval = (mirror: ProgressMirror): boolean => mirror.tasks.some(one => one.id === 'approval')

// The mirror outlives a reload in $.state and a restart in $.store.
const loadMine = async ($: EngineInterface, own: Conversation, cwd: string): Promise<void> => {
  const sessionId = await $.session.id()
  const held = await mineOf($, own)
  if (held !== null && held.sessionId === sessionId) {
    own.hasApprovalStep ||= hasApproval(held)
    // Only the jobs: the state of a session that ended would keep the next start out.
    own.background ??= withBackgroundJobs(noJobs(), held)
    return
  }
  const row = await storedRow($, sessionId, cwd)
  own.background = noJobs()
  await updateMine($, own, () => row)
  // Reloads happen between turns: a retained approval is closure work left by the old host.
  own.hasApprovalStep = hasApproval(row)
}

// Claude Code raises no session.start for a conversation that a /clear began or a /resume went back to, so its first turn makes
// its row: a new one after a /clear, since nothing of it is stored yet, the stored one after a /resume. Claude's first request
// waits for this, so a look that takes longer than PLACE_MS leaves the row to the next turn. So does a turn whose conversation is
// over by then, and one that starts before Claude Code goes by the new id. A /resume of the very conversation it leaves looks like
// that for good, and its block stays ended.
const beginRow = async ($: EngineInterface, own: Conversation): Promise<void> => {
  const sessionId = await $.session.id()
  if (sessionId === own.after || (await mineOf($, own)) !== null) return
  let row = null as ProgressMirror | null
  const folder = (): Promise<string> => $.session.cwd().catch(() => '')
  const looked = own.isResumed
    ? folder().then(async cwd => { row = await storedRow($, sessionId, cwd) })
    : Promise.all([projectName($), folder(), $.clock.now()]).then(([project, cwd, at]) => { row = withRunMark(emptyMirror(sessionId, project, at, cwd), isRunSession) })
  await isDoneWithin($, looked, PLACE_MS)
  const found = row
  if (found === null) return
  const held = await updateMine($, own, held => held ?? (own === conversation ? found : null))
  // Left while the row was being written: nobody would end it.
  if (own !== conversation) {
    await updateMine($, own, () => null)
    return
  }
  // The step of an approval that an earlier start of Claude Code left open.
  own.hasApprovalStep ||= held !== null && hasApproval(held)
}

const completedMirror = async ($: EngineInterface, key: string, raw: ProgressMirror | undefined): Promise<{ mirror: ProgressMirror | undefined; barrier: number }> => {
  let mirror = raw
  let barrier = 0
  for (const name of (await $.store.keys()).filter(name => name.startsWith(completionPrefix(key)))) {
    const overlay = await $.store.get(name)
    if (!isCompletionOverlay(overlay, key)) continue
    if (raw === undefined) {
      barrier = Math.max(barrier, overlay.updated)
      if (mirror === undefined || (mirror.confirmedAt ?? 0) <= overlay.updated) mirror = overlay.completed
      continue
    }
    const projected = applyCompletionOverlay(raw, overlay)
    if (projected !== raw) {
      barrier = Math.max(barrier, overlay.updated)
      if ((mirror?.confirmedAt ?? 0) <= overlay.updated) mirror = projected
    }
  }
  return { mirror, barrier }
}

// Claude's own list, read when the mirror missed calls (installed mid-session, a reload).
const resync = async ($: EngineInterface, own: Conversation): Promise<void> => {
  const ran = await $.tool.call({ tool: 'TaskList' }).catch(() => undefined)
  if (ran === undefined || ran.deny !== undefined || ran.isError === true) return
  const listed = (ran.result as { tasks?: ListedTask[] } | undefined)?.tasks
  if (listed === undefined) return
  const at = await $.clock.now()
  await saveMine($, own, mirror => fromTaskList(mirror, listed, at), true)
}

// The pull request of this branch, through the person's own gh; only in a GitHub repo.
const refreshPr = async ($: EngineInterface, own: Conversation): Promise<void> => {
  if (!hasGh || isCheckingPr) return
  const repo = await $.session.repo().catch(() => null)
  if (repo?.remote?.includes('github') !== true) return
  isCheckingPr = true
  try {
    const ran = await $.process
      .run(['gh', 'pr', 'view', '--json', GH_FIELDS], { cwd: repo.root, timeoutMs: 15000 })
      .catch((error: unknown) => {
        // Not installed: stop asking. A timeout is tried again next time.
        if (/ENOENT|not found|cannot start|spawn/i.test(messageOf(error))) hasGh = false
        return null
      })
    if (ran === null) return
    if (ran.exitCode !== 0 && /gh auth login/.test(ran.stderr)) hasGh = false
    const pr: ProgressPr | null = ran.exitCode === 0 ? prFromGh(ran.stdout) : null
    const mirror = await mineOf($, own)
    if (mirror === null) return
    const before = mirror.pr ?? null
    if (JSON.stringify(before) === JSON.stringify(pr)) return
    await saveMine($, own, one => ({ ...one, pr }))
    const finished = ciFinished(before, pr, await wordsOf($))
    if (finished !== null) await notify($, finished, mirror.project)
    if (mirror.tasks.length > 0) await queueWrite($, own)
  } finally {
    isCheckingPr = false
  }
}

const nameTask = async ($: EngineInterface, own: Conversation): Promise<void> => {
  const mirror = await mineOf($, own)
  if (mirror === null || mirror.isTitleFinal || mirror.tasks.length === 0 || mirror.source === 'turns') return
  await saveMine($, own, one => ({ ...one, isTitleFinal: true, title: one.title || fallbackTitle(one), namedSteps: one.tasks.length }))
  const steps = mirror.tasks.map(task => `- ${task.subject}`).join('\n')
  const asked = await complete($, {
    model: 'haiku',
    maxTokens: 120,
    effort: 'low',
    prompt: (await wordsOf($)).namePrompt(requestData(mirror.firstPrompt), steps),
  })
  const named = asked?.isAnswered === true ? nameReply(asked.text) : null
  if (named === null) return
  const { title, context } = named
  await saveMine($, own, one => ({ ...one, title: title || one.title, context: context || one.context }))
  await queueWrite($, own)
}

// The list grew well past what the title and background were written for: the model looks
// again, and keeps both when the goal is the same.
const refreshName = async ($: EngineInterface, own: Conversation): Promise<void> => {
  const mirror = await mineOf($, own)
  if (mirror === null || !needsRefresh(mirror)) return
  await saveMine($, own, one => ({ ...one, namedSteps: one.tasks.length }), true)
  const s = await wordsOf($)
  const steps = mirror.tasks.map(task => `- ${task.subject}`).join('\n')
  const asked = await complete($, {
    model: 'haiku',
    maxTokens: 120,
    effort: 'low',
    prompt: s.refreshPrompt(requestData(mirror.firstPrompt), steps, mirror.title || fallbackTitle(mirror), mirror.context),
  })
  const named = asked?.isAnswered === true ? nameReply(asked.text) : null
  if (named === null) return
  const { title, context } = named
  await saveMine($, own, one => ({ ...one, title: title || one.title, context: context || one.context }), true)
  await queueWrite($, own)
}

// A turn summed up into a session's steps: what it finished, what comes next and what it
// ended up asking. Without the model's answer, the question the reply ends on is still
// caught. null when the turn gave nothing to track and the session is not tracked yet.
// `onSilence`: with neither the model's answer nor a question, an empty summary drops the
// session's open steps, so another agent's turn is tried again later ('retry', it throws) or,
// on its last try, leaves the steps as they are ('keep', null).
const summarize = async (
  $: EngineInterface,
  mirror: ProgressMirror,
  prompt: string,
  answer: string,
  onSilence: 'sum' | 'keep' | 'retry' = 'sum',
  isQuestionDropped = false,
): Promise<{ digest: Digest; now: number; s: Strings } | null> => {
  const s = await wordsOf($)
  const steps = mirror.tasks.map(task => `- [${task.status === 'completed' ? 'x' : ' '}] ${task.subject}`).join('\n')
  const asked = await complete($, {
    model: 'haiku',
    maxTokens: 300,
    effort: 'low',
    prompt: s.digestPrompt(requestData(mirror.firstPrompt), requestData(prompt), replyData(answer), mirror.title, mirror.context, steps),
  })
  const question = isQuestionDropped ? null : lastQuestion(answer)
  if (asked?.isAnswered !== true && question === null) {
    if (onSilence === 'retry') throw new Error(NO_SUMMARY)
    if (onSilence === 'keep') return null
  }
  const parsed = asked?.isAnswered === true ? parseDigest(asked.text, answer) : null
  const empty: Digest = { title: '', context: '', done: '', next: '', ask: '', why: '' }
  const digest: Digest = { ...empty, ...parsed }
  if (isQuestionDropped) {
    digest.ask = ''
    digest.why = ''
  }
  // A late reply with only a question has no work to fold after the newer prompt answered it.
  if (isQuestionDropped && digest.done === '' && digest.next === '') return null
  const joined = withReplyQuestion(digest, question)
  if (joined.done === '' && joined.next === '' && joined.ask === '' && mirror.source !== 'turns' && (mirror.backgroundJobs ?? 0) === 0) return null

  return { digest: joined, now: await $.clock.now(), s }
}

const summarySaved = async ($: EngineInterface, own: Conversation, ms = SUMMARY_MS): Promise<void> => {
  const save = own.summarySave
  if (save === null || (await isDoneWithin($, save, ms)) || own.summarySave !== save) return
  own.summarySave = null
  own.summaryRound += 1
  // After a newer save the held one no longer fits what is stored: its change is asked for again, and changes nothing. The
  // turn itself still counts, so the next one of a session without a Task list is summed up, its question included.
  await isDoneWithin($, saveMine($, own, one => ({ ...one, ...(one.tasks.length === 0 ? { source: 'turns' as const } : {}) }), true), SUMMARY_END_MS)
}

const endedState = (mirror: ProgressMirror): 'done' | 'ended' => isAllDone(mirror) ? 'done' : 'ended'

// A turn of this session, which keeps no Task list. One that is summed up only after the session has ended is put on its
// card too, without opening it; a summary that adds no step leaves such a card as it is. `boxAsks`: `own.boxAsks` as the turn found it.
const digestTurn = async ($: EngineInterface, own: Conversation, prompt: string, answer: string, hasRunningTurnBackgroundJob: boolean, boxAsks: number): Promise<void> => {
  const mirror = await readMine($, own)
  if (mirror === null || (mirror.source === 'tasks' && mirror.tasks.length > 0)) return
  const summed = await summarize($, mirror, prompt, answer, 'sum', own.boxAsks !== boxAsks)
  if (summed === null) return
  await summarySaved($, own)
  const round = own.summaryRound
  // Fold the finished steps onto the current mirror so concurrent releases survive.
  let isEnded = false
  const save = saveMine($, own, current => {
    // The state alone does not say so: it can still be the one from before the end, or done in a session that goes on.
    isEnded = own.isSessionOver || current.state === 'ended'
    if (round !== own.summaryRound || (current.source === 'tasks' && current.tasks.length > 0)) return current
    const folded = current.replied === undefined && own.boxAsks === boxAsks
      ? applyDigest(current, summed.digest, summed.now, summed.s, hasRunningTurnBackgroundJob)
      : applyLateDigest(current, summed.digest, summed.now, summed.s, hasRunningTurnBackgroundJob)
    if (!isEnded) return folded
    return folded.tasks.some(one => !current.tasks.some(old => old.id === one.id)) ? { ...folded, state: endedState(folded) } : current
  })
  own.summarySave = save
  try {
    await save
  } finally {
    if (own.summarySave === save) own.summarySave = null
  }
  if (round !== own.summaryRound) return
  if (isEnded) await queueWrite($, own)
  else await settle($, own)
}

// Another agent's turns, from its hook, written into its own block. Its mirror lives in
// the store, so whichever open session reads the next turn carries on from it. Only the
// last two turns of a burst are summed up by the model; the earlier ones just move on what
// the mirror remembers of the conversation.
// Another open session can take a later turn of the same agent session while this one
// waits on the model; whichever wrote second would drop the other's step. So the mirror is
// checked again just before writing, and when it moved, these turns are folded onto it once
// more (the fold skips a reply it has already seen).
// It throws unless the block is on the board, read back, or the turns had nothing to track:
// the inbox files stay until then. `isLastTry`: the model's silence no longer holds the turns
// back, so what can be written without it is.
// A turn older than one already folded in (a file taken again after a later turn of the same
// session got through, its end included) changes nothing: its steps would stand over newer ones.
// A turn older than the latest prompt but newer than the last folded turn brings its finished steps, never its question.
// Completion hashes always refer to the raw owner, before prompt projection.
const agentProjection = async ($: EngineInterface, id: string, raw: ProgressMirror | undefined): Promise<{ mirror: ProgressMirror | undefined; barrier: number }> => {
  const completion = await completedMirror($, `agent:${id}`, raw)
  const receipts = []
  for (const key of await $.store.keys()) {
    if (key.startsWith(`agentPrompt:${id}:`)) receipts.push(await $.store.get(key))
  }
  return { mirror: withAgentPrompts(completion.mirror, receipts, await $.clock.now()), barrier: completion.barrier }
}

const agentMirror = async ($: EngineInterface, id: string): Promise<ProgressMirror | undefined> =>
  (await agentProjection($, id, await $.store.get(`agent:${id}`) as ProgressMirror | undefined)).mirror

// With `answeredLater`, the answers the write proves go into it instead of being settled at once,
// and nothing is polled: the caller takes several runs of turns and does both once, after all of
// them and outside the write queue (#416).
const takeAgentTurns = async ($: EngineInterface, turns: readonly AgentTurn[], attempt = 0, isLastTry = false, questionless: ReadonlySet<AgentTurn> = new Set(), answeredLater?: AgentTurn[]): Promise<AgentTurn[]> => {
  const last = turns.at(-1)
  if (last === undefined) return []
  const at = await $.clock.now()
  const owner = `agent:${last.id}`
  const raw = await $.store.get(owner) as ProgressMirror | undefined
  const completion = await agentProjection($, last.id, raw)
  const stored = completion.mirror
  const seen = JSON.stringify(raw ?? null)
  const completedSeen = JSON.stringify(completion)
  const fresh = emptyMirror(last.id, last.project || (await wordsOf($)).uncategorized, at, last.cwd, last.agent)
  const firstPrompt = promptKey(stored?.firstPrompt || turns.find(one => one.prompt !== '' && !isBoardTurn(one))?.prompt || '')
  let mirror: ProgressMirror = { ...fresh, ...stored, firstPrompt, lastAnswer: answerKey(stored?.lastAnswer ?? ''), resume: last.session }
  const newest = normalizeTurnOrder(stored?.turnOrder) ?? -1
  const promptBarrier = normalizeTurnOrder(stored?.promptOrder) ?? -1
  const barrier = Math.max(stored?.confirmedAt ?? 0, completion.barrier)
  const isAfterLast = (turn: AgentTurn): boolean => (turnOrder(turn) ?? newest) >= newest && (barrier === 0 || (turnOrder(turn) ?? -1) > barrier * 2 + 1)
  const isAfterPrompt = (turn: AgentTurn): boolean => promptBarrier < 0 || (turnOrder(turn) ?? -1) > promptBarrier + 1
  const isNewer = (turn: AgentTurn): boolean => isAfterLast(turn) && isAfterPrompt(turn)
  // A turn written before the person's latest prompt but read after it (#145) still brings its finished
  // work; it may not reopen the question that prompt answered. A turn with no clock stays out.
  const isLate = (turn: AgentTurn): boolean => turnOrder(turn) !== undefined && isAfterLast(turn) && !isAfterPrompt(turn)
  const newer = turns.filter(isNewer)
  const digested = turnsToDigest(turns.map(turn => isBoardTurn(turn) ? { ...turn, event: 'end' as const } : turn.event === 'end' && lastQuestion(turn.answer, true) !== null ? { ...turn, event: 'turn' as const } : turn))
  const boardTurns = new Set<AgentTurn>()
  let hasRestoredQuestion = false
  let hasLateWork = false
  const moved: AgentTurn[] = []
  for (const [index, turn] of turns.entries()) {
    if (!isNewer(turn) && !isLate(turn)) continue
    const before = JSON.stringify(mirror)
    const isLateTurn = isLate(turn)
    try {
      if (turn.event === 'end' && !isLateTurn) {
        mirror = { ...mirror, promptQuestion: null }
        hasRestoredQuestion = false
      }
      if (turn.event !== 'turn' && lastQuestion(turn.answer, true) === null) continue
      let { prompt, answer } = turn
      // Codex's Stop carries the reply but not the request; the session log has both.
      if (!isBoardTurn(turn) && (answer === '' || prompt === '') && isTranscriptPath(turn.transcript) && (digested.has(index) || mirror.firstPrompt === '')) {
        const log = await $.fs.read(turn.transcript).catch(() => '')
        const tail = transcriptTail(typeof log === 'string' ? log : '', ANSWER_KEEP, isTextLog(turn.transcript))
        answer = answer || tail.answer
        prompt = prompt || tail.prompt
      }
      // Known only now for Codex, whose Stop leaves the request out.
      if (isBoardTurn({ ...turn, prompt, answer })) {
        if (isLateTurn) continue
        boardTurns.add(turn)
        const restored = restoreAgentBoardQuestion(mirror, { ...turn, prompt, answer }, at)
        if (restored !== null && !questionless.has(turn)) {
          mirror = restored
          hasRestoredQuestion = true
        }
        continue
      }
      if (mirror.firstPrompt === '' && prompt !== '') mirror = { ...mirror, firstPrompt: promptKey(prompt) }
      if (answer.trim() === '') continue
      const isSettlingReply = !isLateTurn && mirror.replied !== undefined
      if (!isSettlingReply && answerKey(answer) === mirror.lastAnswer) continue
      if (isSettlingReply) mirror = settleChatReply(mirror)
      if (!isLateTurn) {
        mirror = { ...mirror, promptQuestion: null, replied: undefined }
        hasRestoredQuestion = false
      }
      if (isLateTurn) hasLateWork = true
      if (digested.has(index)) {
        // A delayed report can contribute finished work, but cannot settle the
        // pending question that the newer prompt replied to.
        const hasPendingReply = isLateTurn && mirror.replied !== undefined
        if (!hasPendingReply) mirror = answerTurns(mirror)
        const summed = await summarize($, mirror, prompt, answer, isLastTry ? 'keep' : 'retry', isLateTurn || questionless.has(turn))
        if (summed !== null) mirror = hasPendingReply ? applyLateDigest(mirror, summed.digest, summed.now, summed.s) : applyDigest(mirror, summed.digest, summed.now, summed.s)
      }
      mirror = { ...mirror, lastAnswer: answerKey(answer) }
    } finally {
      if (JSON.stringify(mirror) !== before || turn.event === 'end' && !isLateTurn && mirror.state !== (isAllDone(mirror) ? 'done' : 'ended')) moved.push(turn)
    }
  }
  // A board look is not an answer: its question stays waiting (#144). Board-request prompts never
  // come here; takeAgentPrompt skips them.
  const evidence = turns.filter(turn => isNewer(turn) && !boardTurns.has(turn))
  const latest = turns.filter(turn => isNewer(turn) || isLate(turn)).at(-1)
  // Only older turns: the block already says more than they do, and writing it again would
  // bring back one archived since.
  if (mirror.tasks.length === 0 || latest === undefined) {
    rememberAnswered(evidence)
    return newer
  }
  const isReplay = turns.some(turn => boardTurns.has(turn) && turnOrder(turn) === newest)
  if (newer.every(turn => boardTurns.has(turn)) && !hasRestoredQuestion && !isReplay && !hasLateWork) return newer
  const latestWork = turns.filter(turn => isNewer(turn) && !boardTurns.has(turn)).at(-1)
  const state = boardTurns.has(latest) && hasRestoredQuestion ? 'waiting'
    : latestWork === undefined ? mirror.state : isAllDone(mirror) ? 'done' : latestWork.event === 'end' ? 'ended' : 'waiting'
  const promptAt = promptBarrier >= 0 ? Math.min(Math.floor(promptBarrier / 2), at) : -Infinity
  const updated = moved.length === 0 ? Math.min(stored?.updated ?? at, at) : Math.max(...moved.map(turn => Math.min(turn.at ?? at, at)), promptAt)
  mirror = { ...mirror, state, updated, turnOrder: Math.max(newest, ...turns.map(one => turnOrder(one) ?? -1)), board: boardTag(await progressPath($)) }
  const s = await wordsOf($)
  const written = mirror
  let hasMoved = false
  await enqueue(async () => {
    const current = await $.store.get(owner) as ProgressMirror | undefined
    if (JSON.stringify(current ?? null) !== seen || JSON.stringify(await agentProjection($, last.id, current)) !== completedSeen) {
      hasMoved = true
      return
    }
    await $.store.set(owner, written)
    rememberAnswered(evidence)
    const path = await progressPath($)
    const isKept = (check: string): boolean =>
      extractAutoBlock(check, written) === extractAutoBlock(upsertAutoBlock(check, written, s), written)
    const wrote = await rewrite($, path, async before => {
      const current = await $.store.get(owner) as ProgressMirror | undefined
      if (JSON.stringify(current ?? null) !== JSON.stringify(written) || JSON.stringify((await agentProjection($, last.id, current)).mirror ?? null) !== JSON.stringify(written)) {
        hasMoved = true
        return null
      }
      return upsertAutoBlock(before, written, s)
    }, isKept)
    if (hasMoved) return
    // Another session's write can undo it three times over; only a block read back counts.
    if (!isKept(await readText($, path))) {
      if (wrote === null) throw WRITE_RACE
      throw new Error(NOT_KEPT)
    }
    if (answeredLater !== undefined) {
      answeredLater.push(...evidence)
      return
    }
    await pollAnsweredQuestions($, path, undefined, evidence)
    await poll($)
  })
  if (hasMoved) {
    if (attempt >= 2) throw new Error(NOT_KEPT)
    return takeAgentTurns($, turns, attempt + 1, isLastTry, questionless, answeredLater)
  }
  return newer
}

// This queue contains bounded file writes, never model work. Prompt receipts can
// therefore answer a visible question while an older turn is still being summed.
const takeAgentPrompt = async ($: EngineInterface, prompt: AgentTurn): Promise<void> => {
  await enqueue(async () => {
    const stored = await agentMirror($, prompt.id)
    const at = await $.clock.now()
    const answered = answerAgentPrompt(stored, prompt, at)
    if (answered === null) return
    const updated = Math.min(prompt.at ?? at, at)
    const next = { ...answered, updated }
    const path = await progressPath($)
    const s = await wordsOf($)
    let written: string | null = null
    let original: string | undefined
    await rewrite($, path, async before => {
      if (JSON.stringify((await agentMirror($, prompt.id)) ?? null) !== JSON.stringify(stored)) throw new Error('PROMPT_CHANGED')
      const matches = parseProgress(before).flatMap(project => project.tasks).filter(task => task.auto?.session === prompt.id)
      if (matches.length !== 1 || matches[0]?.auto?.agent !== prompt.agent || matches[0]?.auto?.resume !== prompt.session) return null
      const spans = scanBlocks(before.split(/\r?\n/)).filter(span => span.session === prompt.id)
      if (spans.length !== 1 || !spans[0]?.isClosed) return null
      const block = extractAutoBlock(before, prompt.id, prompt.agent, prompt.session)
      if (block === null) return null
      if (original !== undefined && block !== original) return null
      original = block
      written = extractAutoBlock(upsertAutoBlock(before, next, s), prompt.id, prompt.agent, prompt.session)
      return upsertAutoBlock(before, next, s)
    }, check => extractAutoBlock(check, prompt.id, prompt.agent, prompt.session) === written)
    if (written === null) return
    if (extractAutoBlock(await readText($, path), prompt.id, prompt.agent, prompt.session) !== written) throw new Error(NOT_KEPT)
    // No owner-key write: a later owner may advance while this await is pending.
    // Every receipt has its own key, so simultaneous prompts do not erase barriers.
    const key = `agentPrompt:${prompt.id}:${next.promptOrder}:${updated}`
    const receipt = { id: prompt.id, agent: prompt.agent, session: prompt.session, at: prompt.at, updated, ...(prompt.turnKey === undefined ? {} : { turnKey: prompt.turnKey }) }
    await $.store.set(key, receipt)
    // A successful call alone does not prove persistence. Keep the claimed input
    // until this immutable barrier can be read back with the same binding/time.
    if (JSON.stringify(await $.store.get(key)) !== JSON.stringify(receipt)) throw new Error('PROMPT_RECEIPT_NOT_KEPT')
    await poll($)
  })
}

// `/progress connect`: the reporter script beside progress.md, and a hook for it in every
// agent installed here. Its AGENTS.md-style section goes, so its work does not show twice.
// `remove` takes all of it back out. Files that are not JSON are named and left alone.
// `auto` is the same connect run at a session's start: it counts only the agents it newly
// hooked in, and says nothing of a config it cannot read, so an unchanged machine hears
// nothing.
type ConnectMode = 'connect' | 'remove' | 'auto' | 'status' | 'language' | 'ack'
type ConnectResult = { text: string; lines: string[]; done: string[]; problems: SetupProblem[] }
type ConnectReply = { state: ConnectState; result: ConnectResult | null; request: LegacyConnectRequest }
const setupFailures = new Set<string>()
let backgroundConnect: Promise<void> | null = null

const workerProblem = (error: unknown): string => /\b(?:E[A-Z]{2,15}|[A-Z]{3,}_[A-Z_]+)\b/.exec(messageOf(error))?.[0] ?? 'SETUP_FAILED'
const workerFailure = (s: Strings, problem: string): string => {
  const code = recoveryUnreadableCode(problem)
  return code === undefined ? s.connectWorkerFailed(problem) : s.connectRecoveryUnreadable(code)
}

const connectAgents = async ($: EngineInterface, mode: ConnectMode, options: PluginOptions, change: Partial<LegacyConnectRequest> = {}, previous?: LegacyConnectRequest): Promise<ConnectReply> => {
  const s = await wordsOf($)
  let request = previous
  if (request === undefined) {
    const path = await progressPath($)
    const sep = sepOf(path)
    const home = ((await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME')) ?? '').replace(/[\\/]+$/, '')
    const dirs: NonNullable<LegacyConnectRequest['dirs']> = {
      codex: ((await $.env.get('CODEX_HOME')) ?? '').replace(/[\\/]+$/, '') || [home, '.codex'].join(sep),
      grok: ((await $.env.get('GROK_HOME')) ?? '').replace(/[\\/]+$/, '') || [home, '.grok'].join(sep),
      hermes: ((await $.env.get('HERMES_HOME')) ?? '').replace(/[\\/]+$/, '') || [home, '.hermes'].join(sep),
      openclaw: ((await $.env.get('OPENCLAW_STATE_DIR')) ?? '').replace(/[\\/]+$/, '') || [home, '.openclaw'].join(sep),
    }
    const config = ((await $.env.get('XDG_CONFIG_HOME')) ?? '').replace(/[\\/]+$/, '') || [home, '.config'].join(sep)
    dirs.opencode = ((await $.env.get('OPENCODE_CONFIG_DIR')) ?? '').replace(/[\\/]+$/, '') || [config, 'opencode'].join(sep)
    const node = await nodeVersion($)
    if (node === null) throw new Error('NODE_REQUIRED')
    if (!isNodeSupported(node)) throw new Error('NODE_UNSUPPORTED')
    let openclawVersion: string | undefined
    if ((mode === 'auto' || mode === 'connect') && await $.fs.exists(dirs.openclaw!)) {
      const savedBy = openclawSavedBy(await readText($, [dirs.openclaw!, 'openclaw.json'].join(sep)).catch(() => ''))
      if (savedBy === null || openclawTooOld(savedBy) !== null) {
        const argv = await isWindows($, path) ? ['cmd', '/c', 'openclaw', '--version'] : ['openclaw', '--version']
        const ran = await $.process.run(argv, { timeoutMs: 10000 }).catch(() => null)
        openclawVersion = ran !== null && ran.exitCode === 0 ? openclawPrinted(ran.stdout) ?? undefined : undefined
      }
    }
    const owned: Record<string, string> = {}
    for (const key of await $.store.keys()) {
      if (!key.startsWith('generated:')) continue
      const value = await $.store.get(key)
      if (typeof value === 'string') owned[key.slice('generated:'.length)] = sha256(value)
    }
    // Hashing the copies (one is the whole board script) is the longest part of this.
    await breathe($)
    const notified = await $.store.get('setupNotified')
    const boardLang = chosenLang(options.language, await $.store.get('lang')) ?? langOf(await $.store.get('boardLang')) ?? undefined
    const setup = setupSeed(await $.store.get('setupState'))
    const preference = mode === 'connect' ? chosenLang(options.language, await $.store.get('lang')) : mode === 'auto' ? langOf(options.language) : null
    request = { mode, home, progress: path, lang: s.lang, node, dirs, ...(preference === null ? {} : { boardLang: preference }), ...(openclawVersion === undefined ? {} : { openclawVersion }), seed: { ...(setup === undefined ? {} : { setup }), owned, disabled: (await $.store.get('autoConnectOff')) === true, notified: Array.isArray(notified) ? notified.filter((key): key is string => typeof key === 'string') : [], ...(boardLang === undefined ? {} : { boardLang }) } }
  }
  request = { ...request, ...change, mode, lang: s.lang }
  const argument = workerRequest(request)
  if (argument === null) throw new Error('INVALID_WORKER_REQUEST')
  const digest = boardDigest()
  const created = await $.process.run(['node', '-e', CONNECT_BOOTSTRAP, digest], { timeoutMs: 10000 })
  if (created.exitCode !== 0 || created.isStdoutTruncated) throw new Error(workerProblem(created.stderr))
  const stage = workerStage(JSON.parse(created.stdout), digest)
  if (stage === null) throw new Error('INVALID_WORKER_STAGE')
  await $.fs.write(stage.file, BOARD_SCRIPT)
  if (sha256(await readText($, stage.file)) !== digest) throw new Error('WORKER_DIGEST_CHANGED')
  const completed = await $.process.run(['node', '--input-type=module', '-e', CONNECT_EXECUTE, digest, JSON.stringify(stage), argument], { timeoutMs: 10000 })
  if (completed.exitCode !== 0 || completed.isStdoutTruncated) throw new Error(workerProblem(completed.stderr + completed.stdout))
  const reply = JSON.parse(completed.stdout) as Partial<ConnectReply>
  const state = reply.state
  const result = reply.result
  if (state === undefined || state.version !== 1 || !Number.isSafeInteger(state.revision) || state.revision < 0 || typeof state.disabled !== 'boolean' || !Array.isArray(state.notified) || state.notified.some(key => typeof key !== 'string') || state.setup !== undefined && !isSetupState(state.setup) || result === undefined || result !== null && (typeof result.text !== 'string' || !Array.isArray(result.lines) || result.lines.some(line => typeof line !== 'string') || !Array.isArray(result.done) || result.done.some(line => typeof line !== 'string') || !isSetupState({ agents: [], problems: result.problems, node: null }))) throw new Error('INVALID_WORKER_REPLY')
  return { state, result, request }
}

// The board script never changes while the module is loaded: hashed once, not at every connect.
let boardHash: string | null = null
const boardDigest = (): string => (boardHash ??= sha256(BOARD_SCRIPT))

const nodeVersion = async ($: EngineInterface): Promise<string | null> => {
  const ran = await $.process.run(['node', '--version'], { timeoutMs: 10000 }).catch(() => null)
  return ran !== null && ran.exitCode === 0 ? nodeVersionOf(ran.stdout) : null
}

const connectRecord = async ($: EngineInterface): Promise<Partial<ConnectState> | null> => {
  const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME')) ?? ''
  try {
    const state = JSON.parse(await readText($, connectRecordPath(home))) as Partial<ConnectState> | null
    return state?.version === 1 ? state : null
  } catch {
    // An unreadable record cannot authorize automatic connect.
    return null
  }
}

const ownConnectConfig = async ($: EngineInterface): Promise<boolean> => {
  const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME')) ?? ''
  const config = (await $.env.get('CLAUDE_CONFIG_DIR')) ?? ''
  return hasOwnConnectData(home, config, `${home}/.claude/progress.md`, await isWindows($, home))
}

const ownConnectData = async ($: EngineInterface): Promise<boolean> => {
  const path = await progressPath($)
  const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME')) ?? ''
  const config = (await $.env.get('CLAUDE_CONFIG_DIR')) ?? ''
  const isWin = await isWindows($, path)
  if (!hasOwnConnectData(home, config, path, isWin)) return false
  // A synced progress file becomes this machine's board only after a manual connect.
  const state = await connectRecord($)
  const connectedProgress = typeof state?.connectedProgress === 'string' ? state.connectedProgress : undefined
  return hasOwnConnectData(home, config, path, isWin, connectedProgress)
}

const autoConnect = async ($: EngineInterface, options: PluginOptions): Promise<void> => {
  if (options.autoConnect === false || await ownConnectData($)) {
    if (options.autoConnect !== false && await $.store.get('autoConnectOff') !== true && (await connectRecord($))?.disabled !== true) {
      if (!await ownConnectConfig($)) {
        const s = await wordsOf($)
        await update($, answer, () => ({ question: s.connectAttention, text: s.setupProgressAutoOff, isAsking: false }))
      }
    }
    return
  }
  const reply = await connectAgents($, 'auto', options)
  setupFailures.clear()
  if (reply.result === null) return
  const { lines, done, problems } = reply.result
  const known = new Set(reply.state.notified)
  // Codex runs changed hooks only after a new approval, so an approval already told is due again when this pass wrote them.
  if (done.includes('Codex')) known.delete('codex:approval')
  const fresh = problems.filter(problem => !known.has(problem.key))
  if (done.length === 0 && fresh.length === 0) {
    await connectAgents($, 'ack', options, { acknowledgement: { revision: reply.state.revision, keys: problems.map(problem => problem.key) } }, reply.request)
    return
  }
  const s = await wordsOf($)
  const title = fresh.length > 0 ? s.connectAttention : s.autoConnectTitle
  const text = [...(done.length > 0 ? lines : []), ...fresh.map(problem => setupProblemText(problem, s)), ...(fresh.length > 0 ? [s.setupStatusHint] : [])].join('\n')
  await update($, answer, () => ({ question: title, text, isAsking: false }))
  await $.ui.notify(fresh.length > 0 ? text : s.autoConnected(done.join(s.listSep)), { title }).catch(() => undefined)
  await connectAgents($, 'ack', options, { acknowledgement: { revision: reply.state.revision, keys: problems.map(problem => problem.key) } }, reply.request)
}

const startAutoConnect = ($: EngineInterface, options: PluginOptions): void => {
  if (backgroundConnect !== null) return
  backgroundConnect = autoConnect($, options).catch(async error => {
    const reason = workerProblem(error)
    if (setupFailures.has(reason)) return
    setupFailures.add(reason)
    const s = await wordsOf($)
    const text = workerFailure(s, reason)
    await update($, answer, () => ({ question: s.connectAttention, text, isAsking: false }))
    await $.ui.notify(text, { title: s.connectAttention }).catch(() => undefined)
  }).finally(() => { backgroundConnect = null })
  backgroundConnect.catch(() => undefined)
}

// New files in the inbox, each taken by one open session: it renames the file to a name of
// its own, which only one rename can do, and reads what it renamed. The file is deleted only
// once its turn is on the board, read back, or held nothing to track. A turn the board or the
// model could not take leaves its file taken, and a later look takes it again (claimAction);
// why it failed is in the store's `inboxFailed`. The inbox is let go of before the model is
// asked, so a slow answer never stops the next look. The reporter script clears files older
// than two days that no session took.
type Taken = { path: string; name: string; attempt: number; turn: AgentTurn | null | undefined; body?: string; error?: string }

// A delivered turn needs cleanup, not another summary or a notice to the person.
const removeInboxFiles = async ($: EngineInterface, files: readonly Pick<Taken, 'path' | 'name'>[], isWin: boolean, listed?: ReadonlySet<string>): Promise<void> => {
  if (files.length === 0 && listed === undefined) return
  const isRemoved = await removeFiles($, files.map(one => one.path), isWin)
  try {
    await enqueue(async () => {
      const failed = await readInboxRecord($, 'inboxDeleteFailed')
      const before = { ...failed }
      const at = await $.clock.now()
      if (listed !== undefined) for (const name of Object.keys(failed)) if (!listed.has(name)) delete failed[name]
      for (const name of new Set(files.map(one => one.name))) {
        let isPresent = false
        for (const one of files.filter(one => one.name === name)) if (await $.fs.exists(one.path)) isPresent = true
        if (!isPresent) delete failed[name]
        else if (!isRemoved) failed[name] = `${Number(failed[name]?.split(':')[0] ?? 0) + 1}:${at}:INBOX_DELETE_FAILED`
      }
      const kept = keepInboxFailed(failed)
      if (Object.keys(before).length !== Object.keys(kept).length || Object.entries(kept).some(([name, note]) => before[name] !== note)) await writeInboxRecord($, 'inboxDeleteFailed', kept)
    })
  } catch {
    // Delivered claims retry deletion at every look, even when diagnostics cannot be saved.
  }
}

const inboxFailure = (error: unknown): string => /\b(?:E[A-Z]{2,15}|[A-Z]{3,}_[A-Z_]+)\b/.exec(messageOf(error))?.[0] ?? 'INBOX_FAILED'

// A claim can expire while its job is still waiting to start.
const wasInboxTried = (note: string | undefined, attempt: number): boolean => {
  const [count, , ...why] = note?.split(':') ?? []
  return /^-?\d+$/.test(count ?? '') && Number(count) >= attempt && why.join(':') !== 'INBOX_RETAKEN'
}

const isUntriedHold = (note: string | undefined): boolean =>
  /^-?\d+:-?\d+:MAX_TRIES$/.test(note ?? '') && Number(note?.split(':')[0]) <= MAX_TRIES

// Keep recovery evidence while reserving room for current tries and failures.
const keepInboxFailures = (failed: Readonly<Record<string, string>>): Record<string, string> => {
  const isHeld = (note: string): boolean => isUntriedHold(note) || isQuestionHold(note)
  const held = keepInboxFailed(Object.fromEntries(Object.entries(failed).filter(([, note]) => isHeld(note))), 200)
  return { ...held, ...keepInboxFailed(Object.fromEntries(Object.entries(failed).filter(([, note]) => !isHeld(note))), 250 - Object.keys(held).length) }
}
const inboxNotice = async ($: EngineInterface, path: string, reason: string): Promise<void> => {
  const s = await wordsOf($)
  const text = s.inboxHeld(path, reason)
  if (inboxNoticesShown.has(text)) return
  inboxNoticesShown.add(text)
  await update($, answer, () => ({ question: s.inboxTitle, text, isAsking: false }))
  await notify($, text, s.inboxTitle)
}

// A broken payload is evidence for fixing the reporter, not an empty turn. Keep
// it under .failed without replacing an earlier retained payload of that name: a later one
// takes the next free name (.failed.1, .failed.2, ...). One that cannot be read is still
// moved aside, so it is not tried again at every look; only its move is checked.
const quarantineInbox = async ($: EngineInterface, from: string, to: string, reason: string, isWin: boolean): Promise<void> => {
  let target = to
  for (let n = 1; await $.fs.exists(target); n += 1) {
    if (n > 99) throw new Error('QUARANTINE_EXISTS')
    target = `${to}.${n}`
  }
  const body = await $.fs.read(from).catch(() => undefined)
  // The sweep keeps the file a week from now, not from its own time (#373). The time is written
  // before the move, so a sweep that finds the file at once already has it; a move that fails
  // leaves a time for a name that is not there, which the next sweep lets go.
  const name = target.replace(/^.*[\\/]/, '')
  const at = await $.clock.now()
  await saveSetAside($, record => ({ ...record, [name]: at })).catch(() => undefined)
  const argv = isWin
    ? ['powershell', '-NoProfile', '-Command', `Move-Item -LiteralPath ${psQuote(from)} -Destination ${psQuote(target)} -ErrorAction Stop`]
    : ['mv', '-n', from, target]
  const ran = await $.process.run(argv, { timeoutMs: 10000 })
  if (ran.exitCode !== 0 || await $.fs.exists(from) || !(await $.fs.exists(target)) || (body !== undefined && await $.fs.read(target) !== body)) throw new Error('QUARANTINE_NOT_VERIFIED')
  await inboxNotice($, target, reason)
}

const pendingQuestionsProblem = async ($: EngineInterface, hasProblem: boolean): Promise<void> => {
  if (await read($, hasPendingQuestionsProblem) !== hasProblem) await update($, hasPendingQuestionsProblem, () => hasProblem)
}

// Keep only the ledger's source preview, never the original inbox payload. Each source has its
// own store key so another session can recover it without replacing this session's pending list.
// What it gives back are the turns of `captured` it could not keep: their preview did not save,
// so they were left out of the pass, and the runs they came in are tried again.
const keepInboxQuestions = async ($: EngineInterface, captured: readonly PendingTurn[], isRestoring: boolean): Promise<PendingTurn[]> => {
  const path = await progressPath($)
  const prefix = `pendingInboxQuestion:${sha256(path)}:`
  const own = new Set(captured.map(turn => `${prefix}${sha256(JSON.stringify([turn.id, turn.sourceRevisions]))}`))
  for (const turn of captured) pendingInboxQuestions.set(`${prefix}${sha256(JSON.stringify([turn.id, turn.sourceRevisions]))}`, turn)
  return enqueue(async (): Promise<PendingTurn[]> => {
    let hasCleanupProblem = false
    const discard = async (key: string): Promise<void> => {
      let isRemoved = false
      try {
        await $.store.delete(key)
        isRemoved = await $.store.get(key) == null
      } catch {
        // A saved question can retry cleanup without holding its processed turn.
      }
      pendingInboxQuestions.delete(key)
      if (isRemoved) droppingInboxQuestions.delete(key)
      else {
        droppingInboxQuestions.add(key)
        hasCleanupProblem = true
      }
    }
    for (const key of [...droppingInboxQuestions]) {
      if (key.startsWith(prefix)) await discard(key)
    }
    let hasRestoreProblem = false
    if (isRestoring || !hasRestoredInboxQuestions) {
      const keys = await $.store.keys().catch(() => { hasRestoreProblem = true; return [] as string[] })
      for (const key of keys) {
        if (!key.startsWith(prefix) || droppingInboxQuestions.has(key)) continue
        const value = await $.store.get(key).catch(() => { hasRestoreProblem = true; return undefined })
        if (value === undefined || value === null) continue
        if (typeof value !== 'object' || !('isQuestion' in value) || value.isQuestion !== true || !('id' in value) || typeof value.id !== 'string' || !('text' in value) || typeof value.text !== 'string' || !('agent' in value) || typeof value.agent !== 'string' || !('project' in value) || typeof value.project !== 'string' || !('at' in value) || typeof value.at !== 'number' || !Number.isFinite(value.at) || value.at < 0 || 'sourceAt' in value && (typeof value.sourceAt !== 'number' || !Number.isFinite(value.sourceAt) || value.sourceAt < 0) || ['sources', 'sourceRevisions'].some(field => field in value && (!Array.isArray((value as Record<string, unknown>)[field]) || ((value as Record<string, unknown>)[field] as unknown[]).some(one => typeof one !== 'string')))) {
          await discard(key)
          continue
        }
        if (!pendingInboxQuestions.has(key)) pendingInboxQuestions.set(key, value as PendingTurn)
      }
      hasRestoredInboxQuestions = !hasRestoreProblem
    }
    const at = await $.clock.now()
    let pending = [...pendingInboxQuestions].filter(([key]) => key.startsWith(prefix)).sort((a, b) => b[1].at - a[1].at)
    for (const [index, [key, turn]] of pending.entries()) {
      if (at - turn.at > 3 * DAY || index >= 50) await discard(key)
    }
    pending = pending.filter(([key]) => pendingInboxQuestions.has(key))
    // An older failed save cannot hold the turn files this drain owns. A turn of its own whose
    // preview did not save is left out of the pass, and holds back only the run it came in, not
    // the other runs of the look (#416).
    const unkept = new Set<string>()
    const unsaved = new Map<string, PendingTurn>()
    for (const [key, turn] of pending) {
      const isKept = await $.store.get(key).then(value => JSON.stringify(value) === JSON.stringify(turn)).catch(() => false)
        || await $.store.set(key, turn).then(async () => JSON.stringify(await $.store.get(key)) === JSON.stringify(turn)).catch(() => false)
      if (isKept) continue
      if (own.has(key)) unsaved.set(key, turn)
      else unkept.add(key)
    }
    const lost = [...unsaved.values()]
    if (unsaved.size > 0) {
      for (const key of unsaved.keys()) pendingInboxQuestions.delete(key)
      await pendingQuestionsProblem($, true)
    }
    pending = pending.filter(([key]) => !unkept.has(key) && !unsaved.has(key))
    if (pending.length === 0) {
      await pendingQuestionsProblem($, hasCleanupProblem || hasRestoreProblem || unkept.size > 0 || unsaved.size > 0)
      return lost
    }
    // Taken before the read: a poll that sees a change while it is under way must not mark this
    // older text as the one the held turns were checked against.
    const changedAt = progressChangedAt
    const text = await readText($, path).catch(() => null)
    const isCutSettled = changedAt !== null && at - changedAt >= CUT_SETTLE_MS
    if (text === null || !isQuestionSnapshot(text, isCutSettled)) {
      await pendingQuestionsProblem($, true)
      return lost
    }
    const projects = parseProgress(text)
    // A cut-off block cannot answer a saved turn or give the ledger its question yet. Keep that
    // turn until progress.md changes, without reading the same cut-off block on every idle poll.
    const frozen = cutOffScopes(projects, cutOffSpans(text, isCutSettled))
    heldInboxQuestions.clear()
    heldInboxQuestionsAt = changedAt
    for (const [key, turn] of pending) if (turn.id !== undefined && frozen.has(questionScope(turn.project, turn.agent, turn.id))) heldInboxQuestions.add(key)
    pending = pending.filter(([key]) => !heldInboxQuestions.has(key))
    for (const [key, turn] of pending) {
      const words = questionWords(turn.text)
      const steps = projects.filter(project => project.name === turn.project).flatMap(project => project.tasks).filter(task => task.auto?.session === turn.id && task.auto.agent === turn.agent).flatMap(task => task.steps).filter(step => questionWords(step.text) === words || questionWords(step.text).endsWith(` — ${words}`))
      if (steps.length > 0 && !steps.some(step => step.status === 'waiting')) await discard(key)
    }
    pending = pending.filter(([key]) => pendingInboxQuestions.has(key))
    // A record created here is settled by the next pollAnsweredQuestions pass, which carries the
    // remembered answers.
    if (pending.length > 0 && !(await pollQuestions($, path, projects, false, pending.map(([, turn]) => turn)))) {
      await pendingQuestionsProblem($, true)
      return lost
    }
    let hasUnrecorded = false
    if (pending.length > 0) {
      // The pass can see a block cut off after our read and succeed without recording its turn.
      const ledger = await read($, questionLedger)
      for (const [key, turn] of pending) {
        // A turn the pass never records (not a question, or no session) goes as before. Only this
        // turn's own evidence counts: an earlier ask of the same words by the same session, answered
        // long ago, is not a record of this one.
        if (isTurnRecorded(ledger, turn)) await discard(key)
        else {
          hasUnrecorded = true
          // Held like a cut-off block's turn: tried again once progress.md changes, not on every
          // idle poll, so a turn no pass can record does not run a pass every 2 seconds.
          heldInboxQuestions.add(key)
        }
      }
    }
    await pendingQuestionsProblem($, hasUnrecorded || hasCleanupProblem || hasRestoreProblem || unkept.size > 0 || unsaved.size > 0)
    return lost
  })
}

const retainInboxQuestions = async ($: EngineInterface, captured: readonly PendingTurn[] = [], isRestoring = false): Promise<PendingTurn[]> => {
  if (captured.length === 0 && !isRestoring && questionsRunning !== null) return []
  if (captured.length === 0 && (pendingQuestionRetry !== null || !isRestoring && hasRestoredInboxQuestions && pendingInboxQuestions.size === 0 && droppingInboxQuestions.size === 0)) return []
  if (captured.length === 0 && !isRestoring && hasRestoredInboxQuestions && droppingInboxQuestions.size === 0 && progressChangedAt === heldInboxQuestionsAt && [...pendingInboxQuestions.keys()].every(key => heldInboxQuestions.has(key))) return []
  const job = keepInboxQuestions($, captured, isRestoring)
  if (captured.length > 0) return job
  pendingQuestionRetry = job
  try {
    return await job
  } finally {
    pendingQuestionRetry = null
  }
}

const drainInbox = async ($: EngineInterface): Promise<void> => {
  if (isDraining) return
  isDraining = true
  const taken: Taken[] = []
  let isWin = false
  let at = 0
  try {
    const path = await progressPath($)
    const dir = inboxPath(path)
    isWin = await isWindows($, path)
    const sep = sepOf(dir)
    const stored = await $.store.get('inboxDone')
    if (stored !== undefined && stored !== null && (typeof stored !== 'object' || Array.isArray(stored) || Object.values(stored).some(stamp => typeof stamp !== 'string'))) throw new Error('INVALID_INBOX_RECORD')
    const hasRecord = stored !== null && typeof stored === 'object'
    // A store with no record of the inbox (the first run, or the store of the plugin's
    // earlier name left behind) counts what is there now as read, so an upgrade does not
    // sum up two days of turns again.
    if (!hasRecord && !hasInboxRecord) {
      const names = (await $.fs.list(dir).catch(() => []))
        .filter(entry => entry.kind === 'file' && isInboxFile(entry.name))
        .map(entry => entry.name)
      const now = await $.clock.now()
      const stamp = `${(await mineOf($))?.sessionId.slice(0, 8) ?? '-'}:${now}`
      await $.store.set('inboxDone', keepInboxDone(Object.fromEntries(names.map(name => [name, stamp])), now))
      hasInboxRecord = true
      return
    }
    hasInboxRecord = true
    // A file landing in the folder moves its modified time; nothing to read until it does.
    // On a file system that keeps whole seconds, a file can land in the same second as the
    // last listing: the folder is listed again while its time is that fresh.
    const stat = await $.fs.stat(dir).catch(() => undefined)
    if (stat === undefined) return
    // A file left taken changes nothing in the folder, so it is listed once a minute anyway.
    const now = await $.clock.now()
    if (stat.mtimeMs === inboxSeen && now - stat.mtimeMs > 2000 && now - inboxListed < 60 * 1000) return
    inboxSeen = stat.mtimeMs
    inboxListed = now
    let isListed = true
    const entries = await $.fs.list(dir).catch(() => {
      isListed = false
      return []
    })
    const done = hasRecord ? (stored as Record<string, string>) : {}
    at = await $.clock.now()
    const session = (await mineOf($))?.sessionId.slice(0, 8) ?? '-'
    const notes = await enqueue(async () => {
      const failed = await readInboxRecord($, 'inboxFailed')
      if (isListed) {
        const names = new Set(entries.filter(entry => entry.kind === 'file').map(entry => setAsideOf(entry.name) ?? readClaim(entry.name)?.name ?? entry.name))
        for (const name of inboxHoldMissing.keys()) {
          if (names.has(name) || !isUntriedHold(failed[name]) && !isQuestionHold(failed[name])) inboxHoldMissing.delete(name)
        }
        // A rename can hide a file from one listing; confirm its absence on a later look.
        const kept = Object.fromEntries(Object.entries(failed).filter(([name, note]) => {
          if (!isUntriedHold(note) && !isQuestionHold(note) || names.has(name)) return true
          const missingAt = inboxHoldMissing.get(name)
          if (missingAt !== undefined && now > missingAt) return false
          inboxHoldMissing.set(name, now)
          return true
        }))
        if (Object.keys(kept).length !== Object.keys(failed).length) await writeInboxRecord($, 'inboxFailed', kept)
        for (const name of inboxHoldMissing.keys()) if (kept[name] === undefined) inboxHoldMissing.delete(name)
        return kept
      }
      return failed
    })
    // Files left taken. One whose turn reached the board, and only its delete failed, goes
    // now; one whose session closed half-way, or whose turn failed, is taken again once its
    // time is up, or set aside after its last try.
    const delivered: Array<Pick<Taken, 'path' | 'name'>> = []
    for (const entry of entries) {
      const claim = entry.kind === 'file' ? readClaim(entry.name) : null
      if (claim === null) continue
      const from = `${dir}${sep}${entry.name}`
      if (done[claim.name] !== undefined) {
        delivered.push({ path: from, name: claim.name })
        continue
      }
      if (inboxQueued.has(from)) continue
      const action = claimAction(claim, entry.mtimeMs, at)
      if (action === 'leave') continue
      const isTried = wasInboxTried(notes[claim.name], claim.attempt)
      if (action === 'setAside' && isTried) {
        const target = claim.attempt > MAX_TRIES ? retakenFailedName(claim.name) : failedName(claim.name)
        try {
          await recordInbox($, [], { [claim.name]: notes[claim.name] ?? `${claim.attempt}:${at}:MAX_TRIES` }, at)
          await quarantineInbox($, from, `${dir}${sep}${target}`, 'MAX_TRIES', isWin)
        } catch (error) {
          await inboxNotice($, await $.fs.exists(from) ? from : `${dir}${sep}${target}`, inboxFailure(error))
        }
        continue
      }
      if (inboxQueued.size >= QUEUE_MAX) continue
      const attempt = claim.attempt + (isTried ? 1 : 0)
      const to = `${dir}${sep}${takenName(claim.name, session, at, attempt)}`
      if (await moveFile($, from, to, isWin)) {
        inboxQueued.add(to)
        taken.push({ path: to, name: claim.name, attempt, turn: undefined })
      }
    }
    await removeInboxFiles($, delivered, isWin, isListed ? new Set(entries.map(entry => readClaim(entry.name)?.name ?? entry.name)) : undefined)
    const fresh = entries
      .filter(entry => entry.kind === 'file' && isInboxFile(entry.name) && done[entry.name] === undefined)
      .map(entry => entry.name)
      .sort(inboxOrder)
      .slice(0, Math.max(0, QUEUE_MAX - inboxQueued.size))
    for (const name of fresh) {
      const to = `${dir}${sep}${takenName(name, session, at)}`
      if (await moveFile($, `${dir}${sep}${name}`, to, isWin)) {
        inboxQueued.add(to)
        taken.push({ path: to, name, attempt: 1, turn: undefined })
      }
    }
    // Old question holds and exhausted queues get one last try after upgrading.
    // Fresh turns keep their slots, and held turns use only those left over.
    // Oldest first, as fresh turns are: a listing puts every end before every turn, and a newer
    // turn taken first would leave a session's older held turns changing nothing.
    const setAside = entries.filter(entry => entry.kind === 'file' && setAsideOf(entry.name) !== null)
      .sort((a, b) => inboxOrder(setAsideOf(a.name)!, setAsideOf(b.name)!))
    const heldNames = new Set(setAside.map(entry => setAsideOf(entry.name)!))
    if (isListed) for (const name of inboxRetakeRefused.keys()) if (!heldNames.has(name)) inboxRetakeRefused.delete(name)
    if (setAside.length > 0) {
      try {
        const failed = await readInboxRecord($, 'inboxFailed')
        let retakes = entries.filter(entry => entry.kind === 'file' && readClaim(entry.name)?.attempt === RETAKE_TRY).length
        for (const entry of setAside) {
          if (inboxQueued.size >= QUEUE_MAX || retakes >= RETAKE_PER_LOOK) break
          const name = setAsideOf(entry.name)!
          if (done[name] !== undefined || !isQuestionHold(failed[name]) && !isUntriedHold(failed[name])) continue
          const refusedAt = inboxRetakeRefused.get(name)
          if (refusedAt !== undefined && at - refusedAt < CLAIM_MS) continue
          const from = `${dir}${sep}${entry.name}`
          try {
            const to = `${dir}${sep}${takenName(name, session, at, RETAKE_TRY)}`
            if (!(await moveFile($, from, to, isWin)) && !(await $.fs.exists(to))) {
              // A timed-out move may have landed; a missing source belongs to another session.
              if (!(await $.fs.exists(from))) {
                inboxRetakeRefused.delete(name)
                continue
              }
              inboxRetakeRefused.set(name, at)
              throw new Error('INBOX_RETAKE_MOVE_FAILED')
            }
            inboxRetakeRefused.delete(name)
            inboxQueued.add(to)
            taken.push({ path: to, name, attempt: RETAKE_TRY, turn: undefined })
            retakes += 1
          } catch (error) {
            await inboxNotice($, from, inboxFailure(error))
          }
        }
        // A crash between a move above and this note, then a 0.23.x session putting the claim back, allows one more retake.
        // Older sessions preserve this note when they put an attempt-nine claim back as held.
        const notes = Object.fromEntries(taken.filter(one => one.attempt === RETAKE_TRY).map(one => [one.name, `${RETAKE_TRY}:${at}:INBOX_RETAKEN`]))
        await recordInbox($, [], notes, at)
      } catch (error) {
        await inboxNotice($, dir, inboxFailure(error))
      }
    }
    // Read at once, before the model may keep the turn waiting. A file that cannot be read
    // now stays taken for a later look; malformed JSON or a missing session is
    // retained for inspection, and must not stop later valid inputs in the loop.
    for (const one of taken) {
      const body = await $.fs.read(one.path).catch(async error => {
        one.error = inboxFailure(error)
        await inboxNotice($, one.path, one.error)
        return undefined
      })
      if (typeof body !== 'string') {
        if (one.error === undefined) {
          one.error = 'INVALID_INPUT'
          await inboxNotice($, one.path, one.error)
        }
        continue
      }
      one.body = body
      try {
        one.turn = readTurn(one.name, body)
      } catch {
        one.turn = null
      }
    }
  } catch (error) {
    for (const one of taken) inboxQueued.delete(one.path)
    await inboxNotice($, inboxPath(await progressPath($)), inboxFailure(error))
    throw error
  } finally {
    isDraining = false
  }
  if (taken.length === 0) return
  // Prompt intake bypasses the digest promise, which may be waiting on a model.
  const prompts = taken.filter(one => one.turn?.event === 'prompt')
  if (prompts.length > 0) {
    try {
      const settled: Taken[] = []
      const failed: Record<string, string> = {}
      for (const one of prompts.sort((a, b) => inboxOrder(a.name, b.name))) {
        try {
          if (one.turn === null || one.turn === undefined || !(await $.fs.exists(one.path))) continue
          await takeAgentPrompt($, one.turn)
          settled.push(one)
        } catch (error) {
          const reason = inboxFailure(error)
          failed[one.name] = `${one.attempt}:${at}:${reason}`
          await inboxNotice($, one.path, reason)
        }
      }
      await recordInbox($, settled.map(one => one.name), failed, at)
      await removeInboxFiles($, settled, isWin)
    } catch (error) {
      for (const one of taken) inboxQueued.delete(one.path)
      throw error
    } finally {
      for (const one of prompts) inboxQueued.delete(one.path)
    }
  }
  const regular = taken.filter(one => one.turn?.event !== 'prompt')
  if (regular.length === 0) return
  const job = digests.then(async () => {
    const invalid = regular.filter(one => one.turn === null)
    const settled: Taken[] = []
    const failed: Record<string, string> = Object.fromEntries([
      ...invalid.map(one => [one.name, `${one.attempt}:${at}:INVALID_INPUT`]),
      ...regular.filter(one => one.error !== undefined).map(one => [one.name, `${one.attempt}:${at}:${one.error}`]),
    ])
    // The answers and questions of every run, settled and kept once after the loop (#416).
    const answeredLater: AgentTurn[] = []
    const asking: Array<{ group: Taken[]; questions: PendingTurn[] }> = []
    const bySession = new Map<string, Taken[]>()
    for (const one of [...regular].sort((a, b) => inboxOrder(a.name, b.name))) {
      if (one.turn === null || one.turn === undefined) continue
      bySession.set(one.turn.id, [...(bySession.get(one.turn.id) ?? []), one])
    }
    for (const all of bySession.values()) {
      // A different session may have taken the file while this job waited.
      const present: Taken[] = []
      for (const one of all) {
        try {
          if (await $.fs.exists(one.path)) present.push(one)
        } catch (error) {
          const reason = inboxFailure(error)
          failed[one.name] = `${one.attempt}:${at}:${reason}`
          await inboxNotice($, one.path, reason)
        }
      }
      // A held turn's retake is its last try, a fresh turn beside it is not: each run of retakes
      // or of other turns is taken on its own, oldest first. A run that fails holds back newer ones,
      // unless a retake is among them: holding that back would use up its last try.
      const runs: Taken[][] = []
      for (const one of present) {
        const run = runs.at(-1)
        if (run !== undefined && (run[0]!.attempt > MAX_TRIES) === (one.attempt > MAX_TRIES)) run.push(one)
        else runs.push([one])
      }
      for (const [index, group] of runs.entries()) {
        const isLastTry = group.some(one => one.attempt >= MAX_TRIES)
        const home = ((await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME')) ?? '').replace(/[\\/]+$/, '')
        // Older turns never replace newer work, and old questions must not return to the ledger.
        const questionless = new Set(group.flatMap(one => one.attempt > MAX_TRIES && one.turn != null && isQuestionStale(one.name, at) ? [one.turn] : []))
        const tryingAt = await $.clock.now()
        // The note only counts tries; a refused write must not stop the turn reaching the board.
        await recordInbox($, [], Object.fromEntries(group.map(one => [one.name, `${one.attempt}:${tryingAt}:TRYING`])), tryingAt).catch(() => undefined)
        try {
          const newer = await takeAgentTurns($, group.flatMap(one => (one.turn === null || one.turn === undefined ? [] : [one.turn])), 0, isLastTry, questionless, answeredLater)
          const questions = peekInbox(group.flatMap(one => one.body === undefined || one.attempt > MAX_TRIES && (one.turn == null || !newer.includes(one.turn) || isQuestionStale(one.name, at)) ? [] : [{ name: one.name, body: one.body, at }]), () => '', text => redact(text, home, isWin)).filter(turn => turn.isQuestion)
          if (questions.length > 0) asking.push({ group, questions })
          settled.push(...group)
        } catch (error) {
          // With a retake ahead the loop goes on, and the retake's newer turn lands first: this
          // older turn's retry then changes nothing, and its summary is lost, as for any turn older
          // than its block. Holding the retake back instead would use up its last try.
          const isRetakeAhead = runs.slice(index + 1).some(run => run[0]!.attempt > MAX_TRIES)
          if (error === WRITE_RACE && group.every(one => one.attempt <= MAX_TRIES)) {
            // The block did not survive a conflict. Keep question previews and return the inputs
            // without replacing a file another reporter may have put at the original name.
            const questions = peekInbox(group.flatMap(one => one.body === undefined ? [] : [{ name: one.name, body: one.body, at }]), () => '', text => redact(text, home, isWin)).filter(turn => turn.isQuestion)
            if (questions.length > 0) await retainInboxQuestions($, questions).catch(() => undefined)
            for (const one of group) {
              try {
                await enqueue(async () => {
                  const notes = await readInboxRecord($, 'inboxFailed')
                  if (notes[one.name] !== `${one.attempt}:${tryingAt}:TRYING`) return
                  delete notes[one.name]
                  await writeInboxRecord($, 'inboxFailed', notes)
                })
                const original = one.path.replace(/[^\\/]+$/, () => one.name)
                if (!(await placeFile($, one.path, original, isWin))) throw new Error('INBOX_RETURN_FAILED')
              } catch (returnError) {
                const reason = inboxFailure(returnError)
                failed[one.name] = `${one.attempt}:${at}:${reason}`
                await inboxNotice($, one.path, reason)
              }
            }
            if (!isRetakeAhead) break
            continue
          }
          const why = (error === WRITE_RACE ? NOT_KEPT : error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').slice(0, 200)
          for (const one of group) failed[one.name] = `${one.attempt}:${at}:${why}`
          // A file error is named now. The model's silence, or a block not yet read back, is
          // tried again quietly, as before; the last try sets the file aside, which is named.
          const reason = inboxFailure(error)
          if (reason !== 'INBOX_FAILED') await inboxNotice($, group[0]!.path, reason)
          if (!isRetakeAhead) break
        }
      }
    }
    // The answers the look's turns prove are settled, and its blocks polled, once, here, outside
    // the write queue; each run's write did both inside it, a full question pass each (#416). A
    // settle or poll that fails is made again at the next tick: the turns are on the board already,
    // and their answers are remembered.
    if (answeredLater.length > 0) await progressPath($).then(path => pollAnsweredQuestions($, path, undefined, answeredLater)).catch(() => undefined)
    if (bySession.size > 0) await poll($).catch(() => undefined)
    // A question pass takes seconds in the write queue on a big board, so the questions of a look
    // are kept in one pass, not one for each run of each session (#416). A look takes at most
    // QUEUE_MAX files, far below the 50 questions a pass keeps. The questions are checked against
    // the board with every run's turns on it. A run is tried again when a question of its own was
    // not kept; if the pass itself fails, every run that asked is. Its turns are on the board
    // already, so only the questions are new.
    const holdBack = async (runs: typeof asking, error: unknown): Promise<void> => {
      const why = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').slice(0, 200)
      const held = new Set(runs.flatMap(one => one.group))
      settled.splice(0, settled.length, ...settled.filter(one => !held.has(one)))
      for (const one of held) failed[one.name] = `${one.attempt}:${at}:${why}`
      const reason = inboxFailure(error)
      if (reason !== 'INBOX_FAILED') await inboxNotice($, runs[0]!.group[0]!.path, reason)
    }
    if (asking.length > 0) {
      try {
        const questions = asking.flatMap(one => one.questions)
        const lost = new Set((await retainInboxQuestions($, questions)).map(one => JSON.stringify(one)))
        const unkept = asking.filter(one => one.questions.some(turn => lost.has(JSON.stringify(turn))))
        if (unkept.length > 0) await holdBack(unkept, new Error('PENDING_QUESTION_NOT_KEPT'))
        // A question and its answer can arrive in one look: the answer was remembered before
        // the question was kept, so it settles now instead of at the next poll.
        const asked = new Set(questions.map(one => JSON.stringify([one.agent, one.id, one.session])))
        // Its failure is made good at the next poll, so it sends back no run.
        if ([...answeredPending.keys()].some(key => asked.has(key))) await progressPath($).then(path => pollAnsweredQuestions($, path, undefined)).catch(() => undefined)
      } catch (error) {
        await holdBack(asking, error)
      }
    }
    await recordInbox($, settled.map(one => one.name), failed, at)
    for (const one of invalid) {
      const to = one.path.replace(/[^\\/]+$/, () => failedName(one.name))
      await quarantineInbox($, one.path, to, 'INVALID_INPUT', isWin).catch(async error => inboxNotice($, await $.fs.exists(one.path) ? one.path : to, inboxFailure(error)))
    }
    await removeInboxFiles($, settled, isWin)
  }).catch(async error => {
    await (async () => {
      const notes = await readInboxRecord($, 'inboxFailed')
      const failed = Object.fromEntries(regular.filter(one => new RegExp(`^${one.attempt}:-?\\d+:TRYING$`).test(notes[one.name] ?? '')).map(one => [one.name, `${one.attempt}:${at}:${inboxFailure(error)}`]))
      await recordInbox($, [], failed, at)
    })().catch(() => undefined)
    await inboxNotice($, taken[0]!.path, inboxFailure(error))
    throw error
  }).finally(() => {
    for (const one of regular) inboxQueued.delete(one.path)
  })
  digests = job.catch(() => undefined)
  await job
}

// The store's record after a look: the files done, so a delete that failed is tried again
// rather than the turn, and why each file still in the inbox is there.
const recordInbox = async ($: EngineInterface, settled: readonly string[], failed: Readonly<Record<string, string>>, at: number): Promise<void> => {
  if (settled.length === 0 && Object.keys(failed).length === 0) return
  await enqueue(async () => {
    const stamp = `${(await mineOf($))?.sessionId.slice(0, 8) ?? '-'}:${at}`
    // Read both maps before replacing either. A read error must not become an
    // empty map, and cleanup must wait for the required records to read back.
    const before = settled.length > 0 ? await readInboxRecord($, 'inboxDone') : {}
    const held = await readInboxRecord($, 'inboxFailed')
    const notes = Object.entries(held).filter(([name]) => !settled.includes(name))
    await writeInboxRecord($, 'inboxFailed', keepInboxFailures({ ...Object.fromEntries(notes), ...failed }))
    if (settled.length > 0) await writeInboxRecord($, 'inboxDone', keepInboxDone({ ...before, ...Object.fromEntries(settled.map(name => [name, stamp])) }, at))
  })
}

const readInboxRecord = async ($: EngineInterface, key: string): Promise<Record<string, string>> => {
  const value = await $.store.get(key)
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value) || Object.values(value).some(stamp => typeof stamp !== 'string')) throw new Error('INVALID_INBOX_RECORD')
  return { ...value } as Record<string, string>
}

const writeInboxRecord = async ($: EngineInterface, key: string, value: Record<string, string>): Promise<void> => {
  await $.store.set(key, value)
  const check = await readInboxRecord($, key)
  if (Object.keys(check).length !== Object.keys(value).length || Object.entries(value).some(([name, stamp]) => check[name] !== stamp)) throw new Error('INBOX_STORE_NOT_VERIFIED')
  if (key === 'inboxDone') await syncPageState($, check)
}

// A compaction's summary made into one line for whoever takes over, kept in the block.
const writeHandoff = async ($: EngineInterface, own: Conversation, summary: string): Promise<void> => {
  const mirror = await mineOf($, own)
  if (mirror === null || mirror.tasks.length === 0 || summary.trim() === '') return
  const s = await wordsOf($)
  const asked = await complete($, {
    model: 'haiku',
    maxTokens: 160,
    effort: 'low',
    prompt: s.handoffPrompt(mirror.title || fallbackTitle(mirror), summary.slice(0, 6000)),
  })
  const line = asked?.isAnswered === true ? cleanHandoff(asked.text) : ''
  if (line === '') return
  await saveMine($, own, one => ({ ...one, handoff: line }), true)
  await queueWrite($, own)
}

// Old work moves to that month's archive file, so the file stays about what is open: done
// blocks after half a day, stopped ones after three. A hand-kept task whose steps are all done is
// due three days after the board first saw it done. Unattended sweeps only count it in
// this release (`isHandKeptMoveOn`); a person's Clean up moves what is due.
// `isNow`: the person asked (`/progress tidy`, the archive button), so finished work goes now.
const archiveOld = async ($: EngineInterface, isNow = false, isCleanUp = false): Promise<number> => {
  const path = await progressPath($)
  const mirror = await mineOf($)
  const keep = mirror === null ? undefined : shortId(mirror.sessionId)
  const at = await $.clock.now()
  const s = await wordsOf($)
  const seen = await read($, doneSeen)
  // A person's Clean up goes by the record on disk alone: one that stopped reading since the press
  // began moves no hand-kept task, rather than falling back to the times the pane kept in memory.
  const observed = isCleanUp ? (parseSeen(await readText($, seenPath(path))) ?? {}) : await read($, firstSeen)
  // Read on the sweep only, never on a poll; a missing or unreadable file means the default.
  const historyDays = isNow || isCleanUp ? HISTORY_DAYS : historyDaysOf(await readSettingsText($, settingsPath(path)).catch(() => ''))
  // Counted with their number: two done blocks with the same title and steps make one entry text,
  // and both leave (#231).
  const archived = new Map<string, number>()
  // A copy may precede a rejected write; only actual removals count as moves.
  const removed = new Map<string, number>()
  const keys = new Set<string>()
  let pendingEntries: string[] = []
  let pendingBefore = ''
  let pendingKeys: string[] = []
  let pendingMoved: Array<{ session: string, text: string }> = []
  let currentBoardHash = ''
  // The blocks that ask which a try has archived, by session, with the lines they had then.
  const moved = new Map<string, string>()
  const wrote = await rewrite($, path, async (text, isLast) => {
    currentBoardHash = sha256(text)
    // A block that still asks goes only when the explicit archive's own check passes for it (#174).
    // The ledger is settled once for all of them. Another agent's write meanwhile (a new `[?]`
    // step) must not be written over with a result made from the older text: start again from it.
    // A board busy enough to change it on every try would skip the whole sweep, so the last try
    // checks no question and the rest (done blocks, hand-kept tasks) goes ahead. A block that asks
    // stays then, unless an earlier try archived it and it still reads the same: its questions are
    // kept and its copy is in the archive, so it leaves as counted.
    const asking = archivableAsking(text, at, keep)
    const kept = new Set<number>()
    if (isLast) {
      for (const { span, text: lines } of asking) if (moved.get(span.session) === lines) kept.add(span.start)
    } else if (asking.length > 0) {
      const projects = parseProgress(text)
      const isSettled = await pollQuestions($, path, projects, true)
      if (await readText($, path) !== text) return AGAIN
      if (isSettled) {
        for (const { span, ref } of asking) {
          if (await keepAskedQuestions($, path, projects, ref, true).catch(() => false)) kept.add(span.start)
        }
        if (kept.size > 0 && await readText($, path) !== text) return AGAIN
      }
    }
    const blocks = takeArchivable(text, at, keep, s, isNow, span => kept.has(span.start))
    const manual = !isNow && !isCleanUp && !isHandKeptMoveOn
      ? { text: blocks.text, entries: [], keys: [] }
      : takeManualDone(blocks.text, at, isNow ? key => seen[key] : (_key, project, task) => handKeptSeenAt(observed, project, task, at), s, isNow)
    // The unattended sweep also dates the finished steps of hand-kept tasks it has not seen done,
    // and moves the ones dated more than the history days ago (#922).
    const history = isNow || isCleanUp ? null : sweepHistory(manual.text, at, historyDays, s)
    const entries = [...blocks.entries, ...manual.entries, ...(history?.entries ?? [])]
    if (entries.length === 0 && (history === null || history.text === manual.text)) return null
    pendingEntries = entries
    pendingBefore = text
    pendingKeys = manual.keys
    pendingMoved = asking.filter(({ span }) => kept.has(span.start)).map(({ span, text }) => ({ session: span.session, text }))
    return history?.text ?? manual.text
  }, undefined, async (path, text) => {
    // Made again after another session's write, the same blocks are not archived twice.
    const fresh = unwrittenEntries(pendingEntries, archived)
    await appendArchive($, path, archivePath(path, at), fresh, s, archived, currentBoardHash)
    for (const entry of fresh) archived.set(entry, (archived.get(entry) ?? 0) + 1)
    for (const entry of pendingMoved) moved.set(entry.session, entry.text)
    await replaceNoted($, path, pendingBefore, text, at, () => $.fs.write(path, text))
    // Another session's stale write can put the blocks back and the next try remove them again:
    // an entry counts the most copies one write removed, not the sum over the tries.
    const going = new Map<string, number>()
    for (const entry of pendingEntries) going.set(entry, (going.get(entry) ?? 0) + 1)
    for (const [entry, count] of going) removed.set(entry, Math.max(removed.get(entry) ?? 0, count))
    for (const key of pendingKeys) keys.add(key)
  })
  if (wrote === null) {
    await poll($)
    return 0
  }
  await removePendingArchiveNote($, path, s)
  if (keys.size > 0) {
    await update($, doneSeen, old => Object.fromEntries(Object.entries(old).filter(([key]) => !keys.has(key))))
    await saveDoneSeen($, at, kept => Object.fromEntries(Object.entries(kept).filter(([key]) => !keys.has(key))))
    // A 0.23.x session may have written the task's own `done:` key meanwhile: it goes too, or the
    // next start would move it back into doneSeen (loadDoneSeen).
    const stored = new Set(await $.store.keys().catch(() => []))
    for (const key of keys) if (stored.has(key)) await $.store.delete(key).catch(() => undefined)
  }
  await poll($)

  return [...removed.values()].reduce((sum, one) => sum + one, 0)
}

const removePendingArchiveNote = async ($: EngineInterface, path: string, s: Strings): Promise<void> => {
  const pendingFile = pendingArchivePath(path)
  if (!(await $.fs.exists(pendingFile))) return
  const parentDir = pendingFile.replace(/[\\/][^\\/]*$/, '')
  const name = baseName(pendingFile)
  const list = await $.fs.list(parentDir).catch(() => [])
  const found = list.find(entry => entry.name === name)
  if (found && found.kind !== 'file') return
  const isWin = await isWindows($, path)
  if (await removeFiles($, [pendingFile], isWin)) {
    await update($, answer, current =>
      current !== null && Object.values(STRINGS).some(words => current.text === words.pendingNoteRemoveFailed(name))
        ? null
        : current,
    ).catch(() => undefined)
    return
  }
  await update($, answer, current =>
    current?.isAsking || current?.copied !== undefined
      ? current
      : { question: s.archiveTitle, text: s.pendingNoteRemoveFailed(name), isAsking: false },
  ).catch(() => undefined)
}

// What the explicit archive checks before it takes a block that asks (#174): the ledger settled
// against this text, every question of the block kept in it, and a durable 'archived' copy of each
// one still open. False leaves the block where it is; a copy that cannot be written throws.
// `isSettled`: the caller settled the ledger already, once for all the blocks it looks at.
const keepAskedQuestions = async ($: EngineInterface, path: string, projects: readonly ProgressProject[], ref: TaskRef, isSettled = false): Promise<boolean> => {
  if (!isSettled && !(await pollQuestions($, path, projects, true))) return false
  const ledger = await read($, questionLedger)
  if (!archiveQuestionsKept(projects, ref, ledger)) return false
  const task = refTasks(projects, ref)[0]
  for (const record of ledger.records) {
    if (record.isUnresolved && isAskedBy(record, ref, task)) await keepQuestionCapture($, path, record, 'archived')
  }

  return true
}

// Entries added at the end of a month's archive file, after what it holds.
const appendArchive = async (
  $: EngineInterface,
  progressFile: string,
  month: string,
  entries: readonly string[],
  s: Strings,
  written: ReadonlyMap<string, number> = new Map(),
  currentBoardHash?: string,
): Promise<void> => {
  if (entries.length === 0 && written.size === 0) return
  const pendingFile = pendingArchivePath(progressFile)
  const parentDir = pendingFile.replace(/[\\/][^\\/]*$/, '')
  const pendingBase = baseName(pendingFile)
  let pendingText = ''
  try {
    const list = await $.fs.list(parentDir).catch(() => [])
    const found = list.find(entry => entry.name === pendingBase)
    if (found?.kind === 'file') {
      pendingText = await readText($, pendingFile)
    }
  } catch {}
  const pending = parsePendingArchive(pendingText)
  const sizes = await readMonthParts(month, async path => (await $.fs.stat(path).catch(() => undefined))?.size ?? null)
  const archive = currentPart(month, path => sizes.get(path) ?? null)
  const earlierPaths = monthParts(month, path => (sizes.get(path) ?? null) !== null).filter(one => one !== archive)
  const past = await readText($, archive)
  const earlier = earlierPaths.length === 0 ? [] : await Promise.all(earlierPaths.map(one => readText($, one).catch(() => '')))
  const planned = nextPendingArchive([past, ...earlier], entries, written, pending, currentBoardHash)
  if (planned.missing.length === 0 && written.size === 0) return
  const list = await $.fs.list(parentDir).catch(() => [])
  const existing = list.find(entry => entry.name === pendingBase)
  if (existing && existing.kind !== 'file') {
    throw new Error('PENDING_NOTE_NOT_REGULAR_FILE')
  }
  const payload = JSON.stringify({ version: 1, boardHash: currentBoardHash, entries: planned.records }) + '\n'
  const stagedRun = await $.process.run(['node', '-e', PENDING_STAGE, '--', pendingFile], { timeoutMs: 10000 }).catch(() => null)
  if (stagedRun === null || stagedRun.exitCode === 127) {
    // Computers without Node still need a complete recovery note before the archive changes.
    const isWin = await isWindows($, progressFile)
    const suffix = Array.from({ length: 16 }, () => Math.floor(Math.random() * 16).toString(16)).join('')
    const temporary = `${pendingFile}.${suffix}.tmp`
    try {
      await $.fs.write(temporary, payload)
      if (!(await replaceFile($, temporary, pendingFile, isWin))) throw new Error('PENDING_NOTE_WRITE_FAILED')
    } catch {
      await removeFiles($, [temporary], isWin).catch(() => false)
      throw new Error('PENDING_NOTE_WRITE_FAILED')
    }
  } else {
    let stage: PendingStage | null = null
    if (stagedRun.exitCode === 0 && !stagedRun.isStdoutTruncated) {
      try {
        stage = pendingStage(JSON.parse(stagedRun.stdout))
      } catch {}
    }
    if (stage === null) throw new Error('PENDING_NOTE_WRITE_FAILED')
    try {
      await $.fs.write(stage.file, payload)
    } catch {
      await $.process.run(['node', '-e', PENDING_COMMIT, '--', pendingFile, stage.directory, stage.token, ''], { timeoutMs: 10000 }).catch(() => null)
      throw new Error('PENDING_NOTE_WRITE_FAILED')
    }
    const committed = await $.process.run(['node', '-e', PENDING_COMMIT, '--', pendingFile, stage.directory, stage.token, sha256(payload)], { timeoutMs: 10000 }).catch(() => null)
    if (committed === null || committed.exitCode !== 0) {
      throw new Error('PENDING_NOTE_WRITE_FAILED')
    }
  }
  if (planned.missing.length > 0) {
    const head = past.trim() === '' ? `${s.archiveTitle}\n\n` : past.replace(/\s*$/, '\n\n')
    await $.fs.write(archive, head + planned.missing.join('\n\n') + '\n')
  }
}

// One task to the archive at the person's word, written the way archiveOld writes. False when
// it could not be found for sure, so the file is left as it was.
const isSameAsked = (step: { text: string; note: string }, asked: { text: string; note: string }): boolean => step.text === asked.text && step.note === asked.note

// `asked`: the press came from a question card, so the block must still ask those words (#155).
const archiveOne = async ($: EngineInterface, ref: TaskRef, asked?: { text: string; note: string }): Promise<boolean> => {
  const path = await progressPath($)
  const at = await $.clock.now()
  const s = await wordsOf($)
  const archived = new Map<string, number>()
  const observed = await read($, firstSeen)
  let pendingEntries: string[] = []
  let pendingBefore = ''
  let currentBoardHash = ''
  const wrote = await rewrite($, path, async text => {
    currentBoardHash = sha256(text)
    const projects = parseProgress(text)
    if (asked !== undefined && !refTasks(projects, ref).some(task => task.steps.some(step => step.status === 'waiting' && isSameAsked(splitNote(step.text), asked)))) return null
    const hasQuestions = refTasks(projects, ref).some(task => task.steps.some(step => step.status === 'waiting'))
    if (hasQuestions) {
      if (!(await keepAskedQuestions($, path, projects, ref))) throw new Error('QUESTION_RETENTION_FAILED')
      // Another agent's write while the question check ran is not written over with the older text.
      if (await readText($, path) !== text) return AGAIN
    }
    // A session whose agent process is gone has stopped (#1092): the row offers
    // the press, and the write guard checks the same gone set on this text.
    const gone = await pluginGoneBlocks($, projects)
    const taken = takeTask(text, ref, at, s, observed, undefined, gone)
    if (taken === null) return null
    pendingEntries = taken.entries
    pendingBefore = text
    return taken.text
  }, undefined, async (path, text) => {
    const fresh = unwrittenEntries(pendingEntries, archived)
    await appendArchive($, path, archivePath(path, at), fresh, s, archived, currentBoardHash)
    for (const entry of fresh) archived.set(entry, (archived.get(entry) ?? 0) + 1)
    await replaceNoted($, path, pendingBefore, text, at, () => $.fs.write(path, text))
  })
  if (wrote === null) return false
  await removePendingArchiveNote($, path, s)
  if (ref.session === null) {
    const key = doneKey(ref.project, ref.title)
    await update($, doneSeen, old => Object.fromEntries(Object.entries(old).filter(([one]) => one !== key)))
    await saveDoneSeen($, at, kept => Object.fromEntries(Object.entries(kept).filter(([one]) => one !== key)))
    if ((await $.store.keys().catch(() => [])).includes(key)) await $.store.delete(key).catch(() => undefined)
  }
  await poll($)

  return true
}

const confirmOne = async ($: EngineInterface, ref: ConfirmRef): Promise<(ConfirmedTask & { isMirrorSaved: boolean }) | null> => {
  const path = await progressPath($)
  const at = await $.clock.now()
  const s = await wordsOf($)
  const original = await readText($, path)
  const observed = await read($, firstSeen)
  // A session whose agent process is gone has stopped (#1092): the row offers the
  // press, and the write guard checks the same gone set on the read text.
  const gone = await pluginGoneBlocks($, parseProgress(original))
  const candidate = confirmTask(original, ref, at, s, observed, undefined, gone)
  if (candidate === null) return null
  const selected = confirmedTarget(original, ref, s)
  const mirrors = new Map<string, { stored: ProgressMirror | undefined; seen: string }>()
  if (candidate.auto !== null) {
    const keys = [`agent:${candidate.auto.session}`, ...(candidate.auto.agent === 'claude' ? [`mirror:${candidate.auto.resume ?? candidate.auto.session}`] : [])]
    for (const key of keys) {
      const stored = await $.store.get(key) as ProgressMirror | undefined
      const effective = key.startsWith('agent:') ? (await agentProjection($, key.slice(6), stored)).mirror : (await completedMirror($, key, stored)).mirror
      if (effective !== undefined && (effective.updated > candidate.auto.updated || selected === null || !mirrorMatchesTask(effective, ref.project, selected, s))) return null
      mirrors.set(key, { stored, seen: JSON.stringify(stored ?? null) })
    }
  }
  let confirmed: ConfirmedTask | null = null
  await rewrite($, path, async text => {
    if (confirmed !== null && confirmMatches(text, confirmed.ref, s)) return text
    // The gone set comes from the text this retry reads, so a session that
    // resumed since the press was drawn is never confirmed as gone (#1092).
    const retryGone = await pluginGoneBlocks($, parseProgress(text))
    const next = confirmTask(text, ref, at, s, observed, undefined, retryGone)
    if (next === null) return null
    confirmed = next
    return next.text
  })
  const found = confirmed as ConfirmedTask | null
  if (found === null || !confirmMatches(await readText($, path), found.ref, s)) return null
  const block = confirmedTarget(found.text, found.ref, s)
  let isMirrorSaved = true
  try {
    for (const [key, { stored, seen }] of mirrors) {
      // Another session may have accepted fresh work while this file write was pending.
      // Its newer mirror must never be marked complete by an older selected row.
      if (JSON.stringify((await $.store.get(key)) ?? null) !== seen) { isMirrorSaved = false; continue }
      const overlay = stored !== undefined && Array.isArray(stored.tasks) ? completionOverlay(key, stored, at) : block === null ? null : completionOfBlock(key, found.ref.project, block, ref.expected, at)
      if (overlay !== null) {
        const overlayKey = completionKey(overlay)
        await $.store.set(overlayKey, overlay)
        if (JSON.stringify((await $.store.get(overlayKey)) ?? null) !== JSON.stringify(overlay) || JSON.stringify((await $.store.get(key)) ?? null) !== seen) isMirrorSaved = false
      } else isMirrorSaved = false
    }
  } catch {
    isMirrorSaved = false
  }
  await poll($)
  return { ...found, isMirrorSaved }
}

// Tells the person, once across every open session, of a question another session or agent
// put to them and of work due today or late. Questions already on file when a session starts
// count as told (the pane opening shows them), and the first run ever says nothing at all, so
// installing does not replay the whole file.
const remind = async ($: EngineInterface): Promise<void> => {
  if (isReminding) return
  isReminding = true
  try {
    await remindNow($)
  } finally {
    isReminding = false
  }
}

const remindNow = async ($: EngineInterface): Promise<void> => {
  const at = await $.clock.now()
  const s = await wordsOf($)
  const snap = await read($, snapshot)
  const view = boardView(
    snap.projects,
    await read($, here),
    await mineOf($),
    await viewTime($),
    await read($, today),
    await read($, doneSeen),
    s,
    await read($, hiddenAsks),
    await read($, firstSeen),
    await read($, questionLedger),
    await questionProofsFor($, await progressPath($)),
    await pendingTurns($),
    cutOffScopes(snap.projects, snap.cutSpans ?? []),
    new Set(await read($, goneSessions)),
    true,
  )
  await breathe($)
  const stored = await $.store.get('told')
  const told = stored !== null && typeof stored === 'object' ? (stored as Record<string, number>) : {}
  const fresh = remindersOf(view, told, at, localDay(at), s)
  const isSeeding = !isReminderSeeded
  isReminderSeeded = true
  // Both keys: the one 0.23.x sessions look for is written too (remind.ts, until 0.25).
  const keys = fresh.flatMap(one => [one.key, ...(one.oldKey === undefined ? [] : [one.oldKey])])
  const next = keepRecent({ ...told, ...Object.fromEntries(keys.map((key): [string, number] => [key, at])) }, at, liveToldKeys(view))
  if (Object.keys(next).length !== Object.keys(told).length || Object.entries(next).some(([key, value]) => !Object.hasOwn(told, key) || told[key] !== value)) await $.store.set('told', next)
  if (fresh.length === 0) return
  if (isSeeding && Object.keys(told).length === 0) return
  for (const one of fresh) {
    if (isSeeding && one.kind === 'ask') continue
    await notify($, one.text, one.project)
  }
}

// For a session's first turn: work in this project that other sessions left or hold (hooks/others.ts).
const othersNoteFor = async ($: EngineInterface): Promise<string | null> => {
  const mirror = await mineOf($)

  return othersNote((await read($, snapshot)).projects, await read($, here), mirror === null ? '' : { ...mirror, agent: mirror.agent || 'claude' }, await $.clock.now(), await wordsOf($))
}

const sessionPushNoteFor = async ($: EngineInterface, own: Conversation): Promise<string | null> => {
  const mirror = await mineOf($, own)
  if (mirror === null || mirror.sessionId === '') return null
  const seen = pushedBySession.get(mirror.sessionId) ?? new Set<string>()
  const steps = mirror.tasks.map(one => `- [${one.waiting !== null ? '>' : one.blocked !== null ? '!' : one.status === 'completed' ? 'x' : ' '}] ${[one.subject, one.why ?? '', one.blocked ?? ''].filter(Boolean).join(' — ')}`)
  const result = sessionPushNote(
    (await read($, snapshot)).projects,
    await read($, here),
    {
      sessionId: mirror.sessionId,
      agent: mirror.agent || 'claude',
      ...(mirror.resume === '' ? {} : { resume: mirror.resume }),
      ...(mirror.title === '' ? {} : { title: mirror.title }),
      steps,
    },
    seen,
    await $.clock.now(),
    await wordsOf($),
  )
  if (result.keys.length > 0) {
    for (const old of Object.keys(result.replaced ?? {})) seen.delete(old)
    for (const key of result.keys) seen.add(key)
    pushedBySession.set(mirror.sessionId, seen)
  }

  return result.note
}

// Keeps the store to what the board still needs (retention.ts, #373). A pass reads at most
// its batch size (RETENTION.pruneStartReads at start, pruneReads hourly), in name order after where
// the last pass stopped. A session start costs the same on a store of any size; the walk point is
// in the store, so every session moves the same walk on. Only a key that can age is read: the
// large values (the board script's copy, the reminders told) were read in full at every start
// for nothing (#371).
// `passes`: the hourly sweep goes further along the walk than a start does. A record whose block
// is still on the board is kept (boardRecords). Only a settled board says which blocks are gone:
// with no board read (missing, unreadable, empty, or cut short, which hides the blocks after the
// cut) no record is looked at, and a file that is half written when read looks like a whole board
// with fewer blocks, so right before each batch of deletes the file's time and size must still
// be the ones the read had, as in pruneAnswered. If not, that batch waits for the next walk.
// After the walk, a store still at or over its hard cap loses its oldest ended records off the
// board (capStore), under the same guard. Every record removed is counted by kind and day
// (recordPruned) for the line the board shows.
// Other boards' records and untagged ones use only the 30-day age rule; this board's tag
// (boardTag) allows the shorter lives and the cap. Each key is read again right before
// it is deleted (removeRecord), and a record written since the read stays; the keys that belong
// to a record (companionKeys) go with it.
const pruneStore = async ($: EngineInterface, at: number, passes = 1, batchSize: number = RETENTION.pruneReads): Promise<void> => {
  const keys = await $.store.keys()
  await dropGeneratedSeed($, keys)
  const board = await read($, snapshot)
  if (board.isMissing || board.error !== null || (board.tornTail ?? null) !== null || board.projects.length === 0) return
  const isOnBoard = boardRecords(board.projects)
  const tag = boardTag(await progressPath($))
  const isSettled = async (): Promise<boolean> => {
    const path = await progressPath($)
    const disk = await $.fs.stat(path).catch(() => undefined)
    return board.path === path && disk?.mtimeMs === board.mtimeMs && disk.size === board.size
  }
  const gone: string[] = []
  try {
    const stored = await $.store.get(PRUNE_AFTER)
    let after = typeof stored === 'string' ? stored : ''
    let isStopped = false
    for (let pass = 0; pass < passes; pass += 1) {
      const { batch, next } = pruneBatch(keys, after, batchSize)
      const expired: StoreRecord[] = []
      for (const key of batch) {
        if (isOnBoard(key)) continue
        const value = await $.store.get(key)
        if (isExpiredRecord(key, value, at, tag)) expired.push({ key, value })
      }
      if (expired.length > 0 && !(await isSettled())) {
        isStopped = true
        break
      }
      for (const one of expired) {
        if (await removeRecord($, one, keys)) gone.push(one.key)
      }
      after = next
      if (next === '') break
      if (pass + 1 < passes) await breathe($)
    }
    await $.store.set(PRUNE_AFTER, after)
    if (!isStopped) gone.push(...(await capStore($, keys, new Set(gone), isOnBoard, isSettled, tag, at)))
  } finally {
    await recordPruned($, gone, at)
  }
}

const PRUNE_AFTER = 'pruneAfter'
const STORE_CAP_HELD = 'storeCapHeld'

// A development copy has its own store beside the installed copy. Only read the files when a
// large one makes their identity matter; a saved id identifies our plain JSON file thereafter.
let ownStoreFile: string | null = null
let ownStoreMiss: { names: string; at: number | null } | null = null
const ownStoreBytes = async ($: EngineInterface, listing?: readonly ListedFile[]): Promise<number | null> => {
  const directory = await storeDir($)
  const entries = listing ?? await $.fs.list(directory).catch(() => null)
  if (entries === null) return null
  const files = entries.filter(entry => entry.kind === 'file' && STORE_FILE.test(entry.name))
  const names = files.map(entry => entry.name).sort().join('\n')
  const cached = files.find(entry => entry.name === ownStoreFile)
  if (ownStoreFile !== null && cached === undefined) {
    ownStoreFile = null
    // This listing still needs verification if a small remaining file grows later.
    ownStoreMiss = { names, at: null }
  }
  // Until this session fails an identification or sees the remembered file leave, trust a lone
  // file without reading: it could belong to another copy only if ours was never written, or left
  // before it was identified. After that, the file left alone may be another copy's, whatever
  // listings came between.
  const isLoneOwn = files.length <= 1 && ownStoreMiss === null
  if (files.every(entry => entry.size <= RETENTION.storeWarnBytes) || isLoneOwn) return storeBytes(files)
  if (cached !== undefined) return cached.size
  const at = await $.clock.now()
  if (ownStoreMiss?.names === names && ownStoreMiss.at !== null && at >= ownStoreMiss.at && at - ownStoreMiss.at < 60 * 60 * 1000) return null
  const saved = await $.store.get('storeId').catch(() => undefined)
  const id = typeof saved === 'string' && /^[0-9a-f]{16}$/.test(saved) ? saved : Array.from({ length: 16 }, () => Math.floor(Math.random() * 16).toString(16)).join('')
  if (id !== saved) await $.store.set('storeId', id).catch(() => undefined)
  const matches: ListedFile[] = []
  let hasUnreadable = false
  for (const entry of files) {
    try {
      const value: unknown = JSON.parse(await $.fs.read(`${directory}${sepOf(directory)}${entry.name}`))
      if (value !== null && typeof value === 'object' && 'storeId' in value && value.storeId === id) matches.push(entry)
    } catch {
      hasUnreadable = true
    }
  }
  const match = matches.length === 1 && !hasUnreadable ? matches[0] : undefined
  if (match !== undefined) {
    ownStoreFile = match.name
    ownStoreMiss = null
    return match.size
  }
  ownStoreMiss = { names, at: await $.clock.now() }

  return null
}

// One record and the keys that belong to it, removed unless the record was written again since the
// prune read it (its `updated` is no longer the one it chose). True when it was removed.
const removeRecord = async ($: EngineInterface, chosen: StoreRecord, keys: readonly string[]): Promise<boolean> => {
  if (!isSameWrite(chosen.key, chosen.value, await $.store.get(chosen.key))) return false
  await $.store.delete(chosen.key)
  for (const extra of companionKeys(chosen.key, keys)) await $.store.delete(extra)

  return true
}

// The hard cap: the store file, measured after the walk, is still at or over 1.5 MB. The records
// that could go are read (the only pass that reads more than a batch, and only over the cap), and
// the oldest ended ones off the board are removed until the size left is under it. If the file
// has not yet shrunk by what the walk removed, this takes a few records more than it had to: an
// ended record off the board is the cheapest thing to lose. Returns the keys it removed.
const capStore = async (
  $: EngineInterface,
  keys: readonly string[],
  removed: ReadonlySet<string>,
  isOnBoard: (key: string) => boolean,
  isSettled: () => Promise<boolean>,
  tag: string,
  at: number,
): Promise<string[]> => {
  const size = await ownStoreBytes($)
  if (size === null) return []
  if (size < RETENTION.storeCapBytes) {
    if (keys.includes(STORE_CAP_HELD)) await $.store.delete(STORE_CAP_HELD).catch(() => undefined)
    return []
  }
  const held = await $.store.get(STORE_CAP_HELD).catch(() => undefined) as { at?: unknown } | undefined
  if (typeof held?.at === 'number' && at >= held.at && at - held.at < RETENTION.capRetryMs) return []
  const candidates = keys.filter(key => (key.startsWith('agent:') || key.startsWith('mirror:')) && !removed.has(key) && !isOnBoard(key))
  const records: StoreRecord[] = []
  for (let from = 0; from < candidates.length; from += RETENTION.pruneReads) {
    for (const key of candidates.slice(from, from + RETENTION.pruneReads)) records.push({ key, value: await $.store.get(key) })
    await breathe($)
  }
  const over = overCapKeys(records, isOnBoard, size, tag)
  const gone: string[] = []
  let isTried = over.length === 0
  try {
    if (over.length > 0 && await isSettled()) {
      isTried = true
      for (const key of over) {
        const chosen = records.find(one => one.key === key)
        if (chosen !== undefined && await removeRecord($, chosen, keys)) gone.push(key)
      }
    }
  } catch {
    // The keys removed so far are still counted.
  }
  // A full pass that cannot bring the store under the cap waits six hours before reading it all again.
  const left = await ownStoreBytes($)
  if (left === null) return gone
  if (left >= RETENTION.storeCapBytes && isTried) await $.store.set(STORE_CAP_HELD, { at }).catch(() => undefined)
  else if (left < RETENTION.storeCapBytes && keys.includes(STORE_CAP_HELD)) await $.store.delete(STORE_CAP_HELD).catch(() => undefined)

  return gone
}

// The counts of what the board cleared, by kind and UTC day, in one small store value; and the
// line's numbers refreshed from it.
const PRUNED = 'prunedCounts'

const recordPruned = async ($: EngineInterface, gone: readonly string[], at: number): Promise<void> => {
  if (gone.length === 0) return
  const next = addPruned(await $.store.get(PRUNED).catch(() => undefined), countPruned(gone), at)
  await $.store.set(PRUNED, next).catch(() => undefined)
  await refreshPruned($, at)
}

// The numbers behind the line the board shows: the store's counts for the last 7 days, and the
// turns the inbox writers dropped in the same days (their dropped.log, INBOX_DROPPED_FILE).
const refreshPruned = async ($: EngineInterface, at: number): Promise<void> => {
  try {
    const records = prunedTotal(await $.store.get(PRUNED).catch(() => undefined), at)
    const inbox = inboxPath(await progressPath($))
    const log = await $.fs.read(`${inbox}${sepOf(inbox)}${INBOX_DROPPED_FILE}`).catch(() => '')
    const turns = inboxDropped(log, prunedSince(at))
    measuredPruned = { ...records, turns: turns.age + turns.cap }
    await syncPageState($)
  } catch {
    // The line keeps its last numbers.
  }
}

// The copies `generated:<file>` were what earlier releases wrote into other agents' files; no
// release writes them any more. They only seed a connect record that does not exist yet, so they
// go once the connect worker keeps its own record, which holds the same hashes (#373).
const dropGeneratedSeed = async ($: EngineInterface, keys: readonly string[]): Promise<void> => {
  const generated = keys.filter(key => key.startsWith('generated:'))
  if (generated.length === 0 || (await connectRecord($)) === null) return
  for (const key of generated) await $.store.delete(key)
}

// Archive and journal months before the last three move to an archives folder beside them (#922).
// A name the folder already holds, or a move that fails, leaves the file where it is for the next
// pass; nothing here deletes.
const moveOldMonths = async ($: EngineInterface): Promise<void> => {
  const path = await progressPath($)
  const at = await $.clock.now()
  const dir = path.replace(/[\\/][^\\/]*$/, '')
  const stem = path.slice(dir.length + 1).replace(/\.md$/i, '')
  const names = (await $.fs.list(dir).catch(() => [])).filter(entry => entry.kind === 'file').map(entry => entry.name)
  if (!names.some(name => oldMonthFiles(stem, [name], [], at).length > 0)) return
  const folder = `${dir}${sepOf(dir)}${OLD_MONTHS_FOLDER}`
  const taken = (await $.fs.list(folder).catch(() => [])).map(entry => entry.name)
  const moving = oldMonthFiles(stem, names, taken, at)
  if (moving.length === 0) return
  const isWin = await isWindows($, path)
  const made = await $.process.run(makeFolderCommand(isWin, folder), { timeoutMs: 10000 }).catch(() => null)
  if (made === null || made.exitCode !== 0) return
  // A failed move leaves the file for the next pass.
  for (const name of moving) await $.process.run(moveFileCommand(isWin, `${dir}${sepOf(dir)}${name}`, `${folder}${sepOf(dir)}${name}`), { timeoutMs: 10000 }).catch(() => null)
}

// Files that the board's own writes leave behind: the store's cut-off temporary copies and the
// reporters' (inbox ones) after a day, and inbox files the drain gave up on a week after it did
// (#373). The sh and PowerShell reporters also remove their own scratch files a minute old; the
// inbox ones of the OpenCode and OpenClaw plugins have only this sweep.
// The same listing measures the store, for the warning on the board. One listing per folder, and
// removals of up to 50 files at a time, which keeps a Windows command line short.
const sweepFiles = async ($: EngineInterface): Promise<void> => {
  const at = await $.clock.now()
  const path = await progressPath($)
  const isWin = await isWindows($, path)
  const store = await storeDir($)
  const kept = await $.fs.list(store).catch(() => null)
  measuredStore = kept === null ? 0 : (await ownStoreBytes($, kept)) ?? 0
  await refreshPruned($, at)
  const inbox = inboxPath(path)
  // The record is read before the listing, so every name in it was set aside before the look.
  const setAside = inboxSetAsideTimes(await $.store.get(INBOX_SET_ASIDE).catch(() => undefined))
  const failed = await $.fs.list(inbox).catch(() => null)
  const swept = staleFailedInbox(failed ?? [], at, setAside)
  const unseen = unseenFailedInbox(failed ?? [], setAside)
  const stale = [
    ...staleStoreTemps(kept ?? [], at).map(name => `${store}${sepOf(store)}${name}`),
    ...swept.map(name => `${inbox}${sepOf(inbox)}${name}`),
    ...staleInboxTemps(failed ?? [], at).map(name => `${inbox}${sepOf(inbox)}${name}`),
    ...await stalePageDone($, path, at),
  ]
  for (let from = 0; from < stale.length; from += 50) {
    await removeFiles($, stale.slice(from, from + 50), isWin)
    await breathe($)
  }
  // A name no longer in the inbox, or swept now, needs no time. Only those go, from the record as
  // it is now: a file set aside while the removals ran keeps its time. A `.failed` name with no
  // time (set aside before this release, or its time could not be written) gets today's, so it is
  // kept a week from now and never judged by its own date. With no listing, nothing changes.
  if (failed === null) return
  const listed = new Set(failed.map(entry => entry.name))
  const drop = new Set([...Object.keys(setAside).filter(name => !listed.has(name)), ...swept])
  if (unseen.length === 0 && ![...drop].some(name => setAside[name] !== undefined)) return
  await saveSetAside($, current => ({
    ...Object.fromEntries(Object.entries(current).filter(([name]) => !drop.has(name))),
    ...Object.fromEntries(unseen.filter(name => current[name] === undefined).map(name => [name, at])),
  })).catch(() => undefined)
}

// Immutable acknowledgements use the same three-day retention as inboxDone. A delayed writer
// cannot change a file's meaning while a sweep checks it, since its name binds all its bytes.
const stalePageDone = async ($: EngineInterface, path: string, at: number): Promise<string[]> => {
  const dir = path.replace(/[\\/][^\\/]*$/, '')
  const entries = await $.fs.list(dir).catch(() => [])
  const stale: string[] = []
  for (const entry of entries.filter(entry => entry.kind === 'file' && pageDoneHash(entry.name) !== null).sort((a, b) => a.mtimeMs - b.mtimeMs).slice(0, PRUNED_PER_SWEEP)) {
    const file = `${dir}${sepOf(dir)}${entry.name}`
    const body = await $.fs.read(file).catch(() => '')
    const done = readPageDone(body, pageDoneHash(entry.name)!)
    if (done !== null && keepInboxDone({ [done.name]: done.stamp }, at)[done.name] === undefined) stale.push(file)
  }
  return stale
}

// When each inbox file was set aside as `.failed`, by name: a rename keeps the file's own time.
const INBOX_SET_ASIDE = 'inboxSetAside'
const inboxSetAsideTimes = (value: unknown): Record<string, number> =>
  value === null || typeof value !== 'object' || Array.isArray(value) ? {} : Object.fromEntries(Object.entries(value).filter((entry): entry is [string, number] => typeof entry[1] === 'number'))

// The record is read, changed and written as one step, one save after another in this session, so
// the sweep cannot write back an older copy over a time the drain has just added.
let setAsideSaves: Promise<unknown> = Promise.resolve()
const saveSetAside = ($: EngineInterface, change: (record: Record<string, number>) => Record<string, number>): Promise<void> => {
  const saved = setAsideSaves.then(async () => {
    await $.store.set(INBOX_SET_ASIDE, change(inboxSetAsideTimes(await $.store.get(INBOX_SET_ASIDE))))
  })
  setAsideSaves = saved.catch(() => undefined)

  return saved
}

// Where Claude Code keeps plugin stores: under its config folder, as progress.md's default is.
const storeDir = async ($: EngineInterface): Promise<string> => {
  const config = (await $.env.get('CLAUDE_CONFIG_DIR'))?.replace(/[\\/]+$/, '')
  const home = ((await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME')) ?? '').replace(/[\\/]+$/, '')
  const root = config !== undefined && config !== '' ? config : [home, '.claude'].join(sepOf(home))
  return [root, 'plugins', 'store'].join(sepOf(root))
}

// The row's words were written by another session or agent: they go to Claude fenced as data.
const takeOverPrompt = (row: TaskRow, s: Strings): string =>
  [
    s.takeOverHead(asData(row.title), asData(row.project), row.done, row.total),
    ...dataBlock(
      [
        row.context === '' ? '' : s.resumeContext(asData(row.context)),
        row.handoff === '' ? '' : s.takeOverHandoff(asData(row.handoff, 200)),
        row.left.length === 0 ? '' : s.takeOverLeft(row.left.map(step => asData(step)).join(s.stepSep)),
      ].filter(line => line !== ''),
      s,
    ),
    s.takeOverTail,
  ].join('\n')

const handOverPrompt = (row: TaskRow, s: Strings): string =>
  [
    s.handOverHead(asData(row.title), asData(row.project)),
    row.context === '' ? '' : s.handOverContext(asData(row.context)),
    row.next === null ? '' : s.handOverNext(asData(row.next.step)),
    s.handOverTail,
  ]
    .filter(line => line !== '')
    .join(' ')

// A press on 完成: the step is ticked in the file, by the person's own hand, and journaled
// like a step Claude finished.
// A guarded ref names its task by the pane's own words, so the write reads it in them too.
const tickStep = async ($: EngineInterface, ref: StepRef): Promise<boolean> => {
  const s = await wordsOf($)
  // rewrite keeps an earlier attempt's write when a later attempt changes nothing. When that later
  // attempt refused the press, the earlier tick still counts only if the file still holds it where
  // it was written and the drawn task still owns that line. Another writer's stale snapshot that
  // moved lines put a twin there instead, or gave the line to another task, and the tick is gone
  // (#1228); words it changed elsewhere, another step of the same task included, are not.
  const last: { ticked: { lines: string[]; at: number } | null; refused: string | null } = { ticked: null, refused: null }
  const wrote = await rewrite($, await progressPath($), async before => {
    const after = setManualStep(before, ref, 'x', await $.clock.now(), s)
    if (after === before) {
      last.refused = before
    } else {
      const was = before.split(/\r?\n/)
      const lines = after.split(/\r?\n/)
      last.ticked = { lines, at: lines.findIndex((line, index) => line !== was[index]) }
      last.refused = null
    }
    return after
  })
  await poll($)
  const { ticked, refused } = last
  if (wrote === null || ticked === null) return false
  if (refused === null) return true
  const now = refused.split(/\r?\n/)
  if (ticked.at < 0 || now[ticked.at] !== ticked.lines[ticked.at]) return false
  const guard = ref.guard
  if (guard === undefined) return ticked.lines.slice(0, ticked.at).every((line, index) => now[index] === line)
  // The same task must still own the ticked line, at its drawn place, and the tasks it could be
  // taken for must still start where they were drawn.
  const anchor = (task: ProgressTask): number => task.line >= 0 ? task.line : task.steps[0]?.line ?? -1
  const same = parseProgress(refused).filter(project => (project.name || s.uncategorized) === guard.task.project).flatMap(project => project.tasks)
    .filter(task => task.title === guard.task.title && (task.auto?.session ?? null) === guard.task.session)
  // Tasks with other steps can share the title; only those drawn as candidates must still be there.
  const anchors = new Set(same.map(anchor))
  if (guard.lines.some(line => !anchors.has(line))) return false
  return same.some(task => task.line === guard.task.line && anchor(task) === (guard.task.line >= 0 ? guard.task.line : guard.steps[0]) && task.steps.some(step => step.line === ticked.at))
}

// A side question: answered over this session's transcript, without a turn of its own.
const askAside = async ($: EngineInterface, question: string): Promise<void> => {
  const text = question.trim()
  if (text === '') return
  askSeq += 1
  const seq = askSeq
  await update($, answer, () => ({ question: text, text: '', isAsking: true }))
  const s = await wordsOf($)
  const forked = await $.model.fork({ prompt: `${text}\n\n${s.asideSuffix}` }).catch(() => undefined)
  const reply =
    forked?.isAnswered === true ? forked.text.trim() : forked?.reason === 'nothing-to-fork' ? s.asideNotStarted : s.asideFailed
  // A slower answer to an earlier question is dropped rather than shown under a newer one.
  if (seq !== askSeq) return
  await update($, answer, () => ({ question: text, text: reply, isAsking: false }))
}

// A line from the pane's box that starts with +: a hand-kept task, written under its
// project. Without a `專案：` the session's repo is the project, or 待辦 outside one.
const quickAdd = async ($: EngineInterface, input: string): Promise<string> => {
  const s = await wordsOf($)
  const repo = await $.session.repo().catch(() => null)
  const fallback = repo === null ? s.defaultProject : ((await mineOf($))?.project ?? s.defaultProject)
  const entry = parseQuickAdd(input, fallback, s)
  if (entry === null) return s.quickEmpty
  const wrote = await enqueue(async () => {
    // Made again over another session's write, the task is added once: a retry finds the
    // heading already there one more time than at the first read.
    let count: number | null = null
    const path = await progressPath($)
    await rewrite($, path, before => {
      const found = manualTaskCount(before, entry)
      if (count === null) count = found
      return found > count ? null : addManualTask(before, entry, s)
    })
    await poll($)
    return count !== null && manualTaskCount(await readText($, path), entry) > count
  })
    .catch(() => false)

  return wrote ? quickAddWords(entry, s) : s.quickUnreadable
}

// What finished in the last `days` days (from the journal), what is open and what waits.
const buildReport = async ($: EngineInterface, days: number): Promise<string> => {
  const at = await $.clock.now()
  const path = await progressPath($)
  const months = [...new Set([journalPath(path, previousMonth(at)), journalPath(path, at)])]
  const parts = (await Promise.all(months.map(one => partsOf($, one)))).flat()
  const texts = await Promise.all(parts.map(one => readText($, one).catch(() => '')))

  return progressReport(texts.flatMap(parseJournal), (await read($, snapshot)).projects, await mineOf($), at, days, await wordsOf($))
}

// Shows `text` under the pane's box, copied to the clipboard when the surface allows.
const showCopied = async ($: EngineInterface, question: string, text: string, surface?: RenderSurface): Promise<PressOutcome> => {
  const copied = await $.ui
    .copy(surface === undefined ? { text } : { text, surface })
    .then(result => result.isCopied)
    .catch(() => false)
  await update($, answer, () => ({ question, text, isAsking: false, copied }))
  const s = await wordsOf($)
  return copied ? { text: s.copied } : { text: s.pressCopyFallback, copyText: text, tone: 'alert' }
}

// The language from the five places it can come from (strings.ts resolveLang).
const settleLang = async ($: EngineInterface, options: PluginOptions, preference?: Lang | null): Promise<void> => {
  const settings = (await $.settings.read().catch(() => ({}))) as { language?: unknown }
  const stored = preference === undefined ? await $.store.get('lang') : preference
  const locale = (options as { locale?: unknown }).locale ?? (typeof Intl !== 'undefined' ? Intl.DateTimeFormat().resolvedOptions().locale : undefined)
  const chosen = resolveLang(options.language, stored, settings.language, await $.env.get('LANG'), locale)
  langInUse = chosen
  await update($, lang, () => chosen)
}

// Each press reads the last saved setting, even when an earlier save failed.
const saveSetting = <T,>(job: () => Promise<T>): Promise<T> => {
  const run = settingSaves.then(job, job)
  settingSaves = run.catch(() => undefined)
  return run
}

const setNotify = ($: EngineInterface, requested?: boolean): Promise<boolean> => saveSetting(async () => {
  const isOn = requested ?? !(await isNotifying($))
  if (isOn) await $.store.delete('notifyOff')
  else await $.store.set('notifyOff', true)
  isNotifyOff = !isOn
  await update($, isNotifyOn, () => isOn)
  return isOn
})

const settle = async ($: EngineInterface, own: Conversation, isWriteBlocking = true): Promise<void> => {
  const at = await $.clock.now()
  await saveMine($, own, mirror => {
    const isReplied = mirror.replied !== undefined && Number.isFinite(mirror.replied) && mirror.replied >= (mirror.updated ?? 0)
    return {
      ...mirror,
      state: stateOf(mirror, own.isTurnRunning),
      isTurnRunning: own.isTurnRunning,
      updated: at,
      ...(isReplied ? { replied: at } : {}),
    }
  })
  const writing = queueWrite($, own)
  if (isWriteBlocking) await writing
}

// A press queues a turn; two presses before the first turn starts used to queue two.
const sendingOwn = new Map<string, Promise<PromptSubmitResult>>()

// A prompt of this plugin's own, run as a turn once the session is idle. It is not the
// person's message, even when another plugin's hook took theirs without passing it on, and
// it skips this plugin's own prompt.submit hook.
const submitOwn = ($: EngineInterface, text: string): Promise<PromptSubmitResult> => {
  const sending = sendingOwn.get(text)
  if (sending !== undefined) return sending
  conversation.nextTurnNotification = false

  const sent = $.prompt.submit({ text })
  sendingOwn.set(text, sent)
  const clear = (): void => {
    if (sendingOwn.get(text) === sent) sendingOwn.delete(text)
  }
  sent.then(clear, clear)
  return sent
}

// Keep the question intact in the file until Claude reports again.
const replyHere = async ($: EngineInterface, own: Conversation, at: number): Promise<void> => {
  const mirror = await mineOf($, own)
  if (mirror === null || noteChatReply(mirror, at) === mirror) return
  await saveMine($, own, one => noteChatReply(one, at), true)
  await settle($, own, false)
}

// A real list report can replace the old task entirely. Publish its closure
// while the ledger can still match the original question's words and revision.
const publishChatSettlement = async ($: EngineInterface, own: Conversation, mirror: ProgressMirror | null): Promise<void> => {
  if (mirror?.replied === undefined) return
  await saveMine($, own, settleChatReply, true)
  await queueWrite($, own)
}

// POSIX only: a folder that only this account can reach, and in it, when named, a plain file of its own.
const OWN_ADDRESS = "const fs=require('fs');const[d,f]=process.argv.slice(1);const a=fs.statSync(d),u=process.getuid();const b=f&&fs.lstatSync(f);process.exit(a.isDirectory()&&a.uid===u&&(a.mode&63)===0&&(!b||b.isFile()&&b.uid===u)?0:1)"
const isOwnAddress = async ($: EngineInterface, ...paths: string[]): Promise<boolean> =>
  (await $.process.run(['node', '-e', OWN_ADDRESS, '--', ...paths], { timeoutMs: 5000 }).catch(() => null))?.exitCode === 0

// Where the running page left its address, or null: no page, or nothing this account can trust.
const readAddress = async ($: EngineInterface, progress?: string): Promise<BoardAddress | null> => {
  const path = progress ?? await progressPath($)
  const key = addressKey(path)
  if (key === null) return null
  const isWin = await isWindows($, path)
  const home = ((await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME')) ?? '')
  const runtime = await $.env.get('XDG_RUNTIME_DIR')
  const isRuntimeOwn = !isWin && runtime !== undefined && runtime !== '' && await isOwnAddress($, runtime)
  const folder = addressFolder(isWin, home, runtime, isRuntimeOwn)
  if (folder === null) return null
  const file = [folder, addressFileName(key)].join(isWin ? '\\' : '/')
  const found = await $.fs.stat(file).catch(() => undefined)
  if (found === undefined || found.isLink || found.kind !== 'file') return null
  if (!isWin && !(await isOwnAddress($, folder, file))) return null

  return parseAddress(await $.fs.read(file), key)
}

const receiverSurface = async ($: EngineInterface): Promise<string> => {
  if (!hasDesktopSurface) {
    const surfaces = await surfacesOf($)
    if (surfaces?.includes('desktop') === true) hasDesktopSurface = true
  }
  return hasDesktopSurface ? SURFACE_IDS.claudeDesktop : SURFACE_IDS.claude
}

const makeReceiver = ($: EngineInterface): Receiver => createReceiver({
  session: () => $.session.id(),
  surface: () => receiverSurface($),
  address: () => readAddress($),
  call: async (address, action, body) => {
    const asked = $.http.fetch(`${address.origin}/api/messages/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board-token': address.token },
      body: JSON.stringify(body),
    })
    const hung = $.clock.sleep(HUB_MS).then(() => { throw new Error('HUB_TIMEOUT') })
    const { status, text } = await Promise.race([asked, hung])
    return { status, json: JSON.parse(text) as unknown }
  },
  isBusy: () => conversation.isTurnRunning,
  now: () => $.clock.now(),
  submit: text => $.prompt.submit({ text }),
  load: () => read($, receiverState),
  save: state => update($, receiverState, () => state),
})

const ensureReceiver = ($: EngineInterface): void => {
  if (receiver !== null) return
  const own = makeReceiver($)
  receiver = own
  receiverTimer?.cancel()
  receiverTimer = $.clock.every(RECEIVER_MS, () => {
    own.tick().catch(() => undefined)
  })
}

// A run whose surface list now says desktop is the Code tab's session (#1833). Checked at the start, at each poll and at
// each turn's end, since the surface can show after session.start. A mirror still marked a run while the session is
// not one (a reload keeps the held mirror, and the surface may show between turns) stops being a run and is written at
// once, so a question a turn already ended on reaches the page without waiting for another turn. Only the held mirror
// changes: a load marks the session again from isRunSession, so the saved copy's mark is never read back, and a save
// here could land after a turn summary's save and put back the mirror from before its question.
const checkDesktopSurface = async ($: EngineInterface, surfaces?: readonly unknown[] | null): Promise<void> => {
  if (isRunSession) {
    // A run Claude Code started from one of its shells stays a run, whatever its surfaces say (#1842).
    if (isShellChild) return
    const list = surfaces === undefined ? await surfacesOf($) : surfaces
    if (list?.includes('desktop') !== true) return
    isRunSession = false
    // The Code tab's session is the person's: it gets its own surface id and a receiver from here on (#1842).
    hasDesktopSurface = true
    isInteractiveSession = true
    ensureReceiver($)
  }
  // The surface is the process's, so this is about whichever conversation goes on now.
  const own = conversation
  if ((await mineOf($, own))?.isRun !== true) return
  await updateMirror($, own, one => withRunMark(one, false))
  await queueWrite($, own)
}

// What the app and Claude Code put in this process's environment (`isCodeTabEnv`, `isShellChildEnv`); a read that fails
// keeps a run a run.
const sessionEnvOf = async ($: EngineInterface): Promise<SessionEnv> => {
  const [entrypoint, claudeCode, childSession] = await Promise.all([
    readEntryPoint(() => $.env.get('CLAUDE_CODE_ENTRYPOINT')),
    readMarker(() => $.env.get('CLAUDECODE')),
    readMarker(() => $.env.get('CLAUDE_CODE_CHILD_SESSION')),
  ])
  return { entrypoint, claudeCode, childSession }
}

export const register: Register = (on, options) => {
  on('session.start', async ($, e, next) => {
    const own = conversation
    isInteractiveSession = e.isInteractive !== false
    hasDesktopSurface = isInteractiveSession && e.surface === 'desktop'
    isRunSession = !isInteractiveSession
    // A run counts as started from a shell until its environment says otherwise, so no surface check promotes it first.
    isShellChild = isRunSession
    // Started before anything is awaited: a slow start must not cost the session its address.
    // Each tick looks for the page itself; none of it runs inside this hook's budget.
    receiver = null
    receiverTimer?.cancel()
    receiverTimer = null
    if (isInteractiveSession) ensureReceiver($)
    // A run is the desktop app's Code tab's own session when it starts on the desktop surface or the app's entry point
    // marks it, unless Claude Code started it from one of its shells (#1842). Read before the mirror loads, so the tab's
    // session is never held as a run.
    if (isRunSession) {
      const env = await sessionEnvOf($)
      isShellChild = isShellChildEnv(env)
      if (!isShellChild && (e.surface === 'desktop' || isCodeTabEnv(env))) {
        hasDesktopSurface = true
        isInteractiveSession = true
        isRunSession = false
        ensureReceiver($)
      }
    }
    pendingCache = null
    progressChangedAt = null
    heldInboxQuestions.clear()
    heldInboxQuestionsAt = null
    // A question pass an earlier session left held is that session's: it does not hold this
    // one's passes back.
    questionsRunning = null
    questionPassing = null
    // The status line belongs to this session: a new session announces it
    // even when it reads the same as the last one's, or a restart with an
    // unchanged status never re-emits it (#1406).
    lastStatus = undefined
    progressCutSettled = false
    questionFailures = 0
    questionRaces = 0
    questionFailedSince = null
    inboxSeen = -1
    inboxListed = 0
    // A store identity belongs to the session that found it.
    ownStoreFile = null
    ownStoreMiss = null
    knownPath = await findProgressPath($)
    await settleLang($, options)
    const words = await wordsOf($)
    await $.command.register({ name: 'progress', description: words.commandDescription, argumentHint: words.commandHint })
    await registerOrLog($, 'the /agent-board command', () => $.command.register({ name: 'agent-board', description: words.liveBoardCommandDescription }))
    // A refused repeat (a host that keeps the tool from an earlier start) keeps the name it gave then.
    await isDoneWithin($, registerOrLog($, 'the agent-board tool', () => $.tool.register({ name: 'agent-board', description: words.liveBoardToolDescription, whenToUse: words.liveBoardToolWhen, inputSchema: boardToolInput(words) })).then(registered => { boardToolName = registered?.tool ?? boardToolName }), HUNG_MS)
    sendingOwn.clear()
    await detectHere($)
    await loadMine($, own, e.cwd)
    isNotifyOff = null
    await update($, isNotifyOn, () => true)
    const isOff = (await $.store.get('notifyOff')) === true
    // A press that came while this was read stands.
    isNotifyOff ??= isOff
    if (isNotifyOff) await update($, isNotifyOn, () => isNotifyOff !== true)
    await readTheme($)
    const journalKeys = new Set([...(await $.store.keys().catch(() => [])), ...pendingJournals.keys()])
    for (const key of journalKeys) {
      if (key.startsWith('pendingJournal:')) await journal($, [], key)
    }
    await countToday($)
    const storedOpen = await $.store.get('opened')
    await update($, opened, () => (Array.isArray(storedOpen) ? storedOpen.filter((one): one is string => typeof one === 'string') : []))
    const seen = await loadDoneSeen($, await $.store.keys(), await $.clock.now())
    await update($, doneSeen, () => seen)
    const tools = await $.tool.list().catch(() => [])
    const hasTools = tools.length === 0 || tools.some(tool => tool.name === 'TaskCreate' || tool.name === 'TodoWrite')
    await update($, hasTaskTools, () => hasTools)
    hasPaneOpenAnswer = false
    const startSurfaces = await surfacesOf($)
    hasNoPaneSurface = startSurfaces?.length === 0
    await checkDesktopSurface($, startSurfaces).catch(() => undefined)
    await isDoneWithin($, poll($), HUNG_MS)
    await isDoneWithin($, retainInboxQuestions($, [], true).catch(async () => pendingQuestionsProblem($, true)).catch(() => undefined), HUNG_MS)
    const startedAt = await $.clock.now()
    await update($, now, () => startedAt)
    await pruneStore($, startedAt, 1, RETENTION.pruneStartReads).catch(() => undefined)
    await refreshPruned($, startedAt)
    // Work left running past a dispatch can outlive the module (a reload, the end): its
    // rejections are dropped rather than left unhandled.
    $.clock.every(POLL_MS, () => {
      const own = conversation
      checkDesktopSurface($).then(() => finishApproval($, own)).then(() => poll($, true)).catch(() => undefined).then(() => retainInboxQuestions($)).catch(async () => pendingQuestionsProblem($, true)).catch(() => undefined)
    })
    const startArchive = enqueue(() => archiveOld($)).catch(() => undefined)
    let isFirstInboxLook = true
    $.clock.every(INBOX_MS, () => {
      const draining = drainInbox($).catch(() => undefined)
      // The page's message store is looked at here, every 5 s, not on the 2 s poll, which keeps its file budget (#1296).
      progressPath($).then(path => pollQueuedStore($, path)).catch(() => undefined)
      if (isFirstInboxLook) {
        isFirstInboxLook = false
        // The start's trim waits for the first look at the inbox and the start's archive, so
        // neither waits on it (#416).
        draining.then(() => startArchive).then(() => trimQuestionFiles($)).catch(() => undefined)
      }
    })
    $.clock.every(TICK_MS, () => {
      $.clock
        .now()
        .then(async at => {
          await update($, now, () => at)
          // A new day starts the count over.
          if (localDay(at) !== countedDay) await countToday($)
          await refreshStatus($)

          // A date turns due at midnight with nothing in the file changing.
          await remind($)
        })
        .catch(() => undefined)
    })
    // Checks still running are looked at again until they finish.
    $.clock.every(PR_MS, () => {
      const own = conversation
      mineOf($, own)
        .then(mirror => (mirror?.pr?.ci === 'pending' ? refreshPr($, own) : undefined))
        .catch(() => undefined)
    })
    $.clock.after(1, () => {
      refreshPr($, conversation).catch(() => undefined)
    })
    sweepFiles($).catch(() => undefined)
    // A session left open for days still clears out old work.
    $.clock.every(ARCHIVE_MS, () => {
      enqueue(() => archiveOld($)).then(() => trimQuestionFiles($)).catch(() => undefined)
      moveOldMonths($).catch(() => undefined)
      sweepFiles($).catch(() => undefined)
      $.clock.now().then(at => pruneStore($, at, 10)).catch(() => undefined)
    })
    if ((await $.store.get('closedByPerson')) !== true) {
      $.ui
        .open({ id: PANE, title: words.paneTitle })
        .then(opened => {
          isPaneOpen = opened.isPlaced
          hasNoPaneSurface = hasNoPaneSurfaceIn(opened)
          hasPaneOpenAnswer = isPlacementAnswer(opened)
          return refreshStatus($)
        })
        .catch(() => undefined)
    } else {
      await refreshStatus($)
    }

    startAutoConnect($, options)
    return next(e)
  })

  on('command.run', { command: 'progress' }, async ($, e) => {
    const own = conversation
    const arg = e.args.trim()
    const language = /^(?:lang|language|語言|语言)\s*(\S*)$/i.exec(arg)
    if (language !== null) {
      const wanted = language[1] ?? ''
      const preference = wanted.toLowerCase() === 'auto' ? null : langOf(wanted)
      if (preference === null && wanted.toLowerCase() !== 'auto') return { text: (await wordsOf($)).langUnknown }
      const hasOwnData = await ownConnectData($)
      if (!hasOwnData) {
        if (preference === null) await $.store.delete('lang')
        else await $.store.set('lang', preference)
      }
      await settleLang($, options, hasOwnData ? preference : undefined)
      $.ui.invalidate('ui.render')
      await refreshStatus($)
      // The board script and the board commands take the language just settled, `auto`
      // included, at once and at every later connect, so a session in another language, or a
      // `/progress connect` run by hand with autoConnect off, leaves them so.
      try {
        if (hasOwnData) return { text: (await wordsOf($)).langSet }
        await connectAgents($, 'language', options, { boardLang: (await wordsOf($)).lang })
        await autoConnect($, options)
      } catch (error) { return { text: workerFailure(await wordsOf($), workerProblem(error)) } }

      return { text: (await wordsOf($)).langSet }
    }
    const s = await wordsOf($)
    // One style for every surface (#1085): the pick is the `style` key of the board's settings file,
    // which the page and the terminal board read too.
    const styleArg = /^(?:style|樣式|样式)\s*(\S*)$/i.exec(arg)
    if (styleArg !== null) {
      const style = barStyleFrom(styleArg[1] ?? '')
      if (style === null) return { text: s.barStyleUnknown }
      const file = settingsPath(await progressPath($))
      // A file that is a link or a folder, cannot be read, or does not read as JSON, is left as it is.
      // The host's own file calls follow a link and wait on a FIFO, so Node reads and writes it (#1276).
      // The change is worked out from the file as it is read just before the write; when another save got
      // in between, the write is refused and the change is worked out again, so that save is kept.
      let lockLeft: string | undefined
      for (let attempt = 0; ; attempt++) {
        if (attempt >= 4) return { text: s.pressFailed }
        const found = await $.process.run(['node', '-e', SETTINGS_READ, '--', file], { timeoutMs: 10000 }).catch(() => null)
        let current: { kind?: unknown; text?: unknown } | null = null
        if (found?.exitCode === 0 && !found.isStdoutTruncated) {
          try { current = JSON.parse(found.stdout) as { kind?: unknown; text?: unknown } } catch {}
        }
        if (current === null || (current.kind !== 'missing' && current.kind !== 'unsafe' && current.kind !== 'ok')) return { text: s.pressFailed }
        if (current.kind === 'unsafe') return { text: s.barStyleUnsafe }
        const base = current.kind === 'ok' && typeof current.text === 'string' ? current.text : null
        const next = withBarStyle(base, style)
        if (next === null) return { text: s.barStyleUnreadable }
        // The texts go on stdin: process arguments can be listed by other users, and the file is private.
        const wrote = await $.process.run(['node', '-e', SETTINGS_WRITE, '--', file, base === null ? 'missing' : 'ok'], { timeoutMs: 10000, stdin: JSON.stringify({ next, base }) }).catch(() => null)
        if (wrote?.exitCode === SETTINGS_UNSAFE) return { text: s.barStyleUnsafe }
        if (wrote?.exitCode === SETTINGS_CHANGED) continue
        if (wrote?.exitCode === SETTINGS_LOCKED && !wrote.isStdoutTruncated) return { text: s.settingsLocked(wrote.stdout) }
        if (wrote?.exitCode === SETTINGS_LOCK_LEFT && !wrote.isStdoutTruncated) { lockLeft = wrote.stdout; break }
        if (wrote?.exitCode !== 0) return { text: s.pressFailed }
        break
      }
      await update($, barStyle, () => style)
      $.ui.invalidate('ui.render')
      return { text: `${s.barStyleSet(barStyleName(style, s))}${lockLeft === undefined ? '' : ` ${s.settingsLockLeft(lockLeft)}`}` }
    }
    if (/^(整理|archive|tidy)$/i.test(arg)) {
      const moved = await enqueue(() => archiveOld($, true)).catch(() => null)
      if (moved === null) return { text: s.tidyUnreadable }
      await trimQuestionFiles($).catch(() => undefined)

      return { text: moved === 0 ? s.tidyNothing : s.tidyMoved(moved) }
    }
    if (/^(open|window|html|視窗|窗口|網頁|网页)$/i.test(arg)) {
      const { path } = await read($, snapshot)
      return showBoardPage($, path || (await progressPath($)), s, s.boardPageOpened, true)
    }
    if (/^(同步|sync)$/i.test(arg)) {
      await resync($, own)
      await settle($, own)
      await refreshPr($, own)

      return { text: s.synced }
    }
    const connect = /^(?:connect|接上|连接|連接)\s*(remove|off|拿掉|去掉|移除|status|狀態|状态)?$/i.exec(arg)
    // What the last connect found, agent by agent; it writes nothing.
    if (connect !== null) {
      try {
        const mode = /^(status|狀態|状态)$/i.test(connect[1] ?? '') ? 'status' : connect[1] !== undefined ? 'remove' : 'connect'
        // Status describes the finished startup attempt, including a skipped gate.
        if (mode === 'status') await backgroundConnect
        const hasOwnData = await ownConnectData($)
        if (mode === 'status' && hasOwnData) {
          const setup = setupSeed(await $.store.get('ownSetupState'))
          return { text: [await ownConnectConfig($) ? s.setupOwnData : await $.store.get('autoConnectOff') === true || (await connectRecord($))?.disabled === true ? s.setupRemoved : s.setupProgressAutoOff, ...(setup === undefined ? [] : setupLines(setup, s))].join('\n') }
        }
        const reply = await connectAgents($, mode, options)
        if (hasOwnData) {
          if (reply.state.setup === undefined) await $.store.delete('ownSetupState')
          else await $.store.set('ownSetupState', reply.state.setup)
        }
        if (mode === 'status') {
          const text = reply.state.setup === undefined ? reply.state.disabled ? s.setupRemoved : s.setupNoState : setupLines(reply.state.setup, s).join('\n')
          return { text: await read($, hasPendingQuestionsProblem) ? `${text}\n${s.inboxQuestionNotKept}` : text }
        }
        return { text: reply.result?.text ?? s.setupNoState }
      } catch (error) { return { text: workerFailure(s, workerProblem(error)) } }
    }
    const add = /^(?:加|新增|add|[+＋])\s*(.*)$/is.exec(arg)
    if (add !== null) return { text: await quickAdd($, add[1] ?? '') }
    if (/^(週報|周报|今天|report|weekly|today)$/i.test(arg)) {
      const text = await buildReport($, /^(今天|today)$/i.test(arg) ? 1 : 7)
      const copied = await $.ui
        .copy({ text })
        .then(result => result.isCopied)
        .catch(() => false)

      return { text: copied ? `${text}\n\n${s.copiedSuffix}` : text }
    }
    const toggle = /^(?:通知|notify|notifications)\s*(開|關|开|关|on|off)?$/i.exec(arg)
    if (toggle !== null) {
      const word = toggle[1]?.toLowerCase()
      try {
        const isOn = await setNotify($, word === undefined ? undefined : word === '開' || word === '开' || word === 'on')
        return { text: isOn ? s.notifyOn : s.notifyOff }
      } catch { return { text: s.settingSaveFailed } }
    }
    await poll($)
    await $.store.delete('closedByPerson')
    const opened = await $.ui.open({ id: PANE, title: s.paneTitle, focus: true })
    isPaneOpen = opened.isPlaced
    hasNoPaneSurface = hasNoPaneSurfaceIn(opened)
    hasPaneOpenAnswer = isPlacementAnswer(opened)
    await refreshStatus($)
    const { path } = await read($, snapshot)

    if (opened.isPlaced) return { text: s.paneOpened }
    // This open's own answer decides; the footer's flag may already follow a newer roster.
    if (!hasNoPaneSurfaceIn(opened)) return { text: s.paneNotOpened(opened.reason) }
    const progress = path || (await progressPath($))
    return showBoardPage($, progress, s, s.livePageOpened)
  })

  on('command.run', { command: 'agent-board' }, async $ => openBoard($))

  // Who wrote a prompt is known here, not at turn.start: only the person's own message answers
  // what waits on them. A pane button's answer is marked when it is pressed.
  on('prompt.submit', async ($, e, next) => {
    const own = conversation
    const at = isPersonsAnswer(e) ? await $.clock.now() : undefined
    if (e.turnId === undefined) {
      own.nextTurnNotification = e.origin.kind === 'task-notification'
    }
    const typed = at === undefined || !own.isResumed ? null : { at, isIn: false }
    if (typed !== null) own.typed.push(typed)
    const entered = await next(e)
    if (entered.drop !== undefined) {
      own.nextTurnNotification = undefined
    }
    // A queued prompt can arrive inside another turn and still be the person's reply.
    else if (at !== undefined) {
      // One that waited for its turn to end has begun a turn of its own meanwhile, and is what that turn is about.
      if (e.turnId !== undefined && e.turnId === own.mainTurn) own.hasLaterReply = true
      // The first one after a /resume comes before the row: its turn notes the reply then.
      if (typed !== null) typed.isIn = true
      await replyHere($, own, at)
    }
    else if (e.turnId !== undefined && e.origin.kind === 'task-notification')
      changeJobs($, own, jobs => finishBackgroundJob(jobs, e.text, true, own.isTurnRunning, own.endedJobs))

    return entered
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    const own = conversation
    journal($).catch(() => undefined)
    own.isTurnRunning = true
    own.isSessionOver = false
    await dropApproval($, own)
    own.hasTurnBackgroundLaunch = false
    own.observedTurnTools = []
    own.turnAsk = null
    own.hasReadBoard = false
    own.hasTurnDialog = false
    own.hasLaterReply = false
    own.mainTurn = e.turnId
    own.turnBackgroundJobIds = new Set()
    own.turnBackgroundLaunchesWithoutId = 0
    // A board message's turn: neither what it said nor what Claude answered joins the board's
    // own records. Only its ACK goes back, as the message's receipt.
    const isDelivery = (await receiver?.turnStarted(e.text, e.turnId).catch(() => false)) === true
    // The question it answers leaves the pane now, not at the next look at the store up to 5 s later (#2302).
    if (isDelivery) progressPath($).then(path => pollQueuedStore($, path)).catch(() => undefined)
    own.turnPrompt = isDelivery ? '' : e.text.trim()
    const isNotification = own.nextTurnNotification
    own.nextTurnNotification = undefined
    if (isNotification !== false) changeJobs($, own, jobs => finishBackgroundJob(jobs, e.text, isNotification === true, false, own.endedJobs))
    await summarySaved($, own)
    if (!isInteractiveSession) await checkDesktopSurface($)
    if (own.rowName !== '') await beginRow($, own).catch(() => undefined)
    if (own.isResumed) {
      const typed = own.typed.splice(0).filter(one => one.isIn).at(-1)
      if (typed !== undefined) await replyHere($, own, typed.at)
      if (own.hasApprovalStep) await dropApproval($, own)
    }
    let mirror = await readMine($, own)
    // A session finds its process at each turn: a record that was not there at load, or a newer one for
    // this session (a resume leaves the old process's record beside the new one's), replaces what the
    // block names, and a record that is gone leaves the newest one that is left (#2550). Once the block
    // names a process, only a record changes it: no readable record keeps what the block names, rather
    // than the worker's own process standing in for it until a record reads again.
    if (mirror !== null && (mirror.agent || 'claude') === 'claude') {
      const recorded = await sessionRecordClaim($).catch(() => null)
      const identity = turnClaim(mirror.agentPid, recorded, recorded === null && mirror.agentPid === undefined ? await workerClaim($).catch(() => null) : null)
      if (identity !== null && (identity.pid !== mirror.agentPid || identity.started !== mirror.agentStarted || identity.host !== mirror.host)) {
        await saveMine($, own, one => withAgentIdentity(one, identity), true).catch(() => undefined)
        mirror = await readMine($, own)
      }
    }
    if (mirror?.state === 'ended') {
      await saveMine($, own, one => ({ ...one, state: 'working' }))
      mirror = await readMine($, own)
    }
    if (mirror !== null && !isDelivery && mirror.firstPrompt === '' && e.text.trim() !== '') {
      await saveMine($, own, one => ({ ...one, firstPrompt: promptKey(e.text) }))
    }
    if (mirror !== null && (mirror.tasks.length > 0 || mirror.source === 'turns')) {
      await settle($, own, false)
    } else if (mirror !== null && own.rowName === '' && (await $.store.get(`hinted:${mirror.sessionId}`)) === undefined) {
      await $.store.set(`hinted:${mirror.sessionId}`, await $.clock.now())
      const note = await othersNoteFor($)
      if (note !== null) {
        // The engine takes a plugin's row as a hidden (meta) user row; the file's words in it
        // sit in a fence, marked as data. The row has said `isMeta` since 0.12.0, which the
        // engine's types do not name, so it is built apart from the call.
        const message = { type: 'user' as const, isMeta: true, content: [{ type: 'text' as const, text: note }] }
        await $.session.append({ message }).catch(() => undefined)
      }
    }
    if (mirror !== null) {
      const pushNote = await sessionPushNoteFor($, own)
      if (pushNote !== null) {
        const message = { type: 'user' as const, isMeta: true, content: [{ type: 'text' as const, text: pushNote }] }
        await $.session.append({ message }).catch(() => undefined)
      }
    }

    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    const result = yield* next(e)
    if (receiver !== null && e.agentId === undefined && result !== undefined) await receiver.stepAnswered(e.turnId, result.answer).catch(() => undefined)
    return result
  })

  on('turn.complete', async ($, e, next) => {
    const own = conversation
    if (e.agentId !== undefined) {
      subagentEnded($, own, e.agentId)
      return next(e)
    }
    await summarySaved($, own)
    own.isTurnRunning = false
    own.turnEnd = Infinity
    $.clock.now().then(at => { own.turnEnd = at }, () => undefined)
    await dropApproval($, own)
    const ended = (await receiver?.turnEnded(e.turnId, e.answer, e.isAborted).catch(() => undefined)) ?? undefined
    const isDelivery = ended?.isDelivery === true
    await checkDesktopSurface($).catch(() => undefined)
    // What a turn that only read the board says at its end may quote another agent, so it is no question of its own. Asking
    // the board what needs you answers no question of this conversation either (#884); a dialog or a later message does.
    const isBoardOnly = own.hasReadBoard && !own.observedTurnTools.some(tool => tool !== 'ToolSearch')
    if (isBoardOnly && !own.hasTurnDialog && !isDelivery && !own.hasLaterReply) await saveMine($, own, one => ({ ...one, replied: undefined }), true)
    const mirror = await readMine($, own)
    const hasRunningTurnBackgroundJob = (mirror?.backgroundJobIds ?? []).some(id => own.turnBackgroundJobIds.has(id)) ||
      (own.turnBackgroundLaunchesWithoutId > 0 && (mirror?.backgroundJobs ?? 0) > (mirror?.backgroundJobIds?.length ?? 0))
    changeJobs($, own, jobs => (jobs.backgroundReleases?.length ?? 0) > 0 || (jobs.backgroundReleaseCount ?? 0) > 0 ? { ...jobs, backgroundReleases: [], backgroundReleaseCount: 0 } : jobs)
    // A board message's ACK stays off the board, but a question its reply ends on waits on the
    // person like any turn's, so answering from the board can go on past one round (#1050).
    const box = e.isAborted || isBoardOnly ? null : own.turnAsk
    const question = e.isAborted || isBoardOnly ? null : box ?? lastQuestion(isDelivery ? e.answer.replace(/^\s*ACK \S+[ \t]*/, '') : e.answer)
    // No Task list: the turn becomes steps.
    const isSummedUp = mirror !== null && !e.isAborted && !isDelivery && !isBoardOnly && (mirror.tasks.length === 0 || mirror.source === 'turns')
    // There the box's question is a step at once; no summary has to find it.
    const boxAsks = own.boxAsks
    if (box !== null && (isSummedUp || (mirror?.tasks.length ?? 0) > 0)) own.boxAsks += 1
    const cardAsk = isSummedUp ? box : null
    const askOnCard = async (asked: string): Promise<void> => {
      const [words, now] = await Promise.all([wordsOf($), $.clock.now()])
      await saveMine($, own, one => applyDigest(one, boxDigest(asked), now, words, hasRunningTurnBackgroundJob))
    }
    if (mirror !== null && mirror.tasks.length > 0) {
      const branch = await branchName($)
      const hasReport = !isDelivery && !e.isAborted && (box !== null || e.answer.trim() !== '')
      // A board answer Claude acknowledged settles the one question it answers, as the person's own reply does (#2015),
      // here and now: before the follow-up question below is recorded, and never at a later poll.
      const answers = isDelivery && !e.isAborted ? ended?.answers ?? null : null
      const answered = answers === null ? null : await answeredBy($, answers, mirror)
      await saveMine($, own, one => ({ ...(hasReport ? settleChatReply(one) : answered === null ? one : settleBoardAnswer(one, task => questionToken(task) === answered)), branch }), true)
      // A turn that ended on a question waits on the person even if Claude did not mark it.
      if (question !== null && (mirror.source === 'tasks' || isDelivery)) await saveMine($, own, one => markAsked(one, question, hasRunningTurnBackgroundJob))
      if (cardAsk !== null) await askOnCard(cardAsk)
      await settle($, own)
      if (!mirror.isTitleFinal) {
        $.clock.after(1, () => {
          nameTask($, own).catch(() => undefined)
        })
      } else if (needsRefresh(mirror)) {
        $.clock.after(1, () => {
          refreshName($, own).catch(() => undefined)
        })
      }
    }
    if (mirror !== null && mirror.tasks.length === 0 && (mirror.source === 'turns' || cardAsk !== null)) {
      if (cardAsk !== null) await askOnCard(cardAsk)
      await settle($, own)
    }
    // A turn that changed something, or any turn once the session is tracked, is summed up.
    if (mirror !== null && isSummedUp) {
      const hasWork = mirror.source === 'turns' || own.hasTurnBackgroundLaunch || isWork(own.observedTurnTools) || own.observedTurnTools.length >= 2 || isWork(turnTools(await $.session.messages().catch(() => [])))
      if (hasWork) {
        const prompt = own.turnPrompt
        $.clock.after(1, () => {
          digestTurn($, own, prompt, e.answer, hasRunningTurnBackgroundJob, boxAsks).catch(() => undefined)
        })
      }
    }
    $.clock.after(1, () => {
      refreshPr($, own).catch(() => undefined)
    })

    return next(e)
  })

  on('agent.spawn', async ($, e, next) => {
    if (e.parentAgentId !== undefined || !e.background || e.isTeammate === true || e.workflow !== undefined) return next(e)
    const own = conversation
    const session = own.endedSessions
    const ended = new Set<string>()
    own.openStarts.add(ended)
    try {
      const ran = await next(e)
      if (ran.deny === undefined) {
        if (e.tool_use_id && ran.agentId !== undefined) subagentStarted($, own, ran.agentId, e.tool_use_id, session, ended)
        else jobStarted($, own, e.tool_use_id, session)
      }
      return ran
    } finally {
      own.openStarts.delete(ended)
    }
  })

  on('tool.call', async ($, e, next) => {
    const own = conversation
    // The agent's way to the same board (the Skill tool cannot run a command). The host names a
    // registered tool itself, so the call is matched against the name register answered; the
    // engine takes one hook without a matcher, so it is answered here.
    if (boardToolName !== null && e.tool === boardToolName) {
      const part = (e as { read?: unknown }).read
      if (part === undefined) return { result: (await openBoard($)).text }
      if (part !== 'now' && part !== 'all') return { result: (await wordsOf($)).boardReadFailed('UNKNOWN_READ'), isError: true }
      if (e.agentId === undefined) own.hasReadBoard = true
      return answerFromBoard($, part === 'all')
    }
    if (e.agentId !== undefined) return next(e)
    const session = own.endedSessions
    const turn = own.mainTurn
    const ran = await next(e)
    if (e.tool_use_id) own.checkedCalls.delete(e.tool_use_id)
    // Answered, declined or failed: the dialog this call waited on is over.
    if (e.tool_use_id && own.pendingApprovals.has(e.tool_use_id)) await dropApproval($, own, e.tool_use_id)
    if (ran.deny !== undefined || ran.isError === true) return ran
    if (e.tool === 'AskUserQuestion') own.hasTurnDialog = true
    else if (e.tool !== 'TaskList') own.observedTurnTools.push(e.tool)
    // A call of a turn that was stopped can end in the next one.
    if (e.tool === BOX_TOOL && own.mainTurn === turn) own.turnAsk = boxQuestion(e)
    if (e.tool === 'Agent' || !('run_in_background' in e) || e.run_in_background !== true) return ran
    jobStarted($, own, e.tool_use_id, session)
    return ran
  })

  // A tool that waits for the person's yes in Claude's own dialog (#1048). Only a main-loop call the
  // person answers counts; a question or a plan has its own handling. The step comes after APPROVAL_MS,
  // so an approval answered at once never reaches the board.
  on('tool.check', async ($, e, next) => {
    const own = conversation
    const checked = await next(e)
    if (checked.decision !== 'ask' || e.approver !== 'person' || e.agentId !== undefined || !e.tool_use_id) return checked
    if (e.tool === 'AskUserQuestion' || e.tool === 'ExitPlanMode') return checked
    own.checkedCalls.set(e.tool_use_id, { tool: e.tool, input: e.input })

    return checked
  })

  // The hooks beneath may answer this for the person and take long, so the request counts before they are asked.
  on('classic.PermissionRequest', async ($, e, next) => {
    try {
      askedPerson($, e)
    } catch {
      // The dialog matters more than the step.
    }
    return next(e)
  })

  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e, next) => {
    const own = conversation
    if (e.agentId !== undefined || !('questions' in e)) return next(e)
    const call = e.tool_use_id || 'current'
    const at = await $.clock.now()
    try {
      await saveMine($, own, one => toolQuestions(one, e.questions, call, at))
      await settle($, own)
    } catch {}
    const ran = await next(e)
    // Answered, declined or failed: the native prompt is over, so its steps stop waiting. A Task
    // list session would otherwise keep a step nothing ever completes.
    await saveMine($, own, one => closeToolQuestions(one.tasks.some(task => task.id.startsWith(`ask:${call}:`)) ? markAnswered(one, one.tasks.filter(task => task.id.startsWith(`ask:${call}:`)).map(task => task.id)) : one, call)).catch(() => undefined)
    await settle($, own).catch(() => undefined)
    return ran
  })

  // Claude's own task calls, mirrored as they land. A call naming a task the mirror never
  // saw (installed mid-session, a reload) re-reads the whole list first.
  on('tool.call', { tool: 'TaskCreate' }, async ($, e, next) => {
    const own = conversation
    const ran = await next(e)
    if (e.agentId !== undefined || ran.deny !== undefined || ran.isError === true) return ran
    try {
      const id = ran.result.task.id
      const mirror = await mineOf($, own)
      await publishChatSettlement($, own, mirror)
      const highest = Math.max(0, ...(mirror?.tasks ?? []).map(task => Number(task.id) || 0))
      if (Number(id) > highest + 1) await resync($, own)
      const at = await $.clock.now()
      await saveMine($, own, one => applyTaskCreate(one, e, id, at))
      await settle($, own)
      // Named now rather than at the end of the turn, so the journal and the pane carry the
      // real name from the first finished step.
      if ((await mineOf($, own))?.isTitleFinal === false) {
        $.clock.after(1, () => {
          nameTask($, own).catch(() => undefined)
        })
      }
    } catch {
      // The tool already ran; a failed mirror update must not touch its result.
    }

    return ran
  })

  on('tool.call', { tool: 'TaskUpdate' }, async ($, e, next) => {
    const own = conversation
    const ran = await next(e)
    if (e.agentId !== undefined || ran.deny !== undefined || ran.isError === true) return ran
    try {
      const mirror = await mineOf($, own)
      await publishChatSettlement($, own, mirror)
      if (mirror !== null && !mirror.tasks.some(task => task.id === e.taskId)) await resync($, own)
      const at = await $.clock.now()
      await saveMine($, own, one => applyTaskUpdate(one, e, at))
      await settle($, own)
    } catch {
      // The tool already ran; a failed mirror update must not touch its result.
    }

    return ran
  })

  on('tool.call', { tool: 'TodoWrite' }, async ($, e, next) => {
    const own = conversation
    const ran = await next(e)
    if (e.agentId !== undefined || ran.deny !== undefined || ran.isError === true) return ran
    try {
      await publishChatSettlement($, own, await mineOf($, own))
      const at = await $.clock.now()
      await saveMine($, own, one => applyTodoWrite(one, e.todos, at))
      await settle($, own)
    } catch {
      // The tool already ran; a failed mirror update must not touch its result.
    }

    return ran
  })

  // Compaction: the summarizer is told to keep the list, and the conversation it leaves
  // gets a short note of where things stand, so the next step is not lost.
  on('session.compact', async ($, e, next) => {
    const own = conversation
    const mirror = await mineOf($, own)
    const note = mirror === null || e.agentId !== undefined ? null : resumeNote(mirror, await wordsOf($))
    if (note === null) return next(e)
    const keep = (await wordsOf($)).compactKeep
    const out = await next({ ...e, instructions: [e.instructions, keep].filter(Boolean).join('\n') })
    if (out.skip !== undefined || e.trigger === 'precompute') return out
    // The summary leads what the compaction keeps; a line of it goes into the block.
    const summary = out.messages[0]?.text ?? ''
    $.clock.after(1, () => {
      writeHandoff($, own, summary).catch(() => undefined)
    })

    return { ...out, messages: [...out.messages, { role: 'user' as const, text: note, toolUses: [] }] }
  })

  on('session.end', async ($, e, next) => {
    const own = conversation
    // After a /clear or a resume the process goes on, as a rule under another id, with no session.start. What begins from here on is that
    // conversation's.
    const isGoingOn = e.reason === 'clear' || e.reason === 'resume'
    if (isGoingOn) conversation = newConversation(e.sessionId, e.reason === 'resume')
    await summarySaved($, own, SUMMARY_END_MS)
    const hadJobs = (own.background?.backgroundJobs ?? 0) > 0
    own.background = noJobs()
    own.endedSessions += 1
    own.isSessionOver = true
    own.subagentJobs.clear()
    own.endedJobs.clear()
    own.openStarts.clear()
    await dropApproval($, own)
    await journal($)
    const mirror = await mineOf($, own)
    // The mirror can still name a job whose end could not be saved, and the board one that ended after the last turn.
    if (mirror !== null && (mirror.tasks.length > 0 || hadJobs || (mirror.backgroundJobs ?? 0) > 0 || mirror.source === 'turns')) {
      const at = await $.clock.now()
      await saveMine($, own, one => ({ ...one, state: endedState(one), isTurnRunning: false, updated: at }))
      await queueWrite($, own)
    }
    // The timer goes on for the next conversation and registers its id. Last, and bounded: this hook's time is short, and a
    // session that could not say goodbye is gone from the board when its lease ends.
    if (!isGoingOn) {
      receiverTimer?.cancel()
      receiverTimer = null
    }
    if (receiver !== null) await isDoneWithin($, receiver.end().catch(() => undefined), RECEIVER_END_MS)
    if (!isGoingOn) receiver = null

    return next(e)
  })

  // The rule rides the system prompt while the session has a Task list to follow; static
  // text after the shared sections, so the prompt cache keeps it.
  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    const hasList = e.tools.includes('TaskCreate') || e.tools.includes('TodoWrite')
    if (!hasList || composed.sections.some(section => section.id === RULE_ID)) return composed

    const rule = RULES[await currentLang($)]

    return { sections: [...composed.sections, { id: RULE_ID, text: rule, scope: 'session' as const }] }
  })

  // A theme change in /config repaints the pane in the matching set.
  on('config.set', { key: 'theme' }, async ($, e, next) => {
    const set = await next(e)
    await readTheme($)

    return set
  })

  // The person closing the pane is remembered: it stops opening by itself until /progress.
  on('ui.close', async ($, e, next) => {
    if (e.id === PANE && e.origin.kind === 'person') await $.store.set('closedByPerson', true)
    const closed = await next(e)
    if (e.id === PANE) {
      isPaneOpen = false
      await refreshStatus($)
    }

    return closed
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const table = $.ui.resolve(e)
    const snap = await read($, snapshot)
    const s = await wordsOf($)
    const palette = paletteFor(await read($, theme))
    const paneView = async (): Promise<View> => {
      const latest = await read($, snapshot)
      const currentAt = (await read($, now)) || (await $.clock.now())
      const seen = await read($, firstSeen)
      const turns = await pendingTurns($)
      const built = await withQueued($, boardView(latest.projects, await read($, here), await mineOf($), currentAt, await read($, today), await read($, doneSeen), s, await read($, hiddenAsks), seen, await read($, questionLedger), await questionProofsFor($, latest.path || (await progressPath($))), turns, cutOffScopes(latest.projects, latest.cutSpans ?? []), new Set(await read($, goneSessions)), true), s, turns)
      return { ...built, ...warningOf(latest, s, seen, currentAt), ...(await read($, isSharedLockBlocked) ? { isSharedLockBlocked: true } : {}) }
    }
    const view = await paneView()
    const ui: PaneUi = {
      Box: table.Box,
      Text: table.Text,
      Button: table.Button,
      Input: 'Input' in table ? table.Input : null,
      Link: 'Link' in table ? table.Link : null,
    }
    if (snap.error !== null) {
      const { Box, Text } = table
      const why = /\b(EACCES|EPERM|EROFS|EBUSY|EAGAIN|ENOSPC)\b/.exec(snap.error)?.[1]

      return (
        <Box flexDirection="column">
          <Text color={palette.alert}>{s.fileUnreadable}</Text>
          {await read($, hasPendingQuestionsProblem) && <Text color={palette.alert}>{s.inboxQuestionNotKept}</Text>}
          {await read($, hasQuestionsProblem) && <Text color={palette.alert}>{s.questionsUnreadable()}</Text>}
          {why !== undefined && <Text color={palette.muted}>{plainReadReason(s, why)}</Text>}
        </Box>
      )
    }
    // One clock for the store and its lines: a mailbox whose time ran out since the view's tick reads so at this draw.
    const drawAt = await $.clock.now()
    const model: PaneModel = {
      view,
      results: await read($, pressResults),
      expanded: await read($, expanded),
      revising: await read($, revising),
      opened: await read($, opened),
      answer: await read($, answer),
      resolveResult: await read($, resolveResult),
      path: snap.path,
      width: Math.max(8, Math.min(28, e.props.bodyColumns - 4)),
      bodyColumns: e.props.bodyColumns,
      hasTaskTools: await read($, hasTaskTools),
      hasPendingQuestionsProblem: await read($, hasPendingQuestionsProblem),
      isNotifyOn: await isNotifying($),
      isLegendOpen: await read($, isLegendOpen),
      hasQuestionsProblem: await read($, hasQuestionsProblem),
      palette,
      barStyle: await read($, barStyle),
      messages: await storedMessages($, drawAt),
      messagesAt: drawAt,
      ...await ownSessionOf($),
      s,
    }
    const failure = (text: string): PressOutcome => ({ text, tone: 'alert' })
    const press = async (button: string, run: () => PressOutcome | Promise<PressOutcome>): Promise<void> => {
      const target = pressTarget(view, button, s)
      const initial: PressResult = { button, revision: target.revision, label: target.label, text: s.pressPending, sequence: ++pressSeq, isPending: true }
      let revision = initial.revision
      try {
        // A press clears finished feedback, while other in-flight cards keep their own result.
        await update($, pressResults, results => ({ ...Object.fromEntries(Object.entries(results).filter(([, result]) => result.isPending)), [target.key]: initial }))
        let result: Exclude<PressOutcome, string>
        try {
          const value = await run()
          result = typeof value === 'string' ? { text: value || s.pressNothing } : value
        } catch (error) {
          result = { text: error instanceof Error && error.message === 'QUESTION_RETENTION_FAILED' ? s.questionRetentionFailed : s.boardWriteFailed, tone: 'alert' }
        }
        try {
          const after = pressTarget(await paneView(), button, s)
          if (after.key === target.key) revision = after.revision
        } catch {
          // A refresh failure must not change the outcome of an action that already finished.
        }
        await update($, pressResults, results => results[target.key]?.sequence === initial.sequence ? { ...results, [target.key]: { ...initial, revision, ...result, isPending: false } } : results)
      } catch {
        // A failed state update is also an action failure; retain a visible fallback if state recovers.
        await update($, answer, () => ({ question: target.label, text: s.pressFailed, isAsking: false })).catch(() => undefined)
      }
    }
    const submitted = async (text: string): Promise<PressOutcome> => {
      try {
        return (await submitOwn($, text)).drop === undefined ? s.pressSent : failure(s.pressSessionGone)
      } catch {
        return failure(s.pressSessionGone)
      }
    }
    const hide = async (item: WaitingItem, isHidden: boolean): Promise<PressOutcome> => {
      const result = await setAnswered($, item, isHidden)
      if (result.isDone) return isHidden ? s.pressHidden : s.pressShown
      const text = result.reason === 'ledgerUnreadable' ? s.pressLedgerFailed
        : result.reason === 'progressUnreadable' ? s.pressProgressUnreadable
          : result.reason === 'notFound' ? s.boardLineChanged : s.hideFailed
      return failure(text)
    }
    const actions: PaneActions = {
      press,
      forget: key => update($, pressResults, results => {
        const at = pressTarget(view, key, s).key
        return results[at]?.button !== key ? results : Object.fromEntries(Object.entries(results).filter(([one]) => one !== at))
      }),
      toggle: async key => {
        const isClosing = await read($, expanded) === key
        await update($, expanded, open => open === key ? '' : key)
        return isClosing ? s.pressClosed : s.pressOpened
      },
      continueHere: () => submitted(s.continueText),
      archive: async () => {
        const count = await enqueue(() => archiveOld($, true))
        await trimQuestionFiles($).catch(() => undefined)
        return count === 0 ? s.tidyNothing : s.tidyMoved(count)
      },
      // The trim runs after the queued job: it takes turns in the write queue itself, so inside
      // the job it would wait for the job it belongs to.
      cleanUp: async () => {
        const count = await enqueue(async () => {
          const path = await progressPath($)
          try {
            if (!isSeenText(await readText($, seenPath(path)))) return null
          } catch {
            return null
          }
          return archiveOld($, false, true)
        })
        if (count === null) return s.cleanSeenUnreadable
        await trimQuestionFiles($).catch(() => undefined)
        return count === 0 ? s.tidyScheduledNothing : s.tidyMoved(count)
      },
      archiveRow: async row => {
        if (row.archive === null) return failure(s.archiveGone)
        const isTaken = await enqueue(() => archiveOne($, row.archive!))
        if (!isTaken) return failure(s.archiveGone)
        try {
          const count = keptQuestionCount(await paneView(), row.archive, s)
          return count > 0 ? s.archivedKeptQuestions(row.title, count) : s.archivedOne(row.title)
        } catch {
          return s.archivedOne(row.title)
        }
      },
      archiveAsk: async item => {
        const ref = item.archive
        if (ref === undefined) return failure(s.archiveGone)
        const isTaken = await enqueue(() => archiveOne($, ref, { text: item.text, note: item.note }))
        if (!isTaken) return failure(s.archiveGone)
        try {
          const count = keptQuestionCount(await paneView(), ref, s)
          return count > 0 ? s.archivedKeptQuestions(item.task, count) : s.archivedOne(item.task)
        } catch {
          return s.archivedOne(item.task)
        }
      },
      confirmRow: async row => {
        if (row.confirm == null) return failure(s.boardLineChanged)
        const confirmed = await enqueue(() => confirmOne($, row.confirm!))
        if (confirmed === null) return failure(s.boardLineChanged)
        const outcome = { isSaved: true, isDeferred: false }
        await journal($, confirmed.entries, undefined, outcome)
        return !outcome.isSaved && !outcome.isDeferred ? failure(s.journalFailed) : confirmed.isMirrorSaved ? s.confirmedDone(row.title) : failure(s.boardWriteFailed)
      },
      takeOver: row => submitted(takeOverPrompt(row, s)),
      handOver: row => submitted(handOverPrompt(row, s)),
      tick: async drawn => {
        const ref = guardViewStep(drawn, view)
        const ticked = await enqueue(() => tickStep($, ref))
        if (!ticked) return failure(s.boardTickGone)
        const outcome = { isSaved: true, isDeferred: false }
        await journal($, [{ project: ref.project, task: ref.title, step: ref.step }], undefined, outcome)
        return outcome.isSaved || outcome.isDeferred ? s.boardTicked(ref.step) : failure(s.journalFailed)
      },
      ask: async input => {
        if (input.trim() === '') return failure(s.pressEmpty)
        if (!isQuickAdd(input)) {
          await askAside($, input)
          const text = (await read($, answer))?.text
          return text === s.asideFailed || text === s.asideNotStarted ? failure(text) : s.pressAsideReady
        }
        const text = await quickAdd($, input)
        await update($, answer, () => ({ question: input.trim(), text, isAsking: false }))
        return text
      },
      clearAnswer: async () => { await update($, answer, () => null); return s.pressDone },
      copyResume: (row, surface) => row.resume === null ? s.pressNothing : showCopied($, s.resumeOf(row.title), row.resume, surface),
      report: async surface => showCopied($, s.report, await buildReport($, 7), surface),
      toggleSection: id => saveSetting(async () => {
        const previous = await read($, opened)
        const isClosing = previous.includes(id)
        const next = isClosing ? previous.filter(one => one !== id) : [...previous, id]
        await $.store.set('opened', next)
        await update($, opened, () => next)
        return isClosing ? s.pressClosed : s.pressOpened
      }),
      answer: async (item, text) => {
        const own = conversation
        if (item.where !== 'here') return s.pressNothing
        // A dropped or rejected submission is not resolution evidence. Keep the exact ask
        // until delivery succeeds, then recheck its producer revision and full source.
        const id = item.key.replace(/^mine::/, '')
        const send = async (): Promise<PressOutcome> => {
          const before = await mineOf($, own)
          const task = before?.tasks.find(one => one.id === id)
          if (before === null || task === undefined || task.subject !== item.text || (task.why ?? '') !== item.note) return failure(s.boardLineChanged)
          const source = JSON.stringify({ session: before.sessionId, project: before.project, title: before.title, context: before.context, task })
          const matches = (one: ProgressMirror): boolean => source === JSON.stringify({ session: one.sessionId, project: one.project, title: one.title, context: one.context, task: one.tasks.find(row => row.id === id) })
          // A button drawn from options that have since changed is stale: the kind and the
          // ordered options it was drawn from must still match, or the press is refused.
          const isSameAsk = async (one: ProgressMirror): Promise<boolean> => {
            const view = boardView([], [], one, await $.clock.now(), 0, {}, s, await read($, hiddenAsks), {}, await read($, questionLedger), await questionProofsFor($, await progressPath($)), [], new Set(), new Set())
            return [...view.waiting, ...(view.reminder ?? []), ...(view.older ?? [])].some(ask => isSameAskDrawn(ask, item))
          }
          if (!(await isSameAsk(before))) return failure(s.boardLineChanged)
          const entered = await submitOwn($, s.answerText(item.text, text)).catch(() => ({ drop: s.pressSessionGone }))
          if (entered.drop !== undefined) return failure(s.pressSessionGone)
          const latest = await mineOf($, own)
          if (latest === null || !matches(latest) || !(await isSameAsk(latest))) return failure(s.boardLineChanged)
          await saveMine($, own, one => matches(one) ? markAnswered(one, [id]) : one, true)
          await settle($, own)
          await update($, answer, () => ({ question: item.text, text: s.answered(text), isAsking: false }))
          return s.pressSent
        }
        return send()
      },
      resolve: item => {
        const questionId = item.questionId
        if (questionId === undefined) return
        const result = (kind: ResolveResult['kind']): ResolveResult => ({ key: item.key, questionId, project: item.project, title: item.task, kind, text: kind === 'resolved' ? s.resolveSucceeded : kind === 'changed' ? s.resolveChanged : s.resolveFailed })
        enqueue(async () => {
          const snap = await read($, snapshot)
          const path = snap.path || (await progressPath($))
          const source = await readText($, path)
          const projects = parseProgress(source)
          const savedResolution = async (): Promise<boolean> => {
            const captures = await questionCapturesFor($, path)
            if (captures === null || !captures.some(capture => capture.disposition === 'resolved' && capture.record.id === questionId && capture.record.resolvedAt !== undefined)) return false
            await update($, questionLedger, ledger => withCaptures(ledger, captures))
            return true
          }
          if (!(await pollQuestions($, path, projects))) return result(await savedResolution() ? 'resolved' : 'failed')
          const at = await $.clock.now()
          const frozen = cutOffScopes(projects, cutOffSpans(source, progressChangedAt !== null && at - progressChangedAt >= CUT_SETTLE_MS))
          const gone = await pluginGoneBlocks($, projects)
          const view = boardView(projects, [], await mineOf($), at, 0, {}, s, await read($, hiddenAsks), {}, await read($, questionLedger), await questionProofsFor($, path), await pendingTurns($), frozen, gone)
          // A question kept only for review (#155) is closed only while that same copy is still kept: a
          // live card that carries its id is its session's, and is never resolved from here.
          const items = isReviewOnly(item)
            ? reviewOnly(view).filter(question => question.key === item.key)
            : [...(view.provisional ?? []), ...view.stopped.flatMap(row => row.questions ?? []), ...view.recent.flatMap(row => row.questions ?? [])]
          if (item.questionId === undefined || !items.some(question => question.questionId === item.questionId && question.text === item.text && question.note === item.note)) return result('changed')
          if (!(await pollQuestions($, path, projects, false, [], [], questionId))) return result(await savedResolution() ? 'resolved' : 'failed')
          return result((await read($, questionLedger)).records.some(record => record.id === item.questionId && record.isUnresolved === false) ? 'resolved' : 'failed')
        }).then(value => update($, resolveResult, () => value))
          .catch(() => update($, resolveResult, () => result('failed')))
      },
      copyCommand: (item, surface) => item.command === null ? s.pressNothing : showCopied($, s.commandOf(item.text), item.command, surface),
      copyAskedResume: (item, surface) => item.reopen === null ? s.pressNothing : showCopied($, s.resumeOf(item.task), item.reopen, surface),
      hide: item => hide(item, true),
      unhide: item => hide(item, false),
      revise: async item => { await update($, revising, open => open === reviseKey(item) ? '' : reviseKey(item)); return s.pressDone },
      openPage: async () => {
        const { path } = await read($, snapshot)
        return (await showBoardPage($, path || (await progressPath($)), s, s.boardPageOpened, true)).text
      },
      toggleLegend: async () => { await update($, isLegendOpen, open => !open); return s.pressDone },
      toggleNotify: async () => { await setNotify($); return s.pressDone },
    }

    return drawPane(ui, model, actions)
  })
}
