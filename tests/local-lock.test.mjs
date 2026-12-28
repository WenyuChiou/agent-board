import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import fs, { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { syncBuiltinESMExports } from 'node:module'
import { basename, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import test from 'node:test'
import { withLocalLock } from '../scripts/local-lock.ts'
import { withDeniedCreation } from './fixtures/windows-create-denied.mjs'

// The name doctor --fix has used since 0.26.0 for the lock it moves a gate under.
const gateGuardOf = gate => join(dirname(gate), `.${basename(gate)}.doctor-lock`)
const moduleUrl = new URL('../scripts/local-lock.ts', import.meta.url).href
const program = `
import { withLocalLock } from ${JSON.stringify(moduleUrl)}
import { existsSync, writeFileSync } from 'node:fs'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
const options = JSON.parse(process.argv[1])
const opened = new Set()
let closed = 0
if (options.initialFailure) {
  const open = fs.openSync, close = fs.closeSync, stat = fs.fstatSync, write = fs.writeFileSync
  let replaced = false
  fs.openSync = (file, ...args) => {
    const fd = open(file, ...args)
    if (file === options.lock) opened.add(fd)
    return fd
  }
  fs.closeSync = fd => {
    if (opened.delete(fd)) closed += 1
    return close(fd)
  }
  fs.fstatSync = (fd, ...args) => {
    if (opened.has(fd) && options.initialFailure.startsWith('fstat')) {
      if (options.initialFailure === 'fstat-replaced' && !replaced) {
        replaced = true
        fs.unlinkSync(options.lock)
        write(options.lock, 'replacement-owner')
      }
      throw Object.assign(new Error('FSTAT_EIO'), { code: 'EIO' })
    }
    return stat(fd, ...args)
  }
  fs.writeFileSync = (file, ...args) => {
    if (opened.has(file) && options.initialFailure === 'write') throw Object.assign(new Error('WRITE_EIO'), { code: 'EIO' })
    return write(file, ...args)
  }
  syncBuiltinESMExports()
}
if (options.busyObserved) {
  // The lock's name is taken by a create or, with reclaimGone, by a link.
  const open = fs.openSync, link = fs.linkSync
  const refused = (file, error) => {
    if (file === options.lock && error.code === 'EEXIST') writeFileSync(options.busyObserved, '')
    throw error
  }
  fs.openSync = (file, ...args) => { try { return open(file, ...args) } catch (error) { return refused(file, error) } }
  fs.linkSync = (from, to) => { try { return link(from, to) } catch (error) { return refused(to, error) } }
  syncBuiltinESMExports()
}
if (options.epermCreates || options.epermStat) {
  // Windows refuses a create, a link (and a stat) with EPERM while the previous owner's delete is in flight.
  const open = fs.openSync, lstat = fs.lstatSync, link = fs.linkSync
  let creates = 0, refused = 0
  fs.linkSync = (from, to) => {
    if (refused < (options.epermCreates ?? 0)) throw Object.assign(new Error('EPERM: operation not permitted, link'), { code: 'EPERM', errno: -4048, syscall: 'link', path: from, dest: to })
    return link(from, to)
  }
  fs.openSync = (file, ...args) => {
    if (file === options.lock && args[0] === 'wx') {
      creates += 1
      if (refused < (options.epermCreates ?? 0)) {
        refused += 1
        throw Object.assign(new Error('EPERM: operation not permitted, open'), { code: 'EPERM', errno: -4048, syscall: 'open', path: file })
      }
    }
    return open(file, ...args)
  }
  fs.lstatSync = (file, ...args) => {
    if (file === options.lock && options.epermStat) throw Object.assign(new Error('EPERM: operation not permitted, lstat'), { code: 'EPERM', errno: -4048, syscall: 'lstat', path: file })
    return lstat(file, ...args)
  }
  process.on('exit', () => { if (options.attempts) writeFileSync(options.attempts, String(creates)) })
  syncBuiltinESMExports()
}
if (options.gateReached) {
  // A process paused just before it removes an abandoned recovery gate.
  const original = fs.unlinkSync
  let held = false
  fs.unlinkSync = file => {
    if (file === options.lock + '.recover' && !held) {
      held = true
      writeFileSync(options.gateReached, '')
      const until = Date.now() + 10000
      while (!existsSync(options.gateRelease)) {
        if (Date.now() > until) throw new Error('FIXTURE_GATE_TIMEOUT')
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
      }
    }
    return original(file)
  }
  syncBuiltinESMExports()
}
if (options.swapGate !== undefined) {
  // Another process clears the abandoned gate and takes a new one after this process judged the old one and before
  // this process takes the guard it would clear it under.
  const open = fs.openSync
  let swapped = false
  fs.openSync = (file, ...args) => {
    if (String(file).endsWith('.recover.doctor-lock') && args[0] === 'wx' && !swapped) {
      swapped = true
      fs.unlinkSync(options.lock + '.recover')
      fs.writeFileSync(options.lock + '.recover', options.swapGate)
    }
    return open(file, ...args)
  }
  syncBuiltinESMExports()
}
if (options.recoverReached) {
  const original = fs.unlinkSync
  let held = false
  fs.unlinkSync = file => {
    if (file === options.lock && !held) {
      held = true
      writeFileSync(options.recoverReached, '')
      const until = Date.now() + 10000
      while (!existsSync(options.recoverRelease)) {
        if (Date.now() > until) throw new Error('FIXTURE_RECOVERY_TIMEOUT')
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
      }
    }
    return original(file)
  }
  syncBuiltinESMExports()
}
if (options.writeReached) {
  // A claimer paused after it creates its lock and before it writes its record.
  const open = fs.openSync, write = fs.writeFileSync
  const created = new Set()
  fs.openSync = (file, ...args) => {
    const fd = open(file, ...args)
    if (file === (options.writeFile ?? options.lock) && args[0] === 'wx') created.add(fd)
    return fd
  }
  fs.writeFileSync = (file, ...args) => {
    if (created.delete(file)) {
      write(options.writeReached, '')
      const until = Date.now() + 10000
      while (!existsSync(options.writeRelease)) {
        if (Date.now() > until) throw new Error('FIXTURE_WRITE_TIMEOUT')
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
      }
    }
    return write(file, ...args)
  }
  syncBuiltinESMExports()
}
let clock = 0, refusals = 0
const metAt = new Set()
if (options.clockReport) {
  // Time passes only while the writer pauses, so each try has its exact moment, however busy the computer is.
  performance.now = () => clock
  Atomics.wait = (cells, index, value, ms) => { clock += ms; return 'timed-out' }
}
for (const { file: refused, code, call, skip = 0, times = Infinity } of options.refuse ?? []) {
  // One file refuses a create, a stat, a read or a delete: after the first \`skip\` calls, for good or only so many times.
  const original = fs[call]
  let count = 0
  fs[call] = (file, ...args) => {
    if (file === refused && (call !== 'openSync' || args[0] === 'wx')) {
      count += 1
      if (count > skip && count <= skip + times) {
        refusals += 1
        throw Object.assign(new Error(code + ': synthetic ' + call), { code })
      }
    }
    return original(file, ...args)
  }
  syncBuiltinESMExports()
}
if (options.meets) {
  // The moments at which a create of this one file found it there already.
  const open = fs.openSync
  fs.openSync = (file, ...args) => {
    try { return open(file, ...args) } catch (error) {
      if (file === options.meets && error.code === 'EEXIST') metAt.add(clock)
      throw error
    }
  }
  syncBuiltinESMExports()
}
if (options.deletePending) {
  // Windows: the new lock is deleted by another program before its record is in, and the delete is still under way.
  const open = fs.openSync, lstat = fs.lstatSync
  let created = false, isLost = false
  fs.openSync = (file, ...args) => {
    const fd = open(file, ...args)
    if (file === options.lock && args[0] === 'wx') created = true
    return fd
  }
  fs.lstatSync = (file, ...args) => {
    if (file === options.lock && created && !isLost) {
      isLost = true
      fs.unlinkSync(file)
      throw Object.assign(new Error('EPERM: operation not permitted, lstat'), { code: 'EPERM' })
    }
    return lstat(file, ...args)
  }
  syncBuiltinESMExports()
}
if (options.swapAtGate !== undefined) {
  // The lock is replaced after recovery first read it and before recovery takes its gate.
  const open = fs.openSync
  let swapped = false
  fs.openSync = (file, ...args) => {
    if (file === options.lock + '.recover' && args[0] === 'wx' && !swapped) {
      swapped = true
      fs.unlinkSync(options.lock)
      fs.writeFileSync(options.lock, options.swapAtGate)
    }
    return open(file, ...args)
  }
  syncBuiltinESMExports()
}
try {
  withLocalLock(options.lock, () => {
    if (options.reached) writeFileSync(options.reached, String(process.pid))
    if (options.release) {
      const until = Date.now() + 10000
      while (!existsSync(options.release)) {
        if (Date.now() > until) throw new Error('FIXTURE_RELEASE_TIMEOUT')
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
      }
    }
    if (options.result) fs.appendFileSync(options.result, 'written')
  }, { waitMs: options.waitMs ?? 2000, staleMs: options.staleMs ?? 0, reclaimGone: options.reclaimGone })
} catch (error) {
  process.stderr.write(error.message)
  process.exitCode = 1
} finally {
  if (options.clockReport) writeFileSync(options.clockReport, JSON.stringify({ clock, refusals, ...(options.meets && { metAt: [...metAt] }) }))
  if (options.initialReport) writeFileSync(options.initialReport, JSON.stringify({ closed, open: opened.size }))
}
`

const child = options => {
  const running = spawn(process.execPath, ['--input-type=module', '-e', program, JSON.stringify(options)], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let stderr = ''
  running.stderr.on('data', chunk => { stderr += String(chunk) })
  const done = once(running, 'exit').then(([code]) => ({ code, stderr }))
  return { running, done }
}

const until = async condition => {
  const deadline = Date.now() + 5000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('FIXTURE_OBSERVATION_TIMEOUT')
    await delay(10)
  }
}

const fixture = async action => {
  const root = mkdtempSync(join(tmpdir(), 'agent-board-lock-'))
  const children = []
  const start = options => { const result = child(options); children.push(result); return result }
  try { await action({ root, lock: join(root, 'install.lock'), start }) } finally {
    for (const item of children) if (item.running.exitCode === null) item.running.kill()
    await Promise.all(children.map(item => item.done))
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 })
  }
}

