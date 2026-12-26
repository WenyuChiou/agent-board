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
// The copy and a damaged board are put together only when no line of them can be read in two ways. A code fence, a comment that
// stands before other text or goes over more than one line, and a wide space before the first word of a line are taken
// differently by a reader and by a reporter, or once the zeros took their other end. A comment alone on its line, or at the
// end of one, hides nothing else.
const isPlain = (text: string): boolean => linesOf(text).map(asRead).every(line => {
  const rest = line.replace(/<!--(?!-?>)(?:(?!<!--|-->).)*-->\s*$/, '')
  return !/^\s*(?:```|~~~)|<!--|-->/.test(rest) && !/[\r\u2028\u2029]|^(?:[^\p{L}\p{N}]*\[[xX]\])?[^\p{L}\p{N}]*[^\S \t]/u.test(line)
})
const isBlank = (line: string): boolean => line.trim() === ''
// Each character here is one byte of the text, and a letter can end with a byte that reads as a space on its own.
export const trimmed = (line: string): string => line.replace(/[ \t\r]+$/, '')
const upTo = (text: string, line: number): string => text.split('\n').slice(0, line).map(one => `${one}\n`).join('')

// The text before the zeros. A comment that its last line opens would hide all that is written after it, so it goes. The words
// before it on that line show on the board, and they stay.
const headOf = (before: string): string => {
  const at = before.lastIndexOf('<!--')
  return at > Math.max(before.lastIndexOf('-->'), before.lastIndexOf('\n')) ? before.slice(0, at) : before
}

// The damaged text without its zeros. Three things that the zeros cut off at the end are made whole: a block gets its last
// line, so that its next report takes the place of all of it; a block without a title yet, and a title of the copy without a
// step yet, show nothing here, so they go and the copy's own form of them comes back.
const readOf = (lost: LostBoard, head: string, olds: Piece[]): string => {
  if (lost.isAdded) return lost.after
  const eol = eolOf(lost.before)
  if (!isBlank(lost.after)) return `${head}${head === '' || head.endsWith('\n') ? '' : eol}[...]${lost.after}`
  const lines = head.split(/\r?\n/), cut = piecesOf(lines).at(-1)
  if (cut === undefined || cut.span?.isClosed === true || !lines.slice(cut.end + 1).every(isBlank)) return head
  if (cut.span === null) return cut.end === cut.start && cut.title !== '' && olds.some(old => old.span === null && old.heading >= 0 && old.lines[0]!.startsWith(cut.lines[0]!)) ? upTo(head, cut.start) : head
  return cut.lines.some(line => TITLE.test(line)) ? `${upTo(head, cut.end)}${cut.lines.at(-1)!}${eol}<!-- /auto session=${cut.span.session} -->${eol}` : upTo(head, cut.start)
}

// A file of nothing but zeros becomes the last good copy. After any other loss the board is the damaged text itself, line for
// line, and the copy only adds what that text says nothing of: whole blocks of other conversations, and whole tasks kept by
// hand with a title that is not there. They come at the end, as sections of their own. Nothing is matched by likeness and
// nothing is chosen by a time, since a wrong guess would open a question that is answered. All else that only the copy has is
// `unused`: the caller keeps it in a file. Null: there is no copy (it is empty then), one of the two is not plain, or the line
// that a hole begins in goes on after it, so that no part of it says what the line was. The damaged file stays for a person to
// see to, and the caller keeps all of the copy.
export const restoredBoard = (copy: string, lost: LostBoard): { board: string; unused: string[] } | null => {
  const head = headOf(lost.before), unused: string[] = [], added: string[] = []
  if (isBlank((copy === '' ? lost.before : head) + lost.after)) return { board: copy, unused }
  if (copy === '' || !lost.isAdded && !isBlank(lost.after.split('\n', 1)[0]!) || ![copy, head, lost.after].every(isPlain)) return null
  const lines = linesOf(copy), olds = piecesOf(lines), own = readOf(lost, head, olds)
  if (isBlank(own)) return { board: copy, unused }
  const ownLines = own.split(/\r?\n/), mine = piecesOf(ownLines), here = new Set(ownLines.map(trimmed))
  const titles = new Set(mine.flatMap(one => one.span === null ? one.title : [])), spans = mine.flatMap(one => one.span ?? [])
  // What a hole left of a task that lost its beginning: steps without a title of their own, and the last line of a block.
  const loose = new Set([...mine, ...piecesOf(lost.after.split(/\r?\n/))].flatMap(one => one.span === null && one.title === '' ? one.steps : []))
  const ends = new Set(ownLines.flatMap(line => /<!--\s*\/auto\s+session=(\S+)/.exec(line)?.[1] ?? []))
  const isHere = (old: Piece): boolean => old.steps.some(step => loose.has(step)) ||
    (old.span === null ? old.title === '' || titles.has(old.title) : ends.has(old.span.session) || spans.some(one => isOneConversation(one, old.span!)))
  const keep = (part: string[]): void => {
    if (part.every(line => isBlank(line) || here.has(trimmed(line)))) return
    for (const line of part) if (!isBlank(line)) unused.push(line)
    unused.push('')
  }
  const keepFree = (from: number, to: number): void => keep(lines.slice(from, to).filter(line => !HEADING.test(line) || line.includes('<!--')))
  let next = 0, heading = -1
  for (const old of olds) {
    keepFree(next, old.start)
    next = old.end + 1
    const title = lines[old.heading]
    if (title === undefined || old.span?.isClosed === false || isHere(old)) { keep(old.lines); continue }
    if (heading !== old.heading) added.push(title, '')
    heading = old.heading
    added.push(old.lines.join('\n'), '')
  }
  keepFree(next, lines.length)
  if (added.length === 0) return { board: own, unused }
  const eol = eolOf(own)
  return { board: `${own}${own.endsWith('\n') ? '' : eol}${/\n\r?\n$/.test(own) ? '' : eol}${added.join('\n').split('\n').join(eol)}${eol}`, unused }
}
