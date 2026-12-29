import type { CutBlock, ProgressAuto, ProgressMirror, ProgressProject, ProgressStepStatus, ProgressTask, QuestionLedger, QuestionProofs, QuestionRecord, QuestionSource } from '../types'
import type { PendingTurn } from './board'
import type { AgentTurn } from './inbox'
import { cutOffTest, matchesSpan, scanBlocks, shortId, stepWords } from './blocks'
import { questionToken, refusesList, waitsOnYou } from './mirror'
import { guessBinding, offersList } from './ask'
import { splitStepText } from './step-words'
import { validOptions } from './parse'
import { withoutProcessIdentity } from './session-liveness'
import { sha256 } from './sha256'
import type { TaskRef } from './view'

export type { QuestionLedger, QuestionProofs, QuestionRecord } from '../types'

// Accepted continuation evidence retains its binding and clock without conversation text.
export type QuestionAnswerEvidence = Pick<AgentTurn, 'agent' | 'id'> & { session?: string; event: 'prompt' | 'turn'; at: number }

export const emptyQuestions = (): QuestionLedger => ({ version: 1, next: 1, records: [], legacy: {} })
export const questionsPath = (path: string): string => `${path.replace(/\.md$/i, '')}-questions.json`
// Two adjacent whitespace characters, or one that is not a plain space.
const NEEDS_COLLAPSE = /\s\s|[^\S ]/

export const questionWords = (text: string): string => {
  const trimmed = text.trim()
  // Collapsing whitespace changes the text only when a run holds two spaces or a
  // whitespace character other than a plain space; a trimmed text with neither
  // keeps every single space as it is, so the replace below would be the identity.
  return NEEDS_COLLAPSE.test(trimmed) ? trimmed.replace(/\s+/g, ' ') : trimmed
}
export const questionScope = (project: string, agent: string, session: string): string => JSON.stringify([project, agent || 'claude', session])

// Keys for internal maps only: each part is length-prefixed, so the key is unambiguous
// without quoting or escaping, and cheaper to build than JSON.stringify. A part list
// parses back uniquely from the left (read the length, take that many characters), so
// no two lists share a key. Never use these for anything shown, stored, or compared
// outside the map that owns it — scopes, slots, hashes and ledger text keep their JSON
// forms, and a part here must always be a string.
export const partsKey2 = (a: string, b: string): string => `${a.length}:${a}${b.length}:${b}`
export const partsKey3 = (a: string, b: string, c: string): string => `${a.length}:${a}${b.length}:${b}${c.length}:${c}`
type QuestionOwner = Pick<ProgressAuto, 'session' | 'agent' | 'resume'>
type QuestionScopeOf = (project: string, agent: string, session: string, resume?: string | null) => string
const canonicalOf = (auto: QuestionOwner): string | null => auto.resume ?? (auto.session.length > 8 ? auto.session : null)
const mirrorOwner = (mine: ProgressMirror): QuestionOwner => ({ session: shortId(mine.sessionId), agent: mine.agent || 'claude', resume: mine.resume ?? (mine.sessionId.length > 8 ? mine.sessionId : null) })
const inboxSession = (source: QuestionSource): string | undefined => {
  const data = parsedJson(source.data)
  return data !== null && typeof data === 'object' && 'session' in data && typeof data.session === 'string' ? data.session : undefined
}
const sourceOwner = (source: QuestionSource): QuestionOwner | null => {
  if (source.kind === 'block') {
    const auto = sourceSnapshot(source.data)?.auto ?? null
    return auto?.isRun === true ? null : auto
  }
  if (source.kind === 'inbox') {
    const session = inboxSession(source)
    return { session: source.session, agent: source.agent, resume: session !== undefined && session.length > 8 ? session : null }
  }
  const data = source.kind === 'own' ? parsedJson(source.data) : null
  if (data === null || typeof data !== 'object' || !('sessionId' in data) || typeof data.sessionId !== 'string') return null
  return { session: source.session, agent: source.agent, resume: 'resume' in data && typeof data.resume === 'string' ? data.resume : data.sessionId.length > 8 ? data.sessionId : null }
}

// A record's id binds its scope, so a saved record never changes scope. The alias stays with the
// owners that already saved records under it; another owner sharing it uses its canonical id, and
// so does each owner when two meet with nothing saved. An owner with a record under its canonical
// id stays there after a peer leaves. Project-heading migration is unchanged (#602).
const scopeTables = (projects: readonly ProgressProject[], mine: ProgressMirror | null, ledger?: QuestionLedger): { scopeOf: QuestionScopeOf; inboxScopeOf: QuestionScopeOf; owners: ReadonlyMap<string, ReadonlySet<string>> } => {
  const owners = new Map<string, Set<string>>()
  const holders = new Map<string, Set<string>>()
  const titled = new Map<string, Set<string>>()
  const saved = new Set<string>()
  const inboxSaved = new Set<string>()
  const note = (map: Map<string, Set<string>>, key: string, id: string): void => {
    const ids = map.get(key) ?? new Set<string>()
    ids.add(id)
    map.set(key, ids)
  }
  const add = (project: string, auto: QuestionOwner, title?: string): void => {
    const canonical = canonicalOf(auto)
    if (canonical === null) return
    const scope = questionScope(project, auto.agent, auto.session)
    note(owners, scope, canonical)
    if (title !== undefined) note(titled, partsKey2(scope, title), canonical)
  }
  for (const project of projects) for (const task of project.tasks) if (task.auto !== null && task.auto.isRun !== true) add(project.name, task.auto, task.title)
  const inBlocks = new Map([...owners].map(([scope, ids]) => [scope, new Set(ids)]))
  if (mine !== null && mine.isRun !== true) add(mine.project, mirrorOwner(mine), mine.title)
  // A source's owner is worked out once per distinct data string within this call: several
  // records of one block carry the same data, and parsing it again for each would repeat
  // the same answer. The data strings are never changed during the call, so the memo
  // stays correct, and it lives only for this call — nothing is shared between calls.
  const ownerByData = new Map<string, QuestionOwner | null>()
  const ownerOf = (source: QuestionSource): QuestionOwner | null => {
    const held = ownerByData.get(source.data)
    if (held !== undefined) return held
    const auto = sourceOwner(source)
    ownerByData.set(source.data, auto)
    return auto
  }
  for (const record of ledger?.records ?? []) {
    const source = record.source
    if (source === undefined || source.kind === 'inbox') continue
    const auto = ownerOf(source)
    if (auto === null) {
      // An own copy saved before it held the session id is known only by its alias and title.
      const ids = source.kind === 'own' ? titled.get(partsKey2(record.scope, source.task)) : undefined
      const only = ids?.size === 1 ? [...ids][0] : undefined
      if (only !== undefined) note(holders, record.scope, only)
      continue
    }
    add(source.project, auto)
    const canonical = canonicalOf(auto)
    if (canonical === null) continue
    if (record.scope === questionScope(source.project, auto.agent, auto.session)) note(holders, record.scope, canonical)
    else if (record.scope === questionScope(source.project, auto.agent, canonical)) saved.add(record.scope)
  }
  // An inbox ask's block keeps the alias only while no other question has it: moving a peer that
  // already holds it would take that peer's rows off their records. One pass collects both the
  // taken scopes and the inbox candidates, so the records are not scanned twice.
  const taken = new Set<string>()
  const inboxCandidates: QuestionRecord[] = []
  for (const record of ledger?.records ?? []) {
    const source = record.source
    if (source === undefined) continue
    if (source.kind !== 'inbox') taken.add(record.scope)
    else inboxCandidates.push(record)
  }
  const asks: { scope: string; session: string }[] = []
  for (const record of inboxCandidates) {
    const source = record.source
    if (source?.kind !== 'inbox') continue
    const session = inboxSession(source)
    if (session === undefined || session.length <= 8) continue
    const shortScope = questionScope(source.project, source.agent, source.session)
    const fullScope = questionScope(source.project, source.agent, session)
    if (record.scope === fullScope) {
      inboxSaved.add(fullScope)
      if (!holders.get(shortScope)?.has(session)) saved.add(fullScope)
      if (!taken.has(shortScope)) note(owners, shortScope, session)
    } else if (!taken.has(record.scope)) {
      asks.push({ scope: record.scope, session })
    }
  }
  // An asker whose block is here comes first: one resolved and gone must not keep it from its block.
  for (const { scope, session } of [...asks.filter(ask => inBlocks.get(ask.scope)?.has(ask.session)), ...asks]) {
    const held = holders.get(scope)
    if (held === undefined || held.has(session)) note(holders, scope, session)
  }
  return {
    owners,
    inboxScopeOf: (project: string, agent: string, id: string, session?: string | null): string => {
      const short = questionScope(project, agent, id)
      if (session == null || session.length <= 8) return short
      const full = questionScope(project, agent, session)
      if (inboxSaved.has(full)) return full
      const held = holders.get(short)
      if (held !== undefined && held.size === 1 && held.has(session)) return short
      return full
    },
    // The same scope is asked for again and again within one view (once per task here, once
    // per task in the view), so it is worked out once per call rather than once per ask (#192).
    // The tables above are fixed by the time this closure runs, so the memo stays correct.
    // The key is internal only: length-prefixed parts keep it unambiguous without quoting,
    // and no resume is marked apart from an empty resume, which resolves differently.
    scopeOf: ((): QuestionScopeOf => {
      const memo = new Map<string, string>()
      return (project: string, agent: string, session: string, resume?: string | null): string => {
        const key = resume == null
          ? `${project.length}:${project}${agent.length}:${agent}${session.length}:${session}~`
          : `${project.length}:${project}${agent.length}:${agent}${session.length}:${session}${resume.length}:${resume}`
        const held = memo.get(key)
        if (held !== undefined) return held
        const scope = questionScope(project, agent, session)
        let resolved = scope
        if (resume != null) {
          const own = questionScope(project, agent, resume)
          if (saved.has(own)) resolved = own
          else {
            const holdersForScope = holders.get(scope)
            if (holdersForScope !== undefined) resolved = holdersForScope.has(resume) ? scope : own
            else if ((owners.get(scope)?.size ?? 0) > 1) resolved = own
          }
        }
        memo.set(key, resolved)
        return resolved
      }
    })(),
  }
}
export const questionScopeResolvers = (projects: readonly ProgressProject[], mine: ProgressMirror | null, ledger?: QuestionLedger): { scopeOf: QuestionScopeOf; inboxScopeOf: QuestionScopeOf } => {
  const { scopeOf, inboxScopeOf } = scopeTables(projects, mine, ledger)
  return { scopeOf, inboxScopeOf }
}
export const questionScopes = (projects: readonly ProgressProject[], mine: ProgressMirror | null, ledger?: QuestionLedger): QuestionScopeOf => scopeTables(projects, mine, ledger).scopeOf
export const isFrozenQuestion = (record: QuestionRecord, frozen: ReadonlySet<string>): boolean => {
  // With nothing frozen, neither half can match, so the scope string is never built.
  if (frozen.size === 0) return false
  return frozen.has(record.scope) || record.source !== undefined && frozen.has(questionScope(record.source.project, record.source.agent, record.source.session))
}
export const questionSlot = (scope: string, index: number | string): string => JSON.stringify([scope, index])
export const pendingQuestionSlot = (scope: string, text: string): string => questionSlot(scope, `inbox:${questionWords(text)}`)
export const migrationKey = (legacy: string): string => `question-migrated:${sha256(legacy)}`
// A board read halfway through a write ends in a block with no end marker. One cut off in the
// middle of the file is not being written, so it does not hold the questions back (`cutOffTest`).
export const isQuestionSnapshot = (text: string, isSettled = false): boolean => {
  const lines = text.split(/\r?\n/)
  const isCutOff = cutOffTest(lines, isSettled)

  return scanBlocks(lines).every(span => span.isClosed || isCutOff(span))
}
// The question scopes of blocks cut off in the middle of the file. What a write left half done is
// neither read as questions nor taken as their removal or answer: their records stay as they were
// until the block has its end marker again, so a question cut out of it is not asked anew.
// A block cut right after its marker has no parsed task, so its scope comes from the cut span.
export const cutOffScopes = (projects: readonly ProgressProject[], cut: readonly CutBlock[]): Set<string> => {
  const sessions = new Set(cut.map(one => one.session))

  return new Set([
    ...cut.map(one => questionScope(one.project, one.agent.toLowerCase(), one.session)),
    ...projects.flatMap(project => project.tasks.flatMap(task => task.auto !== null && sessions.has(task.auto.session) ? [questionScope(project.name, task.auto.agent, task.auto.session)] : [])),
  ])
}
// A question's copy of its block or hand-kept task: the marker fields and each step's mark, which
// are all its readers need. The whole task held every step's words and line once per waiting
// step, so a real board's ledger grew past the host's 4 MiB write limit, and every edit above a
// block wrote a new copy of each of its questions (#419). The process identity is stripped
// (finding 5): the pid, start time and host belong only in the progress file itself (PM Q3),
// never in the ledger — a record written before this change still carries them until its next
// observation refreshes its source.
export const sourceData = (task: ProgressTask): string => {
  const counts = new Map<string, number>()
  const indexed = task.steps.map(step => {
    const words = questionWords(step.text)
    const occurrence = (counts.get(words) ?? 0) + 1
    counts.set(words, occurrence)
    return { step, hash: sha256(words).slice(0, 8), words, occurrence }
  })
  const stepOptions = Object.fromEntries(indexed.flatMap(({ step, hash, words, occurrence }) =>
    // Kept whole or as the empty list of a refused line, never a part of a list.
    step.status === 'waiting' && step.options !== undefined
      ? [[(counts.get(words) ?? 0) > 1 ? `${hash}:${occurrence}` : hash, validOptions(step.options) ?? []]]
      : []
  ))
  return JSON.stringify({ auto: task.auto === null ? null : withoutProcessIdentity(task.auto), steps: task.steps.map(step => step.status), ...(Object.keys(stepOptions).length === 0 ? {} : { stepOptions }) })
}