const exitedPid = () => {
  const gone = spawnSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8', windowsHide: true })
  assert.equal(gone.status, 0)
  return Number(gone.stdout.trim())
}

const deadLock = lock => {
  const record = JSON.stringify({ version: 1, pid: exitedPid(), token: 'a'.repeat(32) })
  writeFileSync(lock, record)
  utimesSync(lock, new Date(0), new Date(0))
  return record
}

// What a machine reset can leave of a lock: its length reached the disk, its data did not (#2134).
const NUL_RECORD = '\0'.repeat(92)

const nulLock = lock => {
  writeFileSync(lock, NUL_RECORD)
  utimesSync(lock, new Date(0), new Date(0))
  return NUL_RECORD
}

const aged = (lock, ms) => {
  const at = new Date(Date.now() - ms)
  utimesSync(lock, at, at)
}

test('a paused live native writer cannot be displaced by an expired lock', async () => fixture(async ({ root, lock, start }) => {
  const reached = join(root, 'reached'), release = join(root, 'release'), result = join(root, 'result')
  const first = start({ lock, reached, release })
  await until(() => existsSync(reached))
  utimesSync(lock, new Date(0), new Date(0))
  const owner = readFileSync(lock, 'utf8')
  const second = start({ lock, result, waitMs: 100 })
  const skipped = await second.done
  assert.equal(skipped.code, 1)
  assert.match(skipped.stderr, /LOCK_BUSY/)
  assert.equal(readFileSync(lock, 'utf8'), owner)
  assert.equal(existsSync(result), false)
  // Even after the wall clock advances past an hour (as across machine sleep), process identity preserves the live owner.
  const realNow = Date.now
  Date.now = () => realNow() + 2 * 3_600_000
  try {
    assert.throws(() => withLocalLock(lock, () => assert.fail('mutation ran'), { waitMs: 3000, staleMs: 30000 }), /LOCK_BUSY/)
    assert.equal(readFileSync(lock, 'utf8'), owner)
  } finally {
    Date.now = realNow
  }
  writeFileSync(release, '')
  assert.equal((await first.done).code, 0)
  assert.equal(existsSync(lock), false)
  assert.equal(existsSync(`${lock}.recover`), false)
}))

test('a killed native holder is recovered only after the stale bound', async () => fixture(async ({ root, lock, start }) => {
  const reached = join(root, 'reached')
  const first = start({ lock, reached, release: join(root, 'never') })
  await until(() => existsSync(reached))
  first.running.kill()
  await first.done
  let called = false
  assert.throws(() => withLocalLock(lock, () => { called = true }, { waitMs: 0, staleMs: 60000 }), /LOCK_BUSY/)
  assert.equal(called, false)
  utimesSync(lock, new Date(0), new Date(0))
  withLocalLock(lock, () => { called = true }, { waitMs: 100, staleMs: 30000 })
  assert.equal(called, true)
  assert.equal(existsSync(lock), false)
}))

// #2251: the question-file lock asks for reclaimGone. Only a complete record whose pid no longer runs skips the age rule.
test('reclaimGone takes back at once only a young lock whose complete record names an exited process (#2251)', async () => fixture(async ({ lock }) => {
  const young = (text, ageMs) => {
    writeFileSync(lock, text)
    const at = new Date(Date.now() - ageMs)
    utimesSync(lock, at, at)
    return text
  }
  const kept = (record, bounds) => {
    assert.throws(() => withLocalLock(lock, () => assert.fail('mutation ran'), { waitMs: 50, ...bounds }), /LOCK_BUSY/)
    assert.equal(readFileSync(lock, 'utf8'), record)
    unlinkSync(lock)
  }
  const exited = () => JSON.stringify({ version: 1, pid: exitedPid(), started: Date.now(), token: 'c'.repeat(32) })
  // A writer paused between creating the lock and writing its record, for longer than the five-second floor.
  kept(young('', 6000), { reclaimGone: true })
  // A running owner, and the default rule for an exited one.
  kept(young(JSON.stringify({ version: 1, pid: process.pid, started: Math.round(performance.timeOrigin), token: 'b'.repeat(32) }), 6000), { reclaimGone: true })
  kept(young(exited(), 1000), {})
  young(exited(), 1000)
  let called = false
  withLocalLock(lock, () => { called = true }, { waitMs: 50, reclaimGone: true })
  assert.equal(called, true)
  assert.equal(existsSync(lock), false)
}))

// A complete record of a process that has exited, dated now, so it is young under the default stale bound.
const goneRecord = () => JSON.stringify({ version: 1, pid: exitedPid(), started: Date.now(), token: 'c'.repeat(32) })

// The record of a live owner that took the path after the earlier owner left it.
const successorRecord = () => JSON.stringify({ version: 1, pid: process.pid, started: Math.round(performance.timeOrigin), token: 'd'.repeat(32) })

// Replaces process.kill so that the first probe made while the recovery gate exists runs `during` and then answers
// with `code`. That is the only way to fix the order of events inside the gate. Returns the function that restores it.
const probeInGate = (lock, during, code) => {
  const original = process.kill
  let isDone = false
  process.kill = (pid, signal) => {
    if (!isDone && existsSync(`${lock}.recover`)) {
      isDone = true
      during()
      throw Object.assign(new Error(code), { code })
    }
    return original.call(process, pid, signal)
  }
  return () => { process.kill = original }
}

// #2250: a page killed between creating the question lock and writing its record left an empty file, which names nobody and
// kept the page after it from saving for 30 s. So the program is killed here before each file call it makes, in turn.
test('a program killed at any step of taking and freeing the lock of reclaimGone does not hold up the next one (#2250)', async () => fixture(async ({ root, lock }) => {
  const killed = `
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { withLocalLock } from ${JSON.stringify(moduleUrl)}
let left = Number(process.argv[2])
for (const name of ['openSync', 'writeFileSync', 'fstatSync', 'lstatSync', 'linkSync', 'readFileSync', 'unlinkSync', 'closeSync']) {
  const original = fs[name]
  fs[name] = (...args) => {
    if (left-- === 0) process.kill(process.pid, 'SIGKILL')
    return original(...args)
  }
}
syncBuiltinESMExports()
withLocalLock(process.argv[1], () => {}, { waitMs: 0, staleMs: 30000, reclaimGone: true })
fs.writeSync(1, 'done')
`
  let calls = 0
  for (; ; calls += 1) {
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', killed, lock, String(calls)], { encoding: 'utf8', windowsHide: true })
    const left = readdirSync(root).filter(name => !name.endsWith('.board-tmp'))
    const text = left.length > 0 ? readFileSync(lock, 'utf8') : 'no lock'
    let isTaken = false
    try { withLocalLock(lock, () => { isTaken = true }, { waitMs: 0, staleMs: 30000, reclaimGone: true }) } catch {}
    assert.equal(isTaken, true, `killed before file call ${calls + 1}: the next program is held up by ${JSON.stringify(text)}; ${run.stderr}`)
    if (run.stdout === 'done') break
    assert.ok(calls < 40, 'the program never ran to its end')
  }
  assert.ok(calls >= 8, `only ${calls} file calls were tried`)
}))

