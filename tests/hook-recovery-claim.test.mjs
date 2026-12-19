// The recovery claim of a hook worker (#2623): a torn or reused claim no longer blocks recovery, and one burst of
// requests starts a bounded number of passes. The worker half runs from its generated source with a fake clock, a
// fake sleep and a fake launcher over a real folder; the board half calls the owner check on real files.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { registerHooks } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { performance } from 'node:perf_hooks'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { hookRecoverySource } from '../hooks/hook-recovery.ts'

const importTs = async specifier => {
  const resolver = registerHooks({ resolve(name, context, next) {
    try { return next(name, context) } catch (error) {
      if (error.code !== 'ERR_MODULE_NOT_FOUND' || !name.startsWith('.')) throw error
      return next(`${name}.ts`, context)
    }
  } })
  try { return await import(specifier) } finally { resolver.deregister() }
}

const NAMES = ['path', 'fs', 'createHash', 'randomUUID', 'spawn', 'spawnSync', 'performance', 'fileURLToPath', 'value', 'hookError', 'safeAgent', 'Date', 'Atomics']
const hex = char => char.repeat(32)
const deadPid = () => {
  const result = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8', windowsHide: true, timeout: 5000 })
  assert.equal(result.status, 0)
  assert.throws(() => process.kill(result.pid, 0), error => error.code === 'ESRCH')
  return result.pid
}

// One folder, one progress file, one fake clock shared by every worker the test builds.
const world = (body, { wrap } = {}) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-recovery-claim-'))
  const progress = path.join(root, 'progress.md')
  const clock = { now: Date.now() }
  const launches = [], sleeps = [], errors = [], failed = []
  const normalized = process.platform === 'win32' ? path.resolve(progress).toLowerCase() : path.resolve(progress)
  const claim = path.join(root, `hook-recovery-${createHash('sha256').update(normalized).digest('hex')}.json`)
  const source = hookRecoverySource('SYNTHETIC_HOME', 'SYNTHETIC_SCRIPT', root).replaceAll('import.meta.url', JSON.stringify(pathToFileURL(path.join(root, 'worker.mjs')).href))
  const passes = []
  let uuids = 0
  const workerOf = (args = {}) => new Function(...NAMES, `${source}\nreturn { requestRecovery, recoverPending }`)(
    path, wrap ? wrap(fs) : fs, createHash, () => `${(++uuids).toString(16).padStart(8, '0')}-0000-0000-0000-000000000000`,
    (_executable, argv) => { launches.push(argv); return { once(name, handler) { if (name === 'error') failed.push(handler) }, unref() {} } },
    (_executable, argv) => { const pass = passes.shift(); assert.ok(pass, 'a pass was started that the test did not plan'); return { status: 0, signal: null, stdout: JSON.stringify(pass(argv)) } },
    { timeOrigin: clock.now }, url => String(url), name => ({ '--progress-file': progress, ...args })[name], code => errors.push(code), 'codex',
    { now: () => clock.now }, { wait: (_array, _index, _expected, ms) => { sleeps.push(ms); clock.now += ms } })
  const pending = name => { fs.mkdirSync(path.join(root, 'pending'), { recursive: true }); fs.writeFileSync(path.join(root, 'pending', `${name}.json`), JSON.stringify({ progress })) }
  const run = async () => { try { await body({ root, progress, claim, clock, launches, sleeps, errors, passes, workerOf, pending, failed }) } finally { fs.rmSync(root, { recursive: true, force: true }) } }
  return run()
}
// The worker a launch started: its arguments become the new worker's own.
const asked = launch => { const at = name => launch.indexOf(name) < 0 ? undefined : launch[launch.indexOf(name) + 1]; return { '--recovery-token': at('--recovery-token'), '--recovery-previous': at('--recovery-previous'), '--recovery-created': at('--recovery-created'), '--recovery-generation': at('--recovery-generation'), '--recovery-pause': at('--recovery-pause') } }
const fingerprintOf = text => createHash('sha256').update(Buffer.from(text)).digest('hex').slice(0, 32)
const setAge = (file, clock, ms) => fs.utimesSync(file, new Date(clock.now - ms), new Date(clock.now - ms))

