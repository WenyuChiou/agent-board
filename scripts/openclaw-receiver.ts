// The OpenClaw terminal receiver (#2039). An idle OpenClaw session (`openclaw chat`) takes a board answer as a turn run in
// the background by OpenClaw's own `openclaw agent --session-id <id> --message-file <file>` (docs/cli/agent.md): it needs no
// conversation access, and with no `--local` OpenClaw picks the Gateway or, when none answers, its own embedded runtime. The
// plain output is the reply alone, ACK line first (`--json` prints about 20 KB, more than a background run keeps). The run
// reaches the session's transcript whether its chat is closed or open and idle; an open chat shows it once reopened.
// While a chat turn runs, OpenClaw holds the session's transcript lock: the receiver then runs nothing, gives the message
// back, and takes it again `retryMs` later, so an answer is never sent twice. Every other outcome follows the shared
// background-resume rules (scripts/background-resume.ts): the local board only, the default permission mode (no flags),
// never while the board reads a turn running, a dated record before Send, and a run that may have reached the model
// with no `ACK <code>` line is `uncertain` and never run again. OpenClaw's own lock-timeout error is one of those: a lock
// can also be taken again after the model was asked, so its words never read as "nothing sent".
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { tmpdir } from 'node:os'
import { KILL_RESUME_WAIT, MAX_RESUME_WAIT, disallowedPermissionFlag, isFolder, parseResumeOutput, runBackgroundProcess } from './background-resume'
import type { Program } from './background-resume'
import { boardClient, deliveryPrompt } from './message-client.mjs'
import { SURFACE_IDS } from '../hooks/messaging'
import { parseProgress } from '../hooks/parse'
import type { RowState } from '../hooks/messaging'

// The receiver's record is hooks/receivers/openclaw.ts (the board's route table and the messaging matrix read it there).
const SURFACE = SURFACE_IDS.cli
// OpenClaw's own session ids (paths SAFE_SESSION_ID_RE): a name its transcript file can carry.
const SESSION = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
const TICK_MS = 3000
// OpenClaw waits 60 s for a transcript lock itself; the receiver looks again a little after that.
const RETRY_MS = 10_000
// A give-back the board answered with a busy store saved nothing, so it is asked again, a short wait apart, as the Codex app
// receiver's is: asking again cannot repeat it. Any other failure may have been saved, and is never asked again.
const GIVE_BACK_ASKS = 5
const GIVE_BACK_WAIT_MS = 250

// Whether a chat turn holds the session's transcript: `<state dir>/agents/<agent>/sessions/<id>.jsonl.lock`, whose JSON
// names the process holding it. A lock whose process is gone, or that cannot be read, is left to OpenClaw, which clears
// a stale lock itself: it holds nothing back here.
export const isTranscriptLocked = (home: string, id: string): boolean => {
  let agents: string[] = []
  try { agents = readdirSync(join(home, 'agents')) } catch { return false }
  return agents.some(agent => {
    let pid: unknown
    try { pid = (JSON.parse(readFileSync(join(home, 'agents', agent, 'sessions', `${id}.jsonl.lock`), 'utf8')) as { pid?: unknown } | null)?.pid } catch { return false }
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false
    try { process.kill(pid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM' }
  })
}

// The board's address and token live only in this process; the OpenClaw state folder the board was given is handed on.
const childEnvironment = (env: NodeJS.ProcessEnv, stateDir: string | undefined): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(Object.entries(env).filter(([name, value]) => typeof value === 'string' && !/^AGENT_BOARD_/i.test(name) && (stateDir === undefined || name.toUpperCase() !== 'OPENCLAW_STATE_DIR'))),
  ...(stateDir === undefined ? {} : { OPENCLAW_STATE_DIR: stateDir }),
})

// OpenClaw's program by full path; its own script is run by this Node, so no shell ever reads an argument.
const programFor = (executable: string, args: readonly string[]): Program =>
  /\.m?js$/i.test(executable) ? { command: process.execPath, args: [executable, ...args], isShell: false } : { command: executable, args: [...args], isShell: false }

// dir: the workspace folder a row names. The OpenClaw plugin's reports (putCodexBlock in hooks/codex.ts) name none, and
// OpenClaw runs a turn in its own configured workspace, so a run without one starts in the OpenClaw state folder.
export type OpenclawSession = { id: string; dir?: string }
// The OpenClaw sessions a progress file lists and the board has not read as ended (Codex review, PR #2042). Only a row
// with the host's own session id (`resume=`, as the plugin's reports carry) is one on this machine: a card imported from
// another machine has none (scripts/remote-reporter/merge.py), and nothing runs here for it (Greptile review, PR #2042).
export const openclawSessionsIn = (text: string): OpenclawSession[] =>
  parseProgress(text).flatMap(project => project.tasks.flatMap(task => {
    const auto = task.auto
    return auto?.agent === 'openclaw' && auto.state !== 'ended' && auto.resume ? [{ id: auto.resume, ...(auto.dir ? { dir: auto.dir } : {}) }] : []
  }))
