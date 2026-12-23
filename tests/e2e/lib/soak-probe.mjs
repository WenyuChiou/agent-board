import fs from 'node:fs'
import http from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import { performance } from 'node:perf_hooks'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'

// Preloaded into the soak world's board processes only. It counts what the board does (file
// operations by kind and requests served) and appends one JSON line every 10 s (or every
// E2E_SOAK_PROBE_EVERY_MS) and at exit. With E2E_SOAK_PROBE_PATHS=1 it also counts each kind for
// each file under the board's folder, keyed by its path relative to that folder, so a check can
// say which files were read, and the folder watch's events for each file there ("?" for one with no
// name), so a check can tell a stretch in which something was reported from an idle one. It
// changes nothing the board does: every wrapper returns and throws what the original does. Its own
// writes are left out of the counts by file name, since Node's appendFileSync writes through the
// wrapped exports. It counts no process launches, so it never touches the process module the L0
// safety scan guards.
const dir = process.env.E2E_SOAK_PROBE_DIR
const role = process.argv.includes('--serve-child') ? 'serve' : process.argv.includes('--watch') ? 'watch' : 'other'

if (dir && role !== 'other') {
  const append = fs.appendFileSync
  const file = join(dir, `${role}-${process.pid}.jsonl`)
  // The clock preload reads this file every 100 ms in every process; it is not the board's work.
  const clockFile = process.env.E2E_CLOCK_FILE
  const ops = {}
  let requests = 0
  const board = process.env.E2E_SOAK_PROBE_PATHS === '1' && process.env.CLAUDE_PROGRESS_FILE ? dirname(process.env.CLAUDE_PROGRESS_FILE) : undefined
  const paths = board === undefined ? undefined : {}
  const countPath = (kind, target) => {
    if (paths === undefined) return
    const name = typeof target === 'string' ? target : target instanceof URL && target.protocol === 'file:' ? target.pathname : undefined
    if (name === undefined) return
    const inside = relative(board, name)
    if (inside === '' || inside.startsWith('..') || isAbsolute(inside)) return
    const key = inside.split(sep).join('/')
    const counts = paths[key] ??= {}
    counts[kind] = (counts[kind] ?? 0) + 1
  }

  // The board opens each watch as watch(folder, listener).
  const events = {}
  if (board !== undefined) {
    const watch = fs.watch
    fs.watch = (folder, listener) => watch(folder, (event, name) => {
      const inside = name === null ? '?' : relative(board, join(folder, String(name))).split(sep).join('/')
      events[inside] = (events[inside] ?? 0) + 1
      return listener(event, name)
    })
  }

  const kinds = ['open', 'read', 'readFile', 'write', 'writeFile', 'appendFile', 'stat', 'lstat', 'fstat', 'readdir', 'opendir', 'exists', 'access', 'rename', 'unlink', 'rm', 'rmdir', 'mkdir', 'copyFile', 'realpath', 'link', 'chmod', 'utimes']
  const count = kind => { ops[kind] = (ops[kind] ?? 0) + 1 }

  // The wrapper keeps the original's own properties (the promisify hooks of exists, read and
  // write, realpath.native, the name and the length). Only the outermost call counts: Node's own
  // fs calls go through the wrapped exports too (exists calls access, readFileSync calls open and read).
  let depth = 0
  const wrap = (original, onCall) => {
    const wrapper = function (...args) {
      if (depth === 0) onCall(args)
      depth += 1
      try { return original.apply(this, args) } finally { depth -= 1 }
    }
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(original))) {
      if (key !== 'prototype') Object.defineProperty(wrapper, key, descriptor)
    }
    for (const symbol of Object.getOwnPropertySymbols(original)) Object.defineProperty(wrapper, symbol, Object.getOwnPropertyDescriptor(original, symbol))
    if (typeof original.native === 'function') wrapper.native = wrap(original.native, onCall)
    return wrapper
  }
  // appendFileSync writes through the wrapped writeFileSync, so the probe's own file is left out by name.
  const counter = kind => args => {
    if (args[0] === file || (clockFile && args[0] === clockFile)) return
    count(kind)
    countPath(kind, args[0])
  }
  const patch = (target, name, kind) => {
    if (typeof target[name] === 'function') target[name] = wrap(target[name], counter(kind))
  }
  for (const kind of kinds) {
    patch(fs, kind, kind)
    patch(fs, `${kind}Sync`, kind)
    patch(fs.promises, kind, kind)
  }

  const emit = http.Server.prototype.emit
  http.Server.prototype.emit = function (event, ...rest) {
    if (event === 'request') requests += 1
    return emit.call(this, event, ...rest)
  }
  syncBuiltinESMExports()

  // A soak that judges memory by what the process still holds asks for a full collection before each
  // line, so heapAfterGc is live memory and not whatever the collector has yet to free. `external`
  // (and `arrayBuffers`, the part of it that is Buffers) is memory outside the heap that objects hold
  // on to. Kept Buffers grow here and not in the heap, but socket and request buffers in flight make it
  // swing by several MB between lines, so the messaging soak sees only a leak of a few KB per message.
  const collect = process.env.E2E_SOAK_PROBE_GC === '1' ? (() => { setFlagsFromString('--expose-gc'); return runInNewContext('gc') })() : undefined
  const sample = () => {
    try {
      const heapAfterGc = collect === undefined ? undefined : (collect(), process.memoryUsage().heapUsed)
      const memory = process.memoryUsage()
      const line = JSON.stringify({ at: Math.round(performance.timeOrigin + performance.now()), pid: process.pid, role, rss: memory.rss, heapUsed: memory.heapUsed, heapAfterGc, external: memory.external, arrayBuffers: memory.arrayBuffers, ops: { ...ops }, requests, ...(paths === undefined ? {} : { paths: structuredClone(paths), events: { ...events } }) })
      append(file, `${line}\n`)
    } catch {
      // A probe that cannot write stays silent; the board must not notice it.
    }
  }
  sample()
  const every = Number(process.env.E2E_SOAK_PROBE_EVERY_MS)
  setInterval(sample, Number.isFinite(every) && every > 0 ? every : 10000).unref()
  process.on('exit', sample)
}