test('a claim that cannot be written leaves no claim behind and asks for recovery by hand', () => world(({ claim, workerOf, launches, errors }) => {
  workerOf().requestRecovery()
  assert.equal(fs.existsSync(claim), false, 'a part-written claim was left in place')
  assert.deepEqual(launches, [])
  assert.deepEqual(errors, ['HOOK_RECOVERY_NEEDED'])
}, {
  wrap: real => ({ ...real, writeFileSync: () => { throw Object.assign(new Error('SYNTHETIC_DISK_FULL'), { code: 'ENOSPC' }) }, openSync: (...args) => real.openSync(...args) }),
}))

test('a torn claim is replaced once it is older than the takeover limit and not before', () => world(({ claim, workerOf, launches, clock, errors }) => {
  const torn = '{"version":1,"pid":'
  fs.writeFileSync(claim, torn)
  setAge(claim, clock, 0)
  workerOf().requestRecovery()
  clock.now += 29000
  workerOf().requestRecovery()
  assert.deepEqual(launches, [], 'a claim younger than 30 s may still be being written')
  clock.now += 2000
  workerOf().requestRecovery()
  assert.equal(launches.length, 1, JSON.stringify(errors))
  const next = asked(launches[0])
  assert.equal(next['--recovery-previous'], fingerprintOf(torn))
  assert.match(next['--recovery-token'], /^[a-f0-9]{32}$/)
  assert.notEqual(next['--recovery-token'], next['--recovery-previous'])
  assert.deepEqual(errors, [])
}))

test('a claim that is empty or holds another kind of value is torn too', () => world(({ claim, workerOf, launches, clock }) => {
  for (const text of ['', 'null', '[]', '{"version":2}']) {
    fs.writeFileSync(claim, text)
    setAge(claim, clock, 31000)
    launches.length = 0
    workerOf().requestRecovery()
    assert.equal(launches.length, 1, `claim ${JSON.stringify(text)}`)
    assert.equal(asked(launches[0])['--recovery-previous'], fingerprintOf(text))
    fs.rmSync(path.join(path.dirname(claim), path.basename(claim) + '.launch'), { force: true })
  }
}))

test('a claim of a live process that reused its pid is taken over and a legacy claim of a live pid is kept', () => world(({ claim, workerOf, launches, clock }) => {
  const reused = { version: 1, pid: process.pid, started: 1, token: hex('a'), created: clock.now - 60000 }
  fs.writeFileSync(claim, JSON.stringify(reused))
  workerOf().requestRecovery()
  assert.equal(launches.length, 1, 'a claim with a start time leaves the check to the board, which can read it')
  assert.equal(asked(launches[0])['--recovery-previous'], reused.token)
  // A claim written before start times were recorded cannot tell its holder from another process under that pid.
  const legacy = { version: 1, pid: process.pid, token: hex('b'), created: clock.now - 60000 }
  fs.writeFileSync(claim, JSON.stringify(legacy))
  launches.length = 0
  fs.rmSync(`${claim}.launch`, { force: true })
  workerOf().requestRecovery()
  assert.deepEqual(launches, [])
}))

test('requests that arrive together on a stale claim start one recovery, and a takeover that never happened is tried again after its window', () => world(({ claim, workerOf, launches, clock }) => {
  fs.writeFileSync(claim, JSON.stringify({ version: 1, pid: deadPid(), token: hex('c'), created: clock.now - 60000 }))
  for (let i = 0; i < 6; i += 1) workerOf().requestRecovery()
  assert.equal(launches.length, 1, `${launches.length} recoveries were started for one stale claim`)
  clock.now += 4000
  workerOf().requestRecovery()
  assert.equal(launches.length, 1)
  clock.now += 5000
  workerOf().requestRecovery()
  assert.equal(launches.length, 2, 'the first takeover never ran, so the next request may start another')
}))

