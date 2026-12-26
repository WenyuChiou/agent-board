import { closingLinesOf, eolOf, linesOf, manualTaskLast, scanBlocks, seenOf } from './blocks'
import type { BlockSpan } from './blocks'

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

// One task as its lines stand in a text: an agent's closed block (`span`), or a task kept by hand, known by its project and
// its title line.
type Piece = { from: string[]; project: string; title: string; span: BlockSpan | null; start: number; end: number }
const allPieces = (from: string[]): Piece[] => {
  const seen = seenOf(from), spans = scanBlocks(from), closers = closingLinesOf(from)
  const pieces: Piece[] = []
  let project = ''
  for (let at = 0; at < from.length; at += 1) {
    const line = seen[at] ?? ''
    const span = spans.find(one => one.start === at)
    if (span !== undefined) {
      if (span.isClosed) pieces.push({ from, project: span.project, title: '', span, start: at, end: span.end })
      at = span.end
      continue
    }
    project = /^##\s+(.+?)\s*#*\s*$/.exec(line)?.[1] ?? project
    if (!/^###\s/.test(line)) continue
    const end = manualTaskLast(from, seen, at, closers)
    pieces.push({ from, project, title: line.trim(), span: null, start: at, end })
    at = end
  }
  return pieces
}
// The same task kept by hand, or blocks of one conversation: by its full id, or by the short one where a block has no other.
const isSame = (a: Piece, b: Piece): boolean => {
  if (a.span === null || b.span === null) return a.span === b.span && a.project === b.project && a.title === b.title
  if ((a.span.agent || 'claude').toLowerCase() !== (b.span.agent || 'claude').toLowerCase()) return false
  return a.span.resume != null && b.span.resume != null ? a.span.resume === b.span.resume : a.span.session === b.span.session
}
// A title that a project holds twice names neither task.
const piecesOf = (from: string[]): Piece[] =>
  allPieces(from).filter((piece, _at, all) => piece.span !== null || all.filter(one => isSame(one, piece)).length === 1)
const textOf = (piece: Piece): string[] => piece.from.slice(piece.start, piece.end + 1).map(line => line.replace(/\r$/, ''))
const newestOf = (pieces: readonly Piece[]): number => Math.max(0, ...pieces.map(piece => piece.span?.updated ?? 0))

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

// The board after a loss: the last good copy, then what was added after the zeros. What the damaged file still holds whole goes
// before the copy: a task kept by hand, and a conversation with all the blocks that stand there. So nothing is put together
// from an old block and a new one, and the board reads such a conversation as it reads a whole file. The copy's blocks stay
// only when one of them is newer, or when the damaged file holds nothing that the copy does not. Without a copy the board is
// what the damaged file still holds. The caller keeps the lost text's own remains in a file, since lines that are in no whole
// task are not used beside a copy.
export const restoredBoard = (copy: string, lost: LostBoard): string => {
  const { lines: head, isTaskCut } = headOf(lost.before), tail = lost.isAdded ? [] : tailOf(lost.after), late = lost.isAdded ? linesOf(lost.after) : []
  const lines = copy === '' ? [...head, ...tail] : linesOf(copy)
  const there = allPieces(lines), groups: Piece[][] = []
  for (const part of copy === '' ? [] : [head, tail, late]) {
    for (const piece of piecesOf(part)) {
      // A task kept by hand is known by its project too, and the hole may have taken that heading. One that the board holds
      // already stays as it is there when the hole may have cut this one, or when its title is there twice.
      const isLast = isTaskCut && part === head && part.slice(piece.end + 1).every(line => line.trim() === '')
      if (piece.span === null && (piece.project === '' || there.filter(one => isSame(one, piece)).length > (isLast ? 0 : 1))) continue
      const group = groups.find(one => one.some(other => isSame(other, piece)))
      if (group === undefined) groups.push([piece])
      else group.push(piece)
    }
  }
  const edits: { in: string[]; start: number; end: number; put: string[] }[] = []
  const put = (piece: Piece, text: string[]): void => {
    const isGap = text.length === 0 && piece.from[piece.end + 1]?.trim() === ''
    edits.push({ in: piece.from, start: piece.start, end: piece.end + (isGap ? 1 : 0), put: text })
  }
  const rest: { project: string; text: string[] }[] = []
  let base = piecesOf(lines)
  for (const group of groups) {
    const olds = base.filter(old => group.some(piece => isSame(old, piece)))
    base = base.filter(piece => !olds.includes(piece))
    // One title on both sides of the hole is one task: the last stands.
    const news = group[0]!.span === null ? group.slice(-1) : group
    const isHeld = news.every(piece => olds.some(old => textOf(old).join('\n') === textOf(piece).join('\n')))
    const isCopys = isHeld || (newestOf(news) > 0 && newestOf(olds) > newestOf(news))
    // The new blocks take the place of an old one, except those that were reported under another project since the copy.
    const target = isCopys ? undefined : olds.find(old => news.some(piece => piece.project === old.project)) ?? olds[0]
    const here = target === undefined ? [] : news.filter(piece => piece.project === '' || piece.project === target.project)
    if (!isCopys) for (const old of olds) put(old, old === target ? here.flatMap((piece, at) => [...(at === 0 ? [] : ['']), ...textOf(piece)]) : [])
    for (const piece of news) {
      // What was added after the zeros stays where it was added, unless the copy's place took it or the copy has a newer one.
      if (piece.from === late) { if (isCopys || here.includes(piece)) put(piece, []) }
      else if (!isCopys && !here.includes(piece)) rest.push({ project: piece.project, text: textOf(piece) })
    }
  }
  // From the end of each, so the places of the others stay.
  for (const edit of edits.sort((a, b) => b.start - a.start)) edit.in.splice(edit.start, edit.end - edit.start + 1, ...edit.put)
  // The rest of what was added keeps its order; a heading with nothing left under it goes.
  const kept = late.filter((line, at) => !/^## /.test(line) || late.slice(at + 1).find(next => next.trim() !== '')?.startsWith('## ') === false)
  // A block whose heading the hole took comes first, so under the board's last project: better there than nowhere.
  for (const { project, text } of rest.sort((a, b) => Number(a.project === '') - Number(b.project === ''))) kept.unshift(...(project === '' ? [] : [`## ${project}`, '']), ...text, '')
  while (kept[0]?.trim() === '') kept.shift()
  while (lines.at(-1)?.trim() === '') lines.pop()
  const all = kept.some(line => line.trim() !== '') ? [...lines, ...(lines.length > 0 ? [''] : []), ...kept] : lines
  const eol = eolOf(copy + lost.before + lost.after)
  return all.length === 0 ? '' : `${all.map(line => line.replace(/\r$/, '')).join(eol)}${eol}`
}
