// The Agent Board for any terminal and any agent, without Claude Code: `node agent-board.mjs`
// prints the board once, `--watch` keeps it on screen and, on a terminal, lets you work in it
// the way the pane does (arrows, Enter, x, a, c, digits); the browser key opens the live page
// and opens it. `--serve` prints the board and opens the board's page in the browser, where it
// can be clicked (board-serve.ts). `--chat` prints the board as plain text short enough for a
// chat app, with no link and no secrets, for an agent that answers there. `/progress connect` writes the bundled copy of this file
// beside progress.md (scripts/build-board.ts bundles it into hooks/board-script.ts and its parts), with the
// progress file and language the Claude Code session uses set on its first line. `--keys
// "down x"` plays keys without a terminal and prints the board after them, for tests and checks.
import type { ChildProcess } from 'node:child_process'
import { localProgressPath, runCodexLocal, setupFailure } from './codex-local'
import type { SetupInspection } from './codex-local'
import { codexTrustFromToml } from './codex-host'
import { withLocalLock } from './local-lock'
import { goneBlocksOf } from './session-liveness'
import { repoLookup } from './repo-lookup'
import { ConnectTransaction, legacyConnect } from './connect-transaction'
import { appendFileSync as fsAppendFileSync, chmodSync, closeSync, existsSync, fstatSync, fsyncSync, linkSync as fsLinkSync, lstatSync, mkdirSync as fsMkdirSync, openSync as fsOpenSync, readdirSync, readFileSync, readSync, renameSync as fsRenameSync, rmdirSync, statSync, unlinkSync as fsUnlinkSync, writeFileSync as fsWriteFileSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { readFile as readFileAsync, stat as statAsync } from 'node:fs/promises'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { workspaceDigest } from './folder-identity'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { HISTORY_DAYS, historyDaysOf, settingsPath, sharedLock, sweepHistory } from '../hooks/history'
import { boardLanguage, isLanguageOverridden, settingsLangOf, withBoardSettings } from '../hooks/board-settings'
import type { SettingsLang } from '../hooks/board-settings'
import { barStyleName, barStyleOf, nextBarStyle } from '../hooks/progress-bar'
import type { BarStyle } from '../hooks/progress-bar'
import { archivableAsking, blockHeading, countManualDone, isBlockArchivable, isHandKeptMoveOn, confirmMatches, confirmTask, CUT_SETTLE_MS, cutBlockLines, cutOffBlocks, cutOffSpans, linesOf, manualStepRef, mergeBlock, scanBlocks, sectionOfProject, seenOf, takeArchivable, takeManualDone, takeRow, takeTask, takeTasks as takeManyTasks, rowText, setManualStep } from '../hooks/blocks'
import type { BlockSpan, ConfirmedTask } from '../hooks/blocks'
import { applyArchiveUndo, applyUndo, recordUndo } from '../hooks/undo'
import { addNotes, archivedNotesOf, archivedNotesPath, dropNotes, sameBlock, undoneNotesOf } from '../hooks/archived-block'
import type { NoteKey } from '../hooks/archived-block'
import type { UndoRecord } from '../hooks/undo'
import type { ProgressProject, ProgressTask } from '../types'
import { boardVersion } from '../hooks/board-version'
import { sealLink, startServer, updateLineFor } from './board-serve'
import { isNewerVersion, pendingUpdate, versionCheckOffAt } from './version-check'
import { flushFile, isForgotten, moveLockAside, readQueuedMessaging } from './board-messaging'
import { explicitCodexExecutable, resolveCodexExecutable, testClients, testUnloadMs } from './codex-receiver.mjs'
import { findProgram, permitStarts, startedIn, startHelper, startHelperSync, startOwnAsync, systemProgram, useDataFolder } from './child-start.mjs'
import { readRegularFile, readSettings, settingsLockName, updateSettings } from './settings-file'
import { claimMessageStore, hasLiveClaims, holderDeps, ownerRecordOf, pageState as storePageState, patiently, settleStoreHolder, untilDeadline, type OwnerRead, type PageProbe, type PageState as StorePageState, type StartPass } from './message-store-claim'
import { waitForPublishedRecord } from './backoff-publish'
import { immutableQuestionFiles } from './question-files'
import { pruneQuestionFiles, questionFilesLockPath } from './question-prune'
import { reusableQuestionObservation } from './question-observation'
import { recentInboxFiles } from './inbox-files'
import { watchedReads } from './watched-reads'
import { dropServerMemoryEnv, serverMemoryArgs, serverMemoryEnv } from './server-runtime'
import { defaultMessagesDirectory, isOwnFolder, MESSAGE_FOLDER_ENV, migratePrivateRuntimeFile, privateRuntimeFolder, privateRuntimeFolderAsync, readPrivateRuntimeFile, readPrivateRuntimeFileAsync, RUNTIME_FOLDER_ENV, isAccessRefused, isGone, RuntimeFolderDeniedError, RuntimeFolderError, RuntimeFolderTimeoutError, runtimeFolderHandoff, unprotectedRuntimeFolder, writePrivateRuntimeFile } from './runtime-folder'
import { isTimeout, privateFolder, privateFolderHandoff } from './private-folder'
import { dockArguments, dockCommand, frontWindowScript, launchInOrder, probeOf, windowsStartScript, windowPath, windowPlaceOf } from '../hooks/board-dock'
import type { LaunchResult, Rect } from '../hooks/board-dock'
import { watchDockLaunch, watchStartLaunch } from './launch-watch'
import { addressFileName } from '../hooks/receiver'
import { address, HOP_LIMIT, isReceiverRoutes, messageId, pruneMessages, queueMessage, settleDone } from '../hooks/messaging'
import type { Connection, Message, MessageState, ReceiverRoutes } from '../hooks/messaging'
import { expireMailboxes } from '../hooks/hook-messages'
import { parseMessageStore, storedMessageState } from '../hooks/queued-store'
import { formatSendCandidate, isSameWorkspaceAllowed, resolveSendTarget } from '../hooks/cli-send'
import type { SendCandidate } from '../hooks/cli-send'
import { doneSettle, idleTimeout, MOVED_LINK, worktreeRepoName } from '../hooks/serve'
import { pagePortOf, pickSurface, sshTargetOf } from '../hooks/surface'
import { pageDoneHash, pageStatePath, readPageDone, readPageState } from '../hooks/live-page'
import { boardStatus } from '../hooks/board-status'
import { PENDING_LIMIT, PENDING_WARN, queuedNames } from '../hooks/pending-queue'
import * as nodeFs from 'node:fs'
import * as nodePath from 'node:path'
import { boardAgents, boardKey, boardLayout, boardScreen, boardText, boardWatchItems, CHAT_MAX, chatText, clipped, displayColumns, doneToday, emptyBoardState, frame, isEmptyBoard, mutedLine, peekInbox, pinned, plain, redact, routesOf, SCREEN_ENTER, SCREEN_LEAVE, terminalLook } from '../hooks/board'
import { BOARD_JSON_SCHEMA, boardDocument, collectFinished } from '../hooks/board-json'
import type { FinishedTask } from '../hooks/board-json'
import { RELEASED } from '../hooks/released'
import type { AnswerRoute, BoardAction, BoardState, PendingTurn } from '../hooks/board'
import { inboxTime, LOG_TAIL, isInboxFile, keepInboxDone } from '../hooks/inbox'
import { oldMonthFiles, OLD_MONTHS_FOLDER } from '../hooks/old-months'
import { appendJournal, archivePath, countDay, dropArchiveEntries, journalLine, journalPath, localDay, nextPendingArchive, parseJournal, parsePendingArchive, pendingArchivePath, unwrittenEntries } from '../hooks/journal'
import type { PendingArchiveRecord } from '../hooks/journal'
import { currentPart, inboxDropped, monthParts, prunedNote, prunedSince, prunedTotal, RETENTION, storageDetails } from '../hooks/retention'
import { isTaskComplete, parseProgress, parseStaleMs, progressTail } from '../hooks/parse'
import { foldRuns } from '../hooks/runs'
import { qrModules, qrText } from '../hooks/qr'
import { agentLabel, langOf, plainReadReason, plainReason, STRINGS } from '../hooks/strings'
import { answeredJson, answeredPath, buildView, handKeptSeenAt, isSeenText, keptQuestionCount, manualDoneSeen, parseAnswered, parseSeen, seenJson, seenPath, withAnswered, withSeen } from '../hooks/view'
import type { TaskRef, View } from '../hooks/view'
import type { Strings } from '../hooks/i18n'
import { acknowledgementKeys, archiveQuestionsKept, refTasks, captureHashOf, captureJson, capturePath, compactQuestionsJson, copiesToKeep, cutOffScopes, emptyQuestions, identitiesToRetire, parseCapture, withCaptures, isAskedBy, isKeptQuestion, isQuestionProof, isQuestionSnapshot, isTornLedger, migratedAnswered, observeQuestions, parseQuestions, questionProofJson, questionProofOf, questionProofPath, questionsPath, resolvedQuestionsToRetire, runQuestionsClosed } from '../hooks/questions'
import type { QuestionCapture, QuestionLedger, QuestionProofs, QuestionRecord } from '../hooks/questions'
import { sha256, useSha256 } from '../hooks/sha256'
import { currentTidyCandidate, previewTidy, tidySelector, type TidyCandidate, type TidyPreview, type TidySelector } from '../hooks/tidy'
import { codexSignal, isStrongRun, runLookupId } from '../hooks/runs'
import { runMarked } from '../hooks/codex'
import { findSessionFile, readSessionMeta } from './codex-history'
import { createCodexSessions } from './codex-sessions'
import type { CodexAppSession } from './codex-app-receiver'
import { onPath } from './background-resume'
import { openclawSessionsIn } from './openclaw-receiver'
import type { OpenclawSession } from './openclaw-receiver'
import { runMcp } from './board-mcp'
import { createSettingsAgents } from './settings-agents'
import { diagnose, doctorOutput, lockState } from './doctor'
import { fixDoctor, repairSharedLock } from './doctor-fix'
import { isZeros, keepCopy, keepCopyLater, lostLines, mendedBoard, noteRestored, saveUnused } from './last-good'
import type { MendedBoard } from './last-good'
import { isSharedLockStuck } from '../hooks/lock-state'
import type { Context as DoctorContext } from './doctor'
import type { AgentFacts } from '../hooks/agent-facts'
import { hasBoardPlugin, isBoardPluginDisabled } from './setup-discovery.mjs'
import type { DoctorTest, LockRepairContext } from './doctor-fix'

// Node's own SHA-256 gives the same hashes as the module's loop, faster on a task's long notes (#2656).
useSha256(text => createHash('sha256').update(text, 'utf8').digest('hex'))

// The line `/progress connect` puts above the bundle sets it.
const BAKED = (globalThis as { AGENT_BOARD?: { path?: string; lang?: string; codexRoot?: string } }).AGENT_BOARD ?? {}

const args = process.argv.slice(2)
const BOOL_FLAGS = new Set([
  '--all', '--allow-resume', '--antigravity-sidecar', '--agent-status', '--apply', '--awaits-ack', '--chat', '--check-conflicts', '--codex-doctor',
  '--codex-event', '--codex-version', '--codex-remove', '--codex-report', '--codex-send', '--codex-setup', '--codex-trust',
  '--cross-project', '--deliver-only', '--doctor', '--fix', '--no-codex-send',
  '--help', '-h', '--hermes-trust', '--hook-recovery-parent', '--hooks-approved', '--html', '--json', '--mcp',
  '--no-color', '--no-open', '--plain', '--plan-event', '--print', '--quiet-board',
  '--read-trust', '--recover-hooks', '--remove', '--report', '--serve', '--serve-child', '--status',
  '--stop', '--stop-removed-page', '--stopped', '--tidy', '--unsent', '--update', '--version', '--version-check', '-v', '--watch',
])
const VALUE_FLAGS = new Set([
  '--agent', '--codex-bin', '--codex-dir', '--cwd', '--data-dir', '--deepseek-dir', '--event',
  '--grok-dir', '--hermes-dir', '--home', '--hook-deadline', '--hook-event', '--hook-started',
  '--id', '--idle-minutes', '--keys', '--lang', '--legacy-connect-request', '--mailbox',
  '--messages-dir', '--nonce', '--older', '--openclaw-dir', '--opencode-dir', '--port',
  '--progress-file', '--project', '--ready-file', '--recovery-owner-created',
  '--recovery-owner-pid', '--recovery-owner-token', '--recovery-previous-token', '--ref', '--removing',
  '--send', '--session', '--setup-version', '--stale-ms', '--state', '--summary-b64', '--surface', '--theme',
])
type CliPair = { first: string | undefined; second: string | undefined }
type ParsedCli = {
  optionFlags: Set<string>
  flagValues: Map<string, string | undefined>
  positionals: string[]
  sendPair: CliPair
  unknown?: string
  // Value options written with no value after them at least once, and those whose first place has nothing after it or
  // an option starting with `--`: the only values the setup and hook commands refuse themselves (codex-local.ts, `flag`).
  valueless: Set<string>
  firstValueless: Set<string>
}
const parseCliArgs = (argv: readonly string[]): ParsedCli => {
  const optionFlags = new Set<string>()
  const flagValues = new Map<string, string | undefined>()
  const positionals: string[] = []
  let sendPair: CliPair = { first: undefined, second: undefined }
  let unknown: string | undefined
  const valueless = new Set<string>()
  const firstValueless = new Set<string>()
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--') { positionals.push(...argv.slice(i + 1)); break }
    if (!arg.startsWith('-')) { positionals.push(arg); continue }
    if (arg === '--send') {
      optionFlags.add('--send')
      if (argv[i + 1] === '--') {
        sendPair = { first: argv[i + 2], second: argv[i + 3] }
        positionals.push(...argv.slice(i + 4))
        break
      }
      if (argv[i + 2] === '--') {
        sendPair = { first: argv[i + 1], second: argv[i + 3] }
        positionals.push(...argv.slice(i + 4))
        break
      }
      sendPair = { first: argv[i + 1], second: argv[i + 2] }
      i += 2
      continue
    }
    if (VALUE_FLAGS.has(arg)) {
      const isFirst = !optionFlags.has(arg)
      optionFlags.add(arg)
      const next = argv[i + 1]
      if (next !== undefined && next !== '--' && !BOOL_FLAGS.has(next) && !VALUE_FLAGS.has(next) && next !== '--days' && next !== '--lan') {
        flagValues.set(arg, next)
        i += 1
      } else {
        valueless.add(arg)
        if (isFirst && (next === undefined || next.startsWith('--'))) firstValueless.add(arg)
      }
      continue
    }
    if (arg === '--days') {
      optionFlags.add('--days')
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('--')) { flagValues.set('--days', next); i += 1 }
      continue
    }
    if (arg === '--lan') {
      optionFlags.add('--lan')
      const next = argv[i + 1]
      if (next !== undefined && /^[\d.]+$/.test(next)) { flagValues.set('--lan', next); i += 1 }
      continue
    }
    if (!BOOL_FLAGS.has(arg)) { unknown = unknown ?? arg; continue }
    optionFlags.add(arg)
  }
  return { optionFlags, flagValues, positionals, sendPair, unknown, valueless, firstValueless }
}
const parsedCli = parseCliArgs(args)
const hasFlag = (name: string): boolean => parsedCli.optionFlags.has(name)
const hasAnyFlag = (names: readonly string[]): boolean => names.some(name => parsedCli.optionFlags.has(name))
const flag = (name: string): string | undefined => parsedCli.flagValues.get(name)
// A report prints JSON of its own, so --json beside it asks for nothing else: read as a board, the report was dropped with exit 0.
const isJsonBoard = hasFlag('--json') && !hasAnyFlag(['--doctor', '--recover-hooks', '--codex-setup', '--codex-doctor', '--codex-version', '--codex-remove', '--remove', '--codex-trust', '--hermes-trust', '--report', '--codex-report'])
const idleMs = (): number => {
  const value = flag('--idle-minutes')
  if (hasFlag('--idle-minutes') && value === undefined) throw new Error('INVALID_IDLE_MINUTES')
  return idleTimeout(value)
}
const staleTimeoutMs = (): number => {
  if (hasFlag('--stale-ms') && flag('--stale-ms') === undefined) throw new Error('INVALID_STALE_MS')
  return parseStaleMs(flag('--stale-ms') ?? process.env.AGENT_BOARD_STALE_MS)
}

const progressFile = (): string => {
  const config = process.env.CLAUDE_CONFIG_DIR

  return localProgressPath(flag('--progress-file'), BAKED.path || join(config || join(homedir(), '.claude'), 'progress.md'))
}

// Windows usually has no LANG, so the board also checks the system locale.
const systemLang = (env: unknown) => {
  const language = langOf(env)
  if (language !== null) return language
  try { return langOf(Intl.DateTimeFormat().resolvedOptions().locale) } catch { return null }
}

const path = progressFile()
const savedLanguage = (): SettingsLang | null => {
  try {
    const found = readSettings(settingsPath(path))
    return found.kind === 'ok' ? settingsLangOf(found.text) : null
  } catch { return null }
}
const langFlag = flag('--lang') === 'auto' ? 'auto' : langOf(flag('--lang'))
const defaultLang = () => boardLanguage(null, savedLanguage(), langOf(BAKED.lang), systemLang(process.env.LANG))
const currentLang = () => boardLanguage(langFlag, savedLanguage(), langOf(BAKED.lang), systemLang(process.env.LANG))
const wordsNow = () => STRINGS[currentLang()]
let s = wordsNow()

// Files changed since the board last read progress.md in full. A read refused because another
// program holds the file open can say that nothing was changed only while this is 0. It is
// cleared only after a full read, keeping writes made by that view, so a refresh right after a
// press or view that wrote and then failed still says files may have changed.
let writes = 0
let isSharedLockBlocked = false
// The shared lock as a write of this run found it stuck (its time and record). Later writes skip
// the 2 s wait on that same lock, so a stuck lock costs one wait per run, not one per view (#2293);
// a lock that changed or went is tried as usual.
let stuckLock: string | null = null
const sharedLockMark = (): string | null => {
  try {
    const file = sharedLock(path)
    return `${statSync(file).mtimeMs}:${readFileSync(file, 'utf8')}`
  } catch { return null }
}

class BoardFileError extends Error {
  readonly isLocked: boolean
  // Set once a press took back everything it wrote before this failure (#248).
  isUnchanged = false
  constructor(readonly file: string, readonly code: string, readonly isRead = false, readonly isLockBusy = false) {
    super(code)
    this.isLocked = isRead && writes === 0 && (code === 'EBUSY' || code === 'EAGAIN')
  }
  get isSharedLockBlocked(): boolean { return !this.isRead && this.code === 'LOCK_BUSY' }
}

const fileError = (file: string, error: unknown, isRead = false): BoardFileError => {
  const code = String((error as { code?: string } | null)?.code ?? 'UNKNOWN')
  const isLockBusy = code === 'LOCK_BUSY' || (error instanceof Error && error.message === 'LOCK_BUSY')
  return new BoardFileError(file, isLockBusy ? 'EBUSY' : code, isRead)
}

const plainFile = (file: string): string => {
  const full = resolve(file)
  return full === resolve(path) ? s.fileProgress
    : full === resolve(questionsPath(path)) ? s.fileQuestions : s.fileNamed(basename(file))
}

// The terminal board and the page say the same about a file they could not read or write. A held settings lock is
// named as the writer names it (the folder's real path), so the note names the lock that blocks.
const storageNote = (error: BoardFileError, isLan = false): string =>
  error.isSharedLockBlocked ? s.sharedLockTerminal
    : error.code === 'SETTINGS_LOCKED' ? s.settingsLocked(isLan ? basename(settingsLockName(error.file)) : settingsLockName(error.file))
    : error.isLocked ? s.boardLocked(plainFile(error.file))
    : error.isUnchanged ? s.boardSaveFailed(plainFile(error.file), plainReason(s, error.code))
    : s.boardStorageFailed(plainFile(error.file), error.isRead ? plainReadReason(s, error.code) : plainReason(s, error.code))

// progress.md as a hard stop of the computer left it, full of zeros, reads as the board it will be put back to (#2771).
// Reading writes nothing: the next press here, or a reporter's next write (scripts/codex-local.ts), puts it back.
// `lostRead` is what the last read of it found.
let lostRead: MendedBoard | null = null
const readFresh = (file: string): string => {
  if (file === path) lostRead = null
  try {
    const text = readFileSync(file, 'utf8')
    if (file !== path || !text.includes('\0')) return text
    const bytes = readFileSync(file)
    lostRead = mendedBoard(path, bytes)
    return (lostRead?.bytes ?? bytes).toString('utf8')
  } catch (error) {
    if ((error as { code?: string } | null)?.code === 'ENOENT') return ''
    throw fileError(file, error, true)
  }
}

// The page server's idle poll reads the files of progress.md's folder and of the inbox only when a
// folder watch or a stamp says they may have changed (#254, scripts/watched-reads.ts). Only the
// poll's own view uses what is kept (isPollRead): a press, a tidy or a terminal board reads the
// files themselves, and a write in this script (the wrappers below) forgets everything kept.
const isPageServer = args.includes('--serve-child') || args.includes('--serve')
const idleReads = isPageServer && !args.includes('--chat') && !args.includes('--json') && !args.includes('--mcp')
  ? watchedReads({ directories: [dirname(path), join(dirname(path), 'progress-inbox')], files: [path] })
  : null
let isPollRead = false
const isKept = (): boolean => isPollRead && idleReads !== null
const read = (file: string): string => isKept() ? idleReads!.get(file, 'read', () => readFresh(file)) : readFresh(file)
const statKept = (file: string): Stats => isKept() ? idleReads!.get(file, 'stat', () => statSync(file)) : statSync(file)
const isThere = (file: string): boolean => isKept() ? idleReads!.get(file, 'exists', () => existsSync(file)) : existsSync(file)
const forget = (): void => { idleReads?.clear() }
// Set while a rewrite works its change out from kept copies (#254). A question proof or capture is
// a write that outlasts a retried rewrite, so one asked for then stops the change instead
// (STALE_READ), and the rewrite works it out again from the files themselves first.
let isKeptChange = false
const STALE_READ = Symbol('stale read')
const notKeptChange = (): void => { if (isKeptChange) throw STALE_READ }
// A folder's identity and names, kept for the idle poll as its files are (#254).
const lookFolder = (directory: string): { identity: string; names: string[] } => {
  const found = statSync(directory, { bigint: true })
  return { identity: `${found.dev}:${found.ino}:${found.birthtimeNs}`, names: readdirSync(directory) }
}
const keptFolder = (directory: string) => (isFresh: boolean): { identity: string; names: string[] } =>
  !isFresh && isKept() ? idleReads!.listing(directory, 'folder', () => lookFolder(directory)) : lookFolder(directory)
// Runs `look` as the idle poll's own read.
const polled = <T>(look: () => T): T => {
  if (isPollRead) return look()
  isPollRead = true
  try { return look() } finally { isPollRead = false }
}
const appendFileSync = (...a: Parameters<typeof fsAppendFileSync>): void => { forget(); fsAppendFileSync(...a) }
const linkSync = (...a: Parameters<typeof fsLinkSync>): void => { forget(); fsLinkSync(...a) }
const mkdirSync = (...a: Parameters<typeof fsMkdirSync>): string | undefined => { forget(); return fsMkdirSync(...a) }
const openSync = (...a: Parameters<typeof fsOpenSync>): number => { if (a[1] !== undefined && a[1] !== 'r') forget(); return fsOpenSync(...a) }
const renameSync = (...a: Parameters<typeof fsRenameSync>): void => { forget(); fsRenameSync(...a) }
const unlinkSync = (...a: Parameters<typeof fsUnlinkSync>): void => { forget(); fsUnlinkSync(...a) }
const writeFileSync = (...a: Parameters<typeof fsWriteFileSync>): void => { forget(); fsWriteFileSync(...a) }

// The part of a month's journal or archive new lines go to: the month's file until it reaches
// 1 MB, then `-2`, and so on (hooks/retention.ts, #373).
const partOf = (base: string): string => currentPart(base, file => {
  try {
    return statSync(file).size
  } catch {
    return null
  }
})

// This month's journal as far as today needs it: its last part, and the one before when the last
// began today. The rest of a long month is not read (#373).
const journalRaw = (now: number): string => {
  const base = journalPath(path, now)
  const parts = monthParts(base, isThere)
  // A month with no journal yet is read as before, so a file the board cannot read is still named.
  const text = read(parts.at(-1) ?? base)
  const before = parts.at(-2)
  return before !== undefined && !parseJournal(text).some(entry => entry.at < localDay(now)) ? `${read(before)}\n${text}` : text
}

// A task any agent finished today is one journal line, written once (#245). Claude's ticks already
// wrote their own lines, so a task with a line today under the same project and title is not added.
let doneProjects: readonly ProgressProject[] = []
const doneBlockLines = (projects: readonly ProgressProject[], journal: string, now: number, staleMs = staleTimeoutMs(), gone: ReadonlySet<string> = new Set()): string[] => {
  const day = localDay(now)
  const written = new Set(parseJournal(journal).filter(entry => entry.at === day).map(entry => `${entry.project}\n${entry.task}`))
  const lines: string[] = []
  const duplicates = new Set(foldRuns(projects, { now, staleMs, gone }).duplicates.map(one => one.task))
  for (const project of projects) {
    for (const task of project.tasks) {
      if (duplicates.has(task)) continue
      const updated = task.auto?.state === 'done' ? task.auto.updated : undefined
      if (updated === undefined || !Number.isFinite(updated) || updated <= 0 || updated > now || localDay(updated) !== day) continue
      const title = task.title || s.unnamed
      const line = journalLine({ project: project.name || s.uncategorized, task: title, step: task.steps.filter(step => step.status === 'done').at(-1)?.text ?? title }, updated, s)
      const [parsed] = parseJournal(line)
      if (parsed === undefined || written.has(`${parsed.project}\n${parsed.task}`)) continue
      written.add(`${parsed.project}\n${parsed.task}`)
      lines.push(line)
    }
  }
  return lines
}

// The journal for today with what other agents finished today counted too, so every surface that
// reads it (the count, the done list, --json) agrees with the blocks.
const journalToday = (now: number, gone: ReadonlySet<string> = goneBlocksOf(doneProjects)): string => {
  const text = journalRaw(now)
  return appendJournal(text, doneBlockLines(doneProjects, text, now, staleTimeoutMs(), gone), s)
}

// An interactive board also saves those lines to the month's journal, which the weekly report reads. A line a read found stays
// queued until it is saved: the next read saves it even when a newer report has replaced the finished block it came from
// (#2537), and a line another writer saved meanwhile is not added twice.
let doneSaveError: BoardFileError | null = null
const unsavedDone = new Map<string, { now: number; lines: string[] }>()
// A save that keeps failing queues a new line for every distinct task the reads find, and a long run of failures must not grow
// memory without end. Only after a failed save, and only queued lines whose block is no longer in the progress file, are capped:
// past this many lines per file the oldest are let go. A line whose finished block is still in the file, of any day, is never let
// go, because the file bounds those; the queue keeps one line per task and day, so a block reported again adds none.
// The lines let go are kept, bounded, in droppedDone until the journal holds them, so the warning counts only tasks still missing.
const MAX_UNSAVED_DONE_LINES = 200
const droppedDone = new Map<string, { now: number; lines: string[]; isMore: boolean }>()
const journalKey = (entry: { at: string; project: string; task: string }): string => `${entry.at}\n${entry.project}\n${entry.task}`
const firstPerKey = (lines: readonly string[]): string[] => {
  const seen = new Set<string>()
  return lines.filter(line => {
    const [entry] = parseJournal(line)
    if (entry === undefined || seen.has(journalKey(entry))) return false
    seen.add(journalKey(entry))
    return true
  })
}
const unwrittenDoneLines = (lines: readonly string[], journal: string): string[] => {
  const written = new Set(parseJournal(journal).map(journalKey))
  return lines.filter(line => {
    const [entry] = parseJournal(line)
    if (entry === undefined || written.has(journalKey(entry))) return false
    written.add(journalKey(entry))
    return true
  })
}
const saveDoneBlocks = (projects: readonly ProgressProject[], now: number, gone: ReadonlySet<string> = goneBlocksOf(projects)): void => {
  const file = journalPath(path, now)
  let found: string[] = []
  try {
    doneSaveError = null
    let journal = ''
    let unread: unknown = null
    try { journal = journalRaw(now) } catch (error) { unread = error }
    found = doneBlockLines(projects, journal, now, staleTimeoutMs(), gone)
    if (found.length > 0) unsavedDone.set(file, { now, lines: firstPerKey([...(unsavedDone.get(file)?.lines ?? []), ...found]) })
    if (unread !== null) throw unread
    for (const [target, held] of [...unsavedDone]) {
      rewrite(partOf(target), past => {
        const missing = unwrittenDoneLines(held.lines, `${journalRaw(held.now)}\n${past}`)
        return missing.length === 0 ? null : appendJournal(past, missing, s)
      })
      unsavedDone.delete(target)
    }
    for (const [target, lost] of [...droppedDone]) {
      const lines = unwrittenDoneLines(lost.lines, journalRaw(lost.now))
      if (lines.length === 0 && !lost.isMore) droppedDone.delete(target)
      else droppedDone.set(target, { ...lost, lines })
    }
  } catch (error) {
    // The board still counts the task through journalToday and tries again on the next read, with the lines it found kept; the warning says the history is not saved.
    doneSaveError = error instanceof BoardFileError ? error : fileError(file, error)
    // Every month's queue is capped, not only this month's: the save that failed can be the retry of an earlier month's journal.
    // A line is held while its finished block is still in the file, whatever day it finished: a read finds only today's (#2537).
    // Its key is built the way the line is, so a name the journal rewrites still matches.
    const present = new Set<string>()
    for (const project of projects) {
      for (const task of project.tasks) {
        const updated = task.auto?.state === 'done' ? task.auto.updated : undefined
        if (updated === undefined || !Number.isFinite(updated) || updated <= 0 || updated > now) continue
        const [entry] = parseJournal(journalLine({ project: project.name || s.uncategorized, task: task.title || s.unnamed, step: '-' }, updated, s))
        if (entry !== undefined) present.add(journalKey(entry))
      }
    }
    const isHeld = (line: string): boolean => {
      const [entry] = parseJournal(line)
      return entry !== undefined && present.has(journalKey(entry))
    }
    for (const [target, held] of [...unsavedDone]) {
      const old = held.lines.filter(line => !isHeld(line))
      if (old.length <= MAX_UNSAVED_DONE_LINES) continue
      const out = new Set(old.slice(0, old.length - MAX_UNSAVED_DONE_LINES))
      unsavedDone.set(target, { now: held.now, lines: held.lines.filter(line => !out.has(line)) })
      const past = droppedDone.get(target)
      const all = [...new Set([...(past?.lines ?? []), ...out])]
      droppedDone.set(target, { now: held.now, lines: all.slice(-MAX_UNSAVED_DONE_LINES), isMore: (past?.isMore ?? false) || all.length > MAX_UNSAVED_DONE_LINES })
    }
  }
}

// A session log's end only, kept while the file is unchanged: --watch looks again every
// 2 seconds, and a Codex log can run to tens of megabytes.
const logs = new Map<string, { at: number; text: string }>()
const readLog = (file: string): string => {
  try {
    const { mtimeMs, size } = statSync(file)
    const known = logs.get(file)
    if (known !== undefined && known.at === mtimeMs) return known.text
    const length = Math.min(size, LOG_TAIL)
    const buffer = Buffer.alloc(length)
    const fd = openSync(file, 'r')
    try {
      readSync(fd, buffer, 0, length, size - length)
    } finally {
      closeSync(fd)
    }
    const text = buffer.toString('utf8')
    logs.set(file, { at: mtimeMs, text })
    return text
  } catch {
    return ''
  }
}

// `scrub` hides what must not be sent on, in a reply, before its question is picked and cut.
let pageStateCache = readPageState('')
const pageDoneFiles = immutableQuestionFiles({
  directory: dirname(path),
  isPersistent: hasAnyFlag(['--watch', '--serve', '--serve-child']),
  accepts: name => pageDoneHash(name) !== null,
  look: keptFolder(dirname(path)),
  parse: (text, name) => readPageDone(text, pageDoneHash(name)!),
  // A broken receipt cannot invalidate another session's processed question.
  isValidationIndependent: true,
})
let pageDoneCache: Array<{ name: string; stamp: string }> = []
// A poll can meet the plugin's verified write halfway through; retain its last complete record.
const sharedPageState = () => {
  pageStateCache = readPageState(read(pageStatePath(path)), pageStateCache)
  pageDoneCache = pageDoneFiles.read(!isViewQuestionRead) ?? pageDoneCache
  const at = Date.now()
  // An expired receipt for the same filename must not shadow another session's live receipt.
  const kept = pageDoneCache.filter(done => keepInboxDone({ [done.name]: done.stamp }, at)[done.name] !== undefined)
  return { ...pageStateCache, inboxDone: keepInboxDone({ ...pageStateCache.inboxDone, ...Object.fromEntries(kept.map(done => [done.name, done.stamp])) }, at) }
}
let viewPageState: ReturnType<typeof sharedPageState> | null = null
let droppedLogCache: { at: number; text: string } | null = null

const pending = (scrub?: (text: string) => string, isFresh = !isViewQuestionRead) => {
  const files = inboxFiles.read(isFresh)
  const done = (viewPageState ?? sharedPageState()).inboxDone
  return peekInbox(files.filter(file => done[file.name] === undefined), readLog, scrub, s)
}