test('the lock of reclaimGone is taken on a disk without hard links too, and leaves no file behind (#2250)', async () => fixture(async ({ root, lock }) => {
  const bounds = { waitMs: 0, staleMs: 30000, reclaimGone: true }
  const link = fs.linkSync
  for (const code of [undefined, 'ENOTSUP', 'EPERM', 'EXDEV']) {
    let links = 0
    fs.linkSync = (...args) => {
      links += 1
      if (code !== undefined) throw Object.assign(new Error(`${code}: synthetic link`), { code })
      return link(...args)
    }
    syncBuiltinESMExports()
    try {
      let inside
      withLocalLock(lock, () => {
        inside = { files: readdirSync(root), pid: JSON.parse(readFileSync(lock, 'utf8')).pid }
        // The second caller is one that makes its lock the ordinary way, as every release before this did.
        for (const other of [bounds, { ...bounds, reclaimGone: false }]) {
          assert.throws(() => withLocalLock(lock, () => assert.fail('mutation ran'), other), /LOCK_BUSY/)
          assert.deepEqual(readdirSync(root), inside.files, 'a refused program leaves nothing')
        }
      }, bounds)
      assert.deepEqual(inside, { files: [basename(lock)], pid: process.pid }, `${code ?? 'hard links'}`)
      assert.deepEqual(readdirSync(root), [])
      assert.ok(links >= 1)
    } finally {
      fs.linkSync = link
      syncBuiltinESMExports()
    }
  }
}))

test('a link that was made but reported as failed still counts as the lock (#2250)', async () => fixture(async ({ root, lock }) => {
  const link = fs.linkSync
  for (const code of ['EEXIST', 'EIO']) {
    let links = 0
    fs.linkSync = (...args) => {
      link(...args)
      links += 1
      throw Object.assign(new Error(`${code}: synthetic link`), { code })
    }
    syncBuiltinESMExports()
    try {
      withLocalLock(lock, () => { assert.deepEqual(readdirSync(root), [basename(lock)]) }, { waitMs: 0, staleMs: 30000, reclaimGone: true })
      assert.deepEqual(readdirSync(root), [], code)
      assert.equal(links, 1)
    } finally {
      fs.linkSync = link
      syncBuiltinESMExports()
    }
  }
}))

// A backup that keeps its copies as hard links gives a file a second name too, and that says nothing about the lock.
test('a second name that another program gives the file to be linked does not count as the lock (#2250)', async () => fixture(async ({ root, lock }) => {
  const bounds = { waitMs: 0, staleMs: 30000, reclaimGone: true }
  const link = fs.linkSync
  let links = 0
  withLocalLock(lock, () => {
    fs.linkSync = (from, to) => {
      links += 1
      link(from, join(root, `backup-${links}`))
      return link(from, to)
    }
    syncBuiltinESMExports()
    try {
      assert.throws(() => withLocalLock(lock, () => assert.fail('two programs hold the lock'), bounds), /LOCK_BUSY/)
    } finally {
      fs.linkSync = link
      syncBuiltinESMExports()
    }
  }, bounds)
  assert.ok(links >= 1)
  assert.equal(existsSync(lock), false)
}))

// A file's number is used again once the file is gone, so the present lock can carry the one a waiting program's own file had.
test('a lock with the file number of the own file but the record of another program does not count as the lock (#2250)', async () => fixture(async ({ root, lock }) => {
  const bounds = { waitMs: 0, staleMs: 30000, reclaimGone: true }
  const { lstatSync, readFileSync: read } = fs
  for (const isUnreadable of [false, true]) {
    let looks = 0, isRead = false
    withLocalLock(lock, () => {
      fs.lstatSync = (file, ...rest) => {
        if (!String(file).endsWith('.board-tmp')) return lstatSync(file, ...rest)
        looks += 1
        return lstatSync(lock, ...rest)
      }
      fs.readFileSync = (file, ...rest) => {
        if (!isUnreadable || isRead || file !== lock) return read(file, ...rest)
        isRead = true
        throw Object.assign(new Error('EIO: synthetic read'), { code: 'EIO' })
      }
      syncBuiltinESMExports()
      try {
        assert.throws(() => withLocalLock(lock, () => assert.fail('two programs hold the lock'), bounds), /LOCK_BUSY/)
      } finally {
        Object.assign(fs, { lstatSync, readFileSync: read })
        syncBuiltinESMExports()
      }
    }, bounds)
    assert.ok(looks >= 1)
    assert.equal(isRead, isUnreadable)
    assert.deepEqual(readdirSync(root), [])
  }
}))

test('two programs that take the lock of reclaimGone over and over never hold it together, and leave no file (#2250)', async () => fixture(async ({ root, lock }) => {
  const count = join(root, 'count')
  writeFileSync(count, '0')
  const adder = `
import { readFileSync, writeFileSync } from 'node:fs'
import { withLocalLock } from ${JSON.stringify(moduleUrl)}
const [lock, count] = process.argv.slice(1)
for (let n = 0; n < 100; n += 1) {
  withLocalLock(lock, () => { writeFileSync(count, String(Number(readFileSync(count, 'utf8')) + 1)) }, { waitMs: 20000, staleMs: 30000, reclaimGone: true })
}
`
  const runs = [1, 2].map(() => spawn(process.execPath, ['--input-type=module', '-e', adder, lock, count], { stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true }))
  assert.deepEqual((await Promise.all(runs.map(run => once(run, 'close')))).map(([code]) => code), [0, 0])
  assert.equal(readFileSync(count, 'utf8'), '200')
  assert.deepEqual(readdirSync(root), ['count'])
}))

test('reclaimGone keeps a young lock whose record is cut short or whose process cannot be signalled (#2251)', async () => fixture(async ({ lock }) => {
  const whole = goneRecord()
  const torn = whole.slice(0, Math.floor(whole.length / 2))
  writeFileSync(lock, torn)
  aged(lock, 6000)
  assert.throws(() => withLocalLock(lock, () => assert.fail('mutation ran'), { waitMs: 50, staleMs: 30000, reclaimGone: true }), /LOCK_BUSY/)
  assert.equal(readFileSync(lock, 'utf8'), torn)
  assert.equal(existsSync(`${lock}.recover`), false)
  // The probe answers EPERM for a pid that exists but belongs to someone else: that is a process that runs.
  writeFileSync(lock, whole)
  aged(lock, 1000)
  const original = process.kill
  process.kill = () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }) }
  try {
    assert.throws(() => withLocalLock(lock, () => assert.fail('mutation ran'), { waitMs: 50, staleMs: 30000, reclaimGone: true }), /LOCK_BUSY/)
  } finally {
    process.kill = original
  }
  assert.equal(readFileSync(lock, 'utf8'), whole)
  assert.equal(existsSync(`${lock}.recover`), false)
}))

test('reclaimGone keeps a lock that was released and taken again while its earlier owner was probed (#2251)', async () => fixture(async ({ lock }) => {
  writeFileSync(lock, goneRecord())
  aged(lock, 1000)
  const successor = successorRecord()
  const restore = probeInGate(lock, () => { unlinkSync(lock); writeFileSync(lock, successor) }, 'ESRCH')
  try {
    assert.throws(() => withLocalLock(lock, () => assert.fail('mutation ran'), { waitMs: 50, staleMs: 30000, reclaimGone: true }), /LOCK_BUSY/)
  } finally {
    restore()
  }
  assert.equal(readFileSync(lock, 'utf8'), successor)
  assert.equal(existsSync(`${lock}.recover`), false)
}))

test('reclaimGone takes a lock path that was freed while its earlier owner was probed (#2251)', async () => fixture(async ({ lock }) => {
  writeFileSync(lock, goneRecord())
  aged(lock, 1000)
  const restore = probeInGate(lock, () => unlinkSync(lock), 'ESRCH')
  let calls = 0
  try {
    withLocalLock(lock, () => { calls += 1 }, { waitMs: 50, staleMs: 30000, reclaimGone: true })
  } finally {
    restore()
  }
  assert.equal(calls, 1)
  assert.equal(existsSync(lock), false)
  assert.equal(existsSync(`${lock}.recover`), false)
}))

test('an old lock released and taken again while its owner was probed is kept (#2251)', async () => fixture(async ({ lock }) => {
  deadLock(lock)
  const successor = successorRecord()
  const restore = probeInGate(lock, () => { unlinkSync(lock); writeFileSync(lock, successor) }, 'ESRCH')
  try {
    assert.throws(() => withLocalLock(lock, () => assert.fail('mutation ran'), { waitMs: 50, staleMs: 0 }), /LOCK_BUSY/)
  } finally {
    restore()
  }
  assert.equal(readFileSync(lock, 'utf8'), successor)
  assert.equal(existsSync(`${lock}.recover`), false)
}))