export const sourceOptions = (source: QuestionSource, occurrence?: number): string[] | undefined => {
  const parsed = parsedJson(source.data)
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const record = parsed as Record<string, unknown>
  const hash = sha256(questionWords(source.text)).slice(0, 8)
  const raw = source.kind === 'own'
    ? record.options
    : source.kind === 'inbox'
      ? undefined
      : record.stepOptions !== null && typeof record.stepOptions === 'object' && !Array.isArray(record.stepOptions)
        ? occurrence !== undefined
          ? (record.stepOptions as Record<string, unknown>)[`${hash}:${occurrence}`] ?? (record.stepOptions as Record<string, unknown>)[hash]
          : (record.stepOptions as Record<string, unknown>)[hash]
        : undefined
  if (raw === undefined) return undefined
  // Present but not a list (the copy is a file anyone can edit): refused, not "none given".
  if (!Array.isArray(raw)) return []
  // The copy is a file anyone can edit: the list is read whole or refused whole, as when it was kept.
  return raw.every((one): one is string => typeof one === 'string') ? validOptions(raw) ?? [] : []
}

type SourceSnapshot = { auto: ProgressAuto | null; steps: ProgressStepStatus[] }
const parsedJson = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}
// The whole-task form an old copy holds: an object with the task's title.
const isWholeTask = (value: unknown): boolean => value !== null && typeof value === 'object' && !Array.isArray(value) && 'title' in value
const snapshotOf = (saved: unknown): SourceSnapshot | null => {
  if (saved === null || typeof saved !== 'object' || Array.isArray(saved)) return null
  const value = saved as Record<string, unknown>
  if (!Array.isArray(value.steps)) return null
  const steps: unknown[] = isWholeTask(value) ? value.steps.map(step => step !== null && typeof step === 'object' && !Array.isArray(step) ? (step as Record<string, unknown>).status : null) : value.steps
  if (steps.some(status => typeof status !== 'string' || !['done', 'doing', 'todo', 'waiting', 'running', 'blocked', 'cancelled'].includes(status))) return null
  if (value.auto !== null) {
    if (typeof value.auto !== 'object' || Array.isArray(value.auto)) return null
    const auto = value.auto as Record<string, unknown>
    if (typeof auto.session !== 'string' || typeof auto.agent !== 'string' || !['working', 'waiting', 'done', 'ended'].includes(auto.state as string) || typeof auto.updated !== 'number' || !Number.isFinite(auto.updated)) return null
    if ((auto.resume !== null && typeof auto.resume !== 'string') || (auto.dir !== null && typeof auto.dir !== 'string') || (auto.pr !== null && (typeof auto.pr !== 'number' || !Number.isFinite(auto.pr))) || (auto.ci !== null && !['none', 'pending', 'pass', 'fail'].includes(auto.ci as string))) return null
  }
  return { auto: value.auto as ProgressAuto | null, steps: steps as ProgressStepStatus[] }
}

// The marker fields and step marks a copy holds, in either form: this one, or the whole task a
// copy written before 0.24.0 holds. Null for any other shape, so a broken file never throws in a reader.
export const sourceSnapshot = (data: string): SourceSnapshot | null => snapshotOf(parsedJson(data))

// An old whole-task copy of a block or hand-kept task reads as the copy this version writes, so
// it compares equal to the live block, and the copies of one block at different lines are one.
// Other shapes stay as they are; an own or inbox copy is small, and its exact text is read back.
const normalizeSource = (source: QuestionSource): QuestionSource => {
  if (source.kind !== 'block' && source.kind !== 'manual') return source
  const parsed = parsedJson(source.data)
  return isWholeTask(parsed) && snapshotOf(parsed) !== null ? { ...source, data: sourceData(parsed as unknown as ProgressTask) } : source
}

// The tasks a row's reference names. Peers that share a short id are told apart as `takeTask` tells
// them apart, by title and then line; a twin of the same session stays beside it, so it names neither.
export const refTasks = (projects: readonly ProgressProject[], ref: TaskRef): ProgressTask[] => {
  const same = projects.filter(project => project.name === ref.project).flatMap(project => project.tasks).filter(task => ref.session === null ? task.title === ref.title : task.auto?.session === ref.session)
  if (ref.session === null || same.length < 2) return same
  const titled = same.filter(task => task.title === ref.title)
  const named = titled.find(task => task.line === ref.line) ?? (titled.length === 1 ? titled[0] : undefined)
  return named === undefined ? same : same.filter(task => task.auto?.agent === named.auto?.agent && task.auto?.resume === named.auto?.resume)
}

