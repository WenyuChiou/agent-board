import type { ProgressMirror } from '../types'
import { ZH_TW } from './i18n'
import type { Strings } from './i18n'
import { headingOf, linesOf, renderAutoBlock, scanBlocks } from './blocks'
import type { UndoRecord } from './undo'
import { withoutStamp } from './done-stamp'
import { sha256 } from './sha256'

// A finished task that the board archived while its session was still open stays archived (#2548). The session goes on
// writing its block: after a turn, after a model call that names the task, after a check on the pull request. When what
// it would write is the very block the board archived for that session, only its updated time is new, so the write is not
// made. A block that differs in any line (a new step, a step no longer done, another state) is written as before.
//
// The board notes what it archived in one small file beside progress.md: the session, and a hash of the block's project and
// lines. The session's write is skipped only when the file holds that session with that hash, so another session's or
// project's identical block is never taken for it, and the month the archive sits in does not matter. A file that cannot be
// read says nothing, and the block is written. Undo takes the note out.

// The lines of the block between its markers. The board may put a hidden date on a finished step when it archives (#922);
// the lines are compared without it.
const plain = (line: string): string => withoutStamp(line.trimEnd())

export const blockBody = (mirror: ProgressMirror, s: Strings = ZH_TW): string[] => renderAutoBlock(mirror, s).slice(1, -1).map(plain)

// What names one archived block: the heading of its project and its lines between the markers.
export const blockHash = (heading: string, body: readonly string[]): string => sha256(JSON.stringify([heading, body]))

export const mirrorHash = (mirror: ProgressMirror, s: Strings = ZH_TW): string => blockHash(headingOf(mirror.project, s), blockBody(mirror, s))

export type ArchivedNote = { session: string; hash: string; at: number }

export const archivedNotesPath = (progressPath: string): string => `${progressPath.replace(/\.md$/i, '')}-archived-sessions.json`

// Notes older than this, or beyond the newest KEEP_MAX, drop out when one is added.
export const KEEP_DAYS = 90
export const KEEP_MAX = 200

export const parseNotes = (text: string): ArchivedNote[] => {
  try {
    const data: unknown = JSON.parse(text)
    const list = data !== null && typeof data === 'object' && Array.isArray((data as { notes?: unknown }).notes) ? (data as { notes: unknown[] }).notes : []
    return list.flatMap(item => {
      if (item === null || typeof item !== 'object') return []
      const one = item as Record<string, unknown>
      return typeof one.session === 'string' && typeof one.hash === 'string' && typeof one.at === 'number' && Number.isFinite(one.at) ? [{ session: one.session, hash: one.hash, at: one.at }] : []
    })
  } catch {
    return []
  }
}

export const renderNotes = (notes: readonly ArchivedNote[]): string => JSON.stringify({ version: 1, notes }) + '\n'

const same = (a: { session: string; hash: string }, b: { session: string; hash: string }): boolean => a.session === b.session && a.hash === b.hash

export const addNotes = (notes: readonly ArchivedNote[], added: ReadonlyArray<{ session: string; hash: string }>, now: number): ArchivedNote[] => {
  const kept = notes.filter(note => now - note.at <= KEEP_DAYS * 86_400_000 && !added.some(one => same(one, note)))
  return [...kept, ...added.map(one => ({ ...one, at: now }))].slice(-KEEP_MAX)
}

export const dropNotes = (notes: readonly ArchivedNote[], gone: ReadonlyArray<{ session: string; hash: string }>): ArchivedNote[] =>
  notes.filter(note => !gone.some(one => same(one, note)))

export const hasNote = (notes: readonly ArchivedNote[], session: string, hash: string, now: number): boolean =>
  notes.some(note => same(note, { session, hash }) && now - note.at <= KEEP_DAYS * 86_400_000)

// The finished blocks `before` holds that `after` no longer does, by the session that wrote each. Called with the two texts
// of one archive write; a block another write leaves in place is not named.
export const archivedBlocksOf = (before: string, after: string): Array<{ session: string; hash: string }> => {
  const lines = linesOf(before)
  const left = new Set(scanBlocks(linesOf(after)).map(span => `${span.session}\0${span.project}`))
  return scanBlocks(lines).flatMap(span =>
    span.isClosed && span.session !== '' && !left.has(`${span.session}\0${span.project}`)
      ? [{ session: span.session, hash: blockHash(span.project, lines.slice(span.start + 1, span.end).map(plain)) }]
      : [])
}

// The blocks an Undo record puts back, in the same form, so their notes can go.
export const undoneBlocksOf = (record: UndoRecord): Array<{ session: string; hash: string }> => {
  const own = record.kind === 'archive' && record.session !== null && record.session !== '' && record.blockLines.length >= 2
    ? [{ session: record.session, hash: blockHash(record.project, record.blockLines.slice(1, -1).map(plain)) }]
    : []
  return [...own, ...(record.twinNext === undefined ? [] : undoneBlocksOf(record.twinNext))]
}