// The record last read, kept when the next read catches it half-written, and progress.md's
// time and size, and since when it has held them: tasks gone from it leave the record only once
// it held still for a second (a key press draws twice within milliseconds), so a read caught
// part way through a write never resets every task's age.
let lastSeen: Record<string, number> = {}
let lastStat = { stat: '', at: 0 }
let lastQuestions = emptyQuestions()
const questionWriter = randomUUID()
let questionWrite = 0
const isQuestionWriter = !hasAnyFlag(['--chat', '--json', '--mcp']) && hasAnyFlag(['--watch', '--serve', '--serve-child', '--keys'])
const isPersistentQuestions = !hasAnyFlag(['--chat', '--json', '--mcp']) && hasAnyFlag(['--watch', '--serve', '--serve-child'])
let isViewQuestionRead = false
// Only a verified write of this process can silence its own folder-watch event.
const ownWrites = new Map<string, string>()
const ownWriteStamp = (file: string): string | null => {
  try {
    const stat = statSync(file, { bigint: true })
    return `${stat.ino}:${stat.mtimeNs}:${stat.size}`
  } catch { return null }
}
const rememberOwnWrite = (file: string, stamp: string | null): void => {
  if (file !== path && dirname(file) === dirname(path) && stamp !== null && ownWriteStamp(file) === stamp) ownWrites.set(basename(file), stamp)
}
const isOwnWrite = (name: string): boolean => {
  const stamp = ownWrites.get(name)
  if (stamp === undefined) return false
  if (ownWriteStamp(join(dirname(path), name)) === stamp) return true
  ownWrites.delete(name)
  return false
}
const inboxFiles = recentInboxFiles({
  directory: join(dirname(path), 'progress-inbox'),
  isPersistent: isPersistentQuestions,
  accepts: isInboxFile,
  list: isFresh => !isFresh && isKept() ? idleReads!.listing(join(dirname(path), 'progress-inbox'), 'names', () => readdirSync(join(dirname(path), 'progress-inbox'))) : readdirSync(join(dirname(path), 'progress-inbox')),
  identify: isFresh => {
    const look = (): string => { const found = statSync(join(dirname(path), 'progress-inbox'), { bigint: true }); return `${found.dev}:${found.ino}:${found.birthtimeNs}` }
    return !isFresh && isKept() ? idleReads!.listing(join(dirname(path), 'progress-inbox'), 'identity', look) : look()
  },
})
let tornQuestionCache: { text: string; isTorn: boolean } | null = null
let parsedQuestionCache: { file: string; text: string; isMissing: boolean; ledger: QuestionLedger | null } | null = null
let capturedQuestionCache: { ledger: QuestionLedger; captures: QuestionCapture[]; merged: QuestionLedger } | null = null
let rawQuestionJsonCache: { ledger: QuestionLedger; text: string } | null = null
let emptyCopyCache: { current: QuestionLedger; captures: QuestionCapture[]; observed: string } | null = null
const tornQuestions = (text: string): boolean => {
  if (tornQuestionCache?.text === text) return tornQuestionCache.isTorn
  const isTorn = isTornLedger(text)
  tornQuestionCache = { text, isTorn }
  return isTorn
}
const parsedQuestions = (file: string, text: string, isMissing: boolean): QuestionLedger | null => {
  if (parsedQuestionCache?.file === file && parsedQuestionCache.text === text && parsedQuestionCache.isMissing === isMissing) return parsedQuestionCache.ledger
  const ledger = parseQuestions(text, isMissing)
  parsedQuestionCache = { file, text, isMissing, ledger }
  return ledger
}

// Neither a quarantine nor a missing ledger may replace another session's complete file.
// mv -n also returns zero when it skips a destination, so check that the source is gone.
const placeQuestionFile = (from: string, to: string): boolean => {
  const source = resolve(from)
  const target = resolve(to)
  const quote = (text: string): string => `'${text.replaceAll("'", "''")}'`
  // mv from the system's own folders, never one a project put on PATH (#2214).
  const [tool, argv] = process.platform === 'win32'
    // Move-Item, as the pane uses: a .NET method call is refused under Constrained Language Mode.
    ? [system32('WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', `Move-Item -LiteralPath ${quote(source)} -Destination ${quote(target)} -ErrorAction Stop`]] as const
    : [systemProgram('mv'), ['-n', '--', source, target]] as const
  if (tool === undefined) return false
  const ran = startHelperSync(tool, [...argv], { cwd: dirname(path), stdio: 'ignore', timeout: 10000, windowsHide: true })
  forget()
  const isMoved = ran.status === 0 && !existsSync(source)
  if (isMoved) writes += 1
  return isMoved
}

// A hard link fails when the target exists, so it never replaces another writer's ledger, and it
// starts no program: on a fresh Windows profile PowerShell alone could take longer than the move's
// 10 s limit. Only for a file this process owns; a volume without hard links uses the move program.
const placeOwnedQuestionFile = (source: string, target: string): boolean => {
  try {
    linkSync(source, target)
  } catch (error) {
    if ((error as { code?: string } | null)?.code === 'EEXIST') return false
    return placeQuestionFile(source, target)
  }
  unlinkSync(source)
  return true
}

const quarantineQuestions = (file: string): boolean => {
  const aside = `${file}.torn-${Date.now()}-${process.pid}`
  // The shared ledger keeps the move program: another writer can rename a newer ledger onto it
  // between a link and an unlink, and the unlink would then delete that newer ledger.
  if (!placeQuestionFile(file, aside)) return false
  if (isTornLedger(read(aside))) return true
  // A good write raced the initial read. Restore it only if no newer ledger took its place. A
  // throw here means the ledger is back and the aside, a second name for it, could not be removed.
  try {
    placeOwnedQuestionFile(aside, file)
  } catch {}
  return false
}

const readQuestions = (file: string, text?: string) => {
  if (text === undefined) {
    text = read(file)
    // A torn copy that was kept is looked at again in the file before it is put aside (#254).
    if (isQuestionWriter && tornQuestions(text) && (!isKept() || tornQuestions(text = readFresh(file)))) {
      if (!quarantineQuestions(file)) return null
      text = read(file)
    }
  }
  let isMissing = false
  try {
    statKept(file)
  } catch (error) {
    if ((error as { code?: string } | null)?.code !== 'ENOENT') throw fileError(file, error)
    isMissing = true
  }
  const parsed = parsedQuestions(file, text, isMissing)
  const captures = readQuestionCaptures()
  if (parsed === null || captures === null) return null
  if (capturedQuestionCache?.ledger === parsed && capturedQuestionCache.captures === captures) return capturedQuestionCache.merged
  const merged = withCaptures(parsed, captures)
  capturedQuestionCache = { ledger: parsed, captures, merged }
  return merged
}
// A capture or proof file is named by the hash of what it holds, so a listed name is read and
// checked once, and again only if its size or time moves (#156): --watch draws every 2 seconds.
const captureFiles = immutableQuestionFiles<QuestionCapture>({
  directory: dirname(path),
  isPersistent: isPersistentQuestions,
  accepts: name => captureHashOf(path, name) !== null,
  look: keptFolder(dirname(path)),
  parse: (text, name) => {
    const hash = captureHashOf(path, name)
    return hash === null ? null : parseCapture(text, hash)
  },
  // A partial capture left by a process killed mid-flush cannot invalidate
  // the captures that did land: the record stays in the ledger, so the next
  // view re-derives the missing copy instead of stalling the writer path
  // (#921 T6). A genuine read failure still returns null.
  isValidationIndependent: true,
})
const readQuestionCaptures = (): QuestionCapture[] | null => captureFiles.read(!isViewQuestionRead)
const proofFiles = immutableQuestionFiles<{ kind: keyof QuestionProofs; hash: string }>({
  directory: dirname(path),
  isPersistent: isPersistentQuestions,
  accepts: name => questionProofOf(path, name) !== null,
  look: keptFolder(dirname(path)),
  parse: (text, name) => {
    const proof = questionProofOf(path, name)
    return proof !== null && isQuestionProof(text, proof.kind, proof.hash) ? proof : null
  },
})
let questionProofCache: { files: { kind: keyof QuestionProofs; hash: string }[]; proofs: QuestionProofs } | null = null
// Serializes question capture and proof writes with file pruning across processes (#254).
const withQuestionFilesLock = (action: () => void, bounds: { waitMs?: number } = {}): void => {
  const lockFile = questionFilesLockPath(path)
  try {
    // A page killed while it held this lock left its restart writing no capture for 30 s (#2251). A lock whose
    // complete record names a process that no longer exists is taken back at once; any other keeps the 30 s rule.
    withLocalLock(lockFile, action, { reclaimGone: true, ...bounds })
  } catch (error) {
    if (error === STALE_READ || error instanceof BoardFileError) throw error
    const isLockBusy = error instanceof Error && error.message === 'LOCK_BUSY'
    if (isLockBusy) throw new BoardFileError(lockFile, 'EBUSY', true, true)
    throw fileError(lockFile, error)
  }
}
const writeQuestionCapture = (record: QuestionRecord, disposition: QuestionCapture['disposition'], text: string, capture: QuestionCapture): void => {
  const file = capturePath(path, sha256(text))
  // The name is the hash of the bytes, so a file whose bytes differ is a
  // partial write from a process killed mid-flush (#921 T6): no valid capture
  // can mismatch its own name. Remove it and write the capture again instead
  // of failing the flush for a record the ledger still holds. A live writer's
  // in-flight write goes through its own descriptor and holds the same bytes,
  // so removing the name cannot corrupt it.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let isWritten = false
    try {
      const fd = openSync(file, 'wx', 0o600)
      try { writeFileSync(fd, text) } finally { closeSync(fd) }
      writes += 1
      isWritten = true
    } catch (error) {
      if ((error as { code?: string } | null)?.code !== 'EEXIST') throw fileError(file, error)
    }
    const stamp = isWritten ? ownWriteStamp(file) : null
    if (read(file) === text) {
      rememberOwnWrite(file, stamp)
      captureFiles.remember(basename(file), capture)
      return
    }
    try { unlinkSync(file) } catch {}
  }
  throw fileError(file, { code: 'EAGAIN' })
}
const keepQuestionCapture = (record: QuestionRecord, disposition: QuestionCapture['disposition'], text = captureJson(record, disposition), capture: QuestionCapture = { version: 1, disposition, record }, bounds: { waitMs?: number } = {}): void => {
  notKeptChange()
  withQuestionFilesLock(() => writeQuestionCapture(record, disposition, text, capture), bounds)
}
const readQuestionProofs = (): QuestionProofs | null => {
  if (pendingQuestionProofs.size > 0) return null
  const files = proofFiles.read(!isViewQuestionRead)
  if (files === null) return null
  if (questionProofCache?.files === files) return questionProofCache.proofs
  const proofs: QuestionProofs = { retired: [], consumed: [] }
  for (const proof of files) proofs[proof.kind].push(proof.hash)
  questionProofCache = { files, proofs }
  return proofs
}
const pendingQuestionProofs = new Map<string, { kind: keyof QuestionProofs; hash: string }>()
// The captures a view queued but has not written yet. A first view of a big
// board queues one capture per new question (500 on the synthetic big board);
// writing them all inside the request blocks the page server for seconds
// (#921), so the view enqueues them and a background flush writes a few per
// tick. Keyed by the capture bytes, so a rewrite retry re-enqueueing the same
// copies is a no-op; the ledger already holds the records, so a crash loses
// at most the pending files and the next view re-derives them.
const pendingQuestionCaptures = new Map<string, QuestionCapture>()
// How many queued captures one background tick writes. One tick stays well
// under the 150 ms mailbox budget: ~0.45 ms per file on this VM (T0), ~10 ms
// per file on Windows under antivirus (the issue's figure), so 5 files are
// ~2 ms here and ~50 ms there.
const QUESTION_CAPTURE_FLUSH_PER_TICK = 5
const QUESTION_CAPTURE_LOCK_RETRY_MS = 100
// A lock that stays busy is asked again after twice the last wait, up to this one, so a page whose lock is stuck does
// not wake ten times a second for as long as it lives (#2625). Kept small: a queued capture can be the only copy of a
// record a stale replay dropped (#921). A tick that lands a file, or an empty queue, starts the wait over.
const QUESTION_CAPTURE_LOCK_RETRY_MAX_MS = 2000
let questionCaptureRetryMs = QUESTION_CAPTURE_LOCK_RETRY_MS
let questionCaptureFlushScheduled = false
let questionCaptureRetryTimer: ReturnType<typeof setTimeout> | null = null
let loggedCaptureLockBusy = false
const clearQuestionCaptureRetry = (): void => {
  if (questionCaptureRetryTimer === null) return
  clearTimeout(questionCaptureRetryTimer)
  questionCaptureRetryTimer = null
}
const scheduleQuestionCaptureRetry = (): void => {
  if (questionCaptureRetryTimer !== null || pendingQuestionCaptures.size === 0) return
  const wait = questionCaptureRetryMs
  questionCaptureRetryMs = Math.min(wait * 2, QUESTION_CAPTURE_LOCK_RETRY_MAX_MS)
  const timer = setTimeout(() => {
    questionCaptureRetryTimer = null
    flushQuestionCaptures(QUESTION_CAPTURE_FLUSH_PER_TICK, true)
  }, wait)
  timer.unref()
  questionCaptureRetryTimer = timer
}
const scheduleQuestionCaptureFlush = (): void => {
  if (questionCaptureFlushScheduled || questionCaptureRetryTimer !== null || pendingQuestionCaptures.size === 0) return
  questionCaptureFlushScheduled = true
  setImmediate(() => {
    questionCaptureFlushScheduled = false
    if (questionCaptureRetryTimer !== null) return
    flushQuestionCaptures(QUESTION_CAPTURE_FLUSH_PER_TICK, true)
  })
}
const queueQuestionCaptures = (copies: readonly { record: QuestionRecord; disposition: 'unresolved' | 'resolved' }[]): void => {
  if (copies.length > 0) notKeptChange()
  for (const copy of copies) {
    const capture: QuestionCapture = { version: 1, disposition: copy.disposition, record: copy.record }
    pendingQuestionCaptures.set(captureJson(copy.record, copy.disposition), capture)
  }
  scheduleQuestionCaptureFlush()
}
// Writes up to `budget` queued captures, in queue order, with the same
// per-file semantics as a synchronous write (keepQuestionCapture also bumps
// `writes` per landed file, so a locked read after a flush still says files
// may have changed). Every attempt counts toward the budget, failed or not:
// counting only successes let one tick attempt the whole queue when every
// write failed (#921 dot P2). Background ticks take the lock with `waitMs: 0`
// and break immediately on LOCK_BUSY so a live writer never stalls the page for
// 10 s (#2257), backing off onto an `.unref()` retry timer until the lock frees.
// A file that cannot be written stays queued and is named on stderr: the
// record may no longer be in the ledger (a stale replay can drop it while its
// capture is still pending), so dropping it here would lose the only remaining
// evidence (#921 dot P1). It goes behind the others, so files that can never
// be written do not use up every tick of those that can (#2642). The
// empty-copy cache is cleared so the next view looks again instead of trusting
// the earlier empty decision.
const flushQuestionCaptures = (budget: number, isBackground = true): void => {
  let attempted = 0
  let landed = 0
  let hitLockBusy = false
  const refused: [string, QuestionCapture][] = []
  const bounds = isBackground ? { waitMs: 0 } : {}
  // The queue is walked in place: a blocked tick reads its first entry and stops, so it never copies a queue of hundreds (#2625).
  for (const [key, capture] of pendingQuestionCaptures) {
    if (attempted >= budget) break
    attempted += 1
    try {
      keepQuestionCapture(capture.record, capture.disposition, key, capture, bounds)
    } catch (error) {
      emptyCopyCache = null
      const isLockBusy = error instanceof BoardFileError && error.isLockBusy
      if (!isBackground || !isLockBusy || !loggedCaptureLockBusy) {
        if (isLockBusy) loggedCaptureLockBusy = true
        process.stderr.write(`agent-board: could not write queued question capture ${basename(capturePath(path, sha256(key)))}: ${error instanceof Error ? error.message : String(error)}\n`)
      }
      if (isLockBusy) {
        hitLockBusy = true
        break
      }
      refused.push([key, capture])
      continue
    }
    pendingQuestionCaptures.delete(key)
    landed += 1
  }
  // After the walk: an entry put back during it would be met again.
  for (const [key, capture] of refused) {
    pendingQuestionCaptures.delete(key)
    pendingQuestionCaptures.set(key, capture)
  }
  if (landed > 0 || pendingQuestionCaptures.size === 0) questionCaptureRetryMs = QUESTION_CAPTURE_LOCK_RETRY_MS
  if (pendingQuestionCaptures.size === 0) {
    clearQuestionCaptureRetry()
    loggedCaptureLockBusy = false
  } else if (hitLockBusy) {
    scheduleQuestionCaptureRetry()
  } else if (landed > 0) {
    loggedCaptureLockBusy = false
    scheduleQuestionCaptureFlush()
  }
}
// Drains the whole queued-capture backlog synchronously. Only deliberate acts
// call this (archive, tidy, sweep): the view never waits for the queue, but a
// block must not be taken while its durable copy is still pending (#921).
// Uses default lock wait once so a brief writer can finish, and stops if still busy.
const drainQuestionCaptures = (): void => {
  flushQuestionCaptures(Number.POSITIVE_INFINITY, false)
}
const keepQuestionProof = (kind: keyof QuestionProofs, hash: string): void => {
  notKeptChange()
  withQuestionFilesLock(() => writeQuestionProof(kind, hash))
}
const writeQuestionProof = (kind: keyof QuestionProofs, hash: string): void => {
  const file = questionProofPath(path, kind, hash)
  pendingQuestionProofs.set(file, { kind, hash })
  // The proof is finished in a temporary file and linked onto its name, which never replaces a file already there, so
  // no reader sees half a proof. A name that is taken holds a whole proof, which stays as it is, or a copy a crash cut
  // short, which the finished one replaces (#2625). The caller holds the question files lock. A refused link is not
  // sent to the move program: the proof stays pending and the next view tries again. The temp name ends in .tmp and
  // is shorter than the proof's, so no proof or capture reader takes it for a file of its own.
  let isWritten = false
  const temp = `${path.replace(/\.md$/i, '')}-questions-proof.${process.pid}-${randomUUID()}.tmp`
  try {
    const fd = openSync(temp, 'wx', 0o600)
    try { writeFileSync(fd, questionProofJson(kind, hash)) } finally { closeSync(fd) }
    try {
      linkSync(temp, file)
      isWritten = true
    } catch (error) {
      const code = (error as { code?: string } | null)?.code
      if (code !== 'EEXIST') {
        // A volume without hard links cannot link at all (Windows reports EPERM); there a free name takes the temp file by rename. A folder that refuses changes refuses the rename too, and the proof stays pending.
        if (code !== 'ENOTSUP' && code !== 'ENOSYS' && code !== 'EOPNOTSUPP' && code !== 'EPERM') throw error
        if (lstatSync(file, { throwIfNoEntry: false }) === undefined) { renameSync(temp, file); isWritten = true }
      }
      if (!isWritten && !isQuestionProof(read(file), kind, hash)) { renameSync(temp, file); isWritten = true }
    }
    if (isWritten) writes += 1
  } catch (error) {
    try { unlinkSync(temp) } catch {}
    throw fileError(file, error)
  }
  try { unlinkSync(temp) } catch {}
  const stamp = isWritten ? ownWriteStamp(file) : null
  if (!isQuestionProof(read(file), kind, hash)) throw fileError(file, { code: 'EAGAIN' })
  rememberOwnWrite(file, stamp)
  proofFiles.invalidate(basename(file))
  pendingQuestionProofs.delete(file)
}
// Redundant captures, proofs and stale ledger leftovers are trimmed only on archive/tidy/sweep paths,
// never during idle polls (#254).
const trimQuestionFiles = (now = Date.now()): void => {
  try {
    pruneQuestionFiles({
      path,
      now,
      hasPending: () => pendingQuestionProofs.size > 0 || pendingQuestionCaptures.size > 0,
      onInvalidCapture: name => { captureFiles.invalidate(name); capturedQuestionCache = null },
      onInvalidProof: name => { proofFiles.invalidate(name); questionProofCache = null },
      onRemoved: names => {
        forget()
        for (const name of names) {
          captureFiles.invalidate(name)
          proofFiles.invalidate(name)
        }
        questionProofCache = null
        capturedQuestionCache = null
      },
    })
  } catch {}
}
// A file that cannot be looked at is not settled, as view() reads it.
const isCutSettledAt = (now: number): boolean => {
  try {
    return now - statSync(path).mtimeMs >= CUT_SETTLE_MS
  } catch {
    return false
  }
}
// What the explicit archive checks before it takes a block that asks (#174): its questions are
// kept in the ledger, and a durable 'archived' copy of each one still open is written. False
// leaves the block where it is; a copy that cannot be written throws. Only a board that writes the
// ledger brings it up to date, so a question asked since (or asked again in the words of an
// answered one) may not be in it yet: the sources are looked at as a settling pass would, and a
// block with a question that pass would add stays.
const keepAskedQuestions = (projects: ReturnType<typeof parseProgress>, ref: TaskRef, now: number, frozen: ReadonlySet<string>): boolean => {
  // Archive must not take a block whose durable copy is still pending (#921).
  drainQuestionCaptures()
  const latest = readQuestions(questionsPath(path))
  const proofs = readQuestionProofs()
  if (latest === null || proofs === null || !archiveQuestionsKept(projects, ref, latest)) return false
  const settled = observeQuestions(latest, projects, null, parseAnswered(read(answeredPath(path))) ?? [], now, true, 'preview', proofs, pending(), [], frozen).ledger
  const task = refTasks(projects, ref)[0]
  if (settled.records.some(record => record.isUnresolved && isAskedBy(record, ref, task) && !latest.records.some(old => old.id === record.id && old.isUnresolved))) return false
  for (const record of latest.records) {
    if (record.isUnresolved && isAskedBy(record, ref, task)) keepQuestionCapture(record, 'archived')
  }

  return true
}
let progressProjectCache: { source: string; projects: ReturnType<typeof parseProgress> } | null = null
let progressHealthCache: { source: string; isCutSettled: boolean; frozen: ReadonlySet<string>; isSnapshot: boolean; tail: ReturnType<typeof progressTail>; lines: string[] } | null = null
// Sole `buildView` caller in `board-cli.ts` (#1092): passes `gone` (from `goneBlocksOf`) so every
// board view built by the CLI treats processes gone on this machine as stopped consistently.
const viewFor = (
  projects: readonly ProgressProject[],
  hereProjects: readonly string[],
  now: number,
  todayCount: number,
  doneSeenMap: Readonly<Record<string, number>>,
  s: Strings,
  answeredList: readonly string[],
  seenMap: Readonly<Record<string, number>>,
  questions: QuestionLedger | undefined,
  proofs: QuestionProofs | null,
  turns: readonly PendingTurn[],
  frozen: ReadonlySet<string>,
  observe: typeof observeQuestions = observeQuestions,
  gone: ReadonlySet<string> = goneBlocksOf(projects),
): View => buildView(projects, hereProjects, null, now, todayCount, doneSeenMap, s, answeredList, seenMap, questions, proofs, turns, frozen, observe, staleTimeoutMs(), undefined, gone)

const observeWriterQuestions = reusableQuestionObservation()
const observeViewQuestions = reusableQuestionObservation()
const readBoardView = (source: string, now: number) => {
  const pageState = sharedPageState()
  viewPageState = pageState
  for (const proof of [...pendingQuestionProofs.values()]) keepQuestionProof(proof.kind, proof.hash)
  if (progressProjectCache?.source !== source) progressProjectCache = { source, projects: parseProgress(source) }
  const projects = progressProjectCache.projects
  const turns = pending(text => redact(text, homeOrNone(), process.platform === 'win32'))
  let stat = ''
  let mtimeMs = 0
  try {
    const one = statKept(path)
    stat = `${one.mtimeMs}:${one.size}`
    mtimeMs = one.mtimeMs
  } catch {
    // A missing file holds no task to keep or drop.
  }
  if (stat !== lastStat.stat) lastStat = { stat, at: now }
  const isSettled = stat !== '' && now - lastStat.at >= 1000 && projects.length > 0
  const isCutSettled = stat !== '' && now - mtimeMs >= CUT_SETTLE_MS
  // The four integrity readers scan the same source. Its settling boundary is an input too:
  // an unchanged incomplete tail must become a frozen crashed block after ten seconds.
  if (progressHealthCache?.source !== source || progressHealthCache.isCutSettled !== isCutSettled) {
    progressHealthCache = {
      source, isCutSettled,
      frozen: cutOffScopes(projects, cutOffSpans(source, isCutSettled)),
      isSnapshot: isQuestionSnapshot(source, isCutSettled),
      tail: progressTail(source),
      lines: cutBlockLines(cutOffBlocks(source, isCutSettled), s),
    }
  }
  let seen = lastSeen
  try {
    const file = seenPath(path)
    const record = parseSeen(read(file), answeredAge(file))
    if (record !== null) {
      seen = record
      // Read-only output must never write a sidecar, even beside interactive flags.
      if (!hasAnyFlag(['--chat', '--json', '--mcp']) && hasAnyFlag(['--watch', '--serve', '--serve-child'])) {
        let observed = withSeen(record, projects, now, {}, false, true)
        const wrote = rewrite(file, before => {
          const current = parseSeen(before, answeredAge(file))
          if (current === null) return null
          observed = withSeen(current, projects, now, observed, isSettled, true)
          return seenJson(observed) === seenJson(current) ? before : seenJson(observed)
        })
        seen = wrote === null ? seen : (parseSeen(wrote) ?? seen)
      }
    }
  } catch {
    // A locked or unwritable record does not stop drawing or hide an undated task.
    seen = {}
  }
  lastSeen = seen
  doneProjects = projects
  // Blocks whose claimed live process is gone on this machine (#1092): worked out once
  // per read, from the pid each block carries, and passed to the journal and the view as data.
  // The start-time lookup runs only for live pids, once per claim.
  const gone = goneBlocksOf(projects)
  if (isQuestionWriter && progressHealthCache.isSnapshot) saveDoneBlocks(projects, now, gone)
  let answered = parseAnswered(read(answeredPath(path))) ?? []
  const file = questionsPath(path)
  const isWritingQuestions = progressHealthCache.isSnapshot && isQuestionWriter
  let proofs = readQuestionProofs()
  // Writers read inside rewrite, which also checks every retry against the latest ledger.
  // Reading it here as well doubles the file work on every unchanged page poll.
  const record = isWritingQuestions && proofs !== null ? null : readQuestions(file)
  const previewProofs = proofs
  if (record !== null) lastQuestions = record
  const frozen = progressHealthCache.frozen
  let questions: QuestionLedger | null = null
  // Chat and a one-shot read never write. Interactive readers persist before accepting hides.
  if (proofs !== null && isWritingQuestions) {
    const incarnation = `${questionWriter}:${questionWrite++}`
    const wrote = rewrite(file, before => {
      const current = readQuestions(file, before)
      if (current === null) return null
      lastQuestions = current
      if (read(path) !== source) return null
      let next = observeWriterQuestions(current, projects, null, answered, now, isSettled, incarnation, proofs ?? undefined, turns, [], frozen).ledger
      let nextText = compactQuestionsJson(next)
      const captures = readQuestionCaptures()
      if (captures === null) return null
      // Only a completed empty decision is reusable, with the same validated inputs and every
      // observed field unchanged. Missing or changed companions still force the durable-copy check.
      if (emptyCopyCache?.current !== current || emptyCopyCache.captures !== captures || emptyCopyCache.observed !== nextText) {
        // Pending captures count as held: a copy already queued is not queued
        // again, and the view returns without waiting for the flush (#921).
        // A resolved copy is written synchronously instead: after a restart
        // copiesToKeep emits nothing for a record the ledger already holds
        // resolved, so a queued resolved copy lost to an exit is never
        // re-derived. Unresolved copies are re-derived, so only they queue.
        const copies = copiesToKeep(current, next, [...captures, ...pendingQuestionCaptures.values()])
        for (const copy of copies) if (copy.disposition === 'resolved') keepQuestionCapture(copy.record, copy.disposition)
        queueQuestionCaptures(copies.filter(copy => copy.disposition === 'unresolved'))
        if (copies.length === 0) emptyCopyCache = { current, captures, observed: nextText }
      }
      for (const id of identitiesToRetire(current, next, resolvedQuestionsToRetire(current, projects, null, turns, frozen), proofs?.retired)) keepQuestionProof('retired', sha256(id))
      const latestProofs = readQuestionProofs()
      if (latestProofs === null) { proofs = null; return null }
      // New retirement proofs change the observation; unchanged validated proofs already produced
      // this result. Repeating it needlessly copies and hashes every retained question (#428).
      if (latestProofs !== proofs) {
        next = observeWriterQuestions(current, projects, null, answered, now, isSettled, incarnation, latestProofs, turns, [], frozen).ledger
        nextText = compactQuestionsJson(next)
      }
      proofs = latestProofs
      const raw = parsedQuestions(file, before, !isThere(file))
      // The parsed ledger is immutable. Keep one canonical form instead of allocating another
      // complete copy for every unchanged page or terminal poll.
      if (raw !== null && rawQuestionJsonCache?.ledger !== raw) rawQuestionJsonCache = { ledger: raw, text: compactQuestionsJson(raw) }
      return raw !== null && nextText === rawQuestionJsonCache?.text ? before : nextText
    })
    if (wrote !== null) {
      lastQuestions = readQuestions(file, wrote) ?? lastQuestions
      questions = lastQuestions
      if (isSettled) {
        const migrated = rewrite(answeredPath(path), before => {
          const current = parseAnswered(before, answeredAge(answeredPath(path)))
          if (current === null) return null
          const latestProofs = readQuestionProofs()
          if (latestProofs === null) { proofs = null; return null }
          proofs = latestProofs
          const next = migratedAnswered(current, lastQuestions, latestProofs.consumed)
          const consumed = new Set(latestProofs.consumed)
          let hasNewProof = false
          for (const key of current) {
            if (Object.hasOwn(lastQuestions.legacy, key) && !consumed.has(sha256(key))) {
              keepQuestionProof('consumed', sha256(key))
              hasNewProof = true
            }
          }
          if (hasNewProof) { proofs = readQuestionProofs(); if (proofs === null) return null }
          return answeredJson(next) === answeredJson(current) ? before : answeredJson(next)
        })
        if (migrated !== null) answered = parseAnswered(migrated) ?? answered
      }
    }
  }
  // A writer that kept nothing this time says so: with no page open, the only copy of a question may be a report the next
  // one replaces, so the server reads again rather than count this read as kept (#2529). So does one that read progress.md
  // before it had held still for a second, the first read after a start included: only a settled read retires a question
  // that left the board, and the same words asked later would otherwise be taken for the old, perhaps hidden, one.
  const isUnsaved = isQuestionWriter && (questions === null || (stat !== '' && projects.length > 0 && !isSettled))
  questions ??= observeWriterQuestions(lastQuestions, projects, null, answered, now, isSettled, 'preview', previewProofs ?? undefined, turns, [], frozen).ledger
  // A record that left the ledger while its capture is still pending (retired
  // in a later pass) stays visible until the flush lands, as a synchronous
  // write would have shown it. View-only: the persisted ledger never sees
  // pending captures (#921).
  const viewQuestions = pendingQuestionCaptures.size === 0 ? questions : withCaptures(questions, [...pendingQuestionCaptures.values()])
  // A flush that stopped after a tick that landed nothing (every write
  // failed) restarts here: the queue still holds the evidence, and the next
  // view is the retry. Without this, a retained failed entry would sit until
  // a new copy arrived. A no-op while a flush is already scheduled.
  if (pendingQuestionCaptures.size > 0) scheduleQuestionCaptureFlush()
  // A question marked answered in a pane on this machine is kept off the board too.
  const tail = progressHealthCache.tail
  if (isSharedLockBlocked) isSharedLockBlocked = hasStuckSharedLock()
  const told = lostLines(path, read, lostRead, now, s)
  const warnings = [...(tail === null ? [] : [s.progressIncomplete(tail.tasks)]), ...(doneSaveError !== null && !doneSaveError.isSharedLockBlocked ? [s.journalFailed] : []), ...(droppedDone.size > 0 ? [s.journalDropped([...droppedDone.values()].reduce((sum, one) => sum + one.lines.length, 0), [...droppedDone.values()].some(one => one.isMore))] : [])]
  const finished = countManualDone(projects, now, (_key, project, task) => handKeptSeenAt(seen, project, task, now))
  const details = storageDetails(finished, s)
  const health = progressHealthCache.lines
  const droppedAt = Date.now()
  if (droppedLogCache === null || droppedAt < droppedLogCache.at || droppedAt - droppedLogCache.at >= 60000) {
    droppedLogCache = { at: droppedAt, text: read(join(dirname(path), 'progress-inbox', 'dropped.log')) }
  }
  const dropped = inboxDropped(droppedLogCache.text, prunedSince(now))
  const pruned = prunedNote({ ...prunedTotal(pageState.pruned, now), turns: dropped.age + dropped.cap }, s)
  // Proof writes above refresh this snapshot; drawing need not list the directory again.
  return { ...viewFor(projects, [basename(process.cwd())], now, countDay(journalToday(now, gone), now), manualDoneSeen(projects, seen, now, s), s, answered, seen, viewQuestions, proofs, turns, frozen, observeViewQuestions, gone), ...(isSharedLockBlocked ? { isSharedLockBlocked: true as const } : {}), ...(isUnsaved ? { isUnsaved: true as const } : {}), ...(warnings.length === 0 ? {} : { warning: warnings.join(' · ') }), ...(told.length === 0 ? {} : { told: told.join(' · ') }), ...(finished === 0 ? {} : { isCleanable: true as const }), ...(details === undefined ? {} : { details }), ...(pruned === null ? {} : { pruned }), ...(health.length === 0 ? {} : { health }) }
}

const view = (source = read(path), now = Date.now()) => {
  isViewQuestionRead = true
  try { return readBoardView(source, now) } finally { isViewQuestionRead = false }
}

// The text the board was last drawn from: the read a press's fingerprints were checked against (#2499). The page answers a
// press, and the terminal board a key, from a view drawn just before it; with none drawn yet, the file as it is now.
const drawnText = (): string => progressProjectCache?.source ?? read(path)

// The board as it is now. Only the page server's poll (`isPoll`) reads what idleReads kept (#254):
// a press, a send or a lookup that decides one reads the files fresh.
const freshView = (isPoll = false) => {
  const before = writes
  if (isPoll) idleReads?.check()
  isPollRead = isPoll
  let shown: ReturnType<typeof view>
  try { shown = view() } finally { isPollRead = false }
  writes -= before
  return shown
}


// The questions the running page can answer into their session, as it last said (`refreshRoutes`).
let routes: Record<string, AnswerRoute> = {}

// The progress bar's style, from the board's settings file (#1085); one the page or the pane
// picked shows at the next draw. A file that cannot be read means the default.
// The file also holds the language picked in Settings (#1163). One read serves both, at most every
// 10 s, so the page's idle poll does not read the file each time; a pick made here is kept at once.
const SETTINGS_MS = 10_000
let settingsKept: { text: string | null; at: number } | null = null

const settingsNow = (): string | null => {
  const now = Date.now()
  if (settingsKept !== null && now - settingsKept.at < SETTINGS_MS) return settingsKept.text
  let text: string | null
  try {
    const found = readSettings(settingsPath(path))
    text = found.kind === 'ok' ? found.text : null
  } catch { text = null }
  settingsKept = { text, at: now }
  return text
}
const barStyleNow = (): BarStyle => barStyleOf(settingsNow())
// The pick from the page or the `s` key: the settings file's other keys are kept. 'invalid' when the
// file exists but does not read as a JSON object, 'unsafe' when it is a link or a non-regular file: it is
// left as it is either way. A read or write error throws.
type SaveResult = ReturnType<typeof updateSettings>
const saveSettings = (patch: Record<string, unknown>, isBlankRefused = false): SaveResult => {
  const file = settingsPath(path)
  // The change is worked out from the file as it is when written, so a save made meanwhile is kept (#1276).
  // A failed read or write names the file on the page.
  let saved: ReturnType<typeof updateSettings>
  try { saved = updateSettings(file, text => withBoardSettings(text, patch, isBlankRefused)) } catch (error) { throw fileError(file, error) }
  if (saved.result === 'ok') settingsKept = { text: saved.text ?? null, at: Date.now() }
  return saved
}
const saveBarStyle = (style: BarStyle): SaveResult => saveSettings({ style })

