import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createCodexClientsReader, startCodexReceiver } from '../scripts/codex-receiver.mjs'
import { pause as delay } from './helpers/wait.mjs'

// #1898: on Windows the Codex receiver keeps one PowerShell open for the process-list read. A stand-in program takes the
// PowerShell's place (tests/helpers/powershell-stand-in.mjs), so these run anywhere.
const standIn = fileURLToPath(new URL('./helpers/powershell-stand-in.mjs', import.meta.url))
const isAlive = pid => { try { process.kill(pid, 0); return true } catch { return false } }
// Waits, up to a bound, until the stand-in's log shows what a test needs, so a slow start does not race the test.
const until = async (check, ms = 10_000) => { const end = Date.now() + ms; while (!check()) { assert.ok(Date.now() < end, 'the stand-in did not get there in time'); await delay(10) } }
const gone = async pid => { for (let i = 0; i < 100 && isAlive(pid); i++) await delay(20); return !isAlive(pid) }

// A reader on the stand-in, its log, and a cleanup that stops every stand-in it started, even one that ignores SIGTERM.
const withReader = async (mode, run, options = {}) => {
  const folder = mkdtempSync(join(tmpdir(), 'codex-process-list-'))
  const log = join(folder, 'stand-in.log')
  const lines = kind => existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(line => line.startsWith(`${kind} `)).map(line => Number(line.slice(kind.length + 1))) : []
  const reader = createCodexClientsReader({ platform: 'win32', shell: process.execPath, args: [standIn, mode, log], limitMs: 2000, ...options })
  try {
    return await run({ reader, starts: () => lines('start'), queries: () => lines('query') })
  } finally {
    reader.close()
    for (const pid of lines('start')) { try { process.kill(pid, 'SIGKILL') } catch { /* Already gone. */ } }
    for (const pid of lines('start')) await gone(pid)
    rmSync(folder, { recursive: true, force: true })
  }
}
const numbers = rows => rows.map(row => /--n (\d+)/.exec(row.argv)?.[1]).map(Number)

// Holds each read's limit callback (`after`) until the test trips it, so a runner's pause cannot fire a read's limit before its helper starts or answers.
const limitClock = () => {
  const pending = []
  return {
    pending,
    after: (run, ms) => {
      const entry = { run, ms, cancelled: false }
      pending.push(entry)
      return () => { entry.cancelled = true }
    },
    fire: index => { const entry = pending[index]; if (entry && !entry.cancelled) entry.run() },
  }
}

const runWaitingReadAfterLimit = (extra = {}) => {
  const clock = limitClock()
  return withReader('never-first', async ({ reader, starts, queries }) => {
    const first = reader.read(), second = reader.read()
    await until(() => queries().length === 1)
    clock.fire(0)
    const [a, b] = await Promise.allSettled([first, second])
    assert.equal(a.status, 'rejected')
    assert.equal(a.reason?.message, 'CLIENTS_TIMEOUT')
    assert.equal(b.status, 'fulfilled')
    assert.deepEqual(numbers(b.value), [2])
    assert.equal(starts().length, 2)
    assert.deepEqual(clock.pending.map(one => one.ms), [200, 200])
    assert.equal(clock.pending[1].cancelled, true)
  }, { limitMs: 200, after: clock.after, ...extra })
}

// Delays selected helper boots past `bootMs` so slow cold starts hit before `start` is logged or before the replacement answers.
const withSlowBoot = async (bootMs, which, run) => {
  const children = []
  let started = 0
  const start = (shell, args, opts) => {
    const n = ++started
    const child = which(n)
      ? spawn(shell, ['-e', `setTimeout(() => import(${JSON.stringify(pathToFileURL(args[0]).href)}), ${bootMs})`, '--', ...args], opts)
      : spawn(shell, args, opts)
    children.push(child)
    return child
  }
  try {
    return await run(start)
  } finally {
    for (const child of children) { try { child.kill('SIGKILL') } catch { /* Already gone. */ } }
    for (const child of children) { if (child.pid !== undefined) await gone(child.pid) }
  }
}