test('a stale lock whose pid is reused by a live process is recovered after the stale bound (#1089)', async () => fixture(async ({ root, lock }) => {
  const ready = join(root, 'unrelated-ready')
  const unrelated = spawn(process.execPath, ['-e', 'const fs = require("node:fs"); fs.writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 10000)', ready], { windowsHide: true, stdio: 'ignore' })
  try {
    // The file can exist before the child has finished writing its pid, so wait until it holds
    // the child's whole pid.
    const pidIn = () => { try { return Number(readFileSync(ready, 'utf8').trim()) } catch { return 0 } }
    await until(() => pidIn() === unrelated.pid)
    const livePid = pidIn()
    assert.ok(Number.isSafeInteger(livePid) && livePid > 0)
    const pastMinute = new Date(Date.now() - 60_000)
    const pastHour = new Date(Date.now() - 3_600_000 - 5_000)
    // A lock left by an earlier crashed writer whose pid now belongs to the live unrelated process.
    const crashedWithStarted = JSON.stringify({ version: 1, pid: livePid, started: Date.now() - 120_000, token: 'a'.repeat(32) })
    writeFileSync(lock, crashedWithStarted)
    let called = false
    assert.throws(() => withLocalLock(lock, () => { called = true }, { waitMs: 0, staleMs: 30000 }), /LOCK_BUSY/)
    assert.equal(called, false)
    utimesSync(lock, pastMinute, pastMinute)
    withLocalLock(lock, () => { called = true }, { waitMs: 5000, staleMs: 30000 })
    assert.equal(called, true)
    assert.equal(existsSync(lock), false)
    // A lock written without started (as in FORMAT.md or #1089 reproduction) whose pid is live and mtime is an hour old.
    const legacyStale = JSON.stringify({ version: 1, pid: livePid, token: 'b'.repeat(32) })
    writeFileSync(lock, legacyStale)
    utimesSync(lock, pastHour, pastHour)
    let legacyCalled = false
    withLocalLock(lock, () => { legacyCalled = true }, { waitMs: 5000, staleMs: 30000 })
    assert.equal(legacyCalled, true)
    assert.equal(existsSync(lock), false)
  } finally {
    if (unrelated.exitCode === null) unrelated.kill()
    await once(unrelated, 'exit').catch(() => {})
  }
}))

const twoReclaimers = async ({ root, lock, start }, extra = {}) => {
  const reached = join(root, 'reached'), release = join(root, 'release')
  const recoverReached = join(root, 'recover-reached'), recoverRelease = join(root, 'recover-release')
  const first = start({ lock, reached, release, recoverReached, recoverRelease, waitMs: 500, ...extra })
  await until(() => existsSync(recoverReached))
  // The first reclaimer has observed the old owner and pauses before deletion.
  // The second sees that same dead owner while the exclusive recovery gate stays held.
  const busyObserved = join(root, 'busy-observed')
  const second = start({ lock, reached, release, busyObserved, waitMs: 500, ...extra })
  await until(() => existsSync(busyObserved))
  writeFileSync(recoverRelease, '')
  await until(() => existsSync(reached))
  const owner = readFileSync(lock, 'utf8')
  // Recovery and acquisition are separate: either contender may own the successor.
  // The loser must time out while that one complete action stays paused.
  const skipped = await Promise.race([first.done, second.done])
  assert.equal(skipped.code, 1)
  assert.match(skipped.stderr, /LOCK_BUSY/)
  assert.equal(readFileSync(lock, 'utf8'), owner)
  writeFileSync(release, '')
  const results = await Promise.all([first.done, second.done])
  assert.deepEqual(results.map(one => one.code).sort(), [0, 1])
  assert.equal(existsSync(lock), false)
}

test('two simultaneous reclaimers cannot replace the successor of a dead native owner', async () => fixture(async context => {
  deadLock(context.lock)
  await twoReclaimers(context)
}))

test('two simultaneous reclaimers cannot replace the successor of an unreadable lock (#2134)', async () => fixture(async context => {
  nulLock(context.lock)
  await twoReclaimers(context)
}))

test('two simultaneous reclaimers cannot replace the successor of a young lock whose owner has exited (#2251)', async () => fixture(async context => {
  writeFileSync(context.lock, goneRecord())
  await twoReclaimers(context, { reclaimGone: true, staleMs: 30000 })
}))

test('an unreadable recovery gate also blocks reclaimGone until it is removed (#2251)', async () => fixture(async ({ lock }) => {
  const record = goneRecord()
  writeFileSync(lock, record)
  writeFileSync(`${lock}.recover`, 'abandoned')
  assert.throws(() => withLocalLock(lock, () => assert.fail('mutation ran'), { waitMs: 0, staleMs: 30000, reclaimGone: true }), /LOCK_BUSY/)
  assert.equal(readFileSync(lock, 'utf8'), record)
  assert.equal(readFileSync(`${lock}.recover`, 'utf8'), 'abandoned')
  unlinkSync(`${lock}.recover`)
  let called = false
  withLocalLock(lock, () => { called = true }, { waitMs: 100, staleMs: 30000, reclaimGone: true })
  assert.equal(called, true)
  assert.equal(existsSync(lock), false)
}))

test('an unreadable recovery gate is kept, whatever its age, and blocks recovery of a dead or an unreadable lock until it is removed', async () => fixture(async ({ lock }) => {
  for (const seed of [deadLock, nulLock]) {
    const record = seed(lock)
    writeFileSync(`${lock}.recover`, 'abandoned')
    aged(`${lock}.recover`, 3_600_000)
    assert.throws(() => withLocalLock(lock, () => assert.fail('mutation ran'), { waitMs: 0, staleMs: 0 }), /LOCK_BUSY/)
    assert.equal(readFileSync(lock, 'utf8'), record)
    assert.equal(readFileSync(`${lock}.recover`, 'utf8'), 'abandoned')
    unlinkSync(`${lock}.recover`)
    let called = false
    withLocalLock(lock, () => { called = true }, { waitMs: 100, staleMs: 0 })
    assert.equal(called, true)
    assert.equal(existsSync(lock), false)
  }
}))

// #2256: only a gate past the stale bound, with a complete record of a process that is gone, is cleared.
test('a recovery gate left by an exited process is cleared with the dead lock behind it, and the write lands (#2256)', async () => fixture(async ({ root, lock }) => {
  const gate = `${lock}.recover`
  for (const bounds of [{ staleMs: 30_000 }, { staleMs: 30_000, reclaimGone: true }]) {
    deadLock(lock)
    writeFileSync(gate, goneRecord())
    aged(gate, 60_000)
    const file = join(root, 'progress.md')
    writeFileSync(file, 'kept\n')
    withLocalLock(lock, () => { writeFileSync(file, `${readFileSync(file, 'utf8')}added\n`) }, { waitMs: 0, ...bounds })
    assert.equal(readFileSync(file, 'utf8'), 'kept\nadded\n')
    assert.deepEqual(readdirSync(root), ['progress.md'], 'the lock, the gate and whatever cleared them are gone')
  }
}))

test('a recovery gate that is young, or whose owner is not surely gone, stays with its lock (#2256)', async () => fixture(async ({ root, lock }) => {
  const gate = `${lock}.recover`
  const record = deadLock(lock)
  const kept = (text, ageMs, bounds = {}) => {
    writeFileSync(gate, text)
    aged(gate, ageMs)
    assert.throws(() => withLocalLock(lock, () => assert.fail('mutation ran'), { waitMs: 50, staleMs: 30_000, ...bounds }), /LOCK_BUSY/)
    assert.equal(readFileSync(gate, 'utf8'), text)
    assert.equal(readFileSync(lock, 'utf8'), record)
    assert.deepEqual(readdirSync(root).sort(), ['install.lock', 'install.lock.recover'])
  }
  kept(successorRecord(), 3_600_000)
  kept(goneRecord(), 1000)
  kept(goneRecord(), 1000, { reclaimGone: true })
  // The pid runs, and its start time differs from the record's: another program has the number now, or the clock was set.
  kept(JSON.stringify({ version: 1, pid: process.pid, started: 1, token: 'c'.repeat(32) }), 3_600_000)
  // EPERM is a process that runs under another account.
  const refused = goneRecord()
  const { pid } = JSON.parse(refused)
  const original = process.kill
  process.kill = (target, signal) => {
    if (target === pid) throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
    return original(target, signal)
  }
  try { kept(refused, 3_600_000) } finally { process.kill = original }
}))

test('a guard left half written by a crash is never judged by age: the abandoned gate stays (#2256)', async () => fixture(async ({ root, lock }) => {
  const gate = `${lock}.recover`, guard = gateGuardOf(gate)
  const record = deadLock(lock), abandoned = goneRecord()
  writeFileSync(gate, abandoned)
  aged(gate, 3_600_000)
  writeFileSync(guard, '')
  aged(guard, 3_600_000)
  assert.throws(() => withLocalLock(lock, () => assert.fail('mutation ran'), { waitMs: 50, staleMs: 30_000 }), /LOCK_BUSY/)
  assert.deepEqual([lock, gate, guard].map(file => readFileSync(file, 'utf8')), [record, abandoned, ''])
  assert.equal(readdirSync(root).length, 3)
}))