const saveLanguage = (lang: SettingsLang): SaveResult => {
  const saved = saveSettings({ lang })
  if (saved.result === 'ok') s = wordsNow()
  return saved
}

// The answers queued for a session's next turn, which the page counts as handled: the terminal board, --status,
// --json and the chat view read them from the store's file so every surface shows one count (#1296).
// It names the folder without making it, as a plain print makes no folder (the page's own default, worked out
// by the same rule); a folder that is not there holds no queued answer.
const queuedDirectory = (): string => {
  const flagged = flag('--messages-dir')
  return flagged !== undefined ? resolve(flagged) : defaultMessagesDirectory(path, homedir(), process.env, process.platform)
}
const queuedMessaging = () => {
  try {
    return readQueuedMessaging(queuedDirectory(), Date.now())
  } catch { return undefined }
}
// A read on this computer settles the answers a turn ended without taking (#2431), as the page's read does, so the page, the
// terminal board and --json show one state whoever looks: through the running board when there is one (its own view, settle
// and save), or under the store's claim when none runs. With nothing to settle it costs one read of the file; a store in use
// or a write that fails leaves the answer for the next read. True when it settled something.
const settleOnRead = async (shown?: ReturnType<typeof view>): Promise<boolean> => {
  try {
    const root = queuedDirectory()
    if (!existsSync(join(root, 'messages.json'))) return false
    const done = doneSettle(shown ?? freshView())
    const now = Date.now()
    const state = readMessageState(root, now)
    if (settleDone(state, done.reports, done.isShown, now) === state) return false
    const serverUrl = await runningStoreServer(root)
    if (serverUrl !== null) {
      // True only when the store then holds nothing to settle, so a board that settled nothing never redraws in a loop.
      if ((await postMessageAction(serverUrl, 'settle', {})).kind !== 'ok') return false
      const at = Date.now()
      const after = readMessageState(root, at)
      return settleDone(after, done.reports, done.isShown, at) === after
    }
    if (hasLiveStoreLock(root)) return false
    const claim = claimMessageStore(root)
    try {
      const at = Date.now()
      const current = readMessageState(root, at)
      const next = settleDone(current, done.reports, done.isShown, at)
      if (next === current) return false
      writeMessageState(root, next, at, claim)
      return true
    } finally { claim.release() }
  } catch { return false }
}

// A window file this writer may replace: missing, or a regular file with this one name. A
// symlink, a folder or a file with another hard link (whose other names would change too) is not.
const isOwnWindowFile = (file: string): boolean => {
  try {
    const stat = lstatSync(file)
    return stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1
  } catch (error) {
    return (error as { code?: string } | null)?.code === 'ENOENT'
  }
}

// The docked window's place (#1084), in a file of its own (`windowPath`), never in the settings
// file: only this script writes it, so a setting another writer saves meanwhile is never put back
// and a settings file the person secured is never replaced. The place goes to a temp file of this
// process's own, flushed, then renamed over the window file, so a cut-off write never leaves half
// a place, and no other writer's temp file is ever touched. A window file that is not this
// writer's own (above), looked at again just before the rename, is left as it is: false, and the
// page sends the place again later.
const saveWindow = (place: Rect): boolean => {
  const file = windowPath(path)
  if (!isOwnWindowFile(file)) return false
  const temp = `${file}.${process.pid}-${randomUUID()}.tmp`
  let isOwned = false
  try {
    const fd = openSync(temp, 'wx', 0o600)
    isOwned = true
    try {
      writeFileSync(fd, JSON.stringify(place))
      fsyncSync(fd)
    } finally { closeSync(fd) }
    if (!isOwnWindowFile(file)) throw new Error('changed')
    renameSync(temp, file)
    isOwned = false
  } catch {
    if (isOwned) { try { unlinkSync(temp) } catch {} }
    return false
  }
  return true
}

// The remembered place for the next open: none when the window file is missing or unreadable.
const windowNow = (): string | null => {
  try { return readFileSync(windowPath(path), 'utf8') } catch { return null }
}

const options = () => ({
  width: Math.max(40, Math.min(process.stdout.columns || 80, 120)),
  ...terminalLook(process.env, args, process.stdout.isTTY === true),
  barStyle: barStyleNow(),
  isIdleOpen: hasFlag('--all'),
  routes,
  messaging: queuedMessaging(),
})

// How many times `rewrite` makes a change; it tells the change which try is the last.
const REWRITE_TRIES = 3
// What a change answers to have the file read again before it is made: another write landed
// while the change was being worked out.
const AGAIN = Symbol('again')
let isWriting = false

// A write to a file a Claude Code session may write at the same moment: to a temp file of
// this process's own (two boards can run at once), renamed over it, then read back; made
// again from the new text when another write landed in between or the rename failed (on
// Windows, a file another program holds open), as the pane's own writes are. A failed
// read is never an empty file. `change` can run more than once, on newer text each time, and
// is told when it runs for the last time.
const rewrite = (file: string, change: (text: string, isLast: boolean) => string | null | typeof AGAIN, onReplaced?: () => void): string | null => {
  // Only progress and its journal share the reporters' lock; polling the independent
  // ledgers keeps their existing optimistic writes. Nested journal writes retain it.
  const stem = path.replace(/\.md$/i, '')
  const isSharedFile = file === path || file.startsWith(`${stem}-journal-`)
  const isArchive = file.startsWith(`${stem}-archive-`)
  if (!isWriting && isSharedFile) {
    if (isSharedLockBlocked && stuckLock !== null && stuckLock === sharedLockMark()) throw new BoardFileError(file, 'LOCK_BUSY')
    try {
      return withLocalLock(sharedLock(path), () => {
        isSharedLockBlocked = false
        stuckLock = null
        isWriting = true
        try { return rewrite(file, change, onReplaced) } finally { isWriting = false }
      })
    } catch (error) {
      if (error instanceof BoardFileError) throw error
      const isLockBusy = error instanceof Error && error.message === 'LOCK_BUSY'
      if (isLockBusy) {
        // Kept only when the lock read the same before and after the check, so a live writer's new lock is never kept as stuck.
        const mark = sharedLockMark()
        isSharedLockBlocked = hasStuckSharedLock()
        stuckLock = isSharedLockBlocked && mark !== null && mark === sharedLockMark() ? mark : null
      }
      if (isLockBusy && isSharedLockBlocked) throw new BoardFileError(file, 'LOCK_BUSY')
      throw fileError(file, isLockBusy ? { code: 'EBUSY' } : error, isLockBusy)
    }
  }
  let failure: unknown = { code: 'EAGAIN' }
  // An idle poll starts from what it kept (#254). A change, or a torn ledger, is worked out again
  // from the file itself before anything is written: a kept copy never decides a write.
  let isFreshRead = !isKept()
  for (let attempt = 0; attempt < REWRITE_TRIES; attempt += 1) {
    const before = isFreshRead ? readFresh(file) : read(file)
    const lost = file === path ? lostRead : null
    const isLedger = file === questionsPath(path)
    if (isLedger && tornQuestions(before)) {
      if (!isFreshRead) { isFreshRead = true; forget(); attempt -= 1; continue }
      if (!quarantineQuestions(file)) return null
      continue
    }
    const wasMissing = isLedger && before === '' && !existsSync(file)
    let after: ReturnType<typeof change>
    const wasKeptChange = isKeptChange
    isKeptChange = !isFreshRead
    try {
      after = change(before, attempt === REWRITE_TRIES - 1)
    } catch (error) {
      if (error !== STALE_READ || isFreshRead) throw error
      isFreshRead = true; forget(); attempt -= 1; continue
    } finally { isKeptChange = wasKeptChange }
    if (after === AGAIN) continue
    if (after === null) return null
    // The last task went from beside some zeros: left alone, they would bring its copy back.
    if (file === path && isZeros(after)) after = ''
    if (after === before) return after
    if (!isFreshRead) { isFreshRead = true; forget(); attempt -= 1; continue }
    const temp = `${file}.${process.pid}.${Date.now().toString(36)}.board-tmp`
    let isOwned = false
    try {
      let mode: number | undefined
      try {
        mode = statSync(file).mode & 0o777
      } catch (error) {
        if ((error as { code?: string } | null)?.code !== 'ENOENT') throw error
      }
      // Exclusive creation avoids truncating somebody else's temp. Apply the old mode
      // after writing too, since the process umask may be more restrictive than it.
      const fd = openSync(temp, 'wx', mode ?? 0o600)
      isOwned = true
      closeSync(fd)
      writeFileSync(temp, after)
      // The ledger (#2628), progress.md, its journal and its archive (#2771) are flushed before they are placed, so a
      // power loss cannot leave an empty, zero-filled or partial file under their names; a flush that fails leaves the old
      // file as it is. It comes before the chmod, since a read-only mode would refuse the flush's own open. Not in the page
      // server (`--serve-child`, the only process that runs startServer): it answers every message on this event loop, and a
      // flush there would hold them all while the disk answers, so what it writes stays unflushed, as on main.
      if ((isLedger || isSharedFile || isArchive) && !args.includes('--serve-child')) flushFile(temp)
      if (lost !== null) saveUnused(path, lost)
      if (mode !== undefined) chmodSync(temp, mode)
      if (wasMissing) {
        if (!placeOwnedQuestionFile(temp, file)) {
          if (!existsSync(file)) {
            // A failed move must not delete the only complete copy.
            isOwned = false
            throw { code: 'EAGAIN' }
          }
          unlinkSync(temp)
          continue
        }
      } else {
        // `change` can take long (a sweep reads and writes question files for each block that
        // asks), and a rename over a file another agent wrote meanwhile would undo that write:
        // look at the file once more and make the change again from what it holds now.
        if (readFresh(file) !== before) {
          unlinkSync(temp)
          isOwned = false
          continue
        }
        let isChanged = false
        try {
          // A virus scanner or indexer can hold the just-written temp file, or the file it
          // replaces, for a moment on Windows (#696): the rename is tried again after short
          // waits, since the three tight retries of the whole change never outlast that hold.
          // Look at the file again before each retry so a write that landed while the rename
          // was refused is not overwritten by the old temp (#1103).
          let lastError: unknown
          patiently(() => {
            if (lastError !== undefined) {
              if (isLedger && !existsSync(file)) return
              if (readFresh(file) !== before) {
                isChanged = true
                return
              }
            }
            try {
              renameSync(temp, file)
              lastError = undefined
            } catch (error) {
              lastError = error
              throw error
            }
          })
          if (!isChanged && lastError !== undefined) throw lastError
        } catch (error) {
          if (!isLedger || existsSync(file)) throw error
          if (!placeOwnedQuestionFile(temp, file)) {
            if (!existsSync(file)) isOwned = false
            throw error
          }
        }
        if (isChanged) {
          unlinkSync(temp)
          isOwned = false
          continue
        }
      }
    } catch (error) {
      failure = error
      try {
        if (isOwned) unlinkSync(temp)
      } catch {}
      continue
    }
    writes += 1
    // The file is replaced now, even if reading it back fails below.
    if (lost !== null) noteRestored(path, lost, Date.now())
    onReplaced?.()
    const stamp = isViewQuestionRead && file !== path ? ownWriteStamp(file) : null
    if (readFresh(file) === after) {
      rememberOwnWrite(file, stamp)
      // A press is not undone by a copy from before it (#2771). A copy that the board did not take stays, for the write that
      // takes the damage away: the next one makes it again.
      if (file === path && !lost?.unused) (args.includes('--serve-child') ? keepCopyLater : keepCopy)(path, Buffer.from(after))
      return after
    }
    failure = { code: 'EAGAIN' }
  }

  throw fileError(file, failure)
}

// Windows looks in the current folder first for a program started by name, and an agent's folder
// can be a cloned repository: the system's own tools go by their full path, from the board's folder.
const system32 = (name: string): string => join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', name)
const powershell = (): string => system32('WindowsPowerShell\\v1.0\\powershell.exe')

// clip.exe reads its input in the console's code page (950 on a Traditional Chinese Windows), so text
// outside ASCII reached the clipboard garbled while the board said it was copied (#817). That text goes
// to PowerShell's Set-Clipboard as base64, which no code page changes; PowerShell takes about a second
// to start, so ASCII stays with clip.exe. A command line holds at most 32,767 characters; 30,000 leaves
// room for the program's path and its flags.
const windowsClipboard = (text: string): Array<[string, string[]]> => {
  if (/^[\x00-\x7f]*$/.test(text)) return [[system32('clip.exe'), []]]
  const command = `Set-Clipboard -Value ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(text).toString('base64')}')))`
  return command.length < 30000 ? [[powershell(), ['-NoProfile', '-NonInteractive', '-Command', command]]] : []
}

const copy = (text: string): boolean => {
  // OSC 52 asks the terminal itself to set the clipboard, which works over SSH too; the
  // system's own tool is tried as well, since not every terminal honours it.
  // On a terminal the OSC 52 write counts as copied: over SSH it is often the only way there is.
  const isOsc = process.stdout.isTTY === true
  if (isOsc) process.stdout.write(`\u001b]52;c;${Buffer.from(text).toString('base64')}\u0007`)
  // Each tool by its full path in the system's own folders, never one a project put on PATH (#2214).
  const named: Array<[string, string[]]> = process.platform === 'darwin' ? [['pbcopy', []]] : [['wl-copy', []], ['xclip', ['-selection', 'clipboard']], ['xsel', ['-b', '-i']]]
  const tools: Array<[string, string[]]> = process.platform === 'win32' ? windowsClipboard(text)
    : named.flatMap(([name, rest]): Array<[string, string[]]> => { const file = systemProgram(name); return file === undefined ? [] : [[file, rest]] })
  // A clipboard tool that hangs (X forwarded over a slow link) must not freeze the board. PowerShell
  // takes about a second to start, so it gets 5 s; it reads the text from its command, not its input,
  // and runs hidden so no console window flashes.
  const isNative = tools.some(([tool, rest]) => {
    const isPowershell = tool === powershell()
    return startHelperSync(tool, rest, { cwd: dirname(path), input: isPowershell ? undefined : text, stdio: ['pipe', 'ignore', 'ignore'], timeout: isPowershell ? 5000 : 2000, windowsHide: isPowershell }).status === 0
  })
  return isNative || isOsc
}

// A browser that starts and then exits with an error at once (no display, no sandbox) opened no
// window, so a launch counts only when it exits cleanly or is still running a moment later.
const LAUNCH_GRACE_MS = 750
// A program still running after the grace is not stopped, so this never says 'unknown'.
const watchLaunch = (child: ChildProcess, onResult: (result: LaunchResult) => void): void => {
  let isSettled = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const finish = (result: LaunchResult) => {
    if (isSettled) return
    isSettled = true
    if (timer !== undefined) clearTimeout(timer)
    onResult(result)
  }
  child.once('error', () => finish('failed'))
  child.once('exit', code => finish(code === 0 ? 'started' : 'failed'))
  child.once('spawn', () => {
    child.unref()
    timer = setTimeout(() => finish('started'), LAUNCH_GRACE_MS)
  })
}

// Start-Process creates the long-lived program without forwarding a shell's extra handles: a
// program Node starts itself inherits the two extra pipes Cursor's shell passes on, since they
// reach Node as plain inheritable handles outside its standard streams, and holds them open for as
// long as it runs (#1158). PowerShell is hidden; a browser started from it keeps its normal visible
// window. Several programs are tried in the one PowerShell run, in order, and the PID printed is
// the first that started: each PowerShell start costs about a second, and the caller's turn waits
// for every one of them. Start-Process returns as soon as the program exists, so with `graceMs` a
// program that exits with an error within that time (no display, no sandbox) counts as not started
// and the next one is tried, the way watchLaunch does it elsewhere. Start-Process reads -FilePath and
// -WorkingDirectory as wildcards, so a program's path and the folder are escaped. A page's address
// is not: it never names a file, so Start-Process hands it to the shell as written, and an escaped
// one would reach the browser with backticks in it.
// PowerShell ends a single-quoted string at the curly quotes too, so each is doubled like '.
const psLiteral = (value: string): string => `'${value.replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&')}'`
const psWildcardLiteral = (value: string): string => `([Management.Automation.WildcardPattern]::Escape(${psLiteral(value)}))`
const isAddress = (value: string): boolean => /^[a-z][a-z\d+.-]+:\/\//i.test(value)
const windowsArgument = (value: string): string => `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`
type WindowsStartOptions = { isHidden?: boolean; env?: NodeJS.ProcessEnv; isPiped?: boolean; graceMs?: number }
const windowsStart = (bins: string | string[], argv: string[], options: WindowsStartOptions = {}): ChildProcess => {
  const programs = (Array.isArray(bins) ? bins : [bins]).map(bin => isAddress(bin) ? psLiteral(bin) : psWildcardLiteral(bin)).join(', ')
  const command = windowsStartScript({
    programs,
    argumentExpression: argv.length === 0 ? "''" : psLiteral(argv.map(windowsArgument).join(' ')),
    workingDirectory: psWildcardLiteral(dirname(path)),
    isHidden: Boolean(options.isHidden),
    graceMs: options.graceMs,
    allowExternalEscape: !(process.env.AGENT_BOARD_TEST_PID && process.env.AGENT_BOARD_TEST_NO_JOB_ESCAPE === '1'),
  })
  return startHelper(system32('WindowsPowerShell\\v1.0\\powershell.exe'), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], {
    cwd: dirname(path), stdio: options.isPiped ? ['ignore', 'pipe', 'pipe'] : 'ignore', windowsHide: true, env: options.env,
  })
}

const realTimers = { set: (fn: () => void, ms: number): unknown => setTimeout(fn, ms), clear: (handle: unknown): void => clearTimeout(handle as ReturnType<typeof setTimeout>) }

// The board's own browser profile (#1084), in the board's private runtime folder and made private
// like the message store. Null when it cannot be: the window then opens as it did before.
const browserProfile = (): string | null => {
  try {
    const runtime = process.env.XDG_RUNTIME_DIR
    const dir = join(runtime ? join(runtime, 'agent-board') : join(homedir(), '.cache', 'agent-board'), 'browser')
    privateFolder(dir)
    return dir
  } catch {
    return null
  }
}

// The window docked on the right, or at the place the person last gave it (#1084), in one
// PowerShell run, as windowsStart: it first prints the screens' work areas, then reads the
// browser's arguments back as one base64 line and starts the first program that starts: today's
// plain app window when there is no dock (hooks/board-dock.ts, dockCommand).
const dockLaunch = (programs: string[], target: string, done: (result: LaunchResult) => void): void => {
  const list = programs.map(bin => isAddress(bin) ? psLiteral(bin) : psWildcardLiteral(bin)).join(', ')
  const command = dockCommand(list, psWildcardLiteral(dirname(path)), LAUNCH_GRACE_MS)
  let child: ChildProcess
  try {
    child = startHelper(system32('WindowsPowerShell\\v1.0\\powershell.exe'), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], {
      cwd: dirname(path), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    })
  } catch {
    return done('failed')
  }
  // The profile folder is made private while PowerShell starts.
  const profile = browserProfile()
  watchDockLaunch(child, line => {
    const argv = dockArguments(target, windowPlaceOf(windowNow()), probeOf(line), profile)
    return `${Buffer.from(argv.map(windowsArgument).join(' '), 'utf16le').toString('base64')}\n`
  }, done, { timers: realTimers })
}

// A file or a page's address in the browser.
// Over SSH no window would reach the person, and a board a test started never opens one on the
// tester's screen (#959).
const isNoWindowHere = (): boolean => Boolean(process.env.SSH_CONNECTION || process.env.SSH_TTY || process.env.AGENT_BOARD_TEST_PID)

