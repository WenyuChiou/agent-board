import { eolOf, linesOf, scanBlocks } from './blocks'
import type { BlockSpan } from './blocks'

// A hard stop of the computer can leave progress.md at its full length with zero bytes where its text was (#2771): the file
// system kept the new name and size, and the text had not reached the disk. The zeros are one run. What stands before them is
// the start of the newest text, and what stands after them was written later, by a program that added to the file as it was.
// Both are newer than the last good copy.
export type LostBoard = { before: string; after: string }

// A disk writes whole sectors, so a run this long inside the text is a hole too. A shorter one in the middle is some
// program's own mistake: the text around it is whole, and it stays for doctor to name (NUL_BYTES).
const SECTOR = 512

export const lostBoard = (text: string): LostBoard | null => {
  const first = text.indexOf('\0')
  if (first < 0) return null
  const last = text.lastIndexOf('\0')
  let end = first
  while (text.charCodeAt(end) === 0) end += 1
  if (end !== last + 1) return null
  const before = text.slice(0, first), after = text.slice(end)
  return before.trim() === '' || after.trim() === '' || end - first >= SECTOR ? { before, after } : null
}

const keyOf = (span: BlockSpan): string => `${(span.agent || 'claude').toLowerCase()}\0${span.resume ?? span.session}`
type Block = { project: string; lines: string[] }
const blocksOf = (lines: readonly string[]): { span: BlockSpan; key: string }[] =>
  scanBlocks(lines).filter(span => span.isClosed).map(span => ({ span, key: keyOf(span) }))

// The board after a loss: the last good copy, with each task block that the damaged file still holds whole in the place of the
// copy's block of the same conversation, then what was written after the zeros and is no such block (a task kept by hand).
// Lines before the zeros that are in no whole block are not used, since the copy has their older form; the caller keeps them.
export const restoredBoard = (copy: string, lost: LostBoard): string => {
  const eol = eolOf(copy === '' ? lost.after : copy)
  const newer = new Map<string, Block>()
  for (const part of [lost.before, lost.after]) {
    const lines = linesOf(part)
    for (const { span, key } of blocksOf(lines)) newer.set(key, { project: span.project, lines: lines.slice(span.start, span.end + 1) })
  }
  const lines = linesOf(copy)
  const placed = new Set<string>()
  for (const { span, key } of blocksOf(lines).reverse()) {
    const block = newer.get(key)
    if (block === undefined) continue
    lines.splice(span.start, span.end - span.start + 1, ...block.lines)
    placed.add(key)
  }
  // The rest of what came after the zeros keeps its order; a heading with nothing left under it goes.
  const late = linesOf(lost.after)
  for (const { span, key } of blocksOf(late).reverse()) if (placed.has(key)) late.splice(span.start, span.end - span.start + 1)
  const kept = late.filter((line, at) => !/^## /.test(line) || late.slice(at + 1).find(next => next.trim() !== '')?.startsWith('## ') === false)
  for (const { span, key } of blocksOf(linesOf(lost.before))) {
    const block = newer.get(key)
    if (placed.has(key) || block === undefined || blocksOf(late).some(one => one.key === key)) continue
    kept.unshift(`## ${span.project}`, '', ...block.lines, '')
  }
  while (kept[0]?.trim() === '') kept.shift()
  while (lines.at(-1)?.trim() === '') lines.pop()
  const all = kept.some(line => line.trim() !== '') ? [...lines, ...(lines.length > 0 ? [''] : []), ...kept] : lines
  return all.length === 0 ? '' : `${all.map(line => line.replace(/\r$/, '')).join(eol)}${eol}`
}
