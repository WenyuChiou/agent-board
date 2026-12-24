import { closingLinesOf, eolOf, linesOf, manualTaskLast, scanBlocks, seenOf } from './blocks'
import type { Strings } from './i18n'
import { localStamp } from './journal'
import { progressTail } from './parse'

// One copy of progress.md is kept beside it, so a board that a hard stop of the computer left full of zeros comes back
// (#2771). A report makes it again when it is older than COPY_AGE_MS; a press on the board makes it again at once, so a
// tick or a task moved to the archive is not undone. Only a whole board is copied: with text, without a zero byte and
// without a last task that a writer cut off. A copy that cannot be made is no reason to fail a report or a press. The
// board's own script (scripts/last-good.ts) and the pane (hooks/register.tsx) share the copy and these rules.
export const COPY_AGE_MS = 5 * 60_000
export const copyPath = (progress: string): string => `${progress}.last-good`
// When the board was last put back, and how old the copy was; `copyAt` is null when there was none.
export const restoredPath = (progress: string): string => `${progress.replace(/\.md$/i, '')}-restored.json`
export const restoredNote = (now: number, copyAt: string | null): string => `${JSON.stringify({ version: 1, at: new Date(now).toISOString(), copyAt })}\n`
// The person is told for a day: what a restore could not know (a task kept by hand and changed since the copy) shows only
// when somebody looks for it. `at` is when the board was put back, null while it is still damaged.
const TOLD_MS = 24 * 60 * 60_000
export type Told = { at: number | null; copyAt: string | null }
export const toldOf = (note: string): Told | null => {
  try {
    const { version, at, copyAt } = JSON.parse(note) as { version?: unknown; at?: unknown; copyAt?: unknown }
    return version === 1 ? { at: Date.parse(String(at)), copyAt: copyAt === null ? null : String(copyAt) } : null
  } catch { return null }
}
export const lostLines = (told: Told | null, now: number, s: Strings): string[] => {
  if (told === null || (told.at !== null && !(now >= told.at && now - told.at < TOLD_MS))) return []
  if (told.copyAt === null) return [s.boardPartLost]
  const at = Date.parse(told.copyAt)
  return Number.isNaN(at) ? [] : [s.boardRestored(localStamp(at))]
}
export const isWhole = (text: string): boolean => text.trim() !== '' && !text.includes('\0') && progressTail(text) === null

// A hard stop of the computer can leave progress.md at its full length with zero bytes where its text was (#2771): the file
// system kept the new name and size, and the text had not reached the disk. The zeros are one run. `before` and `after` are
// the text around it; `isAdded` says that `after` was written later, by a program that added to a file of zeros.
export type LostBoard = { before: string; after: string; isAdded: boolean }

// A disk loses whole sectors. So where text is left, only a run this long, or a shorter one from a sector's start to the end
// of the file, is a loss. Any other zeros are some program's own mistake: the text around them is whole, and it stays as it
// is for doctor to name (NUL_BYTES). `text` holds one character for each byte (latin1), so an index is a place on the disk.
const SECTOR = 512

