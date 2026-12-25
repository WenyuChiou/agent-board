import { sha256 } from './sha256.ts'
import type { ProgressAuto, ProgressProject, ProgressStep } from '../types'

// The liveness of an agent session, as pure data (#1092): whether the agent process
// that wrote a block is gone, from the pid, start time and host hash the block
// carries. The syscall itself lives in the shell (scripts/session-liveness.ts); this
// module only decides, so it stays unit-testable without a process.

export type AgentClaim = { pid: number; started?: number; host: string }

// The host identifier, as a hash, never a plaintext hostname (#1092, PM Q8). The
// platform keeps WSL and Windows apart when they share a hostname and a progress
// file: their pid sets differ, so a pid check must never cross them. `name` is the
// machine's hostname (COMPUTERNAME on Windows, HOSTNAME elsewhere); a machine with
// no name records no identity and keeps the 12 h backstop.
export const hostHashOf = (platform: string, name: string | undefined): string | null => {
  if (name === undefined || name === '') return null
  return sha256(`${platform}:${name.toLowerCase()}`)
}

export const HOST_HASH = /^[0-9a-f]{64}$/

// A block's liveness claim, validated: a pid that is not a safe positive integer, a
// start time that is not a safe positive epoch, or a host that is not a 64-hex hash
// is no claim at all, so the session keeps the 12 h backstop.
export const agentClaimOf = (auto: { agentPid?: number; agentStarted?: number; host?: string } | null): AgentClaim | null => {
  if (auto === null) return null
  const pid = auto.agentPid
  const host = auto.host
  if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0) return null
  if (host === undefined || !HOST_HASH.test(host)) return null
  const started = auto.agentStarted
  if (started !== undefined && (!Number.isSafeInteger(started) || started <= 0)) return null
  return { pid, ...(started === undefined ? {} : { started }), host }
}

// How far a live process's start time may drift from the recorded one before the pid
// is judged reused. The same 3000 ms as scripts/local-lock.ts START_DRIFT_MS, which
// guards the same reuse; a change to one should change the other.
export const AGENT_START_DRIFT_MS = 3000

// Whether the agent is dead, from what the shell observed. `alive` is whether
// process.kill(pid, 0) succeeded; `actual` is the live process's start time in epoch
// ms, 'inaccessible' when its start time cannot be read, null when the lookup failed
// or timed out. When in doubt the card is kept: a host mismatch, a missing start time
// with a live pid, and any unreadable start time all mean alive. A dead pid needs no
// start-time check; a live pid with a start time far from the recorded one is a
// reused pid, so it counts as dead.
// The unique key of a claimed block for `goneBlocks` (#1092): agent, full session
// id, pid and start time. Including the pid and start time ties liveness to that
// specific process incarnation so there is no winner-selection step inside
// session-liveness: a resumed session with a new pid or start time, a claim-less
// newest duplicate, and another session sharing an 8-hex short id each have a
// different key or none, while `foldRuns` keeps its single choice of row.
export const blockKey = (auto: { agent: string; session: string; resume: string | null; agentPid?: number; agentStarted?: number }): string =>
  `${auto.agent}\u0000${auto.resume ?? auto.session}\u0000${auto.agentPid ?? ''}\u0000${auto.agentStarted ?? ''}`

export type LivenessProbe = (claim: AgentClaim) => { alive: boolean; actual: number | 'inaccessible' | null }

// The agents whose blocks can carry a liveness claim: Claude Code, from its own
// process (#1092), and OpenCode, from the process its plugin starts the hook
// worker in (#1595), and Codex, from the terminal its hook walks up to on Linux
// in process (#1092), and Antigravity CLI on Linux (#1589). Another agent's pid
// fields are ignored, so its card keeps the 12 h backstop.
export const CLAIMING_AGENTS: ReadonlySet<string> = new Set(['claude', 'opencode', 'codex', 'antigravity'])

