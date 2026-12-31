import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { join, posix } from 'node:path'
import { deliveryText, isHostTurn, MAILBOX_LEASE_MS, SURFACE_IDS } from '../hooks/messaging.ts'
import { isSessionEnd, isStepEnd, isTurnStart, mailboxId, STEP_END_MIN_MS, stepEndEnvelope, stopWaitStep, turnStartEnvelope } from '../hooks/hook-messages.ts'
import { sessionPushNote } from '../hooks/others.ts'
import type { PushResult } from '../hooks/others.ts'
import { parseProgress } from '../hooks/parse.ts'
import { STRINGS } from '../hooks/strings.ts'
import type { CodexReport } from '../hooks/codex.ts'
import type { Strings } from '../hooks/i18n.ts'
import type { CodexMeta } from '../hooks/runs.ts'
import { HOOK_CLAIM, HOOK_CODE, hookTimeout } from '../hooks/hook-safety.ts'
import type { GrokHoldCode } from '../hooks/hook-safety.ts'
import { hookMailbox, STORE_SAVE_MS } from './board-messaging.ts'
import { antigravityConversationMark, antigravityInputIsIn, antigravityLogHasQueuedInput, antigravityLogWatch, antigravityReplyFirstLines, antigravityTranscriptSize } from './antigravity-meta.ts'
import { readSessionMeta, readSessionTail } from './codex-history.ts'
import { CODEX_APP_WAIT_MS } from './codex-app-wait.ts'
import { waitForCodexAnswer } from './board-messaging.ts'
import { lastQuestion } from '../hooks/digest.ts'
import { BACKGROUND_TURN_ENV, CODEX_APP_ORIGINATOR } from '../hooks/hook-safety.ts'
import { defaultMessagesDirectory } from './runtime-folder.ts'

type Json = Record<string, unknown>

// What Antigravity's turn-start hook handed over, kept until the turn's Stop hook, which reads the model's reply from the
// conversation's transcript (the hook does not carry it). A message's nonce is the code of its ACK line (#1416). Only an id
// and a code are kept, never the message text or the reply; a claim lives until the next Stop hook spends it. A claim whose
// ACK line was read but that the board did not take (busy, or no mailbox) is kept as matched and offered again at each Stop,
// since a later turn's transcript no longer holds that line. `from` is the transcript's size at the hand-over: the Stop
// hook reads the replies of the turn after it, and a Stop that cannot read the transcript keeps the claim unspent for the
// next one. A claim with no `from` (the size could not be read at the hand-over) is read only at its first Stop, since
// a later Stop could not tell its turn from a later one.
// The claims live in the board's folder; when that write fails they go beside the message store, a separate folder, so
// one failed write does not lose an ACK. Both are read; a save writes one and removes the other.
// `input` says the turn's input was already in the transcript at the hand-over, so its window ends at the next one (#1622).
type AckClaim = { id: string; nonce: string; matched?: true; from?: number; input?: true; turn?: string }
const ACK_CLAIMS_KEEP = 8
// A take's failure line; a board started before claims had names took nothing, and only restarting it delivers (#1638).
const mailboxFailedLine = (s: Strings, code: string): string => code === 'BOARD_OLDER' ? s.localAgentMailboxOlder : s.localAgentMailboxFailed(code)
// Codex's Stop hook keeps its hand-overs the same way, in a folder of its own (#319); `owner` names the agent and session.
const ackClaimsFiles = (root: string, messages: string, owner: string, folder = 'antigravity-acks'): string[] =>
  [join(root, folder, `${owner}.json`), join(`${messages}-acks`, `${owner}.json`)]
const isAckClaim = (one: unknown): one is AckClaim =>
  typeof one === 'object' && one !== null && typeof (one as Json).id === 'string' && typeof (one as Json).nonce === 'string' && /^[0-9a-f]{6}$/.test((one as Json).nonce as string)