// done hears 'started', 'failed' or 'unknown' (hooks/board-dock.ts, LaunchResult); only a failed step
// is followed by the next one (#2141).
const openInBrowser = (target: string, done: (result: LaunchResult) => void, asApp = false): void => {
  if (isNoWindowHere()) return done('failed')
  const fallback = (finish = done) => {
    if (process.platform === 'win32') {
      try { watchStartLaunch(windowsStart(target, []), finish, { timers: realTimers }) } catch { finish('failed') }
      return
    }
    // The system's own opener, never one a project put on PATH (#2214).
    const opener = systemProgram(process.platform === 'darwin' ? 'open' : 'xdg-open')
    if (opener === undefined) return finish('failed')
    // Waited on only for the launch grace: with no desktop, xdg-open can run a text browser that
    // never returns, and the agent's command would wait with it.
    try {
      watchLaunch(startHelper(opener, [target], { cwd: dirname(path), detached: true, stdio: 'ignore', windowsHide: true }), finish)
    } catch {
      finish('failed')
    }
  }

  if (!asApp) return fallback()

  const candidates: string[] = []
  if (process.platform === 'win32') {
    const progX86 = process.env['ProgramFiles(x86)'] || process.env.ProgramFiles
    const prog = process.env.ProgramFiles
    const local = process.env.LOCALAPPDATA
    if (progX86) candidates.push(join(progX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
    if (prog) candidates.push(join(prog, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
    if (local) candidates.push(join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
    if (prog) candidates.push(join(prog, 'Google', 'Chrome', 'Application', 'chrome.exe'))
    if (progX86) candidates.push(join(progX86, 'Google', 'Chrome', 'Application', 'chrome.exe'))
    if (local) candidates.push(join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'))
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      'google-chrome',
      'chrome',
    )
  } else {
    candidates.push(
      'google-chrome',
      'google-chrome-stable',
      'chromium',
      'chromium-browser',
      'microsoft-edge',
      'microsoft-edge-stable',
    )
  }

  // A browser by its install path, or by its name in the system's own folders: never one a project put on PATH (#2214).
  const installed = candidates.flatMap(bin => {
    const file = isAbsolute(bin) ? bin : systemProgram(bin)
    return file !== undefined && existsSync(file) ? [file] : []
  })

  // On Windows every candidate goes into the one PowerShell run (#1158): a start for each would
  // keep the caller waiting a second per browser that is not there or cannot start, and the Edge
  // path repeats when only one Program Files folder is set.
  if (process.platform === 'win32') {
    const programs = [...new Set(installed)]
    if (programs.length === 0) return fallback()
    const asToday = (settle: (result: LaunchResult) => void): void => {
      try {
        watchStartLaunch(windowsStart(programs, [`--app=${target}`], { graceMs: LAUNCH_GRACE_MS }), settle, { timers: realTimers })
      } catch {
        settle('failed')
      }
    }
    // Docked first (#1084); a dock that cannot start, or a screen too narrow for one, opens as before.
    launchInOrder([settle => dockLaunch(programs, target, settle), asToday, settle => fallback(settle)], done)
    return
  }

  const tryCandidate = (index: number): void => {
    if (index >= installed.length) return fallback()
    const bin = installed[index]!
    try {
      watchLaunch(startHelper(bin, [`--app=${target}`], { cwd: dirname(path), detached: true, stdio: 'ignore', windowsHide: false }), result => result === 'failed' ? tryCandidate(index + 1) : done(result))
    } catch {
      tryCandidate(index + 1)
    }
  }

  tryCandidate(0)
}

const isRegularFile = (file: string): boolean => {
  try {
    const stat = lstatSync(file)
    return stat.isFile() && !stat.isSymbolicLink()
  } catch {
    return false
  }
}

const isSymlinkOrNonRegular = (file: string): boolean => {
  try {
    const stat = lstatSync(file)
    return stat.isSymbolicLink() || !stat.isFile()
  } catch (error) {
    if ((error as { code?: string } | null)?.code === 'ENOENT') return false
    return true
  }
}

// Into the archive first, then out of the file, as the pane does: a crash between the two
// leaves the work in both, never in neither. An entry already archived by an earlier try
// (another session wrote meanwhile) is not archived twice. How many entries went, or null
// when a file could not be written.
// Entries are counted with their number: two done blocks with the same title and steps make
// the same entry text, and both leave (#231).
type ArchiveCapture = { before: string; after: string; span?: BlockSpan; spans?: readonly BlockSpan[]; archiveFile?: string; archiveAfter?: string; entries: string[] }

// The entries a press appended on its earlier tries (`written`) that this try no longer takes: of each text, the copies the
// press counts as archived beyond those this try takes, at most as many as it appended itself. An entry an interrupted
// earlier save left (taken over from the pending note) stays where it is.
const givenBack = (written: readonly string[], taken: readonly string[], counted: ReadonlyMap<string, number>): string[] =>
  [...new Set(written)].flatMap(entry => {
    const extra = Math.min(written.filter(one => one === entry).length, (counted.get(entry) ?? 0) - taken.filter(one => one === entry).length)
    return extra > 0 ? Array.from({ length: extra }, () => entry) : []
  })

const archiveOut = (take: (text: string, isLast: boolean) => { text: string; entries: string[]; span?: BlockSpan; spans?: readonly BlockSpan[] } | null | typeof AGAIN, now: number, onReplaced?: () => void, onArchived?: (details: ArchiveCapture) => void): number | null => {
  const archived = new Map<string, number>()
  const pendingFile = pendingArchivePath(path)
  let pending: PendingArchiveRecord[] = []
  if (isRegularFile(pendingFile)) {
    try {
      pending = parsePendingArchive(read(pendingFile))
    } catch {}
  }
  let didRemove = false
  let archiveFile: string | undefined
  let archiveAfter: string | undefined
  const writtenAll: string[] = []
  let lastCapture: ArchiveCapture | null = null
  // The notes (#2548) this call has made for the blocks it takes out, and those of the try that stands: the ones that do not
  // stand are taken out again, and all of them when the replace never happens.
  const noted: NoteKey[] = []
  let standing: NoteKey[] = []
  // A press (an Archive or a bulk archive, which asks what it archived) is one transaction (#2499): the archive is written in
  // one part for the whole press, a try that no longer takes a row gives back the entry an earlier try appended for it, and
  // once the progress file is replaced the press takes nothing more. Tidy sweeps keep their retries as they were.
  const isPress = onArchived !== undefined
  let isReplaced = false
  let pressPart: string | undefined
  let wrote: string | null = null
  try { wrote = rewrite(path, (text, isLast) => {
    // Read back after the replace, another writer's file is that writer's: the press's write and its Undo stand as made.
    if (isPress && isReplaced) return text
    didRemove = false
    lastCapture = null
    const currentBoardHash = createHash('sha256').update(text).digest('hex')
    const result = take(text, isLast)
    if (result === AGAIN) return AGAIN
    const taken: { text: string; entries: string[]; span?: BlockSpan; spans?: readonly BlockSpan[] } = result ?? { text, entries: [] }
    // This press's own appends beyond what this try takes: their rows were edited or removed since an earlier try.
    const dropped = isPress ? givenBack(writtenAll, taken.entries, archived) : []
    // Text changed with nothing to archive (a hidden date added to a finished step, #922).
    if (taken.entries.length === 0 && dropped.length === 0) return result === null ? text : taken.text
    didRemove = taken.entries.length > 0
    const counted = new Map(archived)
    for (const entry of dropped) counted.set(entry, (counted.get(entry) ?? 0) - 1)
    for (const [entry, count] of counted) if (count <= 0) counted.delete(entry)
    const fresh = unwrittenEntries(taken.entries, counted)
    let batchMissing: string[] = []
    if (fresh.length > 0 || counted.size > 0 || dropped.length > 0) {
      const month = archivePath(path, now)
      const part = isPress ? (pressPart ??= partOf(month)) : partOf(month)
      // Earlier parts of this month keep the copy-count baseline stable across part rotations.
      const earlier = monthParts(month, existsSync).filter(one => one !== part).map(read)
      const kept = rewrite(part, written => {
        const past = dropped.length === 0 ? written : dropArchiveEntries(written, dropped, s.archiveTitle)
        // A previous process may have saved the archive but failed to remove the task.
        const planned = nextPendingArchive([past, ...earlier], fresh, counted, pending, currentBoardHash)
        archiveFile = part
        batchMissing = planned.missing
        if (planned.missing.length === 0 && counted.size === 0 && past === written) return past
        if (isSymlinkOrNonRegular(pendingFile)) {
          throw fileError(pendingFile, Object.assign(new Error('EEXIST: refusing to write symlinked or non-regular pending note'), { code: 'EEXIST' }))
        }
        // With every entry given back, no save of this press is pending any more.
        if (planned.records.length === 0) {
          try { if (isRegularFile(pendingFile)) unlinkSync(pendingFile) } catch (error) { throw fileError(part, error) }
          pending = []
          return past
        }
        const temp = `${pendingFile}.${process.pid}.${Date.now().toString(36)}.board-tmp`
        try {
          const fd = openSync(temp, 'wx', 0o600)
          closeSync(fd)
          writeFileSync(temp, JSON.stringify({ version: 1, boardHash: currentBoardHash, entries: planned.records }) + '\n')
          renameSync(temp, pendingFile)
        } catch (error) {
          try { unlinkSync(temp) } catch {}
          throw fileError(part, error)
        }
        pending = planned.records
        return planned.missing.length === 0 ? past : `${past.trim() === '' ? `${s.archiveTitle}\n\n` : past.replace(/\s*$/, '\n\n')}${planned.missing.join('\n\n')}\n`
      })
      if (kept === null) return null
      archiveAfter = kept
      for (const entry of dropped) writtenAll.splice(writtenAll.lastIndexOf(entry), 1)
      archived.clear()
      for (const [entry, count] of counted) archived.set(entry, count)
      writtenAll.push(...batchMissing)
      for (const entry of fresh) archived.set(entry, (archived.get(entry) ?? 0) + 1)
    }
    // Noted where the archive entry is appended, before progress.md is replaced: the session's own write in between finds the
    // block still there, and one after the replace finds its note (#2548). Made again on a retry, the note is the same.
    standing = taken.entries.length > 0 ? archivedNotesOf(text, taken.text) : []
    if (standing.length > 0) { editNotes(past => addNotes(past, standing, now)); noted.push(...standing) }
    // Undo puts back the pass that is written: its rows, and the entries of exactly those rows.
    if (taken.entries.length > 0) lastCapture = { before: text, after: taken.text, ...(taken.span === undefined ? {} : { span: taken.span }), ...(taken.spans === undefined ? {} : { spans: taken.spans }), ...(archiveFile === undefined ? {} : { archiveFile }), ...(archiveAfter === undefined ? {} : { archiveAfter }), entries: [...taken.entries] }
    return taken.text
  }, () => {
    isReplaced = true
    onReplaced?.()
    if (lastCapture !== null) onArchived?.(lastCapture)
  }) } catch (error) { dropNoted(noted); throw error }
  dropNoted(wrote === null ? noted : noted.filter(note => !standing.some(one => sameBlock(one, note))))

  if (wrote !== null && didRemove && isRegularFile(pendingFile)) {
    try {
      unlinkSync(pendingFile)
    } catch (error) {
      const rawCode = error !== null && typeof error === 'object' && 'code' in error ? (error as { code?: unknown }).code : undefined
      const code = typeof rawCode === 'string' && /^[A-Z0-9_]+$/.test(rawCode) ? rawCode : undefined
      process.stderr.write(`${s.pendingNoteRemoveFailed(basename(pendingFile), code)}\n`)
    }
  }

  return wrote === null ? null : [...archived.values()].reduce((sum, one) => sum + one, 0)
}

// A change to the note file (#2548): read again and made over the newest text by `rewrite`, written whole by a rename, so a note the
// pane saved meanwhile is kept. A file that cannot be read or is not a whole version-1 file is left as it is (`change` answers
// null), and a failure here is never an error: the block only comes back, as it did before this fix.
const editNotes = (change: (past: string) => string | null): void => {
  try { rewrite(archivedNotesPath(path), past => change(past)) } catch {}
}
const dropNoted = (gone: readonly NoteKey[]): void => { if (gone.length > 0) editNotes(past => dropNotes(past, gone)) }

// How long ago the hidden list was written; 0 when that cannot be told, so a list that is not
// JSON counts as a write caught half-way and a press never writes over the marks in it.
const answeredAge = (file: string): number => {
  try {
    return Date.now() - statKept(file).mtimeMs
  } catch {
    return 0
  }
}

// A press whose board write never landed takes back only the journal lines it added: lines
// that were there before, or that another writer added meanwhile, stay as they are. If that
// fails too, the board's own error is the true one: some changes may already be saved.
// Otherwise nothing of this press is left, so the count of writes goes back to before it.
const undoJournal = (added: Map<string, number>, journal: string, writesBefore: number, error?: unknown): void => {
  try {
    if (added.size > 0) rewrite(journal, past => {
      const remaining = new Map(added)
      return past.split(/(?<=\n)/).filter(line => {
        const entry = line.replace(/\r?\n$/, '')
        const count = remaining.get(entry) ?? 0
        if (count === 0) return true
        remaining.set(entry, count - 1)
        return false
      }).join('')
    })
  } catch (undoError) {
    throw error ?? undoError
  }
  writes = writesBefore
}

// Only the latest Confirm done or Archive press in this server process can be undone (#566).
let lastUndo: { token: string; record: UndoRecord; stage?: 'archive' | 'journal' | 'done'; label?: string } | null = null
const undoProject = (text: string, project: string): string => project === s.uncategorized && sectionOfProject(seenOf(linesOf(text)), project) === null ? '' : project

const undoLastPress = (token?: string): { ok: boolean; note: string; retryUndo?: boolean } => {
  const entry = lastUndo
  if (entry === null || !token || entry.token !== token) return { ok: false, note: s.undoNothing }
  lastUndo = null
  const { record } = entry
  drainQuestionCaptures()
  if (entry.stage === undefined) {
    let reason: 'changed' | 'gone' | null = null
    const wrote = rewrite(path, current => {
      const reverted = applyUndo(current, record)
      if (!reverted.ok) { reason = reverted.reason; return null }
      if (record.kind === 'archive' && record.archiveFile !== undefined && record.archiveEntries.length > 0 && !applyArchiveUndo(read(record.archiveFile), record, s.archiveTitle).ok) {
        reason = 'changed'
        return null
      }
      return reverted.text
    })
    if (wrote === null) return { ok: false, note: reason === 'gone' ? s.undoGone : reason === 'changed' ? s.undoChanged : s.boardWriteFailed }
  }
  const failStage = (stage: 'archive' | 'journal' | 'done') => { lastUndo = { ...entry, stage }; return { ok: false, note: s.boardWriteFailed, retryUndo: true } }
  // The archive step is one write for the whole press. Once the file is replaced it is done, even if reading it back failed:
  // a retry never takes the entries out a second time.
  if (record.kind === 'archive' && record.archiveFile !== undefined && record.archiveEntries.length > 0 && entry.stage !== 'done') {
    let isReplaced = false
    try {
      if (rewrite(record.archiveFile, past => { const c = applyArchiveUndo(past, record, s.archiveTitle); return c.ok ? c.text : null }, () => { isReplaced = true }) === null && !isReplaced) return failStage('archive')
    } catch { return failStage(isReplaced ? 'done' : 'archive') }
  } else if (record.kind === 'done' && record.journalFile !== undefined && record.journalLines.length > 0) {
    try { undoJournal(new Map(record.journalLines), record.journalFile, writes) } catch { return failStage('journal') }
  }
  // The undone block is on the board again: the session's write of it is a write like any other.
  if (record.kind === 'archive') dropNoted(undoneNotesOf(record))
  try { view() } catch {}
  return { ok: true, note: s.undoneOne(entry.label ?? record.title) }
}

// The rows a Done section shows, taken in one press (#2499): every row was resolved against one view of the board, they
// are looked up together in the file, and the progress file and the archive are each written once. One Undo record keeps
// the whole press, and one archive step takes its entries back out. A row that stays is named; if the progress file was
// replaced but could not be read back, the rows still count as moved and the Undo is kept.
type ArchiveAsk = Extract<BoardAction, { type: 'archive' }>
// The task a row's reference names (review of #2512): a hand-kept namesake at another line of the project is not this row, so
// its questions neither hold this row back nor count as this row's.
const rowTasks = (projects: readonly ProgressProject[], ref: TaskRef): ProgressTask[] => {
  const tasks = refTasks(projects, ref)
  if (ref.session !== null || tasks.length < 2) return tasks
  return tasks.filter(task => task.line === ref.line)
}
// What the press found in the file it took from (#2539): `moved` the tasks that left (a block takes every task written in it,
// not only the row pressed), `along` those of them that no row of the press named, `why` a row that stays because it is
// written inside a session's block, and `swept` a row that left with such a block.
type ManyPass = {
  taken: ArchiveAsk[]; retention: ArchiveAsk[]; missed: ArchiveAsk[]; owners: Array<{ title: string; session: string | null; last?: number }>
  moved: number; along: Array<{ title: string; isOpen: boolean }>; why: Map<ArchiveAsk, string>; swept: ArchiveAsk[]
}
// The tasks a press took out of `text`, and why a row it could not take stays (#2539). A session's block takes every task
// written in it with the row that names it, so those leave too: they are counted, and one that is still open is named. A
// row for a task written inside a block (a hand-kept task between its markers) cannot leave alone: it moved if its block did,
// else it stays with its block, whose state tells why.
const whereTasksWent = (text: string, current: readonly ProgressProject[], got: { spans: readonly BlockSpan[]; missed: readonly TaskRef[]; pressed: readonly number[] }, eligible: readonly ArchiveAsk[], now: number, gone: ReadonlySet<string>): Pick<ManyPass, 'moved' | 'along' | 'why' | 'swept'> => {
  const tasks = current.flatMap(project => project.tasks)
  const inside = (spans: readonly BlockSpan[], line: number): boolean => spans.some(span => line >= span.start && line <= span.end)
  const leaving = tasks.filter(task => inside(got.spans, task.line))
  // A row of the press names its own span's first task (takeTasks says which); every other task that left went along.
  const along = leaving.filter(task => !got.pressed.includes(task.line)).map(task => ({ title: task.title, isOpen: !isTaskComplete(task) }))
  const blocks = scanBlocks(linesOf(text))
  const seen = seenOf(linesOf(text))
  const why = new Map<ArchiveAsk, string>()
  const swept: ArchiveAsk[] = []
  for (const action of eligible.filter(one => got.missed.includes(one.ref))) {
    if (action.ref.session !== null) continue
    const task = rowTasks(current, action.ref)[0]
    if (task === undefined) continue
    if (inside(got.spans, task.line)) { swept.push(action); continue }
    const block = blocks.find(one => task.line >= one.start && task.line <= one.end)
    // The block is live only when archiving its own row would be refused too: the check takeTask makes.
    if (block !== undefined) why.set(action, isBlockArchivable(text, block, blockHeading(seen, block), true, now, lastSeen, staleTimeoutMs(), gone) ? s.archiveInBlock : s.archiveInLiveBlock)
  }
  return { moved: leaving.length, along, why, swept }
}
const archiveMany = (actions: readonly ArchiveAsk[], refusals: ReadonlyArray<{ title: string; note: string }>): { ok: boolean; note: string; canUndo?: true; undoToken?: string } => {
  // The last Undo is replaced only when this press writes: a press that finds its rows gone (a second press of the same
  // icon) leaves the first press's Undo as it was (#2552).
  const now = Date.now()
  const stayed = refusals.map(one => s.archiveRowStayed(one.title, one.note))
  if (actions.length === 0) return { ok: false, note: stayed.length > 0 ? stayed.join(' ') : s.archiveGone }
  // Each row as the page drew it, from the read its fingerprint was checked against: the press takes that text or nothing (#2499).
  const drawnSource = drawnText()
  const drawnGone = goneBlocksOf(parseProgress(drawnSource))
  const drawn = new Map<TaskRef, string>()
  for (const action of actions) {
    const one = rowText(drawnSource, action.ref, now, s, lastSeen, staleTimeoutMs(), drawnGone)
    if (one !== null) drawn.set(action.ref, one)
  }
  view()
  const projects = parseProgress(read(path))
  const ledger = readQuestions(questionsPath(path))
  const eligible: ArchiveAsk[] = []
  for (const action of actions) {
    const hasQuestions = rowTasks(projects, action.ref).some(task => task.steps.some(step => step.status === 'waiting'))
    if (hasQuestions && (ledger === null || !archiveQuestionsKept(projects, action.ref, ledger))) stayed.push(s.archiveRowStayed(action.title, s.questionRetentionFailed))
    else eligible.push(action)
  }
  if (eligible.length === 0) return { ok: false, note: stayed.join(' ') }
  const byRef = new Map(eligible.map(action => [action.ref, action] as const))
  const rowsOf = (refs: readonly TaskRef[]): ArchiveAsk[] => refs.flatMap(ref => byRef.get(ref) ?? [])
  // What the latest look at the file found, and the look of the one write the press made (#2499: one press, one write).
  let pass: ManyPass = { taken: [], retention: [], missed: [], owners: [], moved: 0, along: [], why: new Map(), swept: [] }
  let committed: { details: ArchiveCapture; pass: ManyPass } | null = null
  let count: number | null = null
  let failure: unknown = null
  try {
    count = archiveOut(text => {
      const current = parseProgress(text)
      let frozen: ReadonlySet<string> | null = null
      const skip = (ref: TaskRef): boolean => {
        const asking = rowTasks(current, ref).some(task => task.steps.some(step => step.status === 'waiting'))
        frozen ??= cutOffScopes(current, cutOffSpans(text, isCutSettledAt(now)))
        return asking && !keepAskedQuestions(current, ref, now, frozen)
      }
      const got = takeManyTasks(text, eligible.map(action => action.ref), now, s, lastSeen, staleTimeoutMs(), goneBlocksOf(current), skip, drawn)
      pass = { taken: rowsOf(got.taken), retention: rowsOf(got.refused), missed: rowsOf(got.missed), owners: got.owners, ...whereTasksWent(text, current, got, eligible, now, goneBlocksOf(current)) }
      return { text: got.text, entries: got.entries, ...(got.spans.length > 0 ? { spans: got.spans } : {}) }
    }, now, undefined, details => { lastUndo = null; committed = { details, pass } })
  } catch (error) {
    failure = error
  }
  const wrote = committed as { details: ArchiveCapture; pass: ManyPass } | null
  const named = (one: ManyPass): string[] => [
    ...one.retention.map(action => s.archiveRowStayed(action.title, s.questionRetentionFailed)),
    ...one.missed.filter(action => !one.swept.includes(action)).map(action => s.archiveRowStayed(action.title, one.why.get(action) ?? s.archiveGone)),
  ]
  if (wrote === null) {
    if (failure !== null) throw failure
    if (count === null) return { ok: false, note: s.boardWriteFailed }
    return { ok: false, note: [...stayed, ...named(pass)].join(' ') }
  }
  // Undo puts back the pass that was written: its rows, their spans and owners, and their entries.
  const { details, pass: took } = wrote
  const opened = took.along.filter(one => one.isOpen).map(one => one.title)
  const note = [s.tidyMoved(Math.max(took.moved, took.taken.length)), ...(opened.length > 0 ? [s.archiveAlongOpen(opened)] : []), ...stayed, ...named(took)].join(' ')
  try { trimQuestionFiles(now) } catch {}
  const { before, after, spans, archiveFile, archiveAfter, entries } = details
  const first = took.owners[0]
  if (spans === undefined || spans.length === 0 || first === undefined || took.taken[0] === undefined) return { ok: true, note }
  const record = recordUndo(before, after, {
    kind: 'archive', title: first.title, project: undoProject(before, took.taken[0].ref.project), session: first.session, start: spans[0]!.start, end: first.last ?? spans[0]!.end,
    ...(spans.length > 1 ? { spans, owners: took.owners } : {}),
    ...(archiveFile === undefined ? {} : { archiveFile }), ...(archiveAfter === undefined ? {} : { archiveAfter }), archiveEntries: entries,
  })
  // The restore line names every task the Undo brings back, the ones that went along with their session too (#2578).
  const titles = [...new Set([...took.taken.map(action => action.title), ...took.along.map(one => one.title)])]
  const token = randomUUID()
  lastUndo = { token, record, label: titles.join(', ') }
  return { ok: true, note, canUndo: true, undoToken: token }
}

// What a key's action does to the files, and the line the board shows after it.
const act = (action: BoardAction, fallback?: { copyText?: string; tone?: 'done' | 'alert' }): string => {
  lastUndo = null
  const done = (text: string): string => {
    if (fallback !== undefined) fallback.tone = 'done'
    return text
  }
  const now = Date.now()
  // Chosen once, so lines a failed press takes back come out of the part they went to.
  const journal = partOf(journalPath(path, now))
  if (action.type === 'copy') {
    if (copy(action.text)) return done(s.copied)
    if (fallback !== undefined) fallback.copyText = action.text
    return s.boardCopyFailed(action.text)
  }
  if (action.type === 'done') {
    let confirmed: ConfirmedTask | null = null
    let doneBefore = ''
    const added = new Map<string, number>()
    let isReplaced = false
    const writesBefore = writes
    let wrote: string | null
    try {
      wrote = rewrite(path, text => {
        if (confirmed !== null && confirmMatches(text, confirmed.ref, s)) return text
        // The gone set comes from the text this retry reads, so a session that
        // resumed since the press was drawn is never confirmed as gone (#1092).
        const gone = goneBlocksOf(parseProgress(text))
        const next = confirmTask(text, action.ref, now, s, lastSeen, staleTimeoutMs(), gone)
        if (next === null) return null
        doneBefore = text
        const lines = next.entries.map(entry => journalLine(entry, now, s))
        rewrite(journal, past => {
          const missing = lines.filter(line => !past.split(/\r?\n/).includes(line))
          for (const line of missing) added.set(line, Math.max(added.get(line) ?? 0, missing.filter(entry => entry === line).length))
          return appendJournal(past, missing, s)
        })
        confirmed = next
        return next.text
      }, () => { isReplaced = true })
    } catch (error) {
      if (!(error instanceof BoardFileError) || error.file !== path || isReplaced) throw error
      undoJournal(added, journal, writesBefore, error)
      error.isUnchanged = true
      throw error
    }
    // A retry found the task changed by another writer. If no write of this press landed, its
    // journal lines go too; the press says the line changed, as before.
    if (wrote === null && !isReplaced) undoJournal(added, journal, writesBefore)
    const found = confirmed as ConfirmedTask | null
    if (found === null || wrote === null || !confirmMatches(read(path), found.ref, s)) return s.boardLineChanged
    if (isReplaced) lastUndo = { token: randomUUID(), record: recordUndo(doneBefore, found.text, { kind: 'done', title: action.title, project: undoProject(doneBefore, action.ref.project), session: action.ref.session, start: found.span.start, end: found.span.end, journalFile: journal, journalLines: [...added.entries()] }) }
    return done(s.confirmedDone(action.title))
  }
  if (action.type === 'tick') {
    // Found once is found: a retry after another session's write may meet the step already
    // ticked by this press.
    let isFound = false
    let isReplaced = false
    let isChanged = false
    const writesBefore = writes
    const added = new Map<string, number>()
    const line = journalLine({ project: action.ref.project, task: action.ref.title, step: action.ref.step }, now, s)
    let wrote: string | null
    try {
      wrote = rewrite(path, text => {
        const selected = manualStepRef(text, action.ref, s)
        if (selected === null) {
          if (isReplaced) return text
          isChanged = true
          // Keep the progress lock while undoing a tentative tick's journal entry.
          undoJournal(added, journal, writesBefore)
          return null
        }
        const after = setManualStep(text, selected, 'x', now, s)
        if (after !== text) {
          // Save history before ticking: a journal failure must leave the step available
          // to retry. A failed board replacement removes only this press's journal line.
          rewrite(journal, past => {
            if (past.includes(line)) return past
            added.set(line, 1)
            return appendJournal(past, [line], s)
          })
          isFound = true
        }
        return after
      }, () => { isReplaced = true })
    } catch (error) {
      if (!(error instanceof BoardFileError) || error.file !== path || isReplaced) throw error
      undoJournal(added, journal, writesBefore, error)
      error.isUnchanged = true
      throw error
    }
    if (isChanged) return s.boardLineChanged
    if (wrote === null) return s.boardWriteFailed
    if (!isFound) return s.boardTickGone
    return done(s.boardTicked(action.ref.step))
  }
  if (action.type === 'archive') {
    // The task as the board drew it, from the read the press was checked against: the press takes that text or nothing (#2499).
    const drawnSource = drawnText()
    const drawn = rowText(drawnSource, action.ref, now, s, lastSeen, staleTimeoutMs(), goneBlocksOf(parseProgress(drawnSource)))
    if (drawn === null) return s.archiveGone
    view()
    const projects = parseProgress(read(path))
    const ledger = readQuestions(questionsPath(path))
    const hasQuestions = refTasks(projects, action.ref).some(task => task.steps.some(step => step.status === 'waiting'))
    if (hasQuestions && (ledger === null || !archiveQuestionsKept(projects, action.ref, ledger))) return s.questionRetentionFailed
    let retentionFailed = false
    let captured: ArchiveCapture | null = null
    const count = archiveOut(text => {
      const current = parseProgress(text)
      const asking = refTasks(current, action.ref).some(task => task.steps.some(step => step.status === 'waiting'))
      if (asking && !keepAskedQuestions(current, action.ref, now, cutOffScopes(current, cutOffSpans(text, isCutSettledAt(now))))) {
        retentionFailed = true
        return { text, entries: [] }
      }
      const gone = goneBlocksOf(current)
      return takeRow(text, action.ref, drawn, now, s, lastSeen, staleTimeoutMs(), gone)
    }, now, undefined, details => { captured = details })
    if (retentionFailed) return s.questionRetentionFailed
    if (count === null) return s.boardWriteFailed
    if (count === 0) return s.archiveGone
    if (captured !== null) {
      const { before, after, span, spans, archiveFile, archiveAfter, entries } = captured as ArchiveCapture
      if (span !== undefined) lastUndo = { token: randomUUID(), record: recordUndo(before, after, { kind: 'archive', title: action.title, project: undoProject(before, action.ref.project), session: action.ref.session, start: span.start, end: span.end, ...(spans === undefined ? {} : { spans }), ...(archiveFile === undefined ? {} : { archiveFile }), ...(archiveAfter === undefined ? {} : { archiveAfter }), archiveEntries: entries }) }
    }
    // Not through view(), which may rewrite the question list and throw: a list another process holds
    // for a moment must not change what is said about an archive that has already happened.
    let reply = s.archivedOne(action.title)
    try {
      const source = read(path)
      const after = parseProgress(source)
      const latest = readQuestions(questionsPath(path))
      const proofs = readQuestionProofs()
      const frozen = cutOffScopes(after, cutOffSpans(source, isCutSettledAt(now)))
      const kept = latest === null || proofs === null ? 0 : keptQuestionCount(viewFor(after, [], now, 0, {}, s, parseAnswered(read(answeredPath(path))) ?? [], {}, latest, proofs, pending(), frozen), action.ref, s)
      if (kept > 0) reply = s.archivedKeptQuestions(action.title, kept)
    } catch {}
    trimQuestionFiles(now)
    return done(reply)
  }
  if (action.type === 'hide' || action.type === 'unhide') {
    // The list every pane on this machine reads too; nothing goes to the agent that asked.
    const current = view()
    if (readQuestions(questionsPath(path)) === null) return s.hideFailed
    const keys = action.type === 'hide' || action.key !== null ? [action.key ?? ''] : current.hidden.map(item => item.hideKey)
    if (keys.length === 0) return s.pressNothing
    const isHidden = action.type === 'hide'
    const file = answeredPath(path)
    // A list the board cannot read or replace is named with its error, as its other files are.
    const wrote = rewrite(file, before => {
      const answered = parseAnswered(before, answeredAge(file))
      const latest = readQuestions(questionsPath(path))
      const persisted = parseQuestions(read(questionsPath(path)))
      const proofs = readQuestionProofs()
      // A question kept from an archived block has a retired identity and no longer waits on the board, and can still be hidden (#400).
      const isKept = (key: string): boolean => latest !== null && isKeptQuestion(latest, key)
      if (proofs === null || (isHidden && keys.some(key => proofs.retired.includes(sha256(key)) && !isKept(key)))) return null
      if (latest === null || persisted === null || (isHidden && keys.some(key => !isKept(key) && !persisted.records.some(record => record.id === key && record.isWaiting && record.isPresent)))) return null
      const source = read(path)
      const projects = parseProgress(source)
      const frozen = cutOffScopes(projects, cutOffSpans(source, isCutSettledAt(now)))
      // A session whose agent is gone stops immediately (#1092): the hide check reads
      // the same gone set as the board read, so its question is found under Older.
      const fresh = viewFor(projects, [], now, 0, {}, s, answered ?? [], {}, latest, proofs, pending(), frozen, undefined, goneBlocksOf(projects))
      if (isHidden && keys.some(key => ![...fresh.waiting, ...(fresh.reminder ?? []), ...(fresh.older ?? []), ...fresh.hidden].some(item => item.canHide !== false && item.hideKey === key))) return null
      const aliases = observeQuestions(latest, projects, null, answered ?? [], now, true, 'preview', undefined, [], [], frozen).ledger
      return answered === null ? null : answeredJson(withAnswered(answered, isHidden ? keys : keys.flatMap(key => acknowledgementKeys(aliases, key)), isHidden))
    })
    if (wrote === null) return s.hideFailed
    return done(action.type === 'hide' ? s.boardHidden(action.text) : s.boardShown)
  }

  return s.pressNothing
}

// Archive and journal months before the last three move to an archives folder beside them (#922).
// A name the folder already holds, or a move that fails, leaves the file for the next pass.
const moveOldMonths = (): void => {
  try {
    const dir = dirname(path)
    const stem = basename(path).replace(/\.md$/i, '')
    const now = Date.now()
    const names = readdirSync(dir)
    if (!names.some(name => oldMonthFiles(stem, [name], [], now).length > 0)) return
    const folder = join(dir, OLD_MONTHS_FOLDER)
    const taken = existsSync(folder) ? readdirSync(folder) : []
    for (const name of oldMonthFiles(stem, names, taken, now)) {
      try {
        mkdirSync(folder, { recursive: true })
        const target = join(folder, name)
        if (!existsSync(target)) renameSync(join(dir, name), target)
      } catch {}
    }
  } catch {}
}

// Scheduled sweeps keep the plugin's age rules. An explicit interactive tidy may move
// finished work at once; neither mode discards a stopped session before its three days.
const tidyCount = (isNow: boolean, isStrict = false, isCleanUp = false, counted?: (finished: number) => void): number | null => {
  // The sweep and the tidy take blocks; a pending capture must land first (#921).
  drainQuestionCaptures()
  const now = Date.now()
  let seen: Record<string, number> = {}
  if (!isNow) {
    try {
      const text = read(seenPath(path))
      // The page's sweep writes nothing on a seen file it cannot read: half written, damaged or the wrong shape.
      if (isStrict && !isSeenText(text)) return 0
      seen = parseSeen(text, answeredAge(seenPath(path))) ?? {}
    } catch {
      if (isStrict) return 0
      // Unknown manual ages stay; an unreadable hint need not block dated agent blocks.
    }
  }
  // The blocks that ask which a try has archived, by session, with the lines they had then.
  const moved = new Map<string, string>()
  const runCache = new Map<string, boolean>()
  // The ids among them whose history proves a run that names no parent (#2272).
  const looseRuns = new Set<string>()
  const codexHome = resolve(flag('--codex-dir') ?? (process.env.CODEX_HOME || join(homedir(), '.codex')))
  const cursorPath = `${path.replace(/\.md$/i, '')}-run-cursor.txt`
  const cursor = read(cursorPath).trim()
  const lookupKey = (id: string): string => sha256(`${codexHome}\0${id}`)
  let nextCursor = cursor
  // The run questions each try closes, and those of every try whose write landed: only a landed
  // write closes them (#511), even when its read-back then fails and a later try finds no block.
  let closing: QuestionRecord[] = []
  const landed = new Map<string, QuestionRecord>()
  // Read on the sweep only, never on a poll; a missing or unreadable file means the default.
  let historyDays = HISTORY_DAYS
  if (!isNow && !isCleanUp) {
    try {
      const found = readSettings(settingsPath(path))
      historyDays = historyDaysOf(found.kind === 'ok' ? found.text : '')
    } catch {}
  }
  const count = archiveOut((given, isLast) => {
    closing = []
    const lines = given.split(/\r?\n/)
    const spans = scanBlocks(lines)
    const runs = new Set<number>()
    const ids = [...new Set([...spans].sort((a, b) => b.updated - a.updated || b.start - a.start).flatMap(span => {
      const id = span.isClosed ? runLookupId(lines[span.start] ?? '') : null
      return id === null ? [] : [id]
    }))]
    // Resume after the last lookup so retained and unreadable blocks cannot starve older runs.
    // Only the cursor survives a tidy; every archive still needs fresh proof from the history.
    const first = ids.findIndex(id => lookupKey(id) === cursor) + 1
    for (const id of [...ids.slice(first), ...ids.slice(0, first)]) {
      if (runCache.has(id)) continue
      // The cache is shared by rewrite retries, keeping the whole tidy within fifty lookups.
      if (runCache.size >= 50) break
      const file = findSessionFile(codexHome, id)
      const signal = file === null ? undefined : codexSignal(true, file, readSessionMeta(file, id))
      // Only a run another session started goes at once; a run with no parent stays on the board (#2272).
      runCache.set(id, signal !== undefined && isStrongRun(signal) && signal.parent !== undefined)
      if (signal !== undefined && isStrongRun(signal) && signal.parent === undefined) looseRuns.add(id)
      nextCursor = lookupKey(id)
    }
    for (const span of spans) if (span.isClosed && runCache.get(runLookupId(lines[span.start] ?? '') ?? '') === true) runs.add(span.start)
    // A block its history proves a run with no parent stays, marked as a run, so the board counts it
    // on the Background runs line instead of drawing it as a person's row (#2272). Only its marker
    // line changes; every other byte stays.
    const raw = given.split('\n')
    let isMarked = false
    for (const span of spans) {
      const line = raw[span.start] ?? ''
      if (!span.isClosed || !looseRuns.has(runLookupId(line) ?? '')) continue
      const marked = runMarked(line)
      if (marked !== line) {
        raw[span.start] = marked
        isMarked = true
      }
    }
    const text = isMarked ? raw.join('\n') : given
    if (!isNow && counted) counted(countManualDone(parseProgress(text), now, (_key, project, task) => handKeptSeenAt(seen, project, task, now)))
    // A block that still asks goes only when the explicit archive's own check passes for it (#174).
    // A board busy enough to change on every try would skip the whole sweep, so the last try checks
    // no question and the rest (done blocks, hand-kept tasks) goes ahead, as the pane's sweep does.
    // A block that asks stays then, unless an earlier try archived it and it still reads the same:
    // its questions are kept and its copy is in the archive, so it leaves as counted.
    const asking = archivableAsking(text, now).filter(one => !runs.has(one.span.start))
    const kept = new Set<number>()
    if (isLast) {
      for (const { span, text: lines } of asking) if (moved.get(span.session) === lines) kept.add(span.start)
    } else {
      const projects = parseProgress(text)
      const frozen = cutOffScopes(projects, cutOffSpans(text, isCutSettledAt(now)))
      for (const { span, ref } of asking) {
        try {
          if (keepAskedQuestions(projects, ref, now, frozen)) kept.add(span.start)
        } catch (error) {
          // A copy that cannot be written keeps the block, as a failed check does.
          if (!(error instanceof BoardFileError)) throw error
        }
      }
      // Another agent's write during the question check (a new `[?]` step) is read again before
      // anything is archived. One that lands after this read is caught by `rewrite` once the
      // archive is written, and the next try starts again from it.
      if (asking.length > 0 && read(path) !== given) return AGAIN
    }
    const blocks = takeArchivable(text, now, undefined, s, isNow, span => kept.has(span.start), span => runs.has(span.start), { staleMs: staleTimeoutMs(), gone: goneBlocksOf(parseProgress(text)) })
    const manual = !isNow && !isCleanUp && !isHandKeptMoveOn
      ? { text: blocks.text, entries: [], keys: [] }
      : takeManualDone(blocks.text, now, (_key, project, task) => handKeptSeenAt(seen, project, task, now), s, isNow)
    // The unattended sweep also dates the finished steps of hand-kept tasks it has not seen done,
    // and moves the ones dated more than the history days ago (#922).
    const history = isNow || isCleanUp ? null : sweepHistory(manual.text, now, historyDays, s)
    const entries = [...blocks.entries, ...manual.entries, ...(history?.entries ?? [])]
    if (entries.length === 0) return history === null || history.text === manual.text ? isMarked ? { text: manual.text, entries: [] } : null : { text: history.text, entries: [] }
    // A verified run goes without keeping its questions, so they close with its block (#511); the
    // ledger would otherwise keep them open with no block left to hide them. A try that does not land
    // (another session's write, a retry) closes none.
    let ledger: QuestionLedger | null = null
    try {
      if (runs.size > 0) ledger = readQuestions(questionsPath(path))
    } catch (error) {
      // A ledger that cannot be read closes nothing; the run is archived as before.
      if (!(error instanceof BoardFileError)) throw error
    }
    if (ledger !== null) {
      const projects = parseProgress(text)
      for (const span of spans) {
        if (!runs.has(span.start)) continue
        const tasks = projects.filter(project => project.name === span.project).flatMap(project => project.tasks).filter(task => task.auto?.session === span.session)
        const task = tasks[0]
        if (tasks.length !== 1 || task === undefined) continue
        closing.push(...runQuestionsClosed(ledger, { project: span.project, title: task.title, line: task.line, session: span.session }, task, now))
      }
    }
    for (const { span, text: lines } of asking) if (kept.has(span.start)) moved.set(span.session, lines)
    return { text: history?.text ?? manual.text, entries }
  }, now, () => { for (const record of closing) landed.set(record.id, record) })
  if (count !== null && count > 0) for (const record of landed.values()) keepQuestionCapture(record, 'resolved')
  if (nextCursor !== cursor) rewrite(cursorPath, () => `${nextCursor}\n`)
  return count
}

// A bulk archive is two steps: a preview names the count, and a second step confirms
// it. Between the two the file may change, so the confirm re-previews and refuses any
// block whose session, project or fingerprint no longer matches. Every block that moves
// leaves an audit marker in the journal, and a block that still asks goes only when its
// questions are kept, as the single archive does.
const tidyAudit = (candidate: TidyCandidate, state: 'prepared' | 'committed', now: number): string =>
  `<!-- agent-board-tidy ${JSON.stringify({ state, at: new Date(now).toISOString(), session: candidate.ref.session, project: candidate.ref.project, title: candidate.ref.title, fingerprint: candidate.fingerprint })} -->`

const bulkTidyPreviews = new Map<string, { preview: TidyPreview; expires: number }>()

const bulkTidy = (request: { kind: 'preview'; selector: TidySelector } | { kind: 'confirm'; token: string; preview: TidyPreview } | { kind: 'cancel'; token: string }): { ok: boolean; note: string; token?: string; preview?: TidyPreview; count?: number } => {
  const now = Date.now()
  if (request.kind === 'cancel') {
    bulkTidyPreviews.delete(request.token)
    return { ok: true, note: s.tidyCancelled }
  }
  if (request.kind === 'confirm') lastUndo = null
  if (request.kind === 'preview') {
    // A request that arrives over HTTP may carry any shape; only a selector that
    // validates is honoured, so a malformed one cannot silently mean "stopped".
    const raw = request.selector
    const selector = tidySelector(raw.kind, raw.kind === 'agent' ? raw.value : raw.kind === 'older' ? String(raw.days) : undefined)
    if (selector === null) return { ok: false, note: s.tidyInvalid }
    const text = read(path)
    const preview = previewTidy(text, selector, now, s, staleTimeoutMs())
    const token = randomUUID()
    bulkTidyPreviews.set(token, { preview, expires: now + 5 * 60000 })
    if (bulkTidyPreviews.size > 16) for (const [old] of bulkTidyPreviews) { bulkTidyPreviews.delete(old); break }
    return { ok: true, note: s.tidyPreviewCount(preview.candidates.length), token, preview, count: preview.candidates.length }
  }
  const entry = bulkTidyPreviews.get(request.token)
  // The page round-trips the preview through JSON, so the comparison is structural, not
  // by reference: a reference check would refuse every confirm that came over HTTP.
  if (entry === undefined || JSON.stringify(entry.preview) !== JSON.stringify(request.preview) || entry.expires <= now) {
    bulkTidyPreviews.delete(request.token)
    return { ok: false, note: s.tidyExpired }
  }
  bulkTidyPreviews.delete(request.token)
  const staleMs = staleTimeoutMs()
  let moved = 0
  let refused = 0
  for (const candidate of entry.preview.candidates) {
    const body = read(path)
    const current = currentTidyCandidate(body, entry.preview, candidate, s, staleMs)
    if (current === undefined) { refused += 1; continue }
    const projects = parseProgress(body)
    const frozen = cutOffScopes(projects, cutOffSpans(body, isCutSettledAt(now)))
    if (current.asks && !keepAskedQuestions(projects, current.ref, now, frozen)) { refused += 1; continue }
    // The marker goes in first: a crash after it leaves the block in place with a
    // prepared marker, never an archived block with no audit trail.
    rewrite(journalPath(path, now), text => appendJournal(text, [tidyAudit(current, 'prepared', now)], s))
    const taken = archiveOut((text, isLast) => {
      // Recheck at the write boundary: the block may have changed after the
      // preview check, while the prepared marker was written, or on a retry.
      // takeTask alone checks ownership and staleness, not the fingerprint or
      // the question retention, so a changed block would otherwise be archived
      // and its new question lost.
      const fresh = currentTidyCandidate(text, entry.preview, candidate, s, staleMs)
      if (fresh === undefined) return null
      const freshProjects = parseProgress(text)
      if (fresh.asks && !keepAskedQuestions(freshProjects, fresh.ref, now, cutOffScopes(freshProjects, cutOffSpans(text, isCutSettledAt(now))))) return null
      // The gone set comes from the text this retry reads, as in the archive press.
      const gone = goneBlocksOf(freshProjects)
      const again = takeTask(text, fresh.ref, now, s, {}, staleMs, gone, false)
      if (again === null) return null
      if (isLast) return { text: again.text, entries: again.entries }
      if (read(path) !== text) return AGAIN
      return { text: again.text, entries: again.entries }
    }, now, () => rewrite(journalPath(path, now), text => appendJournal(text, [tidyAudit(current, 'committed', now)], s)))
    if (taken === null || taken === 0) {
      // Another agent's archive landed first, or the question check failed after the
      // preview: the block stays, and the prepared marker says it was never committed.
      refused += 1
      continue
    }
    moved += taken
  }
  if (moved > 0) trimQuestionFiles(now)
  if (moved === 0 && refused > 0) return { ok: false, note: s.tidyPartial(moved, refused) }
  return { ok: true, note: refused > 0 ? s.tidyPartial(moved, refused) : s.tidyResult(moved), count: moved }
}

// The command line asks once and acts once: without a terminal there is no second press,
// so a selector without one only previews and changes nothing.
const runBulkTidy = (): boolean => {
  const kinds = ['--stopped', '--agent', '--older'].filter(one => hasFlag(one))
  if (kinds.length === 0) return false
  if (kinds.length > 1) {
    process.stdout.write(`${s.tidyInvalid}\n`)
    process.exitCode = 1
    return true
  }
  const selector = tidySelector(kinds[0]?.slice(2), kinds[0] === '--agent' ? flag('--agent') : kinds[0] === '--older' ? flag('--older') : undefined)
  if (selector === null) {
    process.stdout.write(`${s.tidyInvalid}\n`)
    process.exitCode = 1
    return true
  }
  const preview = bulkTidy({ kind: 'preview', selector })
  if (process.stdin.isTTY !== true) {
    process.stdout.write(`${preview.note}\n${s.tidyNeedsTerminal}\n`)
    return true
  }
  process.stdout.write(`${s.tidyConfirmPrompt(preview.count ?? 0)}\n`)
  let answer = ''
  const chunk = Buffer.alloc(1024)
  let readBytes: number | null = 0
  while (readBytes !== null && !answer.includes('\n')) {
    readBytes = (() => { try { return readSync(0, chunk, 0, chunk.length, null) } catch { return null } })()
    if (readBytes !== null && readBytes > 0) answer += chunk.subarray(0, readBytes).toString('utf8')
  }
  if (answer.trim() !== 'ARCHIVE') {
    bulkTidy({ kind: 'cancel', token: preview.token ?? '' })
    process.stdout.write(`${s.tidyCancelled}\n`)
    return true
  }
  const result = bulkTidy({ kind: 'confirm', token: preview.token ?? '', preview: preview.preview as TidyPreview })
  process.stdout.write(`${result.note}\n`)
  if (!result.ok) process.exitCode = 1
  return true
}

const tidyNote = (count: number | null, isNow: boolean, finished = 0): string =>
  count === null ? s.boardWriteFailed : count === 0 ? (isNow ? s.tidyNothing : finished > 0 ? s.canArchive(finished) : s.tidyScheduledNothing) : s.tidyMoved(count)

const tidy = (isNow = true): string => {
  if (isNow) lastUndo = null
  let finished = 0
  const count = tidyCount(isNow, false, false, count => { finished = count })
  if (!isNow) moveOldMonths()
  if (count !== null) trimQuestionFiles(Date.now())
  if (count === null && !isNow) process.exitCode = 1
  return tidyNote(count, isNow, finished)
}

// A person's Clean up moves the due hand-kept tasks as well as the normal sweep's blocks.
// An unreadable completion record stops the whole press before any write.
const cleanUp = (): string => {
  lastUndo = null
  try {
    if (!isSeenText(read(seenPath(path)))) return s.cleanSeenUnreadable
  } catch {
    return s.cleanSeenUnreadable
  }
  const count = tidyCount(false, true, true)
  if (count !== null) trimQuestionFiles(Date.now())
  return tidyNote(count, false)
}

// Keys as the terminal sends them, named the way boardKey reads them. One read can hold more
// than one key (a held arrow, a paste).
const keyName = (one: string): string =>
  one === '\u001b[A' || one === '\u001bOA' ? 'up' : one === '\u001b[B' || one === '\u001bOB' ? 'down' : one === '\r' || one === '\n' ? 'enter' : one
// An escape and the character after it (Alt with a letter) is one key the board ignores.
const keysIn = (chunk: string): string[] => (chunk.replace(/\r\n/g, '\r').match(/\u001b[[O][0-9;]*[A-Za-z~]|\u001b[\s\S]?|[\s\S]/gu) ?? []).map(keyName)

const failureNote = (error: unknown): string => {
  process.exitCode = 1
  if (error instanceof Error && error.message === 'INVALID_STALE_MS') {
    process.stderr.write(`INVALID_STALE_MS: ${s.invalidStaleMs}\n`)
    return s.invalidStaleMs
  }
  if (!(error instanceof BoardFileError)) {
    process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`)
    return s.pressFailed
  }
  const note = storageNote(error)
  process.stderr.write(`${note}\n`)
  return note
}

type Send = Extract<BoardAction, { type: 'send' }>

const press = (state: BoardState, key: string): { state: BoardState; isQuit: boolean; isHtml: boolean; isWrite: boolean; send?: Send } => {
  const shown = freshView()
  const items = boardWatchItems(shown, pending(), state, s, queuedMessaging(), routes)
  // A bulk archive previews on the first A and confirms on the second; any other key
  // drops the pending preview and acts as usual.
  if (key === 'A') {
    try {
      if (state.bulkTidy !== undefined) {
        const result = bulkTidy({ kind: 'confirm', token: state.bulkTidy.token, preview: state.bulkTidy.preview })
        return { state: { ...state, bulkTidy: undefined, key: null, note: result.note, tone: result.ok ? 'done' : 'alert' }, isQuit: false, isHtml: false, isWrite: result.ok }
      }
      const preview = bulkTidy({ kind: 'preview', selector: { kind: 'stopped' } })
      if (!preview.ok || preview.token === undefined || preview.preview === undefined) {
        return { state: { ...state, key: null, note: preview.note, tone: 'alert' }, isQuit: false, isHtml: false, isWrite: false }
      }
      return { state: { ...state, bulkTidy: { token: preview.token, preview: preview.preview }, key: null, note: `${preview.note} ${s.tidyConfirmKey}`, tone: 'quiet' }, isQuit: false, isHtml: false, isWrite: false }
    } catch (error) {
      return { state: { ...state, bulkTidy: undefined, key: null, note: failureNote(error), tone: 'alert' }, isQuit: false, isHtml: false, isWrite: false }
    }
  }
  const { state: next, action } = boardKey(state.bulkTidy === undefined ? state : { ...state, bulkTidy: undefined }, key, items, s, routes)
  if (action === null) return { state: next, isQuit: false, isHtml: false, isWrite: false }
  if (action.type === 'quit') return { state: next, isQuit: true, isHtml: false, isWrite: false }
  if (action.type === 'html') return { state: { ...next, note: s.pressPending, tone: 'quiet' }, isQuit: false, isHtml: true, isWrite: false }
  // The page sends it; the note says so until its answer comes back.
  if (action.type === 'send') return { state: { ...next, note: s.serveSending(agentLabel(action.route.agent || 'claude', s)), tone: 'quiet' }, isQuit: false, isHtml: false, isWrite: false, send: action }
  if (action.type === 'style') {
    // The next style after the one in the file now, not after a pick this board kept up to 10 s ago.
    settingsKept = null
    const style = nextBarStyle(barStyleNow())
    try {
      const saved = saveBarStyle(style)
      if (saved.result !== 'ok') return { state: { ...next, note: saved.result === 'unsafe' ? s.barStyleUnsafe : s.barStyleUnreadable, tone: 'alert' }, isQuit: false, isHtml: false, isWrite: false }
      const note = `${s.barStyleKey(barStyleName(style, s))}${saved.lockLeft === undefined ? '' : ` ${s.settingsLockLeft(saved.lockLeft)}`}`
      return { state: { ...next, note, tone: 'done' }, isQuit: false, isHtml: false, isWrite: false }
    } catch (error) {
      return { state: { ...next, note: failureNote(error), tone: 'alert' }, isQuit: false, isHtml: false, isWrite: false }
    }
  }
  if (action.type === 'tidy') {
    let note: string
    try {
      note = tidy()
    } catch (error) {
      note = failureNote(error)
    }
    return { state: { ...next, key: null, note, tone: note === s.boardWriteFailed ? 'alert' : 'done' }, isQuit: false, isHtml: false, isWrite: true }
  }

  // After a write the lines move; the choice is made again from the screen drawn next.
  let note: string
  const fallback: { copyText?: string; tone?: 'done' | 'alert' } = { tone: 'alert' }
  try {
    note = act(action, fallback)
  } catch (error) {
    note = failureNote(error)
  }
  return { state: { ...next, key: null, note, tone: fallback.tone, copyText: fallback.copyText, result: next.result === undefined ? undefined : { ...next.result, revision: null } }, isQuit: false, isHtml: false, isWrite: action.type !== 'copy' }
}

// The agents that reported here, for an empty board to name: from the turns their hooks left.
const agentsHere = (shown: ReturnType<typeof view>, turns: ReturnType<typeof pending>): string[] => {
  if (!isEmptyBoard(shown, turns)) return []
  let names: string[] = []
  try {
    names = readdirSync(join(dirname(path), 'progress-inbox'))
  } catch {}
  return boardAgents(names, shown, turns)
}

const screen = (state: BoardState): string => {
  const shown = view()
  const turns = pending()
  return boardScreen(shown, turns, state, s, { ...options(), agents: agentsHere(shown, turns) })
}

// What the screen shows is what the next key acts on.
const pin = (state: BoardState): BoardState => pinned(state, boardWatchItems(view(), pending(), state, s, queuedMessaging(), routes))

const runtimeAddressFolder = (): string => {
  const runtime = process.env.XDG_RUNTIME_DIR
  if (runtime && process.platform === 'win32') return join(runtime, 'agent-board')
  return runtime && isOwnFolder(runtime) ? runtime : join(homedir(), '.cache', 'agent-board')
}

// The one line the daily check leaves for the terminal board (#1819): it only reads what the page server kept and never asks npm.
const updateLine = (): string => {
  try {
    const latest = pendingUpdate(join(runtimeAddressFolder(), addressFileName(board(path))), [boardVersion, process.env.AGENT_BOARD_PACKAGE_VERSION ?? ''].reduce((newest, one) => /^\d+\.\d+\.\d+$/.test(one) && isNewerVersion(one, newest) ? one : newest), () => versionCheckOffAt(settingsPath(path)))
    return latest === undefined ? '' : `\n${updateLineFor(latest, s)}\n`
  } catch { return '' }
}

// The running page, found without making its folder: the terminal board only looks for one.
const runningAddress = async (): Promise<Running | null> => {
  const folder = runtimeAddressFolder()
  if (!existsSync(folder)) return null
  try {
    if (process.platform !== 'win32') return readRunning()
    if (served === undefined) {
      const name = addressFileName(board(path))
      let root: string
      try { root = await privateRuntimeFolderAsync(folder, [name]) }
      catch (error) { root = readOnlyRunFolder(folder, error) }
      served = join(root, name)
    }
    if (!isOwnAddressFile(served)) return null
    const source = (await readPrivateRuntimeFileAsync(served))?.text
    return source === undefined ? null : parseRunning(source)
  } catch {
    return null
  }
}

// Which questions the running page answers into their session; true when that changed. With no
// page, or none that answers, every answer key copies.
let routeRefresh: Promise<boolean> | null = null
const refreshRoutes = async (): Promise<boolean> => {
  if (routeRefresh !== null) return false
  routeRefresh = updateRoutes()
  try { return await routeRefresh }
  finally { routeRefresh = null }
}
const updateRoutes = async (): Promise<boolean> => {
  const running = await runningAddress()
  let next: Record<string, AnswerRoute> = {}
  if (running !== null) {
    try {
      const res = await fetch(`http://127.0.0.1:${running.port}/api/board`, { headers: { 'x-board-token': tokenOf(running.url) }, signal: AbortSignal.timeout(1500) })
      if (res.ok) next = routesOf(((await res.json()) as { model?: unknown } | null)?.model)
    } catch {}
  }
  const isChanged = JSON.stringify(next) !== JSON.stringify(routes)
  routes = next
  return isChanged
}

// The id of an answer whose press got no reply, by its line, session and question, with its words: the same answer pressed
// again goes under that id, and the board answers it with the message it stored instead of a second one (#1843, B3.1).
const answerAttempts = new Map<string, { id: string; text: string }>()
// An answer key's answer, sent by the running page as its own button sends it: the page checks
// the line, the question and the session again, and answers with what came of it.
const sendAnswer = async (action: Send): Promise<{ note: string; tone: 'done' | 'alert' }> => {
  const running = await runningAddress()
  // No page to send through, or no answer from it after its one try: the board cannot be reached (owner, #1843 B4 answer 3).
  if (running === null) return { note: s.statusUnreachable, tone: 'alert' }
  const { route } = action
  const slot = JSON.stringify([action.key, route.session, route.asked])
  const kept = answerAttempts.get(slot)
  const id = kept !== undefined && kept.text === action.text ? kept.id : `AB-${randomUUID()}`
  const body = route.mode === 'connected' && route.delivery !== undefined
    ? { key: action.key, type: 'message', id, text: action.text, connection: route.delivery.id, turn: route.delivery.turn, session: route.session, asked: route.asked, fp: route.fp }
    : { key: action.key, type: 'send', text: action.text, session: route.session, asked: route.asked, fp: route.fp }
  answerAttempts.set(slot, { id, text: action.text })
  try {
    // A closed session is started to take it, and answers only once it is done.
    const res = await fetch(`http://127.0.0.1:${running.port}/api/act`, { method: 'POST', headers: { 'x-board-token': tokenOf(running.url), 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(route.mode === 'send' ? 300_000 : 5000) })
    const data = (await res.json().catch(() => null)) as { note?: unknown } | null
    // A body cut off on its way is no answer: the board may have stored the message, so the same key keeps its id (#1843).
    if (data === null && res.ok) return { note: s.messagesFailed, tone: 'alert' }
    // The board answered: whatever it said, the next press is a new answer.
    answerAttempts.delete(slot)
    const note = typeof data?.note === 'string' && data.note !== '' ? data.note : res.ok ? s.messagesQueued : s.messagesFailed
    // What was sent leads the note, so a key pressed by mistake shows at once.
    return res.ok ? { note: s.boardAnswered(action.text, note), tone: 'done' } : { note, tone: 'alert' }
  } catch {
    return { note: s.statusUnreachable, tone: 'alert' }
  }
}

// A block pasted into the page from a web chat, merged the way the remote reporter's merge
// does: read, change only that block, write, read back.
const paste = (text: string, reviewToken = '') => {
  let latest: ReturnType<typeof mergeBlock> | null = null
  const wrote = rewrite(path, before => {
    latest = mergeBlock(before, text, Date.now(), s, reviewToken)
    return 'problem' in latest ? null : latest.text
  })
  const found = latest as ReturnType<typeof mergeBlock> | null
  if (found !== null && 'problem' in found) {
    const why = found.problem === 'oldTime' ? s.pasteOldTime(found.daysBehind)
      : { noBlock: s.pasteNoBlock, mixed: s.pasteMixed, badBlock: s.pasteBadBlock, reservedAgent: s.pasteReservedAgent, noProject: s.pasteNoProject, notYours: s.pasteNotYours, badTime: s.pasteBadTime, futureTime: s.pasteFutureTime, older: s.pasteOlder, conflict: s.pasteConflict, unknownOrder: s.pasteUnknownOrder }[found.problem]
    return { isAdded: false, note: s.servePasteRefused(why), review: found.review }
  }
  if (wrote === null || found === null) return { isAdded: false, note: s.boardWriteFailed }
  return { isAdded: true, note: found.isUnchanged ? s.pasteUnchanged : s.servePasted(found.title) }
}

// Windows temp folders can grant sandbox accounts access. Protect only our dedicated child,
// never the caller's whole runtime directory, before a token can be written.
// `name` is the address file: it is read in the same check as the folder when it is already there.
let runtimeUnprotected = false
// Whether the folder check that failed ran out of time: the person is told the check did not
// finish, not that the file could not be protected (#799).
let runtimeCheckTimedOut = false
// Whether it was refused access to the folder: the person is told this AI cannot write there.
let runtimeCheckDenied = false
const runtimeFolderFailure = (): RuntimeFolderError => runtimeCheckTimedOut ? new RuntimeFolderTimeoutError() : runtimeCheckDenied ? new RuntimeFolderDeniedError() : new RuntimeFolderError()
const readOnlyRunFolder = (folder: string, error: unknown): string => {
  if (!(error instanceof RuntimeFolderError)) throw error
  if (error instanceof RuntimeFolderTimeoutError) runtimeCheckTimedOut = true
  if (error instanceof RuntimeFolderDeniedError) runtimeCheckDenied = true
  // A process that cannot protect the folder may reuse a running page, but every later
  // step must refuse to start one or write through this unprotected path.
  runtimeUnprotected = true
  return unprotectedRuntimeFolder(folder)
}
const runFolder = (name: string): string => {
  const folder = runtimeAddressFolder()
  if (process.platform === 'win32') {
    try {
      return privateRuntimeFolder(folder, [name])
    } catch (error) {
      return readOnlyRunFolder(folder, error)
    }
  }
  if (folder === process.env.XDG_RUNTIME_DIR) return folder
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 })
  } catch {}
  return folder
}

// Where a running page leaves its address, so the next `--serve` opens that page instead of a
// second one. Not beside progress.md: the address holds the page's token, and that folder is
// often a git repository that syncs itself. One file per progress.md. `built` is the SHA-256
// fingerprint of this script's release body (skipping the per-copy `globalThis.AGENT_BOARD`
// prelude and normalizing CRLF to LF), so two copies of the same release reuse the page (#1831).
// Worked out only when serving, so a plain print makes no folder.
let served: string | undefined
// The same progress.md named two ways (C:/x and C:\x) is one board, with one page.
const board = (file: string): string => resolve(file)
const serveFile = (): string => {
  if (served !== undefined) return served
  const name = addressFileName(board(path))
  return (served = join(runFolder(name), name))
}
// The terminal board's own words when this board's queue of waiting hook events is filling or full (hooks/pending-queue.ts, #2622),
// from the count alone: a full queue drops an event that comes in. Empty while the queue is short. The page does not show it yet.
const queueLine = (): string => {
  try {
    const folder = nodePath.join(settingsDataDir(), 'pending'), isWindows = process.platform === 'win32'
    const waiting = queuedNames(nodeFs, nodePath, folder, path, isWindows, PENDING_WARN).length
    if (waiting < PENDING_WARN) return ''
    return `\n${s.doctor.plain.queueFilling(waiting, PENDING_LIMIT)}${waiting >= PENDING_LIMIT ? `: ${s.doctor.plain.queueRefused}` : ''}\n`
  } catch { return '' }
}
const messagesDirectory = (): string => resolve(flag('--messages-dir') ?? (hasAnyFlag(['--mcp', '--send']) ? defaultMessagesDirectory(path, homedir(), process.env, process.platform) : serveFile().replace(/\.json$/, '-messages')))
const settingsDataDir = (): string => {
  const home = resolve(flag('--home') ?? homedir())
  return resolve(flag('--data-dir') ?? BAKED.codexRoot ?? join(home, '.agent-board'))
}
// Where 0.19.0 left it, beside progress.md.
const oldServeFile = `${path.replace(/\.md$/i, '')}-serve.json`
const script = process.argv[1] ?? ''
let builtValue: string | undefined
const built = (): string => {
  if (builtValue !== undefined) return builtValue
  if (hasFlag('--status')) return (builtValue = '')
  try {
    const text = readFileSync(script, 'utf8')
    const cut = text.indexOf('\n')
    const body = text.startsWith('globalThis.AGENT_BOARD = ') ? (cut >= 0 ? text.slice(cut + 1) : '') : text
    return (builtValue = createHash('sha256').update(body.replace(/\r\n/g, '\n')).digest('hex'))
  } catch {
    return (builtValue = '')
  }
}

// `linkKey` seals the link a newer board hands this one's open tab (#2146); a board from before that writes none.
type Running = { pid: number; port: number; url: string; path: string; built: string; linkKey?: string | undefined }

const parseRunning = (text: string, progress = path): Running | null => {
  try {
    const found = JSON.parse(text) as Partial<Running> | null
    if (found === null || typeof found !== 'object') return null
    // A private file can still have been renamed from another board's old shared folder.
    // Its token authorizes requests only after it is bound to the requested progress file.
    return typeof found.pid === 'number' && typeof found.port === 'number' && typeof found.url === 'string' && /^http:\/\/127\.0\.0\.1:\d+\/\?t=[\w-]+$/.test(found.url)
      && typeof found.path === 'string' && board(found.path) === board(progress)
      ? { pid: found.pid, port: found.port, url: found.url, path: found.path, built: String(found.built ?? ''), ...(typeof found.linkKey === 'string' && /^[\w-]{43}$/.test(found.linkKey) ? { linkKey: found.linkKey } : {}) }
      : null
  } catch { return null }
}

const isOwnAddressFile = (file: string): boolean => {
  const own = lstatSync(file)
  return !own.isSymbolicLink() && (process.getuid === undefined || own.uid === process.getuid())
}
const readRunning = (file = serveFile(), progress = path): Running | null => {
  try {
    // Only a file of this account's own, never a link to one somewhere else.
    if (!isOwnAddressFile(file)) return null
    const source = process.platform === 'win32' ? readPrivateRuntimeFile(file)?.text : read(file)
    return source === undefined ? null : parseRunning(source, progress)
  } catch {
    return null
  }
}

const tokenOf = (url: string): string => new URL(url).searchParams.get('t') ?? ''

// The board's answer to a request for a one-use link (#1650). `unsupported`: a page from before
// one-use links, which has no such route. `busy`: anything else (no answer in time, a refusal, a
// reply of another shape), from a page that should have made one; `isBoardBusy` only when the
// board itself answered 503 busy.
type LinkAnswer = { kind: 'ok'; url: string } | { kind: 'unsupported' } | { kind: 'busy'; isBoardBusy: boolean }

const requestOpenLink = async (address: string): Promise<LinkAnswer> => {
  try {
    const res = await fetch(`http://127.0.0.1:${new URL(address).port}/api/open-link`, {
      method: 'POST',
      headers: { 'x-board-token': tokenOf(address), 'content-type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(5000),
    })
    if (res.status === 404) {
      await res.arrayBuffer().catch(() => undefined)
      return { kind: 'unsupported' }
    }
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: unknown } | null
      return { kind: 'busy', isBoardBusy: res.status === 503 && body?.error === 'busy' }
    }
    const reply = (await res.json()) as { url?: unknown }
    return typeof reply.url === 'string' && /^http:\/\/127\.0\.0\.1:\d+\/open\/[\w-]+$/.test(reply.url) ? { kind: 'ok', url: reply.url } : { kind: 'busy', isBoardBusy: false }
  } catch {
    return { kind: 'busy', isBoardBusy: false }
  }
}

// This process's one way to start a window, so a test that stands in for the browser has one place
// to do it.
// A stand-in may still answer true or false, for 'started' and 'failed'.
const launchHere = (url: string, asApp: boolean): Promise<LaunchResult> => new Promise<LaunchResult>(done => openInBrowser(url, (result: LaunchResult | boolean) => done(result === true || result === 'started' ? 'started' : result === 'unknown' ? 'unknown' : 'failed'), asApp))

// The command's wait for the board's /api/open: a test shortens it, a person's environment cannot.
const openWaitMs = (fallback: number): number => {
  const ms = Number(process.env.AGENT_BOARD_OPEN_WAIT_MS)
  return process.env.AGENT_BOARD_TEST_PID && Number.isInteger(ms) && ms > 0 ? ms : fallback
}

// A request the board refused never reached it; any other error came after the board may have
// taken it and started a launcher, so the command does not launch a second window (#2141).
const isRefused = (error: unknown): boolean => (error as { cause?: { code?: unknown } } | null)?.cause?.code === 'ECONNREFUSED'

// What asking the board for a window came to. 'redeemed': the window loaded the board's code, so
// the person sees the page. 'launched': a launcher said yes, but nothing has loaded the page (yet).
// 'failed': no window. 'busy': the board's table of open links is full of links still wanted, so it
// opened nothing and answered 503; this process does not open a link of its own either.
// 'nolink': the link of its own could not be had some other way; it is worded as busy.
type Launch = 'redeemed' | 'launched' | 'failed' | 'busy' | 'nolink'

// The board opens its own page, with a one-time approval key the address file never holds, so only
// that page can answer approvals (D3, #1318), and says whether the window it opened used its code.
// A board that opens no window where it runs (a test's board, #959) leaves it to this process,
// which opens a one-use link of its own and cannot see it used.
// `canLaunchHere`: false when a page is open already and only one that can answer approvals is wanted.
const launchThroughBoard = async (address: string, canLaunchHere: boolean): Promise<Launch> => {
  try {
    const answer = await fetch(`http://127.0.0.1:${new URL(address).port}/api/open`, {
      method: 'POST',
      headers: { 'x-board-token': tokenOf(address), 'content-type': 'application/json' },
      // `waitRedeem`: the board waits for the window to load its code, and says whether it did.
      // `skipIfLaunching`: a launch already under way is not doubled (#2141).
      body: JSON.stringify({ asApp: true, waitRedeem: true, skipIfLaunching: true }),
      signal: AbortSignal.timeout(openWaitMs(20_000)),
    })
    if (answer.ok) {
      const reply = (await answer.json()) as { isOpen?: unknown; hasTried?: unknown; isRedeemed?: unknown }
      if (reply.isRedeemed === true) return 'redeemed'
      if (reply.isOpen === true) return 'launched'
      // The board tried this computer's browsers and none opened: trying them again from here
      // fails the same way, or opens a second window when a launcher reported an error after all.
      if (reply.hasTried === true) return 'failed'
    } else if (answer.status === 503 && ((await answer.json().catch(() => null)) as { error?: unknown } | null)?.error === 'busy') {
      return 'busy'
    } else await answer.arrayBuffer().catch(() => undefined)
  } catch (error) {
    // The board took the request and is still waiting on its launcher, or the answer was lost on
    // the way: a window may be on its way.
    if (!isRefused(error)) return 'launched'
  }
  if (!canLaunchHere) return 'failed'
  const own = await requestOpenLink(address)
  if (own.kind === 'busy') return own.isBoardBusy ? 'busy' : 'nolink'
  if (own.kind !== 'ok') return 'failed'
  return (await launchHere(own.url, true)) === 'failed' ? 'failed' : 'launched'
}

// A page from before one-use links, kept because a reply may be on its way: it opens as it did
// before, through that board's own opener or this process's, which gets its address with the
// token. Nothing of that address is printed.
// 'unknown': the board took the request and has not answered (still launching, or the answer was
// lost), so this process does not open a second window.
const launchOlderPage = async (address: string): Promise<LaunchResult> => {
  try {
    const answer = await fetch(`http://127.0.0.1:${new URL(address).port}/api/open`, {
      method: 'POST',
      headers: { 'x-board-token': tokenOf(address), 'content-type': 'application/json' },
      body: JSON.stringify({ asApp: true }),
      signal: AbortSignal.timeout(openWaitMs(15_000)),
    })
    if (answer.ok) {
      const reply = (await answer.json()) as { isOpen?: unknown; hasTried?: unknown }
      if (reply.isOpen === true) return 'started'
      if (reply.hasTried === true) return 'failed'
    } else await answer.arrayBuffer().catch(() => undefined)
  } catch (error) {
    if (!isRefused(error)) return 'unknown'
  }
  return launchHere(address, true)
}

const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    // Gone, or running as another account, whose program took the number since.
    return false
  }
}