// An exited `agy -p` turn that asked a closing question leaves the process right
// after Stop; keeping waiting+[?] rows out of `gone` preserves the Needs you card (#1589).
export const isAntigravityQuestionWaiting = (auto: ProgressAuto | null, steps: readonly ProgressStep[]): boolean =>
  auto !== null && auto.agent === 'antigravity' && auto.state === 'waiting' && steps.some(step => step.status === 'waiting')

// Newest non-run `antigravity` block per `blockKey(auto)` (#1589).
export const newestAntigravityBlocks = (projects: readonly ProgressProject[]): Map<string, { auto: ProgressAuto; steps: readonly ProgressStep[] }> => {
  const newest = new Map<string, { auto: ProgressAuto; steps: readonly ProgressStep[] }>()
  for (const project of projects) for (const task of project.tasks) {
    const auto = task.auto
    if (auto === null || auto.agent !== 'antigravity' || auto.isRun === true) continue
    const key = blockKey(auto)
    const prev = newest.get(key)
    if (prev === undefined || auto.updated >= prev.auto.updated) newest.set(key, { auto, steps: task.steps })
  }
  return newest
}

// Keys (`blockKey(auto)`) whose newest Antigravity block holds an unresolved `[?]` step (#1589).
export const antigravityQuestionWaitingKeys = (projects: readonly ProgressProject[]): ReadonlySet<string> => {
  const keys = new Set<string>()
  for (const [key, { auto, steps }] of newestAntigravityBlocks(projects)) {
    if (isAntigravityQuestionWaiting(auto, steps)) keys.add(key)
  }
  return keys
}

// Every working/waiting session block (and Claude state=done, #2667) of a claiming agent (excluding runs) that
// carries a valid liveness claim for `hostHash`, with its blockKey and validated claim.
export const claimedBlocksOf = (projects: readonly ProgressProject[], hostHash: string | null): Array<{ key: string; claim: AgentClaim }> => {
  if (hostHash === null) return []
  const questionKeys = antigravityQuestionWaitingKeys(projects)
  const seen = new Set<string>()
  const out: Array<{ key: string; claim: AgentClaim }> = []
  for (const project of projects) for (const task of project.tasks) {
    const auto = task.auto
    const isProbedState = auto !== null && (auto.state === 'working' || auto.state === 'waiting' || (auto.state === 'done' && (auto.agent || 'claude') === 'claude'))
    if (auto === null || !isProbedState || !CLAIMING_AGENTS.has(auto.agent) || auto.isRun === true) continue
    const claim = agentClaimOf(auto)
    if (claim === null || claim.host !== hostHash) continue
    const key = blockKey(auto)
    if (questionKeys.has(key) || seen.has(key)) continue
    seen.add(key)
    out.push({ key, claim })
  }
  return out
}

// Block keys whose agent process is gone on this machine (#1092). Pure: callers
// supply `probe` (kill + cached start time in the board script; kill-only in
// the plugin). Only claimed blocks on `hostHash` are probed; everything else
// keeps the 12 h backstop.
export const goneBlocks = (projects: readonly ProgressProject[], probe: LivenessProbe, hostHash: string | null): ReadonlySet<string> => {
  const gone = new Set<string>()
  for (const { key, claim } of claimedBlocksOf(projects, hostHash)) {
    const { alive, actual } = probe(claim)
    if (isDeadAgent(claim, hostHash!, alive, actual)) gone.add(key)
  }
  return gone
}

// Claude Code's own record of a running session, `<config folder>/sessions/<pid>.json`: the
// process id, the session id, when the process started and which computer it ran on. The
// plugin's worker has no `process` object to name its own pid from, so this record is where a
// Claude Code session finds the process the board can check later (#2550). Only the fields
// the claim needs are read, and anything unreadable is no claim.
export type SessionRecordClaim = { pid: number; started?: number; domain: string; startedAt: number }

const FILETIME = /^\d{1,20}$/
const DOMAIN = /^(win32|linux|darwin):[^\s]{1,255}$/

