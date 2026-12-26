import { closingLinesOf, eolOf, linesOf, manualTaskLast, scanBlocks, seenOf, twinPeers } from './blocks'
import { readable } from './parse'
import { pickTwinWinner } from './runs'

// A hard stop of the computer can leave progress.md at its full length with zero bytes where its text was (#2771): the file
// system kept the new name and size, and the text had not reached the disk. The zeros are one run. `before` and `after` are
// the text around it; `isAdded` says that `after` was written later, by a program that added to a file of zeros.
export type LostBoard = { before: string; after: string; isAdded: boolean }

// A disk loses whole sectors. So where text is left, only a run this long, or a shorter one from a sector's start to the end
// of the file, is a loss. Any other zeros are some program's own mistake: the text around them is whole, and it stays as it
// is for doctor to name (NUL_BYTES). `text` holds one character for each byte (latin1), so an index is a place on the disk.
const SECTOR = 512

export const lostBoard = (text: string): LostBoard | null => {
  const start = text.indexOf('\0')
  if (start < 0) return null
  let end = start
  while (text.charCodeAt(end) === 0) end += 1
  if (text.indexOf('\0', end) >= 0) return null
  const before = text.slice(0, start), after = text.slice(end)
  const isTail = end === text.length && start % SECTOR === 0
  if ((before + after).trim() !== '' && end - start < SECTOR && !isTail) return null
  // A program adds a heading or a whole block. Text that begins inside a block is the end of the lost text.
  const opens = after.indexOf('<!-- auto '), closes = after.indexOf('<!-- /auto ')
  const isAdded = before === '' && /^\s*(?:#{2,3} |<!-- auto )/.test(after) && (closes < 0 || (opens >= 0 && opens < closes))
  return { before, after, isAdded }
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

// Which of one conversation's blocks the board would show: of those with a time the newest, a finished or working one as
// hooks/runs.ts weighs it, and on equal terms the one that stands last here.
const shown = (blocks: readonly (readonly string[])[]): number => {
  const lines = blocks.flat(), spans = scanBlocks(lines)
  const timed = spans.filter(span => span.updated > 0)
  const pool = timed.length > 0 ? timed : spans
  const peers = twinPeers(pool, pool[0]!, readable(lines))
  // A block without a `resume` has no peers there: the newest of them.
  const best = peers.length > 0 ? pickTwinWinner(peers).span : pool.reduce((a, b) => (b.updated >= a.updated ? b : a))
  return spans.indexOf(best)
}

// The board after a loss: the last good copy, with each task that the damaged file still holds whole in the place of the
// copy's (of one conversation's blocks the one the board would show), then what was added after the zeros. Without a copy it is what the damaged file still holds. The caller keeps the
// lost text's own remains in a file, since lines that are in no whole task are not used beside a copy.
export const restoredBoard = (copy: string, lost: LostBoard): string => {
  const { lines: head, isTaskCut } = headOf(lost.before), tail = lost.isAdded ? [] : tailOf(lost.after), late = lost.isAdded ? linesOf(lost.after) : []
  const lines = copy === '' ? [...head, ...tail] : linesOf(copy)
  const there = allPieces(lines).map(piece => piece.key)
  type Found = Piece & { from: string[] }
  const textOf = (piece: Found): string[] => piece.from.slice(piece.start, piece.end + 1)
  // Each task of the damaged file that can take a place. Without a copy its head and tail are the board already.
  const found = new Map<string, Found[]>()
  for (const part of copy === '' ? [late] : [head, tail, late]) {
    for (const piece of piecesOf(part)) {
      const isLast = isTaskCut && part === head && part.slice(piece.end + 1).every(line => line.trim() === '')
      // A task kept by hand is known by its project too, and the hole may have taken that heading. One that the board holds
      // already stays as it is there when the hole may have cut this one, or when its title is there twice.
      if (piece.isHand && (piece.project === '' || there.filter(key => key === piece.key).length > (isLast ? 0 : 1))) continue
      found.set(piece.key, [...(found.get(piece.key) ?? []), { ...piece, from: part }])
    }
  }
  const base = piecesOf(lines).map(piece => ({ ...piece, from: lines }))
  const edits: { in: string[]; start: number; end: number; put: string[] }[] = []
  const drop = (piece: Found): void => { edits.push({ in: piece.from, start: piece.start, end: piece.from[piece.end + 1]?.trim() === '' ? piece.end + 1 : piece.end, put: [] }) }
  const rest: { project: string; lines: string[] }[] = []
  for (const [key, newer] of found) {
    const old = base.filter(piece => piece.key === key), all = [...old, ...newer]
    const best = newer[0]!.isHand ? all.at(-1)! : all[shown(all.map(textOf))]!
    const isNew = newer.includes(best), isLate = best.from === late
    const target = old.length === 0 ? undefined : old[newer[0]!.isHand ? 0 : shown(old.map(textOf))]
    // A conversation that was reported under another project since the copy goes there.
    const isPut = isNew && target !== undefined && (best.project === '' || best.project === target.project)
    if (isPut) edits.push({ in: lines, start: target.start, end: target.end, put: textOf(best) })
    else if (isNew) {
      if (target !== undefined) drop(target)
      if (!isLate) rest.push({ project: best.project, lines: textOf(best) })
    }
    // What was added after the zeros stays where it was added, unless it went into the copy's place or lost to another.
    for (const piece of newer.filter(one => one.from === late && (one !== best || isPut))) drop(piece)
  }
  // From the end of each, so the places of the others stay.
  for (const edit of edits.sort((a, b) => b.start - a.start)) edit.in.splice(edit.start, edit.end - edit.start + 1, ...edit.put)
  // The rest of what was added keeps its order; a heading with nothing left under it goes.
  const kept = late.filter((line, at) => !/^## /.test(line) || late.slice(at + 1).find(next => next.trim() !== '')?.startsWith('## ') === false)
  // A block whose heading the hole took comes first, so under the board's last project: better there than nowhere.
  for (const { project, lines: piece } of rest.sort((a, b) => Number(a.project === '') - Number(b.project === ''))) kept.unshift(...(project === '' ? [] : [`## ${project}`, '']), ...piece, '')
  while (kept[0]?.trim() === '') kept.shift()
  while (lines.at(-1)?.trim() === '') lines.pop()
  const all = kept.some(line => line.trim() !== '') ? [...lines, ...(lines.length > 0 ? [''] : []), ...kept] : lines
  const eol = eolOf(copy + lost.before + lost.after)
  return all.length === 0 ? '' : `${all.map(line => line.replace(/\r$/, '')).join(eol)}${eol}`
}
