import { AGENT_ICONS } from './agent-icons'
import { isLifecycleStep } from './codex'
import { ZH_TW } from './i18n'
import { folderOf } from './question-merge'
import { isEarlierQuestion, isSendableQuestion, questionTime } from './question-aging'
import type { Strings } from './i18n'
import type { ServeAsk, ServeModel, ServeRetained, ServeRow, ServeTurn } from './serve'
import { agentLabel } from './strings'

// The board sorted by agent (#476): one group per agent with its counts and lists, one Needs you
// list across all of them, what is working now, every agent's rows together, the person's own
// tasks, and one project per repository. It is the data the page draws (#477); nothing here
// reads a file, the clock, the process or the network, so a big board is tested without a page.
// `now` and `repoOf` come from the caller. The order is stable: sorting uses time only, never
// text, and equal times keep the order of the input.

// What the page adds when it builds the model (#477). The model on main carries none of it yet,
// so each field is optional: a missing time, folder or session reads as unknown, and a missing
// run, stuck or unreadable mark reads as "no". The module invents no rule for any of them.
// The page fills: `at` on rows, asks, older questions, turns and finished tasks; `dir`; `isRun`
// and `parent`; `sessionId` and `stuck` on rows; `agents` with `unreadable`; `agent` and `isOwn`
// on finished tasks; and `finished` with each task's `key`.
export type Extra = {
  // When it last moved, in epoch milliseconds. A time after `now` reads as `now`.
  at?: number
  // Optional updated timestamp in epoch ms or ISO string; overrides `at` when valid.
  updated?: number | string
  // When the item was first seen, in epoch milliseconds.
  firstObserved?: number
  // The folder its block ran in (`dir=`).
  dir?: string | null
  // A run an agent started for itself (#399), and the id (full or block) of the session that started it.
  isRun?: true
  parent?: string
}

export type GroupingApproval = Extra & {
  id: string
  agent: string
  state?: 'asking' | 'shown' | 'window' | string
  key?: string
  project?: string
  task?: string
  title?: string
  text?: string
  tool?: string
  command?: string
  session?: string
  sessionId?: string | null
  isOwn?: true
}
export type GroupingRow = ServeRow & Extra & {
  // Its session's own id, as a question has it, so a run can name this row's session as its starter.
  sessionId?: string | null
  stuck?: { reason: string }
}
export type GroupingAsk = ServeAsk & Extra
export type GroupingRetained = ServeRetained & Extra
export type GroupingTurn = ServeTurn & Extra
// A finished task has neither a key nor an agent in the model. A missing agent is not Claude Code
// (the producer does not say whose task it was): it counts in All only, under no agent. '' is
// Claude Code's own wire value. `key` is the key of the stopped row the task came from.
export type GroupingDone = ServeModel['recent'][number] & Extra & { agent?: string; isOwn?: true; key?: string }

// A `ServeModel` fits this: it is the part of the model that is read.
export type GroupingInput = {
  asks: readonly GroupingAsk[]
  approvals?: readonly GroupingApproval[]
  reminder: readonly GroupingRetained[]
  older: readonly GroupingRetained[]
  idle: readonly GroupingRow[]
  stopped: readonly GroupingRow[]
  groups: ReadonlyArray<{ project: string; rows: readonly GroupingRow[] }>
  turns: readonly GroupingTurn[]
  // At most three, as the producer caps it; Done reads it only when `finished` is missing.
  recent: readonly GroupingDone[]
  // The week's finished tasks with no cap. When given, they are the only source of Done, and a
  // finished task is not also on the stopped shelf (the producer moves all but three there).
  finished?: readonly GroupingDone[]
  // Agents, with the mark for those whose progress file could not be read. An agent with the mark
  // has a group even with no task.
  agents?: ReadonlyArray<{ agent: string; unreadable?: true }>
}

// The repository a folder belongs to, or nothing when it is not one the caller knows.
export type RepoOf = (dir: string) => string | null | undefined

// Every row and question carries these.
export type Tagged = {
  // `claude` for Claude Code, the lower-cased id otherwise, '' for a hand-kept task (`isOwn`)
  // or for a finished task whose agent the model did not say.
  agent: string
  isOwn: boolean
  // The heading it sits under, and the repository it belongs to.
  project: string
  repo: string
  // When it last moved, in epoch milliseconds; 0 when unknown.
  at: number
  // Milliseconds elapsed since `at` relative to `now`, or `null` when `at` is unknown.
  age: number | null
}

