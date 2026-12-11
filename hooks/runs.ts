import type { ProgressAuto, ProgressMirror, ProgressProject, ProgressTask } from '../types'
import { isStale, isTaskComplete, observedTime, parseAttrs, RESUME, STALE_MS } from './parse'
import { blockKey } from './session-liveness'

// Only a conversation a person started is a row (#501). A strong host signal that names a parent
// suppresses the run's block; a run with no parent (#2272), legacy blocks and weak hints still fold
// into the row of the session that started them, or the "Background runs" line when none is known.
// Everything here is pure: the writers decide what a host's signals mean, the readers fold.

export type RunGroup = { count: number; agents: string[]; last: number }

export type Folded = {
  // The projects without any run and without the older block of a twin pair; tasks keep their
  // identity, so a caller finds a parent's group by the task itself.
  projects: ProgressProject[]
  // The runs of each person's session, by that session's task.
  runs: Map<ProgressTask, RunGroup>
  // Runs whose session is not known (none named, or gone from the file).
  background: RunGroup | null
  // The older or superseded blocks of two+ that carry one agent and one full session id:
  // one row shows, these are offered for archive; `winner` points to the winning task in `projects`.
  duplicates: Array<{ project: ProgressProject; task: ProgressTask; winner?: { project: ProgressProject; task: ProgressTask } }>
}

export type TwinCandidate = {
  auto: Pick<ProgressAuto, 'session' | 'agent' | 'state' | 'updated' | 'resume' | 'source' | 'replied' | 'agentPid' | 'agentStarted' | 'host'>
  isComplete: boolean
  hasWaitingStep: boolean
  order: number
}

type Entry = { project: ProgressProject; task: ProgressTask; auto: ProgressAuto; order: number }

const MAX_HOPS = 8

const sessionKey = (auto: ProgressAuto): string | null => (auto.resume === null ? null : `${auto.agent}\u0000${auto.resume}`)

// The key two blocks of one session share (agent and full id), for a reader that holds a block's
// saved copy instead of the block.
export const sessionIdentity = sessionKey

// Who started a run whose own block may be gone: its saved marker names a parent, and the parent is
// followed through the runs still on the board to the first block that is not a run (#399). Null
// when none is named, it is not on the board, the chain loops or is longer than eight hops. The
// kept question of an archived run is listed under that session's agent, as a live run's folds
// into that session's row.
export const startersOf = (projects: readonly ProgressProject[]): ((auto: ProgressAuto) => ProgressAuto | null) => {
  const blocks = projects.flatMap(project => project.tasks.flatMap(task => task.auto === null ? [] : [task.auto]))
  const byId = new Map<string, ProgressAuto>()
  // A person's block wins an id shared with a run, just as it does in the live fold.
  for (const auto of [...blocks.filter(auto => auto.isRun !== true), ...blocks.filter(auto => auto.isRun === true)]) {
    for (const id of [auto.resume, auto.session]) {
      if (id !== null) {
        if (!byId.has(id)) byId.set(id, auto)
        const composite = `${auto.agent}:${id}`
        if (!byId.has(composite)) byId.set(composite, auto)
      }
    }
  }

  return auto => {
    let at = auto
    const seen = new Set([auto])
    for (let hop = 0; hop < MAX_HOPS; hop += 1) {
      const parentId = at.parent
      if (parentId === undefined) return null
      const bare = byId.get(parentId)
      const next = (bare !== undefined && bare.isRun !== true)
        ? bare
        : (byId.get(`${at.agent}:${parentId}`) ?? bare)
      if (next === undefined || seen.has(next)) return null
      if (next.isRun !== true) return next
      seen.add(next)
      at = next
    }

    return null
  }
}

export type FoldOptions = { now?: number; staleMs?: number; gone?: ReadonlySet<string>; seen?: Readonly<Record<string, number>> }

const isAfter = (a: { auto: Pick<ProgressAuto, 'updated'>; order: number }, b: { auto: Pick<ProgressAuto, 'updated'>; order: number }): boolean =>
  a.auto.updated !== b.auto.updated ? a.auto.updated > b.auto.updated : a.order > b.order