test('files left by three processes killed one after another at a gate do not block the next writer (#2256)', async () => fixture(async ({ root, lock }) => {
  const gate = `${lock}.recover`, guard = gateGuardOf(gate)
  deadLock(lock)
  for (const file of [gate, guard, `${guard}.recover`]) {
    writeFileSync(file, goneRecord())
    aged(file, 60_000)
  }
  let calls = 0
  withLocalLock(lock, () => { calls += 1 }, { waitMs: 0, staleMs: 30_000 })
  assert.equal(calls, 1)
  assert.deepEqual(readdirSync(root), [])
}))

test('a new recovery gate taken after the abandoned one was judged is kept (#2256)', async () => fixture(async ({ root, lock, start }) => {
  const gate = `${lock}.recover`
  const record = deadLock(lock)
  writeFileSync(gate, goneRecord())
  const swapGate = successorRecord()
  const skipped = await start({ lock, swapGate, waitMs: 100 }).done
  assert.equal(skipped.code, 1)
  assert.match(skipped.stderr, /LOCK_BUSY/)
  assert.equal(readFileSync(gate, 'utf8'), swapGate)
  assert.equal(readFileSync(lock, 'utf8'), record)
  assert.deepEqual(readdirSync(root).sort(), ['install.lock', 'install.lock.recover'])
}))

test('one process at a time clears an abandoned recovery gate, and one killed while it does leaves nothing that blocks the next writer (#2256)', async () => fixture(async ({ root, lock, start }) => {
  const gate = `${lock}.recover`
  const gateReached = join(root, 'gate-reached'), gateRelease = join(root, 'gate-release')
  const record = deadLock(lock), abandoned = goneRecord()
  writeFileSync(gate, abandoned)
  const first = start({ lock, gateReached, gateRelease })
  await until(() => existsSync(gateReached))
  // The first process is about to remove the gate. A second one sees the same abandoned gate and must leave it to the first.
  assert.throws(() => withLocalLock(lock, () => assert.fail('mutation ran'), { waitMs: 50, staleMs: 0 }), /LOCK_BUSY/)
  assert.equal(readFileSync(gate, 'utf8'), abandoned)
  assert.equal(readFileSync(lock, 'utf8'), record)
  first.running.kill()
  await first.done
  let calls = 0
  withLocalLock(lock, () => { calls += 1 }, { waitMs: 100, staleMs: 0 })
  assert.equal(calls, 1)
  assert.deepEqual(readdirSync(root), ['gate-reached'])
}))

test('a lock left as NUL bytes by a machine reset is recovered once it is older than the stale bound (#2134)', async () => fixture(async ({ lock }) => {
  writeFileSync(lock, NUL_RECORD)
  aged(lock, 60_000)
  let called = false
  withLocalLock(lock, () => { called = true }, { waitMs: 100 })
  assert.equal(called, true)
  assert.equal(existsSync(lock), false)
  assert.equal(existsSync(`${lock}.recover`), false)
}))

test('an old lock whose owner record cannot be read is recovered whatever the record holds (#2134)', async () => fixture(async ({ lock }) => {
  const gone = exitedPid()
  const records = ['', NUL_RECORD, '{"version":1,"pid":', '{bad', 'null', '7', JSON.stringify({ version: 1, pid: 0, token: 'a'.repeat(32) }), JSON.stringify({ version: 2, token: 'a'.repeat(32) }), JSON.stringify({ version: 2, pid: gone, token: 'synthetic' }), JSON.stringify({ version: 2, pid: 2 ** 40, token: 'synthetic' }), JSON.stringify({ version: 1, pid: 2 ** 31, token: 'a'.repeat(32) })]
  for (const record of records) {
    writeFileSync(lock, record)
    utimesSync(lock, new Date(0), new Date(0))
    let called = false
    withLocalLock(lock, () => { called = true }, { waitMs: 100, staleMs: 0 })
    assert.equal(called, true, JSON.stringify(record))
    assert.equal(existsSync(lock), false)
    assert.equal(existsSync(`${lock}.recover`), false)
  }
}))

test('an unreadable lock is kept while it is younger than the stale bound, and never for less than five seconds (#2134)', async () => fixture(async ({ lock }) => {
  // [record, age in ms (negative: dated ahead of the clock), stale bound]
  for (const [record, ageMs, staleMs] of [[NUL_RECORD, 10_000, 30_000], ['', 0, 0], ['', 3_000, 0], ['', -3_600_000, 0]]) {
    writeFileSync(lock, record)
    aged(lock, ageMs)
    assert.throws(() => withLocalLock(lock, () => assert.fail('mutation ran'), { waitMs: 0, staleMs }), /LOCK_BUSY/)
    assert.equal(readFileSync(lock, 'utf8'), record)
    assert.equal(existsSync(`${lock}.recover`), false)
  }
  aged(lock, 6_000)
  let called = false
  withLocalLock(lock, () => { called = true }, { waitMs: 100, staleMs: 0 })
  assert.equal(called, true)
  assert.equal(existsSync(lock), false)
}))

test('an old lock whose unreadable record names a process is kept while that process runs and recovered once it has exited (#2134)', async () => fixture(async ({ lock }) => {
  // A newer release's record, and one with a token this version does not read, each naming this live process.
  for (const record of [JSON.stringify({ version: 2, pid: process.pid, token: 'synthetic' }), JSON.stringify({ version: 1, pid: process.pid, token: 'synthetic' })]) {
    writeFileSync(lock, record)
    utimesSync(lock, new Date(0), new Date(0))
    assert.throws(() => withLocalLock(lock, () => assert.fail('mutation ran'), { waitMs: 0, staleMs: 0 }), /LOCK_BUSY/)
    assert.equal(readFileSync(lock, 'utf8'), record)
  }
  writeFileSync(lock, JSON.stringify({ version: 2, pid: exitedPid(), token: 'synthetic' }))
  utimesSync(lock, new Date(0), new Date(0))
  let called = false
  withLocalLock(lock, () => { called = true }, { waitMs: 100, staleMs: 0 })
  assert.equal(called, true)
  assert.equal(existsSync(lock), false)
}))

test('a claimer paused before it writes its record keeps its fresh empty lock, and the empty lock it leaves when it dies there is recovered once old (#2134)', async () => fixture(async ({ root, lock, start }) => {
  const writeReached = join(root, 'write-reached'), writeRelease = join(root, 'write-release'), result = join(root, 'result')
  const first = start({ lock, writeReached, writeRelease, result })
  await until(() => existsSync(writeReached))
  assert.equal(readFileSync(lock, 'utf8'), '')
  assert.throws(() => withLocalLock(lock, () => assert.fail('mutation ran'), { waitMs: 100, staleMs: 0 }), /LOCK_BUSY/)
  assert.equal(readFileSync(lock, 'utf8'), '')
  writeFileSync(writeRelease, '')
  const finished = await first.done
  assert.equal(finished.code, 0, finished.stderr)
  assert.equal(readFileSync(result, 'utf8'), 'written')
  assert.equal(existsSync(lock), false)
  assert.equal(existsSync(`${lock}.recover`), false)
  // A claimer that dies at the same point leaves the empty lock behind for good unless age recovers it.
  const diedReached = join(root, 'died-reached')
  const second = start({ lock, writeReached: diedReached, writeRelease: join(root, 'never') })
  await until(() => existsSync(diedReached))
  second.running.kill()
  await second.done
  assert.equal(readFileSync(lock, 'utf8'), '')
  aged(lock, 10_000)
  let called = false
  withLocalLock(lock, () => { called = true }, { waitMs: 100, staleMs: 0 })
  assert.equal(called, true)
  assert.equal(existsSync(lock), false)
}))

const windowsOnly = { skip: process.platform !== 'win32' && 'EPERM means a busy lock only on Windows' }

// #2256: an empty lock is taken back by its age, so its maker may have lost it before its record is in.
test('a program stopped before it writes its record does not act on a lock another program took back meanwhile (#2256)', async () => fixture(async ({ root, lock, start }) => {
  const other = successorRecord()
  for (const [index, takeBack] of [
    () => { unlinkSync(lock); writeFileSync(lock, other) },
    () => { renameSync(lock, `${lock}.aside`); writeFileSync(lock, other) },
  ].entries()) {
    const writeReached = join(root, `reached-${index}`), writeRelease = join(root, `release-${index}`), result = join(root, 'result')
    const stopped = start({ lock, writeReached, writeRelease, result, waitMs: 100 })
    await until(() => existsSync(writeReached))
    takeBack()
    writeFileSync(writeRelease, '')
    const { code, stderr } = await stopped.done
    assert.equal(stderr, 'LOCK_BUSY')
    assert.equal(code, 1)
    assert.equal(existsSync(result), false, 'the stopped program wrote nothing')
    assert.equal(readFileSync(lock, 'utf8'), other)
    unlinkSync(lock)
  }
}))