export const lostBoard = (text: string, isSectorStart = (start: number): boolean => start % SECTOR === 0): LostBoard | null => {
  const start = text.indexOf('\0')
  if (start < 0) return null
  let end = start
  while (text.charCodeAt(end) === 0) end += 1
  if (text.indexOf('\0', end) >= 0) return null
  const before = text.slice(0, start), after = text.slice(end)
  const isTail = end === text.length && isSectorStart(start)
  if ((before + after).trim() !== '' && end - start < SECTOR && !isTail) return null
  // A program adds a heading or a whole block. Text that begins inside a block is the end of the lost text.
  const opens = after.indexOf('<!-- auto '), closes = after.indexOf('<!-- /auto ')
  const isAdded = before === '' && /^\s*(?:#{2,3} |<!-- auto )/.test(after) && (closes < 0 || (opens >= 0 && opens < closes))
  return { before, after, isAdded }
}

// The same for text that was read as UTF-8, whose characters take one to four bytes. A character that the zeros cut in two
// reads as one U+FFFD, which stands for the one to three bytes left of it and would take three itself.
export const lostText = (text: string): LostBoard | null => lostBoard(text, start => {
  const bytes = new TextEncoder().encode(text.slice(0, start)).length
  return (text[start - 1] === '\uFFFD' ? [0, 1, 2] : [0]).some(fewer => (bytes - fewer) % SECTOR === 0)
})

// What is left of a lost board's own text, or null when nothing is.
export const remainsOf = (lost: LostBoard): string | null => {
  const parts = [lost.before, ...(lost.isAdded ? [] : [lost.after])].filter(part => part.trim() !== '')
  return parts.length === 0 ? null : parts.join('\n')
}

// One task as its lines stand in the file: an agent's closed block, known by its conversation, or a task kept by hand, known
// by its project and title.
type Piece = { key: string; project: string; start: number; end: number; isHand: boolean }
const allPieces = (lines: readonly string[]): Piece[] => {
  const seen = seenOf(lines), spans = scanBlocks(lines), closers = closingLinesOf(lines)
  const pieces: Piece[] = []
  let project = ''
  for (let at = 0; at < lines.length; at += 1) {
    const line = seen[at] ?? ''
    const span = spans.find(one => one.start === at)
    if (span !== undefined) {
      if (span.isClosed) pieces.push({ key: `${(span.agent || 'claude').toLowerCase()}\0${span.resume ?? span.session}`, project: span.project, start: at, end: span.end, isHand: false })
      at = span.end
      continue
    }
    project = /^##\s+(.+?)\s*#*\s*$/.exec(line)?.[1] ?? project
    if (!/^###\s/.test(line)) continue
    const end = manualTaskLast(lines, seen, at, closers)
    pieces.push({ key: `\0${project}\0${line.trim()}`, project, start: at, end, isHand: true })
    at = end
  }
  return pieces
}
// A title that a project holds twice names neither task.
const piecesOf = (lines: readonly string[]): Piece[] =>
  allPieces(lines).filter((piece, _at, all) => !piece.isHand || all.filter(one => one.key === piece.key).length === 1)

// What of the lost text can be read on its own: before the hole all but a block and a line that it cuts off, after it what
// follows the first line and the block that this line may stand in. The hole may have cut the last task kept by hand too,
// which nothing in it shows, unless a block began after it (`isTaskCut`).
const headOf = (before: string): { lines: string[]; isTaskCut: boolean } => {
  const lines = linesOf(before.slice(0, before.lastIndexOf('\n') + 1))
  const open = scanBlocks(lines).find(span => !span.isClosed)
  return open === undefined ? { lines, isTaskCut: true } : { lines: lines.slice(0, open.start), isTaskCut: false }
}
const tailOf = (after: string): string[] => {
  const lines = linesOf(after).slice(1)
  const closes = lines.findIndex(line => line.startsWith('<!-- /auto ')), opens = lines.findIndex(line => line.startsWith('<!-- auto '))
  return closes >= 0 && (opens < 0 || closes < opens) ? lines.slice(closes + 1) : lines
}

// The board after a loss: the last good copy, with each task that the damaged file still holds whole in the place of the
// copy's, then what was added after the zeros. Without a copy it is what the damaged file still holds. The caller keeps the
// lost text's own remains in a file, since lines that are in no whole task are not used beside a copy.
export const restoredBoard = (copy: string, lost: LostBoard): string => {
  const { lines: head, isTaskCut } = headOf(lost.before), tail = lost.isAdded ? [] : tailOf(lost.after), late = lost.isAdded ? linesOf(lost.after) : []
  const lines = copy === '' ? [...head, ...tail] : linesOf(copy)
  const there = allPieces(lines).map(piece => piece.key)
  const newer = new Map<string, { project: string; lines: string[] }>()
  for (const part of [head, tail, late]) {
    for (const piece of piecesOf(part)) {
      const isLast = isTaskCut && part === head && part.slice(piece.end + 1).every(line => line.trim() === '')
      // A task kept by hand is known by its project too, and the hole may have taken that heading. One that the board holds
      // already stays as it is there when the hole may have cut this one, or when its title is there twice.
      if (piece.isHand && (piece.project === '' || there.filter(key => key === piece.key).length > (isLast ? 0 : 1))) continue
      newer.set(piece.key, { project: piece.project, lines: part.slice(piece.start, piece.end + 1) })
    }
  }
  const placed = new Set<string>()
  for (const { key, start, end } of piecesOf(lines).reverse()) {
    const piece = newer.get(key)
    if (piece === undefined) continue
    lines.splice(start, end - start + 1, ...piece.lines)
    newer.delete(key)
    placed.add(key)
  }
  // The rest of what was added keeps its order; a heading with nothing left under it goes.
  for (const { key, start, end } of piecesOf(late).reverse()) {
    if (placed.has(key)) late.splice(start, end - start + 1)
    else newer.delete(key)
  }
  const kept = late.filter((line, at) => !/^## /.test(line) || late.slice(at + 1).find(next => next.trim() !== '')?.startsWith('## ') === false)
  // A block whose heading the hole took comes first, so under the board's last project: better there than nowhere.
  const rest = [...newer.values()].sort((a, b) => Number(a.project === '') - Number(b.project === ''))
  for (const { project, lines: piece } of rest) kept.unshift(...(project === '' ? [] : [`## ${project}`, '']), ...piece, '')
  while (kept[0]?.trim() === '') kept.shift()
  while (lines.at(-1)?.trim() === '') lines.pop()
  const all = kept.some(line => line.trim() !== '') ? [...lines, ...(lines.length > 0 ? [''] : []), ...kept] : lines
  const eol = eolOf(copy + lost.before + lost.after)
  return all.length === 0 ? '' : `${all.map(line => line.replace(/\r$/, '')).join(eol)}${eol}`
}