const readAckClaimsFile = (file: string, readLocal: (file: string) => string | null): AckClaim[] => {
  try {
    const saved = readLocal(file)
    const parsed = saved === null ? null : JSON.parse(saved) as { claims?: unknown }
    return Array.isArray(parsed?.claims) ? parsed.claims.filter(isAckClaim).map(({ id, nonce, matched, from, input, turn }) => matched === true ? { id, nonce, matched }
      : Number.isSafeInteger(from) && (from as number) >= 0 ? { id, nonce, from, ...(input === true ? { input } : {}) } : { id, nonce, ...(isHostTurn(turn) ? { turn } : {}) }) : []
  } catch { return [] }
}
const readAckClaims = (files: string[], readLocal: (file: string) => string | null): AckClaim[] => {
  const claims: AckClaim[] = []
  // A folder that refuses changes keeps its older copy beside the one saved in the other: a claim marked in either is marked (#2465).
  for (const file of files) for (const claim of readAckClaimsFile(file, readLocal)) {
    const at = claims.findIndex(one => one.id === claim.id)
    if (at < 0) claims.push(claim)
    else if (claim.matched === true && claims[at]?.nonce === claim.nonce) claims[at] = claim
  }
  return claims.slice(-ACK_CLAIMS_KEEP)
}
// True when the claims were saved (or, with none left, removed); false when neither folder took them.
const saveAckClaims = (files: string[], claims: AckClaim[], atomic: TurnDelivery['atomic'], checkDeadline: () => void): boolean => {
  if (claims.length === 0) {
    // Only a file that is not there counts as removed: one left behind would hand its spent codes to a later Stop.
    let isRemoved = true
    for (const file of files) try { unlinkSync(file) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') isRemoved = false }
    return isRemoved
  }
  for (const file of files) {
    try { atomic(file, `${JSON.stringify({ version: 1, claims })}\n`, checkDeadline, true) } catch { continue }
    for (const other of files) if (other !== file) try { unlinkSync(other) } catch {}
    return true
  }
  return false
}

// Only Codex's terminal has a live record of a queued message being taken
// (docs/validation/2026-11-12-codex-cli-mailbox-live.md; its second run, the one that checked this
// label, used `--no-daemon`). The app's hooks were seen firing once for progress
// (docs/validation/2026-10-24-parity-0.24.0.md), the editor extension's never.
// Codex 0.167 gives a turn-start hook no field naming the client of the turn, so the label says
// only what the hook can see: the session was started in the terminal (the history file's first
// record names `codex-tui`), and no other client's mark is in the hook's environment. Read from
// Codex 0.167's source and the app's and the extension's installed code, not seen in a live run:
// Codex copies its process environment into hooks; the desktop app and the editor extension start
// it with CODEX_INTERNAL_ORIGINATOR_OVERRIDE set to their own name, and its background service on
// Windows starts with CODEX_DAEMON_SHUTDOWN_SOCKET. Anything else, or no readable file, is the
// unknown surface, which the send gate refuses, so the page offers no Queue; that includes a
// terminal whose Codex runs under the Windows background service. A terminal session continued in
// another client that sets neither mark still reads as the terminal; the owner accepted that gap
// (the record's "Not covered" says so). Whether such a client gives the model a message its hook
// claims has no record.
// The label is read again at every turn-start hook. A hook that reads another surface does not
// claim a message saved with a surface (claimMessages in hooks/messaging.ts); a message saved
// without one, by an older board or from another agent's session, is not held to a surface.
const CODEX_CLIENT_VARIABLE = 'CODEX_INTERNAL_ORIGINATOR_OVERRIDE'
const CODEX_DAEMON_VARIABLE = 'CODEX_DAEMON_SHUTDOWN_SOCKET'
export const codexSurface = (meta: CodexMeta | null, client: string | undefined, daemon: string | undefined): string =>
  meta?.originator === 'codex-tui' && (client === undefined || client === 'codex-tui') && daemon === undefined ? SURFACE_IDS.cli : SURFACE_IDS.unknown

// S3 measured the wait on this Store build. A later build waits too, so the app's own update does not turn the route off; an
// earlier one, or a version that cannot be read, does not wait. Shared-daemon metadata and a CLI resuming an app-created thread
// cannot establish the current client, so the hook also checks which packaged server started it.
const CODEX_APP_LEAST_BUILD = [26, 1120, 6357, 0]
const isCodexAppWaitBuild = (build: string | undefined): boolean => {
  if (build === undefined || !/^\d{1,9}(?:\.\d{1,9}){3}$/.test(build)) return false
  const parts = build.split('.').map(Number)
  const at = parts.findIndex((part, i) => part !== CODEX_APP_LEAST_BUILD[i])
  return at < 0 || parts[at]! > CODEX_APP_LEAST_BUILD[at]!
}
export const codexAppStopSurface = (path: unknown, session: string, build: string | undefined): string => {
  const meta = isCodexAppWaitBuild(build) && typeof path === 'string' ? readSessionMeta(path, session) : null
  return meta?.originator === CODEX_APP_ORIGINATOR && meta.source === 'vscode' && !meta.parent_thread_id
    && (meta.thread_source === undefined || meta.thread_source === 'user') ? SURFACE_IDS.codexApp : SURFACE_IDS.unknown
}

// Starting PowerShell and asking for a few processes took 0.6 to 4.8 s with every CPU thread busy (#1840's live check).
const CODEX_APP_LOOKUP_MS = 8000
export const codexAppBuild = (run: (file: string, args: string[], options: { encoding: 'utf8'; timeout: number; windowsHide: boolean; maxBuffer: number }) => string = execFileSync, platform: string = process.platform): string | undefined => {
  if (platform !== 'win32') return undefined
  const shell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  try {
    const exe = run(shell, ['-NoProfile', '-NonInteractive', '-Command',
      `$idToRead=${process.ppid}; for($i=0; $i -lt 5 -and $idToRead -gt 1; $i++) { $p=Get-CimInstance Win32_Process -Filter "ProcessId=$idToRead" -ErrorAction Stop; if(!$p) { break }; if($p.Name -ieq 'codex.exe') { if(($p.CommandLine -split ' ') -contains 'app-server') { $p.ExecutablePath }; break }; $idToRead=$p.ParentProcessId }`,
    ], { encoding: 'utf8', timeout: CODEX_APP_LOOKUP_MS, windowsHide: true, maxBuffer: 4096 }).trim()
    return /\\WindowsApps\\OpenAI\.Codex_([\d.]+)_[^\\]+\\(?:[^\\]+\\)*codex\.exe$/i.exec(exe)?.[1]
  } catch { return undefined }
}

// The worker decides how long this Stop may take, and the wait opens only when that holds all of it, so the card's
// countdown is true. Any shorter limit, as when the worker's one read of the history file failed, opens none: the card's
// one wait is not spent and its answer takes the app-quit route. Such a Stop does not look the app up either.
export const canHoldAppWait = (hookDeadline: number, started: number): boolean => hookDeadline - 2000 >= started + CODEX_APP_WAIT_MS

export const isCodexAppStop = (raw: Json, session: string, canHoldWait: boolean, build: () => string | undefined = codexAppBuild): boolean =>
  canHoldWait && isStepEnd('codex', String(raw.hook_event_name), raw) && isHostTurn(raw.turn_id) && process.env[BACKGROUND_TURN_ENV] !== '1'
  && process.env[CODEX_DAEMON_VARIABLE] === undefined && typeof raw.last_assistant_message === 'string' && lastQuestion(raw.last_assistant_message) !== null
  && typeof raw.transcript_path === 'string' && readSessionMeta(raw.transcript_path, session)?.originator === CODEX_APP_ORIGINATOR
  && codexAppStopSurface(raw.transcript_path, session, build()) === SURFACE_IDS.codexApp

// The board saves the printed mark before it answers, so a lost answer may hide a saved mark: a mark is asked again while
// there is time, and the same live claim answers the repeat as it answered the first (#1840). A mark never seen confirmed
// may still be saved, but the hook knows it printed nothing, so it gives the claim back as unsent instead of leaving an
// answer the host never got to read Unsure. It asks that only before it prints, and prints nothing after.
const PRINTED_ASKS = 3
const PRINTED_PAUSE_MS = 100
export const markPrinted = async (mark: () => Promise<void>, unsent: () => Promise<void>, hasTime: () => boolean): Promise<boolean> => {
  for (let ask = 1; ; ask += 1) {
    try { await mark(); return true } catch {}
    if (ask >= PRINTED_ASKS || !hasTime()) break
    await new Promise(done => setTimeout(done, PRINTED_PAUSE_MS))
  }
  try { await unsent() } catch {}
  return false
}

// #2014: the answer's own ACK and fence establish adjacency. Every later model item counts, including native tools.
export const codexWaitPromptNote = (lines: readonly string[], nonce: string, s: Strings): string | null => {
  if (!/^[0-9a-f]{6}$/.test(nonce)) return null
  let adjacent = false
  for (const line of lines) {
    let item: { type?: unknown; payload?: Json }
    try { item = JSON.parse(line) } catch { return null }
    const payload = item?.payload
    if (item?.type !== 'response_item' || !payload) continue
    const text = payload.role === 'user' && payload.type === 'message' && Array.isArray(payload.content)
      ? payload.content.map(part => typeof part?.text === 'string' ? part.text : '').join('') : ''
    if (text.includes(`ACK ${nonce}`) && (text.includes(`<<<AB-${nonce}`) || text.includes(`&lt;&lt;&lt;AB-${nonce}`))) adjacent = true
    else if (!['user', 'developer', 'system'].includes(String(payload.role)) && !['ghost_snapshot', 'compaction'].includes(String(payload.type))) adjacent = false
  }
  return adjacent ? s.messagesSupersedeNote : null
}

// Antigravity's CLI, desktop app and editor run the same hooks and send no client name, so the
// surface comes from the hook's transcript path (else its artifact folder): the folder name right
// after the last `.gemini` folder that is followed by one of the three names below.
// `antigravity-cli` gives agy TUI, `antigravity` and `antigravity-ide` give IDE (only the CLI and
// the app were run). Whole folder names are compared, so a look-alike folder is a surface the board
// does not know. A Map, so a folder named like a property every object inherits (`constructor`)
// is no surface either.
// Letter case is ignored on every system, by choice, though Linux and macOS tell `.Gemini` from `.gemini`.
const ANTIGRAVITY_FOLDERS: ReadonlyMap<string, string> = new Map([
  ['antigravity-cli', SURFACE_IDS.antigravityTui], ['antigravity', SURFACE_IDS.antigravityIde], ['antigravity-ide', SURFACE_IDS.antigravityIde],
])
const antigravityFolderSurface = (path: unknown): string => {
  if (typeof path !== 'string') return SURFACE_IDS.unknown
  // `.` and `..` are resolved first, so a folder the path leaves again does not name the surface.
  const parts = posix.normalize(path.replace(/\\/g, '/')).split('/').map(part => part.toLowerCase())
  for (let at = parts.length - 2; at >= 0; at -= 1) {
    const surface = parts[at] === '.gemini' ? ANTIGRAVITY_FOLDERS.get(parts[at + 1] ?? '') : undefined
    if (surface !== undefined) return surface
  }
  return SURFACE_IDS.unknown
}
export const antigravitySurface = (transcriptPath: unknown, artifactPath: unknown): string => {
  const surface = antigravityFolderSurface(transcriptPath)
  return surface !== SURFACE_IDS.unknown ? surface : antigravityFolderSurface(artifactPath)
}

export type TurnDelivery = {
  mode: string
  agent: string
  event: string
  session: string
  report: CodexReport | undefined
  // The event's own write failed, and its failure is reported after this (#2465).
  isWriteFailed?: boolean
  raw: Json
  folder: unknown
  base: string | null
  progress: string
  home: string
  root: string
  hookDeadline: number
  // When the hook worker, or the shell it runs in, started (--hook-started); the Grok hold counts its end from it (#1404).
  hookStarted?: number
  s: Strings
  // Antigravity's turn number for a turn start, from its turn log, sent with the take (#1396).
  seq?: number
  // The hook worker accepts this run's hand-over after its own write to the agent (HOOK_ACCEPTS_ENV, #1886).
  workerAccepts?: boolean
  // The connector's Codex worker (#1838): it hands a message over and reads an ACK, with no `report` (no block was written)
  // and so no push note, which is kept per session in the record that block's write makes.
  isDeliverOnly?: boolean
  isAppQuestionWritten?: boolean
  // These stay in codex-local.ts, which owns the file lock, the deadline and the hash scheme;
  // importing them back would make the two files import each other.
  hash: (text: string) => string
  readLocal: (file: string) => string | null
  atomic: (file: string, text: string, current?: () => void, retryRecord?: boolean) => void
  checkDeadline: () => void
  hereNames: (cwd: unknown) => string[]
}

// After the print: a worker that writes this run's output to the agent accepts the hand-over itself once that write
// succeeded, so the run names the claim on stderr for it; without one, the run accepts here as before (#1886). True when the
// acceptance was saved or handed to the worker.
const acceptHandOver = async (mailbox: ReturnType<typeof hookMailbox>, workerAccepts: boolean | undefined, agent: string, session: string, message: { id: string; nonce: string }): Promise<boolean> => {
  if (workerAccepts !== true) return mailbox.accept(agent, session, message.id, message.nonce, Date.now())
  const line = `${HOOK_CLAIM} ${JSON.stringify({ agent, session, id: message.id, nonce: message.nonce })}\n`
  try {
    await new Promise<void>((done, fail) => process.stderr.write(line, error => error ? fail(error) : done()))
    return true
  } catch { return false }
}

// The live turn-start hand-over, moved out of codex-local.ts unchanged. Returns true when the
// hook has already answered on stdout, so the caller must stop; false lets the caller carry on
// with its own output.
export const deliverTurnEvent = async (delivery: TurnDelivery): Promise<boolean> => {
  const { mode, agent, event, session, report, isWriteFailed, raw, folder, base, progress, home, root, hookDeadline, hookStarted, s, seq, workerAccepts, isDeliverOnly, isAppQuestionWritten, hash, readLocal, atomic, checkDeadline, hereNames } = delivery
  const messages = mode === '--codex-report' ? '' : defaultMessagesDirectory(progress, home, process.env, process.platform)
  // A Codex Stop whose progress write was queued behind a busy lock (#2304) still sees this turn's `last_assistant_message`
  // in memory, so it settles `codex-acks` before the write deadline closes without claiming a new step-end message until
  // the progress write lands (`report !== undefined || isDeliverOnly === true`).
  const codexAckFiles = mode !== '--codex-report' && agent === 'codex' && event === 'Stop'
    ? ackClaimsFiles(root, messages, hash(`${agent}:${session}`), 'codex-acks')
    : []
  const reply = raw.last_assistant_message
  const first = codexAckFiles.length > 0 && typeof reply === 'string' ? reply.split(/\r?\n/).find(line => line.trim() !== '')?.trim() : undefined
  const isNamed = ({ nonce }: AckClaim): boolean => first !== undefined && (first === `ACK ${nonce}` || first.startsWith(`ACK ${nonce} `))
  if (isWriteFailed === true) {
    // Codex fires this Stop once, so an acknowledgement in its reply is kept although the Stop's own write failed (#2465): the claim
    // is marked, and the conversation's next Stop settles it. The message store is not called here, since it can keep a caller
    // waiting for longer than this run has left. Every other claim stays as it is: this may be a late Stop of an earlier turn.
    // The mark is given up 300 ms before the hook's end, so the failure is still reported.
    const isInTime = (): boolean => Date.now() < hookDeadline - 300
    const claims = isInTime() ? readAckClaims(codexAckFiles, readLocal) : []
    if (claims.some(isNamed)) {
      const marked = claims.map((claim): AckClaim => isNamed(claim) ? { id: claim.id, nonce: claim.nonce, matched: true } : claim)
      saveAckClaims(codexAckFiles, marked, atomic, () => { if (!isInTime()) throw new Error('HOOK_TIMEOUT') })
    }
    return false
  }
  if (codexAckFiles.length > 0 && Date.now() < hookDeadline) {
    const claims = readAckClaims(codexAckFiles, readLocal)
    if (claims.length > 0) {
      const matched: AckClaim[] = claims
        .filter(claim => claim.matched === true || isNamed(claim))
        .map(claim => ({ id: claim.id, nonce: claim.nonce, matched: true as const }))
      if (matched.length === 0) {
        if (!saveAckClaims(codexAckFiles, [], atomic, checkDeadline)) process.stderr.write(`${s.localAgentMailboxFailed('ACK_CLAIM_UNSAVED')}\n`)
      } else {
        // Save matched claims before calling the store, so synchronous store contention past hookDeadline cannot drop the ACK.
        const isAlreadySaved = claims.length === matched.length && claims.every(one => one.matched === true)
        const isPreSaved = isAlreadySaved || saveAckClaims(codexAckFiles, matched, atomic, checkDeadline)
        const kept: AckClaim[] = []
        let isAckFailed = false, isDeferred = false, ackError: string | null = null
        if (hookDeadline - Date.now() < 300) {
          kept.push(...matched)
          isDeferred = true
        } else {
          for (const [index, claim] of matched.entries()) {
            const ackBudget = hookDeadline - Date.now() - 100
            if (ackBudget <= 0) {
              kept.push(...matched.slice(index))
              isDeferred = true
              break
            }
            let ackBox: ReturnType<typeof hookMailbox> | undefined
            try {
              ackBox = hookMailbox(messages, ackBudget)
              await ackBox.ack(agent, session, claim.id, claim.nonce, `ACK ${claim.nonce}`, Date.now())
            } catch (error) {
              kept.push(claim)
              if (ackBox?.hasDeferred) isDeferred = true
              else {
                isAckFailed = true
                ackError = ackBox?.error ?? (error instanceof Error && error.message ? error.message : 'MAILBOX_FAILED')
              }
            }
          }
        }
        if (isAckFailed) process.stderr.write(`${s.localAgentMailboxFailed(ackError ?? 'MAILBOX_FAILED')}\n`)
        else if (isDeferred) process.stderr.write(`${s.localAgentMailboxDeferred}\n`)
        const isSaved = kept.length === 0
          ? saveAckClaims(codexAckFiles, [], atomic, checkDeadline)
          : kept.length === matched.length
            ? isPreSaved || saveAckClaims(codexAckFiles, kept, atomic, checkDeadline)
            : (Date.now() < hookDeadline && saveAckClaims(codexAckFiles, kept, atomic, checkDeadline)) || isPreSaved
        if (!isSaved) process.stderr.write(`${s.localAgentMailboxFailed('ACK_CLAIM_UNSAVED')}\n`)
      }
    }
  }
  // Only the live event has a host reading stdout. A queued event and recovery never claim.
  if (mode !== '--codex-report' && (report !== undefined || isDeliverOnly === true) && hookDeadline - Date.now() >= 300) {
    let mailbox: ReturnType<typeof hookMailbox> | undefined
    let setupError: string | null = null
    try { mailbox = hookMailbox(messages, hookDeadline - Date.now()) } catch (error) {
      setupError = error instanceof Error && error.message ? error.message : 'MAILBOX_FAILED'
    }
    if (isSessionEnd(agent, event)) {
      try { await mailbox?.end(agent, session, Date.now()) } catch {}
    } else if (agent === 'antigravity' && event === 'Stop') {
      // The turn is over: a reply whose first line is `ACK <code>` of a message handed over in it acknowledges that message.
      // The claim is spent here, matched or not; only an acknowledgement the board did not take is kept, as matched, for the next Stop.
      // Each claim is read from its own hand-over, so one kept claim never moves another's reading window.
      const files = ackClaimsFiles(root, messages, hash(`${agent}:${session}`))
      const claims = readAckClaims(files, readLocal)
      if (claims.length > 0) {
        const read = new Map<string, string[] | null>()
        const repliesOf = (from: number | undefined, isInputIn: boolean): string[] | null => {
          const key = `${from}:${isInputIn}`
          if (!read.has(key)) read.set(key, antigravityReplyFirstLines(raw.transcriptPath, from, isInputIn))
          return read.get(key) ?? null
        }
        const kept: typeof claims = []
        let isAckFailed = false, isUnreadable = false
        for (const claim of claims) {
          if (claim.matched !== true) {
            const lines = repliesOf(claim.from, claim.input === true)
            if (lines === null) {
              isUnreadable = true
              if (claim.from !== undefined) kept.push(claim)
              continue
            }
            if (!lines.some(line => line === `ACK ${claim.nonce}` || line.startsWith(`ACK ${claim.nonce} `))) continue
          }
          try {
            if (mailbox === undefined) throw new Error(setupError ?? 'MAILBOX_FAILED')
            await mailbox.ack(agent, session, claim.id, claim.nonce, `ACK ${claim.nonce}`, Date.now())
          } catch { kept.push({ id: claim.id, nonce: claim.nonce, matched: true }); isAckFailed = true }
        }
        if (isUnreadable) process.stderr.write(`${s.localAgentMailboxFailed('TRANSCRIPT_UNREADABLE')}\n`)
        if (isAckFailed) {
          if (mailbox?.hasDeferred) process.stderr.write(`${s.localAgentMailboxDeferred}\n`)
          else process.stderr.write(`${s.localAgentMailboxFailed(mailbox?.error ?? setupError ?? 'MAILBOX_FAILED')}\n`)
        }
        if (!saveAckClaims(files, kept, atomic, checkDeadline)) process.stderr.write(`${s.localAgentMailboxFailed('ACK_CLAIM_UNSAVED')}\n`)
      }
      // A turn that started before any board made the messages folder enrolled no mailbox, so a board started since offered
      // Copy only until the next turn (#1838). The turn end opens it, which claims nothing, after the acknowledgements so it
      // never takes their time. With no folder yet it does nothing and says nothing, as the turn start does. A Stop whose
      // surface cannot be told opens nothing, so it never replaces the surface the turn start enrolled. A board started before
      // this open existed refuses it until it restarts; the turn start still enrols the session there, so that refusal says
      // nothing either.
      const surface = antigravitySurface(raw.transcriptPath, raw.artifactDirectoryPath)
      if (surface !== SURFACE_IDS.unknown && hookDeadline - Date.now() >= 300) {
        try { await mailbox?.open(agent, session, surface, Date.now()) } catch {
          if (mailbox?.hasDeferred) process.stderr.write(`${s.localAgentMailboxDeferred}\n`)
          else if (mailbox?.error != null && mailbox.error !== 'INVALID_MAILBOX_CALL') process.stderr.write(`${mailboxFailedLine(s, mailbox.error)}\n`)
        }
      }
    } else if (agent === 'codex' && event === 'Stop') {
      // Then one message, only at a Stop no hook has continued yet and with the time to take, print and accept it. This runs
      // after the progress write, as a turn start does (#319, question 1): a hook stopped before it claims nothing.
      if (!isStepEnd(agent, event, raw) || hookDeadline - Date.now() < STEP_END_MIN_MS || mailbox === undefined) return false
      const transcript = raw.transcript_path
      const surface = codexSurface(typeof transcript === 'string' && transcript !== '' ? readSessionMeta(transcript, session) : null, process.env[CODEX_CLIENT_VARIABLE], process.env[CODEX_DAEMON_VARIABLE])
      // Only Codex in a terminal is shown to continue a turn this way; anywhere else (the desktop app, an editor, the
      // background service, or no transcript to tell) takes nothing, even a message that names no surface.
      const turnId = raw.turn_id
      const owner = hash(`${agent}:${session}`)
      const started = hookStarted ?? Date.now()
      const waited = canHoldAppWait(hookDeadline, started) && isAppQuestionWritten && workerAccepts && isHostTurn(turnId) && report?.askedRevision !== undefined
        ? await waitForCodexAnswer(messages, { session, hostTurn: turnId, started, questionToken: `${hash(`${owner}:asked`)}:${report.askedRevision}` }, started + CODEX_APP_WAIT_MS) : null
      if (surface !== SURFACE_IDS.cli && waited === null) return false
      const message = waited?.message ?? await mailbox.turn(agent, session, surface, Date.now(), undefined, { ...(isHostTurn(turnId) ? { hostTurn: turnId } : {}), isStepEnd: true })
      if (mailbox.hasDeferred) process.stderr.write(`${s.localAgentMailboxDeferred}\n`)
      else if (mailbox.error !== null) process.stderr.write(`${mailboxFailedLine(s, mailbox.error)}\n`)
      if (message === null) return false
      if (waited !== null) {
        const isPrinted = await markPrinted(
          () => hookMailbox(messages, Math.min(1000, hookDeadline - Date.now()), 1000).printed(agent, session, message, Date.now()),
          () => hookMailbox(messages, Math.min(1000, hookDeadline - Date.now()), 1000).release(agent, session, message.ref ?? '', Date.now(), true),
          () => hookDeadline - Date.now() >= 500)
        if (!isPrinted) { waited.close(); return false }
      }
      // Printed before anything says it was handed over: a write that fails leaves the claim unaccepted, so it reads Unsure
      // after its lease and is never handed out again, rather than Delivered for a message Codex never got.
      try {
        await new Promise<void>((done, fail) => process.stdout.write(`${JSON.stringify(stepEndEnvelope(deliveryText(message, s)))}\n`, error => error ? fail(error) : done()))
      } catch { waited?.close(); return true }
      // The code is kept for the next Stop before the acceptance, so a hook stopped after Codex has the message still leaves it.
      // A handed-over message holds nothing until its ACK, as every hook's (#319, question 2).
      let isSaved = false
      if (/^[0-9a-f]{6}$/.test(message.nonce)) {
        try { isSaved = saveAckClaims(codexAckFiles, [...readAckClaims(codexAckFiles, readLocal).filter(one => one.id !== message.id), { id: message.id, nonce: message.nonce, ...(waited && isHostTurn(turnId) ? { turn: turnId } : {}) }].slice(-ACK_CLAIMS_KEEP), atomic, checkDeadline) } catch {}
      }
      if (!isSaved) process.stderr.write(`${s.localAgentMailboxFailed('ACK_CLAIM_UNSAVED')}\n`)
      try { await acceptHandOver(mailbox, workerAccepts, agent, session, message) } catch {}
      waited?.close()
      return true
    } else if (isTurnStart(agent, event)) {
      let message = null
      const transcript = raw.transcript_path
      const surface = agent === 'cursor' ? SURFACE_IDS.cursor : agent === 'antigravity' ? antigravitySurface(raw.transcriptPath, raw.artifactDirectoryPath)
        : agent === 'codex' ? codexSurface(typeof transcript === 'string' && transcript !== '' ? readSessionMeta(transcript, session) : null, process.env[CODEX_CLIENT_VARIABLE], process.env[CODEX_DAEMON_VARIABLE])
        : SURFACE_IDS.cli
      // A Codex turn start names its turn, so an answer the board queues while it runs is bound to it (#319).
      const turnId = raw.turn_id
      const hostTurn = agent === 'codex' && isHostTurn(turnId) ? { hostTurn: turnId } : {}
      const isTyped = agent === 'codex' && event === 'UserPromptSubmit' && isHostTurn(turnId) && typeof raw.prompt === 'string'
        && !raw.prompt.includes('<<<AB-') && !raw.prompt.startsWith('This is an app-generated request for a suggested next user')
      const claim = isTyped ? readAckClaims(ackClaimsFiles(root, messages, hash(`${agent}:${session}`), 'codex-acks'), readLocal).findLast(one => one.turn === turnId) : undefined
      const tail = claim === undefined ? null : readSessionTail(transcript, session)
      const supersede = tail === null || claim === undefined ? null : codexWaitPromptNote(tail, claim.nonce, s)
      try { message = await mailbox?.turn(agent, session, surface, Date.now(), undefined, { ...hostTurn, ...(seq === undefined ? {} : { seq }) }) ?? null } catch {}
      const failed = mailbox?.error ?? setupError
      if (mailbox?.hasDeferred) process.stderr.write(`${s.localAgentMailboxDeferred}\n`)
      else if (failed !== null) process.stderr.write(`${mailboxFailedLine(s, failed)}\n`)
      const owner = hash(`${agent}:${session}`)
      const recordFile = join(root, 'sessions', `${owner}.json`)
      let pushed: string[] = []
      try {
        const saved = readLocal(recordFile)
        const parsed = saved === null ? null : JSON.parse(saved) as { pushed?: unknown }
        if (Array.isArray(parsed?.pushed)) pushed = parsed.pushed.filter((one): one is string => typeof one === 'string')
      } catch {}
      let pushResult: PushResult = { note: null, keys: [] }
      try {
        const text = isDeliverOnly === true ? null : readLocal(progress)
        if (text !== null && report !== undefined) {
          const here = [...hereNames(raw.cwd ?? folder), report.project].filter(name => name !== '')
          const isGeneric = Object.values(STRINGS).some(one => [one.codexTask, one.localAgentTask(agent)].includes(report.title))
          pushResult = sessionPushNote(parseProgress(text), here, {
            sessionId: owner.slice(0, 8), agent, resume: session,
            ...(isGeneric ? {} : { title: report.title }), steps: report.steps,
          }, new Set(pushed), Date.now(), s)
        }
      } catch {}
      const savePushed = (): void => {
        if (pushResult.keys.length === 0) return
        try {
          const saved = readLocal(recordFile)
          if (saved !== null) {
            const record = JSON.parse(saved) as Json
            const replaced = pushResult.replaced ?? {}
            const current = Array.isArray((record as { pushed?: unknown }).pushed)
              ? ((record as { pushed?: unknown }).pushed as unknown[]).filter((one): one is string => typeof one === 'string')
              : pushed
            const nextPushed = [...new Set([...current.map(one => (Object.hasOwn(replaced, one) ? replaced[one]! : one)), ...pushResult.keys])].slice(-64)
            atomic(recordFile, `${JSON.stringify({ ...record, pushed: nextPushed }, null, 2)}\n`, checkDeadline, true)
          }
        } catch {}
      }
      if (message !== null || pushResult.note !== null || supersede !== null) {
        let hasWritten = false
        try {
          const combined = [supersede ?? '', message === null ? '' : deliveryText(message, s), pushResult.note ?? ''].filter(Boolean).join('\n\n')
          const envelope = turnStartEnvelope(agent, event, combined, base, session)
          await new Promise<void>((done, fail) => process.stdout.write(`${JSON.stringify(envelope, null, 2)}\n`, error => error ? fail(error) : done()))
          hasWritten = true
        } catch {}
        if (hasWritten && message !== null && agent === 'antigravity' && /^[0-9a-f]{6}$/.test(message.nonce)) {
          saveAntigravityAckClaim(root, messages, owner, raw.transcriptPath, message.id, message.nonce, readLocal, atomic, checkDeadline, s,
            event === 'PreInvocation' && Number.isSafeInteger(raw.invocationNum) && (raw.invocationNum as number) > 0)
        }
        if (hasWritten && message !== null && mailbox !== undefined) try { await acceptHandOver(mailbox, workerAccepts, agent, session, message) } catch {}
        if (hasWritten || pushResult.note === null) savePushed()
        return true
      }
      savePushed()
    }
  }
  return false
}

// Written before acceptance so a hook killed after the model saw the message still leaves its ACK code for Stop (#1416).
const saveAntigravityAckClaim = (
  root: string,
  messages: string,
  owner: string,
  transcriptPath: unknown,
  id: string,
  nonce: string,
  readLocal: (file: string) => string | null,
  atomic: TurnDelivery['atomic'],
  checkDeadline: () => void,
  s: Strings,
  isLaterInvocation = false,
): void => {
  let isSaved = false
  try {
    const files = ackClaimsFiles(root, messages, owner)
    const size = antigravityTranscriptSize(transcriptPath)
    // An empty or missing transcript cannot hold the turn's input yet, even at a later invocation.
    const isInputIn = size !== null && size > 0 && (isLaterInvocation || antigravityInputIsIn(transcriptPath, size) === true)
    const claim = size === null ? { id, nonce } : { id, nonce, from: size, ...(isInputIn ? { input: true as const } : {}) }
    isSaved = saveAckClaims(files, [...readAckClaims(files, readLocal).filter(one => one.id !== id), claim].slice(-ACK_CLAIMS_KEEP), atomic, checkDeadline)
  } catch {}
  if (!isSaved) process.stderr.write(`${s.localAgentMailboxFailed('ACK_CLAIM_UNSAVED')}\n`)
}

const STOP_WAIT_VISIBLE_MS = 30_000
const STOP_WAIT_CAP_MS = 28_000
// Only a test process may shorten the 30 s hold's cap, so a test shows the long hold waits past it in seconds (#2045).
const stopWaitCap = (): number => process.env.AGENT_BOARD_TEST_PID && Number(process.env.AGENT_BOARD_STOP_WAIT_CAP_MS) > 0
  ? Math.min(Number(process.env.AGENT_BOARD_STOP_WAIT_CAP_MS), STOP_WAIT_CAP_MS) : STOP_WAIT_CAP_MS
const STOP_WAIT_POLL_MS = 400
const STOP_WAIT_EXECUTION_CAP = 8
// The long hold's look at the board (#2045): how long it waits for the board's answer, and how many looks in a row may go
// unanswered before the hold ends.
const LONG_HOLD_LOOK_MS = 1000
const LONG_HOLD_MISSES = 3
// The wait between tries to give back an answer claimed after agy's turn was taken.
const STOP_WAIT_RELEASE_GAP_MS = 150
// Kept back for one final give-back try when less than STOP_WAIT_RELEASE_GAP_MS remains (#2732).
const STOP_WAIT_RELEASE_LAST_MS = 50
// Kept back by a give-back while the hold looks, for its last word to the board (`end` in deliverAntigravityStopWait): a ping
// of at most 250 ms, with 100 ms to spare. Kept by the hook's own clock: time a try takes beyond its request's wait (the
// mailbox's file reads) comes out of it, and the end ping is then shorter or not sent (the card reads `nextTurn` after
// HOLD_ALIVE_MS instead of at once). Where the answer goes does not depend on it.
const STOP_WAIT_END_PING_MS = 350
// A give-back's next try (#2045): how long its request may wait for the board, or null when no try fits. A try after the first
// waits STOP_WAIT_RELEASE_GAP_MS before it; `keep` is the time held back after it: STOP_WAIT_END_PING_MS while the hold has
// told the board it is looking and not yet said it ended, else nothing. No floor of its own, so a give-back is tried until
// the hook's time runs out.
export const giveBackTry = (tries: number, now: number, hookDeadline: number, keep: number): number | null => {
  const left = hookDeadline - now - keep - (tries > 0 ? STOP_WAIT_RELEASE_GAP_MS : 0)
  return left > 0 ? Math.min(1500, left) : null
}
// When a give-back stops trying (#2045): at the claim's lease, past which a try changes nothing, or `keep` before the hook's
// end (the hold's last word to the board), whichever comes first. The long hold's end is hours away, so without the lease the
// person's own text could wait on a board that refuses every try; `keep` matters only near the hook's end.
export const giveBackDeadline = (hookDeadline: number, keep: number, claimed: number, lease = MAILBOX_LEASE_MS): number => Math.min(hookDeadline - keep, claimed + lease)
// Where the claim's lease starts: the store's own claim time, which the claim returns, or else the hook's time just before it
// asked, which is no later.
export const leaseStart = (claimed: unknown, askedAt: number, now: number): number =>
  typeof claimed === 'number' && Number.isFinite(claimed) && claimed >= askedAt && claimed <= now ? claimed : askedAt
// The lease as the give-back reads it; a test may shorten it, as it may the 30 s hold's cap (stopWaitCap).
const giveBackLease = (): number => process.env.AGENT_BOARD_TEST_PID && Number(process.env.AGENT_BOARD_GIVE_BACK_LEASE_MS) > 0
  ? Math.min(Number(process.env.AGENT_BOARD_GIVE_BACK_LEASE_MS), MAILBOX_LEASE_MS) : MAILBOX_LEASE_MS
// The give-back's tries (#2045), with its clock, its sleep and its release passed in, so a test runs the same loop on a
// simulated clock: null once the board took the answer back, else the last error (MAILBOX_FAILED when no try fitted).
export type GiveBackIo = {
  now: () => number
  sleep: (ms: number) => Promise<void>
  release: (wait: number) => Promise<void>
}
export const runGiveBack = async (hookDeadline: number, keep: number, io: GiveBackIo): Promise<string | null> => {
  let releaseError = 'MAILBOX_FAILED'
  let isLastTried = false
  for (let tries = 0; ; tries++) {
    if (tries > 0) {
      if (giveBackTry(tries, io.now(), hookDeadline, keep) !== null) {
        await io.sleep(STOP_WAIT_RELEASE_GAP_MS)
      } else {
        const left = hookDeadline - io.now() - keep
        if (isLastTried || left <= STOP_WAIT_RELEASE_LAST_MS) break
        isLastTried = true
        await io.sleep(left - STOP_WAIT_RELEASE_LAST_MS)
      }
    }
    const wait = giveBackTry(0, io.now(), hookDeadline, keep)
    if (wait === null) break
    try {
      await io.release(wait)
      return null
    } catch (error) {
      releaseError = error instanceof Error && error.message ? error.message : 'MAILBOX_FAILED'
    }
  }
  return releaseError
}

// The hold's wait (#2078), with its clock, its sleep and its board passed in, so a test runs the same loop on a simulated clock.
export type StopWaitIo = {
  now: () => number
  sleep: (ms: number) => Promise<void>
  hasQuestion: () => boolean
  look: () => Promise<boolean>
  poll: (left: number) => Promise<boolean>
  end: () => Promise<void>
  // True once the person stopped agy's turn (#2045): the hold ends at once and makes no last poll.
  isGone: () => boolean
}
// `cap`: how long the hold waits at most; the long hold (#2045) passes its hook's whole time, so only the deadline ends it.
export const runStopWait = async (hookDeadline: number, io: StopWaitIo, cap = STOP_WAIT_CAP_MS): Promise<boolean> => {
  const waitEnd = Math.min(io.now() + cap, hookDeadline - 1000)
  try {
    for (let iter = 1; io.now() < waitEnd; iter++) {
      const sleepMs = Math.min(STOP_WAIT_POLL_MS, waitEnd - io.now())
      if (sleepMs <= 0) break
      await io.sleep(sleepMs)
      if (io.isGone()) break
      // Each step runs only if the end still fits after its longest run (stopWaitStep), so the end below always has its time.
      let step = stopWaitStep(iter, false, io.now(), hookDeadline)
      if (step.do === 'look') {
        // Reading the question takes time no step budgets (a large progress.md), so the rule is read again after it.
        if (!io.hasQuestion()) break
        step = stopWaitStep(iter, false, io.now(), hookDeadline)
        if (step.do !== 'look' || !await io.look()) break
        step = stopWaitStep(iter, true, io.now(), hookDeadline)
      }
      if (step.do !== 'poll') break
      if (await io.poll(step.left)) return true
    }
    // An answer sent while the board still read `now` is the hold's to hand over: the hold first says it ended, then looks
    // once more. The board decides a send's line and queues it in one step, so every send after the end reads `nextTurn`,
    // and every send before it is in the mailbox by the time the board answers the end.
    await io.end()
    const left = hookDeadline - io.now()
    return left >= 300 && !io.isGone() ? await io.poll(left) : false
  } finally {
    await io.end()
  }
}

// Loopback-only ping check for an open visible board page (#1841); never reads any Antigravity port, token, or sign-in.
// `holdId`: the hold's session mailbox, sent with the look so the board reads this session's route as `now` while the looks keep coming (#2045).
// `isEnd`: the hold's last word, so the board reads the session's route as `nextTurn` again at once rather than after HOLD_ALIVE_MS.
// The board's answer: null when no board answered, else how long ago a visible page was seen (null when none was, #2045).
// `run`: this hook's own hold, so the end word of a hold that just ended leaves a newer hold of the same session reading `now`.
const boardPing = async (messages: string, timeoutMs: number, holdId?: string, isEnd = false, isLong = false, run?: string): Promise<{ pageAgo: number | null } | null> => {
  let owner: { pid?: unknown; url?: unknown }
  try {
    const lockRaw = readFileSync(join(messages, 'server.lock'), 'utf8')
    if (!/^[1-9][0-9]*$/.test(lockRaw)) return null
    const pid = Number(lockRaw)
    try { process.kill(pid, 0) } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EPERM') return null
    }
    const ownerRaw = readFileSync(join(messages, 'server.owner'), 'utf8')
    if (!ownerRaw) return null
    owner = JSON.parse(ownerRaw) as { pid?: unknown; url?: unknown }
    if (!owner || typeof owner !== 'object' || owner.pid !== pid || typeof owner.url !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+\/\?t=[\w-]+$/.test(owner.url)) return null
  } catch { return null }
  const url = new URL(owner.url as string)
  const token = url.searchParams.get('t')
  if (!token) return null
  return await new Promise<{ pageAgo: number | null } | null>(resolve => {
    let settled = false
    const finish = (value: { pageAgo: number | null } | null): void => { if (!settled) { settled = true; clearTimeout(timer); resolve(value) } }
    const req = request(new URL('/api/ping', url), { method: 'GET', headers: { 'x-board-token': token, ...(holdId === undefined ? {} : { 'x-board-hold': holdId }), ...(holdId !== undefined && isEnd ? { 'x-board-hold-end': '1' } : {}), ...(holdId !== undefined && isLong && !isEnd ? { 'x-board-hold-long': '1' } : {}), ...(holdId !== undefined && run !== undefined ? { 'x-board-hold-run': run } : {}) } }, res => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { text += chunk; if (text.length > 65_536) { req.destroy(); finish(null) } })
      res.on('end', () => {
        if (res.statusCode !== 200) return finish(null)
        try {
          const parsed = JSON.parse(text) as { pageAgo?: unknown }
          finish(typeof parsed.pageAgo === 'number' && Number.isFinite(parsed.pageAgo) ? { pageAgo: parsed.pageAgo }
            : parsed.pageAgo === null ? { pageAgo: null } : null)
        } catch { finish(null) }
      })
      res.on('error', () => finish(null))
    })
    const timer = setTimeout(() => { req.destroy(); finish(null) }, Math.max(50, timeoutMs))
    req.on('error', () => finish(null))
    req.end()
  })
}

