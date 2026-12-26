import { closingLinesOf, eolOf, HIDDEN, linesOf, manualTaskLast, scanBlocks, seenOf } from './blocks'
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

// A reader of the board sees letters, and `text` holds one character for each byte: a line is read as letters before anything
// is looked for in it. A line that the zeros cut inside a letter stays as it is.
const asRead = (line: string): string => {
  if (!/[\x80-\xff]/.test(line)) return line
  try { return decodeURIComponent(line.replace(/[%\x80-\xff]/g, one => `%${one.charCodeAt(0).toString(16)}`)) } catch { return line }
}

// One task as its lines stand in a text: an agent's block (`span`), or a task kept by hand, which begins with its title line,
// or with a step where it has none (`title` is empty). `heading` is the line of its project's heading, -1 without one.
type Piece = { heading: number; title: string; lines: string[]; steps: string[]; span: BlockSpan | null; start: number; end: number }
const HEADING = /^##\s+(.+?)\s*#*\s*$/
const TITLE = /^###\s+(.+?)\s*#*\s*$/
const STEP = /^[ \t]*[-*+]\s+\[[ xX~?>!-]\]\s+/
const piecesOf = (lines: string[]): Piece[] => {
  const read = lines.map(asRead), seen = seenOf(read), closers = closingLinesOf(read), spans = new Map(scanBlocks(read).map(span => [span.start, span]))
  const pieces: Piece[] = []
  let heading = -1
  for (let at = 0; at < lines.length; at += 1) {
    const line = seen[at] ?? '', span = spans.get(at) ?? null
    if (HEADING.test(line)) heading = at
    if (span === null && !TITLE.test(line) && !STEP.test(line)) continue
    const end = span?.end ?? manualTaskLast(read, seen, at, closers)
    const steps = seen.slice(at, end + 1).filter(one => STEP.test(one)).map(one => one.replace(STEP, '').trim())
    pieces.push({ heading, title: TITLE.exec(line)?.[1] ?? '', lines: lines.slice(at, end + 1), steps, span, start: at, end })
    at = end
  }
  return pieces
}
// Blocks of one conversation: two reporters of an AI name it differently, and one name has one block for its next report.
const isOneConversation = (a: BlockSpan, b: BlockSpan): boolean => a.session === b.session ||
  a.resume != null && a.resume === b.resume && (a.agent || 'claude').toLowerCase() === (b.agent || 'claude').toLowerCase()
// The end of a comment or a fence that begins in these lines is outside them, for a reader of the board or for a reporter,
// which reads one character for each byte.
const isOpen = (lines: string[]): boolean => [lines, lines.map(asRead)].some(one => seenOf([...one, '## End']).at(-1) === HIDDEN)
const isBlank = (line: string): boolean => line.trim() === ''
// Each character here is one byte of the text, and a letter can end with a byte that reads as a space on its own.
export const trimmed = (line: string): string => line.replace(/[ \t\r]+$/, '')
const upTo = (text: string, line: number): string => text.split('\n').slice(0, line).map(one => `${one}\n`).join('')

// The damaged text without its zeros. A last line that opens a comment would hide all that is written after it, so it goes.
// Three things that the zeros cut off at the end are made whole: a block gets its last line, so that its next report takes
// the place of all of it; a block without a title yet, and a title of the copy without a step yet, show nothing here, so
// they go and the copy's own form of them comes back.
const readOf = (lost: LostBoard, olds: Piece[]): string => {
  if (lost.isAdded) return lost.after
  const eol = eolOf(lost.before), at = lost.before.lastIndexOf('\n') + 1, last = lost.before.slice(at)
  const head = last.lastIndexOf('<!--') > last.lastIndexOf('-->') ? lost.before.slice(0, at) : lost.before
  if (!isBlank(lost.after)) return `${head}${head === '' || head.endsWith('\n') ? '' : eol}[...]${lost.after}`
  const lines = head.split(/\r?\n/), cut = piecesOf(lines).at(-1)
  if (cut === undefined || cut.span?.isClosed === true || !lines.slice(cut.end + 1).every(isBlank)) return head
  if (cut.span === null) return cut.end === cut.start && cut.title !== '' && olds.some(old => old.span === null && old.lines[0]!.startsWith(cut.lines[0]!)) ? upTo(head, cut.start) : head
  return cut.lines.some(line => TITLE.test(asRead(line))) ? `${upTo(head, cut.end)}${cut.lines.at(-1)!}${eol}<!-- /auto session=${cut.span.session} -->${eol}` : upTo(head, cut.start)
}

