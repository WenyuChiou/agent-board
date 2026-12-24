import { closeSync, fsyncSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { open, rename, unlink } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { progressTail } from '../hooks/parse'
import { lostBoard, restoredBoard } from '../hooks/lost-board'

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
// in order, so an older board never lands on a newer copy.
let copying: Promise<void> = Promise.resolve()
export const keepCopyLater = (progress: string, bytes: Buffer): void => {
  if (!isWhole(bytes.toString('utf8'))) return
  copying = copying.then(async () => {
    const temp = temporary(progress)
    try {
      const handle = await open(temp, 'wx', 0o600)
      try {
        await handle.writeFile(bytes)
        await handle.sync()
      } finally { await handle.close() }
      await rename(temp, copyPath(progress))
    } catch { await unlink(temp).catch(() => {}) }
  })
}

export type MendedBoard = { bytes: Buffer; copyAt: string | null; before: Buffer | null }

// What a lost board becomes, or null for a board that is not lost. Bytes pass through as latin1, so no text is changed on
// the way. A copy that is there and cannot be read now (another program holds it) fails the call: writing without it would
// lose it for good.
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
  return { bytes: Buffer.from(restoredBoard(copy, lost), 'latin1'), copyAt, before: lost.before.trim() === '' ? null : Buffer.from(lost.before, 'latin1') }
}

// Called once the mended board is in place. Text that stood before the zeros is kept in a file of its own, as a cut-off last
// task is: some of its lines may be newer than the copy's.
export const noteRestored = (progress: string, mended: MendedBoard, now: number): void => {
  try {
    if (mended.before !== null) place(progress, `${progress}.torn-${new Date(now).toISOString().replace(/[:.]/g, '-')}-${randomUUID()}`, mended.before)
    place(progress, restoredPath(progress), Buffer.from(`${JSON.stringify({ version: 1, at: new Date(now).toISOString(), copyAt: mended.copyAt })}\n`))
  } catch {}
}