// The most reads of the mark one settled read makes.
const MARK_READS = 4
// The conversation's mark (antigravityConversationMark: `<database>|<write-ahead log>`, each `size:mtime` or empty) once two
// reads in a row agree (#2171), for the long hold's start: the mark's two file reads can straddle agy folding its write-ahead
// log into the database and pair the old database with no log, which is no mark agy ever left. A read that fails among
// agreeing ones is read again. Null when no two reads in a row agree, or every read fails.
export const settledMark = (read: () => string | null): string | null => {
  let last = read()
  for (let reads = 1; reads < MARK_READS; reads++) {
    const now = read()
    if (now === last) return now
    last = now
  }
  return null
}

// One look at whether agy's turn was taken while a hold waits (#2045, #2171). The long hold watches agy's log alone: a fold of
// the write-ahead log and agy's database write after Esc can leave the same files, so the conversation's mark can neither show
// nor rule out a key press, while agy logs each key that takes the turn (Esc, Ctrl+C, alt+m, Enter, quitting). The 30 s hold
// also ends on any change of the mark, as on main. The log read is the last read before the hold decides: no read may come
// after it, or a key logged during that read would be judged by a read that cannot see it.
export const turnLook = (was: string, isLong: boolean, readMark: () => string | null, readLog: () => unknown): boolean => {
  const isMarkChanged = !isLong && readMark() !== was
  return readLog() !== false || isMarkChanged
}

