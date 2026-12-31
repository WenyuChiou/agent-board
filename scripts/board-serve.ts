// The board's page for `agent-board.mjs --serve`: a server on 127.0.0.1 with a random token in
// its address (and, asked by `--serve --lan`, a second one on a local network address with a
// token of its own, for a phone), and the agents' commands a reply from the page starts. What the page shows and
// what a press does are worked out in hooks/serve.ts; the writes are the terminal board's own
// (board-cli.ts passes them in), so the page changes progress.md the way the pane does.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, statSync, unlinkSync, watch as fsWatch, writeSync } from 'node:fs'
import type { FSWatcher } from 'node:fs'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import type { GroupOptions } from '../hooks/serve'
import { homedir, networkInterfaces } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { deliveryTargets } from '../hooks/hook-messages'
import { placeOf } from '../hooks/board-dock'
import type { LaunchResult, Rect } from '../hooks/board-dock'
import { boardItems } from '../hooks/board'
import type { BoardAction, PendingTurn } from '../hooks/board'
import type { Strings } from '../hooks/i18n'
import { agentLabel } from '../hooks/strings'
import type { ReceiverRoutes } from '../hooks/messaging'
import { SURFACE_IDS, address, agentOf, isHostTurn, isRecordedRoute } from '../hooks/messaging'
import type { SendDecision } from '../hooks/messaging'
import { RECEIVER_ROUTES } from '../hooks/receiver-routes'
import { cardSendKey, cutNotes, doneSettle, handledOnly, isSame, itemOf, lanAddress, listModel, localHosts, MOVED_LINK, pageListModel, pagePolicy, replyText, requestProblem, routeText, sendKey, sendPlan, serveAction, serveModel, servePage, sessionState, shelfOf, tooLongNote, worktreeRepoName, sessionStates } from '../hooks/serve'
import type { AgentTarget, View } from '../hooks/view'
import { boardVersion } from '../hooks/board-version'
import { checkLiveResumeRecord, isFolder, runSendPlan } from './background-resume'
import { createMessaging, readTurnLog } from './board-messaging'
import type { DrawnCodexQuestion } from './codex-app-wait'
import { messageStatus, nextStatusDeadline } from '../hooks/message-status'
import { folderAt, watchBoard } from './board-watch'
import { IDLE_RETRY_MS, idleStep } from './board-idle'
import type { IdleWatch } from './board-idle'
import type { BoardWatch, WatchFn } from './board-watch'
import { startCodexReceiver } from './codex-receiver.mjs'
import { isDaemonsThread, startCodexAppReceiver } from './codex-app-receiver'
import { startOpenclawReceiver } from './openclaw-receiver'
import type { OpenclawSession } from './openclaw-receiver'
import type { CodexAppSession } from './codex-app-receiver'
import { setupAgents } from './setup-discovery.mjs'
import { repoLookup } from './repo-lookup'
import type { ProgressBinding } from '../hooks/messaging'
import { isBarStyle } from '../hooks/progress-bar'
import type { BarStyle } from '../hooks/progress-bar'
import { isSettingsLang } from '../hooks/board-settings'
import type { SettingsLang } from '../hooks/board-settings'
import type { SettingsAgentControl } from './settings-agents'
import { checkVersion, pendingUpdate } from './version-check'
import { isMendedByMessage } from '../hooks/agent-facts'
import { APPROVAL_DRAW_MS, APPROVAL_GRACE_MS, APPROVAL_KEY_MS, APPROVAL_MAX, APPROVAL_PAGE_MS, APPROVAL_PRESS_MS, APPROVAL_SECRET_MS, APPROVAL_WINDOW_MS, approvalOf, approvalPlace, approvalsOffFile, approvalsPayload, approvalsRefusedFile, approvalRefusalNote, approvalTitle, decisionOf, isAskingMode, journalStep, parseApprovalRefusal, pressProblem, readAsk, readPress, reasonTooLongNote } from '../hooks/approvals'
import type { Approval, ApprovalDecision, ApprovalRefusal, ApprovalRefusalReason } from '../hooks/approvals'

import type { LockRepair } from './doctor-fix'

export type ServeOptions = {
  allowResume?: boolean
  // The receivers' records in place of the built-in ones (the tests' stand-in, see board-cli.ts).
  routes?: readonly ReceiverRoutes[]
  messagesDirectory: string
  isDefaultMessagesDirectory?: boolean
  // The Codex receiver (#318): the Codex session ids the board knows, the Codex program to run (null: none found,
  // so nothing runs). A running turn is never steered (#1409). appSessions: the Codex desktop app conversations, for the
  // receiver that runs their next turn in the background once the app has let go of them (#557); none, no such receiver.
  // cliSessions: the Codex terminal sessions a background resume may reach, with the ended ones or without (#2037).
  // appHome: the Codex home `--codex-dir` named, where they were found, which those runs read too.
  // unloadMs: a shorter wait for a test's board. resumeTickMs: how often the receivers that resume a conversation look there.
  // Without them each receiver keeps its own.
  codex?: { threads: () => string[]; executable: string | null; unloadMs?: number; resumeTickMs?: number; clients?: () => Promise<unknown[]>; appSessions?: () => CodexAppSession[]; cliSessions?: (withEnded: boolean) => CodexAppSession[]; appHome?: string }
  // The OpenClaw terminal receiver (#2039): the sessions the board lists, the OpenClaw program by full path (none: no
  // receiver), the state folder its transcripts are in, and the one to hand its runs when the board was given one.
  openclaw?: { sessions: () => OpenclawSession[]; executable: string | null; home: string; stateDir?: string }
  reports?: (isFresh?: boolean) => ProgressBinding[]
  s: Strings
  port: number
  // What the server answers a second `--serve` with, so it can tell it is the same board.
  ping: Record<string, unknown>
  // `isPoll` only for the page's board request: it may answer from what the idle poll kept (#254).
  // Every press, send and session lookup reads the files fresh, so a kept copy never decides an action.
  view: (isPoll?: boolean) => View
  pending: (isFresh?: boolean) => PendingTurn[]
  // A tick or an archive, written the way the terminal board writes one: the line to show.
  act: (action: BoardAction) => string
  // Restores the last Archive or Confirm done press matching its offer token (#566).
  undo?: (token?: string) => { ok: boolean; note: string; retryUndo?: boolean }
  undoToken?: () => string | null
  dropUndo?: () => void
  // Every finished task to the archive now: the line to show.
  tidy: () => string
  // The rows a Done section shows, archived together under one Undo offer (#2499).
  archiveMany?: (actions: ReadonlyArray<Extract<BoardAction, { type: 'archive' }>>, refusals: ReadonlyArray<{ title: string; note: string }>) => { ok: boolean; note: string; canUndo?: true; undoToken?: string }
  // A bulk archive in two steps: a preview names the count, a confirm archives it.
  bulkTidy?: (request: { kind: 'preview'; selector: import('../hooks/tidy').TidySelector } | { kind: 'confirm'; token: string; preview: import('../hooks/tidy').TidyPreview } | { kind: 'cancel'; token: string }) => { ok: boolean; note: string; token?: string; preview?: import('../hooks/tidy').TidyPreview; count?: number }
  // The Clean up button: the sweep `--tidy` runs (agent blocks by age; hand-kept tasks only once the
  // move is on, #464), the line to show.
  clean: () => string
  // The progress bar's style (#1085): read from the board's settings file, and written there by
  // Settings so the pane and the terminal board show the same pick.
  barStyle?: () => BarStyle
  setBarStyle?: (style: BarStyle) => { result: 'ok' | 'invalid' | 'unsafe'; lockLeft?: string }
  language?: () => SettingsLang
  setLanguage?: (lang: SettingsLang) => { result: 'ok' | 'invalid' | 'unsafe'; lockLeft?: string }
  isLangOverridden?: () => boolean
  // Where the person last put the docked window (#1084), kept in its own file beside progress.md.
  setWindow?: (place: Rect) => boolean
  agents?: SettingsAgentControl
  sweep: () => void
  sweepMs: number
  paste: (text: string, reviewToken?: string) => { isAdded: boolean; note: string; review?: { token: string; current: string; incoming: string } }
  // Why the board or a press could not be made when it met a file the board could not read or
  // write (the note the terminal board shows), or null for an error of any other kind. A phone
  // on the network is told the file's name only, as it is never told progress.md's path.
  failure: (error: unknown, isLan: boolean) => string | null
  repairLock?: () => LockRepair
  // False when the server cannot be found again (its address file could not be written): it
  // stops then, rather than run on where no one can reach it.
  onReady: (url: string, port: number) => boolean
  onStop: () => void
  onListenError?: (error: NodeJS.ErrnoException) => void
  // The hub of the default folder could not publish its owner record: it has stopped and given its lock back (#1472 review).
  onStoreError?: (error: unknown) => void
  idleMs: number
  // Opens the page in the person's browser at this address (with its one-time approval key) and
  // says whether a window opened. Absent: the board script opens the page itself, and that page
  // cannot answer approvals. `null`: this board opens no window where it runs (over SSH, a test's
  // board) and tried nothing. A rejection counts as tried, so the caller does not try again.
  // true and false are 'started' and 'failed', as older stand-ins send them.
  open?: (url: string, asApp: boolean) => Promise<LaunchResult | boolean | null>
  // A journal line for an approval answered on the board: its hash and first words only.
  journal?: (entry: { project: string; task: string; step: string }) => void
  // The tests' shorter waits; the board uses APPROVAL_DRAW_MS, APPROVAL_PRESS_MS, APPROVAL_SECRET_MS,
  // APPROVAL_GRACE_MS and APPROVAL_PAGE_MS.
  approvalTimes?: { drawMs: number; pressMs: number; secretMs?: number; graceMs?: number; pageMs?: number }
  // How long a replaced server keeps HTTP open after dropping locks/receivers so an open tab can read `{ moved: true }` (#1335).
  movedGraceMs?: number
  // What a newer board's launcher seals its link with (#2146); absent: this board takes no such link.
  linkKey?: string
  // progress.md and its inbox folder, watched so an open board request is answered as soon as either changes (#359).
  // `fs` is the tests' stand-in for fs.watch. Absent: no watch, and waiting requests are checked on the timer.
  watch?: { progress: string; inbox: string; fs?: WatchFn; isOwn?: (name: string) => boolean }
  // The tests' shorter waits for an open board request; the board uses BOARD_HOLD_MS and BOARD_FALLBACK_MS.
  boardTimes?: { holdMs?: number; fallbackMs?: number; keepMs?: number; keepSettleMs?: number; keepPollMs?: number }
  // Address file path used to locate sibling approvals-off and approvals-refused state files.
  addressFile?: string
  // The daily look at npm for a newer release (#1819). Only the shipped page turns it on, so no test reaches the registry unasked.
  // The choice to turn it off is in the board's settings file, read each time it is asked (`isVersionCheckOff`) and written by
  // the Settings switch (`setVersionCheck`); `versionCheckMs` is the test's shorter wait between passes (the board waits an hour).
  versionCheck?: boolean
  isVersionCheckOff?: () => boolean
  setVersionCheck?: (isOn: boolean) => { result: 'ok' | 'invalid' | 'unsafe'; lockLeft?: string }
  versionCheckMs?: number
  // Wall clock override and one-use open-link lifetime override for tests.
  now?: () => number
  openLinkMs?: number
  // The tests' shorter wait for a window to load the page /api/open opened; the board uses OPEN_REDEEM_MS.
  openRedeemMs?: number
  // The tests' smaller cap on one-use open links kept at once; the board keeps OPEN_LINK_MAX.
  openLinkMax?: number
  // The tests' shorter time a launch stays under way with no window; the board uses OPENING_MS.
  openingMs?: number
}

type Result = { ok: boolean; note: string }

const isWindows = process.platform === 'win32'

const MAX_BODY = 64 * 1024
// The most rows one press of a Done section's archive icon takes (#2499).
const ARCHIVE_SHOWN_LIMIT = 500
// That press sends each row's key, which holds its project heading, its title and its fingerprint: 500 rows of ordinary
// titles pass 64 KB, and short titles under one long heading pass 1 MB, so its body from the computer has a budget of its
// own, 500 rows of about 8,000 characters each (Greptile and Codex on #2534). The page on the network keeps 64 KB. The
// request is checked for its token before the body is read.
const ARCHIVE_SHOWN_MAX_BODY = 4 * 1024 * 1024
// A selection over its budget, up to this size, is read to its end and dropped, and the page is told why rather than
// finding the board gone; a larger one is cut off.
const ARCHIVE_SHOWN_DRAIN_MAX = 16 * 1024 * 1024
// The page on the local network stops after this long without a request from it, so an
// address a phone was given does not stay open for the page's whole life.
const LAN_IDLE = 10 * 60 * 1000

// An open board request (#359) is answered "no change" after this long, so the page's clock, ages and the
// server's view of which page is visible stay as fresh as they were with the old 2 s poll.
const BOARD_HOLD_MS = 10_000
// Without a working file watch, waiting requests look at the board this often: a change still shows within 3 s, and
// the board is built no more often than main's page asked for it (every 2 s), so idle cost cannot rise even when a
// watch is judged deaf by mistake.
const BOARD_FALLBACK_MS = 2000
// Changes within this long of each other wake the waiting requests once.
const BOARD_WAKE_MS = 25
// Once more than PAGE_FORGET_OVER pages are known, pages silent for PAGE_FORGET_MS are forgotten.
const PAGE_FORGET_MS = 300_000
const PAGE_FORGET_OVER = 32
// What a page a newer page took over is told. Only that page closes itself (#2141): a tab of a server that a newer
// build replaced is told `{ moved: true }` alone and stays, so #2146 can reload it in place.
const SUPERSEDED = { moved: true, superseded: true }
// While a request waits on a working watch, the two watched paths are stat-ed this often (no file is read), so a watch
// that set up but never reports is found and the timer takes over: the change still shows within 3 s.
const BOARD_PROBE_MS = 1500
// With no page waiting, progress.md and the inbox folder are stat-ed this often (no file is read), and the board is read
// once after either changed (#2529): the board's own reading journals a finished task and keeps a question's words before
// a newer report replaces them, which the receivers' polls used to do every 2 s whether or not anything changed.
const BOARD_KEEP_MS = 2000
// After a read for a change, the board is read once more when nothing changed for this long: a report still being written
// is kept only once its last block settles (CUT_SETTLE_MS, 10 s, in hooks/blocks.ts), a question once the file held still,
// and a read that failed or could not save is tried again at this pace.
const BOARD_KEEP_SETTLE_MS = 12_000
// A page that asks without waiting (#254's poll: 3 s after each answer) reads the board itself, so the keep timer stands
// down this long after the last answer, then looks at once: a change after the polls stop is read within about one poll's
// gap, and a slow answer does not cut the stand-down short before the next poll.
const BOARD_KEEP_POLL_MS = 3500

const HEADERS = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' }
const REFUSAL_MAX_BYTES = 4096
const REFUSAL_PROBE_MS = 5000
const OPEN_LINK_MS = 10 * 60 * 1000
const OPEN_LINK_MAX = 64
// The board keeps this many page sessions, the least recently used going first; a session has no
// other lifetime, so a page left open for days keeps working while its board runs (#1650).
const PAGE_SESSION_MAX = 64
// After its opener says yes, /api/open waits this long for the window to load the page, so a board
// command says "opened" only when the page really was (#1650).
const OPEN_REDEEM_MS = 5000
// A launcher that said yes or could not tell (#2141): until its window loads its link, or this long
// after, the launch is under way and a command that asks starts no second window.
const OPENING_MS = 30_000
// After an update moves the board (#2146), how long its tabs wait for the new board's link: its start (10 s, board-cli.ts) and handoff.
const MOVED_GRACE_MS = 15_000
// The old board stops giving its tab the link this long before the link ends, so the tab has time to load it (#2146).
const MOVED_LOAD_MS = 500
// How long the new board remembers that a tab loaded the link: longer than its launcher keeps asking (board-cli.ts).
const HANDOFF_KEEP_MS = 30_000

