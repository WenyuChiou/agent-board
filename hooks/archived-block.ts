import type { ProgressMirror } from '../types'
import { ZH_TW } from './i18n'
import type { Strings } from './i18n'
import { linesOf, matchesSpan, renderAutoBlock, scanBlocks, shortId, writtenResume } from './blocks'
import type { BlockSpan } from './blocks'
import { parseAttrs } from './parse'
import type { UndoRecord } from './undo'
import { withoutStamp } from './done-stamp'
import { sha256 } from './sha256'

// A finished task that the board archived while its session was still open stays archived (#2548). The session goes on
// writing its block: after a turn, after a model call that names the task, after a check on the pull request. When what
// it would write is the very block the board archived for that session, only its updated time is new, so the write is not
// made. A block that differs in any line (a new step, a step no longer done, another state or branch or pull request line)
// is another block and is written as before.
//
// The board notes what it archived in one small file beside progress.md: the session as the block's marker names it (agent,
// short id, and the full `resume` id when there is one, matched the way `matchesSpan` matches), and a hash of the lines
// between the markers (the heading is not in it, so the heading a block sits under never matters). Both the archive side (the
// block on disk) and the session side (the mirror it would write) get their key from `noteFor`, so the two cannot drift.
//
// A note ends by an event, never by time (a session can stay open for months): Undo, a newer note for the same session, or
// the session writing a changed block. A count cap is only a size guard. Only Claude Code's own blocks (not runs) get notes.
// A file that is torn, unreadable or of another version is never written over by an add; it says nothing, and the block is
// written, which is how it was before this fix.

// The lines of the block between its markers. The board may put a hidden date on a finished step when it archives (#922);
// the lines are compared without it.
const plain = (line: string): string => withoutStamp(line.trimEnd())

export const blockBody = (mirror: ProgressMirror, s: Strings = ZH_TW): string[] => renderAutoBlock(mirror, s).slice(1, -1)

export type NoteKey = { agent: string; session: string; resume: string | null; hash: string }
export type ArchivedNote = NoteKey & { at: number }

// The one place a key is made: who wrote the block (as its marker names it) and what its lines are.
export const noteFor = (who: { agent?: string | undefined; session: string; resume?: string | null | undefined }, body: readonly string[]): NoteKey =>
  ({ agent: (who.agent || 'claude').toLowerCase(), session: who.session, resume: who.resume ?? null, hash: sha256(JSON.stringify(body.map(plain))) })

// What the session would write now, and what the board read off the disk: the same function with the same fields.
// A completed Task list keeps its 'done' body here even while a follow-up turn writes state=working (#2548, #2667).
export const mirrorNote = (mirror: ProgressMirror, s: Strings = ZH_TW): NoteKey => {
  const isDoneList = mirror.tasks.length > 0 && mirror.tasks.every(task => task.status === 'completed') && (mirror.backgroundJobs ?? 0) === 0
  return noteFor({ agent: mirror.agent, session: shortId(mirror.sessionId), resume: writtenResume(mirror) }, blockBody(isDoneList ? { ...mirror, state: 'done' } : mirror, s))
}
export const spanNote = (lines: readonly string[], span: Pick<BlockSpan, 'session' | 'agent' | 'resume' | 'start' | 'end'>): NoteKey =>
  noteFor(span, lines.slice(span.start + 1, span.end))

export const archivedNotesPath = (progressPath: string): string => `${progressPath.replace(/\.md$/i, '')}-archived-sessions.json`

// Only a size guard: far more than the finished blocks of the Claude sessions one board holds at once.
export const NOTES_MAX = 2000