test('a program that finds its lock gone before its record was in takes the lock again and writes once (#2256)', async () => fixture(async ({ root, lock, start }) => {
  const writeReached = join(root, 'reached'), writeRelease = join(root, 'release'), result = join(root, 'result')
  const stopped = start({ lock, writeReached, writeRelease, result })
  await until(() => existsSync(writeReached))
  unlinkSync(lock)
  writeFileSync(writeRelease, '')
  const { code, stderr } = await stopped.done
  assert.equal(stderr, '')
  assert.equal(code, 0)
  assert.equal(readFileSync(result, 'utf8'), 'written')
  assert.equal(existsSync(lock), false)
}))

test('a new lock whose delete by another program is still under way counts as lost, and the next try takes it (#2256)', windowsOnly, () => fixture(async ({ root, lock, start }) => {
  const result = join(root, 'result')
  const { code, stderr } = await start({ lock, result, deletePending: true }).done
  assert.equal(stderr, '')
  assert.equal(code, 0)
  assert.equal(readFileSync(result, 'utf8'), 'written')
  assert.equal(existsSync(lock), false)
}))

test('a writer stopped while it takes the guard leaves the gate to the doctor that took the guard back (#2256)', async () => fixture(async ({ root, lock, start }) => {
  const gate = `${lock}.recover`, guard = gateGuardOf(gate)
  const record = deadLock(lock), abandoned = goneRecord(), next = successorRecord()
  writeFileSync(gate, abandoned)
  aged(gate, 3_600_000)
  const writeReached = join(root, 'reached'), writeRelease = join(root, 'release'), initialReport = join(root, 'report'), result = join(root, 'result')
  const stopped = start({ lock, writeFile: guard, writeReached, writeRelease, initialReport, result, waitMs: 100, staleMs: 30_000 })
  await until(() => existsSync(writeReached))
  aged(guard, 60_000)
  // A released doctor takes the guard with the ordinary rule: an empty file 30 s old is a crash.
  withLocalLock(guard, () => {
    writeFileSync(writeRelease, '')
    const deadline = Date.now() + 5000
    while (!existsSync(initialReport)) {
      if (Date.now() > deadline) throw new Error('FIXTURE_REPORT_TIMEOUT')
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
    }
    assert.equal(readFileSync(gate, 'utf8'), abandoned, 'only the guard holder may touch the gate')
    renameSync(gate, `${gate}.aside`)
    writeFileSync(gate, next)
  })
  const { stderr } = await stopped.done
  assert.equal(stderr, 'LOCK_BUSY')
  assert.equal(existsSync(result), false)
  assert.equal(readFileSync(gate, 'utf8'), next)
  assert.equal(readFileSync(lock, 'utf8'), record)
  assert.equal(existsSync(guard), false)
}))

// A dead lock behind an abandoned gate, and one writer that meets the given refusals.
const refusedAtGate = async ({ root, lock, start }, { waitMs = 100, isClocked = false, ...refusal }) => {
  const gate = `${lock}.recover`, result = join(root, 'result')
  const record = deadLock(lock), abandoned = goneRecord()
  writeFileSync(gate, abandoned)
  aged(gate, 3_600_000)
  const refuse = refusal.refuse(gate, gateGuardOf(gate))
  const clockReport = isClocked ? join(root, 'clock.json') : undefined
  const { code, stderr } = await start({ lock, result, waitMs, staleMs: 30_000, refuse, clockReport }).done
  const clocked = isClocked ? JSON.parse(readFileSync(clockReport, 'utf8')) : null
  if (isClocked) unlinkSync(clockReport)
  const isWritten = existsSync(result)
  if (isWritten) {
    assert.equal(readFileSync(result, 'utf8'), 'written', 'written once')
    assert.deepEqual(readdirSync(root), ['result'], 'the lock, the gate and the guard are gone')
    unlinkSync(result)
  } else {
    assert.equal(readFileSync(gate, 'utf8'), abandoned)
    assert.equal(readFileSync(lock, 'utf8'), record)
    assert.deepEqual(readdirSync(root).sort(), ['install.lock', 'install.lock.recover'])
    for (const file of [gate, lock]) unlinkSync(file)
  }
  assert.equal(code, isWritten ? 0 : 1)
  return clocked === null ? stderr : { stderr, ...clocked }
}

test('a guard that cannot be taken, or a gate that cannot be removed, is reported as it is once the wait is over, not as busy (#2256)', async () => fixture(async tools => {
  for (const code of ['ENOSPC', 'EIO', 'EACCES']) {
    assert.equal(await refusedAtGate(tools, { refuse: (_, guard) => [{ file: guard, code, call: 'openSync' }] }), `${code}: synthetic openSync`)
    assert.equal(await refusedAtGate(tools, { refuse: gate => [{ file: gate, code, call: 'unlinkSync' }] }), `${code}: synthetic unlinkSync`)
  }
}))

test('a guard that Windows keeps refusing is reported as denied, or as the refused look at it, not as busy (#2256)', windowsOnly, () => fixture(async tools => {
  const create = guard => ({ file: guard, code: 'EPERM', call: 'openSync' })
  assert.equal(await refusedAtGate(tools, { refuse: (_, guard) => [create(guard)] }), 'LOCK_DENIED')
  assert.equal(await refusedAtGate(tools, { refuse: (_, guard) => [create(guard), { file: guard, code: 'EPERM', call: 'lstatSync' }] }), 'EPERM: synthetic lstatSync')
}))

test('a folder that lets no file be removed is reported as it is, also once the guard of this writer stays behind (#2256)', async () => fixture(async ({ root, lock, start }) => {
  const gate = `${lock}.recover`, guard = gateGuardOf(gate), result = join(root, 'result')
  deadLock(lock)
  writeFileSync(gate, goneRecord())
  aged(gate, 3_600_000)
  const refuse = [gate, guard].map(file => ({ file, code: 'EACCES', call: 'unlinkSync' }))
  const clockReport = join(root, 'clock.json')
  const { code, stderr } = await start({ lock, result, waitMs: 100, staleMs: 30_000, refuse, clockReport, meets: guard }).done
  assert.deepEqual([code, stderr], [1, 'EACCES: synthetic unlinkSync'])
  // The first try leaves its guard. Each one after it meets that guard, and the refusal comes when the wait is over.
  const { clock, metAt } = JSON.parse(readFileSync(clockReport, 'utf8'))
  assert.deepEqual({ clock, metAt }, { clock: 100, metAt: [10, 20, 30, 40, 50, 60, 70, 80, 90, 100] })
  unlinkSync(clockReport)
  assert.deepEqual(readdirSync(root).sort(), [basename(guard), 'install.lock', 'install.lock.recover'])
}))

test('a writer that meets a failure at an abandoned gate tries again until its wait is over, and writes when the last try works (#2256)', async () => fixture(async tools => {
  const triedUntil = times => refusedAtGate(tools, { isClocked: true, refuse: (_, guard) => [{ file: guard, code: 'ENOSPC', call: 'openSync', times }] })
  // A try at 0 ms and one after each pause of 10 ms: eleven in a wait of 100 ms.
  assert.deepEqual(await triedUntil(undefined), { stderr: 'ENOSPC: synthetic openSync', clock: 100, refusals: 11 })
  assert.deepEqual(await triedUntil(10), { stderr: '', clock: 100, refusals: 10 })
}))

test('a failure that passes while an abandoned gate is cleared does not stop the write (#2256)', async () => fixture(async tools => {
  const waitMs = 2000
  for (const code of ['ENOSPC', 'EIO', 'EACCES', 'EPERM']) {
    assert.equal(await refusedAtGate(tools, { waitMs, refuse: (_, guard) => [{ file: guard, code, call: 'openSync', times: 1 }] }), '')
    assert.equal(await refusedAtGate(tools, { waitMs, refuse: gate => [{ file: gate, code, call: 'unlinkSync', times: 1 }] }), '')
  }
  // The gate is looked at once before the guard is taken and twice under it. Each look can fail once, or from then on.
  for (const call of ['lstatSync', 'readFileSync']) {
    for (const skip of [0, 1, 2]) {
      assert.equal(await refusedAtGate(tools, { waitMs, refuse: gate => [{ file: gate, code: 'EIO', call, skip, times: 1 }] }), '')
      assert.equal(await refusedAtGate(tools, { refuse: gate => [{ file: gate, code: 'EIO', call, skip }] }), 'LOCK_BUSY', 'a gate that cannot be read is waited for')
    }
  }
}))

