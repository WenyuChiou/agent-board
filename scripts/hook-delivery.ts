import { randomBytes } from 'node:crypto'
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, unlinkSync } from 'node:fs'
import { request } from 'node:http'
import { join, posix } from 'node:path'
import { deliveryText, isHostTurn, SURFACE_IDS } from '../hooks/messaging.ts'
import { isAdjacentToHandover, isSessionEnd, isStepEnd, isTurnStart, isWaitVersion, STEP_END_MIN_MS, STEP_WAIT_MS, stepEndEnvelope, turnStartEnvelope } from '../hooks/hook-messages.ts'
import { lastQuestion } from '../hooks/digest.ts'
import { sessionPushNote } from '../hooks/others.ts'
import { parseProgress } from '../hooks/parse.ts'
import { STRINGS } from '../hooks/strings.ts'
import type { CodexReport } from '../hooks/codex.ts'
import type { Strings } from '../hooks/i18n.ts'
import type { CodexMeta } from '../hooks/runs.ts'
import { hookMailbox, waitForAnswer } from './board-messaging.ts'
import { antigravityInputIsIn, antigravityReplyFirstLines, antigravityTranscriptSize } from './antigravity-meta.ts'
import { isSessionHistoryFile, readSessionMeta } from './codex-history.ts'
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
// `turn`: the Codex turn a Stop hook handed the message over in, so the prompt hook of that same turn can tell whether the
// person typed right after it (#1840).
// `replace`: the prompt hook wrote its note that the person's message replaces this answer, but the board did not take the
// mark; the next Stop marks it again (#2014 review).
type AckClaim = { id: string; nonce: string; matched?: true; replace?: true; from?: number; input?: true; turn?: string }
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
    return Array.isArray(parsed?.claims) ? parsed.claims.filter(isAckClaim).map(({ id, nonce, matched, replace, from, input, turn }) => replace === true ? { id, nonce, replace } : matched === true ? { id, nonce, matched }
      : Number.isSafeInteger(from) && (from as number) >= 0 ? { id, nonce, from, ...(input === true ? { input } : {}) } : { id, nonce, ...(isHostTurn(turn) ? { turn } : {}) }) : []
  } catch { return [] }
}
const readAckClaims = (files: string[], readLocal: (file: string) => string | null): AckClaim[] => {
  const claims: AckClaim[] = []
  for (const file of files) for (const claim of readAckClaimsFile(file, readLocal)) if (!claims.some(one => one.id === claim.id)) claims.push(claim)
  return claims.slice(-ACK_CLAIMS_KEEP)
}
// True when the claims were saved (or, with none left, removed); false when neither folder took them.
// The last part of a Codex transcript, as whole JSONL lines: enough to hold a turn's hand-over and what came after it (#1840).
const TRANSCRIPT_TAIL_BYTES = 262_144
// Only the session's own history file is read, by the name rule its first record's readers use (scripts/codex-history.ts).
const transcriptTail = (path: unknown, session: string): string[] | null => {
  if (typeof path !== 'string' || path === '' || !isSessionHistoryFile(path, session)) return null
  let fd: number | undefined
  try {
    fd = openSync(path, 'r')
    const size = fstatSync(fd).size
    const start = Math.max(0, size - TRANSCRIPT_TAIL_BYTES)
    const piece = Buffer.alloc(size - start)
    let read = 0
    while (read < piece.length) {
      const got = readSync(fd, piece, read, piece.length - read, start + read)
      if (got === 0) break
      read += got
    }
    const lines = piece.subarray(0, read).toString('utf8').split(/\r?\n/)
    // A tail that starts inside a line drops that piece of it.
    return (start > 0 ? lines.slice(1) : lines).filter(line => line !== '')
  } catch { return null } finally { if (fd !== undefined) try { closeSync(fd) } catch {} }
}
const saveAckClaims = (files: string[], claims: AckClaim[], atomic: TurnDelivery['atomic'], checkDeadline: () => void): boolean => {
  if (claims.length === 0) {
    for (const file of files) try { unlinkSync(file) } catch {}
    return true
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
  raw: Json
  folder: unknown
  base: string | null
  progress: string
  home: string
  root: string
  hookDeadline: number
  s: Strings
  // Antigravity's turn number for a turn start, from its turn log, sent with the take (#1396).
  seq?: number
  // These stay in codex-local.ts, which owns the file lock, the deadline and the hash scheme;
  // importing them back would make the two files import each other.
  hash: (text: string) => string
  readLocal: (file: string) => string | null
  atomic: (file: string, text: string, current?: () => void, retryRecord?: boolean) => void
  checkDeadline: () => void
  hereNames: (cwd: unknown) => string[]
}

// The live turn-start hand-over, moved out of codex-local.ts unchanged. Returns true when the
// hook has already answered on stdout, so the caller must stop; false lets the caller carry on
// with its own output.
export const deliverTurnEvent = async (delivery: TurnDelivery): Promise<boolean> => {
  const { mode, agent, event, session, report, raw, folder, base, progress, home, root, hookDeadline, s, seq, hash, readLocal, atomic, checkDeadline, hereNames } = delivery
  // Only the live event has a host reading stdout. A queued event and recovery never claim.
  if (mode !== '--codex-report' && report !== undefined && hookDeadline - Date.now() >= 300) {
    let mailbox: ReturnType<typeof hookMailbox> | undefined
    let setupError: string | null = null
    const messages = defaultMessagesDirectory(progress, home, process.env, process.platform)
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
    } else if (agent === 'codex' && event === 'Stop') {
      // A step end (#319). First the reply: its first line acknowledges a message an earlier Stop handed over. It is read at
      // every Stop, one that hands nothing over too, and only its code is kept, never the rest of the reply. A claim is spent
      // at the first Stop after its hand-over, matched or not; only an acknowledgement the board did not take is kept, as matched.
      const owner = hash(`${agent}:${session}`)
      const files = ackClaimsFiles(root, messages, owner, 'codex-acks')
      const claims = readAckClaims(files, readLocal)
      if (claims.length > 0) {
        const reply = raw.last_assistant_message
        const first = typeof reply === 'string' ? reply.split(/\r?\n/).find(line => line.trim() !== '')?.trim() : undefined
        const kept: AckClaim[] = []
        let isAckFailed = false
        let isReplaceFailed = false
        for (const claim of claims) {
          // Its note told Codex to leave the answer: it is marked Replaced, whatever this reply says.
          if (claim.replace === true) {
            try {
              if (mailbox === undefined) throw new Error(setupError ?? 'MAILBOX_FAILED')
              await mailbox.mark('mailbox-replace', { agent, session, id: claim.id, nonce: claim.nonce }, Date.now())
            } catch { kept.push(claim); isReplaceFailed = true }
            continue
          }
          if (claim.matched !== true && !(first !== undefined && (first === `ACK ${claim.nonce}` || first.startsWith(`ACK ${claim.nonce} `)))) continue
          try {
            if (mailbox === undefined) throw new Error(setupError ?? 'MAILBOX_FAILED')
            await mailbox.ack(agent, session, claim.id, claim.nonce, `ACK ${claim.nonce}`, Date.now())
          } catch { kept.push({ id: claim.id, nonce: claim.nonce, matched: true }); isAckFailed = true }
        }
        if (isAckFailed) {
          if (mailbox?.hasDeferred) process.stderr.write(`${s.localAgentMailboxDeferred}\n`)
          else process.stderr.write(`${s.localAgentMailboxFailed(mailbox?.error ?? setupError ?? 'MAILBOX_FAILED')}\n`)
        }
        if (isReplaceFailed) process.stderr.write(`${s.localAgentMailboxFailed('REPLACE_UNSAVED')}\n`)
        if (!saveAckClaims(files, kept, atomic, checkDeadline)) process.stderr.write(`${s.localAgentMailboxFailed('ACK_CLAIM_UNSAVED')}\n`)
      }
      // Then one message, only at a Stop no hook has continued yet and with the time to take, print and accept it. This runs
      // after the progress write, as a turn start does (#319, question 1): a hook stopped before it claims nothing.
      if (!isStepEnd(agent, event, raw) || hookDeadline - Date.now() < STEP_END_MIN_MS || mailbox === undefined) return false
      const transcript = raw.transcript_path
      const meta = typeof transcript === 'string' && transcript !== '' ? readSessionMeta(transcript, session) : null
      const surface = codexSurface(meta, process.env[CODEX_CLIENT_VARIABLE], process.env[CODEX_DAEMON_VARIABLE])
      // Only Codex in a terminal is shown to continue a turn this way; anywhere else (the desktop app, an editor, the
      // background service, or no transcript to tell) takes nothing, even a message that names no surface.
      if (surface !== SURFACE_IDS.cli) return false
      const turnId = raw.turn_id
      let message = await mailbox.turn(agent, session, surface, Date.now(), undefined, { ...(isHostTurn(turnId) ? { hostTurn: turnId } : {}), isStepEnd: true })
      if (mailbox.hasDeferred) process.stderr.write(`${s.localAgentMailboxDeferred}\n`)
      else if (mailbox.error !== null) process.stderr.write(`${mailboxFailedLine(s, mailbox.error)}\n`)
      // Route H (#1840): a turn that ends on a question waits on the running board for the answer pressed on its card, on the
      // Codex versions the wait was measured on. The board lets the wait go when no page has focus, so typing in the terminal
      // ends it; Esc stops this hook, and the closed connection puts back what it held and never printed.
      let close = (): void => {}
      // Only an answer this wait handed over names its turn on the claim: a person's prompt can replace that one alone (below).
      let isWaited = false
      if (message === null) {
        const reply = raw.last_assistant_message
        if (!isHostTurn(turnId) || !isWaitVersion(meta?.cli_version) || typeof reply !== 'string' || lastQuestion(reply) === null) return false
        const until = Math.min(Date.now() + STEP_WAIT_MS, hookDeadline - 2000)
        if (until - Date.now() < STEP_END_MIN_MS) return false
        const ref = randomBytes(6).toString('hex')
        const waited = await waitForAnswer(messages, { agent, session, surface, hostTurn: turnId, ref }, until)
        if (waited === null) return false
        // The mark comes before the print: from it on, the board reads the answer as possibly in Codex if this hook goes.
        try { await mailbox.mark('mailbox-printed', { agent, session, id: waited.message.id, nonce: waited.message.nonce, ref }, Date.now()) } catch {
          waited.close()
          return false
        }
        message = waited.message
        close = waited.close
        isWaited = true
      }
      const handed = message
      // Printed before anything says it was handed over: a write that fails leaves the claim unaccepted, so it reads Unsure
      // after its lease and is never handed out again, rather than Delivered for a message Codex never got.
      try {
        await new Promise<void>((done, fail) => process.stdout.write(`${JSON.stringify(stepEndEnvelope(deliveryText(handed, s)))}\n`, error => error ? fail(error) : done()))
      } catch { close(); return true }
      // The code is kept for the next Stop before the acceptance, so a hook stopped after Codex has the message still leaves it.
      // A handed-over message holds nothing until its ACK, as every hook's (#319, question 2).
      let isSaved = false
      if (/^[0-9a-f]{6}$/.test(message.nonce)) {
        try { isSaved = saveAckClaims(files, [...readAckClaims(files, readLocal).filter(one => one.id !== handed.id), { id: handed.id, nonce: handed.nonce, ...(isWaited && isHostTurn(turnId) ? { turn: turnId } : {}) }].slice(-ACK_CLAIMS_KEEP), atomic, checkDeadline) } catch {}
      }
      if (!isSaved) process.stderr.write(`${s.localAgentMailboxFailed('ACK_CLAIM_UNSAVED')}\n`)
      try { await mailbox.accept(agent, session, handed.id, handed.nonce, Date.now()) } catch {}
      close()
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
      // Route H (#1840): a prompt the person typed in this window while a Stop hook waited goes into the same turn, right after
      // the board's answer that wait handed over (a message any other Stop hands over names no turn, so this never reads it). When the model has done nothing since that answer, the person's prompt replaces it: the
      // model is told so and the card reads Replaced. When the model already acted on it, it stays Delivered, and the card says
      // the person also typed later. A prompt of a later turn (Tab queues one) is the next turn's own and changes nothing.
      let supersede: string | null = null
      // The answer the note tells the model to set aside. It is settled Replaced, and its claim spent, only once the note is
      // written: a hook that stops before, or whose write fails, leaves it Delivered and its claim kept (#2014 review).
      let replace: { claim: AckClaim; files: string[]; claims: AckClaim[] } | null = null
      if (agent === 'codex' && isHostTurn(turnId) && mailbox !== undefined && !(typeof raw.prompt === 'string' && raw.prompt.includes('<<<AB-'))) {
        const ackFiles = ackClaimsFiles(root, messages, hash(`${agent}:${session}`), 'codex-acks')
        const claims = readAckClaims(ackFiles, readLocal)
        const claim = claims.findLast(one => one.turn === turnId && one.matched !== true)
        const lines = claim === undefined ? null : transcriptTail(raw.transcript_path, session)
        const isAdjacent = claim === undefined || lines === null ? null : isAdjacentToHandover(lines, claim.nonce)
        if (claim !== undefined && isAdjacent === true) {
          supersede = s.messagesSupersedeNote
          replace = { claim, files: ackFiles, claims }
        } else if (claim !== undefined && isAdjacent === false) {
          try { await mailbox.mark('mailbox-typed', { agent, session, id: claim.id, nonce: claim.nonce }, Date.now()) } catch {}
        }
      }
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
      let pushResult: { note: string | null; keys: string[] } = { note: null, keys: [] }
      try {
        const text = readLocal(progress)
        if (text !== null) {
          const here = [...hereNames(raw.cwd ?? folder), report.project].filter(name => name !== '')
          const isGeneric = Object.values(STRINGS).some(one => [one.codexTask, one.localAgentTask(agent)].includes(report.title))
          pushResult = sessionPushNote(parseProgress(text), here, {
            sessionId: owner.slice(0, 8), agent, resume: session,
            ...(isGeneric ? {} : { title: report.title }), steps: report.steps,
          }, new Set(pushed), Date.now(), s)
        }
      } catch {}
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
        if (hasWritten && message !== null) try { await mailbox?.accept(agent, session, message.id, message.nonce, Date.now()) } catch {}
        if (hasWritten && replace !== null && mailbox !== undefined) {
          const { claim, files, claims } = replace
          try {
            await mailbox.mark('mailbox-replace', { agent, session, id: claim.id, nonce: claim.nonce }, Date.now())
            // Its ACK would change nothing now: the claim is spent.
            if (!saveAckClaims(files, claims.filter(one => one !== claim), atomic, checkDeadline)) process.stderr.write(`${s.localAgentMailboxFailed('ACK_CLAIM_UNSAVED')}\n`)
          } catch {
            process.stderr.write(`${s.localAgentMailboxFailed('REPLACE_UNSAVED')}\n`)
            // Kept for the next Stop to mark, so the board does not go on calling an answer Codex was told to leave Delivered.
            const kept = claims.map(one => one === claim ? { id: claim.id, nonce: claim.nonce, replace: true as const } : one)
            if (!saveAckClaims(files, kept, atomic, checkDeadline)) process.stderr.write(`${s.localAgentMailboxFailed('ACK_CLAIM_UNSAVED')}\n`)
          }
        }
        if (hasWritten && pushResult.keys.length > 0) {
          try {
            const saved = readLocal(recordFile)
            if (saved !== null) {
              const record = JSON.parse(saved) as Json
              const nextPushed = [...new Set([...pushed, ...pushResult.keys])].slice(-64)
              atomic(recordFile, `${JSON.stringify({ ...record, pushed: nextPushed }, null, 2)}\n`, checkDeadline, true)
            }
          } catch {}
        }
        return true
      }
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
const STOP_WAIT_POLL_MS = 400
const STOP_WAIT_EXECUTION_CAP = 8

// Loopback-only ping check for an open visible board page (#1841); never reads any Antigravity port, token, or sign-in.
const boardPageAgo = async (messages: string, timeoutMs: number): Promise<number | null> => {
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
  return await new Promise<number | null>(resolve => {
    let settled = false
    const finish = (value: number | null): void => { if (!settled) { settled = true; clearTimeout(timer); resolve(value) } }
    const req = request(new URL('/api/ping', url), { method: 'GET', headers: { 'x-board-token': token } }, res => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { text += chunk; if (text.length > 65_536) { req.destroy(); finish(null) } })
      res.on('end', () => {
        if (res.statusCode !== 200) return finish(null)
        try {
          const parsed = JSON.parse(text) as { pageAgo?: unknown }
          finish(typeof parsed.pageAgo === 'number' && Number.isFinite(parsed.pageAgo) ? parsed.pageAgo : null)
        } catch { finish(null) }
      })
      res.on('error', () => finish(null))
    })
    const timer = setTimeout(() => { req.destroy(); finish(null) }, Math.max(50, timeoutMs))
    req.on('error', () => finish(null))
    req.end()
  })
}