// `#<n>` of the pull request, else the folder's name: what the row says beside its project, and the whole of it.
export type GroupedPlace = { text: string; whole: string; isNumber: boolean }
export type GroupedTask = Tagged & {
  key: string
  title: string
  shelf: 'open' | 'stopped' | 'done'
  // On the stopped shelf because nothing moved for seven days, not because its session stopped.
  isIdle: boolean
  // A question card or a stuck card stands for it, so the Open list leaves it out.
  hasCard: boolean
  // A wait-on-others step folded out of Needs you stands for it on the page, so Other work leaves it out.
  waitsOnOthers?: true
  // What tells its row from the other open rows of its project (#1893).
  place?: GroupedPlace
  source: GroupingRow | GroupingDone | GroupingAsk
}

export type GroupedQuestion = Tagged & {
  key: string
  task: string
  text: string
  // `pending` is on the main sheet. Recent asks from uncertain sessions are answerable in Earlier.
  stage: 'pending' | 'reminder' | 'older'
  isAnswerableEarlier?: true
  isApproval?: true
  source: GroupingAsk | GroupingRetained | GroupingTurn | GroupingApproval
}

export type StuckCard = Tagged & { key: string; task: string; reason: string; source: GroupingRow }

export type Card = (GroupedQuestion & { type: 'question' }) | (StuckCard & { type: 'stuck' })

// `open` counts every working, waiting and quiet task, a carded one too; its list leaves the
// carded ones out. `needs` is the cards. `stopped` includes tasks that nothing moved in for a week.
export type Counts = { open: number; needs: number; stopped: number; done: number; older: number }

export type Lists = {
  // Approvals first, then sendable asks, then other asks, with the newest first in each tier. The questions
  // a session has open on a task stay together, in the order the view gives them.
  cards: Card[]
  open: GroupedTask[]
  stopped: GroupedTask[]
  done: GroupedTask[]
  older: GroupedQuestion[]
  olderLabel: string
  waitingOthers: GroupedQuestion[]
  waitingOthersLabel: string
}

export type Bucket = Lists & { counts: Counts }

export type AgentGroup = Bucket & {
  agent: string
  // The brand name, else the id as written.
  name: string
  // The icon's file name in `AGENT_ICONS`, else `letter:` and the first letter, for a tile.
  icon: string
  // The latest time any of its rows or questions moved; 0 when none has a time.
  last: number
  isUnreadable: boolean
}

export type NeedsYou = {
  // Questions plus stuck tasks. Older questions and waiting-on-others steps are not in it.
  n: number
  questions: number
  stuck: number
  cards: Card[]
  older: GroupedQuestion[]
  olderLabel: string
  waitingOthers: GroupedQuestion[]
  waitingOthersLabel: string
}

// `stopped` on an asking line: the agent that stopped last inside the window, for when every question is answered (#1296).
export type Quiet = { kind: 'asking'; n: number; stopped?: { agent: string; at: number } } | { kind: 'stopped'; agent: string; at: number } | { kind: 'none' }

export type Grouping = {
  // Most recent activity first, worked out once from the input.
  agents: AgentGroup[]
  needs: NeedsYou
  working: GroupedTask[]
  // Rows whose derived state is 'unsure' (#1317): quiet past 30 min with no
  // live process. They stay on their shelf and in every count as before; this
  // list only names them, and no count reads it.
  unsure: GroupedTask[]
  // Why Working now is empty; only `none` may say that no agent did anything (#612).
  quiet: Quiet
  // Every row, card and done task in one bucket. Hidden below two agents.
  all: Bucket & { isHidden: boolean }
  projects: Array<{ name: string; open: number }>
}

export const WORKING_MS = 30 * 60 * 1000
// A session killed mid-step never writes again; after this long quiet its open step is no longer
// work in progress (#1000). A real long step comes back with its next report.
export const DOING_QUIET_MS = 2 * 60 * 60 * 1000
// The Working now rule, shared with the archive guard: a doing step counts for two quiet
// hours, any other activity for thirty minutes (#1000).
export const isWorkingTask = (steps: readonly { status: string }[], at: number, now: number): boolean => {
  const isDoing = steps.some(step => step.status === 'doing') && (at <= 0 || now - at <= DOING_QUIET_MS)
  return isDoing || (at > 0 && now - at <= WORKING_MS)
}
// A working row whose steps are only a hook's placeholders, quiet past thirty minutes, is
// kept for review, not offered for archive (#1051, #1000). The caller adds the state check.
export const isSilenceTask = (steps: readonly { text: string }[], at: number, now: number): boolean =>
  at > 0 && now - at > WORKING_MS && (steps.length === 0 || steps.every(step => isLifecycleStep(step.text)))