export const archiveQuestionsKept = (projects: readonly ProgressProject[], ref: TaskRef, ledger: QuestionLedger): boolean => {
  const tasks = refTasks(projects, ref)
  if (tasks.length !== 1) return false
  const task = tasks[0]
  if (task === undefined) return false
  // The polls drop a step whose token another step repeats, so a waiting step with a repeated
  // token has no live identity, and an old copy of it cannot justify archiving the block.
  const tokens = task.steps.map(step => step.questionToken ?? '').filter(token => token !== '')
  if (task.steps.some(step => step.status === 'waiting' && (step.questionToken ?? '') !== '' && tokens.filter(token => token === step.questionToken).length > 1)) return false
  const scope = questionScopes(projects, null, ledger)(ref.project, task.auto?.agent ?? 'manual', task.auto?.session ?? task.title, task.auto?.resume)
  // The copy no longer holds the title, so the record is tied to this task by its title and
  // session; two hand-kept tasks that ask the same have the same marks.
  return task.steps.filter(step => step.status === 'waiting').every(step => ledger.records.some(record => record.isUnresolved
    ? isAskedBy(record, ref, task) && record.source?.text === step.text && record.source.data === sourceData(task) && (record.producer ?? '') === (step.questionToken ?? '')
    : record.resolvedAt !== undefined && record.source !== undefined && record.scope === scope && record.words === questionWords(step.text) && (record.producer ?? '') === (step.questionToken ?? '') && !ledger.records.some(other => other.isUnresolved && other.scope === scope && other.words === questionWords(step.text))))
}
// The questions of one block in the ledger: its project and title and, for an agent's block, its
// session, so a block of another session with the same title is not taken for it. A hand-kept
// task has no session, so only a hand-kept task's questions match it, not an agent block's (#174).
// `task`, the block the reference picked, keeps out a peer with the same alias and title. A copy
// that holds no full id is judged by its alias alone.
export const isAskedBy = (record: QuestionRecord, ref: TaskRef, task?: ProgressTask): boolean => {
  if (record.source?.project !== ref.project || record.source.task !== ref.title || (ref.session === null ? record.source.kind !== 'manual' : record.source.session !== ref.session)) return false
  const owner = sourceOwner(record.source)
  const picked = task?.auto ?? null
  if (owner === null || picked === null) return true
  if ((owner.agent || 'claude').toLowerCase() !== (picked.agent || 'claude').toLowerCase()) return false
  const asker = canonicalOf(owner)
  const named = canonicalOf(picked)
  return asker === null || named === null || asker === named
}
// A turn or an answer names its full session, and a source copy with no full id, or a turn saved
// before it held one, is judged by its alias alone.
const isOwnerOf = (source: QuestionSource, session: string | undefined): boolean => {
  const owner = session === undefined ? null : sourceOwner(source)
  const canonical = owner === null ? null : canonicalOf(owner)
  return canonical === null || canonical === session
}
// The token of the asking a board answer names, for a session that holds the record: the record's producer, when its
// scope is this session's full-id scope, or its short-id scope with a source that names this session's full id (own
// or block form). Only the scope, the producer and the full id the source names are read: the first two never change
// once written, and a later pass can rewrite the source (a peer's pass turns own form into block form). Whether the
// question still waits is the mirror's to say. A full id is compared whole, since two
// sessions can share their first eight characters, and a record with no producer names no asking (#2015).
export const answeredToken = (ledger: QuestionLedger, id: string, mine: ProgressMirror): string | null => {
  const record = ledger.records.find(one => one.id === id)
  const producer = record?.producer ?? ''
  if (record === undefined || producer === '') return null
  const owner = mirrorOwner(mine)
  const me = canonicalOf(owner)
  if (me === null) return record.scope === questionScope(mine.project, owner.agent, owner.session) ? producer : null
  if (record.scope === questionScope(mine.project, owner.agent, me)) return producer
  if (record.scope !== questionScope(mine.project, owner.agent, owner.session) || record.source === undefined || record.source.kind === 'inbox') return null
  const from = sourceOwner(record.source)
  return from !== null && canonicalOf(from) === me ? producer : null
}

export const inboxQuestionOrigin = (source: QuestionSource): { session: string; at: number } | null => {
  if (source.kind !== 'inbox') return null
  const data = parsedJson(source.data)
  if (data === null || typeof data !== 'object' || !('session' in data) || typeof data.session !== 'string' || data.session === '') return null
  const at = 'sourceAt' in data ? data.sourceAt : 'at' in data ? data.at : undefined
  return typeof at === 'number' && Number.isFinite(at) && at > 0 ? { session: data.session, at } : null
}

// A turn block's question reads as both its whole "label — question" line and the question after
// the separator, while an agent block or inbox ask carries the question words alone (#463, #1829).
export const askWords = (text: string, note: string, isNoteAsked = false): string[] => {
  const whole = questionWords(note === '' ? text : `${text} — ${note}`)
  const asked = isNoteAsked && note !== '' ? questionWords(note) : whole
  return asked === whole ? [whole] : [whole, asked]
}

export const recordWords = (record: QuestionRecord): string[] => {
  const text = record.source?.text ?? ''
  const at = text.indexOf(' — ')
  const isTurns = record.source?.kind === 'block' && sourceSnapshot(record.source.data)?.auto?.source === 'turns'
  return at < 0 || !isTurns ? [record.words] : [record.words, ...askWords(text.slice(0, at).trim(), text.slice(at + 3).trim(), true).slice(1)]
}

export const isClosedInboxQuestion = (source: QuestionSource): boolean => {
  if (source.kind !== 'inbox') return false
  const data = parsedJson(source.data)
  return data !== null && typeof data === 'object' && 'isClosed' in data && data.isClosed === true
}
// An inbox ask has no task title, so the block its session writes later is known by the full id alone.
const isSameAsker = (source: QuestionSource | undefined, row: QuestionSource): boolean => {
  if (source?.kind !== 'inbox') return false
  const owner = sourceOwner(row)
  return owner !== null && inboxSession(source) === canonicalOf(owner)
}
// An answer closes only the inbox ask of the session that gave it, not a same-prefix peer's.
// Cursor and Grok emit an empty stop for the asking turn. Only a later text-bearing
// response proves continuation, even if the session moved folders. A prompt alone
// only changes what the board shows while it waits for that response.
export const isContinuationTurn = (turn: AgentTurn | QuestionAnswerEvidence): turn is QuestionAnswerEvidence =>
  turn.event === 'turn' && (!('answer' in turn) || turn.answer.trim() !== '')
  && turn.at !== undefined
  && Number.isFinite(turn.at)

export const isAnsweredBy = (record: QuestionRecord, turn: QuestionAnswerEvidence): boolean => {
  if (record.source?.kind !== 'inbox' || record.source.agent !== turn.agent || record.source.session !== turn.id) return false
  const asker = inboxSession(record.source)
  return asker === undefined || turn.session === undefined || asker === turn.session
}
// Whether the ledger holds this turn's own ask, which a same-prefix peer's block may have paired
// under its full id. An earlier ask of the same words by the same session is not a record of it.
export const isTurnRecorded = (ledger: QuestionLedger, turn: PendingTurn): boolean => {
  if (!turn.isQuestion || turn.id === undefined) return true
  const scope = turn.session !== undefined && turn.session.length > 8 ? questionScope(turn.project, turn.agent, turn.session) : questionScope(turn.project, turn.agent, turn.id)
  const json = JSON.stringify(turn)
  const revisions = turn.sourceRevisions ?? []
  return ledger.records.some(record => (record.scope === scope || (record.source?.project === turn.project && record.source.session === turn.id && (record.source.agent || 'claude') === (turn.agent || 'claude') && isOwnerOf(record.source, turn.session))) && record.words === questionWords(turn.text) && (record.producerSources?.includes(json) || revisions.length > 0 && revisions.every(revision => record.producerRevisions?.includes(revision))))
}
export const isPendingAnsweredByBlock = (projects: readonly ProgressProject[], turn: PendingTurn): boolean => {
  if (turn.id === undefined) return false
  const agent = turn.agent || 'claude'
  const words = questionWords(turn.text)
  const hasFull = turn.session !== undefined && turn.session.length > 8
  const matching = projects
    .filter(project => project.name === turn.project)
    .flatMap(project => project.tasks)
    .filter(task => task.auto !== null && task.auto.session === turn.id && (task.auto.agent || 'claude') === agent)
  const tasks = hasFull
    ? matching.filter(task => {
        const owner = canonicalOf(task.auto!)
        return owner === null || owner === turn.session
      })
    : (() => {
        const ids = new Set(matching.map(task => canonicalOf(task.auto!)).filter((id): id is string => id !== null))
        return ids.size > 1 ? [] : matching
      })()
  const steps = tasks.flatMap(task => task.steps).filter(step => questionWords(step.text) === words || questionWords(step.text).endsWith(` — ${words}`))
  return steps.length > 0 && !steps.some(step => step.status === 'waiting')
}
export const questionProofPath = (path: string, kind: keyof QuestionProofs, hash: string): string => `${path.replace(/\.md$/i, '')}-questions-${kind}-${hash}.json`
export const questionProofOf = (path: string, name: string): { kind: keyof QuestionProofs; hash: string } | null => {
  const prefix = `${path.replace(/\\/g, '/').split('/').at(-1)?.replace(/\.md$/i, '')}-questions-`
  if (!name.startsWith(prefix)) return null
  const match = /^(retired|consumed)-([a-f0-9]{64})\.json$/.exec(name.slice(prefix.length))
  return match === null ? null : { kind: match[1] as keyof QuestionProofs, hash: match[2] ?? '' }
}
export const questionProofJson = (kind: keyof QuestionProofs, hash: string): string => `${JSON.stringify({ version: 1, kind, hash })}\n`
export const isQuestionProof = (text: string, kind: keyof QuestionProofs, hash: string): boolean => text === questionProofJson(kind, hash)

export const isTornLedger = (text: string): boolean => {
  if (text.includes('\0')) return true
  if (text.trim() === '') return false
  try {
    JSON.parse(text)
    return false
  } catch {
    return true
  }
}

// Invalid data stays on disk: unlike an acknowledgement, a lost identity could attach an old
// hide to a renewed question. A caller must preserve its last good record and refuse writes.
export const parseQuestions = (text: string, isMissing = false): QuestionLedger | null => {
  if (text.trim() === '') return isMissing ? emptyQuestions() : null
  try {
    const data = JSON.parse(text) as QuestionLedger
    if (data.version !== 1 || !Number.isSafeInteger(data.next) || data.next < 1 || !Array.isArray(data.records) || data.legacy === null || typeof data.legacy !== 'object' || Array.isArray(data.legacy)) return null
    const ids = new Set<string>()
    for (const row of data.records) {
      if (row === null || typeof row !== 'object' || !/^question:[a-f0-9]{64}:\d+$/.test(row.id) || ids.has(row.id) || typeof row.scope !== 'string' || typeof row.words !== 'string' || typeof row.incarnation !== 'string' || !Number.isSafeInteger(row.occurrence) || row.occurrence < 1 || !Number.isSafeInteger(row.copies) || row.copies < row.occurrence || typeof row.isWaiting !== 'boolean' || typeof row.isPresent !== 'boolean' || !Number.isFinite(row.firstObserved) || row.firstObserved < 0 || Number(row.id.slice(row.id.lastIndexOf(':') + 1)) >= data.next) return null
      if (row.id.split(':')[1] !== sha256(JSON.stringify([row.scope, row.words, row.occurrence, row.copies, row.incarnation]))) return null
      if (row.producer !== undefined && typeof row.producer !== 'string') return null
      if (row.isUnresolved !== undefined && typeof row.isUnresolved !== 'boolean') return null
      if (row.resolvedAt !== undefined && (!Number.isFinite(row.resolvedAt) || row.resolvedAt < 0)) return null
      if (row.isArchived !== undefined && typeof row.isArchived !== 'boolean') return null
      if (row.isDone !== undefined && typeof row.isDone !== 'boolean') return null
      if (row.producerRevisions !== undefined && (!Array.isArray(row.producerRevisions) || row.producerRevisions.some(revision => typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)))) return null
      if (row.producerSources !== undefined && (!Array.isArray(row.producerSources) || row.producerSources.some(source => typeof source !== 'string'))) return null
      if (row.options !== undefined && (!Array.isArray(row.options) || row.options.some(option => typeof option !== 'string'))) return null
      // A guessed binding is derived afresh on every pass, so one a hand edit broke is dropped
      // rather than rejecting the whole ledger for it.
      if (row.guessed !== undefined && (row.guessed === null || typeof row.guessed !== 'object' || typeof row.guessed.producer !== 'string' || typeof row.guessed.subject !== 'string' || typeof row.guessed.note !== 'string' || !Array.isArray(row.guessed.options) || row.guessed.options.some(option => typeof option !== 'string'))) delete row.guessed
      if (row.source !== undefined && (row.source === null || typeof row.source !== 'object' || !['block', 'own', 'manual', 'inbox'].includes(row.source.kind) || ['project', 'task', 'context', 'text', 'agent', 'session', 'data'].some(key => typeof (row.source as unknown as Record<string, unknown>)[key] !== 'string'))) return null
      if (row.source !== undefined) row.source = normalizeSource(row.source)
      ids.add(row.id)
    }
    if (Object.values(data.legacy).some(id => typeof id !== 'string' || (id !== '' && !ids.has(id)))) return null
    return data
  } catch {
    return null
  }
}