// Whether the session's row waits on the person; null when progress.md could not be read.
const questionState = (progress: string, session: string, readLocal: (file: string) => string | null, hash: (text: string) => string, agent = 'antigravity'): boolean | null => {
  try {
    const text = readLocal(progress)
    if (text === null) return null
    const shortId = hash(`${agent}:${session}`).slice(0, 8)
    return parseProgress(text).some(project => project.tasks.some(task =>
      task.auto?.agent === agent && (task.auto.session === shortId || task.auto.resume === session)
      && task.auto.state === 'waiting' && task.steps.some(step => step.status === 'waiting')))
  } catch { return null }
}
const hasWaitingQuestion = (progress: string, session: string, readLocal: (file: string) => string | null, hash: (text: string) => string, agent = 'antigravity'): boolean =>
  questionState(progress, session, readLocal, hash, agent) === true

// Kept back to print an answer once it is saved.
const STOP_WAIT_PRINT_MS = 250
// The mailbox of one take by agy's turn-end hold, which may wait `left`. No turn start waits on it, so its store claim may take
// longer than a turn-start hook's 120 ms, but only while the slowest save and the print still fit before the hook ends: an
// answer saved and never printed would read Unsure (#2128).
const stopWaitMailbox = (messages: string, left: number, hookDeadline: number): ReturnType<typeof hookMailbox> => {
  const wait = Math.min(1500, left)
  return hookMailbox(messages, wait, undefined, Math.max(120, Math.min(wait, hookDeadline - Date.now() - STORE_SAVE_MS - STOP_WAIT_PRINT_MS)))
}