const hasWaitingQuestion = (progress: string, session: string, readLocal: (file: string) => string | null, hash: (text: string) => string): boolean => {
  try {
    const text = readLocal(progress)
    if (text === null) return false
    const shortId = hash(`antigravity:${session}`).slice(0, 8)
    return parseProgress(text).some(project => project.tasks.some(task =>
      task.auto?.agent === 'antigravity' && (task.auto.session === shortId || task.auto.resume === session)
      && task.auto.state === 'waiting' && task.steps.some(step => step.status === 'waiting')))
  } catch { return false }
}

// Route H (#1841): second sequential agy Stop handler (`StopWait`, 30 s budget).
// Claims an already-queued board message or waits while a waiting `[?]` block and a visible board page are active,
// returning `{"decision":"continue","reason":...}` without holding any mailbox claim during the wait.
export const deliverAntigravityStopWait = async (
  delivery: Omit<TurnDelivery, 'mode' | 'agent' | 'event' | 'report' | 'folder' | 'base' | 'hereNames'>,
): Promise<boolean> => {
  const { session, raw, progress, home, root, hookDeadline, s, hash, readLocal, atomic, checkDeadline } = delivery
  if (antigravitySurface(raw.transcriptPath, raw.artifactDirectoryPath) !== SURFACE_IDS.antigravityTui) return false
  const termination = raw.terminationReason
  if (termination !== undefined && termination !== '' && termination !== 'NO_TOOL_CALL') return false
  if (typeof raw.error === 'string' && raw.error !== '') return false
  if (raw.fullyIdle === false) return false
  if (typeof raw.executionNum === 'number' && raw.executionNum >= STOP_WAIT_EXECUTION_CAP) return false
  if (hookDeadline - Date.now() < 300) return false

  const messages = defaultMessagesDirectory(progress, home, process.env, process.platform)
  const owner = hash(`antigravity:${session}`)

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
    try { isAccepted = await mailbox.accept('antigravity', session, message.id, message.nonce, Date.now()) } catch (error) {
      acceptError = error instanceof Error && error.message ? error.message : 'MAILBOX_FAILED'
    }
    if (!isAccepted) reportMailbox(mailbox, acceptError ?? 'MAILBOX_FAILED', false)
    return true
  }

  let immediateBox: ReturnType<typeof hookMailbox> | undefined
  let immediate = null
  let immediateError: string | null = null
  try {
    immediateBox = hookMailbox(messages, Math.min(1500, hookDeadline - Date.now()))
    immediate = await immediateBox.turn('antigravity', session, SURFACE_IDS.antigravityTui, Date.now()) ?? null
  } catch (error) {
    immediateError = error instanceof Error && error.message ? error.message : 'MAILBOX_FAILED'
  }
  reportMailbox(immediateBox, immediateError)
  if (immediate !== null && immediateBox !== undefined) return await handOver(immediate, immediateBox)
  if (immediateBox === undefined || immediateBox.hasNoFolder) return false

  if (!hasWaitingQuestion(progress, session, readLocal, hash)) return false
  const initialAgo = await boardPageAgo(messages, Math.min(250, Math.max(50, hookDeadline - Date.now())))
  if (initialAgo === null || initialAgo > STOP_WAIT_VISIBLE_MS) return false

  const waitEnd = Math.min(Date.now() + STOP_WAIT_CAP_MS, hookDeadline - 1000)
  for (let iter = 1; Date.now() < waitEnd; iter++) {
    const sleepMs = Math.min(STOP_WAIT_POLL_MS, waitEnd - Date.now())
    if (sleepMs <= 0) break
    await new Promise(done => setTimeout(done, sleepMs))
    const left = hookDeadline - Date.now()
    if (left < 300) break
    if (iter % 5 === 0) {
      if (!hasWaitingQuestion(progress, session, readLocal, hash)) break
      const ago = await boardPageAgo(messages, Math.min(250, left))
      if (ago === null || ago > STOP_WAIT_VISIBLE_MS) break
    }
    let pollBox: ReturnType<typeof hookMailbox> | undefined
    let polled = null
    let pollError: string | null = null
    try {
      pollBox = hookMailbox(messages, Math.min(1500, left))
      polled = await pollBox.turn('antigravity', session, SURFACE_IDS.antigravityTui, Date.now()) ?? null
    } catch (error) {
      pollError = error instanceof Error && error.message ? error.message : 'MAILBOX_FAILED'
    }
    reportMailbox(pollBox, pollError)
    if (polled !== null && pollBox !== undefined) return await handOver(polled, pollBox)
  }
  return false
}
