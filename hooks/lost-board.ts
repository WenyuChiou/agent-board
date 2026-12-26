import { closingLinesOf, eolOf, HIDDEN, linesOf, manualTaskLast, scanBlocks, seenOf } from './blocks'
import type { BlockSpan } from './blocks'
import { progressTail } from './parse'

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

// One task as its lines stand in a text: an agent's block (`span`), or a task kept by hand, which begins with its title line,
// or with a step where it has none. `head` is that first line as a reader sees it, without a comment in it.
type Piece = { project: string; head: string; lines: string[]; span: BlockSpan | null; start: number; end: number }
const HEADING = /^##\s+(.+?)\s*#*\s*$/
const STEP = /^[ \t]*[-*+]\s+\[[ xX~?>!-]\]\s+/
const piecesOf = (lines: string[]): Piece[] => {
  const seen = seenOf(lines), closers = closingLinesOf(lines), spans = new Map(scanBlocks(lines).map(span => [span.start, span]))
  const pieces: Piece[] = []
  let project = ''
  for (let at = 0; at < lines.length; at += 1) {
    const line = seen[at] ?? '', span = spans.get(at) ?? null
    project = HEADING.exec(line)?.[1] ?? project
    if (span === null && !/^###\s/.test(line) && !STEP.test(line)) continue
    const end = span?.end ?? manualTaskLast(lines, seen, at, closers)
    pieces.push({ project, head: trimmed(line), lines: lines.slice(at, end + 1), span, start: at, end })
    at = end
  }
  return pieces
}
// Each character here is one byte of the text, and a letter can end with a byte that reads as a space on its own.
export const trimmed = (line: string): string => line.replace(/[ \t\r]+$/, '')
const textOf = (piece: Piece): string => piece.lines.map(trimmed).join('\n')
const isUnnamed = (piece: Piece): boolean => STEP.test(piece.head)
const titleOf = (piece: Piece): string => piece.head.replace(STEP, '- ')
// Which task here is which of the copy, the most alike first: one title can stand for several, and several can have none.
const ALIKE: ((a: Piece, b: Piece) => boolean)[] = [
  (a, b) => textOf(a) === textOf(b),
  (a, b) => a.project === b.project && titleOf(a) === titleOf(b),
  (a, b) => a.project === b.project && isUnnamed(a) && isUnnamed(b),
  (a, b) => titleOf(a) === titleOf(b),
]
// Blocks of one conversation: two reporters of an AI name it differently, and one name has one block for its next report.
const isOneConversation = (a: BlockSpan, b: BlockSpan): boolean => a.session === b.session ||
  a.resume != null && a.resume === b.resume && (a.agent || 'claude').toLowerCase() === (b.agent || 'claude').toLowerCase()
const isEndHidden = (lines: string[]): boolean => seenOf([...lines, '## End']).at(-1) === HIDDEN
// Lines that read the same when they stand alone. A comment or a fence that begins or ends outside them does not come along.
const isSound = (lines: string[], seen: string[]): boolean => !isEndHidden(lines) && seenOf(lines).every((line, at) => line === seen[at])
const isBlank = (line: string): boolean => line.trim() === ''

// The damaged text without its zeros. A last line that opens a comment would hide all that is written after it, so it goes;
// when it is the cut-off end of a block, that end is written whole. A task that is cut off at the end gets the rest of its
// lines from the copy, when one task in that project of the copy begins with the very same text (a block's first line has its
// time) and the damaged text has no second task of that name there: a guess would open a question that is answered.
const readOf = (lost: LostBoard, copy: string, olds: Piece[]): string => {
  if (lost.isAdded) return lost.after
  const eol = eolOf(lost.before), at = lost.before.lastIndexOf('\n') + 1, last = lost.before.slice(at)
  let head = lost.before
  if (last.lastIndexOf('<!--') > last.lastIndexOf('-->')) {
    const cut = progressTail(lost.before)
    head = `${head.slice(0, at)}${cut?.offset === at && cut.close !== null ? `<!-- /auto session=${cut.close} -->${eol}` : ''}`
  }
  if (!isBlank(lost.after)) return `${head}${head === '' || head.endsWith('\n') ? '' : eol}[...]${lost.after}`
  const lines = head.split(/\r?\n/), pieces = piecesOf(lines), cut = pieces.pop()
  if (cut === undefined || cut.span?.isClosed === true || !lines.slice(cut.end + 1).every(isBlank)) return head
  const from = (text: string, line: number): string => text.split('\n').slice(line).join('\n'), rest = from(head, cut.start)
  const isIn = (one: Piece): boolean => one.project === cut.project && (one.span === null) === (cut.span === null)
  const [only, ...others] = olds.filter(old => isIn(old) && !isEndHidden(old.lines) && from(copy, old.start).startsWith(rest))
  const whole = others.length > 0 || pieces.some(one => isIn(one) && titleOf(one) === (only && titleOf(only))) ? undefined : only
  // Of a block that was cut off before its title nothing would show, so the copy's older form of it is worth more.
  if (whole === undefined && (cut.span === null || cut.lines.some(line => /^###\s+\S/.test(line)))) return head
  return `${head.split('\n').slice(0, cut.start).map(line => `${line}\n`).join('')}${whole === undefined ? '' : `${whole.lines.join(eol)}${eol}`}`
}

// The board after a loss is the damaged text itself, line for line, and the last good copy only adds what that text holds
// nothing of: other conversations, other tasks kept by hand, and free lines. They come as sections of their own, on the side
// where the zeros were. So what the damaged text still says is read as before the loss, in its place and its order, and
// nothing is chosen by a time. `unused` is what the copy says otherwise about a task that the damaged text holds: the caller
// keeps it in a file.
export const restoredBoard = (copy: string, lost: LostBoard): { board: string; unused: string[] } => {
  const lines = linesOf(copy), seen = seenOf(lines), olds = piecesOf(lines), own = readOf(lost, copy, olds), unused: string[] = []
  if (isBlank(own)) return { board: copy, unused }
  const ownLines = own.split(/\r?\n/), mine = piecesOf(ownLines), has = new Set(ownLines.map(trimmed))
  const lostTasks = olds.filter(old => old.span === null)
  let hands = mine.filter(piece => piece.span === null)
  for (const isMatch of ALIKE) {
    hands = hands.filter(piece => {
      const at = lostTasks.findIndex(old => isMatch(old, piece))
      if (at >= 0) lostTasks.splice(at, 1)
      return at < 0
    })
  }
  const isLost = (old: Piece): boolean => old.span === null ? lostTasks.includes(old) : !mine.some(piece => piece.span !== null && isOneConversation(piece.span, old.span!))
  const starts = new Map(olds.map(old => [old.start, old])), here = new Set(mine.map(textOf))
  const sections: { heading: string[]; free: string[]; tasks: string[] }[] = [{ heading: [], free: [], tasks: [] }]
  let run: number[] = []
  for (let at = 0; at <= lines.length; at += 1) {
    const piece = starts.get(at), isHeading = HEADING.test(seen[at] ?? '')
    if (at < lines.length && piece === undefined && !isHeading) { if (run.length > 0 || !isBlank(lines[at]!)) run.push(at); continue }
    while (run.length > 0 && isBlank(lines[run.at(-1)!]!)) run.pop()
    // Free lines and tasks without a title go before the other tasks of their section, so that none of them joins a task. A
    // fence or a comment stays whole.
    const free = run.map(one => lines[one]!), news = free.filter(line => !isBlank(line) && !has.has(trimmed(line)))
    const isAll = run.some(one => seen[one] === HIDDEN), text = isAll ? free : news
    if (news.length > 0) (isSound(free, run.map(one => seen[one]!)) && !isEndHidden(text) ? sections.at(-1)!.free : unused).push(...text, '')
    run = []
    if (isHeading) sections.push({ heading: [seen[at]!, ''], free: [], tasks: [] })
    if (piece === undefined) continue
    if (isLost(piece) && isSound(piece.lines, seen.slice(at, piece.end + 1))) sections.at(-1)![isUnnamed(piece) ? 'free' : 'tasks'].push(...piece.lines, '')
    else if (!here.has(textOf(piece))) unused.push(...piece.lines, '')
    at = piece.end
  }
  const isHidden = isEndHidden(ownLines), first = seenOf(ownLines).findIndex((line, at) => HEADING.test(line) && line === ownLines[at])
  let place = isBlank(lost.before) || isHidden ? first : -1
  if (place < 0) place = isHidden ? 0 : ownLines.length
  // Nothing comes after a hidden end, and before a task without a project it would give that task one.
  const isShut = isHidden && first < 0 && mine.length > 0
  const isTop = ownLines.slice(0, place).every(isBlank)
  // The lines before the copy's first heading belong at the top of a board, and nowhere else. Its tasks there have no project,
  // so they go before the first heading too: after it they would get that one.
  if (!isTop) unused.push(...sections[0]!.free.splice(0))
  const loose = !isTop && place === ownLines.length && first >= 0 ? sections[0]!.tasks.splice(0) : []
  const added = sections.flatMap(({ heading, free, tasks }) => free.length + tasks.length === 0 ? [] : [...heading, ...free, ...tasks])
  if (isShut) unused.push(...added.splice(0))
  const eol = eolOf(own), raw = own.split('\n')
  raw.splice(Math.max(first, 0), 0, ...loose.map(line => `${line}${eol.slice(0, -1)}`))
  const before = raw.slice(0, place + loose.length).join('\n')
  const whole = isTop ? '' : before.endsWith('\n') && place === ownLines.length ? before : `${before}${place === ownLines.length ? eol : '\n'}`
  const gap = added.length === 0 || whole === '' || /\n\r?\n$/.test(whole) ? '' : eol
  return { board: `${whole}${gap}${added.map(line => `${line}${eol}`).join('')}${place === ownLines.length ? '' : raw.slice(place).join('\n')}`, unused }
}