export const questionsJson = (ledger: QuestionLedger): string => `${JSON.stringify(ledger, null, 2)}\n`
// Standalone polls rewrite this machine index often; indentation need not be allocated or read back.
export const compactQuestionsJson = (ledger: QuestionLedger): string => `${JSON.stringify(ledger)}\n`

// A resolution is permanent for this incarnation, while its source stays available.
export const resolveQuestion = (ledger: QuestionLedger, id: string, now: number): QuestionLedger => ({
  ...ledger,
  records: ledger.records.map(record => record.id === id && record.isUnresolved
    ? { ...record, isUnresolved: false, isWaiting: false, isPresent: false, resolvedAt: now }
    : record),
})

// The resolved copies of a removed run's open questions (#511): a tidy takes a verified run's block
// without keeping its questions, so each record the block asked closes with it. Only the block
// `ref` names counts, so another session's record with the same words stays open.
export const runQuestionsClosed = (ledger: QuestionLedger, ref: TaskRef, task: ProgressTask | undefined, now: number): QuestionRecord[] => {
  const ids = new Set(ledger.records.filter(record => record.isUnresolved && isAskedBy(record, ref, task)).map(record => record.id))
  return [...ids].flatMap(id => resolveQuestion(ledger, id, now).records.filter(record => record.id === id))
}

export type QuestionCapture = { version: 1; disposition: 'unresolved' | 'resolved' | 'archived'; record: QuestionRecord }
export const captureJson = (record: QuestionRecord, disposition: QuestionCapture['disposition']): string => `${JSON.stringify({ version: 1, disposition, record })}\n`
export const capturePath = (path: string, hash: string): string => `${path.replace(/\.md$/i, '')}-questions-source-${hash}.json`
export const captureHashOf = (path: string, name: string): string | null => {
  const prefix = `${path.replace(/\\/g, '/').split('/').at(-1)?.replace(/\.md$/i, '')}-questions-source-`
  return name.startsWith(prefix) && /^[a-f0-9]{64}\.json$/.test(name.slice(prefix.length)) ? name.slice(prefix.length, -5) : null
}
export const parseCapture = (text: string, hash: string): QuestionCapture | null => {
  if (sha256(text) !== hash) return null
  try {
    const value = JSON.parse(text) as QuestionCapture
    if (value.version !== 1 || !['unresolved', 'resolved', 'archived'].includes(value.disposition) || value.record?.source === undefined) return null
    const next = Number(value.record.id.slice(value.record.id.lastIndexOf(':') + 1)) + 1
    const parsed = parseQuestions(JSON.stringify({ version: 1, next, records: [value.record], legacy: {} }))
    const record = parsed?.records[0]
    return record === undefined ? null : { ...value, record }
  } catch {
    return null
  }
}

// Captures add missing evidence; a terminal receipt applies only to its exact incarnation.
// A stale mutable index cannot erase an immutable source or reverse its resolution receipt.
export const withCaptures = (ledger: QuestionLedger, captures: readonly QuestionCapture[]): QuestionLedger => {
  const records = ledger.records.map(record => ({ ...record }))
  // Each id to its first record, which a search of the list would find; a board holds thousands (#416).
  const byId = new Map<string, QuestionRecord>()
  for (const record of records) if (!byId.has(record.id)) byId.set(record.id, record)
  for (const capture of captures) {
    const previous = byId.get(capture.record.id)
    if (previous === undefined) {
      const record = { ...capture.record }
      records.push(record)
      byId.set(record.id, record)
    } else {
      if (previous.source === undefined) {
        previous.source = capture.record.source
        if (capture.record.options !== undefined) previous.options = capture.record.options
      }
      if (capture.record.producerRevisions !== undefined) previous.producerRevisions = [...new Set([...(previous.producerRevisions ?? []), ...capture.record.producerRevisions])]
      if (capture.record.producerSources !== undefined) previous.producerSources = [...new Set([...(previous.producerSources ?? []), ...capture.record.producerSources])]
    }
  }
  for (const capture of captures) {
    const record = byId.get(capture.record.id)
    if (record === undefined) continue
    if (capture.disposition === 'archived') record.isArchived = true
    if (capture.disposition === 'resolved') {
      if (capture.record.resolvedAt !== undefined) record.resolvedAt = capture.record.resolvedAt
      if (capture.record.isDone !== undefined) record.isDone = capture.record.isDone
      record.isUnresolved = false
      record.isWaiting = false
      record.isPresent = false
    }
  }
  return { ...ledger, next: records.reduce((next, record) => Math.max(next, Number(record.id.slice(record.id.lastIndexOf(':') + 1)) + 1), ledger.next), records }
}

// The copies a question pass keeps before it writes the ledger, in the order of `observed`: an
// open question whose copy is not among `captures` yet, and a question resolved since `current`
// was read. Each capture is serialised once, not once for every record: on a board with
// thousands of each, comparing them pair by pair kept the first poll from reaching the host for
// longer than Claude Code waits before it unloads the mod (#416).
export const copiesToKeep = (current: QuestionLedger, observed: QuestionLedger, captures: readonly QuestionCapture[]): { record: QuestionRecord; disposition: 'unresolved' | 'resolved' }[] => {
  const held = new Set(captures.map(capture => captureJson(capture.record, capture.disposition)))
  const openIds = new Set(current.records.filter(record => record.isUnresolved === true).map(record => record.id))
  return observed.records.flatMap(record => {
    if (record.source === undefined) return []
    const kept: { record: QuestionRecord; disposition: 'unresolved' | 'resolved' }[] = []
    if (record.isUnresolved && !held.has(captureJson(record, 'unresolved'))) kept.push({ record, disposition: 'unresolved' })
    if (record.isUnresolved === false && openIds.has(record.id) && !held.has(captureJson(record, 'resolved'))) kept.push({ record, disposition: 'resolved' })
    return kept
  })
}

// The questions a pass retires that have no retirement proof among `kept` yet, in the order of
// `current`: one that was on the board and now is neither waiting there nor resolved, and one
// whose resolution `resolvedQuestionsToRetire` lets go. The same questions come back on every
// pass, and checking each kept proof on disk again cost three trips to the host apiece, thousands
// a minute on a big board, while the write queue waited (#416).
export const identitiesToRetire = (current: QuestionLedger, observed: QuestionLedger, retiredResolutions: readonly string[], kept: readonly string[] = []): string[] => {
  const still = new Set(observed.records.filter(record => (record.isPresent && record.isWaiting) || record.resolvedAt !== undefined).map(record => record.id))
  const resolutions = new Set(retiredResolutions)
  const proven = new Set(kept)
  return current.records.filter(old => ((old.isPresent && !still.has(old.id)) || resolutions.has(old.id)) && !proven.has(sha256(old.id))).map(old => old.id)
}

// The folder keeps at least this many of each kind of question file (#156): the newest by
// modified time, whatever they hold. Older ones go only when the rules below find nothing in
// them that the ledger or a newer file does not already hold, so the number is a floor.
export const QUESTION_FILES_KEPT = 16

export type HeldCapture = { hash: string; mtimeMs: number; capture: QuestionCapture }
export type HeldProof = { kind: keyof QuestionProofs; hash: string; mtimeMs: number }
export type CaptureCover = { hash: string; cover: string | null; retired: string | null }

// Newest first. The name breaks a tie, so two sessions looking at the same folder pick the same files.
const newestFirst = <T extends { hash: string; mtimeMs: number }>(files: readonly T[]): T[] =>
  [...files].sort((a, b) => b.mtimeMs - a.mtimeMs || (a.hash < b.hash ? 1 : a.hash > b.hash ? -1 : 0))

// What the ledger would hold of one record if the capture were the only copy left.
const restored = (captures: readonly QuestionCapture[]): string => JSON.stringify(withCaptures(emptyQuestions(), captures).records)

// True when reading the capture back into the ledger changes nothing in this record.
const isCovered = (record: QuestionRecord, capture: QuestionCapture): boolean =>
  JSON.stringify(withCaptures({ ...emptyQuestions(), records: [record] }, [capture]).records) === JSON.stringify([record])

