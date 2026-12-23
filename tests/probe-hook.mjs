// Scratch measurement for #2718, never merged: records every slow file call, every fetch and every block of the event loop.
import fs, { appendFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'

const write = appendFileSync
const out = process.env.PROBE_OUT
let slow = [], calls = [], blocks = [], marks = [], from = performance.now()
const at = () => Math.round(performance.now() - from)
if (out) {
  for (const name of ['openSync', 'closeSync', 'lstatSync', 'statSync', 'readFileSync', 'writeFileSync', 'renameSync', 'unlinkSync', 'readdirSync', 'mkdirSync', 'mkdtempSync', 'existsSync', 'fsyncSync', 'chmodSync', 'linkSync', 'rmSync']) {
    const real = fs[name]
    fs[name] = Object.assign((...args) => {
      const begun = performance.now()
      try { return real(...args) } finally {
        const took = performance.now() - begun
        if (took > 60) slow.push(`${name} ${String(args[0]).split(/[\\/]/).at(-1)} ${Math.round(took)} ms at ${Math.round(begun - from)}`)
      }
    }, real)
  }
  syncBuiltinESMExports()
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, options) => {
    const entry = { to: String(url).includes('agent-board/latest') ? 'npm' : new URL(url).pathname, begun: at() }
    calls.push(entry)
    try { const answer = await realFetch(url, options); entry.answered = at(); return answer } catch (error) { entry.failed = at(); throw error }
  }
  let last = performance.now()
  setInterval(() => { const now = performance.now(); if (now - last > 120) blocks.push(`${Math.round(now - last)} ms until ${at()}`); last = now }, 10).unref()
  globalThis.probe = {
    reset: () => { slow = []; calls = []; blocks = []; marks = []; from = performance.now() },
    mark: name => { marks.push(`${name} ${at()}`) },
    write: extra => { write(out, `${JSON.stringify({ ...extra, total: at(), marks, calls, slow, blocks })}\n`) },
  }
}