const unlinkIf = (file: string, isIt: () => boolean): void => {
  try {
    if (isIt()) unlinkSync(file)
  } catch {}
}

// The running page's own answer; null when nothing there answers like a board page (nobody at
// the address, or another program), and 'silent' when something takes the connection but says
// nothing in time.
const ping = async (running: Running, waitMs = 1500): Promise<Record<string, unknown> | 'silent' | null> => {
  try {
    const res = await fetch(`http://127.0.0.1:${running.port}/api/ping`, { headers: { 'x-board-token': tokenOf(running.url) }, signal: AbortSignal.timeout(waitMs) })
    return res.ok ? ((await res.json()) as Record<string, unknown>) : null
  } catch (error) {
    return error instanceof Error && error.name === 'TimeoutError' ? 'silent' : null
  }
}

// A board page counts as an open window when it asked within this long, in sight or not (#2141): a page keeps a board
// request open, and the server counts a waiting page as having asked just now (#359); a hidden one still asks. The run
// brings it forward instead of opening a second window. A board from before #2141 reports no pageHeardAgo: there only a
// page that reported itself visible within 10 s counts (#265). Only a test process may shorten either limit.
const PAGE_OPEN_MS = (limit = 10_000): number => (process.env.AGENT_BOARD_TEST_PID && Number(process.env.AGENT_BOARD_PAGE_OPEN_MS) > 0 ? Math.min(Number(process.env.AGENT_BOARD_PAGE_OPEN_MS), limit) : limit)
const PAGE_HEARD_MS = 150_000
// 'open': a page asked lately, in sight or not. 'unkeyed': one did, but a host is asking for
// approvals and that page cannot answer them (opened from the printed address, or reloaded, which
// drops its secret), so the board is asked to open one that can (D3, #1318). Over SSH the board opens
// nothing, so an open page counts as open. 'none': no page.
type PageState = 'none' | 'open' | 'unkeyed'
const openPageState = async (server: RunningServer): Promise<PageState> => {
  if (server.isNew) return 'none'
  const answer = await ping({ pid: 0, port: server.port, url: server.url, path: '', built: '' })
  if (answer === null || answer === 'silent') return 'none'
  const isHeard = typeof answer.pageHeardAgo === 'number'
  const ago = isHeard ? answer.pageHeardAgo : answer.pageAgo
  if (typeof ago !== 'number' || ago < 0 || ago >= PAGE_OPEN_MS(isHeard ? PAGE_HEARD_MS : 10_000)) return 'none'
  return answer.wantsKeyedPage === true && !(process.env.SSH_CONNECTION || process.env.SSH_TTY) ? 'unkeyed' : 'open'
}

// Send to Codex is on unless the page was started with `--no-codex-send`: the live run of 2026-11-15 showed an approval in a
// delivered turn reaching the person's own Codex window (docs/validation/2026-11-15-codex-send-default-live.md, #318).
// `--codex-send`, the switch from before, is still accepted and changes nothing; with both, the receiver is off.
const isCodexSendOn = (): boolean => !hasFlag('--no-codex-send')
// The Codex program the receiver runs (#318): AGENT_BOARD_CODEX_BIN when it names one by full path (set to anything else, it
// turns the receiver off), else the one on PATH. A test run (it sets AGENT_BOARD_TEST_PID) finds none unless it names its own,
// so it never reaches the real ~/.codex.
const codexReceiverExecutable = (): string | null => {
  if (!isCodexSendOn()) return null
  // Every Codex the board starts runs in the data folder, and one it finds inside the folder it was started in, or above it, is not used (#2195).
  useDataFolder(settingsDataDir())
  const given = process.env.AGENT_BOARD_CODEX_BIN
  if (given !== undefined) return explicitCodexExecutable(given)
  if (process.env.AGENT_BOARD_TEST_PID !== undefined) return null
  return findProgram('codex', { searches: [[resolveCodexExecutable, {}]] }) ?? null
}
// The Codex home the background-resume receivers read conversations' history in. A test run looks only in one it names, never
// in the real ~/.codex.
const appCodexHome = (): string | null => {
  const given = flag('--codex-dir') ?? process.env.CODEX_HOME
  if (given) return resolve(given)
  return process.env.AGENT_BOARD_TEST_PID === undefined ? join(homedir(), '.codex') : null
}
// The board as the receivers read it: a file that is missing or cannot be read throws, and one that a hard stop filled with
// zeros reads as the board it will be put back to, so no conversation on it is let go meanwhile (#2771).
const savedBoard = (path: string): string => {
  const bytes = readFileSync(path)
  return (mendedBoard(path, bytes)?.bytes ?? bytes).toString('utf8')
}
const codexSessions = (path: string): ReturnType<typeof createCodexSessions> | undefined => {
  const home = appCodexHome()
  return home === null ? undefined : createCodexSessions({ home, read: () => savedBoard(path) })
}
// The OpenClaw terminal receiver (#2039). Its program: AGENT_BOARD_OPENCLAW_BIN when it names one by full path (set to
// anything else, it turns the receiver off), else the one on PATH. On Windows npm installs a .cmd, which only a shell runs,
// so the package's own script beside it is run by Node instead. A test run finds none unless it names its own.
const openclawExecutable = (): string | null => {
  const given = process.env.AGENT_BOARD_OPENCLAW_BIN
  if (given !== undefined) return isAbsolute(given) && isRegularFile(given) ? given : null
  if (process.env.AGENT_BOARD_TEST_PID !== undefined) return null
  if (process.platform !== 'win32') return onPath('openclaw', [''])
  const exe = onPath('openclaw', ['.exe'])
  if (exe !== null) return exe
  const cmd = onPath('openclaw', ['.cmd'])
  const script = cmd === null ? null : join(dirname(cmd), 'node_modules', 'openclaw', 'openclaw.mjs')
  return script !== null && isRegularFile(script) ? script : null
}
// The OpenClaw state folder its transcripts are in: `--openclaw-dir`, else OPENCLAW_STATE_DIR, else ~/.openclaw (a test run
// looks only in one it names). Only a folder `--openclaw-dir` names is handed on to the runs.
const openclawHome = (): string | null => {
  const given = flag('--openclaw-dir') ?? process.env.OPENCLAW_STATE_DIR
  if (given) return resolve(given)
  return process.env.AGENT_BOARD_TEST_PID === undefined ? join(homedir(), '.openclaw') : null
}
// The OpenClaw sessions the board has not read as ended, as the plugin's reports list them.
const openclawSessions = (path: string) => (): OpenclawSession[] => openclawSessionsIn(savedBoard(path))
const openclawReceiverOptions = (path: string): { sessions: () => OpenclawSession[]; executable: string | null; home: string; stateDir?: string } | undefined => {
  const home = openclawHome()
  if (home === null) return undefined
  return { sessions: openclawSessions(path), executable: openclawExecutable(), home, ...(flag('--openclaw-dir') ? { stateDir: resolve(flag('--openclaw-dir') as string) } : {}) }
}
// The detached Windows child reports startup failures through a private file too; redirecting
// its standard handles would make Start-Process inherit the caller's extra pipes again.
const serveChildError = (message: string): void => {
  const ready = flag('--ready-file')
  if (process.platform === 'win32' && ready !== undefined && /^\.agent-board-ready-[0-9a-f-]+\.tmp$/i.test(basename(ready)) && isRegularFile(ready)) {
    const log = ready.replace(/\.tmp$/, '.err')
    try { if (isRegularFile(log)) appendFileSync(log, message) } catch {}
  } else {
    process.stderr.write(message)
  }
}

const parseServePort = (raw: string | undefined): number | null => {
  if (raw === undefined || !/^[1-9]\d*$/.test(raw)) return null
  const port = Number(raw)
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null
}

// The code the launcher reads from a store that would not open or an owner record that could not be published.
const storeFailureCode = (error: unknown): string => {
  const errno = (error as NodeJS.ErrnoException | null)?.code
  const message = error instanceof Error ? error.message : ''
  return /^[A-Z][A-Z0-9_]{0,63}$/.test(message) ? message
    : typeof errno === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(errno) ? errno : 'UNREADABLE'
}

