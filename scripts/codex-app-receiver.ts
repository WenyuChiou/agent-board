// The Codex desktop app receiver (#557; the owner's 「做進去」, 2026-11-21). The app runs a private Codex server of its own,
// with no outside way into a conversation it shows. What the board can do, and the owner chose, is run the conversation's
// next turn in the background with Codex's own resume command, `codex exec resume <id> -`, once the app has let go of it.
// Codex itself decides that: while the app has the conversation loaded (shown, or another chat in view), any second writer
// is refused before anything is written ("thread-store conflict ... already has an active writer"), so no turn of the board
// can clash with one of the app's. Such a refusal sent nothing: the receiver gives the message back as `held`, and it is
// tried again `retryMs` later. Only `held` starts the board's count (hooks/messaging.ts, `heldSince`), and every other
// give-back is `unsent`: once an open message's limit (30 minutes) has passed since the first refusal, it is never handed out
// or begun again, and is refused as not sent.
// Every other outcome follows the shared background-resume rules (scripts/background-resume.ts and
// docs/MESSAGING.md, "Background resume"): the local board only, the person's default permission mode (no flags), never
// while the board reads a turn running, a dated live record before Send, and card wording that says the turn runs in the
// background. A run that may have reached the model and shows no `ACK <code>` line is `uncertain` and never run again.
import { isAbsolute } from 'node:path'
import { MAX_RESUME_WAIT, disallowedPermissionFlag, isFolder, parseResumeOutput, runBackgroundProcess } from './background-resume'
import type { Program, ProcessResult } from './background-resume'
import { boardClient, deliveryPrompt } from './message-client.mjs'
import { BACKGROUND_TURN_ENV } from '../hooks/hook-safety'
import { SURFACE_IDS } from '../hooks/messaging'
import type { RowState } from '../hooks/messaging'

// The same receiver serves a Codex terminal session whose window has closed (#2037; owner, 2026-11-29): once the daemon no
// longer lists its thread, nothing else can reach it, so its next turn runs the same way, on its own surface (`Codex CLI
// resume`). There a refused writer has no limit: the claim goes back as a plain `unsent`, which starts no clock, and is tried
// again `retryMs` later. While the daemon lists the thread, or cannot say (no connection, no listing yet, a listing older than
// two of its ticks), the daemon receiver has it (`isDaemonsThread`). The daemon's unload also runs the session's SessionEnd, so
// such a row mostly reads ended: `sessions` (scripts/codex-sessions.ts) lists the ended rows that may be resumed, and on this
// surface it is read again before each attach and right before a run, so a conversation archived, deleted, removed or ended
// another way meanwhile gets nothing.
// The receiver's record is hooks/receivers/codex-app.ts (the board's route table and the messaging matrix read it there).
// The name the desktop app gives itself in the first record of a conversation's history file (`originator`).
export const CODEX_APP_ORIGINATOR = 'Codex Desktop'
const THREAD = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
const TICK_MS = 3000
const RETRY_MS = 30_000
// A give-back the board answered with a busy store saved nothing, so it is asked again, a short wait apart, as the Codex
// daemon receiver's is (#1625): asking again cannot repeat it. Any other failure may have been saved, and is never asked again.
const GIVE_BACK_ASKS = 5
const GIVE_BACK_WAIT_MS = 250
// Codex's own words when another client holds the conversation, as Codex 0.167's program writes them: `thread <id> already
// has an active writer`. Live, with an app-server holding the conversation as the desktop app does, `exec resume` ends on
// `Error: thread/resume: thread/resume failed: thread <id> already has an active writer (code -32600)`; the program also
// has the sentence inside a thread-store conflict, after `Error: `. A wrong "unsent" would run a turn twice, and a wrong
// "uncertain" only asks the person to send again, so only those lines, exactly, naming this conversation, count: the
// recorded one as it was printed, and the program's own as reviewed (#1774 for wordings not seen yet).
const writerLine = (id: string): RegExp => new RegExp(`^(?:(?:Error: )?(?:thread-store conflict: )?thread ${id} already has an active writer\\.?|Error: thread/resume: thread/resume failed: thread ${id} already has an active writer \\(code -32600\\))$`)