// Route H (#1841): second sequential agy Stop handler (`StopWait`, 30 s budget).
// Claims an already-queued board message or waits while a waiting `[?]` block and a visible board page are active,
// returning `{"decision":"continue","reason":...}` without holding any mailbox claim during the wait.
// `isLong` (`StopHold`, #2045): the owner's rule that an answer must reach a stopped session, however late it comes. The hold
// then waits until its hook's time (hours) runs out, while the board runs, visible page or not, so an answer given long after
// the turn ended still goes in. It ends as the short hold does, and also at once when the person types anything into agy or
// quits it (agy's log), so the person is never left waiting on it. A headless run (`agy -p`, #2322) has no window to type into
// and a script may wait on it, so it gets the 30 s hold instead: agy's command line, read as the long hold starts, says so.
export const deliverAntigravityStopWait = async (
  delivery: Omit<TurnDelivery, 'mode' | 'agent' | 'event' | 'report' | 'folder' | 'base' | 'hereNames'>,
  isLongAsked = false,
): Promise<boolean> => {
  // Turned off before the hold starts when the run turns out headless; read at each use, below.
  let isLong = isLongAsked
  const { session, raw, progress, home, root, hookStarted, s, workerAccepts, hash, readLocal, atomic, checkDeadline } = delivery
  // Brought forward to StopWait's own end when a headless run gets the 30 s hold (#2322); read at each use, below.
  let { hookDeadline } = delivery
  if (antigravitySurface(raw.transcriptPath, raw.artifactDirectoryPath) !== SURFACE_IDS.antigravityTui) return false
  const termination = raw.terminationReason
  if (termination !== undefined && termination !== '' && termination !== 'NO_TOOL_CALL') return false
  if (typeof raw.error === 'string' && raw.error !== '') return false
  if (raw.fullyIdle === false) return false
  if (typeof raw.executionNum === 'number' && raw.executionNum >= STOP_WAIT_EXECUTION_CAP) return false
  if (hookDeadline - Date.now() < 300) return false

  const messages = defaultMessagesDirectory(progress, home, process.env, process.platform)
  const owner = hash(`antigravity:${session}`)
  // The person can stop agy's turn (Esc, Ctrl+C) or send their own text into it (alt+m) while this hook runs, and agy may then
  // drop what the hook prints (#2045 A2). agy has no hook for either, but its log says so at once; the watch reads only what
  // agy logs from now on.
  const logWatch = antigravityLogWatch(raw.transcriptPath, home, session, isLong)
  // agy killed outright (Task Manager, a crash) logs nothing, while the hook worker it started goes on, so the long hold also
  // watches agy's processes: the one the worker names (on Windows the cmd agy ran it through) and that one's parent, started no
  // later. They are read only as the hold starts (below), where a no costs nothing; until then none are known.
  let agyPids: number[] | null = null
  const isAgyGone = (): boolean => agyPids !== null && !agyPids.every(isAlive)
  // This hook's own hold, named in each look and in its end word.
  const holdRun = randomBytes(4).toString('hex')

  let lastIssue: string | null = null
  const reportMailbox = (mailbox: ReturnType<typeof hookMailbox> | undefined, setupError: string | null = null, dedupe = true): void => {
    const issue = mailbox?.hasDeferred ? 'DEFERRED' : (mailbox?.error ?? setupError)
    if (issue === null || (dedupe && issue === lastIssue)) return
    if (dedupe) lastIssue = issue
    if (issue === 'DEFERRED') process.stderr.write(`${s.localAgentMailboxDeferred}\n`)
    else process.stderr.write(`${mailboxFailedLine(s, issue)}\n`)
  }

  const handOver = async (message: NonNullable<Awaited<ReturnType<ReturnType<typeof hookMailbox>['turn']>>>, mailbox: ReturnType<typeof hookMailbox>): Promise<boolean> => {
    const payload = `${JSON.stringify({ decision: 'continue', reason: deliveryText(message, s) })}\n`
    try {
      await new Promise<void>((done, fail) => process.stdout.write(payload, error => error ? fail(error) : done()))
    } catch { return true }
    if (/^[0-9a-f]{6}$/.test(message.nonce)) saveAntigravityAckClaim(root, messages, owner, raw.transcriptPath, message.id, message.nonce, readLocal, atomic, checkDeadline, s)
    let isAccepted = false
    let acceptError: string | null = null
    try { isAccepted = await acceptHandOver(mailbox, workerAccepts, 'antigravity', session, message) } catch (error) {
      acceptError = error instanceof Error && error.message ? error.message : 'MAILBOX_FAILED'
    }
    if (!isAccepted) reportMailbox(mailbox, acceptError ?? 'MAILBOX_FAILED', false)
    return true
  }

  // An answer claimed after the turn was taken is given back, and nothing is printed: it goes back to the queue for the next
  // turn once a try is applied within the claim's 30 s lease. A claim left past its lease is never handed out again, so a
  // give-back that failed is tried again on a new connection until the claim's lease ends, from when the store granted it, or
  // until `keep` before the hook's end, whichever comes first (giveBackDeadline, runGiveBack): the long hold's end is hours
  // away. Giving the same claim back twice changes nothing. Each request may wait the try's whole time for the board, not a
  // turn-start hook's 150 ms, so a slow board's answer is read rather than tried again. Where a try lands (#2084):
  // - A running board applies a try it has read even after the hook stopped waiting for it (replyMessage in
  //   scripts/board-serve.ts): within the lease the answer is queued, even when the reply is lost; past it the try changes
  //   nothing (releaseMailboxMessage in hooks/hook-messages.ts) and the claim lapses as below.
  // - A running board that refuses a try (409, or 503 while its store is busy) applies nothing, and the hook tries again.
  // - With no board running the hook writes the store itself, under the same lease rule.
  // - When no try is applied (the board could not be reached, or it refused every try), the claim lapses at the end of its
  //   lease and the answer reads Unsure (HOLDER_LOST), never delivered. An earlier try that was applied keeps the answer queued,
  //   whatever becomes of the later ones. A board start before the next turn takes it makes a live claim, and an answer handed
  //   back with its ACK code, read Unsure (BOARD_RESTARTED) (restartMessages in hooks/messaging.ts).
  // The person learns of a failed give-back from that Unsure card only: the error line below goes to the hook's stderr, which
  // the installed hook worker does not keep, and a second notice through a board that could not be reached would fail with it.
  const giveBack = async (mailbox: ReturnType<typeof hookMailbox>, keep: number, claimed: number): Promise<void> => {
    const ref = mailbox.lastRef
    if (ref === null) return
    const releaseError = await runGiveBack(giveBackDeadline(hookDeadline, keep, claimed, giveBackLease()), 0, {
      now: () => Date.now(),
      sleep: ms => new Promise(done => setTimeout(done, ms)),
      release: wait => hookMailbox(messages, wait, wait, wait).release('antigravity', session, ref, Date.now(), false, Date.now() + wait),
    })
    if (releaseError !== null) reportMailbox(mailbox, releaseError, false)
  }

  let immediateBox: ReturnType<typeof hookMailbox> | undefined
  let immediate = null
  let immediateError: string | null = null
  const immediateAt = Date.now()
  try {
    immediateBox = stopWaitMailbox(messages, hookDeadline - Date.now(), hookDeadline)
    immediate = await immediateBox.turn('antigravity', session, SURFACE_IDS.antigravityTui, Date.now()) ?? null
  } catch (error) {
    immediateError = error instanceof Error && error.message ? error.message : 'MAILBOX_FAILED'
  }
  reportMailbox(immediateBox, immediateError)
  if (immediate !== null && immediateBox !== undefined) {
    // An answer queued before the turn ended, claimed as the person took the turn, or when agy's log can no longer say: it
    // waits for the next turn, and the hold, not started, has nothing to say after the give-back. With no log there at all,
    // the answer is handed over as before. The long hold's first claim is this one too (#2045): its own checks run only as it
    // starts, below, where nothing is claimed, so nothing that takes time comes between this claim and its one look.
    if (logWatch !== null && logWatch() !== false) {
      await giveBack(immediateBox, 0, leaseStart(immediate.claimed, immediateAt, Date.now()))
      return false
    }
    return await handOver(immediate, immediateBox)
  }
  if (immediateBox === undefined || immediateBox.hasNoFolder) return false

  if (!hasWaitingQuestion(progress, session, readLocal, hash)) return false
  // After Esc or Ctrl+C agy also writes this conversation's database, about a second later. The 30 s hold notes the database now
  // and claims nothing once it or agy's log says the turn was taken. The long hold, which agy's own folds of the database would
  // end, watches agy's log alone (turnLook) and reads the database, settled, only to start: it holds no conversation agy keeps
  // no database for (#2171). With no database or no log neither hold starts, and a log that can no longer be read ends either,
  // so an answer waits for the next turn rather than going to a turn that may be gone.
  const readMark = (): string | null => antigravityConversationMark(raw.transcriptPath, home, session)
  const turnMark = isLong ? settledMark(readMark) : readMark()
  if (turnMark === null || isLong && turnMark.startsWith('|') || logWatch === null) return false
  // Once seen, a taken turn stays taken.
  let isTaken = false
  const isTurnGone = (): boolean => {
    if (isTaken) return true
    return isTaken = isAgyGone() || turnLook(turnMark, isLong, readMark, logWatch)
  }
  // A turn taken while the hook's first look waited for the board: the hold does not start, so the card never reads `now`.
  if (isTurnGone()) return false
  if (isLong) {
    // Text the person sent while the model still wrote waits in agy until this hook ends, so the long hold does not start over it.
    if (antigravityLogHasQueuedInput(raw.transcriptPath, home, session) !== false) return false
    // agy's processes, read only here: a turn that does not end on a question never waits for them (seconds on Windows), and
    // when they cannot be read the hold does not start. A key pressed while they were read ends it too (isTurnGone).
    // StopWait's own end, counted from the hook's start as the hook worker counts it (its timeout less a second): the reads
    // end by it, and a headless run's hold ends by it (below).
    const shortEnd = (hookStarted ?? Date.now()) + hookTimeout('antigravity', 'StopWait') - 1000
    const run = agyProcesses(shortEnd)
    if (run === null) return false
    agyPids = run.pids
    if (isTurnGone()) return false
    // A headless run (#2322) is held as StopWait holds: up to its cap, and only while a page was seen. What the long hold
    // read to start stays as it is: the settled mark is a mark the 30 s hold compares as well, and agy's log watch, which also
    // ends the hold when agy reads typed text or quits, reads only what agy logs from now on.
    // Its end is StopWait's, so the reads before the hold do not lengthen it.
    if (run.isPrint) {
      isLong = false
      hookDeadline = Math.min(hookDeadline, shortEnd)
    }
  }
  // The hold tells the board it is looking (#2045) only once a page was seen, so a hold that is about to end never makes the board read `now`.
  const holdId = mailboxId('antigravity', session)
  let hasStarted = false
  let misses = 0
  const isLooking = async (timeoutMs: number): Promise<boolean> => {
    // The long hold needs only a running board: the person may open the page, or answer, long after the turn ended. A board
    // busy as the turn ends (live: it registered the hold but answered after 250 ms) gets a second to answer while more than a
    // minute is left, and the hold ends on the third look in a row it does not answer, so one slow look does not end it.
    if (isLong) {
      const isUp = await boardPing(messages, hookDeadline - Date.now() > 60_000 ? LONG_HOLD_LOOK_MS : timeoutMs, holdId, false, true, holdRun) !== null
      misses = isUp ? 0 : misses + 1
      return isUp || hasStarted && misses < LONG_HOLD_MISSES
    }
    const ago = (await boardPing(messages, timeoutMs))?.pageAgo ?? null
    if (ago === null || ago > STOP_WAIT_VISIBLE_MS) return false
    await boardPing(messages, timeoutMs, holdId, false, false, holdRun)
    return true
  }
  // However the hold ends (an answer handed over, its cap, the page gone, the question settled), it says so, so the card
  // goes back to `nextTurn` at once (#2045). A hold that dies without this word is dropped after HOLD_ALIVE_MS.
  let hasEnded = false
  const end = async (): Promise<void> => {
    if (hasEnded) return
    hasEnded = true
    const left = hookDeadline - Date.now()
    if (left > 150) await boardPing(messages, Math.min(250, left - 100), holdId, true, false, holdRun)
  }
  // The hold tells the board it is looking only when it will still have time to say it ended and look once more.
  if (stopWaitStep(5, false, Date.now(), hookDeadline).do !== 'look') return false
  // A board that took the long hold's first look but answered too late already reads `now`: the hold says it ended, so the
  // card goes back to `nextTurn` at once rather than after HOLD_ALIVE_MS.
  if (!await isLooking(250)) {
    if (isLong) await end()
    return false
  }
  hasStarted = true

  // One look in the session's mailbox: true once an answer was handed over.
  const poll = async (left: number): Promise<boolean> => {
    let pollBox: ReturnType<typeof hookMailbox> | undefined
    let polled = null
    let pollError: string | null = null
    const pollAt = Date.now()
    try {
      pollBox = stopWaitMailbox(messages, left, hookDeadline)
      polled = await pollBox.turn('antigravity', session, SURFACE_IDS.antigravityTui, Date.now()) ?? null
    } catch (error) {
      pollError = error instanceof Error && error.message ? error.message : 'MAILBOX_FAILED'
    }
    reportMailbox(pollBox, pollError)
    if (polled === null || pollBox === undefined) return false
    // The turn was taken after the hold last looked and before the board answered its claim. The give-back keeps 350 ms back
    // for the hold's last word to the board, unless the hold already said it ended (the last poll).
    if (isTurnGone()) {
      await giveBack(pollBox, hasEnded ? 0 : STOP_WAIT_END_PING_MS, leaseStart(polled.claimed, pollAt, Date.now()))
      return false
    }
    return await handOver(polled, pollBox)
  }
  return await runStopWait(hookDeadline, {
    now: () => Date.now(),
    sleep: ms => new Promise(done => setTimeout(done, ms)),
    hasQuestion: () => hasWaitingQuestion(progress, session, readLocal, hash),
    look: () => isLooking(250),
    poll,
    end,
    isGone: isTurnGone,
  }, isLong ? Infinity : stopWaitCap())
}