export const DONE_MS = 7 * 24 * 60 * 60 * 1000
const MAX_HOPS = 8

// An agent's file name and its first word both name its icon, as the page's marks do.
const ICONS: ReadonlyMap<string, string> = new Map(
  AGENT_ICONS.flatMap((icon): Array<[string, string]> => [[icon.file, icon.file], [icon.file.split('-')[0] ?? icon.file, icon.file]]),
)

const keyOf = (agent: string | undefined): string => (agent ?? '').trim().toLowerCase() || 'claude'

const iconOf = (agent: string | undefined): string => {
  const first = (agent ?? '').split(/\s+/)[0] ?? 'claude'

  return ICONS.get(first) ?? `letter:${(Array.from(first)[0] ?? '?').toUpperCase()}`
}

const plain = (text: string): string => text.trim().replace(/\s+/g, ' ')

// The folder's own name, for a folder `repoOf` does not know. A drive alone names nothing.
const folderName = (dir: string): string => {
  const last = dir.split(/[\\/]+/).filter(part => part !== '').pop() ?? ''

  return /^[A-Za-z]:$/.test(last) ? '' : last
}

// A folder that starts with its project's own name says only the rest beside it: `demo-shop-phone-menu` in `demo-shop`.
const besideProject = (repo: string, folder: string): string => {
  const rest = folder.slice(repo.length)

  return folder.toLowerCase().startsWith(repo.toLowerCase()) && /^[-_. ]+[^-_. ]/.test(rest) ? rest.replace(/^[-_. ]+/, '') : folder
}

// The page leaves these ids out of its labels (`clean` in its script), so a folder with one in its name is not named; an
// underscore parts words here too.
const hasId = (name: string): boolean => {
  const text = name.replace(/_/g, ' ')

  return /\b[\da-f]{8}-(?:[\da-f]{4}-){3}/i.test(text) || /\bsession\s*[=:]\s*[\da-f]{8,}/i.test(text)
    || (text.match(/\b[\da-f]{7,}\b/gi) ?? []).some(one => one.length === 40 || /\d/.test(one) && /[a-f]/i.test(one))
}

const newestFirst = <T extends { at: number }>(list: readonly T[]): T[] =>
  list.map((item, index) => ({ item, index })).sort((a, b) => b.item.at - a.item.at || a.index - b.index).map(one => one.item)

const oldestFirst = <T extends { at: number }>(list: readonly T[]): T[] =>
  list
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      if (a.item.at === b.item.at) return a.index - b.index
      if (a.item.at <= 0) return 1
      if (b.item.at <= 0) return -1
      return a.item.at - b.item.at
    })
    .map(one => one.item)

const cardTier = (card: Card, sendable?: ReadonlySet<string>): number => {
  if (card.type === 'question' && card.isApproval === true) return 0
  if (card.isOwn) return 4
  if (card.type === 'question') return sendable?.has(card.key) || 'send' in card.source && isSendableQuestion(card.source.send) ? 1 : 2
  return 3
}

// The task and session a question card belongs to; '' for an approval, a stuck task and a question that names no session.
const conversationOf = (card: Card): string => {
  if (card.type !== 'question' || card.isApproval === true) return ''
  const { sessionId, session } = card.source as { sessionId?: string | null; session?: string | null }
  const token = sessionId || session || ''
  return token === '' ? '' : `${identity(card.agent, card.isOwn, card.project, card.task, '')}@${token}`
}

// The newest question of a conversation gives all of them their place, and among them the view's order stays (what can be
// settled at once, then as written): the end of a turn asks the last one again, so it alone would jump over the others.
const sortCards = (list: readonly Card[], sendable?: ReadonlySet<string>): Card[] => {
  const places = new Map<string, { at: number; index: number }>()
  const cards = list.map((item, index) => {
    const conversation = conversationOf(item)
    const place = places.get(conversation) ?? { at: item.at, index }
    place.at = Math.max(place.at, item.at)
    if (conversation !== '') places.set(conversation, place)
    return { item, index, tier: cardTier(item, sendable), place }
  })
  return cards.sort((a, b) => a.tier - b.tier || b.place.at - a.place.at || a.place.index - b.place.index || a.index - b.index).map(one => one.item)
}

const olderLabelOf = (n: number, s: Strings): string =>
  n > 0 ? s.groupOlderCount(n) : ''

const waitingOthersLabelOf = (n: number, s: Strings): string =>
  n > 0 ? s.groupWaitOthersCount(n) : ''

type Holder = { agent: string; isOwn: boolean; isRun: boolean; parent: string | undefined }

type Asker = { agent: string; isOwn?: true; isRun?: true; parent?: string }