const latest = <T extends { auto: Pick<ProgressAuto, 'updated'>; order: number }>(list: readonly T[]): T =>
  list.reduce((best, one) => (isAfter(one, best) ? one : best))
const isDone = (c: TwinCandidate): boolean => c.auto.state === 'done' || c.isComplete
const isReplied = (auto: Pick<ProgressAuto, 'replied'>, at: number): boolean =>
  auto.replied !== undefined && Number.isFinite(auto.replied) && auto.replied >= at

export const pickTwinWinner = <T extends TwinCandidate>(group: readonly T[], options?: FoldOptions): T => {
  const { now, staleMs = STALE_MS, gone, seen } = options ?? {}
  const lively = group.filter(c => {
    if (isDone(c)) return true
    if (gone?.has(blockKey(c.auto as ProgressAuto)) === true) return false
    const at = now !== undefined && seen !== undefined ? observedTime(c.auto as ProgressAuto, now, seen).updated : c.auto.updated
    return now === undefined || !isStale(c.auto as ProgressAuto, now, at, staleMs)
  })
  const pool = lively.length > 0 ? lively : group
  const done = pool.filter(isDone)
  if (done.length === 0 || done.length === pool.length) return latest(pool)
  const bestDone = latest(done)
  const active = pool.filter(c => !isDone(c) && (
    (c.auto.state === 'working' && (c.auto.source === 'turns' || isAfter(c, bestDone))) ||
    (c.auto.state === 'waiting' && isAfter(c, bestDone) && c.hasWaitingStep && !isReplied(c.auto, c.auto.updated))
  ))
  return active.length > 0 ? latest(active) : bestDone
}

const toCandidate = (entry: Entry): TwinCandidate & { entry: Entry } => ({
  entry, auto: entry.auto, isComplete: isTaskComplete(entry.task), hasWaitingStep: entry.task.steps.some(s => s.status === 'waiting'), order: entry.order,
})

const tally = (): { add: (agent: string, at: number) => void; done: () => RunGroup } => {
  const counts = new Map<string, number>()
  let count = 0
  let last = 0

  return {
    add: (agent, at) => {
      counts.set(agent, (counts.get(agent) ?? 0) + 1)
      count += 1
      last = Math.max(last, at)
    },
    // The agent that ran most comes first; equal counts keep their name order.
    done: () => ({ count, agents: [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([agent]) => agent), last }),
  }
}

// Runs of a parent whose row is not drawn are counted with the background runs.
export const mergeGroups = (a: RunGroup | null, b: RunGroup): RunGroup =>
  a === null ? b : { count: a.count + b.count, agents: [...new Set([...a.agents, ...b.agents])], last: Math.max(a.last, b.last) }