// Grok Build's own Stop hold (#1404): a second Stop command, run after the reporter, that keeps a turn that ended on a question
// open until the person answers on the board, then blocks the stop with the answer, so Grok goes on in the same turn. An answer
// left queued is taken at the next `end_turn` Stop, question or not (the next-turn floor). The hold takes no claim while it
// waits, ends with no output when the board stops, and takes nothing once less than STEP_END_MIN_MS is left before its end.
const GROK_HOLD_POLL_MS = 1000
// A hold can wait up to 1.5 s for each take when at least that much plus STEP_END_MIN_MS remains before `end`; shorter
// hooks keep hookMailbox's 150 ms default wait (#2060).
const GROK_HOLD_BOARD_WAIT_MS = 1500
// Only a test process may shorten the poll, so a test that waits several polls runs in a fraction of the time.
const grokHoldPollMs = (): number => process.env.AGENT_BOARD_TEST_PID && Number(process.env.AGENT_BOARD_GROK_HOLD_POLL_MS) > 0
  ? Math.min(Number(process.env.AGENT_BOARD_GROK_HOLD_POLL_MS), GROK_HOLD_POLL_MS) : GROK_HOLD_POLL_MS
// Grok counts the hook's timeout from when it started the hook's shell; the hold reads that start from the shell's row, and
// ends this much before Grok's count says, for the row's whole seconds outside Windows and the last write (#1404).
const GROK_SHELL_ALLOWANCE_MS = 60_000
// A read of Grok's window list, the board's lock or progress.md can fail while another program replaces the file: a poll with
// any read that failed takes nothing, and this many such polls in a row end the hold.
const GROK_HOLD_MISSES = 3
// The shell's row is read once, before anything touches the mailbox; each read is given this long, and one that takes longer
// reads as unknown, so nothing is taken (outside Windows the shell and its parent are two reads). Live on Windows it took 2.2 to
// 3.8 s (#1404).
const GROK_ROW_TIMEOUT_MS = 10_000

type MailboxMessage = NonNullable<Awaited<ReturnType<ReturnType<typeof hookMailbox>['turn']>>>

const isAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM' }
}

// A command line's words as a Windows program reads its own (CommandLineToArgvW, Windows' CommandLine and a test's table; Linux
// gives the words themselves): white space splits them outside double quotes; 2n backslashes before a quote are n and the
// quote opens or closes, 2n+1 are n and a quote that is text; `""` inside quotes is a quote that is text; other backslashes
// are text.
export const commandWords = (line: string): string[] => {
  const words: string[] = []
  let word: string | null = null
  let isQuoted = false
  for (let at = 0; at < line.length; at += 1) {
    const char = line[at] as string
    if (char === '\\') {
      let count = 0
      while (line[at + count] === '\\') count += 1
      if (line[at + count] !== '"') { word = (word ?? '') + '\\'.repeat(count); at += count - 1; continue }
      word = (word ?? '') + '\\'.repeat(Math.floor(count / 2))
      at += count
      if (count % 2 === 1) word += '"'
      else isQuoted = !isQuoted
      continue
    }
    if (char === '"') {
      if (isQuoted && line[at + 1] === '"') { word = (word ?? '') + '"'; at += 1; continue }
      isQuoted = !isQuoted
      word ??= ''
      continue
    }
    if (!isQuoted && /\s/.test(char)) { if (word !== null) words.push(word); word = null; continue }
    word = (word ?? '') + char
  }
  if (word !== null) words.push(word)
  return words
}

// Whether a command line is a headless agy run (#2322): agy itself (`agy`, `agy.exe`, any folder) with its print flag (`-p`,
// `--print`, `--prompt`, alone or with `=`) before any `--`. Such a run has no window to type into, and a script may wait on it.
// A line whose words lost their bounds (`spaced`: ps's line, macOS) may hold a prompt's or a folder's words as flags, so there
// it reads as a print run only when a print flag comes before any `--` and no `-i` / `--prompt-interactive` does: agy takes its
// prompt only as a flag's value, so any other word is a flag or a value, documented or not (`--effort low -p hi` is a print run),
// while a line that holds both (`--add-dir "/tmp/a -p b" -i hi`, or a print prompt that names `-i`) keeps the long hold, as on main.
export const isAgyPrintRun = (command: string | readonly string[] | { spaced: string } | null | undefined): boolean => {
  const isSpaced = typeof command === 'object' && command !== null && 'spaced' in command
  const words = isSpaced ? command.spaced.trim().split(/\s+/) : typeof command === 'string' ? commandWords(command) : command ?? []
  const program = (words[0] ?? '').split(/[\\/]/).pop()?.toLowerCase()
  if (program !== 'agy' && program !== 'agy.exe') return false
  let isPrint = false
  for (let at = 1; at < words.length; at += 1) {
    const word = words[at] as string
    if (word === '--') break
    if (/^(?:-p|--print|--prompt)(?:=|$)/.test(word)) {
      if (!isSpaced) return true
      isPrint = true
    }
    if (isSpaced && /^(?:-i|--prompt-interactive)(?:=|$)/.test(word)) return false
  }
  return isPrint
}

// agy's processes for its long hold (#2045): the one the hook worker names (AGENT_BOARD_HOOK_PARENT) and that one's parent
// (shellRow). Returned as soon as either has ended, so the hold reads agy as gone; else only when the parent started no later
// (not a reused pid). null when the worker names none, or a row or start cannot be read. `isPrint` (#2322): either process is
// a headless agy run (isAgyPrintRun); a command line that cannot be read says no, as before. Every read ends by `readBy`
// (shellRow), so a slow read cannot carry a headless run past StopWait's own end before it is known to be one.
const agyProcesses = (readBy: number): { pids: number[]; isPrint: boolean } | null => {
  const parent = Number(process.env.AGENT_BOARD_HOOK_PARENT)
  if (!Number.isSafeInteger(parent) || parent <= 1) return null
  // A process the worker names that has already ended is agy gone, even when its row is gone too.
  if (!isAlive(parent)) return { pids: [parent], isPrint: false }
  const row = shellRow(parent, true, readBy)
  if (row === null || !(row.ppid > 1)) return null
  const pids = [parent, row.ppid]
  if (!pids.every(isAlive)) return { pids, isPrint: false }
  if (row.started === null || row.parentStarted === null || row.parentStarted > row.started) return null
  return { pids, isPrint: isAgyPrintRun(row.command) || isAgyPrintRun(row.parentCommand) }
}