test('a busy pass waits before the next one and each wait is longer, within the job', () => world(({ claim, workerOf, launches, passes, sleeps, clock, pending }) => {
  pending('first')
  workerOf().requestRecovery()
  assert.equal(launches.length, 1)
  passes.push(() => ({ recoveryVersion: 1, processed: 0, pending: 1, owner: 'busy' }), () => ({ recoveryVersion: 1, processed: 0, pending: 1, owner: 'busy' }), () => ({ recoveryVersion: 1, processed: 0, pending: 1, owner: 'busy' }))
  workerOf(asked(launches[0])).recoverPending()
  assert.deepEqual(sleeps, [50, 100])
  assert.equal(passes.length, 0)
  assert.equal(fs.existsSync(claim), false, 'a recovery that gives up releases its claim, so the next request starts one')
}))

test('an event that lands after the last pass gets a follow-up recovery with no further prompt, a bounded number of times', () => world(({ claim, workerOf, launches, passes, errors, pending }) => {
  const arrives = name => () => { pending(name); return { recoveryVersion: 1, processed: 1, pending: 0, owner: 'owned' } }
  pending('first')
  workerOf().requestRecovery()
  let next = asked(launches[0])
  for (let generation = 0; generation < 3; generation += 1) {
    passes.push(arrives(`a${generation}`), arrives(`b${generation}`), arrives(`c${generation}`))
    workerOf(next).recoverPending()
    assert.equal(passes.length, 0)
    if (generation < 2) {
      assert.equal(launches.length, generation + 2, `generation ${generation} left its late event with no wake`)
      next = asked(launches.at(-1))
      assert.equal(next['--recovery-generation'], String(generation + 1))
    }
  }
  assert.equal(launches.length, 3, 'follow-ups are capped')
  assert.deepEqual(errors, ['HOOK_RECOVERY_NEEDED'])
  assert.equal(fs.existsSync(claim), false)
}))

test('a recovery that drains the queue releases its claim at once and a request just after starts a new one', () => world(({ claim, workerOf, launches, passes, errors, pending, clock }) => {
  pending('first')
  workerOf().requestRecovery()
  passes.push(() => { fs.rmSync(path.join(path.dirname(claim), 'pending', 'first.json')); return { recoveryVersion: 1, processed: 1, pending: 0, owner: 'owned' } })
  workerOf(asked(launches[0])).recoverPending()
  assert.equal(fs.existsSync(claim), false)
  assert.deepEqual(errors, [])
  pending('late')
  workerOf().requestRecovery()
  assert.equal(launches.length, 2)
  assert.equal(JSON.parse(fs.readFileSync(claim, 'utf8')).pid, process.pid)
}))