export const foldRuns = (projects: readonly ProgressProject[], options?: FoldOptions): Folded => {
  const entries: Entry[] = []
  let order = 0
  for (const project of projects) {
    for (const task of project.tasks) {
      order += 1
      if (task.auto !== null) entries.push({ project, task, auto: task.auto, order })
    }
  }
  // Two blocks of one agent and one full session id are one session: choose one deterministic
  // winner (fresh working hooks turns / resumed asks first, then done, then newest write). A run
  // mark on either makes the session a run, so a reporter with no signal cannot hide it.
  const groupsByKey = new Map<string, Entry[]>()
  const runKeys = new Set<string>()
  const parents = new Map<string, string>()
  for (const entry of entries) {
    const key = sessionKey(entry.auto)
    if (key === null) continue
    if (entry.auto.isRun === true) runKeys.add(key)
    if (entry.auto.parent !== undefined && !parents.has(key)) parents.set(key, entry.auto.parent)
    const group = groupsByKey.get(key)
    if (group === undefined) groupsByKey.set(key, [entry])
    else group.push(entry)
  }
  const winners = new Map<string, Entry>()
  for (const [key, group] of groupsByKey) {
    winners.set(key, group.length === 1 ? group[0]! : pickTwinWinner(group.map(toCandidate), options).entry)
  }
  const isLoser = (entry: Entry): boolean => {
    const key = sessionKey(entry.auto)

    return key !== null && winners.get(key) !== entry
  }
  const isRun = (entry: Entry): boolean => {
    const key = sessionKey(entry.auto)

    return entry.auto.isRun === true || key !== null && runKeys.has(key)
  }
  const parentOf = (entry: Entry): string | undefined => {
    const key = sessionKey(entry.auto)

    return entry.auto.parent ?? (key === null ? undefined : parents.get(key))
  }
  // A parent is named by the full id (`resume`) or the block id (`session`). A person's block is
  // indexed before a run's, so an id two blocks share names the person's.
  const kept = entries.filter(entry => !isLoser(entry))
  const byId = new Map<string, Entry>()
  for (const entry of [...kept.filter(entry => !isRun(entry)), ...kept.filter(isRun)]) {
    for (const id of [entry.auto.resume, entry.auto.session]) {
      if (id !== null) {
        if (!byId.has(id)) byId.set(id, entry)
        const composite = `${entry.auto.agent}:${id}`
        if (!byId.has(composite)) byId.set(composite, entry)
      }
    }
  }
  const rootOf = (entry: Entry): Entry | null => {
    let at = entry
    for (let hop = 0; hop < MAX_HOPS; hop += 1) {
      const id = parentOf(at)
      if (id === undefined) return null
      const bare = byId.get(id)
      const next = (bare !== undefined && !isRun(bare))
        ? bare
        : (byId.get(`${at.auto.agent}:${id}`) ?? bare)
      if (next === undefined || next === at) return null
      if (!isRun(next)) return next
      at = next
    }

    return null
  }

  const groups = new Map<ProgressTask, ReturnType<typeof tally>>()
  const background = tally()
  let hasBackground = false
  const gone = new Set<ProgressTask>()
  const duplicates: Folded['duplicates'] = []
  for (const entry of entries) {
    if (isLoser(entry)) {
      gone.add(entry.task)
      if (!isRun(entry)) {
        const key = sessionKey(entry.auto)
        const winner = key === null ? undefined : winners.get(key)
        duplicates.push({ project: entry.project, task: entry.task, ...(winner === undefined ? {} : { winner: { project: winner.project, task: winner.task } }) })
      }
      continue
    }
    if (!isRun(entry)) continue
    gone.add(entry.task)
    const root = rootOf(entry)
    if (root === null) {
      background.add(entry.auto.agent, entry.auto.updated)
      hasBackground = true
      continue
    }
    const group = groups.get(root.task) ?? tally()
    group.add(entry.auto.agent, entry.auto.updated)
    groups.set(root.task, group)
  }

  return {
    projects: gone.size === 0 ? [...projects] : projects.map(project => ({ ...project, tasks: project.tasks.filter(task => !gone.has(task)) })),
    runs: new Map([...groups].map(([task, group]) => [task, group.done()])),
    background: hasBackground ? background.done() : null,
    duplicates,
  }
}

// Whether a winning block outranks this task for the same agent and full session id. The archive
// of a twin is checked again at the write, against the file as it is then.
export const isOutranked = (tasks: readonly ProgressTask[], task: ProgressTask, options?: FoldOptions): boolean => {
  const auto = task.auto
  if (auto === null || auto.resume === null) return false
  const peers: (TwinCandidate & { entry: Entry })[] = []
  tasks.forEach((other, index) => {
    if (other.auto !== null && other.auto.agent === auto.agent && other.auto.resume === auto.resume) {
      peers.push(toCandidate({ project: { name: '', tasks: [] }, task: other, auto: other.auto, order: index + 1 }))
    }
  })
  if (peers.length <= 1) return false

  return pickTwinWinner(peers, options).entry.task !== task
}

