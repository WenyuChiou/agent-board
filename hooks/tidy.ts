import { linesOf, scanBlocks, takeTask } from './blocks'
import type { BlockSpan } from './blocks'
import { blockId } from './inbox'
import { isTaskComplete, parseProgress, STALE_MS } from './parse'
import { isWorkDone } from './lifecycle-steps'
import { sha256 } from './sha256'
import type { ProgressAuto, ProgressProject, ProgressTask } from '../types'
import type { TaskRef } from './view'
import type { Strings } from './i18n'

export type TidySelector = { kind: 'stopped' } | { kind: 'agent'; value: string } | { kind: 'older'; days: number }
export type TidyCandidate = { ref: TaskRef; fingerprint: string; asks: boolean }
export type TidyPreview = { selector: TidySelector; now: number; candidates: TidyCandidate[] }

// A block's fingerprint: the heading it stands under and every line of it, so any change since it was read shows.
const blockPrint = (project: string, lines: readonly string[]): string => sha256(JSON.stringify([project, lines]))

export const tidySelector = (kind: unknown, value?: unknown): TidySelector | null => {
  if (kind === 'stopped' && (value === undefined || value === '')) return { kind }
  if (kind === 'agent' && typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(value)) return { kind, value }
  if (kind === 'older' && typeof value === 'string' && /^[1-9][0-9]*$/.test(value)) {
    const days = Number(value)
    if (Number.isSafeInteger(days) && days <= 365000) return { kind, days }
  }
  return null
}

// Whether a session has stopped for a press that takes many at once: it says that it ended, or its last word is older than the
// limit. The time is the block's own, and one in the future or no time proves nothing.
const hasStopped = (auto: ProgressAuto, now: number, staleMs: number): boolean =>
  auto.state === 'ended' || auto.state === 'done' || auto.updated > 0 && now - auto.updated > staleMs

// A preview names whole closed blocks, never manual tasks or live owners. Duplicate ids
// are ambiguous even when their titles differ, so none of those copies is authorized.
export const previewTidy = (text: string, selector: TidySelector, now: number, s: Strings, staleMs: number = STALE_MS): TidyPreview => {
  const lines = text.replace(/\r?\n$/, '').split(/\r?\n/)
  const spans = scanBlocks(lines)
  const tasks = parseProgress(text).flatMap(project => project.tasks.map(task => ({ project: project.name, task })))
  const candidates: TidyCandidate[] = []
  for (const span of spans) {
    if (!span.isClosed || spans.filter(one => one.session === span.session).length !== 1) continue
    // A later heading inside the markers is a hand-kept task, not the session's
    // property. Taking the whole span would also take its unretained questions.
    const inside = tasks.filter(({ task }) => task.line > span.start && task.line < span.end)
    if (inside.length !== 1) continue
    const first = inside[0]
    if (first === undefined) continue
    const auto = first.task.auto
    if (auto === null) continue
    const { task, project } = first
    if (!hasStopped(auto, now, staleMs)) continue
    if (selector.kind === 'agent' && auto.agent !== selector.value) continue
    if (selector.kind === 'older' && !(auto.updated > 0 && auto.updated < now - selector.days * 86400000)) continue
    const ref = { project, title: task.title, line: task.line, session: span.session }
    if (takeTask(text, ref, now, s, {}, staleMs, new Set(), false) === null) continue
    candidates.push({ ref, fingerprint: blockPrint(project, lines.slice(span.start, span.end + 1)), asks: tasks.some(one => one.task.line > span.start && one.task.line < span.end && one.task.steps.some(step => step.status === 'waiting')) })
  }
  return { selector, now, candidates }
}

export const currentTidyCandidate = (text: string, preview: TidyPreview, candidate: TidyCandidate, s: Strings, staleMs: number = STALE_MS): TidyCandidate | undefined =>
  previewTidy(text, preview.selector, preview.now, s, staleMs).candidates.find(one => one.ref.session === candidate.ref.session && one.ref.project === candidate.ref.project && one.fingerprint === candidate.fingerprint)

