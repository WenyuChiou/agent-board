import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { open, rename, stat, unlink } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { progressTail } from '../hooks/parse'
import { lostBoard, restoredBoard } from '../hooks/lost-board'
import { localStamp } from '../hooks/journal'
import type { Strings } from '../hooks/i18n'

// One copy of progress.md is kept beside it, so a board that a hard stop of the computer left full of zeros comes back
// (#2771). A report makes it again when it is older than COPY_AGE_MS; a press on the board makes it again at once, so a
// tick or a task moved to the archive is not undone. Only a whole board is copied: with text, without a zero byte and
// without a last task that a writer cut off. A copy that cannot be made is no reason to fail a report or a press.
export const COPY_AGE_MS = 5 * 60_000
export const copyPath = (progress: string): string => `${progress}.last-good`
// When the board was last put back, and how old the copy was: `{version, at, copyAt}`, `copyAt` null when there was none.
export const restoredPath = (progress: string): string => `${progress.replace(/\.md$/i, '')}-restored.json`

const isWhole = (text: string): boolean => text.trim() !== '' && !text.includes('\0') && progressTail(text) === null
// The name of a leftover here is one that doctor already knows as the board's own.
const temporary = (progress: string): string => `${progress}.${process.pid}.${randomUUID()}.tmp`

const place = (progress: string, file: string, bytes: Buffer): void => {
  const temp = temporary(progress)
  const fd = openSync(temp, 'wx', 0o600)
  try {
    try {
      writeFileSync(fd, bytes)
      fsyncSync(fd)
    } finally { closeSync(fd) }
    renameSync(temp, file)
  } catch (error) {
    try { unlinkSync(temp) } catch {}
    throw error
  }
}

export const isLastGoodDue = (progress: string, now: number): boolean => {
  try {
    const age = now - statSync(copyPath(progress)).mtimeMs
    return age >= COPY_AGE_MS || age < 0
  } catch { return true }
}

export const keepCopy = (progress: string, bytes: Buffer): void => {
  try { if (isWhole(bytes.toString('utf8'))) place(progress, copyPath(progress), bytes) } catch {}
}

// The page server's own: it answers every message on one event loop, so the disk is waited for beside it. One at a time,
// in order. A press in a terminal may make its own copy meanwhile; so this one carries the time of its board, and gives way
// to a newer one.
let copying: Promise<void> = Promise.resolve()
export const keepCopyLater = (progress: string, bytes: Buffer): void => {
  if (!isWhole(bytes.toString('utf8'))) return
  const at = new Date()
  copying = copying.then(async () => {
    const temp = temporary(progress)
    try {
      const handle = await open(temp, 'wx', 0o600)
      try {
        await handle.writeFile(bytes)
        await handle.utimes(at, at)
        await handle.sync()
      } finally { await handle.close() }
      const there = await stat(copyPath(progress)).catch(() => null)
      if (there !== null && there.mtimeMs > at.getTime()) await unlink(temp)
      else await rename(temp, copyPath(progress))
    } catch { await unlink(temp).catch(() => {}) }
  })
}

export type MendedBoard = { bytes: Buffer; copyAt: string | null; remains: Buffer | null }

// What a lost board becomes, or null for a board that is not lost; nothing is written. Bytes pass through as latin1, so no
// text is changed on the way. A copy that is there and cannot be read now (another program holds it) fails the call: writing
// without it would lose it for good.
export const mendedBoard = (progress: string, bytes: Buffer): MendedBoard | null => {
  const lost = bytes.includes(0) ? lostBoard(bytes.toString('latin1')) : null
  if (lost === null) return null
  let copy = '', copyAt: string | null = null
  try {
    const found = readFileSync(copyPath(progress))
    if (isWhole(found.toString('utf8'))) {
      copy = found.toString('latin1')
      copyAt = statSync(copyPath(progress)).mtime.toISOString()
    }
  } catch (error) {
    if ((error as { code?: string }).code !== 'ENOENT') throw error
  }
  const remains = [lost.before, ...(lost.isAdded ? [] : [lost.after])].filter(part => part.trim() !== '')
  return { bytes: Buffer.from(restoredBoard(copy, lost), 'latin1'), copyAt, remains: remains.length === 0 ? null : Buffer.from(remains.join('\n'), 'latin1') }
}

// Called before the mended board takes the damaged one's place: what is left of the lost text is kept in a file of its own, as
// a cut-off last task is, since some of its lines may be nowhere else. When that fails the damaged board must stay. The name
// comes from the text, so a second try, or a second program, keeps one file.
export const saveRemains = (progress: string, mended: MendedBoard): void => {
  if (mended.remains === null) return
  const file = `${progress}.torn-${createHash('sha256').update(mended.remains).digest('hex').slice(0, 16)}`
  if (!existsSync(file)) place(progress, file, mended.remains)
}

// Called right after it: when, and how old the copy was.
export const noteRestored = (progress: string, mended: MendedBoard, now: number): void => {
  try { place(progress, restoredPath(progress), Buffer.from(`${JSON.stringify({ version: 1, at: new Date(now).toISOString(), copyAt: mended.copyAt })}\n`)) } catch {}
}

// The person is told for a day: what a restore could not know (a task kept by hand and changed since the copy) shows only
// when somebody looks for it. A board that is damaged now is said to be so from the read itself (`lost`), before any write.
const TOLD_MS = 24 * 60 * 60_000
// `note` reads the file at restoredPath: the page server's poll keeps its text until the folder changes (#254).
export const lostLines = (note: () => string, lost: MendedBoard | null, now: number, s: Strings): string[] => {
  let copyAt = lost?.copyAt
  if (copyAt === undefined) {
    try {
      const said = JSON.parse(note()) as { version?: unknown; at?: unknown; copyAt?: unknown }
      const age = now - Date.parse(String(said.at))
      if (said.version !== 1 || !(age >= 0 && age < TOLD_MS)) return []
      copyAt = said.copyAt === null ? null : String(said.copyAt)
    } catch { return [] }
  }
  if (copyAt === null) return [s.boardPartLost]
  const at = Date.parse(copyAt)
  return Number.isNaN(at) ? [] : [s.boardRestored(localStamp(at))]
}
