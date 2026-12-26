import { closeSync, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { open, unlink } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { sharedLock } from '../hooks/history'
import { progressTail } from '../hooks/parse'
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

// A new file with these bytes on the disk. It fails with EEXIST when anything has the name.
const create = (file: string, bytes: Buffer, then: () => void = () => {}): void => {
  const fd = openSync(file, 'wx', 0o600)
  try {
    try {
      writeFileSync(fd, bytes)
      fsyncSync(fd)
    } finally { closeSync(fd) }
    then()
  } catch (error) {
    try { unlinkSync(file) } catch {}
    throw error
  }
}
const place = (progress: string, file: string, bytes: Buffer): void => {
  const temp = temporary(progress)
  create(temp, bytes, () => renameSync(temp, file))
}
// The same for a name that must be free, EEXIST when it is not: a hard link puts the finished text there in one step and
// replaces nothing. A disk with no hard links gets a new file under that name.
const placeFresh = (progress: string, file: string, bytes: Buffer): void => {
  const temp = temporary(progress)
  create(temp, bytes, () => {
    try { linkSync(temp, file) } catch (error) {
      if ((error as { code?: string }).code === 'EEXIST') throw error
      create(file, bytes)
    }
  })
  try { unlinkSync(temp) } catch {}
}

export const isLastGoodDue = (progress: string, now: number): boolean => {
  try {
    const age = now - statSync(copyPath(progress)).mtimeMs
    return age >= COPY_AGE_MS || age < 0
  } catch { return true }
}

const isEmpty = (bytes: Buffer): boolean => bytes.toString('utf8').trim() === ''
// A file with zeros and no text: what a hard stop leaves of a board, so nothing here may write one.
export const isZeros = (text: string): boolean => text.includes('\0') && text.replaceAll('\0', '').trim() === ''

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

// `unused` is all of the copy, for a file that has text left and stays as it is.
export type MendedBoard = { bytes: Buffer; copyAt: string | null; unused: Buffer | null }

// A disk loses whole sectors. Fewer zeros than one, with text around them, are some program's own mistake: that text is
// whole, and it stays as it is for doctor to name (NUL_BYTES).
const SECTOR = Buffer.alloc(512)

// What a board that a hard stop left full of zeros becomes, or null for any other board; nothing is written. A file of
// nothing but zeros becomes the copy, or an empty board without one. When text is left, nothing says what stood where the
// zeros are, and a guess could show an answered question as open: the file stays as it is for a person to see to, and the
// caller keeps the copy in a file of its own. A copy that is there and cannot be read now (another program holds it) fails
// the call: writing without it would lose it for good.
export const mendedBoard = (progress: string, bytes: Buffer): MendedBoard | null => {
  if (!bytes.includes(0)) return null
  const isLost = isZeros(bytes.toString('utf8'))
  if (!isLost && !bytes.includes(SECTOR)) return null
  let copy: Buffer | null = null, copyAt: string | null = null
  try {
    const found = readFileSync(copyPath(progress))
    if (isWhole(found.toString('utf8'))) {
      copy = found
      copyAt = statSync(copyPath(progress)).mtime.toISOString()
    }
  } catch (error) {
    if ((error as { code?: string }).code !== 'ENOENT') throw error
  }
  if (isLost) return { bytes: copy ?? Buffer.alloc(0), copyAt, unused: null }
  return copy === null ? null : { bytes, copyAt, unused: copy }
}

// Whether `file` is a file of its own, no link, with these bytes: its name is looked at again after the read and must still
// stand for the file that was read.
const isSaved = (file: string, bytes: Buffer): boolean => {
  try {
    if (!lstatSync(file).isFile()) return false
    const fd = openSync(file, 'r')
    try {
      const isSame = readFileSync(fd).equals(bytes), opened = fstatSync(fd, { bigint: true }), named = lstatSync(file, { bigint: true })
      return isSame && named.isFile() && named.dev === opened.dev && named.ino === opened.ino
    } finally { closeSync(fd) }
  } catch { return false }
}

// Called before the board is written: a copy that is not used goes to a file of its own, as a cut-off last task does, since
// some of its lines may be nowhere else. When that fails the damaged board must stay. The name comes from the text, so a
// second try, or a second program, keeps one file. Whatever else has that name (a file that a hard stop cut or a person wrote
// in, a link, one that cannot be read) is no copy and stays as it is: the copy gets the next free name.
export const saveUnused = (progress: string, mended: MendedBoard): void => {
  if (mended.unused === null) return
  const name = `${progress}.torn-${createHash('sha256').update(mended.unused).digest('hex').slice(0, 16)}`
  for (let n = 1; ; n += 1) {
    const file = n === 1 ? name : `${name}-${n}`
    try { return placeFresh(progress, file, mended.unused) } catch (error) {
      if ((error as { code?: string }).code !== 'EEXIST') throw error
    }
    if (isSaved(file, mended.unused)) return
  }
}

// Called right after it: when the board was put back, and how old the copy was. A board that was not put back goes on
// without the copy, since a later write could put another one in its place.
export const noteRestored = (progress: string, mended: MendedBoard, now: number): void => {
  try {
    if (mended.unused !== null) return unlinkSync(copyPath(progress))
    place(progress, restoredPath(progress), Buffer.from(`${JSON.stringify({ version: 1, at: new Date(now).toISOString(), copyAt: mended.copyAt })}\n`))
  } catch {}
}