test('a takeover of a torn claim is accepted by the recovery that read it and the claim then holds a whole record', async () => {
  const { claimHookRecovery } = await importTs(new URL('../scripts/hook-recovery-owner.ts', import.meta.url).href)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-recovery-owner-'))
  try {
    const progress = path.join(root, 'progress.md')
    const selected = process.platform === 'win32' ? path.resolve(progress).toLowerCase() : path.resolve(progress)
    const file = path.join(root, `hook-recovery-${createHash('sha256').update(selected).digest('hex')}.json`)
    const torn = '{"version":1,"pid":12'
    fs.writeFileSync(file, torn)
    const request = { token: hex('1'), previous: fingerprintOf(torn), pid: process.pid, created: Date.now() }
    assert.equal(claimHookRecovery(root, progress, request), false, 'a claim younger than 30 s is left alone')
    fs.utimesSync(file, new Date(Date.now() - 31000), new Date(Date.now() - 31000))
    assert.equal(claimHookRecovery(root, progress, { ...request, previous: hex('2') }), false, 'a recovery that read other bytes does not replace these')
    assert.equal(claimHookRecovery(root, progress, { ...request, previous: request.token }), false)
    assert.equal(fs.readFileSync(file, 'utf8'), torn)
    assert.equal(claimHookRecovery(root, progress, request), true)
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.deepEqual([saved.version, saved.pid, saved.token, saved.created], [1, process.pid, request.token, request.created])
    assert.equal(claimHookRecovery(root, progress, request), true, 'its own claim is its own')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('a live pid whose recorded start differs from the process is replaced and one whose start matches is kept', async () => {
  const { claimHookRecovery } = await importTs(new URL('../scripts/hook-recovery-owner.ts', import.meta.url).href)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-recovery-owner-'))
  try {
    const progress = path.join(root, 'progress.md')
    const selected = process.platform === 'win32' ? path.resolve(progress).toLowerCase() : path.resolve(progress)
    const file = path.join(root, `hook-recovery-${createHash('sha256').update(selected).digest('hex')}.json`)
    const write = started => fs.writeFileSync(file, JSON.stringify({ version: 1, pid: process.pid, ...(started === undefined ? {} : { started }), token: hex('a'), created: Date.now() - 60000 }))
    const request = { token: hex('b'), previous: hex('a'), pid: process.pid, created: Date.now() }
    // The claim holder is this very process, so its own start time answers without a system lookup.
    write(Math.round(performance.timeOrigin))
    assert.equal(claimHookRecovery(root, progress, request), false, 'the holder started when the claim says')
    write(undefined)
    assert.equal(claimHookRecovery(root, progress, request), false, 'a claim with no start time keeps a live pid')
    write(1)
    assert.equal(claimHookRecovery(root, progress, request), true, 'another process holds that pid now')
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).token, request.token)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

const ownerFile = root => {
  const progress = path.join(root, 'progress.md')
  const selected = process.platform === 'win32' ? path.resolve(progress).toLowerCase() : path.resolve(progress)
  return { progress, file: path.join(root, `hook-recovery-${createHash('sha256').update(selected).digest('hex')}.json`) }
}
const loadOwner = async () => (await importTs(new URL('../scripts/hook-recovery-owner.ts', import.meta.url).href)).claimHookRecovery

test('a claim that fails its field checks is replaced once its file is past its age limit', async () => world(async ({ claim, workerOf, launches, clock, root, progress }) => {
  // A clock change can leave a claim whose created time lies far ahead: it parses, but is no claim. Its age is the file's.
  const text = JSON.stringify({ version: 1, pid: deadPid(), token: hex('a'), created: clock.now + 120000 })
  fs.writeFileSync(claim, text)
  setAge(claim, clock, 5000)
  workerOf().requestRecovery()
  assert.deepEqual(launches, [], 'a claim file younger than 30 s is left alone')
  setAge(claim, clock, 31000)
  workerOf().requestRecovery()
  assert.equal(launches.length, 1, 'a claim that fails its field checks blocked recovery for good')
  assert.equal(asked(launches[0])['--recovery-previous'], fingerprintOf(text))
  const claimHookRecovery = await loadOwner()
  const request = { token: hex('2'), previous: fingerprintOf(text), pid: process.pid, created: Date.now() }
  assert.equal(claimHookRecovery(root, progress, request), true)
  assert.equal(JSON.parse(fs.readFileSync(claim, 'utf8')).token, request.token)
}))

test('two candidates for one torn recovery claim: exactly one takes it over', async () => {
  const claimHookRecovery = await loadOwner()
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-recovery-owner-'))
  try {
    const { progress, file } = ownerFile(root)
    const torn = '{"version":1,"pid":'
    fs.writeFileSync(file, torn)
    fs.utimesSync(file, new Date(Date.now() - 31000), new Date(Date.now() - 31000))
    const request = token => ({ token, previous: fingerprintOf(torn), pid: process.pid, created: Date.now() })
    const outcomes = [claimHookRecovery(root, progress, request(hex('1'))), claimHookRecovery(root, progress, request(hex('2')))]
    assert.deepEqual(outcomes, [true, false], 'a second candidate replaced the first one\'s new claim')
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).token, hex('1'))
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('a hook worker stopped while writing its recovery claim leaves no claim under the final name, and the next hook\'s recovery runs at once', () => {
  const state = { stopped: true }
  // The worker is stopped after the first bytes of the claim reached the file it was writing.
  return world(({ claim, workerOf, launches, errors }) => {
    workerOf().requestRecovery()
    assert.equal(fs.existsSync(claim), false, 'part of a claim was left under the final name')
    assert.deepEqual(launches, [])
    state.stopped = false
    workerOf().requestRecovery()
    assert.equal(launches.length, 1, 'the next hook\'s recovery did not start')
    assert.equal(JSON.parse(fs.readFileSync(claim, 'utf8')).token, asked(launches[0])['--recovery-token'])
    assert.deepEqual(errors, ['HOOK_RECOVERY_NEEDED'])
  }, { wrap: real => ({ ...real,
    writeFileSync: (target, data, options) => {
      if (!state.stopped || String(target).endsWith('.launch')) return real.writeFileSync(target, data, options)
      if (typeof target === 'number') real.writeSync(target, String(data).slice(0, 12)); else real.writeFileSync(target, String(data).slice(0, 12), options)
      throw Object.assign(new Error('SYNTHETIC_STOP'), { code: 'EINTR' })
    } }) })
})

test('a takeover that could not start does not keep the next request from trying', () => world(({ claim, workerOf, launches, failed, clock, errors }) => {
  fs.writeFileSync(claim, JSON.stringify({ version: 1, pid: deadPid(), token: hex('c'), created: clock.now - 60000 }))
  workerOf().requestRecovery()
  assert.equal(launches.length, 1)
  failed[0](new Error('SYNTHETIC_SPAWN'))
  assert.deepEqual(errors, ['HOOK_RECOVERY_NEEDED'])
  workerOf().requestRecovery()
  assert.equal(launches.length, 2, 'the launch stamp of a takeover that never ran held back the next request')
}))

test('a claim of a live helper started after the claim was made is kept, and a start time that matches is not read as a reused pid', async () => {
  const claimHookRecovery = await loadOwner()
  const { processStarted } = await importTs(new URL('../scripts/local-lock.ts', import.meta.url).href)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-recovery-owner-'))
  const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore', windowsHide: true })
  try {
    const { progress, file } = ownerFile(root)
    const started = processStarted(holder.pid, 5000)
    assert.equal(typeof started, 'number')
    // The claim is 60 s old but the helper started later, as a helper does: only a different start time marks a reused pid.
    fs.writeFileSync(file, JSON.stringify({ version: 1, pid: holder.pid, started, token: hex('a'), created: Date.now() - 60000 }))
    assert.equal(claimHookRecovery(root, progress, { token: hex('b'), previous: hex('a'), pid: process.pid, created: Date.now() }), false)
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).token, hex('a'))
  } finally { holder.kill(); fs.rmSync(root, { recursive: true, force: true }) }
})

test('events that each arrive just after a recovery releases its claim start a bounded number of helpers and are all replayed with no further prompt', () => world(({ claim, workerOf, launches, passes, errors, pending, clock, progress, root }) => {
  const drain = () => { for (const name of fs.readdirSync(path.join(root, 'pending'))) fs.rmSync(path.join(root, 'pending', name)); return { recoveryVersion: 1, processed: 1, pending: 0, owner: 'owned' } }
  // A helper runs when its pause is over; its own wait moves the fake clock to that moment.
  const helpers = []
  const runDue = until => {
    for (;;) {
      const due = helpers.filter(helper => helper.at <= until).sort((a, b) => a.at - b.at)[0]
      if (!due) return
      helpers.splice(helpers.indexOf(due), 1)
      clock.now = Math.max(clock.now, due.start)
      passes.push(drain)
      workerOf(due.args).recoverPending()
    }
  }
  const request = () => {
    const before = launches.length
    workerOf().requestRecovery()
    for (const launch of launches.slice(before)) { const args = asked(launch); helpers.push({ args, start: clock.now, at: clock.now + Number(args['--recovery-pause'] ?? 0) }) }
  }
  pending('e0'); request(); runDue(clock.now)
  const origin = clock.now
  for (let i = 1; i <= 10; i += 1) {
    const arrival = origin + i * 100
    runDue(arrival)
    clock.now = Math.max(clock.now, arrival)
    pending('e' + i); request()
  }
  runDue(clock.now + 2000)
  assert.deepEqual(fs.readdirSync(path.join(root, 'pending')), [], 'a queued event was left with no helper to replay it')
  assert.equal(fs.existsSync(claim), false)
  assert.deepEqual(errors, [])
  assert.ok(launches.length <= 4, `${launches.length} helpers were started for 11 events inside one second and a half`)
}))