test('a guard that could not be let go does not stop the write, and the next abandoned gate is cleared all the same (#2256)', async () => fixture(async ({ root, lock, start }) => {
  const gate = `${lock}.recover`, guard = gateGuardOf(gate), result = join(root, 'result')
  const abandon = () => {
    deadLock(lock)
    writeFileSync(gate, goneRecord())
    aged(gate, 3_600_000)
  }
  abandon()
  const { code, stderr } = await start({ lock, result, waitMs: 0, staleMs: 30_000, refuse: [{ file: guard, code: 'EIO', call: 'unlinkSync' }] }).done
  assert.deepEqual([code, stderr], [0, ''])
  assert.equal(readFileSync(result, 'utf8'), 'written')
  assert.deepEqual(readdirSync(root).sort(), [basename(guard), 'result'], 'only the guard is left, as after a crash')
  abandon()
  aged(guard, 60_000)
  let calls = 0
  withLocalLock(lock, () => { calls += 1 }, { waitMs: 0, staleMs: 30_000 })
  assert.equal(calls, 1)
  assert.deepEqual(readdirSync(root), ['result'])
}))

test('an unreadable lock replaced before recovery takes its gate is judged again and kept when it is fresh or names a live owner (#2134)', async () => fixture(async ({ lock, start }) => {
  const live = JSON.stringify({ version: 1, pid: process.pid, token: 'c'.repeat(32) })
  for (const swapAtGate of [live, '']) {
    nulLock(lock)
    const skipped = await start({ lock, swapAtGate, waitMs: 100 }).done
    assert.equal(skipped.code, 1)
    assert.match(skipped.stderr, /LOCK_BUSY/)
    assert.equal(readFileSync(lock, 'utf8'), swapAtGate)
    assert.equal(existsSync(`${lock}.recover`), false)
  }
}))

test('a young lock of an exited process replaced before recovery takes its gate is judged again and kept (#2251)', async () => fixture(async ({ lock, start }) => {
  const live = JSON.stringify({ version: 1, pid: process.pid, token: 'c'.repeat(32) })
  for (const swapAtGate of [live, '']) {
    writeFileSync(lock, goneRecord())
    const skipped = await start({ lock, swapAtGate, waitMs: 100, staleMs: 30000, reclaimGone: true }).done
    assert.equal(skipped.code, 1)
    assert.match(skipped.stderr, /LOCK_BUSY/)
    assert.equal(readFileSync(lock, 'utf8'), swapAtGate)
    assert.equal(existsSync(`${lock}.recover`), false)
    unlinkSync(lock)
  }
}))

test('native lock cleanup preserves a replacement and releases after an action failure', async () => fixture(async ({ lock }) => {
  assert.throws(() => withLocalLock(lock, () => { throw new Error('ACTION_FAILED') }), /ACTION_FAILED/)
  assert.equal(existsSync(lock), false)
  assert.throws(() => withLocalLock(lock, () => {
    unlinkSync(lock)
    writeFileSync(lock, 'replacement-owner')
  }), /LOCK_OWNERSHIP_LOST/)
  assert.equal(readFileSync(lock, 'utf8'), 'replacement-owner')
}))

test('an uncreatable native lock fails before the mutation runs', async () => fixture(async ({ lock }) => {
  mkdirSync(lock)
  assert.throws(() => withLocalLock(lock, () => assert.fail('mutation ran'), { waitMs: 0 }))
  assert.equal(existsSync(lock), true)
}))

test('a Windows folder that denies lock creation reports LOCK_DENIED without running the mutation', { skip: process.platform !== 'win32' && 'Windows ACLs only' }, () => fixture(async ({ root, lock }) => {
  await withDeniedCreation(root, () => {
    for (const reclaimGone of [false, true]) {
      assert.throws(() => withLocalLock(lock, () => assert.fail('mutation ran'), { waitMs: 100, reclaimGone }), /^Error: LOCK_DENIED$/)
    }
    assert.equal(existsSync(lock), false)
    assert.equal(existsSync(`${lock}.recover`), false)
  })
  withLocalLock(lock, () => undefined)
  assert.equal(existsSync(lock), false)
}))

test('a held Windows lock remains LOCK_BUSY when its directory also denies creation', { skip: process.platform !== 'win32' && 'Windows ACLs only' }, () => fixture(async ({ root, lock }) => {
  const owner = JSON.stringify({ version: 1, pid: process.pid, token: 'a'.repeat(32) })
  writeFileSync(lock, owner)
  await withDeniedCreation(root, () => {
    assert.throws(() => withLocalLock(lock, () => assert.fail('mutation ran'), { waitMs: 100 }), /^Error: LOCK_BUSY$/)
    assert.equal(readFileSync(lock, 'utf8'), owner)
  })
}))


test('a lock create refused with EPERM while the lock file is absent takes the lock instead of reporting LOCK_DENIED', windowsOnly, () => fixture(async ({ root, lock, start }) => {
  const result = join(root, 'result')
  // Two refusals in a row, as when a releasing owner's unlink lands between the create and the stat, twice.
  for (const reclaimGone of [false, true]) {
    const taken = await start({ lock, result, waitMs: 0, epermCreates: 2, reclaimGone }).done
    assert.equal(taken.code, 0, taken.stderr)
    assert.equal(readFileSync(result, 'utf8'), 'written')
    rmSync(result)
    assert.deepEqual(readdirSync(root), [], `reclaimGone ${reclaimGone}`)
  }
}))

test('a lock create that stays refused with EPERM while the lock file is absent still reports LOCK_DENIED after a bounded number of tries', windowsOnly, () => fixture(async ({ root, lock, start }) => {
  const result = join(root, 'result'), attempts = join(root, 'attempts')
  for (const reclaimGone of [false, true]) {
    const denied = await start({ lock, result, waitMs: 0, epermCreates: 1000, attempts, reclaimGone }).done
    assert.equal(denied.code, 1)
    assert.match(denied.stderr, /^LOCK_DENIED$/)
    assert.equal(existsSync(result), false)
    // The first round makes 2 creates, each of the 5 further rounds 2 more.
    assert.equal(Number(readFileSync(attempts, 'utf8')), 12, `reclaimGone ${reclaimGone}`)
  }
}))

test('a lock whose stat is refused with EPERM while it is released counts as busy, and a stat that stays refused is reported', windowsOnly, () => fixture(async ({ root, lock, start }) => {
  const result = join(root, 'result')
  // A held lock: recovery cannot stat it and must leave it alone.
  const held = JSON.stringify({ version: 1, pid: process.pid, token: 'a'.repeat(32) })
  writeFileSync(lock, held)
  const first = await start({ lock, result, waitMs: 0, epermStat: true }).done
  assert.equal(first.code, 1)
  assert.match(first.stderr, /^LOCK_BUSY$/)
  assert.equal(readFileSync(lock, 'utf8'), held)
  unlinkSync(lock)
  // A create refused with EPERM whose follow-up stat is refused too: the file cannot be shown absent. It is tried again
  // a bounded number of times, then the stat error is reported as it is, not as a busy lock.
  const attempts = join(root, 'attempts')
  const second = await start({ lock, result, waitMs: 0, epermCreates: 1000, epermStat: true, attempts }).done
  assert.equal(second.code, 1)
  assert.match(second.stderr, /^EPERM: operation not permitted, lstat$/)
  assert.equal(Number(readFileSync(attempts, 'utf8')), 12)
  assert.equal(existsSync(result), false)
}))

test('failed native lock initialization closes its descriptor and preserves a detected replacement', async () => fixture(async ({ root, lock }) => {
  for (const initialFailure of ['write', 'fstat', 'fstat-replaced']) {
    const initialReport = join(root, 'initial-report'), result = join(root, 'result')
    const failed = spawnSync(process.execPath, ['--input-type=module', '-e', program, JSON.stringify({ lock, initialFailure, initialReport, result })], { encoding: 'utf8', windowsHide: true })
    assert.equal(failed.status, 1)
    assert.match(failed.stderr, /(?:WRITE|FSTAT)_EIO/)
    assert.deepEqual(JSON.parse(readFileSync(initialReport, 'utf8')), { closed: 1, open: 0 })
    assert.equal(existsSync(result), false)
    if (initialFailure === 'fstat-replaced') {
      assert.equal(readFileSync(lock, 'utf8'), 'replacement-owner')
      unlinkSync(lock)
    } else assert.equal(existsSync(lock), false)
  }
}))