const holderOf = (item: Asker): Holder => ({ agent: item.agent ?? '', isOwn: item.isOwn === true, isRun: item.isRun === true, parent: item.parent })

export const identity = (agent: string, isOwn: boolean, project: string, title: string, dir: string | null | undefined): string => JSON.stringify([isOwn ? `own:${agent.trim() === '' ? '' : keyOf(agent)}` : keyOf(agent), project, title, folderOf(dir ?? '')])

// Whether a stopped row is the one a finished task came from, when the task has no key: the task
// says whose it was, or nothing, and then any agent's row fits.
const isHers = (item: GroupingDone, row: GroupingRow): boolean =>
  item.isOwn === true
    ? row.isOwn === true && (item.agent === undefined || item.agent.trim() === '' || keyOf(row.agent) === keyOf(item.agent))
    : item.agent === undefined || (row.isOwn !== true && keyOf(row.agent) === keyOf(item.agent))

// A question card stands for an agent that waits on the person, whatever its age; a stopped or
// finished task counts only inside the Working now window.
const quietOf = (cards: readonly Card[], tasks: readonly GroupedTask[], now: number): Quiet => {
  const asking = cards.filter(card => !card.isOwn).length
  const last = tasks
    .filter(task => !task.isOwn && task.shelf !== 'open' && !task.isIdle && task.at > 0 && now - task.at <= WORKING_MS)
    .reduce<GroupedTask | null>((best, task) => best === null || task.at > best.at ? task : best, null)
  if (asking > 0) return { kind: 'asking', n: asking, ...(last === null ? {} : { stopped: { agent: last.agent, at: last.at } }) }

  return last === null ? { kind: 'none' } : { kind: 'stopped', agent: last.agent, at: last.at }
}