// A question that waits for the person: its agent, the ids it names its session by, and whether it came by the inbox, so that a
// block of that session without the full id cannot be told by any of them.
export type Asker = { agent: string; ids: readonly string[]; isInbox: boolean }
type Owner = { agent: string; names: string[]; hasFullId: boolean }
export type OwnBlock = Owner & { span: BlockSpan; task: ProgressTask; lines: string[]; print: string }

export const agentOf = (agent: string | undefined): string => (agent || 'claude').toLowerCase()
// The session's full id: `resume=`, or the block's own id when that is longer than the short form (as `matchesSpan` reads it).
export const fullIdOf = (span: Pick<BlockSpan, 'session' | 'resume'>): string | null => span.resume ?? (span.session.length > 8 ? span.session : null)

// What Archive all under Stopped may take from a text (#2682): whole closed blocks that hold their session's one task, not
// finished (that is a Done row), and no step that asks. It counts the lines as written: a second `###` is a task of the
// person's own, and in a comment or a code fence it only keeps a block here that could go. A session id on two blocks names
// neither. `owners` are all the blocks.
export const ownBlocks = (text: string, projects: readonly ProgressProject[]): { owners: Owner[]; blocks: OwnBlock[] } => {
  const lines = linesOf(text), spans = scanBlocks(lines), uses = new Map<string, number>(), blocks: OwnBlock[] = []
  for (const span of spans) uses.set(span.session, (uses.get(span.session) ?? 0) + 1)
  const tasks = projects.flatMap(project => project.tasks)
  const owners = spans.map(span => {
    const agent = agentOf(span.agent), full = fullIdOf(span), hasFullId = full !== null
    // A card from the inbox names its session by the id a block gets from the full one, whatever id the block has.
    const owner = { agent, names: [span.session, ...(full !== null ? [full, blockId(agent, full)] : [])], hasFullId }
    const own = lines.slice(span.start, span.end + 1), [task, other] = tasks.filter(one => one.line > span.start && one.line < span.end)
    const isFinished = task === undefined || span.state === 'done' || isTaskComplete(task) || span.state !== 'working' && isWorkDone(task.steps)
    if (span.isClosed && span.session !== '' && uses.get(span.session) === 1 && task?.auto != null && other === undefined && !isFinished && own.filter(line => /^\s*###\s/.test(line)).length === 1 && !task.steps.some(step => step.status === 'waiting')) {
      blocks.push({ ...owner, span, task, lines: own, print: blockPrint(span.project, own).slice(0, 32) })
    }
    return owner
  })
  return { owners, blocks }
}

// The ones that may go now: the session has stopped, by the rule `--tidy --stopped` has, and no question of it waits. A question
// in the inbox whose session no block names (a block without the full id) keeps every block of that agent that has none.
export const stoppedBlocks = (found: ReturnType<typeof ownBlocks>, askers: readonly Asker[], now: number, staleMs: number): OwnBlock[] => {
  const keysOf = (agent: string, ids: readonly string[]): string[] => ids.filter(id => id !== '').map(id => `${agentOf(agent)}\n${id}`)
  const asked = new Set(askers.flatMap(ask => keysOf(ask.agent, ask.ids))), named = new Set(found.owners.flatMap(one => keysOf(one.agent, one.names)))
  const unnamed = new Set(askers.filter(ask => ask.isInbox && !keysOf(ask.agent, ask.ids).some(key => named.has(key))).map(ask => agentOf(ask.agent)))
  return found.blocks.filter(one => one.task.auto !== null && hasStopped(one.task.auto, now, staleMs) &&
    !keysOf(one.agent, one.names).some(key => asked.has(key)) && (one.hasFullId || !unnamed.has(one.agent)))
}