// A writer that knows a run but not who started it names the person's session that is working in
// the same project right now, but only when there is exactly one (#399). With none, or with two or
// more, it names nothing: the newer of two could be the wrong one, and a run with no known parent
// is counted as a background run. Two blocks with one full session id are one session, and when
// either is marked a run the session is a run, as in the fold. `self` lists the ids the run itself
// goes by, so it never names its own earlier block.
export const pickParent = (projects: readonly ProgressProject[], project: string, now: number, self: readonly string[] = []): string | null => {
  const name = project.trim().toLowerCase()
  if (name === '') return null
  const runs = new Set<string>()
  for (const one of projects) {
    for (const task of one.tasks) {
      if (task.auto?.isRun === true) {
        if (task.auto.resume !== null) {
          runs.add(task.auto.resume)
          runs.add(`${task.auto.agent}:${task.auto.resume}`)
        } else {
          runs.add(task.auto.session)
          runs.add(`${task.auto.agent}:${task.auto.session}`)
        }
      }
    }
  }
  const found = new Set<string>()
  for (const one of projects) {
    if (one.name.trim().toLowerCase() !== name) continue
    for (const task of one.tasks) {
      const auto = task.auto
      if (auto === null || auto.isRun === true || auto.state !== 'working' || now - auto.updated > STALE_MS) continue
      const autoKey = auto.resume ?? auto.session
      if (self.includes(auto.session) || (auto.resume !== null && self.includes(auto.resume)) || self.includes(`${auto.agent}:${autoKey}`)) continue
      const isRunTwin = auto.resume !== null
        ? (runs.has(auto.resume) || runs.has(`${auto.agent}:${auto.resume}`))
        : (runs.has(auto.session) || runs.has(`${auto.agent}:${auto.session}`))
      if (!isRunTwin) found.add(autoKey)
    }
  }

  return found.size === 1 ? [...found][0] ?? null : null
}

export type RunOrigin = 'run' | 'person'
// `isWeak`: the host gave a hint, not a statement (whether a session has a history file).
export type RunSignal = { origin: RunOrigin; parent?: string; isWeak?: true }

// The few fields of a Codex session's first record (`session_meta`) that say who started it. The
// reader that opens the file hands over these and nothing else of it.
export type CodexMeta = { originator?: unknown; source?: unknown; thread_source?: unknown; parent_thread_id?: unknown }

// `codex exec`, the SDK and the MCP server are programs calling Codex; the terminal and the app
// are people. An originator not listed here is taken for a person: a wrong guess shows a row.
const PROGRAM_ORIGINATOR = /^codex[_-](?:exec|sdk|mcp)/i

// What a Codex hook's own words say about who started the session (#399). `meta` is the session
// record's first line, null when it could not be read. `path` is the hook's `transcript_path`
// (`hasPath` false when the host sent none, so an older Codex gives no hint at all).
export const codexSignal = (hasPath: boolean, path: unknown, meta: CodexMeta | null): RunSignal | undefined => {
  if (meta !== null) {
    const parent = typeof meta.parent_thread_id === 'string' && RESUME.test(meta.parent_thread_id) ? meta.parent_thread_id : undefined
    const threadSource = typeof meta.thread_source === 'string' ? meta.thread_source : undefined
    const originator = typeof meta.originator === 'string' ? meta.originator : undefined
    const isSubagent = typeof meta.source === 'object' && meta.source !== null && 'subagent' in meta.source
    if (parent !== undefined || isSubagent || meta.source === 'exec' || threadSource !== undefined && threadSource !== 'user' || originator !== undefined && PROGRAM_ORIGINATOR.test(originator)) {
      return { origin: 'run', ...(parent === undefined ? {} : { parent }) }
    }

    return threadSource === 'user' || originator !== undefined ? { origin: 'person' } : undefined
  }

  // A session that keeps no history file is a short-lived helper. Only a hint: a real
  // conversation has none until its first message, and any later event with a file replaces it.
  if (!hasPath) return undefined

  return path === null || path === '' ? { origin: 'run', isWeak: true } : { origin: 'person', isWeak: true }
}