// What a hook leaves after it had to stop a board script (#2882), and what the next writer makes of it.
const WORD = 'a'.repeat(32), STOPPED = 4242, TOKEN = 'c'.repeat(32), OTHER = 'e'.repeat(32)
const lockText = (pid, run, change = {}) => JSON.stringify({ version: 1, pid, started: 1_700_000_000_000, token: TOKEN, ...(run === undefined ? {} : { run }), ...change })
const noteOf = (lock, token = TOKEN) => `${lock}.${token}.stopped`
const noteStopped = async (lock, io = fs) => (await import('../hooks/lock-state.ts')).noteStoppedLock(io, lock, { pid: STOPPED, run: WORD })
const tryLock = async (lock, bounds) => {
  const { withLocalLock } = await import('../scripts/local-lock.ts')
  try { return withLocalLock(lock, () => 'taken', { waitMs: 0, ...bounds }) } catch (error) { return error.message }
}
const age = lock => { const at = new Date(Date.now() - 31_000); utimesSync(lock, at, at) }
// What can lie at a note's name without being one, and whether it is still there.
const entriesAt = (lock, note) => [
  ['a person\'s file', () => writeFileSync(note, 'my notes'), () => readFileSync(note, 'utf8') === 'my notes'],
  ['a second name of the lock', () => linkSync(lock, note), () => readFileSync(note, 'utf8') !== ''],
  ['a folder', () => mkdirSync(note), () => readdirSync(note).length === 0],
  ...process.platform === 'win32' ? [] : [['a link to an empty file', () => symlinkSync('/dev/null', note), () => readlinkSync(note) === '/dev/null']],
]

test('a lock whose program its hook has seen end is taken back at once, and its note goes with it (#2882)', async () => fixture(async ({ root, lock }) => {
  // The number is that of a program that runs, as where the stopped script ran in WSL or its number is in use again.
  for (const bounds of [{}, { reclaimGone: true }]) {
    writeFileSync(lock, lockText(process.pid, WORD))
    assert.equal(await tryLock(lock, bounds), 'LOCK_BUSY')
    writeFileSync(noteOf(lock), '')
    assert.equal(await tryLock(lock, bounds), 'taken')
    assert.deepEqual(readdirSync(root), [])
  }
}))

test('a hook notes only the lock that names both the number and the run word of its stopped script (#2882)', async () => fixture(async ({ root, lock }) => {
  const bad = [undefined, 'short', 7, [TOKEN], 'x/../moved'].map(token => lockText(STOPPED, WORD, { token }))
  for (const text of [lockText(STOPPED, OTHER), lockText(STOPPED), lockText(STOPPED + 1, WORD), lockText(STOPPED, WORD, { version: 2 }), ...bad, '', '{"version":1,"pi', 'null']) {
    writeFileSync(lock, text)
    // Not even for a moment: a note that is made and taken away again counts too.
    let made = 0
    await noteStopped(lock, { ...fs, writeFileSync: (...args) => { made++; fs.writeFileSync(...args) } })
    assert.deepEqual([made, readdirSync(root)], [0, [basename(lock)]], text)
  }
  unlinkSync(lock)
  await noteStopped(lock)
  mkdirSync(lock)
  await noteStopped(lock)
  assert.deepEqual(readdirSync(root), [basename(lock)])
  rmSync(lock, { recursive: true })
  const text = lockText(STOPPED, WORD)
  writeFileSync(lock, text)
  await noteStopped(lock)
  assert.deepEqual(readdirSync(root).sort(), [basename(lock), basename(noteOf(lock))])
  assert.deepEqual([readFileSync(lock, 'utf8'), readFileSync(noteOf(lock), 'utf8')], [text, ''])
  // What has that name already stays as it is.
  for (const [name, put, isThere] of entriesAt(lock, noteOf(lock))) {
    rmSync(noteOf(lock), { recursive: true })
    put()
    await noteStopped(lock)
    assert.ok(isThere(), name)
  }
}))

test('what is no ordinary file in the place of the lock does not hold the hook that looks at it (#2882)', async () => {
  // A named pipe that nobody writes to holds whoever opens it for good. Windows has none in folders.
  for (const [name, make] of [['a folder', mkdirSync], ['a named pipe', path => assert.equal(spawnSync('mkfifo', [path]).status, 0)]].slice(0, process.platform === 'win32' ? 1 : 2)) {
    await fixture(async ({ root, lock }) => {
      make(lock)
      const code = `import fs from 'node:fs'
import { noteStoppedLock } from ${JSON.stringify(new URL('../hooks/lock-state.ts', import.meta.url).href)}
noteStoppedLock({ ...fs, readFileSync: () => process.stdout.write('read') }, ${JSON.stringify(lock)}, { pid: ${STOPPED}, run: ${JSON.stringify(WORD)} })`
      const { status, stdout } = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL' })
      assert.deepEqual([status, stdout], [0, ''], name)
      assert.deepEqual(readdirSync(root), [basename(lock)], name)
    })
  }
})

test('a note frees no other lock and no lock without a whole record and a run word (#2882)', async () => fixture(async ({ root, lock }) => {
  const gone = exitedPid()
  for (const held of [
    // The hook was held up, and the lock has a new owner by now, which may have ended too.
    lockText(process.pid, WORD, { token: OTHER }), lockText(gone, WORD, { token: OTHER }),
    ...[undefined, 'not a word', 7].map(run => lockText(process.pid, run)),
    ...[{ version: 2 }, { started: 'soon' }, { pid: 0 }].map(change => lockText(gone, WORD, change)), '',
  ]) {
    writeFileSync(lock, held)
    writeFileSync(noteOf(lock), '')
    assert.equal(await tryLock(lock), 'LOCK_BUSY', held)
    assert.equal(readFileSync(lock, 'utf8'), held)
    assert.deepEqual(readdirSync(root).sort(), [basename(lock), basename(noteOf(lock))])
  }
}))

test('what is at a note\'s name and is no empty file frees no lock and is not removed with one (#2882)', async () => fixture(async ({ root, lock }) => {
  const gone = exitedPid()
  for (const [name, put, isThere] of entriesAt(lock, noteOf(lock))) {
    writeFileSync(lock, lockText(gone, WORD))
    put()
    assert.equal(await tryLock(lock), 'LOCK_BUSY', name)
    assert.ok(isThere(), name)
    // The lock itself goes by its age, as it would without this entry.
    age(lock)
    assert.equal(await tryLock(lock), 'taken', name)
    assert.deepEqual([isThere(), readdirSync(root)], [true, [basename(noteOf(lock))]], name)
    rmSync(noteOf(lock), { recursive: true })
  }
}))

test('a note does not get past the recovery gate that another program holds, nor past the proof a gate itself needs (#2882)', async () => fixture(async ({ lock }) => {
  const text = lockText(process.pid, WORD), gate = lockText(process.pid)
  writeFileSync(lock, text)
  writeFileSync(noteOf(lock), '')
  for (const proof of ['gone', 'gone-or-unread']) assert.equal(await tryLock(lock, { proof }), 'LOCK_BUSY')
  writeFileSync(`${lock}.recover`, gate)
  assert.equal(await tryLock(lock), 'LOCK_BUSY')
  assert.deepEqual([readFileSync(lock, 'utf8'), readFileSync(`${lock}.recover`, 'utf8'), readFileSync(noteOf(lock), 'utf8')], [text, gate, ''])
}))

test('a young lock that cannot be read is waited for like any other, before the recovery gate and under it (#2882)', async () => fixture(async ({ root, lock }) => {
  const { readFileSync: read } = fs
  // The number of the first read that is refused: with the note there, the second one is made under the gate.
  for (const first of [1, 2]) {
    writeFileSync(lock, lockText(process.pid, WORD))
    writeFileSync(noteOf(lock), '')
    let reads = 0
    fs.readFileSync = (file, ...rest) => {
      if (file === lock && ++reads >= first) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
      return read(file, ...rest)
    }
    syncBuiltinESMExports()
    try { assert.equal(await tryLock(lock), 'LOCK_BUSY') } finally { fs.readFileSync = read; syncBuiltinESMExports() }
    assert.deepEqual(readdirSync(root).sort(), [basename(lock), basename(noteOf(lock))])
  }
}))

test('every lock of a run names the word its hook gave it, and no program it starts inherits the word (#2882)', async () => fixture(async ({ root, lock }) => {
  const code = `import { withLocalLock } from ${JSON.stringify(moduleUrl)}
import { readFileSync } from 'node:fs'
const lock = ${JSON.stringify(lock)}
const taken = bounds => withLocalLock(lock, () => JSON.parse(readFileSync(lock, 'utf8')).run ?? null, bounds)
process.stdout.write(JSON.stringify([taken({}), taken({ reclaimGone: true }), process.env.AGENT_BOARD_LOCK_RUN ?? null]))`
  const words = given => {
    const env = { ...process.env }
    delete env.AGENT_BOARD_LOCK_RUN
    const out = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: root, encoding: 'utf8', windowsHide: true, env: given === undefined ? env : { ...env, AGENT_BOARD_LOCK_RUN: given } })
    return JSON.parse(out.stdout || `"${out.stderr}"`)
  }
  assert.deepEqual(words(WORD), [WORD, WORD, null])
  // No word, as from an older hook, and one that is no word: the record is as it was.
  assert.deepEqual(words(undefined), [null, null, null])
  assert.deepEqual(words('not a word'), [null, null, null])
}))