const serveChild = (): void => {
  // The server starts Codex for the person who opened the board: from the data folder, by a file the start check allows.
  permitStarts()
  // Resolve the protected address before asynchronous callbacks can run.
  const file = serveFile()
  // A child that could not protect the folder cannot start a page: its address file would
  // be unprotected. The parent reuses a running page itself; a child on its own refuses.
  if (runtimeUnprotected) throw runtimeFolderFailure()
  const requestedPort = hasFlag('--port') ? parseServePort(flag('--port')) : 0
  if (requestedPort === null) {
    serveChildError(`PORT_INVALID ${flag('--port') ?? ''}\n`)
    process.exitCode = 1
    return
  }
  // A page a test started stops once that test's process is gone, even after a killed run (#959).
  // Only tests set AGENT_BOARD_TEST_PID, to their own process id.
  const testPid = Number(process.env.AGENT_BOARD_TEST_PID)
  if (Number.isInteger(testPid) && testPid > 0) {
    setInterval(() => {
      try {
        process.kill(testPid, 0)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return
        unlinkIf(file, () => readRunning(file)?.pid === process.pid)
        process.exit(0)
      }
    }, 2000).unref()
  }
  const linkKey = randomBytes(32).toString('base64url')
  try {
    startServer({
      addressFile: file,
      linkKey,
      versionCheck: hasFlag('--version-check') && process.env.AGENT_BOARD_TEST_PID === undefined,
      allowResume: hasFlag('--allow-resume'),
      routes: routesStandIn(),
      messagesDirectory: messagesDirectory(),
      isDefaultMessagesDirectory: flag('--messages-dir') === undefined,
      codex: {
        // Read now, not the page's cache: a tick has no page poll behind it, so a cache would keep an ended session attached and miss a new one.
        // A file that is missing or cannot be read throws, so the tick keeps every thread: only a row read as ended or gone ends one.
        threads: () => parseProgress(savedBoard(path)).flatMap(project => project.tasks.flatMap(task => task.auto?.agent === 'codex' && task.auto.state !== 'ended' ? [task.auto.resume ?? task.auto.session] : [])),
        executable: codexReceiverExecutable(),
        // The daemon's own unload delay and a margin, which the receiver knows, unless a test process started this page and
        // names a shorter wait for its stand-in daemon (`testUnloadMs`).
        unloadMs: testUnloadMs(process.env, process.ppid),
        clients: testClients(process.env, process.ppid),
        ...(() => { const lists = codexSessions(path); return lists === undefined ? {} : { appSessions: lists.app, cliSessions: lists.cli } })(),
        // Only a home `--codex-dir` names is handed on: without it the run keeps the CODEX_HOME of this environment, or none.
        ...(flag('--codex-dir') ? { appHome: resolve(flag('--codex-dir') as string) } : {}),
      },
      ...(() => { const openclaw = openclawReceiverOptions(path); return openclaw === undefined ? {} : { openclaw } })(),
      reports: (isFresh = true) => {
        // A page snapshot follows its synchronous view read. Handoff requests
        // still read current bytes instead of accepting an older page's baseline.
        const projects = !isFresh && progressProjectCache !== null ? progressProjectCache.projects : parseProgress(readFresh(path))
        return projects.flatMap(project => project.tasks.flatMap(task => task.auto === null ? [] : [{ agent: task.auto.agent, session: task.auto.resume ?? task.auto.session, updated: task.auto.updated, ...(task.auto.dir ? { dir: task.auto.dir } : {}) }]))
      },
      get s() { return s },
      port: requestedPort,
      ping: { path, built: built(), get lang() { return defaultLang() }, get shownLang() { return currentLang() }, dataDirectory: settingsDataDir(), idleMs: idleMs(), staleMs: staleTimeoutMs(), allowResume: hasFlag('--allow-resume'), codexSend: isCodexSendOn(), noCodexSend: hasFlag('--no-codex-send'), messagesDirectory: messagesDirectory() },
      // Every page request starts by reading the board.
      view: freshView,
      // An open board request is answered when progress.md or the hooks' inbox changes (#359).
      watch: { progress: path, inbox: join(dirname(path), 'progress-inbox'), isOwn: isOwnWrite },
      // The poll's second look at the inbox, after its view, reads what that view kept (#254).
      pending: (isFresh = true) => isFresh ? pending(undefined, true) : polled(() => pending(undefined, false)),
      act,
      archiveMany,
      undo: undoLastPress,
      undoToken: () => lastUndo?.token ?? null,
      dropUndo: () => { lastUndo = null },
      tidy,
      paste,
      clean: cleanUp,
      bulkTidy,
      barStyle: barStyleNow,
      setBarStyle: saveBarStyle,
      // With no pick saved, the panel shows the setup language the board uses, not Automatic.
      language: () => settingsLangOf(settingsNow()) ?? langOf(BAKED.lang) ?? 'auto',
      setLanguage: saveLanguage,
      // Read from the settings file each time it is asked, not from the copy the page's idle poll keeps (#1819).
      isVersionCheckOff: () => versionCheckOffAt(settingsPath(path)),
      setVersionCheck: isOn => saveSettings({ versionCheck: isOn }, true),
      setWindow: saveWindow,
      isLangOverridden: () => isLanguageOverridden(langFlag, savedLanguage(), langOf(BAKED.lang), systemLang(process.env.LANG)),
      agents: createSettingsAgents({ args, progress: path, script: process.argv[1]!, words: () => s, readProgress: () => read(path) }),
      sweep: () => { tidyCount(false, true); moveOldMonths(); trimQuestionFiles(Date.now()) },
      // Tests can shorten the hourly interval without changing the sweep rules.
      sweepMs: Number.isInteger(Number(process.env.AGENT_BOARD_SWEEP_MS)) && Number(process.env.AGENT_BOARD_SWEEP_MS) >= 10 && Number(process.env.AGENT_BOARD_SWEEP_MS) <= 3_600_000 ? Number(process.env.AGENT_BOARD_SWEEP_MS) : 3_600_000,
      // The page names a file it could not read or write the way the terminal board does, for a
      // press and for the board it shows. The page is answered, so the exit code and stderr are
      // left alone. File labels and reasons stay the same on local and network pages.
      failure: (error, isLan) => error instanceof BoardFileError
        ? error.isSharedLockBlocked ? s.sharedLockBusy : storageNote(error, isLan)
        : null,
      repairLock: () => {
        const result = repairSharedLock(doctorLockContext())
        if (result.status === 'repaired') isSharedLockBlocked = false
        return result
      },
      idleMs: idleMs(),
      // The page that can answer approvals is the one the board opens itself (D3, #1318).
      // A board that opens no window where it runs says it tried nothing, so the caller opens the page.
      open: (url, asApp) => (isNoWindowHere() ? Promise.resolve(null) : new Promise<LaunchResult>(done => openInBrowser(url, done, asApp))),
      // A test shortens the wait for the window to load its link; a person's environment cannot.
      openRedeemMs: process.env.AGENT_BOARD_TEST_PID && Number(process.env.AGENT_BOARD_OPEN_REDEEM_MS) > 0 ? Number(process.env.AGENT_BOARD_OPEN_REDEEM_MS) : undefined,
      // An approval answered on the board: a line marked apart from finished steps, with the
      // command's hash and first words only.
      journal: entry => {
        const now = Date.now()
        rewrite(partOf(journalPath(path, now)), past => appendJournal(past, [journalLine({ ...entry, isEvidence: true }, now, s)], s))
      },
      onReady: (url, port) => {
        // Without its address file no later `--serve` finds this page, and each would start one
        // more; so it does not start at all. Nor when the file is there already: another
        // `--serve` started a page at the same moment and wrote first, and that one is the page.
        try {
          const text = JSON.stringify({ pid: process.pid, port, url, path, built: built(), linkKey })
          if (process.platform === 'win32') writePrivateRuntimeFile(file, text)
          else writeFileSync(file, text, { mode: 0o600, flag: 'wx' })
        } catch (error) {
          // Another `--serve` that wrote first is the page, so that start stops quietly. Any other
          // failure says why, as a child whose folder check failed does, instead of stopping without
          // a word (#799): the command shows the same reason, not the generic line.
          // The file's own icacls calls end in their raw time-out error, not the folder check's.
          const isDenied = error instanceof RuntimeFolderDeniedError || (process.platform !== 'win32' && isAccessRefused(error))
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') serveChildError(`${error instanceof RuntimeFolderTimeoutError || isTimeout(error) ? s.serveRuntimeCheckTimeout : isDenied ? s.serveRuntimeDenied : s.serveRuntimePrivate}\n`)
          return false
        }
        // A connector remove that takes this page's board script hands the stop to a child that looks for this record once
        // (#2146). A page still starting writes its record after that look, so it looks for its own script now, after the record
        // is out, and does not start when the script is gone: the remove takes the script before its child looks, so either the
        // child finds this record or this look finds the script gone (#2415). Only a missing script counts, as for the remove; the
        // record goes with the stop, before any address is announced.
        if (isAbsolute(script) && isGone(script)) return false
        const ready = flag('--ready-file')
        if (process.platform === 'win32' && ready !== undefined) {
          // Only a pre-created file in this board's private folder may carry the token. A launcher
          // that gave up has removed it and stops this child, so the r+ write fails and nothing is left.
          if (dirname(resolve(ready)) !== dirname(file) || !/^\.agent-board-ready-[0-9a-f-]+\.tmp$/i.test(basename(ready)) || !isRegularFile(ready)) return false
          try { writeFileSync(ready, `${url}\n`, { flag: 'r+' }) } catch { return false }
        } else {
          // A directly started child and non-Windows launches still report over stdout.
          process.stdout.on('error', () => undefined)
          process.stderr.on('error', () => undefined)
          process.stdout.write(`${url}\n`)
        }
        return true
      },
      onStop: () => {
        // The file goes only while it is still this server's: a newer one may have taken it over.
        unlinkIf(file, () => readRunning(file)?.pid === process.pid)
        // Node can wait for good inside its own exit, for a compile thread that waits for it (nodejs/node#54918, #1478). Nobody reads
        // the exit code of a page the launcher started, so that one ends itself outright, after every other exit listener.
        if (hasFlag('--version-check')) process.once('exit', () => { process.kill(process.pid, 'SIGKILL') })
        process.exit(0)
      },
      onListenError: (error) => {
        unlinkIf(file, () => readRunning(file)?.pid === process.pid)
        if (error.code === 'EADDRINUSE' || error.code === 'EACCES') {
          serveChildError(`PORT_FAILED ${error.code} ${requestedPort}\n`)
          process.exitCode = 1
          return
        }
        process.exit(0)
      },
      // The hub has stopped and given its lock back; the launcher shows the cause as for a store that would not open.
      onStoreError: (error) => {
        serveChildError(`MESSAGE_STORE_FAILED ${storeFailureCode(error)}\n`)
        process.exitCode = 1
        setTimeout(() => process.exit(1), 1000).unref()
      },
    })
  } catch (error) {
    if (!(error instanceof Error) || error.cause !== 'MESSAGE_STORE_FAILED') throw error
    serveChildError(`MESSAGE_STORE_FAILED ${storeFailureCode(error)}\n`)
    process.exitCode = 1
  }
}

// AGENT_BOARD_ROUTES names a JSON file of receiver routes used in place of the recorded ones (the tests'
// stand-in, like AGENT_BOARD_GROK in board-serve.ts). A file that is missing or is no list stops the board.
const routesStandIn = (): ReceiverRoutes[] | undefined => {
  const file = process.env.AGENT_BOARD_ROUTES
  if (file === undefined || file === '') return undefined
  const list: unknown = JSON.parse(readFileSync(file, 'utf8'))
  if (!isReceiverRoutes(list)) throw new Error('INVALID_ROUTES')
  return list
}

// Whether replacing this running server will listen on a different port, so the old page may stay open briefly to report the move (#1335).
const replacementMove = (running: Running): boolean => !hasFlag('--port') || parseServePort(flag('--port')) !== running.port

// The old board whose open tab waits for the new board's link, and what that link is sealed with.
type MovedFrom = { url: string; linkKey: string }

// `mayHandOff`: this launch may open a window, so it hands an open tab a link instead, and the old board holds that tab for it.
type ReplacedPage = { isCodexSendOff: boolean; mayHandOff?: boolean; movedFrom?: MovedFrom | undefined }

// The page at that address is asked to close, and whether it agreed is answered. It refuses while
// a reply is on its way (and then stops by itself once idle). Its file goes only when it agreed,
// and while it still names that page: another `--serve` may have started a new one since.
const letGo = async (running: Running, file: string, isMoved = false, replaced?: ReplacedPage): Promise<boolean> => {
  const linkKey = isMoved && replaced?.mayHandOff === true ? running.linkKey : undefined
  const isClosed = await fetch(`http://127.0.0.1:${running.port}/api/close`, { method: 'POST', headers: { 'x-board-token': tokenOf(running.url), 'content-type': 'application/json' }, body: !isMoved ? '{}' : linkKey !== undefined ? '{"moved":true,"handoff":true}' : '{"moved":true}', signal: AbortSignal.timeout(1500) }).then(
    async res => {
      if (res.ok && replaced !== undefined && linkKey !== undefined) {
        const reply = await res.json().catch(() => null) as { waiting?: unknown } | null
        if (typeof reply?.waiting === 'number' && reply.waiting > 0) replaced.movedFrom = { url: running.url, linkKey }
      }
      return res.ok
    },
    () => false,
  )
  if (isClosed) unlinkIf(file, () => readRunning(file)?.pid === running.pid)
  return isClosed
}

// Whether a page that is not wanted has to stay. One that did not agree to close is still there
// if it answers, or if its process runs and keeps the connection but says nothing; a reply may be
// on its way from it, and a second page beside it would send that reply again. A number a
// restarted computer gave to another program, with nothing of ours at the port, is not it: its
// file goes, so a stale address never keeps the board from starting.
const stays = async (running: Running, file: string, isMoved = false, replaced?: ReplacedPage): Promise<boolean> => {
  if (await letGo(running, file, isMoved, replaced)) return false
  const answer = await ping(running, 500)
  if (answer === 'silent' ? isRunning(running.pid) : answer !== null) return true
  unlinkIf(file, () => readRunning(file)?.pid === running.pid)
  return false
}

// A page already running, found without asking it to close and without touching its file. A
// process that cannot start a replacement reuses the link as it is, even when the page would
// not match a new start: closing it would leave no page and no link.
const keptPage = async (file: string): Promise<Running | null> => {
  const running = readRunning(file)
  if (running === null) return null
  const answer = await ping(running)
  if (answer === 'silent' ? isRunning(running.pid) : answer !== null) return running
  return null
}

// Whether a running page shows the language this run would show, as the language resolves rather than as it was given (#2545).
// A page has the language its copy's settings line holds (`lang`) unless it was started with `--lang` (`shownLang`); the Claude
// Code plugin starts its page with `--lang` while setup's copy holds its own language in its settings line, so two copies of one
// build can show the same language and still hold different lines. This run's own `--lang` stays no reason to replace a page
// (#1831): its flag counts only as one more way to match. A page of a build before `shownLang` reports `lang` alone.
const isLangKept = (answer: Record<string, unknown>): boolean => {
  const wanted: unknown[] = [defaultLang(), currentLang()]
  return [answer.lang, answer.shownLang].some(language => typeof language === 'string' && wanted.includes(language))
}

// The running page of this copy for this file, or null. Any other page found in the file (one
// that no longer answers, or an older copy's) is let go, so a new one can write the file; but an
// older copy's page that will not close (a reply is on its way) is kept, and `isKept` says so.
// `replaced`: what one launch (`ensureServer`) learns of the pages it lets go of, in its first lookup or a retry (#318).
// `isStopping`: `stop` takes this copy's page for this file whatever it was started with; the launch settings decide only
// whether a new start may reuse a page, so `stop --no-codex-send` must not close a page with Send to Codex on and then
// say none was running (#318). It also takes a page of an older build for the same board file: `stays` would already ask that
// page to close once, and `stopBoard` would then ask it again and say it did not stop (#2435).
const runningPage = async (isStarting = false, isReplacing = false, replaced?: ReplacedPage, isStopping = false): Promise<{ page: Running; isKept: boolean; idleMs?: number | undefined } | null> => {
  const running = readRunning()
  if (running === null) {
    // A file that has not read for ten seconds (either way, should the clock have been set
    // back) was cut short by a crash; it would keep every new page from starting.
    // During a launch, this may still be the winning child's reservation. Its age can cross
    // the crash cutoff while native permission checks run; only the initial lookup clears it.
    if (!isStarting) unlinkIf(serveFile(), () => Math.abs(Date.now() - statSync(serveFile()).mtimeMs) > 10_000)
    return null
  }
  // A page that is still running but slow to answer (a busy disk) gets longer before it counts
  // as gone and a second one starts.
  const first = await ping(running)
  const answer = first !== null && first !== 'silent' ? first : isRunning(running.pid) ? await ping(running, 5000) : first
  // `stop` asks a running page to close itself once, in `stopBoard`. A page that is slow to
  // answer is taken as it is here: `stays` would ask it to close, and `stopBoard` would ask a
  // second time and then report the wrong outcome (#2470).
  if (isStopping && answer === 'silent' && isRunning(running.pid)) return { page: running, isKept: true }
  // An idle preference must not close a page that may hold an unsent reply.
  const requestedStale = staleTimeoutMs()
  // A run that cannot read its own script cannot tell its build from the board's (#2141): an empty digest is never the
  // same build, and the board is not asked to close for it either, or every run would replace the board while the
  // script stays unreadable. The board that answers is kept, and the run says why.
  if (built() === '' && answer !== null && (answer !== 'silent' || isRunning(running.pid))) return { page: running, isKept: true }
  // Send to Codex (#318): a plain command keeps a page whether its receiver is on or off, so `/agent-board` never ends a page the
  // person turned it off for; `--codex-send` asks for a page with it on, `--no-codex-send` for one with it off.
  if (answer !== null && answer !== 'silent' && typeof answer.path === 'string' && board(answer.path) === board(path) && (isStopping || (built() !== '' && answer.built === built() && (!hasFlag('--port') || parseServePort(flag('--port')) === running.port) && (answer.lang === undefined || isLangKept(answer)) && (answer.dataDirectory === undefined || (typeof answer.dataDirectory === 'string' && board(answer.dataDirectory) === board(settingsDataDir()))) && answer.allowResume === hasFlag('--allow-resume') && (hasFlag('--no-codex-send') ? answer.codexSend === false : !hasFlag('--codex-send') || answer.codexSend === true) && (flag('--messages-dir') === undefined || answer.messagesDirectory === messagesDirectory()) && (answer.staleMs === undefined || answer.staleMs === requestedStale)))) return { page: running, isKept: false, idleMs: typeof answer.idleMs === 'number' && Number.isFinite(answer.idleMs) && answer.idleMs >= 0 ? answer.idleMs : undefined }
  if (await stays(running, serveFile(), isReplacing && replacementMove(running), replaced)) return { page: running, isKept: true }
  if (replaced !== undefined && answer !== null && answer !== 'silent' && answer.noCodexSend === true) replaced.isCodexSendOff = true
  return null
}

// `--lan`: the running page opens to the local network too, and its address there is printed
// with a QR code a phone's camera opens. Never opened here: it is for the phone. `--lan
// <address>` picks which of the computer's addresses.
const showLan = async (url: string): Promise<void> => {
  const wanted = flag('--lan')
  const answer = await fetch(`http://127.0.0.1:${new URL(url).port}/api/lan`, {
    method: 'POST',
    headers: { 'x-board-token': tokenOf(url), 'content-type': 'application/json' },
    body: JSON.stringify({ address: wanted !== undefined && /^[\d.]+$/.test(wanted) ? wanted : '' }),
    signal: AbortSignal.timeout(5000),
  })
    .then(res => res.json() as Promise<{ url?: unknown; note?: unknown }>)
    .catch(() => ({ note: s.serveLanFailed }) as { url?: unknown; note?: unknown })
  const lanUrl = typeof answer.url === 'string' && /^http:\/\/[\d.]+:\d+\/\?t=[\w-]+$/.test(answer.url) ? answer.url : null
  if (lanUrl === null) {
    process.stdout.write(`\n${typeof answer.note === 'string' && answer.note !== '' ? answer.note : s.serveLanFailed}\n`)
    return
  }
  const modules = qrModules(lanUrl)
  // The person shares this link on a network: say it is plain HTTP before they do (#1146).
  process.stdout.write(`\n${s.serveLanAt(lanUrl)}\n${modules === null ? '' : `${qrText(modules, options().isColor)}\n`}${s.serveLanWarn}\n`)
}

// A later launcher that reuses a running page tells it the package it runs from, so the page
// notice follows the newest package (#1304). A server from before this endpoint answers 404;
// that is not a failure, and the page keeps whatever it knew.
const refreshServerPackage = async (url: string): Promise<void> => {
  const version = process.env.AGENT_BOARD_PACKAGE_VERSION ?? ''
  if (!/^\d+\.\d+\.\d+$/.test(version)) return
  try {
    await fetch(`http://127.0.0.1:${new URL(url).port}/api/package`, {
      method: 'POST',
      headers: { 'x-board-token': tokenOf(url), 'content-type': 'application/json' },
      body: JSON.stringify({ version }),
      signal: AbortSignal.timeout(5000),
    })
  } catch { /* a server that cannot hear the version keeps its own */ }
}

interface RunningServer {
  url: string
  port: number
  isKept: boolean
  isNew: boolean
  idleMs?: number | undefined
  movedFrom?: MovedFrom | undefined
}

type ServeFailure = { invalidPort?: string; portError?: { code: 'EADDRINUSE' | 'EACCES'; port: number }; storeCode?: string; storeHolder?: { pid: number; isBoard: boolean }; isJobLocked?: boolean; isChildCheckTimeout?: boolean; isChildCheckDenied?: boolean; isChildCheckPrivate?: boolean }

// The note a failed start prints: `--port` failures and message folder failures first, then host
// job lock or the child's own folder failure, then the generic line. The child prints its folder
// failure in the command's language, so the parent matches the same words.
const serveFailureNote = (failure: ServeFailure): string => {
  if (failure.invalidPort !== undefined) return s.serveFailed(s.serveInvalidPort(failure.invalidPort))
  if (failure.portError !== undefined) return s.serveFailed(failure.portError.code === 'EACCES' ? s.servePortDenied(failure.portError.port) : s.servePortInUse(failure.portError.port))
  if (failure.storeHolder !== undefined) return s.serveStoreHeld(failure.storeHolder.pid, failure.storeHolder.isBoard)
  if (failure.storeCode !== undefined) return s.serveStoreFailed(failure.storeCode, messagesDirectory())
  if (failure.isJobLocked) return s.serveFailed(s.serveJobLocked)
  if (failure.isChildCheckTimeout) return s.serveFailed(s.serveRuntimeCheckTimeout)
  if (failure.isChildCheckDenied) return s.serveFailed(s.serveRuntimeDenied)
  if (failure.isChildCheckPrivate) return s.serveFailed(s.serveRuntimePrivate)
  return s.serveFailed(s.serveNotStarted)
}

// How old a board page that holds the store and answers nowhere must be before a start ends it: older
// than any page start (a start gives up after 20 s). Only a test process may shorten it.
const holderAgeMs = (): number => process.env.AGENT_BOARD_TEST_PID && Number(process.env.AGENT_BOARD_HOLDER_AGE_MS) > 0 ? Number(process.env.AGENT_BOARD_HOLDER_AGE_MS) : 30_000

// The state of the default store owner's page (pageState says what each reading means). A child run whose
// runtime folder differs from the page's finds no address file, yet meets the page through its store (#1587).
// The page is asked as long as the owner-record move waits, and the error is kept, never folded into "none".
const probePage = async (port: number, url: string): Promise<PageProbe> => {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/ping`, { headers: { 'x-board-token': tokenOf(url) }, signal: AbortSignal.timeout(5000) })
    let body: unknown
    try { body = await res.json() } catch { body = undefined }
    return { kind: 'answer', status: res.status, body }
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') return { kind: 'error', code: 'TIMEOUT' }
    const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code ?? (error as { code?: unknown } | null)?.code
    return { kind: 'error', code: typeof code === 'string' ? code : 'UNKNOWN' }
  }
}
const ownerPageState = async (pid: number, file: string): Promise<StorePageState> => {
  const store = messagesDirectory()
  let record: OwnerRead
  try { record = { kind: 'text', text: readFileSync(join(store, 'server.owner'), 'utf8') } } catch (error) {
    record = { kind: 'error', code: String((error as NodeJS.ErrnoException).code ?? 'UNKNOWN') }
  }
  const named = record.kind === 'text' ? ownerRecordOf(record.text, pid) : { why: '' }
  const probe = 'port' in named ? await probePage(named.port, named.url) : undefined
  let hasOwnClaim = false
  try { hasOwnClaim = readdirSync(store).some(name => name.startsWith(`.message-claim-${pid}-`)) } catch {}
  return storePageState({ pid, store, record, probe, hasAddressFile: existsSync(file), hasOwnClaim })
}

const ensureServer = async (failure?: ServeFailure, mayHandOff = false): Promise<RunningServer | null> => {
  const file = serveFile()
  // A folder that could not be protected is read-only: no legacy address is ever moved into
  // it, and no page is ever started from it. Only a page already running is reused.
  if (process.platform === 'win32' && !runtimeUnprotected && !existsSync(file)) {
    const runtime = process.env.XDG_RUNTIME_DIR
    const legacy = [runtime ? join(runtime, basename(file)) : '', join(tmpdir(), basename(file))]
    for (const previous of new Set(legacy.filter(value => value !== '' && value !== file))) {
      if (!existsSync(file)) migratePrivateRuntimeFile(previous, file, text => parseRunning(text) !== null)
    }
  }
  // A lookup that cannot start a replacement never asks a page to close: the page it finds
  // is reused as it is, even when it would not match a new start.
  if (runtimeUnprotected) {
    const kept = (await keptPage(oldServeFile)) ?? (await keptPage(file))
    if (kept !== null) {
      await refreshServerPackage(kept.url)
      return { url: kept.url, port: kept.port, isKept: true, isNew: false }
    }
    throw runtimeFolderFailure()
  }
  if (hasFlag('--port')) {
    const requestedPort = parseServePort(flag('--port'))
    if (requestedPort === null) {
      if (failure !== undefined) failure.invalidPort = flag('--port') ?? ''
      return null
    }
  }
  const replaced: ReplacedPage = { isCodexSendOff: false, mayHandOff }
  const old = readRunning(oldServeFile)
  if (old !== null && (await stays(old, oldServeFile, replacementMove(old), replaced))) {
    await refreshServerPackage(old.url)
    return { url: old.url, port: old.port, isKept: true, isNew: false }
  }
  // A page this launch lets go of that was started with `--no-codex-send` and is replaced for another reason (a new build,
  // another setting): a command with no switch gives the new page the same switch, so the replacement does not turn the
  // receiver back on (#318). It is this launch's own, so a long-running command (`--watch`) never carries it to a later
  // launch. A page of a build before #318 does not report `noCodexSend`, so its replacement has the receiver on.
  const codexSwitch = (): string[] => (hasFlag('--no-codex-send') || (replaced.isCodexSendOff && !hasFlag('--codex-send')) ? ['--no-codex-send'] : [])
  const found = await runningPage(false, true, replaced)
  if (found !== null) {
    await refreshServerPackage(found.page.url)
    return { url: found.page.url, port: found.page.port, isKept: found.isKept, isNew: false, idleMs: found.idleMs, movedFrom: replaced.movedFrom }
  }
  const rest = ['--lang', '--port', '--idle-minutes', '--stale-ms'].flatMap(name => {
    const value = flag(name)
    return value === undefined ? [] : [name, value]
  })
  if (hasFlag('--allow-resume')) rest.push('--allow-resume')
  if (hasFlag('--codex-send')) rest.push('--codex-send')
  // The child runs with cwd set to the board's folder, so a relative path would resolve
  // against the board's folder instead of this command's folder. Pass the board and the
  // messages folder the parent resolved, as absolute paths, so the child serves the same
  // board and messages. The board is passed every time: a relative CLAUDE_PROGRESS_FILE
  // would resolve differently in the child too.
  rest.push('--progress-file', path)
  if (flag('--messages-dir') !== undefined) rest.push('--messages-dir', messagesDirectory())
  // Settings sets up and removes agents in the home, data folder and host folders this command was
  // given, so the child gets them too, resolved here for the same reason. A bare program name for
  // --codex-bin is passed on as it is, so setup refuses it as it does in a terminal.
  for (const name of ['--home', '--data-dir', '--codex-dir', '--grok-dir', '--hermes-dir', '--opencode-dir', '--openclaw-dir', '--deepseek-dir', '--codex-bin']) {
    const value = flag(name)
    if (value !== undefined) rest.push(name, name === '--codex-bin' && !/[\\/]/.test(value) ? value : resolve(value))
  }
  // On Windows the server child is told which folders were just checked, so it does not check them again.
  const handoff = runtimeFolderHandoff()
  // The default message folder is checked here, so its whoami and icacls starts are not among
  // what the child does in the few seconds it has to print its address (#799). A check that
  // fails here is left to the child, which checks in full and reports what it finds.
  // Its timeout is the one the person is told about when the child, checking in full, is cut off
  // before it can say why.
  let messageHandoff: string | undefined
  let isCheckTimeout = false
  if (process.platform === 'win32' && flag('--messages-dir') === undefined) {
    try { messageHandoff = privateFolderHandoff(messagesDirectory()) } catch (error) { isCheckTimeout = isTimeout(error) }
  }
  // Only what this command checked is handed over, never a value it inherited.
  const handed: NodeJS.ProcessEnv = { ...process.env }
  delete handed[RUNTIME_FOLDER_ENV]
  delete handed[MESSAGE_FOLDER_ENV]
  if (handoff !== undefined) handed[RUNTIME_FOLDER_ENV] = handoff
  if (messageHandoff !== undefined) handed[MESSAGE_FOLDER_ENV] = messageHandoff
  // The server runs in the board's folder; the folder the person started in goes along, so the Codex it finds is checked against that one.
  handed.AGENT_BOARD_STARTED_IN = startedIn
  const childEnv = serverMemoryEnv(handed)
  const startPage = async (): Promise<{ url: string | null; stderr: string; readyBy: number }> => {
    // In the board's own folder, not the agent's, so the server holds no project folder open.
    const readyBy = performance.now() + 10_000
    if (process.platform === 'win32') {
      const prefix = join(dirname(file), `.agent-board-ready-${randomUUID()}`)
      const ready = `${prefix}.tmp`
      const err = `${prefix}.err`
      let child: ChildProcess | undefined
      let pid: number | undefined
      let isLauncherDone = false
      let launcherCode: number | null = null
      let launcherOutput = ''
      let launcherError = ''
      let url: string | null = null
      try {
        for (const name of [ready, err]) writeFileSync(name, '', { flag: 'wx', mode: 0o600 })
        child = windowsStart(process.execPath, [...serverMemoryArgs(process.execArgv, process.env.NODE_OPTIONS), script, '--serve-child', '--version-check', ...rest, ...codexSwitch(), '--ready-file', ready], { isHidden: true, env: childEnv, isPiped: true })
        child.stdout?.on('data', (chunk: Buffer) => {
          launcherOutput += chunk.toString('utf8')
          const found = /(?:^|\r?\n)([1-9][0-9]*)\r?\n/.exec(launcherOutput)
          if (found?.[1] !== undefined) pid = Number(found[1])
        })
        child.stderr?.on('data', (chunk: Buffer) => { launcherError = (launcherError + chunk.toString('utf8')).slice(-16_384) })
        child.once('close', code => { launcherCode = code; isLauncherDone = true })
        child.once('error', () => { launcherCode = 1; isLauncherDone = true })
        while (performance.now() < readyBy) {
          const contents = readFileSync(ready, 'utf8')
          const text = contents.trim()
          // Wait until the PowerShell launcher finishes cleanly (exit 0) before accepting a ready URL,
          // so a child trapped in a job that writes the ready file before the launcher kills it never
          // causes the command to report success (#1674).
          if (isLauncherDone && launcherCode !== 0) break
          if (isLauncherDone && launcherCode === 0 && contents.endsWith('\n') && /^http:\/\/127\.0\.0\.1:\d+\/\?t=[\w-]+$/.test(text)) { url = text; break }
          if (isLauncherDone && (pid === undefined || !isRunning(pid))) break
          await new Promise(done => setTimeout(done, 50))
        }
        let stderr = launcherError
        try { stderr = (stderr + '\n' + readFileSync(err, 'utf8')).slice(-16_384) } catch {}
        return { url, stderr, readyBy }
      } finally {
        // In finally, so a server whose ready file could not be read, or whose child was stopped by
        // the launcher after failing job escape, leaves no process or address file behind.
        if (url === null && pid !== undefined && isRunning(pid)) {
          try { process.kill(pid) } catch {}
        }
        const trappedPid = Number(/(?:^|\r?\n)JOB_TRAP_PID:([1-9][0-9]*)(?:\r?\n|$)/.exec(launcherError)?.[1]) || undefined
        const ownedPid = pid ?? trappedPid
        if (url === null && ownedPid !== undefined) unlinkIf(file, () => readRunning(file)?.pid === ownedPid)
        if (url === null && child !== undefined && !isLauncherDone) child.kill()
        child?.stdout?.destroy()
        child?.stderr?.destroy()
        child?.unref()
        for (const name of [ready, err]) { try { unlinkSync(name) } catch {} }
      }
    }
    const child = startOwnAsync(script, ['--serve-child', '--version-check', ...rest, ...codexSwitch()], { nodeArgs: serverMemoryArgs(process.execArgv, process.env.NODE_OPTIONS), cwd: dirname(path), detached: true, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: childEnv })
    let stderr = ''
    child.stderr?.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(-16_384) })
    // The child prints its address once it listens; it exits at once when it cannot.
    const url = await new Promise<string | null>(done => {
      let out = ''
      const timer = setTimeout(() => done(null), Math.max(0, readyBy - performance.now()))
      const end = (value: string | null): void => {
        clearTimeout(timer)
        done(value)
      }
      child.stdout?.on('data', (chunk: Buffer) => {
        out += chunk.toString('utf8')
        if (out.includes('\n')) end(out.split('\n')[0]?.trim() || null)
      })
      child.once('close', () => end(null))
      child.once('error', () => end(null))
    })
    // One that has not answered in time would start late and hold a page nobody was told about.
    if (url === null && child.exitCode === null) child.kill()
    child.stdout?.destroy()
    child.stderr?.destroy()
    child.unref()
    return { url, stderr, readyBy }
  }
  // Whether the lock no longer holds `held`: gone, or another pid. A lock that cannot be read counts as unchanged.
  const isTaken = (lock: string, held: string): boolean => {
    try { return readFileSync(lock, 'utf8') !== held } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' }
  }
  const deadline = performance.now() + 20_000
  // #1721: one start of the page. It ends the start with its result, or asks to be tried again with the reason it
  // would report; untilDeadline reads the deadline in one place, so no retry taken near it drops that reason.
  const onePass = async (): Promise<StartPass<RunningServer | null>> => {
    const { url, stderr, readyBy } = await startPage()
    if (url !== null) return { result: { url, port: Number(new URL(url).port), isKept: false, isNew: true } }
    if (/^JOB_ESCAPE_FAILED\b/m.test(stderr)) {
      if (failure !== undefined) failure.isJobLocked = true
      return { result: null }
    }
    const portFailed = /^PORT_FAILED (EADDRINUSE|EACCES) (\d+)\r?$/m.exec(stderr)
    if (portFailed !== null) {
      if (failure !== undefined) failure.portError = { code: portFailed[1] as 'EADDRINUSE' | 'EACCES', port: Number(portFailed[2]) }
      return { result: null }
    }
    // Another `--serve` started at the same moment may have written its address first: this
    // page stopped then, and that one is the page to show. When it took the message folder
    // first, this page stopped before that one had written its address, so it is given the
    // few seconds a page takes to start.
    const storeCode = /^MESSAGE_STORE_FAILED ([A-Z][A-Z0-9_]{0,63})\r?$/m.exec(stderr)?.[1]
    // Windows can refuse a message claim just written for longer than the claim's own waits (a virus
    // scanner, a slow computer): that start is tried again like one that met another start (#620).
    const isContended = storeCode === 'MESSAGE_STORE_IN_USE' || storeCode === 'MESSAGE_STORE_CLAIM_BLOCKED'
    const lock = join(messagesDirectory(), 'server.lock')
    let held = ''
    if (storeCode === 'MESSAGE_STORE_IN_USE' && flag('--messages-dir') === undefined) {
      try {
        held = readFileSync(lock, 'utf8')
      } catch { held = '' }
    }
    // M6 (#1596, #1587): a live holder of the default store. Its own page, when it answers, is the page to
    // show; an old board page that answers nowhere is ended and the start tried again. A holder that
    // cannot be proven to be one is not waited for: the owner-record move below still runs (a number
    // another program took after a restart), and only when the lock stays is the holder named, with one
    // action. A page still starting, or a hub of a folder given with --messages-dir, is waited for as before.
    let refused: { pid: number; isBoard: boolean } | undefined
    let unproven: number | undefined
    // #1721: a holder that has exited but still answers a signal (not reaped yet, or still exiting).
    let exiting: number | undefined
    // What this pass reports when it is the start's last: the store's reason, and the holder to name if any.
    const report = (): null => {
      const code = storeCode ?? (isCheckTimeout ? 'ACL_CHECK_TIMEOUT' : undefined)
      if (failure !== undefined && code !== undefined) failure.storeCode = code
      if (failure !== undefined && code === 'MESSAGE_STORE_IN_USE' && refused !== undefined && !isTaken(lock, String(refused.pid))) failure.storeHolder = refused
      // A board page with no proof that it serves nothing, still holding the lock after the wait: named, never ended.
      if (failure !== undefined && code === 'MESSAGE_STORE_IN_USE' && refused === undefined && unproven !== undefined && isRunning(unproven) && !isTaken(lock, String(unproven))) {
        failure.storeHolder = { pid: unproven, isBoard: true }
      }
      // The child names its own folder failure on its stderr; the command carries that
      // reason instead of the generic line, so the person is told the check did not finish.
      if (failure !== undefined && code === undefined) {
        if (stderr.includes(s.serveRuntimeCheckTimeout)) failure.isChildCheckTimeout = true
        else if (stderr.includes(s.serveRuntimeDenied)) failure.isChildCheckDenied = true
        else if (stderr.includes(s.serveRuntimePrivate)) failure.isChildCheckPrivate = true
      }
      return null
    }
    const again = (pauseMs = 0): StartPass<RunningServer | null> => ({ retry: true, pauseMs, report })
    if (/^[1-9][0-9]*$/.test(held)) {
      const pid = Number(held)
      const page = await ownerPageState(pid, file)
      // Only a start that finds no address file reaches the page through its store. An address file this
      // start would not use (one another account may have written) never leads to the page behind it, and
      // a page that answers is never ended: it is waited for as before.
      // The server it reuses may predate this launcher: tell it the package before returning its URL.
      if (page.kind === 'answers' && !existsSync(file)) { await refreshServerPackage(page.url); return { result: { url: page.url, port: page.port, isKept: true, isNew: false } } }
      if (page.kind !== 'answers') {
        const settled = await settleStoreHolder(pid, { ...holderDeps(holderAgeMs()), stillDead: async () => (await ownerPageState(pid, file)).kind === 'dead' }, page.kind === 'dead' ? page.proof : undefined)
        if (settled.kind === 'gone' || settled.kind === 'ended') return again()
        // A holder that has exited but is not reaped yet still answers a signal: trying again at once would meet it
        // again. Its lock moves below as a dead page's does, once no live writer's claim is left; its own claim stays
        // until it is reaped, so until then the start tries again after a pause (#1721).
        if (settled.kind === 'exited') exiting = pid
        if (settled.kind === 'refused') refused = { pid, isBoard: settled.isBoard }
        if (settled.kind === 'unproven') unproven = pid
      }
    }
    const until = refused !== undefined || exiting !== undefined ? performance.now() : isContended ? Math.min(deadline, performance.now() + (held ? 10_000 : 2_000)) : readyBy
    for (;;) {
      const other = await runningPage(true, false, replaced)
      // The server it reuses may predate this launcher: tell it the package before returning its URL.
      if (other !== null) { await refreshServerPackage(other.page.url); return { result: { url: other.page.url, port: other.page.port, isKept: other.isKept, isNew: false, idleMs: other.idleMs } } }
      if (performance.now() >= until) break
      // A protected Windows address may still be publishing within this launch deadline.
      if (!isContended && (process.platform !== 'win32' || !existsSync(file))) break
      await new Promise(done => setTimeout(done, isContended ? 100 : 50))
    }
    if (held === '' && storeCode === 'MESSAGE_STORE_IN_USE' && flag('--messages-dir') === undefined) {
      try { held = readFileSync(lock, 'utf8') } catch { held = '' }
    }
    // A hub killed without stopping leaves its pid, and after a restart that number can belong to
    // another program. The hub of the default folder leaves its address beside the lock, so the
    // lock is moved only when that address no longer answers. A hub still starting has no address
    // yet, and another board using this folder through --messages-dir writes none and removes
    // any left from before it took the lock, so neither is ever taken over. A folder given here
    // through --messages-dir is never taken over either.
    if (/^[1-9][0-9]*$/.test(held)) {
      let isMoved = false
      let releaseClaim: (() => void) | undefined
      try {
        const claim = claimMessageStore(messagesDirectory())
        releaseClaim = claim.release
        const owner = JSON.parse(readFileSync(join(messagesDirectory(), 'server.owner'), 'utf8')) as Partial<Running>
        if (owner.pid === Number(held) && typeof owner.port === 'number' && Number.isInteger(owner.port) && typeof owner.url === 'string'
          && /^http:\/\/127\.0\.0\.1:\d+\/\?t=[\w-]+$/.test(owner.url)
          && owner.port === Number(new URL(owner.url).port)
          && await ping({ pid: owner.pid, port: owner.port, url: owner.url, path: '', built: '' }, 5000) === null
          && readFileSync(lock, 'utf8') === held) {
          isMoved = moveLockAside(lock, held, claim)
        }
      } catch {} finally { releaseClaim?.() }
      // Another try only when this --serve moved the lock, or the lock is gone or holds another pid.
      // It may be gone because its hub stopped meanwhile; another --serve's page may still be starting.
      // The next try waits for that page; the same pid (put back, or never moved) is not tried again.
      if (isMoved || isTaken(lock, held)) return again()
    } else if (isContended && flag('--messages-dir') === undefined) {
      // Collision in claims or another start is in flight: back off with randomized jitter, then retry or wait for its page
      await new Promise(done => setTimeout(done, Math.floor(Math.random() * 150) + 50))
      const afterWait = await waitForPublishedRecord(file, () => runningPage(true, false, replaced), deadline)
      // The server it reuses may predate this launcher: tell it the package before returning its URL.
      if (afterWait !== null) { await refreshServerPackage(afterWait.page.url); return { result: { url: afterWait.page.url, port: afterWait.page.port, isKept: afterWait.isKept, isNew: false, idleMs: afterWait.idleMs } } }
      return again()
    }
    // A holder that ended meanwhile (another start ended it) is no reason to refuse: try again.
    if (refused !== undefined && !isRunning(refused.pid)) return again()
    // An exited holder is never named: it is tried again, after a pause, until it is gone or the deadline passes.
    if (exiting !== undefined) return again(100)
    return { retry: false, pauseMs: 0, report }
  }
  const server = await untilDeadline(onePass, deadline)
  return server === null ? null : { ...server, movedFrom: replaced.movedFrom }
}

// What opening the page came to (#1650), worked out once for every way in (`--serve`, the plain
// command, `--html`, `--no-open`, the terminal board's `o`, the plugin, other agents' tools); each
// of them only words it. 'opened': a window this run started loaded its page, so no link is
// printed. 'link': a fresh one-use link, with why it is printed. 'refused': no way in from here,
// with the next step; the command exits 1. `isBusy`: the board itself answered 503 busy, so nothing
// else is handed out either, the phone's address included.
type LinkHint = 'plain' | 'already' | 'launched' | 'none'
type OpenResult =
  | { kind: 'opened'; server: RunningServer }
  | { kind: 'link'; server: RunningServer; url: string; hint: LinkHint }
  | { kind: 'refused'; server: RunningServer | null; note: string; isBusy: boolean }

const isSshHere = (): boolean => Boolean(process.env.SSH_CONNECTION || process.env.SSH_TTY)

// A window may be started here unless the person asked for none, or the terminal is remote: over
// SSH a window would open on the other computer, not in front of the person.
const mayLaunchHere = (): boolean => !hasFlag('--no-open') && !isSshHere()

// Hands the old board's waiting tab the new board's link, and says whether the tab loaded it. Until then no window opens.
const handOffPage = async (from: MovedFrom, to: string): Promise<boolean> => {
  const post = (address: string, route: string, body: object, ms: number): Promise<Response> => fetch(`http://127.0.0.1:${new URL(address).port}${route}`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'x-board-token': tokenOf(address), 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(ms),
  })
  const isRedeemed = async (answer: Response): Promise<boolean> => ((await answer.json()) as { isRedeemed?: unknown }).isRedeemed === true
  // Lets go of the link, which counts as a launch under way, so a window can open. True: too late, a tab has loaded it.
  const drop = (code: string): Promise<boolean> => post(to, '/api/open', { dropHandoff: code }, 1500).then(isRedeemed).catch(() => false)
  const { url, endsAt } = await post(to, '/api/open', { handoff: true }, 1500).then(async answer => (await answer.json()) as { url?: unknown; endsAt?: unknown }).catch((): { url?: unknown; endsAt?: unknown } => ({}))
  // No link, or the answer with it was lost: whatever link the new board made goes, so a window opens now.
  if (typeof url !== 'string' || !MOVED_LINK.test(url) || typeof endsAt !== 'number') return drop('')
  const endsHere = performance.now() + endsAt - Date.now()
  const leftOf = (): number => Math.ceil(endsHere - performance.now())
  const code = new URL(url).pathname.slice('/open/'.length)
  const published = await post(from.url, '/api/moved-to', { sealed: sealLink(from.linkKey, url), endsAt }, 1500).catch(() => null)
  await published?.arrayBuffer().catch(() => undefined)
  // The old board refused the link: open a window now. If its answer was lost, the tab may still have the link, so wait.
  if (published !== null && !published.ok) return drop(code)
  // The new board answers once a tab has loaded the link or the link has ended. Asked again when an answer is lost, for as
  // long as the link lasts: until then the old board may still give it to a tab, and a window would be a second one.
  for (let left = leftOf(); left > 0; left = leftOf()) {
    const isLoaded = await post(to, '/api/open', { waitHandoff: code }, left + 2000).then(isRedeemed).catch(() => null)
    if (isLoaded !== null) return isLoaded
    await new Promise(done => setTimeout(done, 250))
  }
  // No answer came: the new board settles it, and either the tab is the window or the link is gone.
  return drop(code)
}

