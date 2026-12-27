import { readFileSync, realpathSync } from 'node:fs'

// Lines for a preload that has `fs` in hand: they write down each file that a program puts at its place, or writes there at
// once, and whether its text had been flushed to the disk by then. A power cut cannot be made in a test; a file that was not
// flushed is what a power cut can leave full of zeros (#2771).
export const watchPlaced = log => `
const { openSync, closeSync, fsyncSync, writeFileSync, renameSync, linkSync } = fs, paths = new Map(), flushed = new Set(), texts = new Set()
fs.openSync = (path, ...rest) => { const fd = openSync(path, ...rest); paths.set(fd, String(path)); flushed.delete(String(path)); return fd }
const log = (file, isFlushed) => writeFileSync(${JSON.stringify(log)}, JSON.stringify([String(file), isFlushed]) + '\\n', { flag: 'a' })
fs.writeFileSync = (at, text, ...rest) => {
  if (typeof at === 'number') { flushed.delete(paths.get(at)); if (text.length > 0) texts.add(at) }
  writeFileSync(at, text, ...rest)
  if (typeof at !== 'number' && text.length > 0) log(at, false)
}
fs.fsyncSync = fd => { fsyncSync(fd); flushed.add(paths.get(fd)) }
// A file written through its own descriptor is in its place already, unless its name says that it is a temporary one.
fs.closeSync = fd => { closeSync(fd); if (texts.delete(fd) && !/\\.(?:tmp|lock)$/.test(paths.get(fd))) log(paths.get(fd), flushed.has(paths.get(fd))) }
const placing = place => (from, to) => { place(from, to); log(to, flushed.has(String(from))) }
fs.renameSync = placing(renameSync)
fs.linkSync = placing(linkSync)
`
// What such a run put in place under `home`: every file, and those of them that were not on the disk yet. A program may name a
// file by the real path of `home` (on macOS the folder for temporary files is a link).
export const placedIn = (log, home) => {
  const real = realpathSync(home), named = file => file.startsWith(real) ? home + file.slice(real.length) : file
  const all = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)).map(([file, isFlushed]) => [named(file), isFlushed]).filter(([file]) => file.startsWith(home))
  return { files: [...new Set(all.map(([file]) => file))], unflushed: [...new Set(all.filter(([, isFlushed]) => !isFlushed).map(([file]) => file))] }
}

// Lines for a preload in which the disk refuses to flush any file whose path holds `part`.
export const refuseFlush = part => `
const { openSync, fsyncSync } = fs, paths = new Map()
fs.openSync = (path, ...rest) => { const fd = openSync(path, ...rest); paths.set(fd, String(path)); return fd }
fs.fsyncSync = fd => { if (paths.get(fd)?.includes(${JSON.stringify(part)})) throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' }); return fsyncSync(fd) }
`

// Lines for a preload in which the person saves `text` in `file` while the program flushes what it wants to put there.
export const saveDuringFlush = (file, text) => `
const { openSync, fsyncSync, writeFileSync } = fs, paths = new Map()
fs.openSync = (path, ...rest) => { const fd = openSync(path, ...rest); paths.set(fd, String(path)); return fd }
fs.fsyncSync = fd => { fsyncSync(fd); if (paths.get(fd)?.startsWith(${JSON.stringify(file + '.')})) writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(text)}) }
`