test('a Windows process-list read answers from one kept-open helper, and the next read sends the same query to the same helper', () => withReader('answer', async ({ reader, starts, queries }) => {
  const first = await reader.read()
  const second = await reader.read()
  assert.deepEqual(numbers(first), [1])
  assert.deepEqual(numbers(second), [2])
  assert.equal(first[0].pid, 1001)
  assert.equal(starts().length, 1)
  assert.deepEqual(queries(), [starts()[0], starts()[0]])
}))

test('a helper that exits during a read is replaced, and that read answers from the new helper', () => withReader('exit-first', async ({ reader, starts }) => {
  const rows = await reader.read()
  assert.deepEqual(numbers(rows), [2])
  assert.equal(starts().length, 2)
}))

test('a helper that exits on every start makes the read read as cannot be read after one replacement', () => withReader('die-always', async ({ reader, starts }) => {
  await assert.rejects(reader.read())
  assert.equal(starts().length, 2)
  await delay(100)
  assert.equal(starts().length, 2)
}))

// The reader's own starts are counted, not the stand-in's `start` lines: a replacement that boots slower than the 200 ms limit is
// stopped before it can write its line, and on Windows a stop ends it at once (#2234).
test('a helper that does not answer within the limit is stopped and replaced, and that read reads as cannot be read', async () => {
  const children = []
  const start = (...given) => { const child = spawn(...given); children.push(child); return child }
  try {
    await withReader('never', async ({ reader, starts }) => {
      const asked = performance.now()
      await assert.rejects(reader.read())
      assert.ok(performance.now() - asked < 1500, 'the read gave up at its limit')
      assert.ok(await gone(starts()[0]), 'the helper that did not answer was stopped')
      await assert.rejects(reader.read())
      assert.equal(children.length, 2, 'one replacement was started')
    }, { limitMs: 200, start })
  } finally {
    for (const child of children) { try { child.kill('SIGKILL') } catch { /* Already gone. */ } }
    for (const child of children) { if (child.pid !== undefined) await gone(child.pid) }
  }
})

test('an answer a stopped helper writes late is not taken as the next read\'s answer', () => withReader('late', async ({ reader, starts }) => {
  await assert.rejects(reader.read())
  // The replacement answers only once the stopped helper has written its late answer and exited, or is gone.
  const rows = await reader.read()
  assert.deepEqual(numbers(rows), [2])
  await delay(100)
  assert.equal(starts().length, 2, 'the stopped helper\'s exit started no other')
  assert.ok(isAlive(starts()[1]), 'the replacement is still kept open')
}, { limitMs: 1000 }))

test('two reads at the same time are answered one after the other by the same helper, each with its own answer', () => withReader('answer', async ({ reader, starts, queries }) => {
  const [first, second] = await Promise.all([reader.read(), reader.read()])
  assert.deepEqual([numbers(first), numbers(second)], [[1], [2]])
  assert.equal(starts().length, 1)
  assert.equal(queries().length, 2)
}))

test('a read waiting behind one that passes the limit answers from the new helper', () => runWaitingReadAfterLimit())

test('a read waiting behind one that passes the limit still answers when either helper starts slower than the limit (#2058)', async () => {
  await withSlowBoot(260, n => n === 2, start => runWaitingReadAfterLimit({ start }))
  await withSlowBoot(260, n => n === 1, start => runWaitingReadAfterLimit({ start }))
})

test('a helper that exited between reads is replaced at the next read, which answers', () => withReader('exit-after', async ({ reader, starts }) => {
  assert.deepEqual(numbers(await reader.read()), [1])
  assert.ok(await gone(starts()[0]))
  assert.deepEqual(numbers(await reader.read()), [2])
  assert.equal(starts().length, 2)
}))

test('a helper that cannot start sends each read to a new PowerShell, as today', async () => {
  let calls = 0
  const fallback = async () => { calls++; return [{ pid: 7, started: null, name: 'codex.exe', argv: 'codex.exe' }] }
  const reader = createCodexClientsReader({ platform: 'win32', shell: join(tmpdir(), 'no-such-folder-1898', 'powershell.exe'), args: [], limitMs: 2000, fallback })
  try {
    assert.equal((await reader.read())[0].pid, 7)
    assert.equal((await reader.read())[0].pid, 7)
    assert.equal(calls, 2)
  } finally { reader.close() }
})