// A Windows file time (100 ns since 1601) as epoch ms, as scripts/local-lock.ts reads a process's start.
const fileTimeMs = (text: string): number | undefined => {
  if (!FILETIME.test(text)) return undefined
  const ms = Number(BigInt(text) / 10000n - 11644473600000n)
  return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined
}

// The record's claim for `sessionId`, or null: another session, a Claude desktop app session (its
// process is the app's to start and stop), a pid that is not a safe positive integer, or a record
// with no computer name. The start time is kept only where it is a Windows file time, the one form
// the board's own lookup reads the same way; elsewhere a live pid with no start time keeps the card.
export const claimOfSessionRecord = (text: string, sessionId: string): SessionRecordClaim | null => {
  let record: unknown
  try { record = JSON.parse(text) } catch { return null }
  if (record === null || typeof record !== 'object') return null
  const one = record as { pid?: unknown; sessionId?: unknown; procStart?: unknown; pidDomain?: unknown; entrypoint?: unknown; startedAt?: unknown }
  if (one.sessionId !== sessionId || one.entrypoint === 'claude-desktop') return null
  if (typeof one.pid !== 'number' || !Number.isSafeInteger(one.pid) || one.pid <= 0) return null
  if (typeof one.pidDomain !== 'string' || !DOMAIN.test(one.pidDomain)) return null
  const started = typeof one.procStart === 'string' && one.pidDomain.startsWith('win32:') ? fileTimeMs(one.procStart) : undefined
  const startedAt = typeof one.startedAt === 'number' && Number.isFinite(one.startedAt) ? one.startedAt : 0
  return { pid: one.pid, ...(started === undefined ? {} : { started }), domain: one.pidDomain, startedAt }
}

// The newest record among several for one session (a resume leaves the old process's record
// beside the new one's), as a claim with its host hash.
export const claimOfSessionRecords = (texts: readonly string[], sessionId: string): AgentClaim | null => {
  let best: SessionRecordClaim | null = null
  for (const text of texts) {
    const found = claimOfSessionRecord(text, sessionId)
    if (found !== null && (best === null || found.startedAt >= best.startedAt)) best = found
  }
  if (best === null) return null
  return { pid: best.pid, ...(best.started === undefined ? {} : { started: best.started }), host: sha256(best.domain.toLowerCase()) }
}

// Which process a Claude Code block names once a turn starts (#2550): the session's own record when one reads. With none, a
// block that already names a process keeps it (null: leave the block as it is), and only a block that names none takes the
// worker's own process, where a worker has one. Claude Code's worker has none, so there a record is the only source.
export const turnClaim = (named: number | undefined, recorded: AgentClaim | null, own: AgentClaim | null): AgentClaim | null =>
  recorded ?? (named === undefined ? own : null)

// Process identity (pid, start time, host hash) belongs only in the person's
// own progress file (#1092, PM Q3): every stored or transmitted copy drops
// it — the question ledger, the plugin's stored mirror, the completion
// overlay (finding 5). The in-memory mirror keeps it; only the stored copy
// is stripped. The one exception (PM, #1731 round 3): a Codex opening event
// waiting in the board's pending queue carries the claim its hook saw
// (`seenClaim`) only until its replay writes it to progress.md and deletes
// the entry.
export const withoutProcessIdentity = <T extends { agentPid?: number; agentStarted?: number; host?: string }>(value: T): Omit<T, 'agentPid' | 'agentStarted' | 'host'> => {
  const { agentPid: _agentPid, agentStarted: _agentStarted, host: _host, ...rest } = value
  return rest
}

export const isDeadAgent = (claim: AgentClaim, hostHash: string, alive: boolean, actual: number | 'inaccessible' | null): boolean => {
  if (claim.host !== hostHash) return false
  if (!alive) return true
  if (claim.started === undefined) return false
  if (typeof actual !== 'number') return false
  return Math.abs(actual - claim.started) > AGENT_START_DRIFT_MS
}