const openBoard = async (mayLaunch: boolean): Promise<OpenResult> => {
  const failure: ServeFailure = {}
  const server = await ensureServer(failure, mayLaunch)
  if (server === null) return { kind: 'refused', server: null, note: serveFailureNote(failure), isBusy: false }
  if (mayLaunch && server.movedFrom !== undefined && await handOffPage(server.movedFrom, server.url)) return { kind: 'opened', server }
  // The link comes first, so every outcome below has a way in, or says why not.
  const link = await requestOpenLink(server.url)
  if (link.kind === 'busy') return { kind: 'refused', server, note: s.serveBusy, isBusy: link.isBoardBusy }
  if (link.kind === 'unsupported') {
    // A page from before one-use links is kept, never restarted: a reply may be on its way.
    // An unknown launch is not called opened: no window is known, and there is no link to print.
    if (mayLaunch && (await launchOlderPage(server.url)) === 'started') return { kind: 'opened', server }
    return { kind: 'refused', server, note: s.serveKeptNoLink, isBusy: false }
  }
  if (!mayLaunch) return { kind: 'link', server, url: link.url, hint: 'plain' }
  // An open page: no second window, it is brought forward, and the link is there in case it is not
  // the person's.
  const page = await openPageState(server)
  if (page === 'open') {
    await bringForward(server.url)
    return { kind: 'link', server, url: link.url, hint: 'already' }
  }
  const launch = await launchThroughBoard(server.url, page === 'none')
  if (launch === 'busy' || launch === 'nolink') return { kind: 'refused', server, note: s.serveBusy, isBusy: launch === 'busy' }
  if (launch === 'redeemed') return { kind: 'opened', server }
  if (launch === 'launched') return { kind: 'link', server, url: link.url, hint: 'launched' }
  if (page === 'unkeyed') return { kind: 'link', server, url: link.url, hint: 'already' }
  // A board a test started opens no window, so there is no browser to name.
  return { kind: 'link', server, url: link.url, hint: isNoWindowHere() ? 'plain' : 'none' }
}

// Brings the board's open window forward, on Windows only (#2141): macOS and Linux print the
// already-open link and start no window. The board hands its pages a fresh mark for their title,
// and a PowerShell run (hooks/board-dock.ts, frontWindowScript) restores the window that holds it.
// Whether a window came forward or not, the run prints the same line with its link. A test process
// runs no PowerShell: AGENT_BOARD_TEST_FRONT names the program that stands in for it, if any.
const FRONT_WAIT_MS = 3000
const bringForward = async (address: string): Promise<void> => {
  if (process.platform !== 'win32') return
  const isTest = Boolean(process.env.AGENT_BOARD_TEST_PID)
  const standIn = isTest ? process.env.AGENT_BOARD_TEST_FRONT : undefined
  if (isTest && !standIn) return
  let mark: unknown
  try {
    const answer = await fetch(`http://127.0.0.1:${new URL(address).port}/api/front`, {
      method: 'POST',
      headers: { 'x-board-token': tokenOf(address), 'content-type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(3000),
    })
    // A board from before #2141 has no such route: nothing is brought forward.
    if (answer.ok) mark = ((await answer.json()) as { mark?: unknown }).mark
    else await answer.arrayBuffer()
  } catch { return }
  // A page between two requests puts the mark up with its next one, so the lookup waits for it
  // (FRONT_WAIT_MS); one that never does (frozen, asleep) leaves the link as the way in.
  if (typeof mark !== 'string' || !/^[0-9a-f]{12}$/.test(mark)) return
  const shown = mark
  const limitMs = isTest && Number(process.env.AGENT_BOARD_FRONT_MS) > 0 ? Number(process.env.AGENT_BOARD_FRONT_MS) : FRONT_WAIT_MS + 4000
  await new Promise<void>(done => {
    try {
      const child = standIn
        ? startOwnAsync(standIn, [shown], { stdio: 'ignore', windowsHide: true })
        : startHelper(system32('WindowsPowerShell\\v1.0\\powershell.exe'), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(frontWindowScript(shown, FRONT_WAIT_MS), 'utf16le').toString('base64')], { stdio: 'ignore', windowsHide: true })
      // A run that finds no window, fails or is stopped at the limit leaves the link as the way in.
      watchStartLaunch(child, () => done(), { timers: realTimers, limitMs })
    } catch {
      done()
    }
  })
}

const sshHintOf = (url: string): string => s.serveSshHint(pagePortOf(url), sshTargetOf(process.env, s.serveSshYours), url)

// The note beside a link: over SSH how to forward the port, else what happened to the window.
const linkNote = (url: string, hint: LinkHint): string =>
  isSshHere() ? sshHintOf(url)
    : hint === 'already' ? s.boardPageAlreadyOpenLink(url)
      : hint === 'launched' ? s.boardPageLaunchedLink(url)
        : hint === 'none' ? s.serveBrowserNone(url)
          : s.boardPageLink(url)

// The first line on a terminal (#2141), before the board is started or reached, so a cold start is
// not silent. Only where a window may open; an agent's tool, a pipe or a log keeps one bare line.
const sayOpening = (): void => {
  if (mayLaunchHere() && process.stdout.isTTY === true) process.stdout.write(`${s.boardPageOpening}\n`)
}

// Prints the board, then the address of its page, started in the background if no page of this
// copy is running yet (and opened in the browser then, unless --no-open). It returns at once, so
// an agent's command tool is not left waiting on the server.
// Why a running board was kept: a reply on its way, or this run could not read its own script to compare builds.
const keptNote = (): string => built() === '' ? s.serveKeptUnreadable : s.serveKept

const serveBoard = async (): Promise<void> => {
  const requestedIdle = idleMs()
  // A --stale-ms that is not a positive number stops here with INVALID_STALE_MS, before any page starts.
  staleTimeoutMs()
  // `--serve` is what older command files and scripts still run: it opens the page like the plain
  // command and prints no text board before the address (#868). `--quiet-board` is now a no-op.
  sayOpening()
  const opened = await openBoard(mayLaunchHere())
  const actualIdle = opened.server?.idleMs
  // A running page that keeps another idle limit says so; one with no limit says nothing (#2144).
  const idleNote = actualIdle !== undefined && actualIdle > 0 && actualIdle !== requestedIdle ? `${s.serveIdleTimed(actualIdle / 60_000)}\n` : ''
  const prefix = `\n${opened.server?.isKept === true ? `${keptNote()}\n` : ''}${idleNote}`
  if (opened.kind === 'refused') {
    // A script that checks the exit status must not read success (#1292).
    process.exitCode = 1
    process.stdout.write(`\n${idleNote}${opened.note}\n`)
  } else if (opened.kind === 'opened') {
    process.stdout.write(`${prefix}${s.boardPageWindowOpened}\n`)
  } else {
    // The address stays the last line an agent shows; the note about it goes to stderr.
    process.stdout.write(`${prefix}${s.serveAt(opened.url)}\n`)
    const note = linkNote(opened.url, opened.hint)
    if (note !== s.boardPageLink(opened.url)) process.stderr.write(`${note}\n`)
  }
  // The phone's address does not depend on a local link: an older page still hands it over. A busy
  // board hands out nothing, so the person runs the command again in a moment.
  if (hasFlag('--lan') && opened.server !== null && !(opened.kind === 'refused' && opened.isBusy)) await showLan(opened.server.url)
}

// The terminal board's `o`: one line, so no two addresses run together on its screen.
const openPage = async (): Promise<{ note: string; isOpen: boolean }> => {
  const opened = await openBoard(mayLaunchHere())
  if (opened.kind === 'refused') {
    process.exitCode = 1
    return { note: opened.note, isOpen: false }
  }
  if (opened.kind === 'opened') return { note: s.boardPageWindowOpened, isOpen: true }
  return { note: linkNote(opened.url, opened.hint), isOpen: opened.hint === 'already' || opened.hint === 'launched' }
}

const openPageSurface = async (): Promise<void> => {
  sayOpening()
  const opened = await openBoard(mayLaunchHere())
  // A window on a kept page shows that page, not this copy's: say so, as --serve does. A run that cannot read its own
  // script says so on every way in (#2141, row 31); a board reused without its address record (#1304) is not called
  // kept on a link, as before.
  const kept = opened.kind !== 'refused' && opened.server.isKept ? `${keptNote()}\n` : ''
  const keptOnLink = built() === '' ? kept : ''
  if (opened.kind === 'refused') {
    process.exitCode = 1
    process.stdout.write(`${opened.note}\n`)
  } else if (opened.kind === 'opened') {
    process.stdout.write(`${kept}${s.boardPageWindowOpened}\n`)
  } else if (isSshHere()) {
    // Over SSH the address is on the remote computer: how to forward its port comes first, so the
    // address stays the last line an agent shows (#1283).
    process.stdout.write(`${keptOnLink}${sshHintOf(opened.url)}\n${opened.url}\n`)
  } else {
    process.stdout.write(`${keptOnLink}${linkNote(opened.url, opened.hint)}\n`)
  }
  // `--lan` without `--serve`: the phone's address follows, whatever happened here (#868), unless
  // the board said busy.
  if (hasFlag('--lan') && opened.server !== null && !(opened.kind === 'refused' && opened.isBusy)) await showLan(opened.server.url)
}

// The page of the board a remove takes away, asked to close as `agent-board stop` asks (#2146). It only reads: no folder is
// made, and a record that is not one plain file of this account's, bound to this progress file and at most 16 KiB, is left
// alone. The token goes only to 127.0.0.1 at the record's port, never through a redirect: the close is letGo's, without
// following one, since the board that wrote the record may be gone. A page that agrees has its record removed by `forget` if it
// left it, as letGo does.
// 'stays': a page that says no (409 while it sends a reply) or takes the request and says nothing. 'none': no page of ours
// there, as `stays` judges it: a number a restarted computer gave to another program holds nothing back.
// The wait is longer than the two seconds some Windows computers take to refuse a closed port, which would read as silence.
// `data`: the folder a removal clears. Only a page that says it runs this board from that folder is asked: another program can
// have the port after a restart, and a second installation can serve the same progress file from a folder of its own. A page
// of 0.25.1 or older does not name its folder, so it stays open. A page that takes the question and says nothing stays too.
const askPageToClose = async (progress: string, data?: string): Promise<{ state: 'none' | 'stays' } | { state: 'agreed'; pid: number; forget: () => void }> => {
  try {
    const file = join(runtimeAddressFolder(), addressFileName(board(progress)))
    const found = lstatSync(file)
    if (!found.isFile() || found.isSymbolicLink() || found.nlink !== 1 || found.size > 16_384) return { state: 'none' }
    const running = readRunning(file, progress)
    if (running === null || !isRunning(running.pid)) return { state: 'none' }
    if (data !== undefined) {
      const folder = (name: string): string => { try { return nodeFs.realpathSync.native(name) } catch { return board(name) } }
      const page = await ping(running, 5000)
      if (page === 'silent') return { state: 'stays' }
      if (page === null || typeof page.path !== 'string' || board(page.path) !== board(progress)) return { state: 'none' }
      if (typeof page.dataDirectory !== 'string' || folder(page.dataDirectory) !== folder(data)) return { state: 'none' }
    }
    try {
      const answer = await fetch(`http://127.0.0.1:${running.port}/api/close`, { method: 'POST', headers: { 'x-board-token': tokenOf(running.url), 'content-type': 'application/json' }, body: '{}', redirect: 'error', signal: AbortSignal.timeout(5000) })
      if (!answer.ok) return { state: answer.status === 409 ? 'stays' : 'none' }
      return { state: 'agreed', pid: running.pid, forget: () => unlinkIf(file, () => readRunning(file, progress)?.pid === running.pid) }
    } catch (error) {
      return { state: error instanceof Error && error.name === 'TimeoutError' ? 'stays' : 'none' }
    }
  } catch { return { state: 'none' } }
}

// `remove --apply` and the installed helper's `--remove --apply` close the page before the board script goes, since no command
// can stop it afterwards. The page answers before it closes, so it counts as closed once its process has ended; an ended one
// that no parent has reaped (a container whose first process reaps nothing) still takes signal 0, and Linux names its state.
// Its record stays until then, so the stop command still finds a page that agreed and did not end.
const closeRemovedPage = async (progress: string, data: string): Promise<boolean> => {
  const asked = await askPageToClose(progress, data)
  if (asked.state !== 'agreed') return asked.state === 'none'
  const hasEnded = (): boolean => {
    if (!isRunning(asked.pid)) return true
    try { const stat = readFileSync(`/proc/${asked.pid}/stat`, 'utf8'); return /^[ZX]/.test(stat.slice(stat.lastIndexOf(')') + 2)) } catch { return false }
  }
  for (const until = Date.now() + 5000; !hasEnded(); await new Promise(done => setTimeout(done, 100))) if (Date.now() > until) return false
  asked.forget()
  return true
}

// The remove hands the stop to a child of its own, so the stop's checks never hold the remove's reply past the plugin's
// limit (#2146). The child gets this script on its input: the board script is gone, and the plugin's staged copy goes when
// this worker ends. A child that cannot start, or that did not take the script in time, stops nothing, as before. The child
// runs in the temp folder, not beside progress.md: on Windows a process holds its working folder, and the person may
// delete the project folder right after the remove. It gets no NODE_OPTIONS: Node looks for a preload named there by a
// relative path or a package name in the working folder, so in the temp folder a preload of the worker's own folder is not
// found and the child ends before it stops anything (#2414), and a file of that name that anyone who can write the temp
// folder put there would run as the person (#2417). The script imports only node: modules, so the child needs no option.
const handOffStop = async (code: string, progress: string): Promise<void> => {
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => (process.platform === 'win32' ? key.toUpperCase() : key) !== 'NODE_OPTIONS'))
    const child = startHelper(process.execPath, ['--input-type=module', '-', '--progress-file', progress, '--stop-removed-page'], { cwd: tmpdir(), env, detached: true, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true })
    child.on('error', () => undefined)
    const input = child.stdin
    if (input !== null) {
      input.on('error', () => undefined)
      await new Promise<void>(done => {
        const timer = setTimeout(() => { input.destroy(); done() }, 3000)
        input.end(code, () => { clearTimeout(timer); done() })
      })
    }
    child.unref()
  } catch {}
}

const stopBoard = async (): Promise<void> => {
  const found = await runningPage(false, false, undefined, true)
  if (found === null) {
    process.stdout.write(`${s.serveNoneRunning}\n`)
    return
  }
  if (await letGo(found.page, serveFile())) {
    process.stdout.write(`${s.serveStopped}\n`)
  } else if (!isRunning(found.page.pid)) {
    // The page answered and then exited by itself before the close request reached it, so
    // there is nothing left to stop (#2470).
    unlinkIf(serveFile(), () => readRunning(serveFile())?.pid === found.page.pid)
    process.stdout.write(`${s.serveStopped}\n`)
  } else {
    process.stdout.write(`${s.serveNotStopped}\n`)
    process.exitCode = 1
  }
}


// The home folder, or none when the computer does not say: a failure must not raise another.
const homeOrNone = (): string => {
  try {
    return homedir()
  } catch {
    return ''
  }
}

// The board for a chat app. Nothing is served, opened or written. Whatever goes wrong, the reply
// is one plain line, never a stack trace (it names folders and is sent as it is): a file it
// cannot read says which and why, anything else says what it can, and both go through the same
// hiding as the board.
const chat = (): void => {
  const isWin = process.platform === 'win32'
  try {
    const now = Date.now()
    const home = homeOrNone()
    // A reply is hidden whole, before its question is picked and cut to length.
    const source = read(path)
    const updates = pending(text => redact(text, home, isWin))
    process.stdout.write(chatText(view(source, now), updates, doneToday(journalToday(now), now, s), s, home, isWin, CHAT_MAX, now, queuedMessaging()))
  } catch (error) {
    process.exitCode = 1
    const code = (error as { code?: unknown } | null)?.code
    const reason = typeof code === 'string' ? code : error instanceof Error ? error.message.split('\n')[0]?.slice(0, 160) || error.name : 'UNKNOWN'
    // Nothing here writes, so the board's own advice (files "may already have changed") is not told.
    const told = error instanceof BoardFileError ? error.isLocked ? s.boardLocked(plainFile(error.file)) : s.chatReadFailed(plainFile(error.file), plainReadReason(s, error.code)) : s.chatFailed(reason)
    process.stdout.write(`${redact(told, homeOrNone(), isWin)}\n`)
  }
}

const jsonFailureDocument = (error: unknown) => {
  const home = homeOrNone()
  const isWin = process.platform === 'win32'
  const code = (error as { code?: unknown } | null)?.code
  const reason = typeof code === 'string' ? code : error instanceof Error ? error.message.split('\n')[0] || error.name : 'UNKNOWN'
  const told = error instanceof BoardFileError ? error.isLocked ? s.boardLocked(plainFile(error.file)) : s.chatReadFailed(plainFile(error.file), plainReadReason(s, error.code)) : s.chatFailed(reason)
  return { schemaVersion: BOARD_JSON_SCHEMA, error: redact(clipped(plain(told), home, isWin), home, isWin) }
}
const jsonFailure = (error: unknown): void => {
  process.exitCode = 1
  process.stdout.write(`${JSON.stringify(jsonFailureDocument(error))}\n`)
}

// The one document for an agent's read: --json prints it and MCP's board_status returns it.
const boardJson = (days?: number, projectFilter?: string) => {
  // --mcp keeps running and --json does not: each read starts from what a new process would hold.
  lastSeen = {}
  lastStat = { stat: '', at: 0 }
  lastQuestions = emptyQuestions()
  droppedLogCache = null
  const now = Date.now()
  const home = homeOrNone()
  const isWin = process.platform === 'win32'
  const source = read(path)
  // After the view, whose page state says which turns are already settled.
  const current = view(source, now)
  const updates = pending(text => redact(text, home, isWin))
  const board = RELEASED.reduce((held, release) => {
    const next = release.version.split('.').map(Number)
    const previous = held.split('.').map(Number)
    for (let index = 0; index < 3; index += 1) {
      if ((next[index] ?? 0) !== (previous[index] ?? 0)) return (next[index] ?? 0) > (previous[index] ?? 0) ? release.version : held
    }
    return held
  }, '0.0.0')
  const packageVersion = process.env.AGENT_BOARD_PACKAGE_VERSION ?? ''
  const group = {
    now, repoOf: repoLookup(worktreeRepoName),
    versions: { board, package: /^\d+\.\d+\.\d+$/.test(packageVersion) ? packageVersion : null },
    unreadable: current.unreadable ?? [],
  }
  let finished: FinishedTask[] | undefined
  if (days !== undefined) {
    const journalTexts: string[] = []
    const archiveTexts: string[] = []
    const stem = path.replace(/\.md$/i, '')
    const fromTime = now - (days - 1) * 24 * 60 * 60 * 1000
    const months = new Set<string>()
    for (let t = fromTime; t <= now; t += 24 * 60 * 60 * 1000) {
      months.add(localDay(t).slice(0, 7))
    }
    months.add(localDay(now).slice(0, 7))

    const isThere = (file: string): boolean => {
      try { return statSync(file).isFile() } catch { return false }
    }

    const archivesDir = join(dirname(path), OLD_MONTHS_FOLDER)
    for (const m of months) {
      const jBase = `${stem}-journal-${m}.md`
      for (const f of monthParts(jBase, isThere)) {
        const t = read(f)
        if (t) journalTexts.push(t)
      }
      const jArchive = join(archivesDir, `${basename(stem)}-journal-${m}.md`)
      for (const f of monthParts(jArchive, isThere)) {
        const t = read(f)
        if (t) journalTexts.push(t)
      }

      const aBase = `${stem}-archive-${m}.md`
      for (const f of monthParts(aBase, isThere)) {
        const t = read(f)
        if (t) archiveTexts.push(t)
      }
      const aArchive = join(archivesDir, `${basename(stem)}-archive-${m}.md`)
      for (const f of monthParts(aArchive, isThere)) {
        const t = read(f)
        if (t) archiveTexts.push(t)
      }
    }
    finished = collectFinished(source, journalTexts, archiveTexts, days, now, projectFilter, home, isWin, { staleMs: staleTimeoutMs(), gone: goneBlocksOf(parseProgress(source)), seen: lastSeen })
  }
  return boardDocument(current, updates, doneToday(journalToday(now), now, s), s, home, isWin, now, group, finished, queuedMessaging())
}
const json = (): void => {
  try {
    const days = hasFlag('--days') ? Number(flag('--days') ?? '7') : undefined
    const project = flag('--project')
    process.stdout.write(`${JSON.stringify(boardJson(days, project))}\n`)
  } catch (error) { jsonFailure(error) }
}

const runWatchTerminal = async (): Promise<void> => {
  // Over SSH the page runs on this computer and the person sits at another: the hint names the
  // forward and the key. It stays on screen as long as the board runs, so it holds no link that
  // would be used up or expire meanwhile; each `o` makes a fresh one (#1650).
  let sshHint = ''
  if (isSshHere()) {
    const failure: ServeFailure = {}
    const server = await ensureServer(failure)
    sshHint = plain(server !== null ? s.serveSshForwardKey(server.port, sshTargetOf(process.env, s.serveSshYours)) : serveFailureNote(failure))
  }
  let state: BoardState = { ...emptyBoardState, seen: {}, isIdleOpen: hasFlag('--all') }
  // What is on the screen now: a redraw that would show the same writes nothing.
  let drawn: string | null = null
  const paintScreen = (text: string, focus: readonly [number, number] | null = null): void => {
    const under = sshHint === '' ? [] : ['', mutedLine(sshHint, options())]
    // One column less than the window has: a two-column character that does not fit at the end of a row goes to the next one.
    const underRows = sshHint === '' ? 0 : 1 + Math.ceil(displayColumns(sshHint, true) / ((process.stdout.columns || 80) - 1))
    const out = frame(drawn, text, process.stdout.rows || 0, focus, under, underRows)
    drawn = text
    if (out !== null) process.stdout.write(out)
  }
  const draw = (): void => {
    try {
      const shown = freshView()
      const turns = pending()
      state = pinned(state, boardWatchItems(shown, turns, state, s, queuedMessaging(), routes))
      // The window follows the selected line, so a key never acts on a line off the screen.
      const { screen, focus } = boardLayout(shown, turns, state, s, { ...options(), agents: agentsHere(shown, turns) })
      paintScreen(screen, focus)
      // An answer this read settled shows at once (#2431); the next read finds nothing to settle.
      void settleOnRead(shown).then(changed => { if (changed) draw() })
    } catch (error) {
      paintScreen(`${failureNote(error)}\n`)
    }
  }
  const quit = (): void => {
    if (typeof process.stdin.setRawMode === 'function') process.stdin.setRawMode(false)
    process.exit(process.exitCode ?? 0)
  }
  if (typeof process.stdin.setRawMode === 'function') process.stdin.setRawMode(true)
  process.stdin.setEncoding('utf8')
  process.stdout.write(SCREEN_ENTER)
  process.on('exit', () => process.stdout.write(SCREEN_LEAVE))
  for (const signal of ['SIGTERM', 'SIGHUP'] as const) process.on(signal, () => process.exit(process.exitCode ?? 0))
  // A new size redraws everything: the old lines are where the terminal put them.
  process.stdout.on('resize', () => {
    drawn = null
    draw()
  })
  const send = (action: Send): void => {
    void sendAnswer(action).then(({ note, tone }) => {
      state = { ...state, note, tone, result: state.result === undefined ? undefined : { ...state.result, revision: null } }
      void refreshRoutes().finally(draw)
    })
  }
  process.stdin.on('data', (chunk: string) => {
    try {
      for (const key of keysIn(chunk)) {
        if (key === 'q' || key === '\u0003') quit()
        const pressed = press(state, key)
        state = pressed.state
        if (pressed.isQuit) quit()
        if (pressed.isHtml) {
          void openPage().then(({ note, isOpen }) => {
            state = { ...state, note, tone: isOpen ? 'done' : 'alert', result: undefined }
            draw()
          }).catch(error => {
            state = { ...state, note: failureNote(error), tone: 'alert', result: undefined }
            draw()
          })
        }
        if (pressed.send !== undefined) {
          send(pressed.send)
          break
        }
        if (pressed.isWrite) break
      }
      draw()
    } catch (error) {
      state = { ...state, note: failureNote(error), tone: 'alert' }
      draw()
    }
  })
  draw()
  setInterval(() => {
    draw()
    // Whether a key answers into a session or copies follows the page's own connections.
    void refreshRoutes().then(isChanged => { if (isChanged) draw() })
  }, 2000)
  void refreshRoutes().then(isChanged => { if (isChanged) draw() })
}

const samePathKey = (a: string, b: string): boolean =>
  process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b)

const hasLiveStoreLock = (root: string): boolean => {
  try {
    const pid = readFileSync(join(root, 'server.lock'), 'utf8').trim()
    return /^[1-9][0-9]*$/.test(pid) && isRunning(Number(pid))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    return true
  }
}

const runningStoreServer = async (root: string): Promise<string | null> => {
  if (!hasLiveStoreLock(root)) return null
  const name = addressFileName(board(path))
  const runtime = process.env.XDG_RUNTIME_DIR
  let folder: string
  try {
    folder = process.platform === 'win32'
      ? unprotectedRuntimeFolder(runtime ? join(runtime, 'agent-board') : join(homedir(), '.cache', 'agent-board'))
      : (runtime && isOwnFolder(runtime) ? runtime : join(homedir(), '.cache', 'agent-board'))
  } catch {
    return null
  }
  const running = readRunning(join(folder, name))
  if (running === null) return null
  const answer = await ping(running, 1000)
  if (answer === null || answer === 'silent' || typeof answer.messagesDirectory !== 'string') return null
  return samePathKey(answer.messagesDirectory, root) ? running.url : null
}