// Whether a finished run is Codex refusing a second writer, which wrote nothing and asked the model nothing: it failed, it
// printed nothing at all (not only in the part of its output kept), its error output was kept whole, its output had closed
// when it was read, and that output's last line is that sentence for this conversation, whole. Anything else (a reply, an
// ACK, a timeout, any other error or wording, an output too long to read whole or read while a program the run started still
// held it) may have reached the model and is never read as unsent.
const isRefusedWith = (result: ProcessResult, id: string, line: RegExp): boolean => {
  // The last line as Codex printed it: blank lines after it are skipped, and nothing is trimmed from it.
  const last = result.stderr.split(/\r?\n/).filter(line => line.trim() !== '').at(-1) ?? ''
  return result.started && !result.timedOut && result.exitCode !== null && result.exitCode !== 0 && result.hasStdout === false && result.isStderrCut === false
    && result.isOutputOpen === false
    && result.stdout.trim() === '' && THREAD.test(id) && line.test(last)
}
export const isWriterHeld = (result: ProcessResult, id: string): boolean => isRefusedWith(result, id, writerLine(id))
// Codex's own words for an archived conversation, as 0.172.0 printed them (#2037): `exec resume` ended on this line with exit
// code 1 and nothing on stdout. Read exactly as the writer refusal is: nothing was sent, and asking again would be refused too.
const archivedLine = (id: string): RegExp => new RegExp(`^Error: thread/resume: thread/resume failed: session ${id} is archived\\. Run \`codex unarchive ${id}\` to unarchive it first\\. \\(code -32600\\)$`)
export const isArchivedRefusal = (result: ProcessResult, id: string): boolean => isRefusedWith(result, id, archivedLine(id))

// The board's address and token live only in this process, and the app's own name is not passed on: the resumed turn is the
// board's, not the app's. Everything else, the person's Codex home included, is what their own Codex reads. One mark is
// added, for the board's hooks in that run: its SessionEnd ends the run, not the conversation, which keeps waiting for the
// person (hooks/codex.ts; live run: without it the conversation read as ended after one background turn).
// The Codex home the board found the conversation in, when it names one (`--codex-dir`), so Codex resumes it from there.
const childEnvironment = (env: NodeJS.ProcessEnv, codexHome: string | undefined): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(Object.entries(env).filter(([name, value]) => typeof value === 'string' && !/^AGENT_BOARD_/i.test(name) && name.toUpperCase() !== 'CODEX_INTERNAL_ORIGINATOR_OVERRIDE' && (codexHome === undefined || name.toUpperCase() !== 'CODEX_HOME'))),
  ...(codexHome === undefined ? {} : { CODEX_HOME: codexHome }),
  [BACKGROUND_TURN_ENV]: '1',
})

// The Codex program by full path, as the daemon receiver resolves it (resolveCodexExecutable): an `.exe` or a program is
// run as it is, and Codex's own script is run by this Node, so no shell ever reads an argument.
const programFor = (executable: string, args: readonly string[]): Program =>
  /\.m?js$/i.test(executable) ? { command: process.execPath, args: [executable, ...args], isShell: false } : { command: executable, args: [...args], isShell: false }

export type CodexAppSession = { id: string; dir: string }

// A Codex terminal thread the daemon receiver has, or may have: it is attached to it, the daemon lists it, or the daemon
// receiver cannot tell (`isListed` is undefined). Only a fresh listing that leaves the thread out reads as a closed window.
export const isDaemonsThread = (daemon: { attached: () => string[]; isListed: (id: string) => boolean | undefined } | null, id: string): boolean =>
  daemon === null || daemon.attached().includes(id) || daemon.isListed(id) !== false
type Attached = Awaited<ReturnType<ReturnType<typeof boardClient>['attach']>>