// The new board's link goes only to the board that was asked (#2146): it is sealed with `linkKey`, which that board wrote
// in its own address file and never sends.
export const sealLink = (linkKey: string, link: string): string => {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(linkKey, 'base64url'), iv, { authTagLength: 16 })
  return Buffer.concat([iv, cipher.update(link, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64url')
}

const openSealedLink = (linkKey: string | undefined, sealed: unknown): string => {
  if (linkKey === undefined || typeof sealed !== 'string') return ''
  try {
    const bytes = Buffer.from(sealed, 'base64url')
    const decipher = createDecipheriv('aes-256-gcm', Buffer.from(linkKey, 'base64url'), bytes.subarray(0, 12), { authTagLength: 16 })
    decipher.setAuthTag(bytes.subarray(-16))
    return decipher.update(bytes.subarray(12, -16), undefined, 'utf8') + decipher.final('utf8')
  } catch { return '' }
}
// How long the pages are handed the mark that brings their window forward (#2141, /api/front).
const FRONT_MARK_MS = 10_000

type RawRefusal = { reason: ApprovalRefusalReason; at: string } | 'unreadable' | null

const isRealDir = (dir: string): boolean => {
  try {
    const stat = lstatSync(dir)
    return stat.isDirectory() && !stat.isSymbolicLink()
  } catch {
    return false
  }
}

const isOffMarkerAt = (addressFile: string): boolean => {
  try {
    lstatSync(approvalsOffFile(addressFile))
    return true
  } catch (error) {
    // Fail closed on unreadable/ambiguous paths, matching scripts/claude-approval.mjs.
    return (error as NodeJS.ErrnoException)?.code !== 'ENOENT'
  }
}

const writeOffMarker = (addressFile: string, atIso: string): boolean => {
  const offPath = approvalsOffFile(addressFile)
  if (!isRealDir(dirname(offPath))) return false
  let fd: number
  try {
    fd = openSync(offPath, 'wx', 0o600)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') return false
    try {
      const stat = lstatSync(offPath)
      return stat.isFile() && !stat.isSymbolicLink()
    } catch {
      return false
    }
  }
  // The file is ours now. If it cannot be written or closed it goes again: an empty marker would turn
  // approvals off for the hook while the page says the switch failed.
  let isOpen = true
  try {
    writeSync(fd, `${JSON.stringify({ at: atIso })}\n`)
    isOpen = false
    closeSync(fd)
    return true
  } catch {
    if (isOpen) try { closeSync(fd) } catch {}
    try { unlinkSync(offPath) } catch {}
    return false
  }
}

const removeOffMarker = (addressFile: string): boolean => {
  const offPath = approvalsOffFile(addressFile)
  if (!isRealDir(dirname(offPath))) return false
  try {
    const stat = lstatSync(offPath)
    if (!stat.isFile() || stat.isSymbolicLink()) return false
    unlinkSync(offPath)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
  }
}

const readRawRefusal = (addressFile: string): RawRefusal => {
  const record = approvalsRefusedFile(addressFile)
  let lst
  try {
    lst = lstatSync(record, { bigint: true })
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? null : 'unreadable'
  }
  if (!lst.isFile() || lst.isSymbolicLink() || lst.size > BigInt(REFUSAL_MAX_BYTES)) return 'unreadable'
  let fd: number
  try {
    fd = openSync(record, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  } catch {
    return 'unreadable'
  }
  let raw: string
  try {
    const fst = fstatSync(fd, { bigint: true })
    if (!fst.isFile() || fst.size > BigInt(REFUSAL_MAX_BYTES) || (lst.ino !== 0n && (fst.dev !== lst.dev || fst.ino !== lst.ino))) return 'unreadable'
    const buf = Buffer.allocUnsafe(REFUSAL_MAX_BYTES + 1)
    let total = 0
    while (total < buf.length) {
      const n = readSync(fd, buf, total, buf.length - total, null)
      if (n === 0) break
      total += n
    }
    if (total > REFUSAL_MAX_BYTES) return 'unreadable'
    raw = buf.toString('utf8', 0, total)
  } catch {
    return 'unreadable'
  } finally {
    try { closeSync(fd) } catch {}
  }
  const parsed = parseApprovalRefusal(raw)
  return parsed ?? 'unreadable'
}

const formatRefusal = (raw: RawRefusal, lastPassedAskAt: number, s: Strings): ApprovalRefusal | undefined => {
  if (raw === null) return undefined
  if (raw === 'unreadable') return { reason: 'unreadable', at: null, note: approvalRefusalNote('unreadable', s) }
  // Ignore a stale refusal stamped before or alongside a passing hook check.
  if (Date.parse(raw.at) <= lastPassedAskAt) return undefined
  return { reason: raw.reason, at: raw.at, note: approvalRefusalNote(raw.reason, s) }
}

const versionParts = (version: string): number[] => version.split('.').map(Number)
const isNewerVersion = (candidate: string, current: string): boolean => {
  const next = versionParts(candidate)
  const held = versionParts(current)
  for (let index = 0; index < 3; index += 1) {
    if ((next[index] ?? 0) !== (held[index] ?? 0)) return (next[index] ?? 0) > (held[index] ?? 0)
  }
  return false
}
const packageVersionValue = process.env.AGENT_BOARD_PACKAGE_VERSION ?? ''
// A later launcher that reuses this server reports the package it runs from, so the page
// notice follows the newest package (#1304). These change on that refresh, never on a request.
let packageVersion: string | null = /^\d+\.\d+\.\d+$/.test(packageVersionValue) ? packageVersionValue : null

// How to update this install, for the page notice when the package is newer than the board
// script (#1304). An independent install names the setup preview, with the same agents and
// data folder the launcher names; a plugin-written copy names the plugin update. The package
// name is the published one: this bundle ships only in @wenyuchiou/agent-board.
// The folder as a literal shell argument, quoted the way setup quotes its own commands
// (scripts/setup-agent.mjs `quote`): bare when it holds only word, dot, slash, colon, at,
// equals, comma or dash characters, else single-quoted, so `$`, backticks and double quotes in
// a custom folder reach the shell unchanged. A double-quoted folder would let the shell expand
// `$` and backticks. PowerShell ends a single-quoted string at the curly single quotes too, so each is doubled like the
// ASCII one (#1303, #1819). That helper lives in the setup script, which runs on import, so this is
// the same rule written here, not an import.
export const quoteArg = (value: string): string => /^[\w./:@=,-]+$/.test(value) ? value : process.platform === 'win32'
  ? `'${value.replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&')}'` : `'${value.replaceAll("'", "'\\''")}'`
// How this board was installed, for the notices that name an update: the plugin wrote it, or setup did, with the agents it
// installed and the data folder when that is not the default. Both the older-script notice and the daily check's line (#1819)
// read it, in the page and in the terminal board.
const installOf = (): 'plugin' | { agentOpts: string; dataOpts: string } => {
  const prelude = (globalThis as { AGENT_BOARD?: { codexRoot?: unknown } }).AGENT_BOARD ?? {}
  if (typeof prelude.codexRoot !== 'string') return 'plugin'
  let root = resolve(prelude.codexRoot)
  // Only what setup sets up: setup refuses a retired agent in any selection that is
  // not a removal (#1327), so a retained install-gemini.json from an earlier Gemini
  // CLI setup must not put gemini back into the update command.
  const targets = setupAgents
  const listed = (folder: string): string[] | undefined => { try { return readdirSync(folder, { withFileTypes: true }).filter(entry => entry.isFile() && /^install-.+\.json$/.test(entry.name)).map(entry => entry.name.slice(8, -5)).filter(agent => targets.includes(agent)).sort() } catch { return undefined } }
  let agents = listed(root)
  // A moved data folder: the board script's own folder is where the board is now.
  if (!agents) { root = dirname(process.argv[1] ?? ''); agents = listed(root) ?? [] }
  const agentOpts = agents.length ? ` --agent ${agents.join(',')}` : ''
  const dataOpts = root !== join(homedir(), '.agent-board') ? ` --data-dir ${quoteArg(root)}` : ''
  return { agentOpts, dataOpts }
}
// The line for a newer release the daily check found: the plugin's update, or setup's own command for this install.
export const updateLineFor = (latest: string, s: Strings): string => {
  const install = installOf()
  return install === 'plugin' ? s.serveUpdateAvailablePlugin(latest) : s.serveUpdateAvailable(latest, `npx @wenyuchiou/agent-board@latest setup --update${install.agentOpts}${install.dataOpts}`)
}
const olderScriptUpdate = (): { update: 'setup' | 'plugin'; command?: string; lanCommand?: string } | undefined => {
  if (packageVersion === null) return undefined
  const install = installOf()
  if (install === 'plugin') return { update: 'plugin' }
  const { agentOpts, dataOpts } = install
  const base = `npx @wenyuchiou/agent-board@${packageVersion} setup`
  // The page on the local network is plain HTTP: its advice is the same command without the
  // data folder, built here beside the full one, so no path can survive redaction (#1304).
  return { update: 'setup', command: `${base}${agentOpts}${dataOpts}`, lanCommand: `${base}${agentOpts}` }
}
let olderScript = olderScriptUpdate()

// The package a later launcher reports, when it is newer than the one this server started
// with: an older launcher reusing the server must not take the notice away, and a version
// that is not three numbers is not a package at all. Pending messages are untouched: only
// the two values the next /api/board answer reads change.
const refreshPackageVersion = (version: string): boolean => {
  if (!/^\d+\.\d+\.\d+$/.test(version) || (packageVersion !== null && !isNewerVersion(version, packageVersion))) return false
  packageVersion = version
  olderScript = olderScriptUpdate()
  return true
}

// Node closes a kept connection that brought nothing for a few seconds. After the event loop was held (a slow callback, a
// busy machine), that limit is judged before the requests that came meanwhile are read, as in board-idle.ts, so a send or
// a receipt that already waits would be cut off, and not every sender asks again. One turn of the loop later it has been
// read, and only a connection that still brought nothing is closed (#2492).
const keepWaitingRequests = (server: Server): Server =>
  server.on('timeout', (socket: Socket) => {
    const seen = socket.bytesRead
    setImmediate(() => { if (socket.bytesRead === seen) socket.destroy() })
  })

const json = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { ...HEADERS, 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

// A JSON object of at most `max` bytes, or null. With `drainMax` above `max`, a body between the two is read to its end
// and dropped, and the answer is 'large'; past `drainMax`, or past `max` without it, the request is cut off.
const readBodyOf = (req: IncomingMessage, max: number, drainMax: number): Promise<Record<string, unknown> | null | 'large'> =>
  new Promise(resolve => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > Math.max(max, drainMax)) {
        resolve(null)
        req.destroy()
        return
      }
      if (size <= max) chunks.push(chunk)
    })
    req.on('end', () => {
      if (size > max) {
        resolve('large')
        return
      }
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        resolve(parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null)
      } catch {
        resolve(null)
      }
    })
    req.on('error', () => resolve(null))
  })

// A JSON object of at most 64 KB, or null.
const readBody = (req: IncomingMessage): Promise<Record<string, unknown> | null> =>
  readBodyOf(req, MAX_BODY, MAX_BODY).then(body => (body === 'large' ? null : body))

const text = (value: unknown): string => (typeof value === 'string' ? value : '')

// A press names its step by its file line; anything else is no line, so the press ticks
// the next step by text, as before.
const lineOf = (value: unknown): number | undefined => (typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined)

// When a session's lease runs out, renewed by each of its polls: a connection's own time, and the one a turn it started holds.
const LEASE_KEYS: ReadonlySet<string> = new Set(['expires', 'holdUntil', 'mcpLeaseUntil'])