// Grok runs each hook through a shell (powershell.exe on Windows, live #1404) and the board's hook worker starts this script, so
// neither parent ends with Grok. Grok's own list of open windows (active_sessions.json: session_id and pid, live) names its
// process; a run with no window (`-p`) is not on it. Returns the live processes listed for the session, or null when the list
// could not be read: that includes an entry for the session whose pid is not a positive whole number and an entry with no
// readable session id (not a string, empty, or with white space at either end: ids are compared exactly), since an entry that
// cannot be read may be the open window. Another session's entry is ignored whatever else it holds, and an entry whose process
// has ended is dropped.
const grokWindows = (session: string, home: string, readLocal: (file: string) => string | null): number[] | null => {
  try {
    const saved = readLocal(join(process.env.GROK_HOME || join(home, '.grok'), 'active_sessions.json'))
    if (saved === null) return null
    const list = JSON.parse(saved) as unknown
    if (!Array.isArray(list)) return null
    const pids: number[] = []
    for (const one of list) {
      if (typeof one !== 'object' || one === null) return null
      const id = (one as Json).session_id
      if (typeof id !== 'string' || id === '' || id !== id.trim()) return null
      if (id !== session) continue
      const pid = (one as Json).pid
      if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return null
      if (isAlive(pid)) pids.push(pid)
    }
    return pids
  } catch { return null }
}

// The Windows CIM read's rows (shellRow): `pid ppid [filetime] [c:<command line, UTF-8 in base64>]` on each line. A row that
// is not one, or a command that does not decode, reads as nothing, so no text inside a command line can make a row of its own.
export const cimRows = (out: string): { pid: number; ppid: number; started: number | null; command: string | null }[] => {
  const rows: { pid: number; ppid: number; started: number | null; command: string | null }[] = []
  for (const line of out.split(/\r?\n/)) {
    const found = /^\s*(\d+) (\d+) (\d*)(?: c:([A-Za-z0-9+/]*={0,2}))?\s*$/.exec(line)
    if (found === null) continue
    const [, pid, ppid, filetime, encoded] = found as unknown as [string, string, string, string, string | undefined]
    const command = encoded === undefined ? null : Buffer.from(encoded, 'base64').toString('utf8') || null
    rows.push({ pid: Number(pid), ppid: Number(ppid), started: filetime === '' ? null : Number(BigInt(filetime) / 10000n - 11644473600000n), command })
  }
  return rows
}