export const startCodexAppReceiver = ({
  boardUrl, sessions, stateOf, isTaken = () => false, executable, client,
  tickMs = TICK_MS, retryMs = RETRY_MS, pollMs = 2000, maxWaitMs = MAX_RESUME_WAIT, giveBackWaitMs = GIVE_BACK_WAIT_MS,
  // A clock that never goes back, as the daemon receiver's.
  now = () => performance.now(), run = runBackgroundProcess, env = process.env, codexHome, onError = () => undefined,
  surface = SURFACE_IDS.codexApp, isAppOpen = () => false,
}: {
  boardUrl: string
  // The desktop app's surface, or a closed Codex terminal window's (#2037).
  surface?: typeof SURFACE_IDS.codexApp | typeof SURFACE_IDS.codexCli
  // The Codex desktop app conversations the board lists and has not read as ended, each with its own folder; on the CLI
  // surface, the terminal sessions that may be resumed, ended ones included.
  sessions: () => readonly CodexAppSession[]
  // The board's reading of a conversation now; only `idle` takes a message, and on the CLI surface `ended` too.
  stateOf: (id: string) => RowState | undefined
  // A conversation the daemon receiver is attached to: that one has it, and two connections would contest the card.
  isTaken?: (id: string) => boolean
  executable: string
  client?: Pick<ReturnType<typeof boardClient>, 'attach'>
  tickMs?: number
  retryMs?: number
  pollMs?: number
  maxWaitMs?: number
  giveBackWaitMs?: number
  now?: () => number
  run?: typeof runBackgroundProcess
  env?: NodeJS.ProcessEnv
  // The Codex home the board lists the conversations from; none keeps the board's own environment's.
  codexHome?: string
  onError?: (error: unknown) => void
  // Whether the desktop app is running now (#2501): true while it is, undefined when that cannot be told. The card promises the
  // reply waits until the app has fully quit, so a conversation of the app's surface gets a try only on a reading of false;
  // true, undefined and a failed reading all wait (review of #2508). `fresh` asks for a new reading, not the reused one.
  isAppOpen?: (fresh?: boolean) => boolean | undefined | Promise<boolean | undefined>
}) => {
  if (!isAbsolute(executable ?? '')) throw new Error('EXPLICIT_EXECUTABLE_REQUIRED')
  // boardClient refuses any address but this computer's own (limit 1), before anything is attached.
  const board = client ?? boardClient(boardUrl)
  const attached = new Map<string, Attached>()
  const attaching = new Set<string>()
  // The attaches still waiting for the board's answer: a board that stops waits for them too, so each says its goodbye (#2037).
  const pendingAttaches = new Set<Promise<void>>()
  // The goodbyes of connections this receiver let go of, until each has settled: a board that stops waits for them too (#2037).
  const leaving = new Set<Promise<unknown>>()
  // Conversations with a run in flight, and when one Codex refused may be tried again.
  const running = new Set<string>()
  const heldUntil = new Map<string, number>()
  // Conversations Codex said are archived, and when they are looked at again: let go until `sessions` has left them out, they
  // run again, or the wait is over. One still archived is not in `sessions` by then; one unarchived meanwhile has its route back.
  const archived = new Map<string, number>()
  const isCli = surface === SURFACE_IDS.codexCli
  const isAppHeld = async (fresh = false): Promise<boolean> => { if (isCli) return false; try { return await isAppOpen(fresh) !== false } catch (error) { onError(error); return true } }
  // Connections this receiver let go of (a lost connection, the list, a stopped board) while a delivery's receipt was still on
  // its way: they count for their conversation until it is sent, so a new connection takes nothing meanwhile.
  const draining = new Map<string, Attached[]>()
  let listed = new Map<string, string>(), isClosed = false, isTicking = false

  const isWanted = (id: string): boolean => !isClosed && listed.has(id) && !archived.has(id) && !isTaken(id)
  const canTurn = (id: string): boolean => { const state = stateOf(id); return state === 'idle' || isCli && state === 'ended' }
  const read = (): Map<string, string> => new Map(sessions().filter(one => THREAD.test(one.id) && typeof one.dir === 'string' && one.dir !== '').map(one => [one.id, one.dir]))
  // Looked up at this moment, not at the last tick (#2037): a list that cannot be read takes nothing.
  const isStillListed = (id: string): boolean => {
    if (!isCli) return true
    try { return read().has(id) } catch (error) { onError(error); return false }
  }
  // A conversation with a run in flight keeps its connection until the run's receipt is in, whatever the list says meanwhile:
  // closing it would leave the board a claim it lost the connection of (`uncertain`) for a turn that may well have run. The
  // board client counts a delivery as sending until its receipt has been sent, which is after the run is over.
  const isSending = (id: string): boolean => attached.get(id)?.isSending?.() === true || (draining.get(id) ?? []).some(one => one.isSending?.() === true)
  const letGo = (id: string, one: Attached): void => {
    if (one.isSending?.() === true) draining.set(id, [...(draining.get(id) ?? []), one])
  }
  const isKept = (id: string): boolean => !isClosed && (running.has(id) || isSending(id)) || isWanted(id)
  // A store that stays busy is reported once, not on every ask. The asks happen inside the delivery, so the conversation
  // takes nothing else meanwhile; once they run out, the claim is left to the board's limit, as any claim with no receipt.
  // A give-back the board did not take (it could not be reached, or stayed busy): the claim was never started, so it is
  // asked again before anything new is claimed for that conversation, instead of being left to expire with its text. One the
  // board refuses (the claim is no longer this receiver's) is not asked again.
  const owed = new Map<string, () => Promise<unknown>>()
  const giveBack = async (send: () => Promise<unknown>, id?: string): Promise<undefined> => {
    for (let ask = 1; ; ask += 1) {
      try { await send(); if (id !== undefined) owed.delete(id); return undefined } catch (error) {
        const failure = error as { isBusy?: unknown; isRefused?: unknown } | null
        const isBusy = failure?.isBusy === true
        if (!isBusy || ask === 1) onError(error)
        if (!isBusy && failure?.isRefused === true) { if (id !== undefined) owed.delete(id); return undefined }
        if (!isBusy || ask >= GIVE_BACK_ASKS) { if (id !== undefined) owed.set(id, send); return undefined }
        await new Promise(done => setTimeout(done, giveBackWaitMs))
      }
    }
  }
  const isOwedSettled = async (id: string): Promise<boolean> => {
    const send = owed.get(id)
    if (send !== undefined) await giveBack(send, id)
    return !owed.has(id)
  }

  const attach = async (id: string): Promise<void> => {
    // Back to the queue `held`, tried again `retryMs` later.
    const holdBack = async (send: () => Promise<unknown>): Promise<undefined> => { heldUntil.set(id, now() + retryMs); return await giveBack(send, id) }
    const one = await board.attach({
      agent: 'codex', session: id, scope: 'session', turn: 'session', surface, unclaimed: true, marksStart: true, pollMs, onError,
      verify: async () => isKept(id),
      // One reply at a time: none while a run lasts, or while the last one's receipt is still on its way.
      // An open app is no reason to refuse the claim: `deliver` gives it back `held`, which starts the board's clock.
      canReceive: async () => !running.has(id) && !isSending(id) && await isOwedSettled(id) && now() >= (heldUntil.get(id) ?? 0) && canTurn(id) && isWanted(id),
      deliver: async (message: { id: string; nonce?: string; prompt?: string }, _accept: () => Promise<unknown>, begin: () => void, unsent: () => Promise<unknown>, starting: () => Promise<unknown>, held: () => Promise<unknown>) => {
        // Read before the checks below, so nothing waits between them and `running.add`.
        const isHeld = await isAppHeld()
        const dir = listed.get(id)
        // Never mid-turn (limit 3): a conversation the board no longer reads as idle, or one this receiver is running, gets
        // nothing, and the claim goes back to the queue with its text.
        if (running.has(id)) return giveBack(unsent, id)
        // An open app (or one whose state cannot be read) holds the answer: back as `held`, without asking Codex, so the
        // board times it from the first hold and never runs it once the 30-minute limit has passed (#2501).
        if (isHeld) return holdBack(held)
        if (!canTurn(id) || dir === undefined || !isWanted(id)) return giveBack(unsent, id)
        const args = ['exec', 'resume', '--skip-git-repo-check', id, '-']
        // Default permission mode only (limit 2): the arguments are constants and the conversation's id, never a flag.
        if (disallowedPermissionFlag(args) !== null) throw new Error('PERMISSION_MODE_DISALLOWED')
        // A folder that is gone runs nothing: the claim is refused with the reason.
        if (!isFolder(dir)) throw new Error('FOLDER_GONE')
        const prompt = deliveryPrompt(message)
        running.add(id)
        try {
          // Right before Codex is asked for anything: from then on a lost connection leaves the claim in doubt (#1507).
          try { await starting() } catch (error) { onError(error); return await giveBack(unsent, id) }
          // A turn that began while the board took that receipt, or a conversation it let go of meanwhile, gets nothing.
          if (await isAppHeld(true)) return await holdBack(held)
          if (!isStillListed(id) || !canTurn(id) || !isWanted(id)) return await giveBack(unsent, id)
          const result = await run(programFor(executable, args), { cwd: dir, stdin: prompt, maxWaitMs, env: childEnvironment(env, codexHome) })
          // Nothing ran: the claim is refused with the reason, and nothing reached Codex.
          if (!result.started) throw new Error(result.spawnErrorCode === 'ENOENT' ? 'COMMAND_MISSING' : 'SPAWN_FAILED')
          // Nothing was sent: back to the queue as `held`. The board keeps the time of the first refusal, so an app left open
          // does not keep the message queued for ever. A closed terminal window's reply has no such limit (#2037): it goes back
          // as `unsent`, which starts no clock, and waits for as long as the session has not ended.
          if (isWriterHeld(result, id)) {
            heldUntil.set(id, now() + retryMs)
            return await giveBack(surface === SURFACE_IDS.codexApp ? held : unsent, id)
          }
          // An archived conversation: nothing was sent, and the message is left to the board's rule for one nobody holds.
          if (isCli && isArchivedRefusal(result, id)) { archived.set(id, now() + retryMs); return await giveBack(unsent, id) }
          // From here the turn may have reached the model: any failure is uncertain, and nothing runs it again.
          begin()
          if (result.timedOut) throw new Error('EXIT_TIMEOUT')
          // An exit that was never seen (the started process reported an error instead) may still be running: not settled.
          // One seen on a signal has no code but did end: a failed exit.
          if (result.exitCode === null && !result.exitSignal) throw new Error('EXIT_UNCONFIRMED')
          if (result.exitCode !== 0) throw new Error('EXIT_FAILED')
          const parsed = parseResumeOutput(result.stdout, message.nonce ?? '')
          if (!message.nonce || parsed.receiptReply === null) throw new Error('ACK_REQUIRED')
          return parsed.receiptReply
        } finally {
          running.delete(id)
        }
      },
    })
    // The board stopped while it answered: the registration may have taken over a queued answer, so this connection says
    // goodbye now, as kill() has every attached one say it, and the next board keeps that answer queued (#2037).
    if (isClosed) {
      letGo(id, one)
      await one.close().catch(onError)
      return
    }
    attached.set(id, one)
  }

  const tick = async (): Promise<void> => {
    if (isClosed || isTicking) return
    isTicking = true
    try {
      try {
        listed = read()
      } catch (error) { onError(error); return }
      for (const [id, one] of [...attached]) {
        if (one.isClosed() || !isKept(id)) {
          const isGoing = one.isClosed()
          attached.delete(id)
          letGo(id, one)
          // One the board client closed itself is still saying goodbye: close() returns that goodbye, and sends no second one.
          const goodbye = one.close().catch(onError)
          leaving.add(goodbye)
          void goodbye.then(() => leaving.delete(goodbye))
          if (!isGoing) await goodbye
        }
      }
      for (const [id, until] of [...archived]) if (!listed.has(id) || stateOf(id) === 'working' || now() >= until) archived.delete(id)
      for (const id of [...heldUntil.keys()]) if (!listed.has(id)) heldUntil.delete(id)
      for (const [id, left] of [...draining]) {
        const still = left.filter(one => one.isSending?.() === true)
        if (still.length > 0) draining.set(id, still)
        else draining.delete(id)
      }
      for (const id of listed.keys()) {
        if (attached.has(id) || attaching.has(id) || !isWanted(id) || !isStillListed(id)) continue
        attaching.add(id)
        const job = attach(id)
        pendingAttaches.add(job)
        try { await job } catch (error) { if ((error as Error)?.message !== 'HOST_NOT_CONNECTED') onError(error) } finally { attaching.delete(id); pendingAttaches.delete(job) }
      }
    } finally { isTicking = false }
  }

  const timer = setInterval(() => { void tick() }, tickMs)
  timer.unref?.()
  return {
    tick,
    // The conversations this receiver is attached to now.
    attached: () => [...attached.keys()],
    // Whether it holds a conversation: attached, attaching, running a turn or still sending a receipt. The daemon receiver
    // attaches none of these (#2037), so two connections never contest one card.
    holds: (id: string): boolean => attached.has(id) || attaching.has(id) || running.has(id) || isSending(id),
    // Whether it is running a turn of a conversation now, or still sending that turn's receipt.
    isRunning: (id: string): boolean => running.has(id) || isSending(id),
    // How many background turns it is running now, or still sending the receipt of: the board does not stop for being
    // idle while one does.
    sending: () => new Set([...running, ...[...attached.keys(), ...draining.keys()].filter(isSending)]).size,
    // Resolves once every connection has said goodbye to the board, so a board that stops can save that before its store
    // closes: a queued message then keeps its text for the next board (#2037).
    kill: (): Promise<void> => {
      if (isClosed) return Promise.resolve()
      isClosed = true
      clearInterval(timer)
      const goodbyes: Promise<unknown>[] = []
      for (const [id, one] of attached) {
        letGo(id, one)
        goodbyes.push(one.close().catch(onError))
      }
      attached.clear()
      // An attach still waiting closes its connection itself once the board answers (attach above); its error is the tick's.
      for (const job of pendingAttaches) goodbyes.push(job.catch(() => undefined))
      // A connection already let go of whose goodbye has not settled yet (#2037).
      for (const goodbye of leaving) goodbyes.push(goodbye)
      return Promise.all(goodbyes).then(() => undefined)
    },
  }
}
