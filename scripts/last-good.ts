import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { open, unlink } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { sharedLock } from '../hooks/history'
import { progressTail } from '../hooks/parse'
import { lostBoard, restoredBoard, trimmed } from '../hooks/lost-board'
import { linesOf } from '../hooks/blocks'
import { withLocalLock } from './local-lock'

// One copy of progress.md is kept beside it, so a board that a hard stop of the computer left full of zeros comes back
// (#2771). A report makes it again when it is older than COPY_AGE_MS; a press on the board makes it again at once, so a
// tick or a task moved to the archive is not undone. Only a whole board is copied: with text, without a zero byte and
// without a last task that a writer cut off. A board that was emptied takes the copy away, so a later loss does not bring
// back what was archived or removed. A copy that cannot be made is no reason to fail a report or a press.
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

const isEmpty = (bytes: Buffer): boolean => bytes.toString('utf8').trim() === ''

export const keepCopy = (progress: string, bytes: Buffer): void => {
  try {
    if (isEmpty(bytes)) unlinkSync(copyPath(progress))
    else if (isWhole(bytes.toString('utf8'))) place(progress, copyPath(progress), bytes)
  } catch {}
}

// The page server's own: it answers every message on one event loop, so the disk is waited for beside it. One at a time,
// in order. A press in a terminal or a report may make its own copy meanwhile, under the board's lock. So this one takes
// the same lock to look and to rename, carries the time of its board, and gives way to a newer one, and to a board that
// was emptied since.
const LOCK_PAUSE_MS = 50
const LOCK_TRIES = 40
const putUnlessOutdated = (progress: string, temp: string, at: Date): void => {
  const found = <T>(read: () => T): T | null => {
    try { return read() } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') return null
      throw error
    }
  }
  const there = found(() => statSync(copyPath(progress)))
  const board = found(() => readFileSync(progress))
  if (there !== null && there.mtimeMs > at.getTime() || board !== null && isEmpty(board)) unlinkSync(temp)
  else renameSync(temp, copyPath(progress))
}

let copying: Promise<void> = Promise.resolve()
export const keepCopyLater = (progress: string, bytes: Buffer): void => {
  // Removing waits for no disk, so it happens at once.
  if (isEmpty(bytes)) return keepCopy(progress, bytes)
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
      for (let tries = 1; ; tries += 1) {
        // No wait inside the lock call: a held lock is waited for off the event loop.
        try { return withLocalLock(sharedLock(progress), () => putUnlessOutdated(progress, temp, at), { waitMs: 0 }) } catch (error) {
          if (tries === LOCK_TRIES) throw error
          await delay(LOCK_PAUSE_MS)
        }
      }
    } catch { await unlink(temp).catch(() => {}) }
  })
}

// `damaged` is the file as it was read: two damaged files can mend to the same text. `isLeft`: the file stays as it is, and all
// of the copy is `remains`.
export type MendedBoard = { bytes: Buffer; damaged: Buffer; copyAt: string | null; remains: Buffer | null; isLeft: boolean }

// What a lost board becomes, or null for a board that is not lost, or that stays as it is and has no copy; nothing is written.
// Bytes pass through as latin1, so no text is changed on the way. A copy that is there and cannot be read now (another program
// holds it) fails the call: writing without it would lose it for good.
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
  const restored = restoredBoard(copy, lost)
  if (restored === null) return copy === '' ? null : { bytes, damaged: bytes, copyAt, remains: Buffer.from(copy, 'latin1'), isLeft: true }
  const { board, unused } = restored
  // What is on the board needs no second file: the copy's other form of a task there, and a part with a line that is not on it.
  const kept = new Set(linesOf(board).map(trimmed))
  const isKept = (part: string): boolean => linesOf(part).every(line => kept.has(trimmed(line)) || board.includes(trimmed(line)))
  const remains = [lost.before, lost.after].filter(part => !isKept(part)).concat(unused.length === 0 ? [] : unused.join('\n'))
  return { bytes: Buffer.from(board, 'latin1'), damaged: bytes, copyAt, remains: remains.length === 0 ? null : Buffer.from(remains.join('\n'), 'latin1'), isLeft: false }
}

// Called before the mended board takes the damaged one's place: what is left of the lost text is kept in a file of its own, as
// a cut-off last task is, since some of its lines may be nowhere else. When that fails the damaged board must stay. The name
// comes from the text, so a second try, or a second program, keeps one file.
export const saveRemains = (progress: string, mended: MendedBoard): void => {
  if (mended.remains === null) return
  const file = `${progress}.torn-${createHash('sha256').update(mended.remains).digest('hex').slice(0, 16)}`
  if (!existsSync(file)) place(progress, file, mended.remains)
}

// Called right after it: when, and how old the copy was. A board that was not put together with its copy goes on without it,
// since a later write could put another copy in its place, or bring back from it what this write took out.
export const noteRestored = (progress: string, mended: MendedBoard, now: number): void => {
  try {
    if (mended.isLeft) return unlinkSync(copyPath(progress))
    place(progress, restoredPath(progress), Buffer.from(`${JSON.stringify({ version: 1, at: new Date(now).toISOString(), copyAt: mended.copyAt })}\n`))
  } catch {}
}