// Which capture files can go, each with the file that lets it go: the retirement proof, or the
// newest newer copy that holds what it holds. The trim reads exactly those again before it removes
// anything (#416). A capture of a question goes only when all of these hold:
// - it is not among the newest `keep` captures;
// - the ledger file itself holds that question, with everything the capture adds, so no
//   unresolved question lives only in a copy that is removed;
// - it is not the newest copy of the question's open state that every poll looks for (it would be
//   written again at once);
// - and either the question is resolved and retired, so nothing reads its copies any more, or
//   a newer copy of the same kind for the same question already holds everything this one does,
//   which leaves the newest copy of each kind in place, so a ledger lost later is rebuilt as before.
// Anything else stays, even when that leaves more than `keep` files.
export const captureCovers = (ledger: QuestionLedger, held: readonly HeldCapture[], retired: readonly string[], keep = QUESTION_FILES_KEPT): CaptureCover[] => {
  const ordered = newestFirst(held)
  const candidates = ordered.slice(keep)
  if (candidates.length === 0) return []
  const records = new Map(ledger.records.map(record => [record.id, record]))
  const retiredHashes = new Set(retired)
  const rank = new Map(ordered.map((one, index) => [one.hash, index]))
  const byQuestion = new Map<string, HeldCapture[]>()
  for (const one of ordered) {
    const same = byQuestion.get(one.capture.record.id)
    if (same === undefined) byQuestion.set(one.capture.record.id, [one])
    else same.push(one)
  }
  // What each copy restores on its own, worked out once however many older copies it is weighed against.
  const restoredAlone = new Map<string, string>()
  const alone = (one: HeldCapture): string => {
    const text = restoredAlone.get(one.hash) ?? restored([one.capture])
    restoredAlone.set(one.hash, text)
    return text
  }
  return candidates.flatMap<CaptureCover>(one => {
    const record = records.get(one.capture.record.id)
    if (record === undefined || !isCovered(record, one.capture)) return []
    const proof = record.isUnresolved === false && record.resolvedAt !== undefined ? sha256(record.id) : null
    if (proof !== null && retiredHashes.has(proof)) return [{ hash: one.hash, cover: null, retired: proof }]
    if (record.isUnresolved && captureJson(record, 'unresolved') === captureJson(one.capture.record, one.capture.disposition)) {
      // Old copies of one block at different lines all read as the open copy now: the newest,
      // in the order two sessions agree on, is the one kept, and it covers the rest.
      const newest = (byQuestion.get(record.id) ?? []).find(other => captureJson(record, 'unresolved') === captureJson(other.capture.record, other.capture.disposition))
      if (newest !== undefined) return newest.hash === one.hash ? [] : [{ hash: one.hash, cover: newest.hash, retired: null }]
    }
    const own = rank.get(one.hash) ?? 0
    const cover = (byQuestion.get(record.id) ?? []).find(other => (rank.get(other.hash) ?? 0) < own && other.capture.disposition === one.capture.disposition && restored([other.capture, one.capture]) === alone(other))
    return cover === undefined ? [] : [{ hash: one.hash, cover: cover.hash, retired: null }]
  })
}

// The hashes alone.
export const prunableCaptures = (ledger: QuestionLedger, held: readonly HeldCapture[], retired: readonly string[], keep = QUESTION_FILES_KEPT): string[] =>
  captureCovers(ledger, held, retired, keep).map(one => one.hash)

// Which proof files can go. Beyond the newest `keep` of its kind, a proof goes only when nothing
// can still refer to it: a retired proof is the hash of a question id, a consumed proof the hash
// of an old acknowledgement. A proof whose id is in the ledger or a capture, or whose key is in
// the ledger's migration map or the acknowledgement list, stays: without it an old resolution
// could swallow a renewed question, or a migrated hide could be applied a second time.
export const prunableProofs = (ledger: QuestionLedger, captures: readonly QuestionCapture[], answered: readonly string[], held: readonly HeldProof[], keep = QUESTION_FILES_KEPT): HeldProof[] => {
  const known = new Set<string>()
  for (const record of ledger.records) known.add(sha256(record.id))
  for (const capture of captures) known.add(sha256(capture.record.id))
  for (const [key, id] of Object.entries(ledger.legacy)) {
    known.add(sha256(key))
    known.add(sha256(id))
  }
  for (const key of answered) known.add(sha256(key))

  return (['retired', 'consumed'] as const).flatMap(kind => newestFirst(held.filter(one => one.kind === kind)).slice(keep).filter(one => !known.has(one.hash)))
}

// What a torn ledger or a cut-off write leaves beside the ledger, and nothing else removes
// (#156): a torn ledger moved aside (`.torn-<time>-<who>`), kept to look into, and a temporary
// copy of a write that a crash or a failed clean-up left (`.tmp-<session>-<n>` from the pane,
// `.<pid>.<time>.board-tmp` from the board script). The torn files past the newest `keepTorn`, by
// the time in their names (in milliseconds; a name moved aside by hand, such as `.torn-2026-10-19`,
// by the file's own time), and
// any over a week old, so a few left from one bad day do not stay for good; and the temporary
// copies over a day old. The caller removes a torn file only when it still holds torn text, and a
// temporary copy only while the ledger itself reads: with no ledger, a temporary copy may be the
// only complete one.
export const LEDGER_TORN_KEPT = 3
export const LEDGER_TORN_MS = 7 * 24 * 60 * 60 * 1000
export const LEDGER_TEMP_MS = 24 * 60 * 60 * 1000
export const ledgerLeftovers = (path: string, entries: ReadonlyArray<{ name: string; mtimeMs: number }>, now: number, keepTorn = LEDGER_TORN_KEPT): { torn: string[]; temps: string[] } => {
  const ledger = questionsPath(path).replace(/^.*[\\/]/, '')
  const tornAt = (entry: { name: string; mtimeMs: number }): number => Number(/^\.torn-(\d{12,})-/.exec(entry.name.slice(ledger.length))?.[1] ?? entry.mtimeMs)
  const torn = entries
    .filter(entry => entry.name.startsWith(`${ledger}.torn-`))
    .sort((a, b) => tornAt(b) - tornAt(a) || (a.name < b.name ? -1 : 1))
    .filter((entry, index) => index >= keepTorn || now - tornAt(entry) > LEDGER_TORN_MS)
  const isTemp = (name: string): boolean => name.startsWith(`${ledger}.tmp-`) || (name.startsWith(`${ledger}.`) && name.endsWith('.board-tmp'))
  const temps = entries.filter(entry => isTemp(entry.name) && now - entry.mtimeMs > LEDGER_TEMP_MS)

  return { torn: torn.map(entry => entry.name), temps: temps.map(entry => entry.name) }
}

// What an idle question pass reads from the folder beside progress.md (#156): progress.md, the
// ledger, the answered file, the copies and the proofs, by name, size and time, in name order.
// Null while one of them is younger than `freshMs`: a second write in the same second can keep
// both its size and a whole-second time, so it would look unchanged.
export const questionFilesKey = (
  path: string,
  answered: string,
  entries: ReadonlyArray<{ name: string; size: number; mtimeMs: number }>,
  now: number,
  freshMs: number,
): Array<readonly [string, number, number]> | null => {
  const names = [path, questionsPath(path), answered].map(file => file.replace(/^.*[\\/]/, ''))
  const files = entries
    .filter(entry => names.includes(entry.name) || captureHashOf(path, entry.name) !== null || questionProofOf(path, entry.name) !== null)
    .map(entry => [entry.name, entry.size, entry.mtimeMs] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))

  return files.some(([, , mtimeMs]) => now - mtimeMs < freshMs) ? null : files
}

// What an idle question pass reads, as stats, without listing the folder beside progress.md
// (#422): progress.md, the ledger and the answered file, by size and time, and the folder's own
// time, which moves when a capture or a proof is added, removed or renamed, as the inbox's
// folder time does. Null while one of them is younger than `freshMs`, as questionFilesKey is,
// and when the folder does not stat. A file that does not stat is left out, as the listing
// leaves it out; the folder's size is always 0, so the key does not move with a size a file
// system reports for a folder.
export const questionStatsKey = (
  path: string,
  answered: string,
  stats: {
    progress: { size: number; mtimeMs: number } | null
    ledger: { size: number; mtimeMs: number } | null
    answered: { size: number; mtimeMs: number } | null
    dirMtimeMs: number | null
  },
  now: number,
  freshMs: number,
): Array<readonly [string, number, number]> | null => {
  if (stats.dirMtimeMs === null) return null
  const dir = path.replace(/[\\/][^\\/]*$/, '')
  const files = ([
    [path.replace(/^.*[\\/]/, ''), stats.progress],
    [questionsPath(path).replace(/^.*[\\/]/, ''), stats.ledger],
    [answered.replace(/^.*[\\/]/, ''), stats.answered],
    [dir, { size: 0, mtimeMs: stats.dirMtimeMs }],
  ] as const)
    .flatMap(([name, stat]) => (stat === null ? [] : [[name, stat.size, stat.mtimeMs] as const]))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))

  return files.some(([, , mtimeMs]) => now - mtimeMs < freshMs) ? null : files
}

type Observation = { scope: string; session: string; index: number | string; text: string; words: string; isWaiting: boolean; isDone?: boolean; producer: string; producerRevisions?: string[]; producerSources?: string[]; source: QuestionSource }

const ownObservations = (mine: ProgressMirror, scopeOf: QuestionScopeOf = questionScope): Observation[] => {
  if (mine.isRun === true) return []
  const own = shortId(mine.sessionId)
  const auto = mirrorOwner(mine)
  const scope = scopeOf(mine.project, auto.agent, own, auto.resume)
  return mine.tasks.map((task, index) => {
    const text = stepWords(task).trim()
    // The task's own list, checked whole as it is kept: a refused one is kept as an empty list.
    // A task whose kind is not a choice (`ask: "confirm"`) keeps no valid list, as its block writes
    // none; a refused one is kept as `[]` whatever the kind. A task with no list at all keeps
    // none, so its record may bind from its words (#1500).
    const checked = refusesList(task) ? [] : (task.options ?? []).length > 0 ? validOptions(task.options) ?? [] : undefined
    const options = checked !== undefined && (checked.length === 0 || offersList(task.ask)) ? checked : undefined
    return { scope, session: own, index, text, words: questionWords(text), isWaiting: waitsOnYou(mine, task) && task.blocked === null, producer: questionToken(task), source: { kind: 'own', project: mine.project, task: mine.title, context: mine.context, text, agent: auto.agent, session: own, data: JSON.stringify({ task, title: mine.title, context: mine.context, sessionId: mine.sessionId, resume: mine.resume, ...(options === undefined ? {} : { options }) }) } }
  })
}

// All a question pass reads from this session's own list: whose it is and the rows it gives.
// Its times, turn state and background jobs change with every hook of a running session and
// are left out, so they do not make an idle poll pass again (#416).
export const ownQuestionsKey = (mine: ProgressMirror | null): string =>
  JSON.stringify(mine === null ? null : [shortId(mine.sessionId), mine.project, ownObservations(mine)])

