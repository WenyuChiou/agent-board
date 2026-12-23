import { type BlockSpan, closingLinesOf, eolOf, linesOf, manualTaskLast, removeSpans, scanBlocks, seenOf, shortId } from './blocks'
import { readable } from './parse'
import { sha256 } from './sha256'
import { agentOf, fullIdOf } from './tidy'

const TASK = /^###\s+(.+?)\s*#*\s*$/, PROJECT = /^##\s+(.+?)\s*#*\s*$/
export type UndoKind = 'archive' | 'done'
export type UndoSpan = {
  kind: UndoKind; title: string; project: string; session: string | null; start: number; end: number; spans?: readonly BlockSpan[]
  // With several spans (a press that took more than one row): each span's own title and session (null for a hand-kept task), and
  // for a hand-kept task the last line it keeps, without the blank lines that leave with it.
  owners?: ReadonlyArray<{ title: string; session: string | null; last?: number }>
  archiveFile?: string; archiveAfter?: string; archiveEntries?: readonly string[]; journalFile?: string; journalLines?: ReadonlyArray<readonly [string, number]>
}
export type UndoRecord = {
  kind: UndoKind; title: string; project: string; session: string | null; before: string; afterHash: string
  blockLines: readonly string[]; sectionIdx: number; secDropped: boolean; afterSections: number; isUnplaced: boolean
  afterSessionFps: readonly string[]; afterBlockFp: string | null; occurrence: number; titleCount: number; afterTitleCount: number
  nextProject: string | null; nextProjectIdx: number; nextItemAnchor: string | null; anchorIdx: number; anchorTotal: number
  archiveFile?: string; archiveEntries: readonly string[]; archiveTargets: ReadonlyArray<readonly [number, string]>
  journalFile?: string; journalLines: ReadonlyArray<readonly [string, number]>; twinNext?: UndoRecord
  // The whole blocks one Archive all took (#2682), each as it was read, instead of the one task the fields above describe.
  blocks?: ReadonlyArray<{ project: string; session: string; lines: readonly string[] }>
}
export type UndoOutcome = { ok: true; text: string } | { ok: false; reason: 'changed' | 'gone' }
export type ArchiveUndoOutcome = { ok: true; text: string } | { ok: false; reason: 'changed' }
type Sec = { heading: number; end: number }

const headName = (line: string | undefined): string => PROJECT.exec(line ?? '')?.[1] ?? ''
const sectionsOf = (seen: readonly string[], project: string): Sec[] => {
  const heads = seen.flatMap((line, i) => PROJECT.test(line) ? [i] : [])
  if (project === '') return [{ heading: -1, end: heads[0] ?? seen.length }]
  return heads.flatMap((h, idx) => headName(seen[h]) === project ? [{ heading: h, end: heads[idx + 1] ?? seen.length }] : [])
}
const sectionItemStarts = (lines: readonly string[], seen: readonly string[], sec: Sec): number[] => {
  const spans = scanBlocks(lines), out: number[] = []
  for (let i = sec.heading + 1; i < sec.end;) {
    const owned = spans.find(s => i >= s.start && i <= s.end)
    if (owned !== undefined) { out.push(owned.start); i = owned.end + 1; continue }
    if (TASK.test(seen[i] ?? '')) out.push(i); i += 1
  }
  return out
}
const manualRangesIn = (lines: readonly string[], seen: readonly string[], sec: Sec | undefined) => {
  if (sec === undefined) return []
  const spans = scanBlocks(lines), closers = closingLinesOf(lines), slots: Array<{ start: number; end: number; heading: string }> = []
  for (let i = sec.heading + 1; i < sec.end;) {
    const owned = spans.find(s => i >= s.start && i <= s.end)
    if (owned !== undefined) { i = owned.end + 1; continue }
    const heading = TASK.exec(seen[i] ?? '')?.[1]
    if (heading === undefined) { i += 1; continue }
    const last = Math.min(manualTaskLast(lines, seen, i, closers), sec.end - 1); slots.push({ start: i, end: last, heading }); i = last + 1
  }
  return slots
}
const blockFp = (project: string, lines: readonly string[]): string => sha256(JSON.stringify([project, lines]))
const sessionFps = (lines: readonly string[], session: string): string[] =>
  scanBlocks(lines).filter(b => b.session === session).map(b => `${b.project}\0${b.isClosed ? 1 : 0}\0${blockFp(b.project, lines.slice(b.start, b.end + 1))}`)