// The shell Grok started this hook in (the hook worker names it): its parent, and the start of both, from the shell's row and
// its parent's (Windows: two CIM rows by pid; elsewhere `ps -p`); null when the shell's row could not be read, and a start of
// null where one could not. A test process may give a file of `pid ppid startMs` lines instead, so a test pays no system read.
// `isCommandRead` (#2322) also reads both command lines (null when one cannot be read). Each read waits at most until `readBy`,
// and none starts after it: the row is then null, as for a read that failed, and so is a command line read that ends after it.
type Command = string | string[] | { spaced: string } | null
type ShellRow = { ppid: number; started: number | null; parentStarted: number | null; command: Command; parentCommand: Command }
const shellRow = (shellPid: number, isCommandRead = false, readBy = Infinity): ShellRow | null => {
  const rows = new Map<number, { ppid: number; started: number | null; command: Command }>()
  const add = (pid: number, ppid: number, started: number | null, command: Command = null): void => {
    if (Number.isSafeInteger(pid) && pid > 0 && Number.isSafeInteger(ppid) && ppid >= 0) rows.set(pid, { ppid, started, command })
  }
  const left = (): number => {
    const ms = Math.min(GROK_ROW_TIMEOUT_MS, readBy - Date.now())
    if (!(ms > 0)) throw new Error('PROCESS_READ_TIMEOUT')
    return ms
  }
  const options = (): { encoding: 'utf8', timeout: number, windowsHide: boolean, stdio: ['ignore', 'pipe', 'ignore'] } =>
    ({ encoding: 'utf8', timeout: left(), windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
  try {
    const seam = process.env.AGENT_BOARD_TEST_PID ? process.env.AGENT_BOARD_TEST_PROCESS_TABLE : undefined
    if (seam) {
      // A test may hold the read until it lets it go, as a slow process read on Windows does (#2045).
      const gate = process.env.AGENT_BOARD_TEST_PROCESS_GATE
      if (gate) {
        writeFileSync(`${gate}.waiting`, '')
        const until = Math.min(Date.now() + 5000, readBy)
        while (!existsSync(gate) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
        left()
      }
      // And may hold only the command line reads, last, as a slow `ps -o args=` on macOS.
      const commandGate = isCommandRead ? process.env.AGENT_BOARD_TEST_COMMAND_GATE : undefined
      if (commandGate) {
        const until = Math.min(Date.now() + 5000, readBy)
        while (!existsSync(commandGate) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
      }
      // A gate still shut is a read that ran out of time: its own (5 s here), or StopWait's end.
      if (commandGate && !existsSync(commandGate)) throw new Error('PROCESS_READ_TIMEOUT')
      for (const line of readFileSync(seam, 'utf8').split(/\r?\n/)) {
        const [pid, ppid, started] = line.trim().split(/\s+/).map(Number)
        const command = /^\s*\S+\s+\S+\s+\S+\s+(.+)$/.exec(line)?.[1] ?? null
        add(pid, ppid, Number.isFinite(started) ? started : null, command)
      }
    } else if (process.platform === 'win32') {
      const shell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      // A command line may hold any character, a line break included, so it comes as UTF-8 in base64 (cimRows).
      const out = execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command',
        `$s = Get-CimInstance Win32_Process -Filter "ProcessId=${shellPid}" -ErrorAction Stop; if ($s) { $p = Get-CimInstance Win32_Process -Filter "ProcessId=$($s.ParentProcessId)" -ErrorAction Stop; foreach ($r in @($s, $p)) { if ($r) { "$($r.ProcessId) $($r.ParentProcessId) $(if ($r.CreationDate) { $r.CreationDate.ToFileTimeUtc() })${isCommandRead ? ' $(if ($r.CommandLine) { \'c:\' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($r.CommandLine)) })' : ''}" } } }`], options())
      for (const row of cimRows(out)) add(row.pid, row.ppid, row.started, row.command)
    } else {
      // Whole seconds since each start, so a start is taken a second early; both rows lose the same second.
      const now = Date.now()
      const read = (pid: number): void => {
        const [ppid, etime = ''] = execFileSync('/bin/ps', ['-o', 'ppid=,etime=', '-p', String(pid)], { ...options(), env: { ...process.env, LC_ALL: 'C' } }).trim().split(/\s+/)
        const at = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(etime)
        add(pid, Number(ppid), at ? now - (((Number(at[1] ?? 0) * 24 + Number(at[2] ?? 0)) * 60 + Number(at[3])) * 60 + Number(at[4]) + 1) * 1000 : null, isCommandRead ? commandOf(pid, left()) : null)
      }
      read(shellPid)
      const parent = rows.get(shellPid)?.ppid
      if (parent !== undefined && parent > 1) read(parent)
    }
    // A command line read that fails or runs out of its own time throws (commandOf); reads that end past StopWait's end give
    // no row either, as for a read that failed, so no hold starts on a command line that came too late to count.
    if (isCommandRead) left()
  } catch { return null }
  const shell = rows.get(shellPid)
  if (shell === undefined) return null
  const parentRow = rows.get(shell.ppid)
  return { ppid: shell.ppid, started: shell.started, parentStarted: parentRow?.started ?? null, command: shell.command, parentCommand: parentRow?.command ?? null }
}

// A process's command line off Windows: Linux's own words (/proc), else ps's line (macOS), whose words lose their bounds
// (`spaced`, read only in part by isAgyPrintRun); null when ps gives an empty line, and a throw when ps fails or runs out of time.
const commandOf = (pid: number, timeout: number): Command => {
  try {
    const words = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')
    if (words.at(-1) === '') words.pop()
    if (words.length > 0) return words
  } catch {}
  // A ps read that fails or runs out of its time (its own, before StopWait's end) throws, so shellRow gives no row: a command
  // line it could not read must not read as a window and start the long hold on a headless run.
  const line = execFileSync('/bin/ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, LC_ALL: 'C' } }).trim()
  return line === '' ? null : { spaced: line }
}

// Who may take for this Stop, decided before anything touches the mailbox (#1404). Every Grok on a session has the same session
// id, so the one fact that tells them apart is the process: `owner` when the shell's own parent is a window Grok lists for the
// session and started no later than the shell (a reused pid started later); `windowless` when no live window is listed and the
// shell's parent is alive and started no later than the shell, a plain `-p` run that may take an answer already queued but never
// holds (a parent that has ended is `notOwner`); `notOwner` for any other Grok, a `-p --resume` of the session started while its
// window is open included; `unknown` when the list or the shell's row, or a start the check needs, could not be read, or the hook
// worker names no shell. The row is read before any branch. Only `owner` and `windowless` take.
type GrokGate = { kind: 'owner'; pid: number; shellStarted: number } | { kind: 'windowless'; pid: number } | { kind: 'notOwner' | 'unknown' }
export const grokGate = (session: string, home: string, readLocal: (file: string) => string | null, shellPid: number): GrokGate => {
  if (!Number.isSafeInteger(shellPid) || shellPid <= 1) return { kind: 'unknown' }
  const listed = grokWindows(session, home, readLocal)
  if (listed === null) return { kind: 'unknown' }
  const row = shellRow(shellPid)
  if (row === null) return { kind: 'unknown' }
  if (listed.length === 0) {
    if (!(row.ppid > 1)) return { kind: 'unknown' }
    if (!isAlive(row.ppid)) return { kind: 'notOwner' }
    if (row.started === null || row.parentStarted === null) return { kind: 'unknown' }
    return row.parentStarted > row.started ? { kind: 'notOwner' } : { kind: 'windowless', pid: row.ppid }
  }
  if (!listed.includes(row.ppid)) return { kind: 'notOwner' }
  if (row.started === null || row.parentStarted === null) return { kind: 'unknown' }
  if (row.parentStarted > row.started) return { kind: 'notOwner' }
  return { kind: 'owner', pid: row.ppid, shellStarted: row.started }
}

// Whether the board's lock names a live process (loopback board, no ping: a closed page does not end the hold); null when the
// lock could not be read, as between one board's stop and the next one's start.
const boardState = (messages: string): boolean | null => {
  let lock: string
  try { lock = readFileSync(join(messages, 'server.lock'), 'utf8') } catch { return null }
  return /^[1-9][0-9]*$/.test(lock) ? isAlive(Number(lock)) : null
}

export const deliverGrokStopHold = async (
  delivery: Omit<TurnDelivery, 'mode' | 'agent' | 'event' | 'report' | 'folder' | 'base' | 'hereNames'>,
): Promise<boolean> => {
  const { session, raw, progress, home, root, hookDeadline, hookStarted, s, workerAccepts, hash, readLocal, atomic, checkDeadline } = delivery
  // Only a turn that ended by itself: a cancelled turn, a shutdown or a closed channel takes nothing and holds nothing.
  if (raw.reason !== 'end_turn') return false
  const messages = defaultMessagesDirectory(progress, home, process.env, process.platform)
  const files = ackClaimsFiles(root, messages, hash(`grok:${session}`), 'grok-acks')
  // The hook worker, and the shell Grok started it in, which the worker names (one older than this names none: no take).
  const shellPid = Number(process.env.AGENT_BOARD_HOOK_PARENT)
  const parents = [process.ppid, shellPid].filter(pid => Number.isSafeInteger(pid) && pid > 1)
  let end = Math.min(hookDeadline, (hookStarted ?? Date.now()) + hookTimeout('grok', 'StopHold') - GROK_SHELL_ALLOWANCE_MS)
  // Each code once, on its own line, for the hook worker to keep in the hook log.
  const said = new Set<GrokHoldCode>()
  const code = (one: GrokHoldCode): void => {
    if (said.has(one)) return
    said.add(one)
    process.stderr.write(`${HOOK_CODE} ${one}\n`)
  }
  let lastIssue: string | null = null
  const reportMailbox = (mailbox: ReturnType<typeof hookMailbox> | undefined, setupError: string | null = null, dedupe = true, failed: GrokHoldCode = 'GROK_MAILBOX_FAILED'): void => {
    const issue = mailbox?.hasDeferred ? 'DEFERRED' : (mailbox?.error ?? setupError)
    if (issue === null || (dedupe && issue === lastIssue)) return
    if (dedupe) lastIssue = issue
    process.stderr.write(`${issue === 'DEFERRED' ? s.localAgentMailboxDeferred : mailboxFailedLine(s, issue)}\n`)
    // The mailbox's own code can be any errno or board code: the hook log gets one of the fixed set. A board too busy to answer
    // in time is no fault (what it may have claimed goes back, and the answer waits for the next Stop), so it logs nothing.
    if (issue !== 'DEFERRED') code(issue === 'BOARD_OLDER' ? 'BOARD_OLDER' : failed)
  }
  const unsaved = (): void => {
    process.stderr.write(`${s.localAgentMailboxFailed('ACK_CLAIM_UNSAVED')}\n`)
    code('ACK_CLAIM_UNSAVED')
  }

  if (end - Date.now() < STEP_END_MIN_MS) return false
  // A hook whose shell or worker has gone must not take a message nobody can receive.
  if (!parents.every(isAlive)) return false
  // Who may take, before anything touches the mailbox: every Grok on a session has its id, so only the window whose shell ran
  // this hook, or a run with no window at all, takes; any other Grok leaves the answer Queued and the saved codes alone.
  const gate = grokGate(session, home, readLocal, shellPid)
  if (gate.kind === 'notOwner') { code('GROK_NOT_OWNER'); return false }
  if (gate.kind === 'unknown') { code('GROK_OWNER_UNKNOWN'); return false }
  if (gate.kind === 'owner') end = Math.min(end, gate.shellStarted + hookTimeout('grok', 'StopHold') - GROK_SHELL_ALLOWANCE_MS)
  if (end - Date.now() < STEP_END_MIN_MS) return false

  // The reply of the turn this Stop ends acknowledges a message an earlier hold handed over. A claim is spent at the first Stop
  // after its hand-over, matched or not; only an acknowledgement the board did not take is kept, as matched.
  const claims = readAckClaims(files, readLocal)
  if (claims.length > 0) {
    const reply = raw.lastAssistantMessage ?? raw.last_assistant_message
    const lines = typeof reply === 'string' ? reply.split(/\r?\n/).map(line => line.trim()) : []
    const kept: AckClaim[] = []
    let ackBox: ReturnType<typeof hookMailbox> | undefined
    let ackSetup: string | null = null
    try { ackBox = hookMailbox(messages, Math.max(300, Math.min(1500, hookDeadline - Date.now()))) } catch (error) { ackSetup = error instanceof Error && error.message ? error.message : 'MAILBOX_FAILED' }
    for (const claim of claims) {
      if (claim.matched !== true && !lines.some(line => line === `ACK ${claim.nonce}` || line.startsWith(`ACK ${claim.nonce} `))) continue
      try {
        if (ackBox === undefined) throw new Error(ackSetup ?? 'MAILBOX_FAILED')
        await ackBox.ack('grok', session, claim.id, claim.nonce, `ACK ${claim.nonce}`, Date.now())
      } catch { kept.push({ id: claim.id, nonce: claim.nonce, matched: true }); reportMailbox(ackBox, ackSetup ?? 'MAILBOX_FAILED') }
    }
    // Read again before saving: another window's hold may have saved a new code while this one waited on the board.
    const handled = new Set(claims.map(one => one.id))
    const latest = readAckClaims(files, readLocal).filter(one => !handled.has(one.id))
    if (!saveAckClaims(files, [...latest, ...kept].slice(-ACK_CLAIMS_KEEP), atomic, checkDeadline)) unsaved()
  }

  const giveBack = async (mailbox: ReturnType<typeof hookMailbox>): Promise<boolean> => {
    const ref = mailbox.lastRef
    if (ref === null) return true
    const releaseError = Date.now() >= end
      ? await (async () => {
        try { await hookMailbox(messages, 150, 150).release('grok', session, ref, Date.now()); return null } catch (error) {
          return error instanceof Error && error.message ? error.message : 'MAILBOX_FAILED'
        }
      })()
      : await runGiveBack(end, 0, {
        now: () => Date.now(),
        sleep: ms => new Promise(done => setTimeout(done, ms)),
        release: wait => hookMailbox(messages, wait, wait).release('grok', session, ref, Date.now()),
      })
    if (releaseError !== null) { reportMailbox(undefined, releaseError, false); return false }
    return true
  }

  const handOver = async (message: MailboxMessage, mailbox: ReturnType<typeof hookMailbox>): Promise<boolean> => {
    // Release a late take rather than writing to Grok once the hold's deadline is reached (#2060).
    if (Date.now() >= end) {
      await giveBack(mailbox)
      return false
    }
    // Grok may have gone while the board answered the take: nothing can receive the block, so the claim goes back and the
    // answer stays Queued for Grok's next turn, never read as delivered (#2059, Codex review of 39dd5d24).
    const grokPid = gate.kind === 'owner' || gate.kind === 'windowless' ? gate.pid : null
    if (!parents.every(isAlive) || grokPid === null || !isAlive(grokPid)) {
      let isBack = false
      const ref = mailbox.lastRef
      if (ref !== null) try { await mailbox.release('grok', session, ref, Date.now()); isBack = true } catch {}
      code(isBack ? 'GROK_GONE_GIVEN_BACK' : 'GROK_GONE_NOT_GIVEN_BACK')
      return false
    }
    // Printed before anything says it was handed over: a write that fails leaves the claim unaccepted, so it reads Unsure.
    try {
      await new Promise<void>((done, fail) => process.stdout.write(`${JSON.stringify(stepEndEnvelope(deliveryText(message, s)))}\n`, error => error ? fail(error) : done()))
    } catch { return true }
    // The code is kept for the next Stop before the acceptance, so a hook killed after Grok has the message still leaves it.
    let isSaved = false
    if (/^[0-9a-f]{6}$/.test(message.nonce)) {
      try { isSaved = saveAckClaims(files, [...readAckClaims(files, readLocal).filter(one => one.id !== message.id), { id: message.id, nonce: message.nonce }].slice(-ACK_CLAIMS_KEEP), atomic, checkDeadline) } catch {}
    }
    if (!isSaved) unsaved()
    let isAccepted = false
    let acceptError: string | null = null
    try { isAccepted = await acceptHandOver(mailbox, workerAccepts, 'grok', session, message) } catch (error) {
      acceptError = error instanceof Error && error.message ? error.message : 'MAILBOX_FAILED'
    }
    // Grok has the message, but the board did not take its acceptance: it reads Unsure after its lease, so say why.
    if (!isAccepted) reportMailbox(mailbox, acceptError ?? 'MAILBOX_FAILED', false, 'GROK_ACCEPT_FAILED')
    return true
  }

  const take = async (): Promise<{ box: ReturnType<typeof hookMailbox> | undefined; message: MailboxMessage | null }> => {
    let box: ReturnType<typeof hookMailbox> | undefined
    let message: MailboxMessage | null = null
    let error: string | null = null
    try {
      const remaining = Math.max(0, end - Date.now())
      const boardWait = Math.min(GROK_HOLD_BOARD_WAIT_MS, Math.max(150, remaining - STEP_END_MIN_MS))
      box = hookMailbox(messages, Math.min(boardWait + STEP_END_MIN_MS, remaining), boardWait)
      message = await box.turn('grok', session, SURFACE_IDS.cli, Date.now()) ?? null
    } catch (caught) { error = caught instanceof Error && caught.message ? caught.message : 'MAILBOX_FAILED' }
    reportMailbox(box, error)
    return { box, message }
  }

  if (end - Date.now() < STEP_END_MIN_MS) return false
  const first = await take()
  if (first.message !== null && first.box !== undefined) return await handOver(first.message, first.box)
  // A run with no window takes an answer already queued (the next-turn floor), but never holds.
  if (gate.kind !== 'owner') return false
  // A Stop that ends a turn a hold continued takes an answer already queued, but never holds: until the next prompt the row
  // still shows the question that turn just answered, so holding would keep Grok waiting on an answered question (live, #1404).
  if (raw.stopHookActive === true || raw.stop_hook_active === true) return false
  if (questionState(progress, session, readLocal, hash, 'grok') !== true) return false
  // Only a Stop that finds a question waiting, with a board running, holds; one with no board says so in the hook log.
  if (first.box === undefined || first.box.hasNoFolder || boardState(messages) !== true) {
    process.stderr.write(`${s.localAgentMailboxFailed('GROK_HOLD_NO_BOARD')}\n`)
    code('GROK_HOLD_NO_BOARD')
    return false
  }
  const pollMs = grokHoldPollMs()
  for (let misses = 0; ;) {
    await new Promise(done => setTimeout(done, Math.min(pollMs, Math.max(0, end - STEP_END_MIN_MS - Date.now()))))
    if (end - Date.now() < STEP_END_MIN_MS) return false
    // A hook killed with its worker or its shell, or whose Grok has gone, must not take a message nobody can receive.
    if (!parents.every(isAlive) || !isAlive(gate.pid)) return false
    // Every poll reads the window list, the board's lock and the row: a window closed, a board stopped or a row no longer
    // waiting on the person (answered in Grok itself, say) ends the hold; a poll with any read that failed takes nothing, and
    // three such polls in a row end it.
    const listed = grokWindows(session, home, readLocal)
    const board = boardState(messages)
    const question = questionState(progress, session, readLocal, hash, 'grok')
    if ((listed !== null && !listed.includes(gate.pid)) || board === false || question === false) return false
    if (listed === null || board === null || question === null) {
      if (++misses >= GROK_HOLD_MISSES) return false
      continue
    }
    misses = 0
    const next = await take()
    if (next.message !== null && next.box !== undefined) {
      // Let handOver handle deadline expiry and dead Grok/parent (logging GROK_GONE_*) before checking hold ownership (#2059, #2060).
      if (Date.now() < end && parents.every(isAlive) && isAlive(gate.pid)) {
        const stillListed = grokWindows(session, home, readLocal)
        const stillWaiting = questionState(progress, session, readLocal, hash, 'grok')
        const ended = (stillListed !== null && !stillListed.includes(gate.pid)) || stillWaiting === false
        const unreadable = stillListed === null || stillWaiting === null
        if (ended || unreadable) {
          const isBack = await giveBack(next.box)
          if (ended || !isBack || ++misses >= GROK_HOLD_MISSES) return false
          continue
        }
      }
      return await handOver(next.message, next.box)
    }
  }
}