const observations = (projects: readonly ProgressProject[], mine: ProgressMirror | null, pending: readonly PendingTurn[], frozen: ReadonlySet<string> = new Set(), scopeOf?: QuestionScopeOf, inboxScopeOf?: QuestionScopeOf): Observation[] => {
  if (scopeOf === undefined || inboxScopeOf === undefined) {
    const tables = scopeTables(projects, mine)
    scopeOf ??= tables.scopeOf
    inboxScopeOf ??= tables.inboxScopeOf
  }
  const rows: Observation[] = []
  const scopes = new Set<string>()
  const ambiguous = new Set<string>()
  const holders = new Map<string, Set<string | null>>()
  const hold = (project: string, owner: QuestionOwner): void => {
    const key = partsKey3(project, owner.agent || 'claude', owner.session)
    holders.set(key, (holders.get(key) ?? new Set()).add(canonicalOf(owner)))
  }
  if (mine !== null && mine.isRun !== true) hold(mine.project, mirrorOwner(mine))
  for (const project of projects) {
    for (const task of project.tasks) {
      // A run under the current session's alias asks nobody here, whichever session it belongs to.
      if (mine !== null && task.auto !== null && (task.auto.isRun === true ? task.auto.session === shortId(mine.sessionId) : matchesSpan(task.auto, { ...mine, agent: mine.agent || 'claude' }))) continue
      if (task.auto !== null) hold(project.name, task.auto)
      const scope = scopeOf(project.name, task.auto?.agent ?? 'manual', task.auto?.session ?? task.title, task.auto?.resume)
      // With nothing frozen, neither half can match, so the scope string is never built.
      if (frozen.size > 0 && (frozen.has(scope) || frozen.has(questionScope(project.name, task.auto?.agent ?? 'manual', task.auto?.session ?? task.title)))) continue
      if (scopes.has(scope)) ambiguous.add(scope)
      scopes.add(scope)
      // The task's background and its copy as data are the same for each of its steps, so they
      // are worked out once per task rather than once per step (#371).
      const context = task.notes.find(note => /^(?:背景|Context|Background)\s*[:：]/i.test(note))?.replace(/^(?:背景|Context|Background)\s*[:：]\s*/i, '') ?? (task.auto === null ? task.notes.join('\n') : '')
      const data = sourceData(task)
      task.steps.forEach((step, index) => rows.push({ scope, session: task.auto?.session ?? '', index, text: step.text, words: questionWords(step.text), isWaiting: step.status === 'waiting', isDone: step.status === 'done', producer: step.questionToken ?? '', source: { kind: task.auto === null ? 'manual' : 'block', project: project.name, task: task.title, context, text: step.text, agent: task.auto?.agent ?? '', session: task.auto?.session ?? '', data } }))
    }
  }
  if (mine !== null) rows.push(...ownObservations(mine, scopeOf))
  for (const turn of pending) {
    if (!turn.isQuestion || turn.id === undefined) continue
    const scope = inboxScopeOf(turn.project, turn.agent, turn.id, turn.session)
    if (frozen.size > 0 && (frozen.has(scope) || frozen.has(questionScope(turn.project, turn.agent, turn.id)))) continue
    // A turn saved with no full session could be any holder's. While its alias has two, it stays
    // held: matching words on one of them do not show that one asked it.
    if (turn.session === undefined && (holders.get(partsKey3(turn.project, turn.agent || 'claude', turn.id))?.size ?? 0) > 1) continue
    const turnWords = questionWords(turn.text)
    const matching = rows.filter(row => row.isWaiting && row.session === turn.id && row.source.project === turn.project && (row.source.agent || 'claude') === (turn.agent || 'claude') && row.words === turnWords && isOwnerOf(row.source, turn.session))
    if (matching.length === 1 && matching[0] !== undefined) {
      const row = matching[0]
      row.producerRevisions = [...new Set([...(row.producerRevisions ?? []), ...(turn.sourceRevisions ?? [])])]
      row.producerSources = [...(row.producerSources ?? []), JSON.stringify(turn)]
      continue
    }
    rows.push({ scope, session: turn.id, index: `inbox:${turnWords}`, text: turn.text, words: turnWords, isWaiting: true, producer: '', producerRevisions: turn.sourceRevisions, producerSources: [JSON.stringify(turn)], source: { kind: 'inbox', project: turn.project, task: '', context: '', text: turn.text, agent: turn.agent, session: turn.id, data: JSON.stringify(turn) } })
  }
  const tokens = new Map<string, number>()
  for (const row of rows) {
    if (row.producer !== '') {
      const key = partsKey2(row.scope, row.producer)
      tokens.set(key, (tokens.get(key) ?? 0) + 1)
    }
  }
  return rows.filter(row => !ambiguous.has(row.scope) && (row.producer === '' || tokens.get(partsKey2(row.scope, row.producer)) === 1))
}

// Seeing the source without its question ends a no-token resolution's lifetime.
// A missing source alone cannot prove that an unchanged question was renewed.
export const resolvedQuestionsToRetire = (ledger: QuestionLedger, projects: readonly ProgressProject[], mine: ProgressMirror | null, pending: readonly PendingTurn[], frozen: ReadonlySet<string> = new Set()): string[] => {
  const { scopeOf, inboxScopeOf } = scopeTables(projects, mine, ledger)
  const seen = observations(projects, mine, pending, frozen, scopeOf, inboxScopeOf)
  const scopes = new Set([
    ...projects.flatMap(project => project.tasks.map(task => scopeOf(project.name, task.auto?.agent ?? 'manual', task.auto?.session ?? task.title, task.auto?.resume))),
    ...(mine === null ? [] : [scopeOf(mine.project, mine.agent || 'claude', shortId(mine.sessionId), mirrorOwner(mine).resume)]),
    ...seen.map(row => row.scope),
  ])
  return ledger.records.filter(record => record.resolvedAt !== undefined && scopes.has(record.scope) && !isFrozenQuestion(record, frozen) && !seen.some(row => row.scope === record.scope && row.isWaiting && row.words === record.words)).map(record => record.id)
}