const archiveStarts = (lines: readonly string[]): number[] => readable(lines).flatMap((l, i) => l !== null && /^##\s/.test(l) ? [i] : [])
const archiveTargetsOf = (archiveAfter: string | undefined, entries: readonly string[]): ReadonlyArray<readonly [number, string]> => {
  if (archiveAfter === undefined || entries.length === 0) return []
  const lines = archiveAfter.replace(/\r\n/g, '\n').split('\n'), starts = archiveStarts(lines), targets: Array<readonly [number, string]> = []
  for (let ceiling = starts.length - 1, e = entries.length - 1; e >= 0; e -= 1) {
    const needle = entries[e]!.replace(/\r\n/g, '\n').replace(/\n+$/, ''); if (needle === '') continue
    let found = -1
    for (let i = ceiling; i >= 0; i -= 1) if (lines.slice(starts[i]!, starts[i + 1] ?? lines.length).join('\n').replace(/\n+$/, '') === needle) { found = i; break }
    if (found < 0) return []
    targets.push([found, needle]); ceiling = found - 1
  }
  return targets.sort((a, b) => b[0] - a[0])
}

const buildRecord = (before: string, after: string, span: UndoSpan): UndoRecord => {
  if (span.spans !== undefined && span.spans.length > 1) {
    const bLines = linesOf(before), bBlocks = scanBlocks(bLines)
    const todo = span.spans.map((one, at) => ({ one, at })).sort((a, b) => b.one.start - a.one.start).map(({ one, at }) => {
      const raw = bLines.slice(one.start, one.end + 1).join('\n')
      return { one, at, raw, occ: bBlocks.filter(b => b.start < one.start && b.project === one.project && bLines.slice(b.start, b.end + 1).join('\n') === raw).length }
    })
    let cur = before, chain: UndoRecord | undefined
    for (let i = 0; i < todo.length; i += 1) {
      const { one, at, raw, occ } = todo[i]!, isLast = i === todo.length - 1, cLines = linesOf(cur), owner = span.owners?.[at]
      const live = scanBlocks(cLines).filter(b => b.project === one.project && cLines.slice(b.start, b.end + 1).join('\n') === raw)[occ] ?? one
      const nextText = isLast ? after : removeSpans(cur, [live])
      const step = buildRecord(cur, nextText, { kind: 'archive', title: owner?.title ?? span.title, project: live.project, session: owner === undefined ? live.session : owner.session, start: live.start, end: owner?.last ?? live.end, ...(isLast ? { archiveFile: span.archiveFile, archiveAfter: span.archiveAfter, archiveEntries: span.archiveEntries } : {}) })
      chain = chain === undefined ? step : { ...step, twinNext: chain }; cur = nextText
    }
    return chain!
  }
  const beforeLines = linesOf(before), beforeSeen = seenOf(beforeLines), afterLines = linesOf(after), afterSeen = seenOf(afterLines)
  const allHeads = beforeSeen.flatMap((line, i) => PROJECT.test(line) ? [i] : [])
  const encHead = [...allHeads].reverse().find(h => h < span.start), proj = encHead === undefined ? '' : headName(beforeSeen[encHead])
  const beforeSecs = sectionsOf(beforeSeen, proj), afterSecs = sectionsOf(afterSeen, proj)
  const sectionIdx = Math.max(0, beforeSecs.findIndex(s => span.start > s.heading && span.start < s.end))
  const beforeSec = beforeSecs[sectionIdx], afterSessionFps = span.session === null ? [] : sessionFps(afterLines, span.session)
  let afterBlockFp: string | null = null, occurrence = 1, titleCount = 1, afterTitleCount = 0, secDropped = false, outSectionIdx = sectionIdx
  let nextProject: string | null = null, nextProjectIdx = 0, nextItemAnchor: string | null = null, anchorIdx = 0, anchorTotal = 0
  if (span.kind === 'done') {
    const afterSec = afterSecs[sectionIdx]
    const list = span.session !== null ? scanBlocks(afterLines).filter(one => one.session === span.session).map(one => ({ start: one.start, end: one.end, ok: one.isClosed, project: one.project })) : manualRangesIn(afterLines, afterSeen, afterSec).filter(one => one.heading === span.title).map(one => ({ start: one.start, end: one.end, ok: true, project: proj }))
    titleCount = list.length; const idx = list.findIndex(one => one.start === span.start && one.ok); occurrence = idx >= 0 ? idx + 1 : 1
    afterBlockFp = idx >= 0 ? blockFp(list[idx]!.project, afterLines.slice(list[idx]!.start, list[idx]!.end + 1)) : null
  } else {
    const keptHeads = allHeads.filter((h, idx) => headName(beforeSeen[h]) !== proj || beforeLines.slice(h + 1, allHeads[idx + 1] ?? beforeLines.length).some((l, k) => (h + 1 + k < span.start || h + 1 + k > span.end) && l.trim() !== ''))
    // The press may keep a heading the section's last task leaves empty, when dropping it would change how later lines read
    // (a heading that closes a comment, #2499): the section counts as dropped only when the file after the press lost it.
    secDropped = proj !== '' && (beforeSec === undefined || !keptHeads.includes(beforeSec.heading) && afterSecs.length < beforeSecs.length)
    outSectionIdx = proj === '' || secDropped || beforeSec === undefined ? sectionIdx : keptHeads.filter(h => h < beforeSec.heading && headName(beforeSeen[h]) === proj).length
    const afterSec = afterSecs[outSectionIdx]
    if (!secDropped && span.session === null) afterTitleCount = manualRangesIn(afterLines, afterSeen, afterSec).filter(one => one.heading === span.title).length
    if (secDropped && beforeSec !== undefined) {
      const nextHead = keptHeads.find(h => h >= beforeSec.end)
      if (nextHead !== undefined) { nextProject = beforeSeen[nextHead]!; nextProjectIdx = keptHeads.filter(h => h < beforeSec.heading && beforeSeen[h] === nextProject).length }
    } else if (!secDropped && beforeSec !== undefined && afterSec !== undefined) {
      const afterItems = sectionItemStarts(afterLines, afterSeen, afterSec), beforeItems = sectionItemStarts(beforeLines, beforeSeen, beforeSec), next = beforeItems.find(i => i > span.end)
      if (next !== undefined) { nextItemAnchor = beforeLines[next]!; anchorIdx = beforeItems.filter(k => k < span.start && beforeLines[k] === nextItemAnchor).length; anchorTotal = afterItems.filter(k => afterLines[k] === nextItemAnchor).length }
    }
  }
  return {
    kind: span.kind, title: span.title, project: proj, session: span.session, before, afterHash: sha256(after),
    blockLines: beforeLines.slice(span.start, span.end + 1), sectionIdx: outSectionIdx, secDropped, afterSections: afterSecs.length,
    isUnplaced: false,
    afterSessionFps, afterBlockFp, occurrence, titleCount, afterTitleCount, nextProject, nextProjectIdx, nextItemAnchor, anchorIdx, anchorTotal,
    ...(span.archiveFile === undefined ? {} : { archiveFile: span.archiveFile }), archiveEntries: span.archiveEntries ?? [], archiveTargets: archiveTargetsOf(span.archiveAfter, span.archiveEntries ?? []),
    ...(span.journalFile === undefined ? {} : { journalFile: span.journalFile }), journalLines: span.journalLines ?? [],
  }
}

const spliceReplaced = (current: string, start: number, end: number, replacement: readonly string[]): string => {
  const eol = eolOf(current), lines = linesOf(current); lines.splice(start, end - start + 1, ...replacement)
  return lines.join(eol) + (lines.length > 0 && (current.endsWith('\n') || current === '') ? eol : '')
}

const insertRestoredBlock = (current: string, record: UndoRecord): string | null => {
  const eol = eolOf(current), lines = linesOf(current), seen = seenOf(lines), block = [...record.blockLines], secs = sectionsOf(seen, record.project)
  if (!record.secDropped) {
    const sec = secs[record.sectionIdx]; if (sec === undefined) return null
    let at = sec.end; while (at > sec.heading + 1 && (lines[at - 1] ?? '').trim() === '') at -= 1
    if (record.nextItemAnchor !== null) {
      const matches = sectionItemStarts(lines, seen, sec).filter(k => lines[k] === record.nextItemAnchor)
      if (matches.length !== record.anchorTotal || matches[record.anchorIdx] === undefined) return null
      at = matches[record.anchorIdx]!
    }
    lines.splice(at, 0, ...(at > sec.heading + 1 && (lines[at - 1] ?? '').trim() !== '' ? [''] : []), ...block, ...(at < lines.length && (lines[at] ?? '').trim() !== '' ? [''] : []))
    return lines.join(eol) + eol
  }
  const heading = `## ${record.project}`
  if (record.nextProject !== null) {
    const matches = seen.flatMap((line, i) => line === record.nextProject ? [i] : []); if (record.nextProjectIdx >= matches.length) return null
    const nextAt = matches[record.nextProjectIdx]!; lines.splice(nextAt, 0, ...(nextAt > 0 && (lines[nextAt - 1] ?? '').trim() !== '' ? [''] : []), heading, ...block, ''); return lines.join(eol) + eol
  }
  return (lines.length === 0 ? [heading, ...block] : [...lines, ...(lines.at(-1)?.trim() === '' ? [] : ['']), heading, ...block]).join(eol) + eol
}

const applySingleUndo = (current: string, record: UndoRecord, isReplay = false): UndoOutcome => {
  const lines = linesOf(current), seen = seenOf(lines), secs = sectionsOf(seen, record.project)
  if (record.kind === 'done') {
    const list = record.session !== null
      ? scanBlocks(lines).filter(one => one.session === record.session).map(one => ({ start: one.start, end: one.end, ok: one.isClosed, same: JSON.stringify(sessionFps(lines, record.session!)) === JSON.stringify(record.afterSessionFps) }))
      : manualRangesIn(lines, seen, secs[record.sectionIdx]).filter(one => one.heading === record.title).map(one => ({ start: one.start, end: one.end, ok: true, same: blockFp(record.project, lines.slice(one.start, one.end + 1)) === record.afterBlockFp }))
    if (list.length === 0) return { ok: false, reason: 'gone' }
    const target = list[record.occurrence - 1]
    if (secs.length !== record.afterSections || (record.session === null && list.length !== record.titleCount) || target === undefined || !target.ok || record.afterBlockFp === null || !target.same) return { ok: false, reason: 'changed' }
    return { ok: true, text: sha256(current) === record.afterHash ? record.before : spliceReplaced(current, target.start, target.end, record.blockLines) }
  }
  if (secs.length !== record.afterSections) return { ok: false, reason: 'changed' }
  if (record.session !== null && JSON.stringify(sessionFps(lines, record.session)) !== JSON.stringify(record.afterSessionFps)) return { ok: false, reason: 'changed' }
  if (record.session === null && !record.secDropped && manualRangesIn(lines, seen, secs[record.sectionIdx]).filter(one => one.heading === record.title).length !== record.afterTitleCount) return { ok: false, reason: 'changed' }
  if (!isReplay && sha256(current) === record.afterHash) return { ok: true, text: record.before }
  // A record that did not pass its check at the press (recordUndo) refuses after another write rather than put a task
  // under the wrong heading (#2499, owner's call on #2512); Undo right after the press is the byte-identical case above.
  if (record.isUnplaced) return { ok: false, reason: 'changed' }
  const restored = insertRestoredBlock(current, record)
  return restored === null ? { ok: false, reason: 'changed' } : { ok: true, text: restored }
}

// Reverts the recorded press onto `current` progress text, keeping unrelated edits
// added meanwhile and refusing if the target block moved, changed, or vanished.
export const applyUndo = (current: string, record: UndoRecord, isReplay = false): UndoOutcome => {
  if (record.blocks !== undefined) return restoreBlocks(current, record, record.blocks)
  let text = current
  for (let cur: UndoRecord | undefined = record; cur !== undefined; cur = cur.twinNext) {
    const res = applySingleUndo(text, cur, isReplay)
    if (!res.ok) return res
    text = res.text
  }
  return { ok: true, text }
}

// What a restore is judged by: the lines that are not blank, without a plain heading that holds nothing (Undo after another
// write spaces a task its own way, and does not bring back a section of the project's name that was already empty). A plain
// heading counts by its name: Undo writes a heading it brings back as `## name`, as for `## alpha ##` (docs/FORMAT.md).
const judged = (text: string): string => {
  const lines = linesOf(text), seen = seenOf(lines)
  return lines.flatMap((line, at) => {
    if (line.trim() === '') return []
    if (line !== seen[at] || !PROJECT.test(line)) return [line]
    let next = at + 1; while (next < lines.length && (lines[next] ?? '').trim() === '') next += 1
    return next < lines.length && !PROJECT.test(seen[next] ?? '') ? [`## ${headName(line)}`] : []
  }).join('\n')
}

// The owner's call on #2512 (fail closed): with two or more sections of a project's name, a record cannot say for sure which
// section its task came from once another write has moved things, so Undo after another write refuses whatever the layout.
const hasTwinSection = (record: UndoRecord): boolean => {
  for (let one: UndoRecord | undefined = record; one !== undefined; one = one.twinNext) {
    if (one.project !== '' && sectionsOf(seenOf(linesOf(one.before)), one.project).length > 1) return true
  }
  return false
}

// Captures the minimum baseline needed to restore one Archive or Confirm done action
// safely, refusing if that task, its sibling/section placement, or archive entry changed after.
// An Archive record of a project with two or more sections of its name is kept for Undo right after the press only (the
// owner's call on #2512). Any other Archive record is tried at once (#2499): put back the way Undo works after another write,
// on the very file the press left, it must give the file the press read; a record that does not is kept for Undo right
// after the press only.
export const recordUndo = (before: string, after: string, span: UndoSpan): UndoRecord => {
  const record = buildRecord(before, after, span)
  if (span.kind !== 'archive') return record
  if (hasTwinSection(record)) return { ...record, isUnplaced: true }
  const replayed = applyUndo(after, record, true)
  return replayed.ok && judged(replayed.text) === judged(before) ? record : { ...record, isUnplaced: true }
}

// The record of one Archive all (#2682): hundreds of blocks in one step, where recordUndo tries every block on the whole file.
export const recordBlocks = (before: string, after: string, spans: readonly BlockSpan[], archive: Pick<UndoSpan, 'archiveFile' | 'archiveAfter' | 'archiveEntries'>): UndoRecord => {
  const lines = linesOf(before), seen = seenOf(lines), projects = [...new Set(spans.map(one => one.project))], entries = archive.archiveEntries ?? []
  return {
    kind: 'archive', title: '', project: '', session: null, before, afterHash: sha256(after), blockLines: [], sectionIdx: 0, secDropped: false, afterSections: 0,
    isUnplaced: projects.some(one => sectionsOf(seen, one).length !== 1), afterSessionFps: [], afterBlockFp: null, occurrence: 1, titleCount: 1, afterTitleCount: 0,
    nextProject: null, nextProjectIdx: 0, nextItemAnchor: null, anchorIdx: 0, anchorTotal: 0, journalLines: [],
    ...(archive.archiveFile === undefined ? {} : { archiveFile: archive.archiveFile }), archiveEntries: entries, archiveTargets: archiveTargetsOf(archive.archiveAfter, entries),
    blocks: spans.map(one => ({ project: one.project, session: one.session, lines: lines.slice(one.start, one.end + 1) })),
  }
}

// Undo of that press. Right after it, the file as it was, byte for byte. After another write, every block goes to the end of its
// project's section, and the result must read as `current` with exactly those blocks added; a session that is on the board
// again, or a project with two sections of its name (the owner's call on #2512), refuses the whole Undo. A block that was not
// there before the press is such a session by the rule of `matchesSpan`: the same AI and the same full id, or the same short id
// when one of the two has no full id.
const restoreBlocks = (current: string, record: UndoRecord, blocks: NonNullable<UndoRecord['blocks']>): UndoOutcome => {
  if (sha256(current) === record.afterHash) return { ok: true, text: record.before }
  const changed = { ok: false, reason: 'changed' } as const, eol = eolOf(current), lines = linesOf(current), seen = seenOf(lines)
  const names = new Set(blocks.map(one => one.session)), byProject = new Map<string, string[]>(), old = scanBlocks(linesOf(record.before))
  const fullOf = (one: BlockSpan): string => `${agentOf(one.agent)}\n${fullIdOf(one) ?? ''}`, shortOf = (one: BlockSpan): string => `${agentOf(one.agent)}\n${shortId(one.session)}`
  const pairOf = (one: BlockSpan): string => `${one.session}\n${fullOf(one)}`, was = new Set(old.map(pairOf)), left = old.filter(one => names.has(one.session))
  const fulls = new Set(left.filter(one => fullIdOf(one) !== null).map(fullOf)), shorts = new Set(left.map(shortOf)), bare = new Set(left.filter(one => fullIdOf(one) === null).map(shortOf))
  const isBack = (one: BlockSpan): boolean => names.has(one.session) || !was.has(pairOf(one)) && (fulls.has(fullOf(one)) || (fullIdOf(one) === null ? shorts : bare).has(shortOf(one)))
  if (record.isUnplaced || scanBlocks(lines).some(isBack)) return changed
  for (const one of blocks) byProject.set(one.project, [...(byProject.get(one.project) ?? []), '', ...one.lines])
  const places = [...byProject].map(([project, own]) => ({ project, own, secs: sectionsOf(seen, project) }))
  if (places.some(one => one.secs.length > 1)) return changed
  // From the last section to the first, so a line number stays right until its section is reached; a new section goes last.
  const isNew = (one: typeof places[number]): boolean => one.secs.length === 0
  for (const one of places.filter(isNew)) lines.push('', `## ${one.project}`, ...one.own)
  for (const { own, secs: [sec] } of places.filter(one => !isNew(one)).sort((a, b) => b.secs[0]!.end - a.secs[0]!.end)) {
    let at = sec!.end; while (at > sec!.heading + 1 && (lines[at - 1] ?? '').trim() === '') at -= 1
    lines.splice(at, 0, ...own, ...((lines[at] ?? '').trim() === '' ? [] : ['']))
  }
  const text = lines.join(eol) + eol, now = linesOf(text), back = scanBlocks(now).filter(one => names.has(one.session))
  const isSame = (one: BlockSpan | undefined, was: typeof blocks[number]): boolean => one !== undefined && one.isClosed && one.project === was.project && now.slice(one.start, one.end + 1).join('\n') === was.lines.join('\n')
  const isWhole = back.length === blocks.length && blocks.every(was => isSame(back.find(one => one.session === was.session), was))
  return isWhole && judged(removeSpans(text, back)) === judged(current) ? { ok: true, text } : changed
}

// Removes the exact entries written to `progress-archive-*.md` by an Archive
// press, refusing if any recorded entry (including duplicates) was edited or removed since.
export const applyArchiveUndo = (currentArchive: string, record: UndoRecord, archiveTitle: string): ArchiveUndoOutcome => {
  if (record.archiveEntries.length === 0) return { ok: true, text: currentArchive }
  const eol = eolOf(currentArchive), lines = currentArchive.replace(/\r\n/g, '\n').split('\n')
  if (record.archiveTargets.length > 0) {
    for (const [idx, needle] of record.archiveTargets) {
      const sNow = archiveStarts(lines), end = sNow[idx + 1] ?? lines.length
      if (idx < 0 || idx >= sNow.length || lines.slice(sNow[idx]!, end).join('\n').replace(/\n+$/, '') !== needle) return { ok: false, reason: 'changed' }
      lines.splice(sNow[idx]!, end - sNow[idx]!)
    }
  } else {
    for (const raw of [...record.archiveEntries].reverse()) {
      const needle = raw.replace(/\r\n/g, '\n').replace(/\n+$/, ''); if (needle === '') continue
      const sNow = archiveStarts(lines), found = (() => { for (let i = sNow.length - 1; i >= 0; i -= 1) if (lines.slice(sNow[i]!, sNow[i + 1] ?? lines.length).join('\n').replace(/\n+$/, '') === needle) return i; return -1 })()
      if (found < 0) return { ok: false, reason: 'changed' }
      lines.splice(sNow[found]!, (sNow[found + 1] ?? lines.length) - sNow[found]!)
    }
  }
  while (lines.length > 0 && lines.at(-1) === '') lines.pop()
  const compact = lines.join('\n')
  return { ok: true, text: compact.trim() === '' || compact.trim() === archiveTitle.trim() ? '' : `${compact}\n`.replace(/\n/g, eol) }
}