export const startServer = (o: ServeOptions): void => {
  // Whether a closed Codex terminal window's session may still be resumed, read now (#2037); set once that receiver starts.
  // The sessions it may still resume, listed once for each look at who is offered (#2626).
  let resumableCli: (() => Set<string>) | null = null
  const messaging = (() => {
    try {
      return createMessaging(o.messagesDirectory, o.isDefaultMessagesDirectory, {
        routes: o.routes ?? RECEIVER_ROUTES, stateOfSession: (agent, session, connections, now) => sessionState(o.view(), agent, session, connections, now),
        // An Antigravity conversation's turn log, read fresh at each wake call (#1396).
        turnsOfSession: (agent, session) => readTurnLog(o.messagesDirectory, agent, session),
        // Read only when the board sends an answer to a question (#1843, B3.2).
        reportedAt: (agent, session) => Math.max(-1, ...(o.reports?.() ?? []).filter(one => one.agent === agent && one.session === session).map(one => one.updated)),
        codexWaitChanged: () => syncCodexWait(),
        // A resume connection is offered only while its session is still one the receiver may resume, looked up at this moment:
        // one archived or deleted since the receiver's last look is offered no box and takes no send (#2037). One with a turn
        // running stays, so that turn's receipt still reads as the page reads it; its row is working and takes no send then.
        // The listing reads the progress file and the session files, so one look makes it once, and only when a resume connection asks.
        offering: () => {
          let listed: Set<string> | undefined
          return one => one.agent !== 'codex' || one.surface !== SURFACE_IDS.codexCli || resumableCli === null || codexCliReceiver?.isRunning(one.session) === true || (listed ??= resumableCli()).has(one.session)
        },
      })
    }
    // The code (EACCES, EPERM) goes along, so the person gets advice that fits the cause.
    catch (error) { throw Object.assign(new Error(error instanceof Error ? error.message : '', { cause: 'MESSAGE_STORE_FAILED' }), { code: error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined }) }
  })()
  const token = randomBytes(24).toString('base64url')
  const sending = new Set<string>()
  const repoOf = repoLookup(worktreeRepoName)
  // The last answer of each session the page sent to, until the next send to that session. One
  // entry per session at most; the page shows those that came after it loaded.
  const replies = new Map<string, Result & { at: number; key: string; press: string }>()
  // How the run of each press ended, kept past that next send: the last answer of a moved board names them all (#2146).
  const runEnds = new Map<string, boolean>()
  let port = 0
  let lastSeen = Date.now()
  // Open board requests (#359). A page that already has the board sends its etag and x-board-wait: 1; when
  // nothing changed the answer waits here until the file watch, a press, an approval or a reply wakes it, or
  // until BOARD_HOLD_MS passes (then 304). Nothing reads a file while a request waits and the watch works.
  // Without a working watch, waiting requests are checked every BOARD_FALLBACK_MS instead.
  // Who waits: the page's id ('' on the network), its approval secret, whether it said it was in sight, and on which side.
  type WaitingPage = { id: string; secret: string; isVisible: boolean; isLan: boolean }
  type Waiter = WaitingPage & { wake: () => void; drop: () => void }
  const waiters = new Set<Waiter>()
  let boardWatch: BoardWatch | null = null
  let wakeTimer: ReturnType<typeof setTimeout> | null = null
  let fallbackTimer: ReturnType<typeof setInterval> | null = null
  let probeTimer: ReturnType<typeof setInterval> | null = null
  let keepTimer: ReturnType<typeof setTimeout> | null = null
  // When a page last asked for the board, or was last answered: a page that polls reads the board itself, so the keep timer
  // stands down (#2529).
  let boardAskedAt = 0
  // Several changes in a burst (a hook writes the inbox and progress.md) wake the waiting requests once.
  const wakeAll = (): void => {
    if (wakeTimer !== null || waiters.size === 0) return
    wakeTimer = setTimeout(() => {
      wakeTimer = null
      for (const one of [...waiters]) one.wake()
    }, BOARD_WAKE_MS)
  }
  let codexWaitTimer: ReturnType<typeof setTimeout> | undefined
  const syncCodexWait = (): void => {
    clearTimeout(codexWaitTimer)
    wakeAll()
    const at = messaging.codexWait.next()
    if (!Number.isFinite(at)) return
    codexWaitTimer = setTimeout(() => { messaging.codexWait.tick(Date.now()); syncCodexWait() }, Math.max(1, at - Date.now()))
  }
  // An agy TUI turn-end hold changes its card's line with no write (#2045): the pages that wait on the board are woken when a
  // hold starts or ends, and when its looks stop, once HOLD_ALIVE_MS has passed since the last one. One timer per live hold.
  const holdTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const watchHold = (id: string, wasOn: boolean, now: number): void => {
    const old = holdTimers.get(id)
    if (old !== undefined) clearTimeout(old)
    holdTimers.delete(id)
    const until = messaging.holdUntil(id, now)
    if ((until !== null) !== wasOn) wakeAll()
    if (until === null) return
    // A timer can fire before Date.now() reads its due time (the event loop keeps its own clock): a hold that still
    // reads alive then is watched again for the time left, so its end still wakes the pages (#2121).
    holdTimers.set(id, setTimeout(() => watchHold(id, true, Date.now()), Math.max(0, until - now) + 1))
  }
  // A message on a route that goes in now reads Unsure 20 s after its last event, with no write to wake the pages that
  // wait on the board: a timer wakes them then, and is set again from the store (#1843, B4).
  let deadlineTimer: ReturnType<typeof setTimeout> | null = null
  const clearDeadline = (): void => {
    if (deadlineTimer === null) return
    clearTimeout(deadlineTimer)
    deadlineTimer = null
  }
  const syncDeadline = (): void => {
    clearDeadline()
    if (waiters.size === 0) return
    const now = Date.now()
    let at: number | null
    try { at = nextStatusDeadline(messaging.snapshot(now).messages, now) } catch { return }
    if (at === null) return
    deadlineTimer = setTimeout(() => {
      deadlineTimer = null
      for (const one of [...waiters]) one.wake()
      syncDeadline()
    }, Math.max(0, at - now) + 1)
  }
  const syncFallback = (): void => {
    const isNeeded = waiters.size > 0 && !(boardWatch?.isWatching() ?? false)
    if (isNeeded && fallbackTimer === null) fallbackTimer = setInterval(wakeAll, o.boardTimes?.fallbackMs ?? BOARD_FALLBACK_MS)
    else if (!isNeeded && fallbackTimer !== null) {
      clearInterval(fallbackTimer)
      fallbackTimer = null
    }
    const isProbed = waiters.size > 0 && (boardWatch?.isWatching() ?? false)
    if (isProbed && probeTimer === null) probeTimer = setInterval(() => boardWatch?.probe(), BOARD_PROBE_MS)
    else if (!isProbed && probeTimer !== null) {
      clearInterval(probeTimer)
      probeTimer = null
    }
  }
  // recheck answers when the board changed and says whether it did; last always answers.
  // A page whose request waits here is still open, as it was while it asked every 2 s: the windows sized for that poll
  // (an approval's watching page, APPROVAL_PAGE_MS; the board command's open-window check; the idle exit) see it as
  // having asked just now. Only a page in sight counts as watching or as activity; a hidden one only stays open (#359).
  const touchPage = (one: WaitingPage, now: number): void => {
    if (!one.isLan && one.id !== '') {
      const page = pages.get(one.id)
      if (page !== undefined) page.at = now
    }
    const held = one.secret === '' ? undefined : pageSecrets.get(one.secret)
    if (held !== undefined) {
      held.seen = now
      if (one.isVisible) held.watched = now
    }
    if (one.isVisible) {
      if (one.isLan) { if (lan !== null) lan.lastSeen = now }
      else lastSeen = now
    }
  }
  const touchWaiting = (now: number): void => {
    for (const one of waiters) touchPage(one, now)
  }
  const holdBoard = (res: ServerResponse, page: WaitingPage, recheck: () => boolean, last: () => boolean): void => {
    const { id } = page
    const seq = id === '' ? 0 : pages.get(id)?.seq ?? 0
    let isDone = false
    const done = (): void => {
      if (isDone) return
      isDone = true
      clearTimeout(timer)
      waiters.delete(waiter)
      if (waiters.size === 0) clearDeadline()
      // The page asked until this moment, so it counts as having asked now: an approval that arrives before its next
      // request (a round trip away) still finds it watching. A page already dropped (replaced, gone) is not brought back.
      touchPage(page, Date.now())
      syncFallback()
    }
    const settle = (answer: () => boolean): void => {
      if (isDone) return
      let isAnswered = true
      try {
        // A page replaced while it waited is told so, as its next request would be (#265).
        const isSuperseded = id !== '' && !isMoved && (isRetiredPage(id) || (seq > 0 && activeMaxSeq > seq))
        if (isSuperseded) {
          pages.delete(id)
          retirePage(id)
          dropPageSecrets(id)
        }
        if (isMoved) replyMoved(res, id)
        else if (isSuperseded) json(res, 200, movedAnswer(id, SUPERSEDED))
        else isAnswered = answer()
      } catch {
        if (!res.headersSent) json(res, 500, {})
      }
      if (isAnswered) done()
    }
    const waiter: Waiter = { ...page, wake: () => settle(recheck), drop: done }
    const timer = setTimeout(() => settle(last), o.boardTimes?.holdMs ?? BOARD_HOLD_MS)
    res.once('close', done)
    waiters.add(waiter)
    syncFallback()
    syncDeadline()
  }
  // Which board pages are open (#265). A page names itself in x-board-page on every poll; loading the page counts until its
  // first poll. The terminal board and other scripts read GET /api/board without that header and do not count. A page that
  // says it left is dropped alone, so another page that is still open stays counted. Only a page that reported itself visible
  // counts as a window the person can see (pageAgo); the board command counts a hidden one that still asks as open too
  // (pageHeardAgo, #2141). When a newer page has asked, an older page is
  // told it was replaced and stops asking.
  const pages = new Map<string, { seq: number; at: number; visible: boolean }>()
  let loadedAt = 0
  let pageSeq = 0
  // Pages told they were replaced. They stay replaced: a poll already on its way when the page stopped must not make it the newest again.
  // Up to RETIRED_EXACT_LIMIT recent ids sit in an exact Set; evicted older ids spill into a fixed 64 KB Bloom filter
  // so forgotten unkeyed ids still stay retired with bounded memory (#1474).
  const retired = new Set<string>()
  const RETIRED_EXACT_LIMIT = 4096
  const RETIRED_BLOOM_BITS = 1 << 19
  let retiredOverflow: Uint32Array | null = null
  const bloomDigest = (id: string): Buffer => createHash('sha256').update(id).digest()
  const markOverflow = (id: string): void => {
    const filter = retiredOverflow ??= new Uint32Array(RETIRED_BLOOM_BITS >>> 5)
    const digest = bloomDigest(id)
    for (let offset = 0; offset < 24; offset += 4) {
      const bit = digest.readUInt32BE(offset) & (RETIRED_BLOOM_BITS - 1)
      const word = bit >>> 5
      filter[word] = (filter[word] ?? 0) | (1 << (bit & 31))
    }
  }
  const hasOverflow = (id: string): boolean => {
    const filter = retiredOverflow
    if (filter === null) return false
    const digest = bloomDigest(id)
    for (let offset = 0; offset < 24; offset += 4) {
      const bit = digest.readUInt32BE(offset) & (RETIRED_BLOOM_BITS - 1)
      if (((filter[bit >>> 5] ?? 0) & (1 << (bit & 31))) === 0) return false
    }
    return true
  }
  const isRetiredPage = (id: string): boolean => retired.has(id) || hasOverflow(id)
  let activeMaxSeq = 0
  const retirePage = (id: string): void => {
    if (id === '') return
    retired.add(id)
    // A bound on the memory: oldest exact ids move to the fixed Bloom filter once retired passes RETIRED_EXACT_LIMIT.
    while (retired.size > RETIRED_EXACT_LIMIT) {
      const evicted = retired.values().next().value as string
      retired.delete(evicted)
      markOverflow(evicted)
    }
  }
  // A page that has not asked for this long no longer stands for a newer page (a backgrounded tab asks about once a minute).
  const PAGE_STALE_MS = 150_000
  // What every model of the board is built from, the list and one item or shelf alike, so a card reads the same in each: on
  // this computer the messages with the Codex app waits open now (#1840), on the network only what was handed over.
  const cardMessages = (state: ReturnType<typeof messaging.snapshot>, isLan: boolean) => isLan ? handledOnly(state) : { ...state, codexWaits: messaging.codexWait.offers() }
  const pageIdOf = (headers: IncomingMessage['headers']): string => {
    const id = text(headers['x-board-page'])
    return /^[\w-]{1,64}$/.test(id) ? id : ''
  }
  // How long ago a visible page last loaded or asked; null when none did.
  const pageAgo = (now: number): number | null => {
    touchWaiting(now)
    let latest = loadedAt
    for (const one of pages.values()) if (one.visible && one.at > latest) latest = one.at
    return latest === 0 ? null : now - latest
  }
  // How long ago any page, in sight or not, last loaded or asked (#2141): the board command counts
  // it as open, and brings it forward, for PAGE_STALE_MS. pageAgo keeps its meaning for hooks.
  const pageHeardAgo = (now: number): number | null => {
    touchWaiting(now)
    let latest = loadedAt
    for (const one of pages.values()) if (one.at > latest) latest = one.at
    return latest === 0 ? null : now - latest
  }
  // The mark the pages put into their title while a command brings their window forward.
  let front: { mark: string; until: number } | null = null
  // Launches under way, by open link: until when each counts (Infinity while its launcher has not answered). Each
  // request keeps its own, so an overlapping one that fails does not end another still under way.
  const launching = new Map<string, number>()
  const isLaunching = (now: number): boolean => {
    for (const [code, until] of launching) {
      if (now < until) return true
      launching.delete(code)
    }
    return false
  }
  let isStopping = false
  let isMoved = false
  let movedReleased = false
  let movedTimer: ReturnType<typeof setTimeout> | null = null
  let movedDeadline = 0
  let hasMovedTarget = false
  // Whether the launcher that replaced this board will hand its tab a link; only then is a waiting tab held for it.
  let isHandoffComing = false
  let movedNext = ''
  // The last moment a tab is sent to the link: a hidden tab, which asks rarely, must not be sent to one already gone.
  let movedNextEnds = 0
  const movedWaiting = new Set<string>()
  const movedPolls = new Set<() => void>()
  let movedSending = 0
  let isFinished = false
  // The page on the local network: its own server, address and token, so the computer's token
  // never crosses the network.
  let lan: { server: Server; host: string; token: string; url: string; lastSeen: number } | null = null
  let lanOpening: Promise<{ url: string } | { note: string }> | null = null
  // Approvals (D3, #1318). The press needs a secret that only a page the board opened holds: the
  // board opens the browser itself with a one-time key after the address's #, which is never in
  // the address file, on standard output or in a reply, and the page trades it once for its
  // secret, which it keeps in memory only. A command that reads the address file has the token
  // and nothing more. The key does pass on the browser's command line: a used key stays known
  // until it expires, and a second use of it turns approvals off (see the pair route).
  const pairKeys = new Map<string, { until: number; secret: string }>()
  // Each page secret: which page holds it, that page's order (when known), when it was given,
  // when that page last asked for the board with it, and when it did so while visible.
  const pageSecrets = new Map<string, { page: string; seq: number; pairedAt: number; seen: number; watched: number }>()
  const dropPageSecrets = (id: string): void => {
    if (id === '') return
    for (const [secret, held] of pageSecrets) if (held.page === id) pageSecrets.delete(secret)
  }
  const dropOlderSecrets = (id: string, seq: number, now: number): void => {
    for (const [other, held] of pageSecrets) if (now - held.seen > secretMs || (id !== '' && held.page !== '' && held.page !== id && held.seq < seq)) pageSecrets.delete(other)
  }
  // A pairing key used twice: no page answers approvals again until the board restarts.
  let isApprovalOff = false
  // One-use page open links and the non-URL sessions they mint (M8a, #1650).
  const openLinks = new Map<string, { until: number; used: boolean; pairKey: string }>()
  const pageSessions = new Map<string, number>()
  // /api/open waits on these to learn whether the window it opened loaded its code.
  const redeemWaiters = new Map<string, () => void>()
  const handoffWaits = new Map<string, Promise<boolean>>()
  const handoffLoaded = new Set<string>()
  const clockNow = o.now ?? Date.now
  // Null when the table is full of codes that may still be wanted: the caller answers busy and opens nothing.
  const mintOpenLink = (now: number, pairKey = ''): string | null => {
    for (const [code, entry] of openLinks) if (entry.until < now) openLinks.delete(code)
    // A used code with no key has nothing left to catch, so it goes first. A used code with a key is the
    // record that tells a replay from the person's own window: it stays until it expires and does not
    // count toward the cap (the 16 pair keys bound those). An unused code may be the link a command
    // just printed, or one an /api/open waits on, so it is never pushed out: a full table says no (#1650).
    for (const [code, entry] of openLinks) if (entry.used && entry.pairKey === '') openLinks.delete(code)
    let unused = 0
    for (const entry of openLinks.values()) if (!entry.used) unused += 1
    if (unused >= (o.openLinkMax ?? OPEN_LINK_MAX)) return null
    const code = randomBytes(24).toString('base64url')
    openLinks.set(code, { until: now + (o.openLinkMs ?? OPEN_LINK_MS), used: false, pairKey })
    return code
  }
  const mintPageSession = (now: number): string => {
    if (pageSessions.size >= PAGE_SESSION_MAX) pageSessions.delete(pageSessions.keys().next().value as string)
    const id = randomBytes(24).toString('base64url')
    pageSessions.set(id, now)
    return id
  }
  const livePageSession = (candidate: string, now: number): string => {
    if (candidate === '') return ''
    if (!pageSessions.has(candidate)) return ''
    pageSessions.delete(candidate)
    pageSessions.set(candidate, now)
    return candidate
  }
  // One use of a one-use code, by GET /open/<code> or POST /api/redeem (#2273): the page session it
  // mints, or '' for a code used, expired or never made. A used code with a key is a replay of the
  // board's own window's code, and turns approvals off.
  const redeemOpenCode = (code: string): string => {
    if (!/^[\w-]{16,128}$/.test(code)) return ''
    const now = clockNow()
    const entry = openLinks.get(code)
    if (entry === undefined) return ''
    if (entry.until < now) {
      openLinks.delete(code)
      return ''
    }
    if (entry.used) {
      if (entry.pairKey !== '') turnApprovalsOff()
      return ''
    }
    if (entry.pairKey !== '') entry.used = true
    else openLinks.delete(code)
    redeemWaiters.get(code)?.()
    launching.delete(code)
    const session = mintPageSession(now)
    loadedAt = Date.now()
    lastSeen = loadedAt
    return session
  }
  // A host asked for an approval since the board started: only then does an open page that cannot
  // answer one make the board script open another.
  let hasAsked = false
  // A page that held no secret pressed the approvals switch: the next board command opens a keyed page.
  let isSwitchWanted = false
  let lastPassedAskAt = 0
  let isUserOff = o.addressFile !== undefined && isOffMarkerAt(o.addressFile)
  // The newer release the daily check found, for the computer's page only (#1819), against the newer of the board script and the
  // package a launcher reports now, so the line goes without a restart once the person has updated.
  const isVersionOff = (): boolean => o.isVersionCheckOff?.() ?? false
  // The switch and the line are kept in memory, so an idle poll touches no file for them (L4 D24 allows six file operations
  // per poll). They are worked out again after each pass of the check, each save of the settings file from this page (whether
  // it reports success or not), any change in the record's folder (another server's answer), a change of the installed
  // version, and at least every PENDING_MS, as the settings copy the board script keeps (an edit from outside the board). The
  // check itself still reads the settings file every time it would ask npm.
  const PENDING_MS = 10_000
  let pending: { installed: string; at: number; isOff: boolean; latest: string | undefined } | undefined
  const forgetPending = (): void => { pending = undefined }
  const pendingOf = (addressFile: string): { isOff: boolean; latest: string | undefined } => {
    const installed = packageVersion !== null && isNewerVersion(packageVersion, boardVersion) ? packageVersion : boardVersion
    const now = Date.now()
    if (pending?.installed !== installed || !(now - pending.at >= 0 && now - pending.at < PENDING_MS)) {
      const isOff = isVersionOff()
      pending = { installed, at: now, isOff, latest: isOff ? undefined : pendingUpdate(addressFile, installed) }
    }
    return pending
  }
  const updateOf = (isLan: boolean): Pick<GroupOptions, 'update' | 'updateLine'> => {
    if (isLan || o.addressFile === undefined) return {}
    const { latest } = pendingOf(o.addressFile)
    return latest === undefined ? {} : { update: { latest }, updateLine: updateLineFor(latest, o.s) }
  }
  let rawRefusal: RawRefusal = null
  let isApprovalFilesDirty = true
  let lastApprovalFilesReadAt = 0
  let isApprovalWatchLive = false
  let approvalWatcher: FSWatcher | null = null
  const refreshApprovalFiles = (now: number): void => {
    if (o.addressFile === undefined) return
    if (isApprovalWatchLive && !isApprovalFilesDirty && now - lastApprovalFilesReadAt < REFUSAL_PROBE_MS) return
    isUserOff = isOffMarkerAt(o.addressFile)
    rawRefusal = readRawRefusal(o.addressFile)
    isApprovalFilesDirty = false
    lastApprovalFilesReadAt = now
  }
  const secretMs = o.approvalTimes?.secretMs ?? APPROVAL_SECRET_MS
  const graceMs = o.approvalTimes?.graceMs ?? APPROVAL_GRACE_MS
  // The sessions whose first press the person confirmed on the page.
  const confirmed = new Set<string>()
  type Pending = { item: Approval; answer?: ((decision: ApprovalDecision | null) => void) | undefined; timers: ReturnType<typeof setTimeout>[] }
  const approvals = new Map<string, Pending>()
  const secretOf = (headers: IncomingMessage['headers'], now: number): string => {
    const secret = text(headers['x-board-approve'])
    const held = secret === '' || isApprovalOff ? undefined : pageSecrets.get(secret)
    if (held === undefined) return ''
    // A page that stopped asking, left, or was replaced takes its secret with it (#1378).
    if (now - held.seen > secretMs || (held.page !== '' && isRetiredPage(held.page))) {
      pageSecrets.delete(secret)
      return ''
    }
    if (held.page !== '' && pageIdOf(headers) !== held.page) return ''
    return secret
  }
  const isWatched = (now: number): boolean => { touchWaiting(now); return !isApprovalOff && [...pageSecrets.values()].some(held => now - held.seen <= secretMs && now - held.watched < (o.approvalTimes?.pageMs ?? APPROVAL_PAGE_MS)) }
  // A page that can answer approvals is still open, if only behind another window.
  const hasLiveSecret = (now: number): boolean => { touchWaiting(now); return !isApprovalOff && [...pageSecrets.values()].some(held => now - held.seen <= secretMs) }
  // The hook's answer: a decision, or none, and the host's own prompt asks. The request then stays
  // on its row a minute as asked in its window, with no button.
  const settleApproval = (id: string, decision: ApprovalDecision | null): void => {
    const pending = approvals.get(id)
    if (pending === undefined) return
    wakeAll()
    pending.timers.forEach(clearTimeout)
    pending.timers = []
    const answer = pending.answer
    pending.answer = undefined
    if (decision === null) {
      pending.item = { ...pending.item, state: 'window' }
      const gone = setTimeout(() => { approvals.delete(id); wakeAll() }, APPROVAL_WINDOW_MS)
      // Holds no process open: a board that stops forgets it anyway.
      gone.unref()
      pending.timers.push(gone)
    } else approvals.delete(id)
    answer?.(decision)
  }
  const turnApprovalsOff = (): void => {
    isApprovalOff = true
    pageSecrets.clear()
    for (const [id, pending] of [...approvals]) if (pending.answer !== undefined) settleApproval(id, null)
  }

  const closeLan = (): void => {
    if (lan === null) return
    lan.server.close()
    lan.server.closeAllConnections()
    lan = null
  }

  let codexReceiver: ReturnType<typeof startCodexReceiver> | null = null
  let codexAppReceiver: ReturnType<typeof startCodexAppReceiver> | null = null
  let codexCliReceiver: ReturnType<typeof startCodexAppReceiver> | null = null
  let openclawReceiver: ReturnType<typeof startOpenclawReceiver> | null = null
  const isBusySending = (): boolean => sending.size > 0 || (codexReceiver?.sending() ?? 0) > 0 || (codexAppReceiver?.sending() ?? 0) > 0 || (codexCliReceiver?.sending() ?? 0) > 0 || (openclawReceiver?.sending() ?? 0) > 0

  const closeNonServer = (): void => {
    // A lock a scanner holds for a moment must not stop the page from closing; the next start recovers the pid once this process is gone.
    try { messaging.close() } catch {}
    clearTimeout(codexWaitTimer)
    closeLan()
  }

  const finish = (): void => {
    if (isFinished) return
    isFinished = true
    if (movedTimer !== null) {
      clearTimeout(movedTimer)
      movedTimer = null
    }
    closeNonServer()
    boardWatch?.close()
    try { approvalWatcher?.close() } catch {}
    approvalWatcher = null
    if (wakeTimer !== null) clearTimeout(wakeTimer)
    for (const one of holdTimers.values()) clearTimeout(one)
    holdTimers.clear()
    for (const one of [...waiters]) one.drop()
    if (probeTimer !== null) clearInterval(probeTimer)
    if (fallbackTimer !== null) clearInterval(fallbackTimer)
    if (keepTimer !== null) clearTimeout(keepTimer)
    clearDeadline()
    server.close()
    server.closeAllConnections()
    o.onStop()
  }

  // A moved board ends once no tab waits for the link and each answer it gave has gone out, so none is cut off.
  const endMoved = (): void => { if (movedWaiting.size === 0 && movedSending === 0 && movedReleased) finish() }
  const sendMoved = (res: ServerResponse, body: object, status = 200): void => {
    if (res.destroyed) return void setImmediate(endMoved)
    movedSending += 1
    res.once('close', () => {
      movedSending -= 1
      setImmediate(endMoved)
    })
    json(res, status, body)
  }

  // The last answer a tab gets says how each message stands, and how each reply the board ran itself ended, so the tab knows
  // the words it may be the only one to have (#2146). The phone's page and the terminal board name no page: they keep no
  // words, and hear only that the board moved.
  const movedAnswer = (id: string, more: object): object => {
    const messages = id === '' ? [] : messaging.shown().map(one => ({ id: one.id, status: one.status }))
    const ran = id === '' ? [] : [...runEnds].map(([press, ok]) => ({ press, ok }))
    return { moved: true, ...more, ...(messages.length === 0 ? {} : { messaging: { messages } }), ...(ran.length === 0 ? {} : { replies: ran }) }
  }

  const replyMoved = (res: ServerResponse, id: string): void => {
    const reply = (): void => {
      movedPolls.delete(reply)
      if (res.destroyed) return
      const next = movedWaiting.delete(id) && performance.now() < movedNextEnds ? movedNext : ''
      if (next !== '') movedNext = ''
      sendMoved(res, movedAnswer(id, isRetiredPage(id) ? SUPERSEDED : next === '' ? {} : { next }))
    }
    // A live tab may already be polling when the newer server starts. When a link is coming, hold its answer for it or the grace deadline.
    if (isHandoffComing && !hasMovedTarget && movedWaiting.has(id)) {
      movedPolls.add(reply)
      res.once('close', () => { movedPolls.delete(reply) })
    } else reply()
  }

  const expireMoved = (): void => {
    movedWaiting.clear()
    for (const reply of movedPolls) reply()
    // An answer still going out gets until one second past the deadline, also when this runs late.
    setTimeout(finish, movedSending === 0 ? 0 : Math.max(0, movedDeadline + 1000 - performance.now()))
  }

  let versionTimer: ReturnType<typeof setInterval> | undefined
  // The daily check starts at the first look a page takes at the board (a read that names its page: the header identifies, it does
  // not authorize), not when the server is ready: the terminal board's route refresh sends the token only and starts nothing
  // (#1819). Then once and each hour after: cheap while the record is fresh, and a page left open for days still asks once a day.
  // It runs beside the requests and gives up after 2 s, so it never holds a page up.
  const startVersionCheck = (): void => {
    if (versionTimer !== undefined || isStopping || o.versionCheck !== true || o.addressFile === undefined) return
    const addressFile = o.addressFile
    const pass = (): void => void checkVersion(addressFile, clockNow, isVersionOff).finally(forgetPending)
    pass()
    versionTimer = setInterval(pass, o.versionCheckMs ?? 3_600_000)
    versionTimer.unref()
  }
  const stop = (moved = false): void => {
    if (isStopping) {
      if (!moved && isMoved) {
        isMoved = false
        if (movedReleased) finish()
      }
      return
    }
    isStopping = true
    isMoved = moved
    if (versionTimer !== undefined) clearInterval(versionTimer)
    // The Codex desktop app receiver lets go of its board connections; a turn it already started runs on in Codex.
    codexAppReceiver?.kill()
    // A closed Codex terminal window's receiver says goodbye before the store closes (#2037): a queued answer of a connection
    // that left keeps its text for the next board, and one with no saved goodbye would be refused there.
    const cliGoodbye = codexCliReceiver?.kill()
    openclawReceiver?.kill()
    const hasGoodbyes = codexReceiver !== null || cliGoodbye !== undefined
    const goodbyes = (): Promise<unknown> => Promise.race([Promise.all([codexReceiver?.close().catch(() => undefined), cliGoodbye?.catch(() => undefined)]), new Promise(done => setTimeout(done, 1500))])
    for (const id of [...approvals.keys()]) settleApproval(id, null)
    for (const one of approvals.values()) one.timers.forEach(clearTimeout)
    approvals.clear()
    if (isMoved) {
      pages.clear()
      for (const one of [...waiters]) one.wake()
      movedTimer = setTimeout(expireMoved, Math.max(0, movedDeadline - performance.now()))
      const released = (): void => {
        movedReleased = true
        closeNonServer()
        if (isMoved) endMoved()
        else finish()
      }
      if (!hasGoodbyes) released()
      else void goodbyes().then(released)
      return
    }
    if (!hasGoodbyes) {
      finish()
      return
    }
    // The receivers say goodbye to the board before they go, and the Codex program the daemon receiver runs is ended; the wait
    // is short.
    void goodbyes().then(finish)
  }

  // On the same port as the computer's page when it is free there, else on any.
  const listenLan = (address: string): Promise<{ url: string } | { note: string }> =>
    new Promise(done => {
      const token = randomBytes(16).toString('base64url')
      const lanServer = keepWaitingRequests(createServer((req, res) => {
        handle(req, res, true).catch(() => {
          if (!res.headersSent) json(res, 500, {})
        })
      }))
      const attempt = (at: number): void => {
        const fail = (error: NodeJS.ErrnoException): void => {
          // The first try's callback would fire too once the second one listens.
          lanServer.removeAllListeners('listening')
          if (at !== 0 && error.code === 'EADDRINUSE') return attempt(0)
          done({ note: o.s.serveLanFailed })
        }
        lanServer.once('error', fail)
        lanServer.listen(at, address, () => {
          lanServer.off('error', fail)
          lanServer.on('error', closeLan)
          const host = `${address}:${(lanServer.address() as AddressInfo).port}`
          lan = { server: lanServer, host, token, url: `http://${host}/?t=${token}`, lastSeen: Date.now() }
          done({ url: lan.url })
        })
      }
      attempt(port)
    })

  const openLan = (wanted: string | null): Promise<{ url: string } | { note: string }> => {
    // Asked again, it gives the same address with its 10 minutes counted afresh, so the code
    // just printed does not close before the phone opens it.
    if (lan !== null) {
      lan.lastSeen = Date.now()
      return Promise.resolve({ url: lan.url })
    }
    if (lanOpening !== null) return lanOpening
    const address = lanAddress(networkInterfaces(), wanted)
    if (address === null) return Promise.resolve({ note: wanted !== null && /^[\d.]+$/.test(wanted) ? o.s.serveLanNotOurs(wanted) : o.s.serveLanNone })
    lanOpening = listenLan(address).finally(() => {
      lanOpening = null
    })
    return lanOpening
  }

  // One reply at a time per session, in the background: the page asks for the board every 3
  // seconds and the answer comes with it, however long the agent takes.
  const send = (target: AgentTarget, reply: string, title: string, cardKey: string, press: string): { status: number; note: string } => {
    const plan = sendPlan(target, reply, process.platform === 'win32')
    if (plan === null) return { status: 409, note: o.s.serveSendNone(agentLabel(target.agent, o.s)) }
    const label = `${agentLabel(target.agent, o.s)} · ${title}`
    if (plan.cwd !== null && !isFolder(plan.cwd)) return { status: 409, note: o.s.serveSendFailed(label, o.s.serveFolderGone(basename(plan.cwd))) }
    const key = sendKey(target)
    if (sending.has(key)) return { status: 409, note: o.s.serveSendBusy }
    sending.add(key)
    sending.add(cardSendKey(cardKey))
    replies.delete(key)
    const ended = (result: Result): void => {
      replies.set(key, { ...result, at: Date.now(), key: cardKey, press })
      if (press !== '') runEnds.set(press, result.ok)
    }
    runSendPlan(plan, o.s, label)
      .then(ended)
      .catch((error: unknown) => ended({ ok: false, note: o.s.serveSendFailed(label, String(error)) }))
      .finally(() => { sending.delete(key); sending.delete(cardSendKey(cardKey)); wakeAll() })
    return { status: 202, note: o.s.serveQueued(label) }
  }

  // `isLan`: the request came to the page on the local network.
  const handle = async (req: IncomingMessage, res: ServerResponse, isLan = false): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const isPage = req.method === 'GET' && url.pathname === '/'
    const side = isLan ? lan : null
    if (isLan && side === null) return json(res, 404, {})
    const hosts = side === null ? localHosts(port) : [side.host]
    // The board's own window carries its one-use code after the # (`/#o=<code>`, #2273), so no title
    // shows it: the page trades it here for its session. Before the token check, as the page holds
    // none yet; a browser page always sends its Origin with a POST. A refusal for the request's shape
    // uses nothing up.
    if (url.pathname === '/api/redeem') {
      if (isLan) return json(res, 403, {})
      if (!hosts.includes((req.headers.host ?? '').toLowerCase())) return json(res, 421, {})
      if (req.method !== 'POST') return json(res, 405, {})
      const origin = text(req.headers.origin)
      if (origin === '' || !hosts.some(host => origin.toLowerCase() === `http://${host}`)) return json(res, 403, {})
      if (!/^application\/json\s*(?:;|$)/i.test(text(req.headers['content-type']))) return json(res, 415, {})
      if (isMoved) return json(res, 410, { moved: true })
      const body = await readBody(req)
      // The board may have moved while the body arrived: a moved board uses no code.
      if (isMoved) return json(res, 410, { moved: true })
      if (body === null) return json(res, 400, {})
      const session = redeemOpenCode(text(body.code))
      return session === '' ? json(res, 403, {}) : json(res, 200, { session })
    }
    if (!isLan && url.pathname.startsWith('/open/')) {
      if (!hosts.includes((req.headers.host ?? '').toLowerCase())) return json(res, 421, {})
      if (req.method !== 'GET') return json(res, 405, {})
      if (isMoved) return json(res, 410, { moved: true })
      if (/prefetch/i.test(text(req.headers['sec-purpose']) || text(req.headers.purpose))) return json(res, 403, {})
      // A link used, expired or never made (one from scrollback, or a model's earlier reply) gets the
      // page with no session, which says how to get a fresh link, not a bare refusal (#1650).
      const deadLink = (): void => {
        const nonce = randomBytes(16).toString('base64')
        res.writeHead(403, {
          ...HEADERS,
          'content-type': 'text/html; charset=utf-8',
          'content-security-policy': pagePolicy(nonce),
          'x-frame-options': 'DENY',
        })
        res.end(servePage(o.s, nonce, false, o.idleMs, o.language?.(), o.isLangOverridden?.() ?? false, ''))
      }
      const session = redeemOpenCode(url.pathname.slice('/open/'.length))
      if (session === '') return deadLink()
      const nonce = randomBytes(16).toString('base64')
      res.writeHead(200, {
        ...HEADERS,
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': pagePolicy(nonce),
        'x-frame-options': 'DENY',
      })
      res.end(servePage(o.s, nonce, false, o.idleMs, o.language?.(), o.isLangOverridden?.() ?? false, session))
      return
    }
    if (!isLan && isPage && !url.searchParams.has('t')) {
      if (!hosts.includes((req.headers.host ?? '').toLowerCase())) return json(res, 421, {})
      if (isMoved) return json(res, 410, { moved: true })
      const nonce = randomBytes(16).toString('base64')
      res.writeHead(200, {
        ...HEADERS,
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': pagePolicy(nonce),
        'x-frame-options': 'DENY',
      })
      res.end(servePage(o.s, nonce, false, o.idleMs, o.language?.(), o.isLangOverridden?.() ?? false, ''))
      return
    }
    const authNow = clockNow()
    const headerToken = isPage ? '' : text(req.headers['x-board-token'])
    const pageSession = !isLan && !isPage ? livePageSession(headerToken, authNow) : ''
    const isClientToken = side === null && !isPage && pageSession === '' && isSame(headerToken, token)
    const problem = requestProblem(
      {
        method: req.method ?? '',
        host: req.headers.host ?? '',
        origin: req.headers.origin ?? '',
        contentType: req.headers['content-type'] ?? '',
        token: isPage ? (url.searchParams.get('t') ?? '') : (pageSession !== '' ? token : headerToken),
      },
      hosts,
      side === null ? token : side.token,
    )
    if (problem !== null) return json(res, problem, {})
    if (req.method === 'POST' && url.pathname === '/api/moved-to' && (!isClientToken || req.headers.origin !== undefined)) return json(res, 403, {})
    // A press, a send, a message or a tidy can change the board: an open board request looks again once it is answered.
    // A connector's poll comes every 2 s per connector; only one that hands out a message, puts one back or changes its hold reason wakes it (replyMessage).
    if (req.method !== 'GET' && url.pathname !== '/api/messages/poll') res.once('finish', wakeAll)
    const replyMessage = (action: string, payload: Record<string, unknown>): void => {
      // A browser can send or dismiss a message, but cannot impersonate a receiving host adapter.
      if (!['send', 'dismiss'].includes(action) && (!isClientToken || req.headers.origin !== undefined)) return json(res, 403, {})
      try {
        // Only the board names the question an answer belongs to, from the card it drew (/api/act): a caller of this endpoint cannot.
        if (action === 'send' && payload.question !== undefined) throw new Error('UNKNOWN_FIELD')
        // A read on this computer outside the page (the terminal board, --json) settles the answers a turn ended without
        // taking, with the board's own view and save, as the page's read does (#2431). The page on the network never gets here.
        if (action === 'settle') {
          messaging.snapshot(Date.now(), o.reports?.(false), doneSettle(o.view()))
          return json(res, 200, { ok: true })
        }
        const heldBefore = action === 'poll' ? messaging.holdReasonOf(payload.connection) : undefined
        const turnBefore = action === 'poll' ? messaging.turnRunningOf(payload.connection) : undefined
        const result = messaging.act(action, payload, Date.now(), action === 'expect' || action === 'peer-send' ? o.reports?.() : undefined, isStopping)
        // A poll that changes why its receiver holds messages (#1511) or whether a Claude turn runs (#2667) wakes waiting pages.
        const polled = result as { messages?: unknown[]; putBack?: boolean }
        if (action === 'poll' && ((polled.messages?.length ?? 0) > 0 || polled.putBack === true || messaging.holdReasonOf(payload.connection) !== heldBefore || messaging.turnRunningOf(payload.connection) !== turnBefore)) res.once('finish', wakeAll)
        return json(res, 200, result)
      }
      catch (error) {
        if (error instanceof Error && error.message === 'BOARD_STOPPING') return json(res, 503, { error: 'BOARD_STOPPING' })
        // A temporary file lock is storage unavailability, not a stale binding.
        // The owner's lease-bounded poller retries, and the Claude receiver its last receipt (#2649); a send does not.
        const code = (error as { code?: unknown } | null)?.code
        if (['EPERM', 'EBUSY', 'EAGAIN'].includes(String(code))) return json(res, 503, { error: 'MESSAGE_STORE_BUSY' })
        return json(res, 409, { error: error instanceof Error ? error.message : 'MESSAGE_FAILED' })
      }
    }
    // Read before the board is asked whether it moved: a request that came before the move and arrived whole after it is answered
    // like any later one (#2146).
    // The Done archive press has a budget of its own, on the computer only, and one over it is told so (Codex on #2534).
    const body = req.method !== 'POST' ? null : url.pathname === '/api/archive-shown' ? await readBodyOf(req, isLan ? MAX_BODY : ARCHIVE_SHOWN_MAX_BODY, ARCHIVE_SHOWN_DRAIN_MAX) : await readBody(req)
    if (body === 'large') return json(res, 413, { ok: false, note: o.s.archiveShownTooLarge })
    if (isMoved) {
      if (!isLan && req.method === 'GET' && url.pathname === '/api/board') {
        return replyMoved(res, pageIdOf(req.headers))
      }
      if (req.method === 'POST') {
        if (body === null) return json(res, 400, {})
        if (url.pathname === '/api/moved-to') {
          const next = openSealedLink(o.linkKey, body.sealed)
          if (!MOVED_LINK.test(next) || typeof body.endsAt !== 'number') return sendMoved(res, {}, 400)
          const grace = movedDeadline - performance.now()
          if (!isMoved || hasMovedTarget || movedWaiting.size === 0 || grace <= 0) return sendMoved(res, {}, 409)
          // Both boards read the same clock. A link that came too late is refused, and the tab gets the moved notice now.
          const left = body.endsAt - Date.now() - MOVED_LOAD_MS
          hasMovedTarget = true
          movedNext = next
          movedNextEnds = performance.now() + left
          if (movedTimer !== null) clearTimeout(movedTimer)
          movedTimer = setTimeout(expireMoved, grace)
          sendMoved(res, {}, left > 0 ? 200 : 409)
          for (const reply of movedPolls) reply()
          return
        }
        if (!isLan && url.pathname === '/api/page-gone') {
          const id = pageIdOf(req.headers)
          if (id !== '') movedWaiting.delete(id)
          return sendMoved(res, {})
        }
        if (url.pathname === '/api/close') {
          if (body.moved === true) {
            // Only ever turned on: a launcher with no link must not cancel another one's.
            if (body.handoff === true) isHandoffComing = true
            return sendMoved(res, { waiting: movedWaiting.size })
          }
          res.once('finish', () => setImmediate(() => stop(false)))
          return json(res, 200, {})
        }
        // Before closeNonServer() closes messaging, let codexReceiver disconnect and any in-flight receipt finish cleanly (#1335).
        if (!isLan && !movedReleased && url.pathname.startsWith('/api/messages/')) {
          const action = url.pathname.slice('/api/messages/'.length)
          if (['disconnect', 'receipt', 'mailbox-accept', 'mailbox-ack'].includes(action)) {
            return replyMessage(action, body)
          }
        }
      }
      return sendMoved(res, { moved: true }, 410)
    }
    if (!isLan && isPage) loadedAt = Date.now()
    let isReplaced = false
    if (!isLan && req.method === 'GET' && url.pathname === '/api/board' && pageIdOf(req.headers) !== '') {
      const now = Date.now()
      const id = pageIdOf(req.headers)
      const rawSecret = text(req.headers['x-board-approve'])
      // Even if retired's FIFO bound forgot an old id, an unseen page presenting an unrecognised approval secret
      // cannot allocate a new pageSeq or displace a live keyed page (#1474).
      if (isRetiredPage(id) || (!pages.has(id) && rawSecret !== '' && secretOf(req.headers, now) === '')) {
        // A retired page already dropped its secrets when it left or was replaced; keep its late poll
        // from allocating a fresh pageSeq or disturbing any other page's secret (#1378).
        isReplaced = true
        pages.delete(id)
      } else {
        const mine = pages.get(id)?.seq ?? ++pageSeq
        const superseded = activeMaxSeq > mine || [...pages.entries()].some(([other, one]) => other !== id && one.seq > mine && now - one.at < PAGE_STALE_MS)
        isReplaced = superseded
        if (isReplaced) {
          pages.delete(id)
          retirePage(id)
          dropPageSecrets(id)
        } else {
          pages.set(id, { seq: mine, at: now, visible: req.headers['x-board-visible'] !== '0' })
          messaging.codexWait.page(id, req.headers['x-board-visible'] !== '0', undefined, now)
          // A newer page: an older one waiting on the board hears now that it was replaced.
          if (mine > activeMaxSeq) { activeMaxSeq = mine; wakeAll() }
          // Any secret bound to an older page is retired once a newer page asks for the board (#1378).
          dropOlderSecrets(id, mine, now)
        }
      }
      // A page asking with its secret keeps it; only a visible one counts as watching for approvals.
      const held = isReplaced ? undefined : pageSecrets.get(secretOf(req.headers, now))
      if (held !== undefined) {
        if (held.page === '') {
          held.page = id
          held.seq = pages.get(id)!.seq
        }
        held.seen = now
        if (req.headers['x-board-visible'] !== '0') held.watched = now
      }
      // Pages that stopped asking long ago (a crashed window) are forgotten, but never the newest: a page back from
      // sleep must find its board, not be told it moved and close itself (#2141). A page forgotten is retired, so an
      // older one that comes back is still superseded and never takes the newest page's place.
      if (pages.size > PAGE_FORGET_OVER) {
        for (const [other, one] of pages) {
          if (now - one.at <= PAGE_FORGET_MS || one.seq >= activeMaxSeq) continue
          pages.delete(other)
          retirePage(other)
          dropPageSecrets(other)
        }
      }
    }
    // A hidden tab waiting on the board (#359) is not someone using it: a tab left open behind others does not keep an idle
    // server, or the address a phone was given, alive. Nor is what a hidden tab loads on its own as the board changes: a
    // folded shelf's rows, the notes a search or an open box needs (GET /api/item, #2468). A tab in sight still counts while
    // it waits, so the server does not go while someone reads the board; so do loading the page, a request for the whole
    // board and every press.
    const isHiddenGet = req.method === 'GET' && req.headers['x-board-visible'] === '0'
    const isWaitingAsk = isHiddenGet && ((url.pathname === '/api/board' && req.headers['x-board-wait'] === '1') || url.pathname === '/api/item')
    if (!url.pathname.startsWith('/api/messages/') && !isWaitingAsk) {
      lastSeen = Date.now()
      if (side !== null) side.lastSeen = lastSeen
    }
    if (isPage) {
      const nonce = randomBytes(16).toString('base64')
      res.writeHead(200, { ...HEADERS, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': pagePolicy(nonce), 'x-frame-options': 'DENY' })
      res.end(servePage(o.s, nonce, isLan, o.idleMs, o.language?.(), o.isLangOverridden?.() ?? false, ''))
      return
    }
    if (req.method === 'GET') {
      if (url.pathname === '/api/agents' && o.agents !== undefined) {
        try {
          if (url.searchParams.has('agent') || url.searchParams.has('action')) {
            if (isLan) return json(res, 403, {})
            const result = await o.agents.preview(url.searchParams.get('agent'), url.searchParams.get('action'))
            return json(res, result.status, result)
          }
          // What the cards offer Send from; a message store that cannot be read is no live connection.
          let link
          try {
            const { connections, mailboxes, sidecar, holds } = messaging.snapshot(Date.now())
            link = { connections, mailboxes, sidecar, holds, stateOfSession: sessionStates(o.view(), connections, Date.now()) }
          } catch {}
          const rows = await o.agents.rows(link, isLan ? null : o.routes)
          // A note may name a folder or a command of this computer; only the one that says to send a message leaves it.
          return json(res, 200, { rows: isLan ? rows.map(row => ({ agent: row.agent, name: row.name, state: row.state, button: null, ...(isMendedByMessage(row.facts?.reports) ? { note: row.note } : {}) })) : rows })
        } catch (error) {
          return json(res, 409, { note: o.failure(error, isLan) ?? o.s.settingsAgentsReadFailed })
        }
      }
      if (url.pathname === '/api/board') {
        // An older page stops asking: it shows one line that the board moved to the newer page (#265).
        if (isReplaced) return json(res, 200, movedAnswer(pageIdOf(req.headers), SUPERSEDED))
        boardAskedAt = Date.now()
        if (!isLan && pageIdOf(req.headers) !== '') startVersionCheck()
        // A file the board cannot read is named on the page, which would otherwise say it is offline. The page
        // is always the grouped one; the old ?group=agent address asks for what every address gets now.
        const ifNoneMatch = req.headers['if-none-match']
        // Readers that compare complete snapshots can explicitly request the older, unfolded representation.
        const projectModel = url.searchParams.get('shelves') === 'all' ? listModel : pageListModel
        // Answers with the board, or with the note of a file it could not read; an unchanged board is
        // answered (304) only when isLast, and otherwise left waiting. Says whether it answered.
        const answer = (isLast: boolean): boolean => {
          try {
            const now = Date.now()
            const view = o.view(true)
            // Only the computer's own page settles answers a turn did not take (#2431): the page on the network has no
            // messaging, and its reads change no message.
            const state = messaging.snapshot(now, o.reports?.(false), isLan ? undefined : doneSettle(view))
            const group = { now, repoOf, versions: { board: boardVersion, package: packageVersion }, unreadable: view.unreadable ?? [], ...(olderScript === undefined ? {} : { olderScript }), ...updateOf(isLan), hasLostMessages: messaging.hasLostMessages(now) }
            // The page on the network learns only that an approval waits: no command, no button, no off-switch or refusal.
            if (!isLan) refreshApprovalFiles(now)
            const refusal = !isLan ? formatRefusal(rawRefusal, lastPassedAskAt, o.s) : undefined
            const approvalsShown = approvalsPayload([...approvals.values()].map(one => one.item), view, isLan, !isLan && secretOf(req.headers, now) !== '', o.s, { isLockdown: isApprovalOff, isOff: !isLan && isUserOff, refusal })
            const payload = { model: projectModel(serveModel(view, o.pending(false), o.s, sending, isLan, cardMessages(state, isLan), o.allowResume, group, o.routes)), replies: [...replies.values()], messaging: isLan ? undefined : state, barStyle: o.barStyle?.() ?? 'ink', lang: o.language?.() ?? 'auto', now, ...(approvalsShown === undefined ? {} : { approvals: approvalsShown }), ...(isLan || o.addressFile === undefined ? {} : { versionCheck: { isOff: pendingOf(o.addressFile).isOff } }), ...(!isLan && front !== null && now < front.until ? { front: front.mark } : {}) }
            // The page already compares its clock at minute precision. Keep that refresh boundary
            // without treating each millisecond as changed content; replies and receipts stay exact.
            // A lease a connected session renews every 2 s is no change either (#2679): a connection whose lease
            // ran out is already out of the snapshot, and what a lease means for a row is in the model.
            const steady = { ...payload, messaging: payload.messaging === undefined ? undefined : JSON.stringify(payload.messaging, (key, value) => LEASE_KEYS.has(key) ? undefined : value) }
            const fingerprint = JSON.stringify(steady, (key, value) => key === 'now' ? Math.floor(value / 60000) : value)
            const etag = `W/"${createHash('sha256').update(fingerprint).digest('hex')}"`
            const matches = ifNoneMatch?.split(',').some(value => value.trim() === '*' || value.trim().replace(/^W\//, '') === etag.slice(2))
            if (matches) {
              if (!isLast) return false
              res.writeHead(304, { ...HEADERS, etag })
              res.end()
              return true
            }
            res.writeHead(200, { ...HEADERS, etag, 'content-type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify(payload))
            return true
          } catch (error) {
            const note = o.failure(error, isLan)
            if (note === null) {
              process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`)
              json(res, 500, { note: o.s.pressFailed })
              return true
            }
            json(res, 409, { note })
            return true
          }
        }
        // The keep timer's stand-down counts from the request and from an answer of the board the page received: one
        // whose write ended. A request the page dropped (a closed tab's open request) answered nothing, one told the page
        // moved or left (as /api/page-gone does to a closing tab's) read no board, a board answer still being written
        // when the tab closed reached no page, and one whose write ended after the page said it left reached a page that
        // asks no more, so none of them holds the timer back (Codex rounds 6 to 9).
        let isBoardAnswer = false
        const askingPage = isLan ? '' : pageIdOf(req.headers)
        res.once('finish', () => { if (isBoardAnswer && (askingPage === '' || !isRetiredPage(askingPage))) boardAskedAt = Date.now() })
        const answerBoard = (isLast: boolean): boolean => {
          const isAnswered = answer(isLast)
          if (isAnswered) isBoardAnswer = true
          return isAnswered
        }
        // Only a page that holds the board it would be answered with waits; the terminal board and scripts never do.
        const wantsWait = req.headers['x-board-wait'] === '1' && ifNoneMatch !== undefined && !isStopping
        if (answerBoard(!wantsWait)) return
        const waitingNow = Date.now()
        holdBoard(res, { id: askingPage, secret: isLan ? '' : secretOf(req.headers, waitingNow), isVisible: req.headers['x-board-visible'] !== '0', isLan }, () => answerBoard(false), () => answerBoard(true))
        return
      }
      // One item whole, by its key, when the page opens it (#2143): the list carries one line of its notes.
      if (url.pathname === '/api/item') {
        if (isReplaced) return json(res, 200, { moved: true })
        try {
          const now = Date.now()
          const view = o.view(true)
          const state = messaging.snapshot(now, o.reports?.(false), isLan ? undefined : doneSettle(view))
          const group = { now, repoOf, versions: { board: boardVersion, package: packageVersion }, unreadable: view.unreadable ?? [], ...(olderScript === undefined ? {} : { olderScript }), ...updateOf(isLan), hasLostMessages: messaging.hasLostMessages(now) }
          const model = serveModel(view, o.pending(false), o.s, sending, isLan, cardMessages(state, isLan), o.allowResume, group, o.routes)
          const shelf = url.searchParams.get('shelf')
          if (shelf !== null) {
            const rows = shelfOf(model, shelf)
            return rows === null ? json(res, 404, {}) : json(res, 200, rows)
          }
          // A search asks for every note the list cut, at once.
          if (url.searchParams.get('notes') === 'cut') return json(res, 200, { notes: cutNotes(model) })
          const item = itemOf(model, url.searchParams.get('key') ?? '')
          return item === null ? json(res, 404, {}) : json(res, 200, { item })
        } catch (error) {
          const note = o.failure(error, isLan)
          if (note === null) {
            process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`)
            return json(res, 500, { note: o.s.pressFailed })
          }
          return json(res, 409, { note })
        }
      }
      // Only the board script on the computer asks; the answer names progress.md's path.
      // wantsKeyedPage: approvals are in use and no open page can answer them, so the board script
      // opens one with a key rather than pointing at a page that cannot. A paired page that is only
      // hidden still can; before any host asked, the page that is open is enough.
      if (url.pathname === '/api/ping' && !isLan) {
        if (!isClientToken) return json(res, 403, {})
        // An agy TUI turn-end hold names its session's mailbox with each look (#2045); the board remembers it for a few seconds, in memory only,
        // and forgets it at once when the hold's last look says it ended.
        const hold = req.headers['x-board-hold']
        if (typeof hold === 'string') {
          const now = Date.now()
          const wasOn = messaging.holdUntil(hold, now) !== null
          const wasLong = messaging.holdIsLong(hold, now)
          // The hook's own hold (#2045): an old hold's end word leaves a newer hold of the same session reading `now`.
          const runHeader = req.headers['x-board-hold-run']
          const run = typeof runHeader === 'string' && /^[0-9a-f]{1,32}$/.test(runHeader) ? runHeader : ''
          if (req.headers['x-board-hold-end'] === '1') messaging.holdEnd(hold, run)
          else messaging.holdLook(hold, now, req.headers['x-board-hold-long'] === '1', run)
          watchHold(hold, wasOn, now)
          // Two holds of one session, one long and one not, can look for a moment: when the newest live one changes kind, the
          // line stays `now` but the card's text changes, so the pages that wait are woken too.
          if (messaging.holdIsLong(hold, now) !== wasLong) wakeAll()
        }
        return json(res, 200, { ...o.ping, version: boardVersion, sending: [...sending].filter(one => !one.startsWith('card:')).length + (codexReceiver?.sending() ?? 0) + (codexAppReceiver?.sending() ?? 0) + (codexCliReceiver?.sending() ?? 0) + (openclawReceiver?.sending() ?? 0), pageAgo: pageAgo(Date.now()), pageHeardAgo: pageHeardAgo(Date.now()), wantsKeyedPage: o.open !== undefined && !isApprovalOff && (hasAsked || isUserOff || isSwitchWanted) && !hasLiveSecret(Date.now()) })
      }
      return json(res, 404, {})
    }
    if (body === null) return json(res, 400, {})
    if (url.pathname === '/api/open-link') {
      if (isLan || !isClientToken || req.headers.origin !== undefined) return json(res, 403, {})
      const code = mintOpenLink(clockNow())
      if (code === null) return json(res, 503, { error: 'busy' })
      return json(res, 200, { url: `http://127.0.0.1:${port}/open/${code}` })
    }
    // A board command brings this board's window forward (#2141): a fresh mark goes to the pages
    // with the board (the answer to any POST wakes the waiting ones), and the command looks for it
    // in the windows' titles.
    if (url.pathname === '/api/front') {
      if (isLan || !isClientToken || req.headers.origin !== undefined) return json(res, 403, {})
      front = { mark: randomBytes(6).toString('hex'), until: Date.now() + FRONT_MARK_MS }
      return json(res, 200, { mark: front.mark })
    }
    if (url.pathname === '/api/page-gone' && !isLan) {
      // The page is gone for good: a poll of it that was already on its way must not bring it back as an open page.
      // Its approval secret retires at once so /api/ping asks for a keyed page right away (#1378).
      const gone = pageIdOf(req.headers)
      if (pages.get(gone)?.seq === activeMaxSeq) messaging.codexWait.page(gone, false, [], Date.now())
      pages.delete(gone)
      if (gone !== '') {
        retirePage(gone)
        dropPageSecrets(gone)
      }
      loadedAt = 0
      return json(res, 200, {})
    }
    if (url.pathname === '/api/open' || url.pathname === '/api/approvals/ask' || url.pathname === '/api/approvals/pair' || url.pathname === '/api/approvals/switch' || url.pathname === '/api/version-check/switch' || url.pathname === '/api/approvals/drawn' || url.pathname === '/api/approvals/press') {
      // Never from the page on the network.
      if (isLan) return json(res, 403, {})
      const now = Date.now()
      // The host's hook asks, as a script on the computer: a web page always sends an Origin.
      if (url.pathname === '/api/approvals/ask') {
        if (!isClientToken || req.headers.origin !== undefined) return json(res, 403, {})
        const ask = readAsk(body)
        if (ask === null) return json(res, 400, {})
        // No decision where the host would not ask the person: refused, and nothing is shown.
        if (!isAskingMode(ask.mode)) return json(res, 403, {})
        hasAsked = true
        lastPassedAskAt = Math.max(lastPassedAskAt, clockNow())
        // Approvals turned off (by replay lockdown or the page switch), or too many kept: the host asks in its own window.
        if (isApprovalOff || (o.addressFile !== undefined && isOffMarkerAt(o.addressFile))) return json(res, 200, {})
        for (const [id, one] of [...approvals]) {
          if (approvals.size < APPROVAL_MAX) break
          if (one.answer !== undefined) continue
          one.timers.forEach(clearTimeout)
          approvals.delete(id)
        }
        if (approvals.size >= APPROVAL_MAX) return json(res, 200, {})
        const item = approvalOf(ask, randomBytes(12).toString('base64url'), now, homedir(), isWindows, o.s)
        const pending: Pending = { item, timers: [] }
        approvals.set(item.id, pending)
        wakeAll()
        // No turn, or no page in front of the person that can answer it: the host asks at once.
        if (item.state === 'window' || !isWatched(now)) {
          settleApproval(item.id, null)
          return json(res, 200, {})
        }
        // The answer can take 30 seconds: the headers go now, so the hook tells a board that waits
        // from one that hangs, and gives up on the second within seconds.
        res.writeHead(200, { ...HEADERS, 'content-type': 'application/json; charset=utf-8' })
        res.flushHeaders()
        await new Promise<void>(done => {
          let isDone = false
          pending.answer = decision => {
            if (isDone) return
            isDone = true
            res.end(JSON.stringify(decision === null ? {} : { decision }))
            done()
          }
          // The page did not say it drew it: nobody is looking, so the host asks.
          pending.timers.push(setTimeout(() => { if (approvals.get(item.id)?.item.state === 'asking') settleApproval(item.id, null) }, o.approvalTimes?.drawMs ?? APPROVAL_DRAW_MS))
          pending.timers.push(setTimeout(() => settleApproval(item.id, null), o.approvalTimes?.pressMs ?? APPROVAL_PRESS_MS))
          // The hook went away (its host answered in its own window, or stopped): the item goes.
          res.on('close', () => {
            if (isDone) return
            isDone = true
            const left = approvals.get(item.id)
            if (left !== undefined) {
              left.timers.forEach(clearTimeout)
              approvals.delete(item.id)
              // Its buttons leave the page now.
              wakeAll()
            }
            done()
          })
        })
        return
      }
      if (url.pathname === '/api/open') {
        // Only the board script on the computer asks the board to open its page.
        if (!isClientToken || req.headers.origin !== undefined) return json(res, 403, {})
        // The outcome stays known for a moment, so a launcher that lost this answer can ask again.
        if (typeof body.waitHandoff === 'string') return json(res, 200, { isRedeemed: await (handoffWaits.get(body.waitHandoff) ?? false) })
        // No tab will load the link: it goes, and the launch it held, so the window opened instead is not taken for a second
        // one. With '', every handoff link goes: the answer with the code was lost. The answer says if a tab had loaded it.
        if (typeof body.dropHandoff === 'string') {
          for (const code of body.dropHandoff === '' ? [...handoffWaits.keys()] : [body.dropHandoff]) {
            if (!handoffWaits.has(code) || handoffLoaded.has(code)) continue
            redeemWaiters.delete(code)
            openLinks.delete(code)
            launching.delete(code)
          }
          return json(res, 200, { isRedeemed: handoffLoaded.has(body.dropHandoff) })
        }
        if (o.open === undefined && body.handoff !== true) return json(res, 404, {})
        // A launch under way (#2141): a command that asks starts no second window, and hears that a
        // window was started.
        if (body.skipIfLaunching === true && isLaunching(Date.now())) return json(res, 200, { isOpen: true, hasTried: true, isRedeemed: false })
        for (const [key, one] of pairKeys) if (one.until < now) pairKeys.delete(key)
        // A used key stays known until it expires, so it is never pushed out early; past this many
        // in two minutes, or with approvals off, the page opens with no key.
        // A handoff link goes to whoever holds the token, so it carries none (#2146): only a window the board opens does.
        const key = body.handoff === true || isApprovalOff || pairKeys.size >= 16 ? '' : randomBytes(24).toString('base64url')
        if (key !== '') pairKeys.set(key, { until: now + APPROVAL_KEY_MS, secret: '' })
        const openCode = mintOpenLink(clockNow(), key)
        if (openCode === null) {
          pairKeys.delete(key)
          return json(res, 503, { error: 'busy' })
        }
        if (body.handoff === true) {
          const waitMs = o.openRedeemMs ?? OPEN_REDEEM_MS
          const endsAt = Date.now() + waitMs
          // The old tab is the window this launch brings: until it loads the link or the link goes, a command that
          // asks starts no second one (#2141).
          launching.set(openCode, Infinity)
          handoffWaits.set(openCode, new Promise<boolean>(done => {
            const timer = setTimeout(() => {
              handoffWaits.delete(openCode)
              redeemWaiters.delete(openCode)
              openLinks.delete(openCode)
              launching.delete(openCode)
              done(false)
            }, waitMs).unref()
            redeemWaiters.set(openCode, () => {
              redeemWaiters.delete(openCode)
              launching.delete(openCode)
              clearTimeout(timer)
              // A fast tab can redeem before the launcher asks for the outcome, and the answer to its first ask can be lost.
              handoffLoaded.add(openCode)
              setTimeout(() => {
                handoffWaits.delete(openCode)
                handoffLoaded.delete(openCode)
              }, HANDOFF_KEEP_MS).unref()
              done(true)
            })
          }))
          return json(res, 200, { url: `http://127.0.0.1:${port}/open/${openCode}`, endsAt })
        }
        let isRedeemed = false
        const redeemed = new Promise<void>(done => redeemWaiters.set(openCode, () => { isRedeemed = true; done() }))
        launching.set(openCode, Infinity)
        const tried = await o.open?.(`http://127.0.0.1:${port}/#o=${openCode}${key === '' ? '' : `&k=${key}`}`, body.asApp === true).catch(() => false)
        // An 'unknown' launch may still bring a window: like 'started', its link and key are kept
        // until the window loads them or they expire (OPEN_LINK_MS, APPROVAL_KEY_MS), and the caller
        // launches no second window (#2141).
        const isOpen = tried === true || tried === 'started' || tried === 'unknown'
        if (isOpen && !isRedeemed) launching.set(openCode, Date.now() + (o.openingMs ?? OPENING_MS))
        else launching.delete(openCode)
        // A launcher that said yes is no proof of a window: a caller that asks (`waitRedeem`) hears
        // "opened" only when this window loaded its page, and prints a link otherwise. One that does
        // not ask gets the answer at once.
        if (isOpen && !isRedeemed && body.waitRedeem === true) {
          let timer: ReturnType<typeof setTimeout> | undefined
          await Promise.race([redeemed, new Promise<void>(done => { timer = setTimeout(done, o.openRedeemMs ?? OPEN_REDEEM_MS) })])
          clearTimeout(timer)
        }
        redeemWaiters.delete(openCode)
        if (!isOpen) {
          if (key !== '') {
            // No window opened, yet the key or link was used: whoever read it from the opener's command line
            // paired with it or redeemed it, and it was not the person's page. Approvals go off, as for a key used twice.
            if (pairKeys.get(key)?.secret || openLinks.get(openCode)?.used) turnApprovalsOff()
            pairKeys.delete(key)
          }
          openLinks.delete(openCode)
        }
        // `hasTried`: this computer's browsers were tried and none opened, so the caller does not
        // try them again (a second window when a launcher reported an error after all).
        return json(res, 200, { isOpen, hasTried: tried !== null, isRedeemed })
      }
      // The rest are the page's own. The Origin check only turns away a careless caller, as any
      // program can send one: the one-time key and the page secret are what count.
      if (req.headers.origin === undefined) return json(res, 403, {})
      if (url.pathname === '/api/approvals/pair') {
        const page = pageIdOf(req.headers)
        const key = text(body.key)
        const known = key === '' ? undefined : pairKeys.get(key)
        // Only in time: a key read later from a browser's history opens nothing.
        if (isApprovalOff || known === undefined || known.until < now) return json(res, 403, { note: isApprovalOff ? o.s.approvalOff : o.s.approvalNoSecret })
        // A key used twice: another program read it, from the browser's command line, and one of
        // the two pages is not the person's. Neither may answer, and approvals stay off until the
        // board restarts. Checked before rejecting a retired page so a replay there still shuts down.
        if (known.secret !== '') {
          turnApprovalsOff()
          return json(res, 403, { note: o.s.approvalOff })
        }
        if (page === '' || isRetiredPage(page)) return json(res, 403, { note: o.s.approvalNoSecret })
        const secret = randomBytes(24).toString('base64url')
        known.secret = secret
        const seq = page !== '' ? (pages.get(page)?.seq ?? ++pageSeq) : 0
        if (seq > activeMaxSeq) activeMaxSeq = seq
        if (page !== '' && !pages.has(page)) pages.set(page, { seq, at: now, visible: false })
        dropOlderSecrets(page, seq, now)
        if (pageSecrets.size >= 16) pageSecrets.delete(pageSecrets.keys().next().value as string)
        // Counted as watching only once the page asks for the board while it is in front.
        pageSecrets.set(secret, { page, seq, pairedAt: now, seen: now, watched: 0 })
        return json(res, 200, { secret })
      }
      const secret = secretOf(req.headers, now)
      if (secret === '') {
        // The switch is drawn on every local page, so one that holds no secret asks for a keyed page.
        if ((url.pathname === '/api/approvals/switch' || url.pathname === '/api/version-check/switch') && !isApprovalOff) {
          isSwitchWanted = true
          return json(res, 403, { note: url.pathname === '/api/approvals/switch' ? o.s.approvalSwitchNoSecret : o.s.versionSwitchNoSecret })
        }
        return json(res, 403, { note: isApprovalOff ? o.s.approvalOff : o.s.approvalNoSecret })
      }
      if (url.pathname === '/api/version-check/switch') {
        if (isApprovalOff) return json(res, 403, { note: o.s.approvalOff })
        if (typeof body.enabled !== 'boolean') return json(res, 400, {})
        let saved: ReturnType<NonNullable<typeof o.setVersionCheck>> | undefined
        // A settings file that cannot be read or written throws: the press says it could not save, and names a held lock (#2632).
        let heldLock: string | null = null
        try { saved = o.setVersionCheck?.(body.enabled) } catch (error) {
          if ((error as { code?: unknown } | null)?.code === 'SETTINGS_LOCKED') heldLock = o.failure(error, isLan)
        }
        // Read again whatever the save said: a failure after the new file was in place still changed it.
        forgetPending()
        if (saved?.result !== 'ok') return json(res, 409, { note: heldLock ?? o.s.versionSwitchFailed })
        // Turned on again, the day's check runs now rather than at the next hour, once a page has started the check.
        if (body.enabled && versionTimer !== undefined && o.addressFile !== undefined) void checkVersion(o.addressFile, clockNow, isVersionOff).finally(forgetPending)
        const lockNote = saved.lockLeft === undefined ? '' : ` ${o.s.settingsLockLeft(saved.lockLeft)}`
        return json(res, 200, { isOff: !body.enabled, note: o.s.settingsChanged(o.s.settingsVersionCheck, body.enabled ? o.s.settingsOn : o.s.settingsOff) + lockNote, ...(saved.lockLeft === undefined ? {} : { lockLeft: true }) })
      }
      if (url.pathname === '/api/approvals/switch') {
        // A switch that failed leaves the marker as the hook reads it: if it is there, the hook is off, so the board is too.
        const failedSwitch = (addressFile: string): void => {
          isUserOff = isOffMarkerAt(addressFile)
          if (isUserOff) for (const [id, one] of [...approvals]) if (one.answer !== undefined) settleApproval(id, null)
          json(res, 409, { note: o.s.approvalSwitchFailed })
        }
        if (isApprovalOff) return json(res, 403, { note: o.s.approvalOff })
        if (typeof body.enabled !== 'boolean') return json(res, 400, {})
        if (o.addressFile === undefined) return json(res, 409, { note: o.s.approvalSwitchFailed })
        if (body.enabled === false) {
          if (!writeOffMarker(o.addressFile, new Date(clockNow()).toISOString())) return failedSwitch(o.addressFile)
          hasAsked = true
          isUserOff = true
          isApprovalFilesDirty = false
          lastApprovalFilesReadAt = now
          for (const [id, one] of [...approvals]) if (one.answer !== undefined) settleApproval(id, null)
          return json(res, 200, { isOff: true, note: o.s.settingsChanged(o.s.settingsApprovals, o.s.settingsOff) })
        }
        if (!removeOffMarker(o.addressFile)) return failedSwitch(o.addressFile)
        hasAsked = true
        isUserOff = false
        isApprovalFilesDirty = false
        lastApprovalFilesReadAt = now
        return json(res, 200, { isOff: false, note: o.s.settingsChanged(o.s.settingsApprovals, o.s.settingsOn) })
      }
      if (url.pathname === '/api/approvals/drawn') {
        // The page drew these, as they were: only then does the hook keep waiting for a press.
        const drawn: unknown[] = Array.isArray(body.items) ? body.items : []
        for (const one of drawn) {
          if (one === null || typeof one !== 'object') continue
          const seen = one as Record<string, unknown>
          const pending = approvals.get(text(seen.id))
          if (pending === undefined || pending.answer === undefined || pending.item.state !== 'asking' || text(seen.turn) !== pending.item.turn || text(seen.state) !== 'asking') continue
          pending.item = { ...pending.item, state: 'shown' }
        }
        return json(res, 200, {})
      }
      if (url.pathname === '/api/approvals/press') {
        const press = readPress(body)
        if (press === null) return json(res, 400, {})
        // A reason over the limit is refused whole, never cut before the agent reads it (#2496).
        const tooLong = reasonTooLongNote(press, o.s)
        if (tooLong !== '') return json(res, 409, { note: tooLong })
        // A page paired a moment ago waits out the grace window: if its key was stolen, the real
        // page's own use of the key turns approvals off before this page can press.
        const wait = graceMs - (now - (pageSecrets.get(secret)?.pairedAt ?? now))
        if (wait > 0) return json(res, 425, { note: o.s.approvalTooSoon(Math.ceil(wait / 1000)) })
        const pending = approvals.get(press.id)
        // An answered, ended or fallen-back request, or one drawn at another turn or state.
        if (pending === undefined || pending.answer === undefined || pressProblem(pending.item, press) !== null) return json(res, 409, { note: o.s.approvalChanged })
        const item = pending.item
        const session = `${item.agent}:${item.session}`
        const view = o.view()
        // The first press for a session waits for the person's confirm on the page.
        if (!confirmed.has(session) && !press.isConfirmed) return json(res, 428, { needsConfirm: true, note: o.s.approvalConfirm(agentLabel(item.agent, o.s), approvalTitle(view, item.agent, item.session, o.s)) })
        confirmed.add(session)
        settleApproval(item.id, decisionOf(item, press, o.s))
        try {
          const place = approvalPlace(view, item.agent, item.session)
          o.journal?.({ project: place?.project || o.s.uncategorized, task: place?.task || agentLabel(item.agent, o.s), step: journalStep(item, press.behavior, o.s) })
        } catch (error) {
          // The decision already went to the host; a journal line that could not be written is said.
          process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`)
        }
        return json(res, 200, { note: press.behavior === 'allow' ? o.s.approvalAllowed : o.s.approvalDenied })
      }
      return json(res, 404, {})
    }
    if (url.pathname === '/api/messages/codex-wait') {
      if (isLan || !isClientToken || req.headers.origin !== undefined) return json(res, 403, {})
      if (req.aborted || res.destroyed) return
      const { session, hostTurn, started, questionToken } = body
      const now = Date.now()
      if (!isHostTurn(session) || !isHostTurn(hostTurn) || typeof questionToken !== 'string' || !/^[a-f0-9]{64}:[1-9][0-9]*$/.test(questionToken)
        || typeof started !== 'number' || !Number.isSafeInteger(started) || started > now || started <= 0) return json(res, 400, {})
      try {
        const waiter = messaging.codexWait.open({ session, hostTurn, started, questionToken }, now, {
          deliver: message => { res.write(JSON.stringify({ message }) + '\n') },
          release: () => { if (!res.destroyed && !res.writableEnded) res.end('{}\n') },
        })
        if (!waiter) { if (!res.writableEnded) return json(res, 200, {}); return }
        res.once('close', () => messaging.codexWait.close(waiter, Date.now()))
        res.writeHead(200, { ...HEADERS, 'content-type': 'application/x-ndjson' })
        res.flushHeaders()
      } catch { if (!res.headersSent) return json(res, 503, {}); res.destroy() }
      return
    }
    if (url.pathname === '/api/codex-wait-page' || url.pathname === '/api/codex-wait-release') {
      if (isLan) return json(res, 403, {})
      const id = pageIdOf(req.headers), page = pages.get(id), now = Date.now()
      if (!page || page.seq !== activeMaxSeq || isRetiredPage(id)) return json(res, 409, {})
      if (url.pathname === '/api/codex-wait-release') {
        if (!isHostTurn(body.question) || !isHostTurn(body.hostTurn)) return json(res, 400, {})
        return json(res, 200, { ok: messaging.codexWait.release(body.question, body.hostTurn, now) })
      }
      if (!Array.isArray(body.drawn) || body.drawn.length > 100) return json(res, 400, {})
      const offers = messaging.codexWait.offers()
      const view = offers.length ? o.view() : undefined
      // Each draw carries the question revision of the offer it was drawn for, so a later wait never binds to it (#1840).
      const drawn = body.drawn.flatMap((one): DrawnCodexQuestion[] => {
        if (one === null || typeof one !== 'object') return []
        const wait = offers.find(offer => offer.hostTurn === one.hostTurn && offer.session === one.session &&
          view?.waiting.some(ask => ask.agent === 'codex' && ask.nativeSession === one.session && ask.questionId === one.question && ask.questionToken === offer.questionToken))
        return wait === undefined ? [] : [{ session: wait.session, hostTurn: wait.hostTurn, question: String(one.question), ...(wait.questionToken === undefined ? {} : { questionToken: wait.questionToken }) }]
      })
      try { messaging.codexWait.page(id, req.headers['x-board-visible'] !== '0', drawn, now); return json(res, 200, {}) }
      catch { return json(res, 503, {}) }
    }
    if (url.pathname.startsWith('/api/messages/')) {
      if (isLan) return json(res, 403, {})
      return replyMessage(url.pathname.slice('/api/messages/'.length), body)
    }
    // A press that met a file the board could not read or write is answered with why; any other
    // error stays a bare server error.
    try {
      if (url.pathname === '/api/repair-lock') {
        if (isLan || !req.headers.origin) return json(res, 403, {})
        const result = o.repairLock?.() ?? { status: 'failed', note: o.s.sharedLockRepairFailed }
        return json(res, result.status === 'repaired' ? 200 : result.status === 'busy' ? 409 : 500, { note: result.note })
      }
      if (url.pathname === '/api/agents/setup' || url.pathname === '/api/agents/remove') {
        if (isLan) return json(res, 403, {})
        if (o.agents === undefined) return json(res, 400, { note: o.s.settingsAgentInvalid })
        const result = await o.agents.change(body.agent, url.pathname.endsWith('/setup') ? 'setup' : 'remove')
        return json(res, result.status, result)
      }
      if (url.pathname === '/api/act') {
        const state = isLan ? undefined : messaging.snapshot(Date.now())
        // A message sent, and what came of it, in the one status line the terminal board and --json read from its stored
        // receipt, the same words for every agent and route (#1843, B4).
        const statusNote = (receipt: ReturnType<typeof messaging.act>): string =>
          'status' in receipt ? messageStatus(receipt as Parameters<typeof messageStatus>[0], Date.now(), o.s)?.line ?? '' : o.s.messagesFailed
        const sendMessage = (input: Record<string, unknown>, agent: string) => {
          try {
            const receipt = messaging.act('send', input, Date.now(), undefined, isStopping)
            return json(res, 200, { note: statusNote(receipt), receipt })
          } catch (error) {
            if (error instanceof Error && error.message === 'BOARD_STOPPING') return json(res, 503, { error: 'BOARD_STOPPING', note: o.s.messagesStopping })
            // A second answer to a question whose first is still open says another answer went first, with that one's
            // status line (#1843, B3.2, B4).
            const first = (error as { receipt?: ReturnType<typeof messaging.act> } | null)?.receipt
            if (error instanceof Error && error.message === 'ANSWER_OPEN' && first !== undefined) {
              // The line is the one the question's card shows for that answer, read from the card itself: the card also knows of a
              // turn that runs in the background, of the session's later report and of a receiver that holds the answer (#2489).
              // The refusal is known by now: a card that cannot be read at this moment leaves it the stored status line.
              let line: string | undefined
              try {
                const now = Date.now(), group = { now, repoOf, versions: { board: boardVersion, package: packageVersion }, unreadable: [] }
                const shown = serveModel(o.view(), o.pending(false), o.s, sending, false, messaging.snapshot(now), o.allowResume, group, o.routes)
                  .asks.find(one => one.questionId === input.answers)?.receipt
                if (shown !== undefined && 'id' in first && shown.id === first.id) line = shown.shown?.line
              } catch {}
              return json(res, 409, { note: o.s.statusAnswerOpen(line ?? statusNote(first)), receipt: first })
            }
            const code = (error as { code?: unknown } | null)?.code
            if (['EPERM', 'EBUSY', 'EAGAIN'].includes(String(code))) return json(res, 503, { error: 'MESSAGE_STORE_BUSY' })
            const decision = (error as { decision?: SendDecision } | null)?.decision
            if (error instanceof Error && error.message === 'NO_RECORDED_ROUTE' && decision !== undefined && !decision.canSend) {
              if (decision.reason === 'STATE_UNKNOWN' && messaging.turnRunningOf(input.target, Date.now()) === true) return json(res, 409, { note: o.s.serveClaudeDoneWorking })
              const sessionSt = sessionState(o.view(), agent, text(body.session), state?.connections ?? [], Date.now())
              return json(res, 409, { note: routeText(decision.line, false, agent, o.s, sessionSt, decision.reason) })
            }
            const notes: Record<string, string> = { ID_CONFLICT: o.s.messagesConflict, TARGET_BUSY: o.s.messagesBusy, PAIR_BUSY: o.s.messagesBusy, TEXT_REFUSED: o.s.messagesTextRefused, CONTESTED: o.s.messagesContested, TURN_MOVED: o.s.boardLineChanged }
            return json(res, 409, { note: error instanceof Error ? notes[error.message] ?? o.s.messagesFailed : o.s.messagesFailed })
          }
        }
        // A press made again under an id the board stored is answered with that message, before the card is checked: its
        // receiver may have connected again since, under a connection the press no longer names. Only for the session it was
        // sent to, and only with the same words; the store refuses other words (#1843, B3.1). The session is the pressed
        // card's: its agent and the session it names, so another agent's card with the same session id is refused. A card
        // gone since (its agent took the answer and moved on) has nothing to show the message on wrongly: the stored
        // message's own agent stands in for it.
        const known = text(body.type) === 'message' ? state?.messages.find(one => one.id === body.id) : undefined
        if (known !== undefined) {
          const card = boardItems(o.view(), o.pending(), true, false).find(one => one.key === text(body.key))
          const cardAgent = card === undefined ? agentOf(known.to) : card.type === 'ask' ? card.ask.agent || 'claude' : card.type === 'row' ? card.row.agent || 'claude' : ''
          if (known.from !== 'board' || known.to !== address(cardAgent, text(body.session))) return json(res, 409, { note: o.s.messagesConflict })
          // A longer text under this id is refused, never cut until it reads as the stored one (#2483).
          const again = replyText(text(body.text))
          const tooLong = tooLongNote(again, o.s)
          if (tooLong !== '') return json(res, 409, { note: tooLong })
          return sendMessage({ id: known.id, target: known.target, turn: known.turn, text: again }, agentOf(known.to))
        }
        if (!isLan && isStopping && text(body.type) === 'message') return json(res, 503, { error: 'BOARD_STOPPING', note: o.s.messagesStopping })
        const view = o.view()
        // Hiding a question on the reminder or Older shelf, or archiving an ended session's task from there (#155), names a line
        // of that shelf; no other press needs it, and its fingerprints stay as drawn.
        const isShelf = text(body.type) === 'hide' || text(body.type) === 'archive' && text(body.key).startsWith('older:')
        const baseItems = boardItems(view, o.pending(), true, isShelf)
        const isDoneRowAction = (text(body.type) === 'archive' || text(body.type) === 'done' || text(body.type) === 'message') && !baseItems.some(one => one.key === text(body.key))
        const actionItems = isDoneRowAction ? boardItems(view, o.pending(), true, isShelf, true) : baseItems
        // The press picks its target as the card did: a live connection hides the mailbox only on a recorded route (#318). A Done
        // row never offers a mailbox, so its connection stays the target while it says that a turn runs, and the refusal can say so (#2667).
        const targets = deliveryTargets(state?.connections ?? [], state?.mailboxes, live => isDoneRowAction && live.turnRunning === true || isRecordedRoute(live, (agent, session) => sessionState(view, agent, session, state?.connections ?? [], Date.now()), o.routes ?? RECEIVER_ROUTES))
        const action = serveAction(actionItems, { key: text(body.key), type: text(body.type), text: text(body.text), session: text(body.session), asked: text(body.asked), fp: text(body.fp), line: lineOf(body.line), connection: text(body.connection), turn: text(body.turn) }, o.s, isLan, targets, true, o.allowResume, o.routes, view.hidden.map(item => item.hideKey))
        if (action.type === 'refuse') return json(res, 409, { note: action.note || o.s.pressNothing })
        if (action.type === 'message') {
          if (isLan) return json(res, 403, {})
          o.dropUndo?.()
          return sendMessage({ id: body.id, target: action.connection.id, turn: action.connection.turn, text: action.text, ...(action.question === undefined ? {} : { question: action.question }), ...(action.answers === undefined ? {} : { answers: action.answers, ...(body.hostTurn === undefined ? {} : { hostTurn: body.hostTurn }) }) }, action.connection.agent)
        }
        if (action.type === 'send') {
          o.dropUndo?.()
          const sent = send(action.target, action.text, action.title, text(body.key), text(body.press))
          return json(res, sent.status, { note: sent.note })
        }
        const note = o.act(action) || o.s.pressNothing
        const isDone = ![o.s.boardWriteFailed, o.s.boardTickGone, o.s.archiveGone, o.s.hideFailed, o.s.boardLineChanged, o.s.questionRetentionFailed, o.s.pressFailed].includes(note)
        const undoToken = isDone && (action.type === 'archive' || action.type === 'done') ? o.undoToken?.() ?? null : null
        return json(res, isDone ? 200 : 409, { note, ...(undoToken ? { canUndo: true, undoToken } : {}) })
      }
      if (url.pathname === '/api/undo') {
        if (o.undo === undefined) return json(res, 409, { ok: false, note: o.s.undoNothing })
        const result = o.undo(text(body.token))
        return json(res, result.ok ? 200 : 409, result)
      }
      if (url.pathname === '/api/archive-shown') {
        if (o.archiveMany === undefined) return json(res, 400, { note: o.s.pressFailed })
        // Only the rows the page drew, each checked against its fingerprint like a single Archive press.
        // A selection over the limit is refused whole: nothing is written for a part of it.
        const rows: unknown[] = Array.isArray(body.rows) ? body.rows : []
        if (rows.length > ARCHIVE_SHOWN_LIMIT) return json(res, 413, { ok: false, note: o.s.archiveShownTooMany(ARCHIVE_SHOWN_LIMIT) })
        // Every row is resolved once, against one look at the board, as a single press of its own; the press itself
        // takes them together from the file in one write (#2499).
        const view = o.view()
        const items = boardItems(view, o.pending(), true, false, true)
        const hidden = view.hidden.map(item => item.hideKey)
        const actions: Array<Extract<BoardAction, { type: 'archive' }>> = []
        const refusals: Array<{ title: string; note: string }> = []
        const seen = new Set<string>()
        for (const row of rows) {
          const one = typeof row === 'object' && row !== null ? row as Record<string, unknown> : {}
          const key = text(one.key)
          if (seen.has(key)) continue
          seen.add(key)
          const action = serveAction(items, { key, type: 'archive', text: '', session: '', asked: '', fp: text(one.fp), line: undefined, connection: '', turn: '' }, o.s, isLan, [], true, o.allowResume, o.routes, hidden)
          if (action.type === 'archive') { actions.push(action); continue }
          // A row that left the board since the page drew it is named by the title the page showed.
          const named = items.find(item => item.key === key)
          refusals.push({ title: named?.type === 'row' ? named.row.title : text(one.title) || key, note: action.type === 'refuse' ? action.note : o.s.archiveGone })
        }
        if (actions.length === 0 && refusals.length === 0) return json(res, 409, { ok: false, note: o.s.archiveGone })
        const result = o.archiveMany(actions, refusals)
        return json(res, result.ok ? 200 : 409, result)
      }
      if (url.pathname === '/api/tidy') {
        const note = o.tidy()
        return json(res, note === o.s.boardWriteFailed ? 409 : 200, { note })
      }
      if (url.pathname === '/api/tidy-bulk') {
        if (o.bulkTidy === undefined) return json(res, 400, { note: o.s.pressFailed })
        const result = o.bulkTidy(body as unknown as Parameters<Exclude<typeof o.bulkTidy, undefined>>[0])
        return json(res, result.ok ? 200 : 409, result)
      }
      if (url.pathname === '/api/style') {
        const style = body.style
        if (!isBarStyle(style) || o.setBarStyle === undefined) return json(res, 400, { note: o.s.pressFailed })
        // A save of the settings file can turn a blank file, which reads as the version check off, into one that reads on.
        let saved: ReturnType<NonNullable<typeof o.setBarStyle>>
        try { saved = o.setBarStyle(style) } finally { forgetPending() }
        if (saved.result !== 'ok') return json(res, 409, { note: saved.result === 'unsafe' ? o.s.barStyleUnsafe : o.s.barStyleUnreadable })
        const note = saved.lockLeft === undefined ? undefined : o.s.settingsLockLeft(isLan ? basename(saved.lockLeft) : saved.lockLeft)
        return json(res, 200, { style, ...(note === undefined ? {} : { note }) })
      }
      if (url.pathname === '/api/language') {
        const lang = body.lang
        if (!isSettingsLang(lang) || o.setLanguage === undefined) return json(res, 400, { note: o.s.pressFailed })
        let saved: ReturnType<NonNullable<typeof o.setLanguage>>
        try { saved = o.setLanguage(lang) } finally { forgetPending() }
        if (saved.result !== 'ok') return json(res, 409, { note: saved.result === 'unsafe' ? o.s.barStyleUnsafe : o.s.barStyleUnreadable })
        const isOverridden = o.isLangOverridden?.() ?? false
        const note = isOverridden ? o.s.settingsLanguageOverridden : o.s.settingsLanguageChanged
        const lockNote = saved.lockLeft === undefined ? '' : ` ${o.s.settingsLockLeft(isLan ? basename(saved.lockLeft) : saved.lockLeft)}`
        return json(res, 200, { lang, isOverridden, note: note + lockNote, ...(saved.lockLeft === undefined ? {} : { lockLeft: true }) })
      }
      if (url.pathname === '/api/window') {
        // Only the computer's own page has a window to place; the phone's page never sends one.
        const place = placeOf(body)
        if (isLan || place === null || o.setWindow === undefined) return json(res, 400, {})
        // A page a newer one replaced (#265) keeps its window until the person closes it; a move
        // there must not overwrite where the current window was put.
        const id = pageIdOf(req.headers)
        const mine = pages.get(id)?.seq
        const now = Date.now()
        if (isRetiredPage(id) || mine !== undefined && [...pages.entries()].some(([other, one]) => other !== id && one.seq > mine && now - one.at < PAGE_STALE_MS)) return json(res, 409, {})
        return o.setWindow(place) ? json(res, 200, {}) : json(res, 409, {})
      }
      if (url.pathname === '/api/clean') {
        const note = o.clean()
        return json(res, note === o.s.boardWriteFailed ? 409 : 200, { note })
      }
      if (url.pathname === '/api/paste') {
        o.dropUndo?.()
        const pasted = o.paste(text(body.text), text(body.reviewToken))
        return json(res, pasted.isAdded ? 200 : 409, { note: pasted.note, review: pasted.review })
      }
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code
      if (url.pathname === '/api/repair-lock') return json(res, 500, { note: o.s.sharedLockRepairFailed })
      if (url.pathname === '/api/act' && body.type === 'message' && ['EPERM', 'EBUSY', 'EAGAIN'].includes(String(code))) return json(res, 503, { error: 'MESSAGE_STORE_BUSY' })
      const note = o.failure(error, isLan)
      if (note === null) {
        process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`)
        return json(res, 500, { note: o.s.pressFailed })
      }
      return json(res, 409, { note, ...((error as { isSharedLockBlocked?: boolean } | null)?.isSharedLockBlocked === true ? { isSharedLockBlocked: true } : {}) })
    }
    // Only the board script on the computer opens the page to the network: it asks with the
    // computer's token and no Origin, which a script on a web page always sends.
    if (url.pathname === '/api/lan') {
      if (isLan || !isClientToken || req.headers.origin !== undefined) return json(res, 403, {})
      const wanted = text(body.address)
      const opened = await openLan(wanted === '' ? null : wanted)
      return json(res, 'url' in opened ? 200 : 409, opened)
    }
    // Only the board script on the computer tells the server the package a later launcher runs
    // from: a reused server learns the newer package, and its page shows the notice (#1304).
    // A web page always sends an Origin, and the phone's page never sends this.
    if (url.pathname === '/api/package') {
      if (isLan || !isClientToken || req.headers.origin !== undefined) return json(res, 403, {})
      const version = text(body.version)
      if (!/^\d+\.\d+\.\d+$/.test(version)) return json(res, 400, {})
      refreshPackageVersion(version)
      return json(res, 200, { package: packageVersion })
    }
    if (url.pathname === '/api/close') {
      // Closing would cut a reply off halfway: on Windows the agent goes with the server.
      if (isBusySending()) return json(res, 409, { note: o.s.serveCloseBusy })
      // A board that is already closing for good has no tab to hand over.
      if (body.moved !== true || isStopping) {
        json(res, 200, {})
        setImmediate(() => stop())
        return
      }
      const now = Date.now()
      movedDeadline = performance.now() + (o.movedGraceMs ?? MOVED_GRACE_MS)
      isHandoffComing = body.handoff === true
      touchWaiting(now)
      for (const [id, one] of pages) if (now - one.at < PAGE_STALE_MS) movedWaiting.add(id)
      sendMoved(res, { waiting: movedWaiting.size })
      return stop(true)
    }
    if (url.pathname === '/api/moved-to') return json(res, 409, {})
    return json(res, 404, {})
  }

  const server = keepWaitingRequests(createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) json(res, 500, {})
    })
  }))
  let isListening = false
  server.on('error', (error: NodeJS.ErrnoException) => {
    try { messaging.close() } catch {}
    try { approvalWatcher?.close() } catch {}
    approvalWatcher = null
    if (!isListening && o.onListenError !== undefined) o.onListenError(error)
    else o.onStop()
  })
  server.listen(o.port, '127.0.0.1', () => {
    isListening = true
    port = (server.address() as AddressInfo).port
    const url = `http://127.0.0.1:${port}/?t=${token}`
    // A later --serve asks this address before moving a lock this hub left behind, and a hook reads a lock with no owner
    // as a hub still starting, so every take waits. A hub that cannot publish its owner record would hold the lock that way
    // for as long as it ran (#1472 review): the record goes out before the page is announced, and a failure stops the hub,
    // gives the lock back and names the cause.
    if (o.isDefaultMessagesDirectory) {
      try { messaging.recordOwner(port, url) } catch (error) {
        isStopping = true
        try { messaging.close() } catch {}
        server.close()
        server.closeAllConnections()
        if (o.onStoreError !== undefined) o.onStoreError(error)
        else o.onStop()
        return
      }
    }
    if (!o.onReady(url, port)) {
      stop()
      return
    }
    messaging.markPublished()
    if (o.watch !== undefined) {
      const { progress, inbox, fs, isOwn } = o.watch
      // With no page waiting, the keep timer stats progress.md and the inbox folder (no file is read) and reads the board
      // once after either changed (#2529). It does not follow the watch: the companion files other sessions write every
      // second (progress-page-state*.json) are changes to a page but not to what a reading keeps.
      const stampOf = (file: string): string => { try { const one = statSync(file); return `${one.ino}:${one.size}:${one.mtimeMs}` } catch (error) { return `none:${(error as NodeJS.ErrnoException).code ?? ''}` } }
      const boardStamp = (): string => `${stampOf(progress)}|${stampOf(inbox)}`
      // The board on disk at the start is read once the settling wait has passed, as after a change: a finished task already
      // there is kept too, but a cold read of a large home (seconds) never holds up the command's request for its link or
      // the page it opens, which reads the board itself (#2529).
      let keptStamp = boardStamp()
      let againAt = Date.now() + (o.boardTimes?.keepSettleMs ?? BOARD_KEEP_SETTLE_MS)
      // Each look returns when to look next.
      const keep = (): number => {
        const now = Date.now()
        const keepMs = o.boardTimes?.keepMs ?? BOARD_KEEP_MS
        // A waiting page reads the board itself when it changes, and so does one that polls: until a poll's gap has passed
        // since its last answer, nothing here is read or even looked at, and the next look is when that gap ends.
        if (waiters.size > 0) return keepMs
        const pollLeft = boardAskedAt + (o.boardTimes?.keepPollMs ?? BOARD_KEEP_POLL_MS) - now
        if (pollLeft > 0) return pollLeft
        const stamp = boardStamp()
        const isChanged = stamp !== keptStamp
        if (!isChanged && (againAt === 0 || now < againAt)) return keepMs
        // Taken before the read, so a report written while it reads is read next time.
        keptStamp = stamp
        let isKept = false
        try {
          // A fresh read, not the idle poll's kept copies: a file written after their last look could be missing (#254).
          const shown = o.view()
          isKept = shown.warning === undefined && shown.isSharedLockBlocked !== true && shown.isUnsaved !== true
        } catch {
          // Tried again below, as a read that could not save is.
        }
        againAt = isChanged || !isKept ? now + (o.boardTimes?.keepSettleMs ?? BOARD_KEEP_SETTLE_MS) : 0
        return keepMs
      }
      // Each wait starts when a read ends, so a slow read is never followed at once by the next.
      const keepNext = (delay: number): void => {
        keepTimer = setTimeout(() => {
          if (isFinished) return
          const next = keep()
          if (!isFinished) keepNext(next)
        }, delay)
      }
      keepNext(o.boardTimes?.keepMs ?? BOARD_KEEP_MS)
      boardWatch = watchBoard({ progress, inbox, onChange: wakeAll, onFail: () => { syncFallback(); wakeAll() }, onRearm: () => { syncFallback(); wakeAll() }, ...(fs === undefined ? {} : { watch: fs }), ...(isOwn === undefined ? {} : { isOwn }) })
      const watchAddressFolder = (addressFolder: string): void => {
        try {
          const watchFn = fs ?? fsWatch
          const watched = folderAt(addressFolder)
          const watcher = watchFn(addressFolder, () => {
            const now = folderAt(addressFolder)
            if (now === null || now !== watched) {
              isApprovalWatchLive = false
              isApprovalFilesDirty = true
              try { watcher.close() } catch {}
              if (approvalWatcher === watcher) approvalWatcher = null
              if (now === null) return
              watchAddressFolder(addressFolder)
            }
            isApprovalFilesDirty = true
            // The version record lives here too: another server's answer shows at the next read.
            forgetPending()
            wakeAll()
          })
          watcher.on('error', () => {
            isApprovalWatchLive = false
            isApprovalFilesDirty = true
            try { watcher.close() } catch {}
            if (approvalWatcher === watcher) approvalWatcher = null
          })
          approvalWatcher = watcher
          isApprovalWatchLive = true
        } catch {
          isApprovalWatchLive = false
        }
      }
      if (o.addressFile !== undefined) watchAddressFolder(dirname(o.addressFile))
    }
    // Preparing a private address can block; inactivity starts once that address is ready.
    lastSeen = Date.now()
    if (o.codex?.executable) {
      // A Codex terminal session whose window closed (#2037): once the daemon no longer lists its thread, its reply runs in the
      // background the same way. Only when the board's routes record that surface, so no reply is sent on a route never run live.
      // An ended row is resumed only with a record of its own; then the daemon connection is kept for it as for an open one,
      // since only its listing tells that the daemon has let go.
      const { threads: openThreads, cliSessions } = o.codex
      const tick = o.codex.resumeTickMs === undefined ? {} : { tickMs: o.codex.resumeTickMs }
      const isRecorded = (state: 'idle' | 'ended'): boolean => checkLiveResumeRecord('codex', state, o.routes ?? RECEIVER_ROUTES, SURFACE_IDS.codexCli, 'live').ok
      const cliList = cliSessions !== undefined && isRecorded('idle') ? () => cliSessions(isRecorded('ended')) : undefined
      const threads = (): string[] => [...openThreads(), ...(cliList === undefined ? [] : cliList().map(one => one.id))]
      // The address and token stay in this process: the Codex program is given neither.
      // What the receiver reports (UNLOAD_DELAY_UNKNOWN, CLIENTS_UNKNOWN: each once per daemon connection, #1511) goes to the page's
      // log, in the page's language, by its code alone: never a stack or a message's text.
      codexReceiver = startCodexReceiver({ boardUrl: url, threads, executable: o.codex.executable, onError: (error: unknown) => {
        const code = error instanceof Error && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.message) ? error.message : 'CODEX_RECEIVER_ERROR'
        process.stderr.write(`${o.s.codexReceiverReport(code)}\n`)
      }, isTaken: (id: string) => codexCliReceiver?.holds(id) === true, ...(o.codex.clients === undefined ? {} : { clients: o.codex.clients }), ...(o.codex.unloadMs === undefined ? {} : { unloadMs: o.codex.unloadMs, unloadMarginMs: o.codex.unloadMs }) })
      // A process that exits another way (Windows sends no SIGTERM) still ends the Codex program it started.
      process.once('exit', () => codexReceiver?.kill())
      if (o.codex.appSessions !== undefined) {
        const executable = o.codex.executable, appSessions = o.codex.appSessions
        codexAppReceiver = startCodexAppReceiver({
          boardUrl: url, executable, sessions: appSessions, ...tick,
          // The Codex home the conversations were found in, so their runs resume from it too.
          ...(o.codex.appHome === undefined ? {} : { codexHome: o.codex.appHome }),
          stateOf: id => sessionState(o.view(), 'codex', id),
          // A conversation with no message waiting is not read from the board at each poll (idle CPU).
          hasWaiting: id => messaging.hasWaitingFor('codex', id),
          // The daemon receiver has a conversation it is attached to; two connections would contest its card.
          isTaken: id => codexReceiver?.attached().includes(id) === true,
        })
        process.once('exit', () => codexAppReceiver?.kill())
      }
      if (cliList !== undefined) {
        resumableCli = () => { try { return new Set(cliList().map(one => one.id)) } catch { return new Set() } }
        codexCliReceiver = startCodexAppReceiver({
          boardUrl: url, executable: o.codex.executable, sessions: cliList, surface: SURFACE_IDS.codexCli, ...tick,
          ...(o.codex.appHome === undefined ? {} : { codexHome: o.codex.appHome }),
          stateOf: id => sessionState(o.view(), 'codex', id),
          hasWaiting: id => messaging.hasWaitingFor('codex', id),
          isTaken: id => isDaemonsThread(codexReceiver, id),
        })
        process.once('exit', () => codexCliReceiver?.kill())
      }
    }
    if (o.openclaw?.executable) {
      const { sessions, executable, home, stateDir } = o.openclaw
      openclawReceiver = startOpenclawReceiver({
        boardUrl: url, executable, sessions, openclawHome: home, ...(stateDir === undefined ? {} : { stateDir }),
        stateOf: id => sessionState(o.view(), 'openclaw', id),
        hasWaiting: id => messaging.hasWaitingFor('openclaw', id),
      })
      process.once('exit', () => openclawReceiver?.kill())
    }
    // The idle timer starts only once the server is listening: a listen failure
    // throws before this point, and a timer made earlier would keep the failed
    // child alive instead of letting it exit.
    // An open page keeps a board request open and asks again when it is answered (#359); a hidden tab's waiting requests
    // are not counted, so the server goes once no tab in sight has asked and nobody has loaded the page or pressed
    // anything for `idleMs`, and no reply is on its way.
    // A stale reading stops nothing by itself: requests held by a stall of this process are read after the timers phase
    // this check runs in, so it starts a chain of setImmediate hops over several poll phases, and only the last hop of a
    // chain no stall broke stops the board (#1958, board-idle.ts).
    let idlePending: { timer: ReturnType<typeof setTimeout> | null; immediate: ReturnType<typeof setImmediate> | null } | null = null
    const judgeIdle = (watch: IdleWatch | null): void => {
      idlePending = null
      if (isStopping) return
      const now = Date.now()
      touchWaiting(now)
      const step = idleStep(watch, now, lastSeen, isBusySending(), o.idleMs)
      if (step.kind === 'stop') stop()
      else if (step.kind === 'hop') idlePending = { timer: null, immediate: setImmediate(() => judgeIdle(step.watch)) }
      else if (step.kind === 'retry') idlePending = { timer: setTimeout(() => judgeIdle(null), IDLE_RETRY_MS), immediate: null }
    }
    const idle = setInterval(() => {
      if (isStopping) return
      touchWaiting(Date.now())
      if (lan !== null && Date.now() - lan.lastSeen > LAN_IDLE) closeLan()
      if (idlePending === null) judgeIdle(null)
    }, o.idleMs > 0 ? Math.min(30_000, Math.max(10, o.idleMs)) : 30_000)
    server.on('close', () => {
      clearInterval(idle)
      if (idlePending?.timer) clearTimeout(idlePending.timer)
      if (idlePending?.immediate) clearImmediate(idlePending.immediate)
      idlePending = null
    })
    const sweeper = setInterval(() => { if (!isStopping) try { o.sweep() } catch {} }, o.sweepMs)
    server.on('close', () => clearInterval(sweeper))
  })
}