// Words identify candidates, not questions. A durable sequence identifies each incarnation;
// observed resolution or absence starts a new one. Equal-word steps retain separate slots
// across unrelated edits; changing their multiplicity is ambiguous and retires their hides.
export const observeQuestions = (
  ledger: QuestionLedger,
  projects: readonly ProgressProject[],
  mine: ProgressMirror | null,
  answered: readonly string[],
  now: number,
  isSettled = false,
  incarnation = 'preview',
  proofs: QuestionProofs = { retired: [], consumed: [] },
  pending: readonly PendingTurn[] = [],
  answeredTurns: readonly (AgentTurn | QuestionAnswerEvidence)[] = [],
  frozen: ReadonlySet<string> = new Set(),
): { ledger: QuestionLedger; keys: Record<string, string>; marked: string[] } => {
  const { scopeOf, inboxScopeOf, owners } = scopeTables(projects, mine, ledger)
  const records = ledger.records.map(row => ({ ...row }))
  for (const record of records) {
    if (record.source?.kind !== 'inbox' || !record.isUnresolved) continue
    let source: PendingTurn
    try { source = JSON.parse(record.source.data) as PendingTurn } catch { continue }
    const at = source?.sourceAt ?? source?.at
    // Cursor and Grok emit an empty stop for the asking turn. Only a later text-bearing
    // response proves continuation, even if the session moved folders.
    if (!Number.isFinite(at) || !answeredTurns.some(turn => isContinuationTurn(turn) && turn.at > at && isAnsweredBy(record, turn))) continue
    record.isUnresolved = false
    record.isWaiting = false
    record.isPresent = false
  }
  // Producer receipts and an explicit resolution suppress only the resolved incarnation.
  // A new file/content revision can still prove a fresh ask without changing its words.
  const seen = observations(projects, mine, pending, frozen, scopeOf, inboxScopeOf)
  // Record lookups, keyed exactly as the scans below match them, so a lookup returns the same
  // records, in the same order, as the scan it replaces (#192). The lists hold the record
  // references, so flag checks still read the live record and mutations during the pass stay
  // visible; a record's scope, words and producer never change after it is indexed, and every
  // record pushed during the pass is indexed by indexRecord, so the indexes stay complete.
  const byScopeWords = new Map<string, QuestionRecord[]>()
  const byScopeWordsProducer = new Map<string, QuestionRecord[]>()
  const byScope = new Map<string, QuestionRecord[]>()
  const indexRecord = (record: QuestionRecord): void => {
    const wordsKey = partsKey2(record.scope, record.words)
    const wordsList = byScopeWords.get(wordsKey)
    if (wordsList === undefined) byScopeWords.set(wordsKey, [record])
    else wordsList.push(record)
    const producerKey = partsKey3(record.scope, record.words, record.producer ?? '')
    const producerList = byScopeWordsProducer.get(producerKey)
    if (producerList === undefined) byScopeWordsProducer.set(producerKey, [record])
    else producerList.push(record)
    const scopeList = byScope.get(record.scope)
    if (scopeList === undefined) byScope.set(record.scope, [record])
    else scopeList.push(record)
  }
  for (const record of records) indexRecord(record)
  // Each row's copies (the rows of its scope with the same words, in order), indexed once:
  // comparing every row with every other took seconds on a board of a few thousand steps (#371).
  const copyKey = (row: Observation): string => partsKey2(row.scope, row.words)
  const copyIndex = new Map<string, Observation[]>()
  for (const row of seen) {
    const key = copyKey(row)
    const copies = copyIndex.get(key)
    if (copies === undefined) copyIndex.set(key, [row])
    else copies.push(row)
  }
  // Every row asked about is one of `seen`, so it is always in the index. The lists are shared
  // between the rows of a group, so they are read only.
  const copiesOf = (row: Observation): readonly Observation[] => copyIndex.get(copyKey(row)) ?? []
  const hasNewRevision = (row: Observation, record: QuestionRecord): boolean =>
    [row, ...(byScopeWords.get(partsKey2(row.scope, record.words)) ?? []).filter(other => other.isPresent && other.isUnresolved)]
      .some(other => other.producerRevisions?.some(revision => !record.producerRevisions?.includes(revision)))
  // Each row's words, each record's hash and the retired set are worked out once a pass, not once
  // for every pair of row and record (#416).
  const retired = new Set(proofs.retired)
  const hashes = new Map<string, string>()
  const isRetired = (record: QuestionRecord): boolean => {
    if (retired.size === 0) return false
    const hash = hashes.get(record.id) ?? sha256(record.id)
    hashes.set(record.id, hash)
    return retired.has(hash)
  }
  // Holding the alias says where a session's records go, not that it asked each older one. Saved with
  // no full id, an answer can't be told from another session's once the alias has two: it shows again,
  // and stays on that open record after a peer with nothing saved leaves.
  const isAnotherOwners = (record: QuestionRecord, row: Observation): boolean => {
    const asker = record.source === undefined ? undefined : sourceOwner(record.source)
    const owner = sourceOwner(row.source)
    const askerId = asker === undefined || asker === null ? null : canonicalOf(asker)
    const ownerId = owner === null ? null : canonicalOf(owner)
    if (askerId !== null && ownerId !== null && askerId !== ownerId) return true
    return asker !== undefined && askerId === null && ownerId !== null && record.source?.kind !== 'inbox' && ((owners.get(record.scope)?.size ?? 0) > 1 || (byScopeWords.get(partsKey2(record.scope, record.words)) ?? []).some(other => other.isUnresolved && other.isPresent && other.occurrence === record.occurrence && other.copies === record.copies))
  }
  const resolved = seen.flatMap(row => {
    if (!row.isWaiting) return []
    const copies = copiesOf(row)
    const words = row.words
    const record = (byScopeWordsProducer.get(partsKey3(row.scope, words, row.producer)) ?? []).find(record => record.isUnresolved === false && !isAnotherOwners(record, row) && (row.producer !== '' || (record.resolvedAt !== undefined && (record.source?.task === row.source.task || isSameAsker(record.source, row.source)) && !isRetired(record) && record.occurrence === copies.indexOf(row) + 1 && record.copies === copies.length && !hasNewRevision(row, record))))
    return record === undefined ? [] : [{ row, record }]
  })
  const resolvedRows = new Set(resolved.map(item => item.row))
  // The revisions a settled record of each scope already holds.
  const settledRevisions = new Set(records.filter(record => record.isUnresolved === false).flatMap(record => (record.producerRevisions ?? []).map(revision => partsKey2(record.scope, revision))))
  const rows = seen.filter(row => !resolvedRows.has(row) && (row.source.kind !== 'inbox' || row.producerRevisions === undefined || row.producerRevisions.length === 0 || !row.producerRevisions.every(revision => settledRevisions.has(partsKey2(row.scope, revision)))))
  for (const record of records) {
    if (isRetired(record)) {
      record.isPresent = false
      record.isWaiting = false
    }
  }
  const legacy = { ...ledger.legacy }
  // Bind stale source details to the resolved incarnation without making it actionable.
  const keys: Record<string, string> = Object.fromEntries(resolved.map(({ row, record }) => [questionSlot(row.scope, row.index), record.id]))
  const assigned = new Set<string>()
  const groups = new Map<string, Observation[]>()
  for (const row of rows) {
    const group = partsKey2(row.scope, row.words)
    const alike = groups.get(group)
    if (alike === undefined) groups.set(group, [row])
    else alike.push(row)
  }
  // If the ledger was removed, never reuse an id still held by an acknowledgement.
  const acknowledged = answered.filter(key => /^question:[a-f0-9]{64}:\d+$/.test(key)).map(key => Number(key.slice(key.lastIndexOf(':') + 1)) + 1).filter(Number.isSafeInteger)
  let next = acknowledged.reduce((latest, value) => Math.max(latest, value), ledger.next)
  const revisionOf = (producer: string): bigint => /^[a-f0-9]{64}:[1-9]\d*$/.test(producer) ? BigInt(producer.slice(65)) : 0n
  // The askings each scope's sources hold on this pass.
  const askedNow = new Set(seen.filter(row => row.producer !== '').map(row => partsKey2(row.scope, row.producer)))
  for (const alike of groups.values()) {
    const first = alike[0]
    if (first === undefined) continue
    const words = first.words
    const candidates = (byScopeWords.get(partsKey2(first.scope, words)) ?? []).filter(candidate => candidate.isPresent)
    const copies = copiesOf(first)
    const isAmbiguous = candidates.some(row => !row.producer && row.copies !== copies.length)
    if (isAmbiguous) for (const old of candidates.filter(record => !record.producer)) {
      old.isPresent = false
      old.isWaiting = false
    }
    alike.forEach(row => {
      const occurrence = copies.indexOf(row) + 1
      if (row.producer !== '') {
        const owner = row.producer.split(':')[0]
        for (const old of byScope.get(row.scope) ?? []) {
          // An older asking of the same words, by a step no longer in its source, is the question this one replaced
          // (a summed-up turn asks under a new step id each time): it closes, so its card cannot answer this one (#2106).
          // Only a waiting row of a later revision replaces it: an answered step kept from before is no new asking.
          const isReplaced = row.isWaiting && old.producer !== undefined && old.producer !== '' && old.producer !== row.producer && old.words === words && !askedNow.has(partsKey2(row.scope, old.producer)) && revisionOf(row.producer) > revisionOf(old.producer)
          // A closing question takes over the line the agent's own report asked in the same words, and marks it: that is one
          // question, so the record of the unmarked line closes while the marked one waits (#2680).
          const isTaken = row.isWaiting && row.source.kind === 'block' && !old.producer && old.words === words && !copies.some(copy => copy.producer === '' && copy.isWaiting)
          if (old.scope === row.scope && (isReplaced || isTaken || old.producer?.split(':')[0] === owner && (old.producer !== row.producer || old.words !== words))) {
            old.isPresent = false
            old.isWaiting = false
            old.isUnresolved = false
          }
        }
      }
      let record = row.producer === ''
        ? isAmbiguous ? undefined : candidates.find(old => !old.producer && old.occurrence === occurrence)
        : candidates.find(old => old.producer === row.producer && old.isPresent)
      if (record !== undefined && (record.producer ?? '') !== row.producer) {
        record.isPresent = false
        record.isWaiting = false
        record = undefined
      }
      if (row.isWaiting && (record === undefined || !record.isWaiting)) {
        if (record !== undefined) record.isPresent = false
        const binding = sha256(JSON.stringify([row.scope, words, occurrence, copies.length, incarnation]))
        // Asked again by the same session after its line was gone, it is the question this one replaces, as for a marked step
        // above: one answer closes it, not one for each time the AI asked (#2680).
        const owner = row.producer === '' && row.source.kind === 'block' ? sourceOwner(row.source) : null
        const asker = owner === null ? null : canonicalOf(owner)
        if (asker !== null) for (const old of byScopeWords.get(partsKey2(row.scope, words)) ?? []) {
          if (!old.isUnresolved || old.isPresent || old.producer || old.occurrence !== occurrence || old.source?.kind !== 'block' || isFrozenQuestion(old, frozen)) continue
          const before = sourceOwner(old.source)
          if (before !== null && canonicalOf(before) === asker) old.isUnresolved = false
        }
        record = { id: `question:${binding}:${next++}`, scope: row.scope, words, occurrence, copies: copies.length, isWaiting: true, isPresent: true, firstObserved: Number.isFinite(now) && now > 0 ? now : 0, incarnation, producer: row.producer }
        // A token-marked block keeps its own record, so the inbox turn that stays after that block is gone gets a new one.
        // It takes the list or refusal of the open records of the same words in this scope only when they all agree: two
        // steps of the same words with different lists could each be the one it asks, so it offers none. A record from a
        // ledger written before the options field reads its list from its saved source (#1630). A guessed binding is
        // taken the same way, and only on agreement: a first-seen inbox turn starts unbound (#1500).
        if (row.source.kind === 'inbox') {
          const held = (byScopeWords.get(partsKey2(row.scope, words)) ?? []).filter(old => old.isUnresolved !== false)
            .map(old => old.options ?? (old.source === undefined ? undefined : sourceOptions(old.source, old.occurrence)))
          if (new Set(held.map(one => JSON.stringify(one ?? null))).size > 1) record.options = []
          else if (held[0] !== undefined) record.options = [...held[0]]
          const heldGuessed = (byScopeWords.get(partsKey2(row.scope, words)) ?? []).filter(old => old.isUnresolved !== false)
            .map(old => old.guessed)
          if (new Set(heldGuessed.map(one => JSON.stringify(one ?? null))).size > 1) record.guessed = undefined
          else if (heldGuessed[0] !== undefined) record.guessed = { ...heldGuessed[0] }
        }
        records.push(record)
        indexRecord(record)
      }
      if (record === undefined) return
      record.isWaiting = row.isWaiting
      record.isUnresolved = row.isWaiting
      if (!row.isWaiting && row.isDone !== undefined) record.isDone = row.isDone
      else delete record.isDone
      if (row.producerRevisions !== undefined) record.producerRevisions = [...new Set([...(record.producerRevisions ?? []), ...row.producerRevisions])]
      if (row.producerSources !== undefined) record.producerSources = [...new Set([...(record.producerSources ?? []), ...row.producerSources])]
      // The checked list stays with this incarnation when its block gives way to the matching inbox turn (#1630).
      const checked = sourceOptions(row.source, record.occurrence)
      if (checked !== undefined) record.options = checked
      else if (row.source.kind !== 'inbox') delete record.options
      // A record from a ledger written before the options field holds its list or refusal only in its saved source,
      // which the inbox turn is about to replace (#1630).
      else if (record.options === undefined && record.source !== undefined) {
        const saved = sourceOptions(record.source, record.occurrence)
        if (saved !== undefined) record.options = saved
      }
      record.source = row.source
      // A guessed binding is stamped fresh from this row's own shown words on every pass, never
      // carried: a source move that changes the words starts unbound, and an explicit list
      // always wins. An inbox turn keeps only a binding bound to its exact words — the one the
      // creation branch inherited above — and never derives one from its own words (#1500).
      if (!row.isWaiting || record.options !== undefined) delete record.guessed
      else if (row.source.kind === 'inbox') {
        const parts = splitStepText(row.text)
        if (record.guessed === undefined || record.guessed.subject !== parts.text || record.guessed.note !== parts.note) delete record.guessed
      } else {
        const parts = splitStepText(row.text)
        const binding = guessBinding(row.producer, parts.text, parts.note)
        if (binding === undefined) delete record.guessed
        else record.guessed = binding
      }
      assigned.add(record.id)
      if (row.isWaiting) keys[questionSlot(row.scope, row.index)] = record.id
    })
  }
  // A record no current row matches keeps its question in its own stored words: stamp a binding
  // from them, so a kept question whose saved source lost its list still offers the choices its
  // words hold, as on main (#1277). A binding the record already holds is never re-derived, and
  // a frozen record is left alone. The inbox rule above still governs rows that are present, and
  // an inbox-only record stays unbound once its turn is gone: its words never derive a binding
  // of their own, only one inherited on agreement while the turn was present (#1500).
  for (const record of records) {
    if (!record.isUnresolved || assigned.has(record.id) || record.guessed !== undefined || record.source === undefined || record.source.kind === 'inbox' || isFrozenQuestion(record, frozen)) continue
    const parts = splitStepText(record.source.text)
    const binding = guessBinding(record.id, parts.text, parts.note)
    if (binding !== undefined) record.guessed = binding
  }
  const blockKey = (auto: ProgressAuto): string => JSON.stringify([auto.agent.toLowerCase(), auto.session, auto.resume])
  const locations = new Map<string, { project: string; scope: string; alias: string }[]>()
  const scopeCounts = new Map<string, number>()
  for (const project of projects) for (const task of project.tasks) {
    if (task.auto === null) continue
    const key = blockKey(task.auto)
    const places = locations.get(key) ?? []
    const scope = scopeOf(project.name, task.auto.agent, task.auto.session, task.auto.resume)
    // The alias is read only through a frozen lookup below, so with nothing set
    // it is never built; an empty alias can never match a frozen scope.
    places.push({ project: project.name, scope, alias: frozen.size === 0 ? '' : questionScope(project.name, task.auto.agent, task.auto.session) })
    locations.set(key, places)
    scopeCounts.set(scope, (scopeCounts.get(scope) ?? 0) + 1)
  }
  const moved = new Set<string>()
  for (const record of records) {
    const source = record.source
    if (!record.isUnresolved || assigned.has(record.id) || isFrozenQuestion(record, frozen) || source?.kind !== 'block') continue
    const auto = sourceSnapshot(source.data)?.auto
    if (auto === undefined || auto === null || auto.agent.toLowerCase() !== source.agent.toLowerCase() || auto.session !== source.session) continue
    const places = locations.get(blockKey(auto))
    const destination = places?.length === 1 ? places[0] : undefined
    if (destination === undefined || destination.project === source.project || frozen.has(destination.scope) || frozen.has(destination.alias) || scopeCounts.get(destination.scope) !== 1) continue
    // A unique live block with the saved full identity proves a project move. Keep the
    // former question's evidence, without treating a missing or colliding block as an answer.
    record.isUnresolved = false
    record.isPresent = false
    record.isWaiting = false
    moved.add(record.id)
  }
  // A Codex or Cursor conversation writes a skill block and a hooks turn block (#1829). Once the
  // sibling twin has answered (`[x]` step at `updated >= asked`, or a closed non-moved twin record
  // with `resolvedAt`/`updated >= asked`), any dropped copy of that ask is settled too (#2325),
  // so archiving or removing both blocks cannot bring the answered question back.
  const twinAnswers = new Map<string, Map<string, number>>()
  const noteTwinAnswer = (agent: string, resume: string | null | undefined, session: string, words: readonly string[], at: number): void => {
    if (resume === undefined || resume === null || resume === '' || !Number.isFinite(at)) return
    const lowerAgent = agent.toLowerCase()
    for (const word of words) {
      const key = partsKey3(lowerAgent, resume, word)
      let bySession = twinAnswers.get(key)
      if (bySession === undefined) twinAnswers.set(key, (bySession = new Map()))
      const prev = bySession.get(session)
      if (prev === undefined || at > prev) bySession.set(session, at)
    }
  }
  for (const project of projects) for (const task of project.tasks) {
    const auto = task.auto
    if (auto === null || auto.isRun === true || auto.resume === null || auto.updated === null || !Number.isFinite(auto.updated)) continue
    const scope = scopeOf(project.name, auto.agent, auto.session, auto.resume)
    const alias = frozen.size === 0 ? '' : questionScope(project.name, auto.agent, auto.session)
    if (frozen.has(scope) || (alias !== '' && frozen.has(alias))) continue
    const isTurns = auto.source === 'turns'
    for (const step of task.steps) {
      if (step.status !== 'done') continue
      const { text, note } = splitStepText(step.text)
      noteTwinAnswer(auto.agent, auto.resume, auto.session, askWords(text, note, isTurns), auto.updated)
    }
  }
  const nextByRank = new Map<number, number>()
  const lastByOwner = new Map<string, number>()
  records.map((r, rank) => ({ r, rank }))
    .sort((a, b) => a.r.firstObserved - b.r.firstObserved || a.rank - b.rank)
    .forEach(({ r, rank }) => {
      const owner = (r.producer ?? '').split(':')[0] ?? ''
      if (owner === '') return
      const key = partsKey2(r.scope, owner)
      const before = lastByOwner.get(key)
      if (before !== undefined) nextByRank.set(before, rank)
      lastByOwner.set(key, rank)
    })
  const openScopeWords = new Set(records.filter(r => r.isUnresolved).map(r => partsKey2(r.scope, r.words)))
  records.forEach((other, rank) => {
    if (other.isUnresolved || moved.has(other.id) || isFrozenQuestion(other, frozen) || other.source?.kind !== 'block') return
    const otherSnap = sourceSnapshot(other.source.data)
    const otherAuto = otherSnap?.auto
    if (otherSnap === null || otherAuto === undefined || otherAuto === null || otherAuto.resume === null) return
    let at: number
    if (other.resolvedAt !== undefined && Number.isFinite(other.resolvedAt)) {
      at = other.resolvedAt
    } else {
      const stepDone = other.isDone ?? (otherSnap.steps.length > 0 && otherSnap.steps.every(status => status === 'done'))
      if (!stepDone || nextByRank.has(rank) || openScopeWords.has(partsKey2(other.scope, other.words)) || otherAuto.updated === null || !Number.isFinite(otherAuto.updated)) return
      at = otherAuto.updated
    }
    noteTwinAnswer(otherAuto.agent, otherAuto.resume, otherAuto.session, recordWords(other), at)
  })
  for (const record of records) {
    const source = record.source
    if (!record.isUnresolved || assigned.has(record.id) || isFrozenQuestion(record, frozen) || source?.kind !== 'block') continue
    const auto = sourceSnapshot(source.data)?.auto
    if (auto === undefined || auto === null || auto.resume === null) continue
    const known = auto.updated !== null && Number.isFinite(auto.updated) && auto.updated > 0 ? auto.updated : record.firstObserved
    const asked = record.firstObserved > 0 && known > 0 ? Math.min(known, record.firstObserved) : known
    const lowerAgent = auto.agent.toLowerCase()
    const answered = recordWords(record).some(word => {
      const bySession = twinAnswers.get(partsKey3(lowerAgent, auto.resume ?? '', word))
      if (bySession === undefined) return false
      for (const [session, at] of bySession) if (session !== auto.session && at >= asked) return true
      return false
    })
    if (!answered) continue
    record.isUnresolved = false
    record.isPresent = false
    record.isWaiting = false
  }
  if (isSettled) {
    for (const record of records) {
      if (!assigned.has(record.id) && !isFrozenQuestion(record, frozen)) {
        // End, cleanup and disconnection are not evidence that this exact ask was answered.
        if (record.source?.kind === 'inbox' && record.isUnresolved) continue
        record.isPresent = false
        record.isWaiting = false
      }
    }
  }
  // An 'archived' mark is for a question whose block has gone. One whose block is still there,
  // because the archive stopped half way or the block was updated meanwhile, is a live question.
  for (const record of records) if (record.isArchived && assigned.has(record.id)) delete record.isArchived
  // A historical position cannot tell equal-word duplicates apart after movement. Migrate
  // only one candidate in one scope; retain ambiguous marks without applying a future hide.
  for (const key of answered) {
    if (key.startsWith('question:') || Object.hasOwn(legacy, key) || answered.includes(migrationKey(key)) || proofs.consumed.includes(sha256(key))) continue
    const match = /^(\S+) (\d+) ([\s\S]*)$/.exec(key)
    if (match === null) continue
    const [, session, , text = ''] = match
    const candidates = rows.filter(row => row.session === session && row.isWaiting && row.words === questionWords(text))
    const picked = candidates.length === 1 ? candidates[0] : undefined
    if (picked !== undefined) legacy[key] = keys[questionSlot(picked.scope, picked.index)] ?? ''
    else if (isSettled && rows.some(row => row.session === session)) legacy[key] = ''
  }
  return {
    ledger: { version: 1, next, records, legacy: isSettled ? legacy : ledger.legacy },
    keys,
    marked: answered.map(key => answered.includes(migrationKey(key)) || proofs.consumed.includes(sha256(key)) ? '' : legacy[key] ?? key).filter(key => key !== ''),
  }
}

// A question kept for review after its block was archived (#400). Its identity is retired and it no
// longer waits on the board, yet it can be hidden: that writes only the hidden list.
export const isKeptQuestion = (ledger: QuestionLedger, id: string): boolean =>
  ledger.records.some(record => record.id === id && record.isUnresolved && record.isArchived === true && record.source !== undefined)

export const acknowledgementKeys = (ledger: QuestionLedger, id: string): string[] =>
  [id, ...Object.entries(ledger.legacy).filter(([, target]) => target === id).flatMap(([key]) => [key, migrationKey(key)])]

// The migration marker and its target live in one acknowledgement write. Losing a separate
// ledger write can therefore resurface a question, but cannot reassign its historical hide.
export const migratedAnswered = (answered: readonly string[], ledger: QuestionLedger, consumed: readonly string[] = []): string[] => {
  const next = [...answered]
  for (const [key, target] of Object.entries(ledger.legacy)) {
    if (!answered.includes(key) || answered.includes(migrationKey(key)) || consumed.includes(sha256(key))) continue
    if (target !== '' && !next.includes(target)) next.push(target)
    next.push(migrationKey(key))
  }
  return next
}