// A stored or queued signal is data from a file: keep only what a signal can be.
export const cleanSignal = (value: unknown): RunSignal | undefined => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const one = value as { origin?: unknown; parent?: unknown; isWeak?: unknown }
  if (one.origin !== 'run' && one.origin !== 'person') return undefined
  const parent = one.origin === 'run' && typeof one.parent === 'string' && RESUME.test(one.parent) ? one.parent : undefined

  return { origin: one.origin, ...(parent === undefined ? {} : { parent }), ...(one.isWeak === true ? { isWeak: true as const } : {}) }
}

export const isStrongRun = (value: { origin?: unknown; isWeak?: unknown }): boolean =>
  value.origin === 'run' && value.isWeak !== true

// The Claude desktop app's Code tab starts Claude Code through the SDK: session.start names no surface and says
// isInteractive false, as a `claude -p` run does, and its surface list shows desktop only now and then, and not again
// after the app restarts the session (the #1842 sitting). What every start keeps is the app's entry point. A `claude -p`
// started from that tab's shell inherits the entry point, but Claude Code gives its shells CLAUDECODE and
// CLAUDE_CODE_CHILD_SESSION, which the tab's own session does not carry.
export type SessionEnv = { entrypoint?: string | undefined; claudeCode?: string | undefined; childSession?: string | undefined }
// Whether Claude Code started this process from one of its shells: such a run is never the tab's own session, whatever
// surface it reports.
export const isShellChildEnv = (env: SessionEnv): boolean => Boolean(env.claudeCode) || Boolean(env.childSession)
export const isCodeTabEnv = (env: SessionEnv): boolean => env.entrypoint === 'claude-desktop' && !isShellChildEnv(env)

// One read of the environment. A shell marker that cannot be read counts as set and an entry point that cannot be read
// as unset, so a failed read keeps a run a run. A missing or empty value is unset.
export const UNREADABLE = 'unreadable'
const envValue = (value: unknown): string | undefined => value === undefined || value === null || value === '' ? undefined : String(value)
export const readMarker = (read: () => unknown): Promise<string | undefined> => Promise.resolve().then(read).then(envValue, () => UNREADABLE)
export const readEntryPoint = (read: () => unknown): Promise<string | undefined> => Promise.resolve().then(read).then(envValue, () => undefined)

// The marker alone cannot distinguish a hint from a host statement; tidy must check history.
export const runLookupId = (marker: string): string | null => {
  const attrs = parseAttrs(marker)
  const id = attrs.resume

  return attrs.agent?.toLowerCase() === 'codex' && id !== undefined && RESUME.test(id) && (attrs.origin === undefined || attrs.origin === 'run') ? id : null
}

export type Origin = { origin?: RunOrigin; parent?: string; isWeak?: true }

// What a session record keeps after one more event. A statement replaces what was kept; a hint
// replaces only a hint, so a host's plain word is never undone by a guess.
export const withSignal = (kept: Origin | null | undefined, seen: RunSignal | undefined): Origin => {
  const before: Origin = {
    ...(kept?.origin === undefined ? {} : { origin: kept.origin }),
    ...(kept?.parent === undefined ? {} : { parent: kept.parent }),
    ...(kept?.isWeak === true ? { isWeak: true as const } : {}),
  }
  if (seen === undefined || seen.isWeak === true && kept?.origin !== undefined && kept.isWeak !== true) return before
  // A hint's parent was only a guess (pickParent): a host's statement that names none does not keep it (#2272).
  const parent = seen.origin === 'run' ? seen.parent ?? (kept?.origin === 'run' && (kept.isWeak !== true || seen.isWeak === true) ? kept.parent : undefined) : undefined

  return { origin: seen.origin, ...(parent === undefined ? {} : { parent }), ...(seen.isWeak === true ? { isWeak: true as const } : {}) }
}

// The mark on Claude's own mirror: a print-mode session is a run an agent started, an
// interactive one is a person's, whatever an earlier mode left in a stored mirror.
export const withRunMark = (mirror: ProgressMirror, isRun: boolean): ProgressMirror => {
  const { isRun: _isRun, ...rest } = mirror

  return isRun ? { ...rest, isRun: true } : rest
}