// The board after a loss is the damaged text itself, line for line. The last good copy only adds what that text says nothing
// of: whole blocks of other conversations, and whole tasks kept by hand with a title that is not there. They come at the end,
// as sections of their own. Nothing is matched by likeness and nothing is chosen by a time, since a wrong guess would open a
// question that is answered. All else that only the copy has is `unused`: the caller keeps it in a file.
export const restoredBoard = (copy: string, lost: LostBoard): { board: string; unused: string[] } => {
  const lines = linesOf(copy), olds = piecesOf(lines), own = readOf(lost, olds), unused: string[] = [], added: string[] = []
  if (isBlank(own)) return { board: copy, unused }
  const ownLines = own.split(/\r?\n/), read = ownLines.map(asRead), seen = seenOf(read), mine = piecesOf(ownLines), here = new Set(ownLines.map(trimmed))
  const titles = new Set(mine.flatMap(one => one.span === null ? one.title : [])), spans = mine.flatMap(one => one.span ?? [])
  // What a hole left of a task that lost its beginning: steps without a title of their own, and the last line of a block.
  const loose = new Set([...mine, ...piecesOf(lost.after.split(/\r?\n/))].flatMap(one => one.span === null && one.title === '' ? one.steps : []))
  const ends = new Set(seen.flatMap(line => /<!--\s*\/auto\s+session=(\S+)/.exec(line)?.[1] ?? []))
  const isHere = (old: Piece): boolean => old.steps.some(step => loose.has(step)) ||
    (old.span === null ? old.title === '' || titles.has(old.title) : ends.has(old.span.session) || spans.some(one => isOneConversation(one, old.span!)))
  // Nothing comes after an end that a comment or a fence hides: there the added part goes before the first project.
  const place = !isOpen(ownLines) ? ownLines.length : seen.findIndex((line, at) => HEADING.test(line) && line === read[at])
  const keep = (part: string[]): void => {
    if (part.every(line => isBlank(line) || here.has(trimmed(line)))) return
    for (const line of part) if (!isBlank(line)) unused.push(line)
    unused.push('')
  }
  const told = lines.map(asRead), shown = seenOf(told)
  const free = (from: number, to: number): string[] => lines.slice(from, to).filter((_, at) => !HEADING.test(told[from + at]!) || shown[from + at] !== told[from + at])
  let next = 0, heading = -1
  for (const old of olds) {
    keep(free(next, old.start))
    next = old.end + 1
    const title = lines[old.heading]
    if (place < 0 || title === undefined || !HEADING.test(seenOf([asRead(title)])[0]!) || isOpen([title]) || old.span?.isClosed === false || isHere(old) || isOpen(old.lines)) { keep(old.lines); continue }
    if (heading !== old.heading) added.push(title, '')
    heading = old.heading
    added.push(old.lines.join('\n'), '')
  }
  keep(free(next, lines.length))
  if (added.length === 0) return { board: own, unused }
  const eol = eolOf(own), text = `${added.join('\n').split('\n').join(eol)}${eol}`
  if (place < ownLines.length) return { board: `${upTo(own, place)}${text}${own.split('\n').slice(place).join('\n')}`, unused }
  return { board: `${own}${own.endsWith('\n') ? '' : eol}${/\n\r?\n$/.test(own) ? '' : eol}${text}`, unused }
}