const checkMessageDirSafe = (root: string): void => {
  try {
    const info = lstatSync(root)
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('UNSAFE_MESSAGE_DIRECTORY')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

const ensurePrivateMessageFolder = (root: string): void => {
  checkMessageDirSafe(root)
  const isDefault = flag('--messages-dir') === undefined
  const isCreated = mkdirSync(root, { recursive: true, mode: 0o700 }) !== undefined
  try {
    const info = lstatSync(root)
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('UNSAFE_MESSAGE_DIRECTORY')
    if (process.platform === 'win32' && (isCreated || isDefault)) {
      try {
        privateFolder(root, !isCreated)
      } catch (error) {
        throw new Error(isTimeout(error) ? 'ACL_CHECK_TIMEOUT' : 'MESSAGE_STORE_ACL', { cause: error })
      }
    }
  } catch (error) {
    if (isDefault && isCreated) try { rmdirSync(root) } catch {}
    throw error
  }
}

const readMessageState = (root: string, now: number): MessageState => {
  checkMessageDirSafe(root)
  const file = join(root, 'messages.json')
  const found = readSettings(file)
  if (found.kind === 'missing') return { messages: [], mailboxes: [] }
  if (found.kind !== 'ok') throw new Error('UNSAFE_MESSAGE_FILE')
  return expireMailboxes(parseMessageStore(found.text, now), now)
}

const replaceMessageFile = (from: string, to: string): void => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(from, to)
      return
    } catch (error) {
      const code = String((error as NodeJS.ErrnoException | null)?.code ?? '')
      if (attempt >= 4 || !['EPERM', 'EBUSY', 'EAGAIN'].includes(code)) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1))
    }
  }
}

const writeMessageState = (root: string, changed: MessageState, now: number, claim: ReturnType<typeof claimMessageStore>): void => {
  const next = pruneMessages(changed, now)
  claim.check(root)
  const file = join(root, 'messages.json')
  const temp = `${file}.${process.pid}.tmp`
  try {
    try { unlinkSync(temp) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    writeFileSync(temp, JSON.stringify({ version: 2, ...storedMessageState(next) }), { mode: 0o600, flag: 'wx' })
    replaceMessageFile(temp, file)
  } finally {
    try { unlinkSync(temp) } catch {}
  }
}

type ConnectionMeta = { project: string; title: string; updated: number; folderDigest?: string }

const connectionMeta = (projects: readonly ProgressProject[]): Map<string, ConnectionMeta> => {
  const meta = new Map<string, ConnectionMeta>()
  for (const project of projects) {
    for (const task of project.tasks) {
      if (task.auto === null) continue
      const digest = task.auto.dir ? workspaceDigest(task.auto.dir) : undefined
      const entry: ConnectionMeta = {
        project: project.name || s.uncategorized,
        title: task.title || s.unnamed,
        updated: task.auto.updated,
        ...(digest ? { folderDigest: digest } : {}),
      }
      meta.set(address(task.auto.agent, task.auto.session), entry)
      if (task.auto.resume) meta.set(address(task.auto.agent, task.auto.resume), entry)
    }
  }
  return meta
}

const mergedConnections = (connections: readonly Connection[], mailboxes: readonly Connection[], meta: ReadonlyMap<string, ConnectionMeta>, now: number): Connection[] => {
  const byAddr = new Map<string, Connection>()
  for (const box of mailboxes) {
    if (box.expires <= now) continue
    const digest = box.folderDigest ?? meta.get(address(box.agent, box.session))?.folderDigest
    byAddr.set(address(box.agent, box.session), digest && !box.folderDigest ? { ...box, folderDigest: digest } : box)
  }
  for (const conn of connections) {
    if (conn.expires <= now) continue
    const prev = byAddr.get(address(conn.agent, conn.session))
    const digest = conn.folderDigest ?? prev?.folderDigest ?? meta.get(address(conn.agent, conn.session))?.folderDigest
    byAddr.set(address(conn.agent, conn.session), digest && !conn.folderDigest ? { ...conn, folderDigest: digest } : conn)
  }
  return [...byAddr.values()]
}

const targetCandidates = (connections: readonly Connection[], meta: ReadonlyMap<string, ConnectionMeta>, now: number): SendCandidate[] =>
  connections
    .filter(one => one.expires > now)
    .map(connection => {
      const info = meta.get(address(connection.agent, connection.session))
      return { connection, project: info?.project ?? '', title: info?.title ?? '', ...(info ? { updated: info.updated } : {}) }
    })

const savedRecipient = (saved: Message, meta: ReadonlyMap<string, ConnectionMeta>, now: number): SendCandidate | null => {
  const split = saved.to.indexOf(':')
  if (split < 1 || split >= saved.to.length - 1) return null
  const agent = saved.to.slice(0, split)
  const session = saved.to.slice(split + 1)
  const info = meta.get(saved.to)
  return {
    connection: {
      id: saved.target,
      agent,
      session,
      surface: saved.surface ?? 'CLI',
      turn: saved.turn,
      scope: 'mailbox',
      expires: now + 60_000,
      ...(info?.folderDigest ? { folderDigest: info.folderDigest } : {}),
    },
    project: info?.project ?? '',
    title: info?.title ?? '',
    ...(info ? { updated: info.updated } : {}),
  }
}

const fetchHubTargets = async (serverUrl: string): Promise<{ connections: Connection[]; mailboxes: Connection[] } | null> => {
  try {
    const res = await fetch(`http://127.0.0.1:${new URL(serverUrl).port}/api/messages/targets`, {
      method: 'POST',
      headers: { 'x-board-token': tokenOf(serverUrl), 'content-type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(3000),
    })
    if (!res.ok) return null
    const data = (await res.json()) as { connections?: unknown; mailboxes?: unknown }
    return {
      connections: Array.isArray(data.connections) ? (data.connections as Connection[]) : [],
      mailboxes: Array.isArray(data.mailboxes) ? (data.mailboxes as Connection[]) : [],
    }
  } catch {
    return null
  }
}

const peerSendFailureNote = (code: string): string =>
  code === 'HOP_LIMIT' ? s.cliSendHopLimit(HOP_LIMIT)
    : code === 'PEER_PAUSED' ? s.cliSendPaused
      : code === 'PAIR_BUDGET_EXHAUSTED' ? s.cliSendBudget
        : code === 'TARGET_BUSY' || code === 'PAIR_BUSY' ? s.messagesBusy
          : code === 'TEXT_REFUSED' ? s.messagesTextRefused
            : code === 'CONTESTED' ? s.messagesContested
              : code === 'WORKSPACE_MISMATCH' ? s.cliSendCrossProject
                : ['OFFLINE', 'STALE_TURN', 'WORKSPACE_UNKNOWN'].includes(code) ? s.cliSendOffline
                  : s.cliSendRefused(code)

type PostActionResult = { kind: 'ok' } | { kind: 'refused'; code: string } | { kind: 'uncertain' }

const postMessageAction = async (serverUrl: string, action: string, payload: Record<string, unknown>): Promise<PostActionResult> => {
  try {
    const res = await fetch(`http://127.0.0.1:${new URL(serverUrl).port}/api/messages/${action}`, {
      method: 'POST',
      headers: { 'x-board-token': tokenOf(serverUrl), 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5000),
    })
    if (res.ok) return { kind: 'ok' }
    const body = (await res.json().catch(() => ({}))) as { error?: unknown }
    return { kind: 'refused', code: typeof body.error === 'string' && body.error !== '' ? body.error : `HTTP_${res.status}` }
  } catch (error) {
    const cause = (error as { cause?: { code?: unknown }; code?: unknown } | null)
    const code = String(cause?.cause?.code ?? cause?.code ?? '')
    if (code === 'ECONNREFUSED') return { kind: 'refused', code: 'OFFLINE' }
    return { kind: 'uncertain' }
  }
}

const scrubCli = (text: string): string => redact(text, homeOrNone(), process.platform === 'win32')

const runCliSend = async (): Promise<void> => {
  if (hasFlag('--id') && flag('--id') === undefined) {
    process.stderr.write(`${s.boardUsage}\n`)
    process.exitCode = 1
    return
  }
  const { first: targetQuery, second: rawBody } = parsedCli.sendPair
  if (targetQuery === undefined || targetQuery.trim() === '' || rawBody === undefined || rawBody.trim() === '') {
    process.stderr.write(`${s.cliSendMissingTarget}\n`)
    process.exitCode = 1
    return
  }
  const rawId = flag('--id')
  let id: string
  try {
    id = rawId === undefined ? randomBytes(16).toString('hex') : messageId(rawId)
  } catch {
    process.stderr.write(`${s.boardUsage}\n`)
    process.exitCode = 1
    return
  }
  const now = Date.now()
  const root = messagesDirectory()
  const isCrossProject = hasFlag('--cross-project')
  const serverUrl = await runningStoreServer(root)
  const hubTargets = serverUrl === null ? null : await fetchHubTargets(serverUrl)
  const projects = parseProgress(read(path))
  const meta = connectionMeta(projects)
  let claim: ReturnType<typeof claimMessageStore> | undefined
  try {
    let state = readMessageState(root, now)
    if (serverUrl === null && existsSync(root)) {
      ensurePrivateMessageFolder(root)
      claim = claimMessageStore(root)
      state = readMessageState(root, now)
    }
    const liveConnections = hubTargets?.connections ?? []
    const liveMailboxes = hubTargets?.mailboxes ?? state.mailboxes ?? []
    const pool = mergedConnections(liveConnections, liveMailboxes, meta, now)
    // The hub cannot tell who runs this command, so a send from here is always unverified, whatever the environment holds (#1776).
    const senderDigest = (): string | undefined => workspaceDigest(process.cwd())
    const text = rawBody.trim()
    const sendViaHub = async (candidate: SendCandidate): Promise<void> => {
      const sent = await postMessageAction(serverUrl!, 'peer-send', {
        agent: candidate.connection.agent,
        session: candidate.connection.session,
        text,
        id,
        from: 'unverified',
        folderDigest: senderDigest() ?? '',
        ...(isCrossProject ? { crossProject: true } : {}),
      })
      if (sent.kind === 'uncertain') {
        process.stderr.write(`${s.cliSendUncertain(id)}\n`)
        process.exitCode = 1
        return
      }
      if (sent.kind === 'refused') {
        process.stderr.write(`${peerSendFailureNote(sent.code)}\n`)
        process.exitCode = 1
        return
      }
      process.stdout.write(`${s.cliSendSent(formatSendCandidate(candidate, now, s, scrubCli))}\n`)
    }
    const saved = rawId === undefined ? undefined : state.messages.find(one => one.id === id)
    if (saved !== undefined) {
      const candidate = savedRecipient(saved, meta, now)
      if (candidate === null || resolveSendTarget(targetQuery, [candidate], now, s).kind !== 'unique') throw new Error('ID_CONFLICT')
      if (serverUrl !== null) {
        await sendViaHub(candidate)
        return
      }
      if (hasLiveStoreLock(root)) throw new Error('MESSAGE_STORE_IN_USE')
      queueMessage(state, { id, target: saved.target, turn: saved.turn, text }, 'unverified', undefined, now)
      process.stdout.write(`${s.cliSendSent(formatSendCandidate(candidate, now, s, scrubCli))}\n`)
      return
    }
    if (rawId !== undefined && isForgotten(root, id, now)) {
      process.stderr.write(`${s.cliSendForgotten}\n`)
      process.exitCode = 1
      return
    }
    const resolution = resolveSendTarget(targetQuery, targetCandidates(pool, meta, now), now, s)
    if (resolution.kind === 'none') {
      process.stderr.write(`${s.cliSendOffline}\n`)
      process.exitCode = 1
      return
    }
    if (resolution.kind === 'ambiguous') {
      const lines = resolution.candidates.map(one => `  ${formatSendCandidate(one, now, s, scrubCli)}`)
      process.stderr.write(`${s.cliSendAmbiguous(targetQuery)}\n${lines.join('\n')}\n`)
      process.exitCode = 1
      return
    }
    const target = resolution.candidate.connection
    if (!isSameWorkspaceAllowed(senderDigest(), target.folderDigest, isCrossProject)) {
      process.stderr.write(`${s.cliSendCrossProject}\n`)
      process.exitCode = 1
      return
    }
    if (serverUrl !== null) {
      await sendViaHub(resolution.candidate)
      return
    }
    if (claim === undefined) {
      ensurePrivateMessageFolder(root)
      claim = claimMessageStore(root)
      state = readMessageState(root, now)
    }
    const existing = state.messages.find(one => one.id === id)
    if (existing && existing.to !== address(target.agent, target.session)) throw new Error('ID_CONFLICT')
    const liveTarget = (state.mailboxes ?? []).find(box => box.id === target.id && box.expires > now)
    if (!existing && !liveTarget) {
      process.stderr.write(`${s.cliSendOffline}\n`)
      process.exitCode = 1
      return
    }
    if (hasLiveStoreLock(root)) throw new Error('MESSAGE_STORE_IN_USE')
    const deliveryTarget: Connection = liveTarget ?? {
      id: existing!.target,
      agent: target.agent,
      session: target.session,
      surface: existing!.surface ?? 'CLI',
      turn: existing!.turn,
      scope: 'mailbox',
      expires: now + 60_000,
    }
    const queued = queueMessage(state, { id, target: existing?.target ?? deliveryTarget.id, turn: existing?.turn ?? deliveryTarget.turn, text }, 'unverified', deliveryTarget, now, 'local', randomBytes(16).toString('hex'))
    writeMessageState(root, queued.state, now, claim)
    process.stdout.write(`${s.cliSendSent(formatSendCandidate(resolution.candidate, now, s, scrubCli))}\n`)
  } catch (error) {
    const code = error instanceof Error ? error.message : 'UNKNOWN'
    process.stderr.write(`${peerSendFailureNote(code)}\n`)
    process.exitCode = 1
  } finally {
    try { claim?.release() } catch {}
  }
}

// The options that name a file, folder or project, and of those the ones the setup, removal and hook commands read themselves.
const PATH_FLAGS: readonly string[] = ['--codex-bin', '--codex-dir', '--cwd', '--data-dir', '--deepseek-dir', '--grok-dir', '--hermes-dir', '--home', '--messages-dir', '--openclaw-dir', '--opencode-dir', '--progress-file', '--project', '--ready-file']
const LOCAL_PATH_FLAGS: readonly string[] = ['--codex-bin', '--codex-dir', '--data-dir', '--deepseek-dir', '--grok-dir', '--hermes-dir', '--home', '--openclaw-dir', '--opencode-dir', '--progress-file']
const LOCAL_MODES: readonly string[] = ['--recover-hooks', '--codex-setup', '--codex-doctor', '--codex-version', '--codex-remove', '--remove', '--codex-trust', '--hermes-trust', '--codex-report', '--report', '--codex-event', '--agent-status', '--plan-event', '--mailbox']
const optionalDoctorFile = <T>(read: () => T): T | null => {
  try { return read() } catch (error) { if ((error as { code?: string }).code === 'ENOENT') return null; throw error }
}
const doctorLockContext = (test?: DoctorTest): LockRepairContext => {
  const owner = (pid: number) => {
    if (test?.('owner', String(pid)) === 'unknown') return 'unknown' as const
    try { process.kill(pid, 0); return 'alive' as const } catch (error) { return (error as { code?: string }).code === 'ESRCH' ? 'dead' as const : 'unknown' as const }
  }
  return { progress: path, now: Date.now(), words: s, owner, fs: {
    read: file => {
      const found = readSettings(file)
      if (found.kind === 'unsafe') throw new Error()
      return found.kind === 'ok' ? found.text : null
    },
    readLinked: file => {
      const found = readRegularFile(file)
      if (found.kind === 'unsafe') throw new Error()
      return found.kind === 'ok' ? found.text : null
    },
    mtime: file => optionalDoctorFile(() => {
      const stat = lstatSync(file)
      if (!stat.isFile()) throw new Error()
      return stat.mtimeMs
    }),
    list: dir => optionalDoctorFile(() => readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => entry.name)) ?? [],
  } }
}

// How long doctor waits for the open page's answer. The page answers at once when idle; a page that is starting, or
// busy with a save that waits for the shared lock, can take a second or two, mostly on Windows (#2453).
const DOCTOR_PING_MS = 2_000

const hasStuckSharedLock = (): boolean => {
  try {
    const state = lockState(doctorLockContext(), sharedLock(path))
    return state.exists && isSharedLockStuck(state.owner, state.ageMs)
  } catch { return false }
}

const doctor = async (): Promise<void> => {
  const home = resolve(flag('--home') ?? homedir())
  const data = settingsDataDir()
  const codex = resolve(flag('--codex-dir') ?? (process.env.CODEX_HOME || join(home, '.codex')))
  const isFix = hasFlag('--fix')
  const test = isFix && process.env.AGENT_BOARD_TEST_PID === String(process.ppid)
    ? (globalThis as { agentBoardDoctorTest?: DoctorTest }).agentBoardDoctorTest : undefined
  const lockContext = doctorLockContext(test)
  let connector: ConnectTransaction['state'] | undefined
  const setupArgs = ['--codex-doctor', '--home', home, '--data-dir', data, '--progress-file', path, '--json']
  for (const name of ['--codex-bin', '--codex-dir', '--grok-dir', '--hermes-dir', '--opencode-dir', '--openclaw-dir', '--deepseek-dir']) {
    const value = flag(name)
    if (value !== undefined) setupArgs.push(name, value)
  }
  let answering: Running | null = null
  const context: DoctorContext = { ...lockContext, home, data,
    claude: process.env.CLAUDE_CONFIG_DIR || join(home, '.claude'),
    connected: () => {
      if (!existsSync(home)) return []
      connector = new ConnectTransaction(home, undefined).state
      return connector.disabled ? [] : (connector.setup?.agents ?? []).filter(agent => agent.hook === 'configured').map(agent => agent.agent)
    },
    setup: async (agent, isConnector) => {
      let result: SetupInspection | undefined
      await runCodexLocal([...setupArgs, '--agent', agent], path, s, undefined, {
        output: () => { throw new Error() },
        inspectSetup: value => { result = value },
        connector: isConnector ? connector : undefined,
      })
      if (result === undefined) throw new Error()
      return result
    },
    trust: async () => {
      const file = join(codex, 'config.toml')
      try {
        if (!(await statAsync(file)).isFile()) throw new Error()
        return codexTrustFromToml(await readFileAsync(file, 'utf8'))
      } catch (error) {
        if ((error as { code?: string }).code === 'ENOENT') return false
        throw error
      }
    },
    versions: { script: boardVersion, launcher: process.env.AGENT_BOARD_PACKAGE_VERSION },
    hasClaude: () => {
      const claude = process.env.CLAUDE_CONFIG_DIR || join(home, '.claude')
      return hasBoardPlugin(claude) && !isBoardPluginDisabled(claude) && connector?.disabled !== true
    },
    // The rows of the page that answered doctor's ping, on loopback and with that page's own token. Nothing is sent to an AI.
    boardFacts: async () => {
      if (answering === null) return null
      const res = await fetch(`http://127.0.0.1:${answering.port}/api/agents`, { headers: { 'x-board-token': tokenOf(answering.url) }, redirect: 'error', signal: AbortSignal.timeout(DOCTOR_PING_MS) })
      if (!res.ok) return null
      const { rows } = await res.json() as { rows: { agent: string; facts?: AgentFacts }[] }
      return Object.fromEntries(rows.flatMap(row => row.facts === undefined ? [] : [[row.agent, row.facts]]))
    },
    server: async () => {
      const file = [join(runtimeAddressFolder(), addressFileName(board(path))), oldServeFile].find(file => optionalDoctorFile(() => lstatSync(file)) !== null)
      if (file === undefined) return { state: 'absent' }
      // A page that is stopping removes its address file; one gone since the look above is no page.
      const stamp = optionalDoctorFile(() => lstatSync(file))
      if (stamp === null) return { state: 'absent' }
      // Doctor only pings loopback and must do so without starting an ownership or ACL probe.
      if (!stamp.isFile() || stamp.isSymbolicLink() || stamp.nlink !== 1 || stamp.size > 16_384 || (process.getuid !== undefined && stamp.uid !== process.getuid())) return { state: 'unknown' }
      // readFileSync, not read: read() returns an empty text for a file that is gone (#2459).
      const text = optionalDoctorFile(() => readFileSync(file, 'utf8'))
      if (text === null) return { state: 'absent' }
      const running = parseRunning(text)
      if (running === null || new URL(running.url).port !== String(running.port)) return { state: 'unknown' }
      const answer = await ping(running, DOCTOR_PING_MS)
      if (answer === 'silent') {
        const owner = lockContext.owner(running.pid)
        return { state: owner === 'dead' ? 'gone' : owner === 'alive' ? 'busy' : 'unknown' }
      }
      if (answer === null || typeof answer.path !== 'string' || board(answer.path) !== board(path)) return { state: 'gone' }
      const version = typeof answer.version === 'string' ? answer.version : answer.built === built() ? boardVersion
        : RELEASED.find(entry => entry.board.some(hash => hash === answer.built))?.version
      // A page has named its version since 0.26.0 (#2238); one that names none was started by an earlier release, whose
      // ping carried the script's modified time where later ones carry its hash, so no release table can name it (#2453).
      if (version === undefined && answer.version === undefined) return { state: 'older' }
      answering = running
      return { state: 'running', version }
    },
  }
  if (isFix) {
    process.exitCode = await fixDoctor(context, hasFlag('--json'), text => process.stdout.write(text), test)
    return
  }
  const output = doctorOutput(await diagnose(context), s, hasFlag('--json'), context.now)
  process.stdout.write(output.text)
  process.exitCode = output.status
}
const run = async (): Promise<void> => {
  if (hasFlag('--doctor') || hasFlag('--fix')) {
    if (!hasFlag('--doctor') || parsedCli.unknown !== undefined || parsedCli.valueless.size > 0 || parsedCli.positionals.length > 0 || hasFlag('--apply')) {
      process.stderr.write(`${s.doctor.usage}\n`)
      process.exitCode = 2
    } else await doctor()
    return
  }
  const badFlag = parsedCli.unknown
  if (badFlag !== undefined) {
    process.stderr.write(`${s.boardUnknownFlag(badFlag)}\n`)
    process.exitCode = 2
    return
  }
  // A file, folder or project option followed by another option, or by nothing, at any of its places, has no value: the
  // board stops with its usage line. It never falls back to the default board or folder, which a command such as --tidy
  // would then rewrite (#1776 review). Setup, removal and hook commands read their own folders and name the missing value
  // in their own words when an option's first place has none (MISSING_ARGUMENT), so those cases are left to them, but
  // only when the command reaches them: --json, --mcp, --send, --status and --legacy-connect-request run first and
  // would read the default board (#1776 review).
  const isLocalMode = hasAnyFlag(LOCAL_MODES) && !isJsonBoard && !hasAnyFlag(['--mcp', '--send', '--status', '--legacy-connect-request'])
  if (PATH_FLAGS.some(name => parsedCli.valueless.has(name) && !(isLocalMode && LOCAL_PATH_FLAGS.includes(name) && parsedCli.firstValueless.has(name)))) {
    process.stderr.write(`${s.boardUsage}\n`)
    process.exitCode = 1
    return
  }
  if (hasAnyFlag(['--version', '-v'])) {
    process.stdout.write(`agent-board ${boardVersion}\n`)
    return
  }
  if (hasFlag('--days')) {
    const nextArg = flag('--days')
    if (nextArg !== undefined && (!/^\d+$/.test(nextArg) || Number(nextArg) < 1 || Number(nextArg) > 90)) {
      process.exitCode = 1
      process.stderr.write(`${s.boardUsage}\n`)
      return
    }
  }
  if (hasFlag('--id') && flag('--id') === undefined && !hasFlag('--mailbox')) {
    process.stderr.write(`${s.boardUsage}\n`)
    process.exitCode = 1
    return
  }
  // Setup and a report keep their own JSON; a board read wins over every other action flag.
  if (isJsonBoard) {
    await settleOnRead()
    json()
    return
  }
  if (hasFlag('--mcp')) {
    await runMcp({ directory: messagesDirectory(), cwd: process.cwd(), version: boardVersion, s, document: async () => {
      // Each call settles as --json does (#2431): the server stays up between reads.
      await settleOnRead()
      try { return boardJson() } catch (error) { return jsonFailureDocument(error) }
    } })
    return
  }
  if (hasFlag('--send')) {
    await runCliSend()
    return
  }
  if (hasFlag('--status')) {
    const safeSidecar = (file: string): string => {
      try {
        const text = readFileSync(file, 'utf8')
        return text.length > RETENTION.progressSoftBytes ? text.slice(0, RETENTION.progressSoftBytes) : text
      } catch {
        return ''
      }
    }
    const answeredText = safeSidecar(answeredPath(path))
    const questionsText = safeSidecar(questionsPath(path))
    // A turn waiting in the inbox counts on the page and the terminal: --status reads the
    // same inbox files, read-only and size-capped, so its line agrees (#1000). No session
    // log is read: a turn file alone names its question.
    let turns: PendingTurn[] = []
    try {
      const inboxDir = join(dirname(path), 'progress-inbox')
      const files = readdirSync(inboxDir)
        .filter(name => isInboxFile(name))
        .map(name => {
          try {
            const text = readFileSync(join(inboxDir, name), 'utf8')
            return { name, body: text.length > RETENTION.progressSoftBytes ? text.slice(0, RETENTION.progressSoftBytes) : text, at: inboxTime(name) ?? Date.now() }
          } catch {
            return null
          }
        })
        .filter((file): file is { name: string; body: string; at: number } => file !== null)
      turns = peekInbox(files, () => '', undefined, s)
    } catch {
      turns = []
    }
    // A session whose agent is gone leaves the waiting count too (#1092): the
    // status line reads the same gone set as the board read.
    const statusText = read(path)
    process.stdout.write(`${boardStatus(statusText, Date.now(), s, staleTimeoutMs(), answeredText, questionsText, turns, queuedMessaging(), goneBlocksOf(parseProgress(statusText)))}\n`)
    return
  }
  const request = flag('--legacy-connect-request')
  if (request !== undefined) {
    const trusted = (globalThis as { AGENT_BOARD_WORKER_SOURCE?: string }).AGENT_BOARD_WORKER_SOURCE
    const source = trusted ?? readFileSync(process.argv[1]!, 'utf8')
    const bundle = source.replace(/^globalThis\.AGENT_BOARD = [^\n]*\n/, '')
    // /progress connect is the person's own command: it may read Codex's hooks, as the board's server may.
    permitStarts()
    const asked = JSON.parse(request) as { mode?: unknown; progress?: unknown } | null
    const progressFile = asked?.mode === 'remove' && typeof asked.progress === 'string' && isAbsolute(asked.progress) ? asked.progress : undefined
    const boardFile = progressFile === undefined ? '' : join(dirname(progressFile), 'agent-board.mjs')
    const hadBoard = boardFile !== '' && existsSync(boardFile)
    let done: Awaited<ReturnType<typeof legacyConnect>>
    try {
      done = await legacyConnect(asked, bundle)
    } finally {
      // A remove that took the board script stops the page it served, as setup --remove does (#2146), also when a later write of it
      // failed: the next remove finds no script to stop a page for (#2418). The child looks for the page's address record itself,
      // so no read of the address folder can hold this reply.
      if (hadBoard && progressFile !== undefined && isGone(boardFile)) await handOffStop(source, progressFile)
    }
    process.stdout.write(`${JSON.stringify(done)}\n`)
    return
  }
  if (hasFlag('--stop-removed-page')) {
    // A child of the connector's remove runs this after the remove has replied: on Windows the read of the address record
    // checks the account and the access list, which can take longer than the plugin gives the remove. A page that says no
    // keeps running.
    const asked = await askPageToClose(path)
    if (asked.state === 'agreed') asked.forget()
    return
  }
  if (await runCodexLocal(args, path, s, undefined, undefined, closeRemovedPage)) return
  if (hasAnyFlag(['--help', '-h']) && !hasFlag('--chat')) {
    process.stdout.write(parsedCli.positionals.includes('all') ? `${s.boardUsageAll}\n` : `${s.boardUsage}\n`)
  } else if (parsedCli.positionals[0] === 'stop' || hasFlag('--stop')) {
    await stopBoard()
  } else if (hasFlag('--serve-child')) {
    dropServerMemoryEnv(process.env)
    serveChild()
  } else if (hasFlag('--chat')) {
    // Before the flags that serve, open or write: a chat reply never starts a page.
    chat()
  } else if (hasFlag('--tidy')) {
    if (!runBulkTidy()) process.stdout.write(`${tidy(false)}\n`)
  } else if (hasFlag('--serve')) {
    await serveBoard()
  } else if (hasFlag('--html')) {
    await openPageSurface()
  } else if (hasFlag('--print')) {
    // The explicit print retains the questions and journal the old chat view showed. Like every read on this computer, it
    // may settle an answer a turn ended without taking (#2431); it writes nothing else.
    await settleOnRead()
    const at = Date.now()
    process.stdout.write(boardText(view(undefined, at), pending(), s, { ...options(), isQuestionsOpen: true }, doneToday(journalToday(at), at, s)) + queueLine() + updateLine())
  } else if (flag('--keys') !== undefined) {
    await settleOnRead()
    let state = emptyBoardState
    await refreshRoutes()
    for (const key of (flag('--keys') ?? '').split(/\s+/).filter(one => one !== '')) {
      const pressed = press(pin(state), key)
      state = pressed.state
      if (pressed.isQuit) break
      if (pressed.send !== undefined) {
        const sent = await sendAnswer(pressed.send)
        state = { ...state, ...sent, result: state.result === undefined ? undefined : { ...state.result, revision: null } }
        await refreshRoutes()
      }
      if (pressed.isHtml) {
        try {
          const { note, isOpen } = await openPage()
          state = { ...state, note, tone: isOpen ? 'done' : 'alert' }
        } catch (error) { state = { ...state, note: failureNote(error), tone: 'alert' } }
      }
    }
    process.stdout.write(screen(pin(state)))
  } else if (hasFlag('--watch') && process.stdout.isTTY !== true) {
    // Into a pipe or a log: the board once, as plain text with no control codes (FORCE_COLOR
    // still paints it, for `| less -R`).
    await settleOnRead()
    try {
      process.stdout.write(boardText(view(), pending(), s, options()) + updateLine())
    } catch (error) {
      process.stdout.write(`${failureNote(error)}\n`)
    }
  } else if (hasFlag('--watch') && process.stdin.isTTY) {
    await runWatchTerminal()
  } else if (hasFlag('--watch')) {
    // A terminal to draw on with no keys to read (an agent's tool): it only redraws.
    let drawn: string | null = null
    const tick = () => {
      let text: string
      let shown: ReturnType<typeof view> | undefined
      try {
        shown = freshView()
        text = `${boardText(shown, pending(), s, options())}\n${s.boardWatching}\n`
      } catch (error) {
        text = `${failureNote(error)}\n`
      }
      const out = frame(drawn, text, process.stdout.rows || 0)
      drawn = text
      if (out !== null) process.stdout.write(out)
      // An answer this read settled shows at once (#2431); the next read finds nothing to settle.
      if (shown !== undefined) void settleOnRead(shown).then(changed => { if (changed) tick() })
    }
    process.stdout.write(SCREEN_ENTER)
    process.on('exit', () => process.stdout.write(SCREEN_LEAVE))
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => process.exit(process.exitCode ?? 0))
    tick()
    setInterval(tick, 2000)
  } else {
    // `--lan` is for a phone, which only the page serves, so it picks the page everywhere.
    const surface = hasFlag('--lan') ? 'page' : pickSurface({ env: process.env, isTty: Boolean(process.stdout.isTTY && process.stdin.isTTY), platform: process.platform })
    if (surface === 'page') {
      await openPageSurface()
    } else if (surface === 'terminal' && process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') {
      await runWatchTerminal()
    } else {
      await settleOnRead()
      process.stdout.write(boardText(view(), pending(), s, options()) + updateLine())
    }
  }
}

try {
  await run()
} catch (error) {
  if (isJsonBoard) {
    jsonFailure(error)
  } else if (hasFlag('--mcp')) {
    process.exitCode = 1
    process.stderr.write('MCP_START_FAILED\n')
  } else if (error instanceof RuntimeFolderTimeoutError) {
    process.exitCode = 1
    if (hasFlag('--serve-child')) serveChildError(`${s.serveRuntimeCheckTimeout}\n`)
    else process.stdout.write(`${s.serveRuntimeCheckTimeout}\n`)
  } else if (error instanceof RuntimeFolderError) {
    process.exitCode = 1
    const message = `${error instanceof RuntimeFolderDeniedError ? s.serveRuntimeDenied : s.serveRuntimePrivate}\n`
    if (hasFlag('--serve-child')) serveChildError(message)
    else process.stdout.write(message)
  } else if (flag('--legacy-connect-request') !== undefined && typeof (globalThis as { AGENT_BOARD_WORKER_SOURCE?: unknown }).AGENT_BOARD_WORKER_SOURCE === 'string') {
    // The verified worker wrapper bounds data-URL errors and owns stage cleanup.
    throw error
  } else if (hasAnyFlag(['--codex-event', '--agent-status', '--codex-report', '--report', '--plan-event'])) {
    // A plan mirror is a host's decision hook: it never fails the host, and says why on stderr only.
    process.exitCode = hasFlag('--plan-event') ? 0 : 1
    const raw = String((error as { code?: string })?.code ?? (error instanceof Error ? error.message : 'UNKNOWN'))
    const reason = /^[A-Z][A-Z0-9_]{0,63}$/.test(raw) ? raw : 'UNKNOWN'
    const isReport = hasAnyFlag(['--codex-report', '--report'])
    const step = (error as { step?: unknown })?.step
    // Whoever runs the report command reads why it was refused in plain words (#1274). The hook guard, which always gives
    // a deadline, reads the code from the brackets, so there it stays.
    const plain = !isReport || flag('--hook-deadline') !== undefined ? '' : reason === 'INVALID_STEP' && typeof step === 'string' ? s.reporterInvalidStep(step) : s.reporterBadInput(reason)
    // A plan mirror's stderr only feeds the hook log, so it always names its code (#962 review).
    process.stderr.write(`${plain !== '' ? plain : hasFlag('--plan-event') ? s.reporterFailed(reason) : reason === 'UNBOUND_REPORT' ? s.codexReportUnbound : reason === 'LOCK_DENIED' ? s.reporterLockDenied : reason === 'INCOMPLETE_PROGRESS_TAIL' ? s.tailRepairFailed : s.reporterFailed(reason)}\n`)
    if (isReport && reason === 'INVALID_STEP' && typeof step === 'string' && plain === '') {
      process.stderr.write(`AGENT_BOARD_DETAIL ${JSON.stringify(s.reporterInvalidStep(step))}\n`)
    }
  } else if (hasAnyFlag(['--codex-setup', '--codex-doctor', '--codex-version', '--codex-remove', '--remove', '--codex-trust', '--hermes-trust'])) {
    process.exitCode = 1
    const failure = setupFailure(error, flag('--agent') ?? 'codex', s)
    process.stderr.write(`${hasFlag('--json') ? JSON.stringify({ error: failure }) : failure.message}\n`)
  } else failureNote(error)
}