// The notes of a file text; [] for no file or an empty one, null for text that is not a whole version-1 file (torn, unreadable,
// another version), which no write may replace.
export const parseNotes = (text: string): ArchivedNote[] | null => {
  if (text.trim() === '') return []
  try {
    const data: unknown = JSON.parse(text)
    if (data === null || typeof data !== 'object' || (data as { version?: unknown }).version !== 1 || !Array.isArray((data as { notes?: unknown }).notes)) return null
    const notes: ArchivedNote[] = []
    for (const item of (data as { notes: unknown[] }).notes) {
      if (item === null || typeof item !== 'object') return null
      const one = item as Record<string, unknown>
      if (typeof one.agent !== 'string' || typeof one.session !== 'string' || typeof one.hash !== 'string' || typeof one.at !== 'number' || !Number.isFinite(one.at)) return null
      if (one.resume !== null && typeof one.resume !== 'string') return null
      notes.push({ agent: one.agent, session: one.session, resume: one.resume, hash: one.hash, at: one.at })
    }
    return notes
  } catch {
    return null
  }
}

const render = (notes: readonly ArchivedNote[]): string => JSON.stringify({ version: 1, notes }) + '\n'
const sameSession = (a: NoteKey, b: NoteKey): boolean => a.agent === b.agent && a.session === b.session && a.resume === b.resume
export const sameBlock = (a: NoteKey, b: NoteKey): boolean => sameSession(a, b) && a.hash === b.hash

// The file text after adding notes, or null when nothing is to be written (nothing to add, or a file that is not readable).
// Adding again is the same result but the time; a newer note for a session replaces that session's older ones.
export const addNotes = (text: string, added: readonly NoteKey[], now: number): string | null => {
  const notes = parseNotes(text)
  if (notes === null || added.length === 0) return null
  return render([...notes.filter(note => !added.some(one => sameSession(one, note))), ...added.map(one => ({ ...one, at: now }))].slice(-NOTES_MAX))
}

export const dropNotes = (text: string, gone: readonly NoteKey[]): string | null => {
  const notes = parseNotes(text)
  const kept = notes?.filter(note => !gone.some(one => sameBlock(one, note)))
  return notes === null || kept === undefined || kept.length === notes.length ? null : render(kept)
}

// The session writes a block that differs from what it was noted for: its notes end.
export const dropOwnNotes = (text: string, mirror: ProgressMirror, s: Strings = ZH_TW): string | null => {
  const notes = parseNotes(text)
  const hash = mirrorNote(mirror, s).hash
  const kept = notes?.filter(note => !(matchesSpan(note, mirror) && note.hash !== hash))
  return notes === null || kept === undefined || kept.length === notes.length ? null : render(kept)
}

// Whether the board archived this very block for this session.
export const hasNote = (text: string, mirror: ProgressMirror, s: Strings = ZH_TW): boolean => {
  const hash = mirrorNote(mirror, s).hash
  return parseNotes(text)?.some(note => matchesSpan(note, mirror) && note.hash === hash) ?? false
}

// A Claude Code session's own block: other agents' blocks and runs get no note.
const isOwn = (lines: readonly string[], span: BlockSpan): boolean =>
  span.isClosed && span.session !== '' && (span.agent || 'claude').toLowerCase() === 'claude' && parseAttrs(lines[span.start] ?? '').origin !== 'run'

const notesIn = (lines: readonly string[]): NoteKey[] => scanBlocks(lines).filter(span => isOwn(lines, span)).map(span => spanNote(lines, span))

// The blocks `before` holds that `after` no longer does, as notes. Called with the two texts of one archive write; a block
// another write leaves in place is not named.
export const archivedNotesOf = (before: string, after: string): NoteKey[] => {
  const left = notesIn(linesOf(after))
  return notesIn(linesOf(before)).filter(note => !left.some(one => sameBlock(one, note)))
}

// The blocks an Undo record puts back, in the same form, so their notes can go.
export const undoneNotesOf = (record: UndoRecord): NoteKey[] => [
  ...(record.kind === 'archive' ? notesIn(record.blockLines) : []),
  ...(record.twinNext === undefined ? [] : undoneNotesOf(record.twinNext)),
]