test('closing the reader during a read rejects that read and starts no new helper', () => withReader('never', async ({ reader, starts, queries }) => {
  const first = reader.read(), second = reader.read()
  await until(() => queries().length === 1)
  reader.close()
  const settled = await Promise.allSettled([first, second])
  assert.deepEqual(settled.map(one => one.status), ['rejected', 'rejected'])
  assert.ok(await gone(starts()[0]))
  await assert.rejects(reader.read())
  await delay(100)
  assert.equal(starts().length, 1)
}))

test('an error line from the helper rejects the read, and a row that holds the end marker is not taken as the end', async () => {
  await withReader('error', async ({ reader }) => { await assert.rejects(reader.read()) })
  await withReader('marker-in-row', async ({ reader }) => {
    const rows = await reader.read()
    assert.equal(rows.length, 2)
  })
})

test('no helper starts before the first read, and none starts on Linux or macOS', () => withReader('answer', async ({ reader, starts }) => {
  await delay(100)
  assert.equal(starts().length, 0)
  for (const platform of ['linux', 'darwin']) {
    const other = createCodexClientsReader({ platform, shell: process.execPath, args: [standIn, 'answer', join(tmpdir(), 'unused-1898.log')], native: async () => [] })
    try { assert.deepEqual(await other.read(), []) } finally { other.close() }
  }
  assert.ok(!existsSync(join(tmpdir(), 'unused-1898.log')), 'no stand-in started on Linux or macOS')
  assert.equal(starts().length, 0)
  void reader
}))

const receiverWith = reader => startCodexReceiver({ boardUrl: 'http://127.0.0.1:9/?t=synthetic', threads: () => [], executable: process.execPath, tickMs: 60_000, clientsReader: reader })

test('closing the receiver closes the helper and leaves no process of it', () => withReader('answer', async ({ reader, starts }) => {
  const receiver = receiverWith(reader)
  assert.deepEqual(numbers(await reader.read()), [1])
  await receiver.close()
  assert.ok(await gone(starts()[0]), 'no PowerShell of the receiver outlives it')
  await assert.rejects(reader.read())
}))

test('closing the receiver during a process-list read ends the helper and starts no other', () => withReader('never', async ({ reader, starts, queries }) => {
  const receiver = receiverWith(reader)
  const reading = reader.read()
  await until(() => queries().length === 1)
  const closed = performance.now()
  await receiver.close()
  assert.ok(performance.now() - closed < 1000, 'the close did not wait out the read limit')
  await assert.rejects(reading)
  assert.ok(await gone(starts()[0]))
  await delay(100)
  assert.equal(starts().length, 1)
}, { limitMs: 5000 }))

test('a read waiting behind another is told when its own query is sent, not when it was asked', () => withReader('slow-first', async ({ reader }) => {
  const asked = Date.now()
  const sent = []
  const tell = which => () => sent.push({ which, at: Date.now() - asked })
  const [first, second] = await Promise.all([reader.read('decide', { onSend: tell(1) }), reader.read('decide', { onSend: tell(2) })])
  assert.deepEqual(numbers(first), [1])
  assert.deepEqual(numbers(second), [2])
  assert.deepEqual(sent.map(one => one.which), [1, 2])
  assert.ok(sent[0].at < 300, `the first query is sent at once, not at ${sent[0].at} ms`)
  assert.ok(sent[1].at >= 350, `the second query is sent once the first is answered, not at ${sent[1].at} ms`)
}))

// The helper's stdin fails (EPIPE) while its process keeps running. A stand-in cannot make that happen the same way on every
// platform, so the test starts the stand-ins itself and fails the first one's stdin by hand.
test('a helper whose stdin fails while it is still running is ended before it is replaced, and closing leaves no PowerShell', async () => {
  const children = []
  const start = (...args) => { const child = spawn(...args); children.push(child); return child }
  await withReader('answer', async ({ reader, starts }) => {
    assert.deepEqual(numbers(await reader.read()), [1])
    // Checked before the failure: the reader ends the helper as the error is told, and on Windows that is at once.
    assert.ok(isAlive(starts()[0]), 'the first helper is still running before its stdin fails')
    children[0].stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
    const rows = await reader.read()
    assert.deepEqual(numbers(rows), [2])
    assert.equal(starts().length, 2)
    assert.ok(await gone(starts()[0]), 'the helper whose stdin failed was ended')
    reader.close()
    assert.ok(await gone(starts()[1]), 'closing ended the replacement')
  }, { start })
})