export const groupBoard = (model: GroupingInput, now: number, repoOf: RepoOf, s: Strings = ZH_TW, sendable?: ReadonlySet<string>): Grouping => {
  const folders = new Map<string, string>()
  const repoName = (project: string, dir: string | null | undefined): string => {
    if (dir === undefined || dir === null || dir.trim() === '') return project
    let name = folders.get(dir)
    if (name === undefined) {
      name = repoOf(dir) || folderName(dir)
      folders.set(dir, name)
    }

    return name || project
  }
  const isKnown = (at: number | undefined): at is number => at !== undefined && Number.isFinite(at) && at > 0
  const parseUpdated = (updated: number | string | undefined): number | undefined => {
    if (typeof updated === 'number') return isKnown(updated) ? updated : undefined
    if (typeof updated === 'string' && updated.trim() !== '') {
      const parsed = Date.parse(updated)
      return isKnown(parsed) ? parsed : undefined
    }
    return undefined
  }
  const timeOf = (at: number | undefined, updated?: number | string): number => {
    const value = parseUpdated(updated) ?? (isKnown(at) ? at : undefined)
    return value !== undefined ? Math.min(value, now) : 0
  }
  const ageOf = (at: number): number | null => (at > 0 ? Math.max(0, now - at) : null)

  // Agents in the order the input first names them (questions, older questions, rows, finished
  // tasks, then the unreadable marks), with the way each was first written.
  const spelled = new Map<string, string>()
  const note = (agent: string | undefined): string => {
    const key = keyOf(agent)
    if (!spelled.has(key)) spelled.set(key, (agent ?? '').trim() || 'claude')

    return key
  }
  const ownAgent = (owner: { agent: string; isOwn: boolean }): string =>
    owner.isOwn ? (owner.agent.trim() === '' ? '' : note(owner.agent)) : note(owner.agent)
  const tag = (owner: { agent: string; isOwn: boolean }, project: string, dir: string | null | undefined, at: number | undefined, updated?: number | string): Tagged => {
    const resolved = timeOf(at, updated)
    return {
      agent: ownAgent(owner),
      isOwn: owner.isOwn,
      project,
      repo: repoName(project, dir),
      at: resolved,
      age: ageOf(resolved),
    }
  }

  const rows: Array<{ row: GroupingRow; shelf: 'open' | 'stopped'; isIdle: boolean }> = [
    ...model.idle.map(row => ({ row, shelf: 'stopped' as const, isIdle: true })),
    ...model.stopped.map(row => ({ row, shelf: 'stopped' as const, isIdle: false })),
    ...model.groups.flatMap(group => group.rows.map(row => ({ row, shelf: 'open' as const, isIdle: false }))),
  ]
  // A run names the session that started it by its full id or its block id. A person's session
  // is indexed before a run, so an id both carry names the person's.
  const holders = new Map<string, Holder>()
  const named: Array<{ ids: ReadonlyArray<string | null | undefined>; holder: Holder }> = [
    ...model.asks.map(ask => ({ ids: [ask.session, ask.sessionId], holder: holderOf(ask) })),
    ...rows.map(({ row }) => ({ ids: [row.session, row.sessionId], holder: holderOf(row) })),
  ]
  for (const isRun of [false, true]) {
    for (const { ids, holder } of named) {
      if (holder.isRun !== isRun) continue
      for (const id of ids) if (id !== undefined && id !== null && id !== '' && !holders.has(id)) holders.set(id, holder)
    }
  }
  // A question of a run belongs to the agent of the session that started it. When no person's
  // session is found up the chain, it stays with the agent that asked.
  const ownerOf = (asker: Asker): { agent: string; isOwn: boolean } => {
    const own = holderOf(asker)
    let at = own
    for (let hop = 0; hop < MAX_HOPS && at.isRun && at.parent !== undefined; hop += 1) {
      const next = holders.get(at.parent)
      if (next === undefined) break
      at = next
    }

    return at.isRun ? own : at
  }

  // Copies under one task share a card only in the same folder and session (when session ids are
  // known, #1401). The newest stays where the first stood, and a pending question keeps an older copy
  // of itself off the older line.
  const listed = new Map<string, Array<{ list: GroupedQuestion[]; index: number }>>()
  const list = (question: GroupedQuestion, into: GroupedQuestion[]): void => {
    const note = 'note' in question.source && typeof question.source.note === 'string' ? plain(question.source.note) : ''
    const id = JSON.stringify([question.agent, question.project, question.task, plain(question.text), note, folderOf(question.source.dir ?? '')])
    const entries = listed.get(id)
    const held = entries?.find(one => {
      const current = one.list[one.index]
      return current !== undefined && sameTaskSession(current.source, question.source)
    })
    if (held === undefined) {
      const entry = { list: into, index: into.length }
      if (entries === undefined) listed.set(id, [entry])
      else entries.push(entry)
      into.push(question)
    } else if (held.list === into && question.at > (held.list[held.index]?.at ?? 0)) held.list[held.index] = question
  }
  const pending: GroupedQuestion[] = []
  const waitingOthers: GroupedQuestion[] = []
  const older: GroupedQuestion[] = []
  const sessionsOf = (item: { readonly session?: string | null; readonly sessionId?: string | null } | GroupingRetained | GroupingTurn | GroupingApproval): string[] => {
    const session = 'session' in item && typeof item.session === 'string' ? item.session : ''
    const sessionId = 'sessionId' in item && typeof item.sessionId === 'string' ? item.sessionId : ''
    return [session, sessionId].filter(one => one !== '')
  }
  // When both a question and a row name a session, only matching sessions share a card (#1401):
  // two sessions that happen to share a conversation title in the same folder keep their own rows.
  const sameTaskSession = (
    left: { readonly session?: string | null; readonly sessionId?: string | null } | GroupingRetained | GroupingTurn | GroupingApproval,
    right: { readonly session?: string | null; readonly sessionId?: string | null } | GroupingRetained | GroupingTurn | GroupingApproval,
  ): boolean => {
    const a = sessionsOf(left)
    const b = sessionsOf(right)
    return a.length === 0 || b.length === 0 || a.some(id => b.includes(id))
  }
  for (const approval of model.approvals ?? []) {
    if (approval.state === 'window') continue
    const project = approval.project ?? ''
    const task = approval.task ?? approval.title ?? ''
    const text = approval.text ?? (approval.tool ? (approval.command ? `${approval.tool}: ${approval.command}` : approval.tool) : task || approval.id)
    const key = approval.key ?? `approval:${approval.id}`
    const at = questionTime(approval.at, approval.firstObserved)
    const isOlder = isEarlierQuestion(at, now)
    const item: GroupedQuestion = {
      ...tag(ownerOf(approval), project, approval.dir, at),
      key,
      task,
      text,
      stage: isOlder ? 'older' : 'pending',
      isApproval: true,
      source: approval,
    }
    if (isOlder) older.push(item)
    else pending.push(item)
  }
  const carded = new Map<string, GroupingAsk[]>()
  const waitCarded = new Map<string, GroupingAsk[]>()
  const deferred: GroupedQuestion[] = []
  for (const ask of model.asks) {
    const at = questionTime(ask.askedAt ?? parseUpdated(ask.updated) ?? ask.at, ask.firstObserved)
    const isWait = ask.kind === 'wait'
    const isForReview = ask.isClosed === true || isEarlierQuestion(at, now)
    const isAnswerableEarlier = !isWait && !isForReview && (ask.isAnswerableEarlier === true || ask.mayBeClosed === true || ask.isUnsure === true)
    const isOlder = !isWait && (isForReview || isAnswerableEarlier)
    const item: GroupedQuestion = {
      ...tag(ownerOf(ask), ask.project, ask.dir, at),
      key: ask.key,
      task: ask.task,
      text: ask.text,
      stage: isOlder ? 'older' : 'pending',
      ...(isAnswerableEarlier ? { isAnswerableEarlier: true as const } : {}),
      ...(ask.isApproval === true ? { isApproval: true as const } : {}),
      source: ask,
    }
    if (isWait) list(item, waitingOthers)
    else if (isOlder) deferred.push(item)
    else list(item, pending)
    if (isOlder || !isWait) {
      const id = identity(ask.agent, ask.isOwn === true, ask.project, ask.task, ask.dir)
      const held = carded.get(id)
      if (held === undefined) carded.set(id, [ask])
      else held.push(ask)
    } else {
      const id = identity(ask.agent, ask.isOwn === true, ask.project, ask.task, ask.dir)
      const held = waitCarded.get(id)
      if (held === undefined) waitCarded.set(id, [ask])
      else held.push(ask)
    }
  }
  for (const turn of model.turns) {
    if (!turn.isQuestion) continue
    const at = questionTime(turn.at, turn.firstObserved)
    const isOlder = turn.isClosed === true || isEarlierQuestion(at, now)
    const item: GroupedQuestion = {
      ...tag(ownerOf(turn), turn.project, turn.dir, at),
      key: turn.key,
      task: '',
      text: turn.text,
      stage: isOlder ? 'older' : 'pending',
      source: turn,
    }
    if (isOlder) deferred.push(item)
    else list(item, pending)
  }
  for (const item of deferred) list(item, older)
  const retained = [...model.reminder.map(item => ({ item, stage: 'reminder' as const })), ...model.older.map(item => ({ item, stage: 'older' as const }))]
  for (const { item, stage } of retained) {
    list({ ...tag(ownerOf(item), item.project, item.dir, item.at, item.updated), key: item.key, task: item.task, text: item.text, stage, source: item }, older)
  }

  // A finished task is listed while it is within the week. The week's uncapped list is the source
  // when the page gives one; else it is `recent`, which the producer caps at three.
  const finished = (model.finished ?? model.recent).filter(item => {
    if (item.isRun === true) return false
    const resolved = timeOf(item.at, item.updated)
    return item.canConfirm === true || !(resolved > 0 && resolved < now - DONE_MS)
  })
  // A finished task is Done and not also Stopped, so the stopped row it came from is left out: the
  // row with its key, else the first with the same heading and title. A task takes at most one
  // row, and a row goes once.
  const taken = new Set<number>()
  for (const item of finished) {
    const found = rows.findIndex(({ row, shelf }, index) => shelf === 'stopped' && row.isRun !== true && !taken.has(index) && (item.key !== undefined ? row.key === item.key : row.project === item.project && row.title === item.title && isHers(item, row)))
    if (found !== -1) taken.add(found)
  }

  // Tasks. A helper run is not a row. Stuck is only what the caller marked.
  const tasks: GroupedTask[] = []
  const stuck: Card[] = []
  const rowKeys = new Set<string>()
  const rowIds = new Map<string, GroupingRow[]>()
  for (const { row } of rows) {
    if (row.isRun === true) continue
    const id = identity(row.agent, row.isOwn === true, row.project, row.title, row.dir)
    const held = rowIds.get(id)
    if (held === undefined) rowIds.set(id, [row])
    else held.push(row)
  }
  for (const [index, { row, shelf, isIdle }] of rows.entries()) {
    if (row.isRun === true || taken.has(index) || rowKeys.has(row.key)) continue
    rowKeys.add(row.key)
    const tagged = tag({ agent: row.agent, isOwn: row.isOwn === true }, row.project, row.dir, row.at, row.updated)
    if (row.stuck !== undefined) stuck.push({ ...tagged, type: 'stuck', key: `stuck:${row.key}`, task: row.title, reason: row.stuck.reason, source: row })
    const id = identity(row.agent, row.isOwn === true, row.project, row.title, row.dir)
    const hasCard = row.stuck !== undefined || (carded.get(id)?.some(ask => sameTaskSession(ask, row)) ?? false)
    const waitsOnOthers = !hasCard && (waitCarded.get(id)?.some(ask => sameTaskSession(ask, row)) ?? false)
    tasks.push({ ...tagged, key: row.key, title: row.title, shelf, isIdle, hasCard, ...(waitsOnOthers ? { waitsOnOthers: true as const } : {}), source: row })
  }
  // The producer gives a task that waits on the person a question and no row. It is one open task
  // however many questions it has, and its card stands for it. A helper run's question is not a task.
  const waiting = new Map<string, { ask: GroupingAsk; at: number; hasCard: boolean }>()
  for (const ask of model.asks) {
    const id = identity(ask.agent, ask.isOwn === true, ask.project, ask.task, ask.dir)
    if (ask.isRun === true || (rowIds.get(id)?.some(row => sameTaskSession(ask, row)) ?? false)) continue
    const token = ask.session || ask.sessionId || ''
    const waitId = token === '' ? id : `${id}@${token}`
    const held = waiting.get(waitId)
    const askAt = timeOf(ask.at, ask.updated)
    const asksCard = ask.kind !== 'wait'
    if (held === undefined) waiting.set(waitId, { ask, at: askAt, hasCard: asksCard })
    else {
      held.at = Math.max(held.at, askAt)
      if (asksCard) held.hasCard = true
    }
  }
  for (const [waitId, { ask, at, hasCard }] of waiting) {
    const tagged = tag({ agent: ask.agent, isOwn: ask.isOwn === true }, ask.project, ask.dir, at)
    const waitsOnOthers = !hasCard
    tasks.push({ ...tagged, key: `waiting:${waitId}`, title: ask.task, shelf: 'open', isIdle: false, hasCard, ...(waitsOnOthers ? { waitsOnOthers: true as const } : {}), source: ask })
  }
  // Two or more open rows of one project name their folders, or their pull requests, where these differ (#1893). A carded task
  // has no row, and a hand-kept one no folder.
  const together = new Map<string, Array<{ task: GroupedTask; place: string; isNumber: boolean }>>()
  for (const task of tasks) {
    if (task.shelf !== 'open' || task.hasCard || task.waitsOnOthers || task.isOwn) continue
    const { dir, prNumber } = task.source as GroupingRow
    const folder = folderName(dir ?? '')
    const isNumber = prNumber !== undefined
    const place = isNumber ? `#${prNumber}` : folder === task.repo || hasId(folder) ? '' : folder
    together.set(task.repo, [...(together.get(task.repo) ?? []), { task, place, isNumber }])
  }
  for (const rows of together.values()) {
    const names = new Set(rows.map(one => one.place))
    if (names.size < 2) continue
    // Two folders can have the same rest (`app-menu` and `menu` in `app`): then every row says the whole name.
    const isShort = new Set([...names].map(name => besideProject(rows[0]!.task.repo, name))).size === names.size
    for (const { task, place, isNumber } of rows) {
      if (place !== '') task.place = { text: isShort ? besideProject(task.repo, place) : place, whole: place, isNumber }
    }
  }
  // A finished task whose agent the model did not say is under no agent: it counts in All only.
  const repeats = new Map<string, number>()
  const usedKeys = new Set<string>()
  for (const item of finished) {
    const base = `done::${item.project}::${item.title}`
    let key = item.key
    if (key === undefined) {
      let repeat = repeats.get(base) ?? 0
      key = repeat === 0 && !usedKeys.has(base) ? base : `${base}#${Math.max(2, repeat + 1)}`
      while (usedKeys.has(key)) {
        repeat = Math.max(repeat + 1, Number(key.slice(key.lastIndexOf('#') + 1)) || 0) + 1
        key = `${base}#${repeat}`
      }
      repeats.set(base, repeat || 1)
    }
    usedKeys.add(key)
    const resolved = timeOf(item.at, item.updated)
    const tagged: Tagged =
      item.isOwn === true || item.agent !== undefined
        ? tag({ agent: item.agent ?? '', isOwn: item.isOwn === true }, item.project, item.dir, item.at, item.updated)
        : { agent: '', isOwn: false, project: item.project, repo: repoName(item.project, item.dir), at: resolved, age: ageOf(resolved) }
    tasks.push({
      ...tagged,
      key,
      title: item.title,
      shelf: 'done',
      isIdle: false,
      hasCard: false,
      source: item,
    })
  }
  const unreadable = new Set<string>()
  // An unreadable agent has a group even with no task, so the page can say so; an agent listed
  // without the mark and without a task has none.
  for (const one of model.agents ?? []) if (one.unreadable === true) unreadable.add(note(one.agent))

  const sortedTasks = newestFirst(tasks)
  const cards: Card[] = sortCards([...pending.map((question): Card => ({ ...question, type: 'question' })), ...stuck], sendable)
  const sortedWaitingOthers = oldestFirst(waitingOthers)
  const sortedOlder = oldestFirst(older)
  const bucketOf = (pick: (one: Tagged) => boolean): Bucket => {
    const here = sortedTasks.filter(pick)
    const open = here.filter(task => task.shelf === 'open')
    const stopped = here.filter(task => task.shelf === 'stopped')
    const done = here.filter(task => task.shelf === 'done')
    const asking = cards.filter(pick)
    const waitingList = sortedWaitingOthers.filter(pick)
    const back = sortedOlder.filter(pick)

    return {
      counts: { open: open.length, needs: asking.length, stopped: stopped.length, done: done.length, older: back.length },
      cards: asking,
      open: open.filter(task => !task.hasCard),
      stopped,
      done,
      older: back,
      olderLabel: olderLabelOf(back.length, s),
      waitingOthers: waitingList,
      waitingOthersLabel: waitingOthersLabelOf(waitingList.length, s),
    }
  }

  const lastOf = new Map<string, number>()
  // A task under no agent sets nobody's time.
  for (const one of [...sortedTasks, ...cards, ...sortedWaitingOthers, ...sortedOlder]) if (one.agent !== '') lastOf.set(one.agent, Math.max(lastOf.get(one.agent) ?? 0, one.at))
  const agents = [...spelled.keys()]
    .map((agent, index) => ({ agent, index, last: lastOf.get(agent) ?? 0 }))
    .sort((a, b) => b.last - a.last || a.index - b.index)
    .map(({ agent, last }): AgentGroup => ({
      ...bucketOf(one => one.agent === agent),
      agent,
      name: agentLabel(spelled.get(agent) ?? agent, s),
      icon: iconOf(agent),
      last,
      isUnreadable: unreadable.has(agent),
    }))

  // Projects are repositories: one with something open, or an unanswered question of any age.
  const projects = new Map<string, { name: string; open: number; at: number }>()
  const touch = (one: Tagged): { name: string; open: number; at: number } => {
    const held = projects.get(one.repo) ?? { name: one.repo, open: 0, at: 0 }
    held.at = Math.max(held.at, one.at)
    projects.set(one.repo, held)

    return held
  }
  for (const task of sortedTasks) if (task.shelf === 'open' && task.repo !== '') touch(task).open += 1
  for (const one of [...cards, ...sortedWaitingOthers, ...sortedOlder]) if (one.repo !== '') touch(one)

  return {
    agents,
    needs: {
      n: cards.length,
      questions: cards.filter(card => card.type === 'question').length,
      stuck: cards.filter(card => card.type === 'stuck').length,
      cards,
      older: sortedOlder,
      olderLabel: olderLabelOf(sortedOlder.length, s),
      waitingOthers: sortedWaitingOthers,
      waitingOthersLabel: waitingOthersLabelOf(sortedWaitingOthers.length, s),
    },
    // Rows that wait on the person are on the Needs you list, and a hand-kept task is not an agent at work.
    // A working row with a doing step remains counted past 30 minutes, up to two quiet hours.
    // A row whose only step is a hook's placeholder waits for its next instruction: it is not at
    // work, whether the agent is idle or was closed without saying so (#1051). The same holds when
    // the only other steps are closed, such as a question the hook marked answered (#1067).
    // A waiting session whose question was hidden stays waiting on the agent, out of Working now (#1206).
    working: sortedTasks.filter(task => {
      if (task.shelf !== 'open' || task.hasCard || task.waitsOnOthers || task.isOwn) return false
      const source = task.source
      if (typeof source === 'object' && source !== null) {
        if ('kind' in source && source.kind === 'wait') return false
        if ('auto' in source && source.auto === 'waiting') return false
        if ('status' in source && source.status === s.answeredWaiting) return false
      }
      const steps = typeof source === 'object' && source !== null && 'steps' in source && Array.isArray(source.steps) ? source.steps : []
      if (steps.some(step => isLifecycleStep(step.text)) && steps.every(step => isLifecycleStep(step.text) || step.status === 'done' || step.status === 'cancelled')) return false
      const isDoing = isWorkingTask(steps, task.at, now)
      return isDoing
    }),
    unsure: sortedTasks.filter(task => {
      const source = task.source
      return typeof source === 'object' && source !== null && 'rowState' in source && source.rowState === 'unsure'
    }),
    quiet: quietOf(cards, sortedTasks, now),
    all: { ...bucketOf(() => true), isHidden: agents.length < 2 },
    projects: newestFirst([...projects.values()]).map(({ name, open }) => ({ name, open })),
  }
}