type Attached = Awaited<ReturnType<ReturnType<typeof boardClient>['attach']>>

export const startOpenclawReceiver = ({
  boardUrl, sessions, stateOf, hasWaiting = () => true, executable, openclawHome, stateDir, client,
  tickMs = TICK_MS, retryMs = RETRY_MS, pollMs = 2000, maxWaitMs = MAX_RESUME_WAIT, killWaitMs = KILL_RESUME_WAIT,
  now = () => performance.now(), env = process.env, tempDir = tmpdir(), giveBackWaitMs = GIVE_BACK_WAIT_MS, onError = () => undefined,
}: {
  boardUrl: string
  // The OpenClaw sessions the board lists and has not read as ended, with the workspace folder a row names, if any.
  sessions: () => readonly OpenclawSession[]
  // The board's reading of a session now; only `idle` takes a message.
  stateOf: (id: string) => RowState | undefined
  // Whether the board holds a message for a session that is not finished. With none, a poll is answered before the board
  // is read for the session's state, a read of the whole board (idle CPU); none given reads it at every poll.
  hasWaiting?: (id: string) => boolean
  executable: string
  // The OpenClaw state folder its transcripts are in (for the lock), and the one to hand the run when the board was given one.
  openclawHome: string
  stateDir?: string
  client?: Pick<ReturnType<typeof boardClient>, 'attach'>
  tickMs?: number
  retryMs?: number
  pollMs?: number
  maxWaitMs?: number
  killWaitMs?: number
  now?: () => number
  env?: NodeJS.ProcessEnv
  tempDir?: string
  giveBackWaitMs?: number
  onError?: (error: unknown) => void
}) => {
  if (!isAbsolute(executable ?? '')) throw new Error('EXPLICIT_EXECUTABLE_REQUIRED')
  // boardClient refuses any address but this computer's own, before anything is attached.
  const board = client ?? boardClient(boardUrl)
  const attached = new Map<string, Attached>()
  const attaching = new Set<string>()
  const running = new Set<string>()
  const lockedUntil = new Map<string, number>()
  // Connections let go of while a delivery's receipt was still on its way: they count for their session until it is sent.
  const draining = new Map<string, Attached[]>()
  let listed = new Map<string, string | undefined>(), isClosed = false, isTicking = false

  const isWanted = (id: string): boolean => !isClosed && listed.has(id)
  const isSending = (id: string): boolean => attached.get(id)?.isSending?.() === true || (draining.get(id) ?? []).some(one => one.isSending?.() === true)
  const letGo = (id: string, one: Attached): void => {
    if (one.isSending?.() === true) draining.set(id, [...(draining.get(id) ?? []), one])
  }
  const isKept = (id: string): boolean => !isClosed && (running.has(id) || isSending(id)) || isWanted(id)
  const isFree = (id: string): boolean => !running.has(id) && stateOf(id) === 'idle' && isWanted(id)
  // Gives a claim back: a busy store is asked again; whatever else goes wrong is reported. Then the next poll puts back a claim
  // nobody said `starting` for (#2751), and any other is left to the board's limit. Never a refusal, which would drop an answer
  // nothing was sent for.
  const giveBack = async (send: () => Promise<unknown>): Promise<undefined> => {
    for (let ask = 1; ; ask += 1) {
      try { await send(); return undefined } catch (error) {
        const isBusy = (error as { isBusy?: unknown } | null)?.isBusy === true
        if (!isBusy || ask === 1) onError(error)
        if (!isBusy || ask >= GIVE_BACK_ASKS) return undefined
        await new Promise(done => setTimeout(done, giveBackWaitMs))
      }
    }
  }

  const attach = async (id: string): Promise<void> => {
    const one = await board.attach({
      agent: 'openclaw', session: id, scope: 'session', turn: 'session', surface: SURFACE, unclaimed: true, marksStart: true, pollMs, onError,
      verify: async () => isKept(id),
      canReceive: async () => hasWaiting(id) && isFree(id) && !isSending(id) && now() >= (lockedUntil.get(id) ?? 0),
      deliver: async (message: { id: string; nonce?: string; prompt?: string }, _accept: () => Promise<unknown>, begin: () => void, unsent: () => Promise<unknown>, starting: () => Promise<unknown>) => {
        const dir = listed.get(id) ?? openclawHome
        // Never mid-turn: a session not idle, or with a run of this receiver, gets nothing and the claim goes back.
        if (!isFree(id) || !listed.has(id)) return giveBack(unsent)
        // A chat turn holds the transcript: nothing is sent, and the message is taken again once the wait is over.
        if (isTranscriptLocked(openclawHome, id)) {
          lockedUntil.set(id, now() + retryMs)
          return giveBack(unsent)
        }
        if (!SESSION.test(id)) throw new Error('INVALID_CONVERSATION')
        if (!isFolder(dir)) throw new Error('FOLDER_GONE')
        const prompt = deliveryPrompt(message)
        running.add(id)
        try {
          let folder: string | null = null
          try {
            folder = mkdtempSync(join(tempDir, 'agent-board-openclaw-'))
            const file = join(folder, 'message.txt')
            writeFileSync(file, prompt, { mode: 0o600 })
            const args = ['agent', '--session-id', id, '--message-file', file]
            if (disallowedPermissionFlag(args) !== null) throw new Error('PERMISSION_MODE_DISALLOWED')
            // Right before OpenClaw is asked for anything: from then on a lost connection leaves the claim in doubt.
            try { await starting() } catch (error) { onError(error); return await giveBack(unsent) }
            if (stateOf(id) !== 'idle' || !isWanted(id)) return await giveBack(unsent)
            const result = await runBackgroundProcess(programFor(executable, args), { cwd: dir, maxWaitMs, killWaitMs, env: childEnvironment(env, stateDir) })
            if (!result.started) throw new Error(result.spawnErrorCode === 'ENOENT' ? 'COMMAND_MISSING' : 'SPAWN_FAILED')
            // From here the turn may have reached the model: any failure is uncertain, and nothing runs it again.
            begin()
            if (result.timedOut) throw new Error('EXIT_TIMEOUT')
            if (result.exitCode !== 0) throw new Error('EXIT_FAILED')
            // The ACK line comes first: a long reply keeps it in the output's first part, not in the part kept at the end.
            const first = parseResumeOutput(result.stdoutHead, message.nonce ?? '')
            const parsed = first.receiptReply !== null ? first : parseResumeOutput(result.stdout, message.nonce ?? '')
            if (!message.nonce || parsed.receiptReply === null) throw new Error('ACK_REQUIRED')
            return parsed.receiptReply
          } finally {
            if (folder !== null) try { rmSync(folder, { recursive: true, force: true }) } catch (error) { onError(error) }
          }
        } finally {
          running.delete(id)
        }
      },
    })
    attached.set(id, one)
  }

  const tick = async (): Promise<void> => {
    if (isClosed || isTicking) return
    isTicking = true
    try {
      try {
        listed = new Map(sessions().filter(one => SESSION.test(one.id)).map(one => [one.id, typeof one.dir === 'string' && one.dir !== '' ? one.dir : undefined]))
      } catch (error) { onError(error); return }
      for (const [id, one] of [...attached]) {
        if (one.isClosed() || !isKept(id)) {
          attached.delete(id)
          letGo(id, one)
          if (!one.isClosed()) await one.close().catch(onError)
        }
      }
      for (const id of [...lockedUntil.keys()]) if (!listed.has(id)) lockedUntil.delete(id)
      for (const [id, left] of [...draining]) {
        const still = left.filter(one => one.isSending?.() === true)
        if (still.length > 0) draining.set(id, still)
        else draining.delete(id)
      }
      for (const id of listed.keys()) {
        if (attached.has(id) || attaching.has(id) || !isWanted(id)) continue
        attaching.add(id)
        try { await attach(id) } catch (error) { if ((error as Error)?.message !== 'HOST_NOT_CONNECTED') onError(error) } finally { attaching.delete(id) }
      }
    } finally { isTicking = false }
  }

  const timer = setInterval(() => { void tick() }, tickMs)
  timer.unref?.()
  return {
    tick,
    attached: () => [...attached.keys()],
    // Background turns running now, or still sending their receipt: the board does not stop for being idle while one does.
    sending: () => new Set([...running, ...[...attached.keys(), ...draining.keys()].filter(isSending)]).size,
    kill: () => {
      if (isClosed) return
      isClosed = true
      clearInterval(timer)
      for (const [id, one] of attached) {
        letGo(id, one)
        void one.close().catch(onError)
      }
      attached.clear()
    },
  }
}
