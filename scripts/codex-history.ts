import { closeSync, fstatSync, openSync, readSync, readdirSync } from 'node:fs'
import type { Dirent } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'
import { RESUME } from '../hooks/parse'
import type { CodexMeta } from '../hooks/runs'

const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('INVALID_JSON_OBJECT')
  return value as Record<string, unknown>
}

// Who started a Codex session is in the first record of its history file (#399). Only the
// session's own file is opened: its name must be Codex's own form, rollout-<time>-<session id>.jsonl,
// with exactly this session's id after the time, so another session's file, or any other file a
// hook names, is never read. The file is read in pieces of 4 KiB until the piece that holds the
// first line break, so up to 4 KiB after that break is read into memory with it; only the bytes
// before the break are decoded, and of that record only four fields are kept (readSessionMeta), or only
// its folder (readSessionFolder): the first record is decoded whole and everything else is dropped, and no text from the rest of the
// file is ever decoded, looked at or kept. A path that is not the session's history file, or a
// record that is not readable, gives null and the session keeps its default.
const SESSION_FILE_TIME = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-/
const isSessionHistoryFile = (path: string, session: string): boolean => {
  const name = basename(path)
  return SESSION_FILE_TIME.test(name) && name.replace(SESSION_FILE_TIME, '') === `${session}.jsonl`
}
// The first record's payload, read as above; only the two readers below look at it, and each keeps only its own fields.
const firstPayload = (path: string, session: string): Record<string, unknown> | null => {
  if (!isSessionHistoryFile(path, session)) return null
  let fd: number | undefined
  try {
    fd = openSync(path, 'r')
    const piece = Buffer.alloc(4096)
    const line: Buffer[] = []
    let length = 0
    let offset = 0
    for (;;) {
      const size = readSync(fd, piece, 0, piece.length, offset)
      if (size === 0) break
      const end = piece.subarray(0, size).indexOf(0x0a)
      const used = end < 0 ? size : end
      line.push(Buffer.from(piece.subarray(0, used)))
      length += used
      offset += size
      if (end >= 0) break
      if (length >= 262144) return null
    }
    const first = object(JSON.parse(Buffer.concat(line).toString('utf8')))
    if (first.type !== 'session_meta') return null
    return object(first.payload)
  } catch { return null } finally {
    if (fd !== undefined) try { closeSync(fd) } catch {}
  }
}

// Route H reads only the end of the same session's file, to tell whether the model acted after the hand-over.
export const readSessionTail = (path: unknown, session: string): string[] | null => {
  if (typeof path !== 'string' || !isSessionHistoryFile(path, session)) return null
  let fd: number | undefined
  try {
    fd = openSync(path, 'r')
    const size = fstatSync(fd).size
    const start = Math.max(0, size - 262_144)
    const bytes = Buffer.alloc(size - start)
    let read = 0
    while (read < bytes.length) {
      const got = readSync(fd, bytes, read, bytes.length - read, start + read)
      if (got === 0) return null
      read += got
    }
    return bytes.toString('utf8').split(/\r?\n/).slice(start === 0 ? 0 : 1).filter(Boolean)
  } catch { return null } finally { if (fd !== undefined) try { closeSync(fd) } catch {} }
}
export const readSessionMeta = (path: string, session: string): CodexMeta | null => {
  try {
    const meta = firstPayload(path, session)
    if (meta === null) return null
    const source = meta.source
    // A helper may name its parent only inside its source (#2272): a run with no parent gets a block
    // of its own, so that id is kept as the parent, and nothing else of the source.
    const spawn = typeof source === 'object' && source !== null && 'subagent' in source ? (source as { subagent?: { thread_spawn?: { parent_thread_id?: unknown } } }).subagent?.thread_spawn : undefined
    const parent = typeof meta.parent_thread_id === 'string' ? meta.parent_thread_id : typeof spawn === 'object' && spawn !== null ? spawn.parent_thread_id : undefined

    return {
      originator: typeof meta.originator === 'string' ? meta.originator.slice(0, 64) : undefined,
      // A helper's source names its parent and role; only the fact that it is a helper is kept.
      source: typeof source === 'string' ? source.slice(0, 64) : typeof source === 'object' && source !== null && 'subagent' in source ? { subagent: true } : undefined,
      thread_source: typeof meta.thread_source === 'string' ? meta.thread_source.slice(0, 64) : undefined,
      parent_thread_id: typeof parent === 'string' ? parent.slice(0, 128) : undefined,
    }
  } catch { return null }
}
// The folder a Codex session runs in (`cwd` of the same first record), for the Codex desktop app receiver, which runs the
// session's next turn there (#557): an absolute path of at most 1024 characters, else null. Nothing else of the record is kept.
export const readSessionFolder = (path: string, session: string): string | null => {
  try {
    const cwd = firstPayload(path, session)?.cwd
    return typeof cwd === 'string' && cwd.length <= 1024 && isAbsolute(cwd) ? cwd : null
  } catch { return null }
}

// Bound directory reads across the whole walk, including empty months and years.
// Only date folders and the exact session filename are considered, newest first.
export const findSessionFile = (codexHome: string, id: string): string | null => {
  if (!RESUME.test(id)) return null
  let reads = 0
  const entries = (path: string): Dirent[] => {
    if (reads >= 60) return []
    reads += 1
    try { return readdirSync(path, { withFileTypes: true }) } catch { return [] }
  }
  const folders = (path: string, pattern: RegExp): string[] => entries(path).filter(one => one.isDirectory() && pattern.test(one.name)).map(one => one.name).sort().reverse()
  const root = join(codexHome, 'sessions')
  for (const year of folders(root, /^\d{4}$/)) {
    for (const month of folders(join(root, year), /^\d{2}$/)) {
      for (const day of folders(join(root, year, month), /^\d{2}$/)) {
        const directory = join(root, year, month, day)
        const found = entries(directory).filter(one => one.isFile() && SESSION_FILE_TIME.test(one.name) && one.name.replace(SESSION_FILE_TIME, '') === `${id}.jsonl`).sort((a, b) => b.name.localeCompare(a.name))[0]
        if (found !== undefined) return join(directory, found.name)
        if (reads >= 60) return null
      }
      if (reads >= 60) return null
    }
    if (reads >= 60) return null
  }
  return null
}
