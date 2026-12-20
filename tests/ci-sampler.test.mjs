import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pause as sleep } from './helpers/wait.mjs'

// The sampler is a PowerShell script for the Windows CI jobs (#1249), so its tests run there only.
// CI has pwsh; a Windows computer without it falls back to the built-in powershell.exe, which the
// script also supports. The workflow test runs everywhere.
const script = fileURLToPath(new URL('../scripts/ci-sampler.ps1', import.meta.url))
const workflow = fileURLToPath(new URL('../.github/workflows/test.yml', import.meta.url))
const shell = process.platform === 'win32' ? ['pwsh', 'powershell'].find(name => spawnSync(name, ['-NoProfile', '-Command', 'exit 0']).status === 0) : undefined
const skip = process.platform !== 'win32' ? 'Windows sampler' : !shell && 'no PowerShell found'
const scratch = () => mkdtempSync(join(tmpdir(), 'ci-sampler-'))
const waitFor = async (check, ms) => {
  for (let waited = 0; waited < ms; waited += 100) {
    if (check()) return true
    await sleep(100)
  }
  return check()
}
const pidAlive = pid => { try { process.kill(pid, 0); return true } catch { return false } }
const readJson = path => { try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return undefined } }
const aliveOf = dir => readJson(join(dir, 'alive.json'))
const gapLines = dir => { try { return readFileSync(join(dir, 'gaps.jsonl'), 'utf8').split('\n').filter(Boolean) } catch { return [] } }
const stop = dir => spawnSync(shell, ['-NoProfile', '-File', script, 'stop', dir], { encoding: 'utf8', timeout: 20000 })
// The loop, run as this test's own child. Its stop file ends it once the test has what it waits
// for, and `finally` ends it if it is still running.
const runLoop = async (dir, args, ready, file = script) => {
  const child = spawn(shell, ['-NoProfile', '-File', file, 'run', dir, ...args], { stdio: 'ignore', windowsHide: true })
  const exited = new Promise(done => child.on('exit', done))
  try {
    // A slow shell start must not let the stop file come before the first tick.
    assert.ok(await waitFor(ready, 30000), 'the sampler ticked')
    writeFileSync(join(dir, 'stop'), 'stop')
    return await Promise.race([exited, sleep(10000).then(() => 'timeout')])
  } finally {
    if (child.exitCode === null) {
      child.kill()
      await Promise.race([exited, sleep(5000)])
    }
  }
}
const record = (gapMs, at, extra = {}) => ({ at, gapMs, wallMs: gapMs, systemBusyMs: 100, systemIdleMs: 100, cores: 2, readMs: 5, sinceSnapshotMs: gapMs, top: [], totalCpuMs: 0, freeMemoryMB: 4000, diskQueue: 0, ...extra })
const ended = { ticks: 40, gaps: 0, saved: 0, gapMs: 1000, maxGapMs: 0, ended: true }

test('a gap writes one line with every field, and stop prints it with the share the system counted', { skip }, async () => {
  const dir = scratch()
  try {
    const code = await runLoop(dir, ['-GapMs', '0'], () => gapLines(dir).length >= 1)
    assert.equal(code, 0)
    const lines = gapLines(dir)
    for (const line of lines) {
      const gap = JSON.parse(line)
      assert.ok(!Number.isNaN(Date.parse(gap.at)), 'at is a date')
      for (const field of ['gapMs', 'wallMs', 'systemBusyMs', 'systemIdleMs', 'readMs', 'sinceSnapshotMs', 'totalCpuMs']) assert.equal(typeof gap[field], 'number', field)
      assert.ok(gap.readMs >= 0)
      assert.ok(Number.isInteger(gap.cores) && gap.cores >= 1)
      assert.ok(Array.isArray(gap.top) && gap.top.length <= 10)
      for (const row of gap.top) assert.deepEqual([typeof row.name, typeof row.id, typeof row.cpuMs], ['string', 'number', 'number'])
      assert.ok('freeMemoryMB' in gap && 'diskQueue' in gap)
    }
    const alive = aliveOf(dir)
    assert.equal(alive.ended, true)
    assert.equal(alive.saved, alive.gaps)
    const stopped = stop(dir)
    assert.equal(stopped.status, 0, stopped.stderr)
    assert.match(stopped.stdout, new RegExp(`^windows sampler: ${alive.ticks} ticks, ${alive.gaps} gaps over 0 ms\\r?$`, 'm'))
    assert.match(stopped.stdout, /^gap \d+ ms, accounted \d+(\.\d+)?: \{/m)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a quiet run records no gap and stop says 0 gaps', { skip }, async () => {
  const dir = scratch()
  try {
    const code = await runLoop(dir, ['-GapMs', '60000'], () => aliveOf(dir)?.ticks >= 1)
    assert.equal(code, 0)
    assert.equal(existsSync(join(dir, 'gaps.jsonl')), false)
    const stopped = stop(dir)
    assert.equal(stopped.status, 0, stopped.stderr)
    assert.match(stopped.stdout, /^windows sampler: \d+ ticks, 0 gaps over 60000 ms\r?$/m)
    assert.doesNotMatch(stopped.stdout, /^gap /m)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a pause inside a periodic snapshot is recorded as a gap', { skip }, async () => {
  const dir = scratch()
  try {
    // A snapshot every tick, each held 1.5 s: the wait stands in for a VM pause during the snapshot.
    const code = await runLoop(dir, ['-GapMs', '1000', '-SnapshotMs', '0', '-SnapshotDelayMs', '1500'], () => gapLines(dir).length >= 1)
    assert.equal(code, 0)
    const gaps = gapLines(dir).map(line => JSON.parse(line))
    assert.ok(gaps.some(gap => gap.gapMs >= 1500 && gap.wallMs >= 1400), `a gap of at least the held time on both clocks: ${JSON.stringify(gaps)}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a gap that could not be saved shows the record as incomplete', { skip }, async () => {
  const dir = scratch()
  try {
    // A folder where the record file should be, so every write of a gap fails.
    mkdirSync(join(dir, 'gaps.jsonl'))
    const code = await runLoop(dir, ['-GapMs', '0'], () => aliveOf(dir)?.gaps >= 1)
    assert.equal(code, 0)
    const alive = aliveOf(dir)
    assert.equal(alive.saved, 0)
    const stopped = stop(dir)
    assert.equal(stopped.status, 0, stopped.stderr)
    assert.match(stopped.stdout, new RegExp(`, ${alive.gaps} not saved \\(the record is incomplete\\)`))
    // A loop that has not ended still shows its unsaved gaps.
    writeFileSync(join(dir, 'alive.json'), JSON.stringify({ ...ended, ended: false, gaps: 3, saved: 1 }))
    const late = stop(dir)
    assert.equal(late.status, 0, late.stderr)
    assert.match(late.stdout, /^windows sampler: 40 ticks, 3 gaps over 1000 ms, the loop had not ended after 3 s, 2 not saved \(the record is incomplete\)\r?$/m)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('stop exits 0 with a summary for a missing folder, a corrupt line and unreadable counters', { skip }, () => {
  const dir = scratch()
  try {
    const missing = stop(join(dir, 'missing'))
    assert.equal(missing.status, 0, missing.stderr)
    assert.match(missing.stdout, /^windows sampler: no record \(the sampler did not start\)/)
    assert.equal(existsSync(join(dir, 'missing')), false)

    writeFileSync(join(dir, 'alive.json'), JSON.stringify({ ...ended, gaps: 2, saved: 2 }))
    writeFileSync(join(dir, 'gaps.jsonl'), `{"at":\n${JSON.stringify(record(9000, '2026-01-31T09:30:00.0000000Z', { systemBusyMs: null, systemIdleMs: null }))}\n`)
    const corrupt = stop(dir)
    assert.equal(corrupt.status, 0, corrupt.stderr)
    assert.match(corrupt.stdout, /^windows sampler: 40 ticks, 2 gaps over 1000 ms, 1 unreadable lines in gaps\.jsonl\r?$/m)
    assert.match(corrupt.stdout, /^gap 9000 ms, accounted unknown: \{/m)

    writeFileSync(join(dir, 'alive.json'), 'not json')
    const noAlive = stop(dir)
    assert.equal(noAlive.status, 0, noAlive.stderr)
    assert.match(noAlive.stdout, /^windows sampler: \? ticks, 2 gaps over 1000 ms, no readable alive\.json/m)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('stop prints accounted = (busy + idle) / (gap x cores) for the 20 largest gaps, in the order they were written', { skip }, () => {
  const dir = scratch()
  try {
    // 25 gaps; the five smallest are the first five.
    const gaps = Array.from({ length: 25 }, (_, i) => record(1001 + i, `2026-01-31T09:30:${String(10 + i).padStart(2, '0')}.0000000Z`))
    gaps[24] = record(4000, gaps[24].at, { systemBusyMs: 1000, systemIdleMs: 5000 })
    writeFileSync(join(dir, 'alive.json'), JSON.stringify({ ...ended, gaps: 25, saved: 25 }))
    writeFileSync(join(dir, 'gaps.jsonl'), gaps.map(gap => JSON.stringify(gap)).join('\n') + '\n')
    const stopped = stop(dir)
    assert.equal(stopped.status, 0, stopped.stderr)
    const printed = stopped.stdout.split(/\r?\n/).filter(line => line.startsWith('gap '))
    assert.equal(printed.length, 20)
    assert.deepEqual(printed.map(line => Number(line.split(' ')[1])), [...gaps.slice(5, 24).map(gap => gap.gapMs), 4000])
    // (1000 + 5000) / (4000 x 2) and (100 + 100) / (1006 x 2).
    assert.match(printed[19], /^gap 4000 ms, accounted 0\.75: \{/)
    assert.match(printed[0], /^gap 1006 ms, accounted 0\.1: \{/)
    assert.match(stopped.stdout, /^5 smaller gaps not shown\r?$/m)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a memory read that fails without stopping is recorded as unknown, not as no free memory', { skip }, async () => {
  const dir = scratch()
  // A function of the same name runs instead of the cmdlet: it reports an error and returns nothing, as a failed CIM query can.
  const child = spawn(shell, ['-NoProfile', '-Command', `function Get-CimInstance { Write-Error 'synthetic CIM failure' }; & '${script.replaceAll("'", "''")}' run '${dir.replaceAll("'", "''")}' -GapMs 0`], { stdio: 'ignore', windowsHide: true })
  const exited = new Promise(done => child.on('exit', done))
  try {
    assert.ok(await waitFor(() => gapLines(dir).length >= 1, 30000), 'a gap was written')
    writeFileSync(join(dir, 'stop'), 'stop')
    await Promise.race([exited, sleep(10000)])
    const gaps = gapLines(dir).map(line => JSON.parse(line))
    assert.ok(gaps.length >= 1)
    for (const gap of gaps) assert.equal(gap.freeMemoryMB, null)
  } finally {
    if (child.exitCode === null) {
      child.kill()
      await Promise.race([exited, sleep(5000)])
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

// One line of samples.jsonl: the second that ended at 05:39:20 plus `i`, with two claude processes that used `claudeCpuMs` together.
const sample = (i, claudeCpuMs, extra = {}) => ({ at: new Date(Date.UTC(2026, 0, 31, 5, 39, 20 + i)).toISOString(), ms: 1000, busyMs: claudeCpuMs + 100, idleMs: 3900 - claudeCpuMs, disks: [{ id: 0, queue: 0, busyPct: 1, readKB: 0, writeKB: 4 }], claude: 2, claudeCpuMs, processes: [], readMs: 2, ...extra })
const writeSamples = (dir, samples) => {
  writeFileSync(join(dir, 'alive.json'), JSON.stringify(ended))
  writeFileSync(join(dir, 'samples.jsonl'), samples.map(one => `${typeof one === 'string' ? one : JSON.stringify(one)}\n`).join(''))
}
// The numbers of the line a minute has for `what`, one for each second.
const seconds = (stdout, what, minute) => stdout.split(/\r?\n/).find(line => line.startsWith(`${what} ${minute}Z, `))?.split(': ')[1].split(' ')
// The real loop, run from a copy of the script with each [from, to] in `changes` made: to that copy, this Windows is another one.
const runChanged = async (dir, changes, ready = () => true) => {
  let text = readFileSync(script, 'utf8')
  for (const [from, to] of changes) {
    assert.equal(text.split(from).length, 2, `${from} is in the script once`)
    text = text.replace(from, () => to)
  }
  const copy = join(dir, 'ci-sampler.ps1')
  writeFileSync(copy, text)
  assert.equal(await runLoop(dir, ['-GapMs', '60000', '-SampleMs', '0'], () => aliveOf(dir)?.ticks >= 1 && ready(), copy), 0)
}
const sampleLines = dir => { try { return readFileSync(join(dir, 'samples.jsonl'), 'utf8').split('\n').filter(Boolean) } catch { return [] } }
const samplesOfChanged = async (dir, changes, ready) => {
  await runChanged(dir, changes, ready)
  const samples = sampleLines(dir).map(line => JSON.parse(line))
  assert.ok(samples.length >= 1)
  return samples
}
// A disk as a sample may have it: what Windows does not give is null. After a reading that failed, only the queue is known at first.
const assertDisk = disk => {
  const counted = [disk.busyPct, disk.readKB, disk.writeKB]
  assert.ok(Number.isInteger(disk.id) && (disk.queue === null || Number.isInteger(disk.queue)), JSON.stringify(disk))
  assert.ok(counted.every(one => one === null) || (disk.queue !== null && counted.every(Number.isInteger)), JSON.stringify(disk))
}
const printedSamples = stdout => stdout.split(/\r?\n/).filter(line => line.startsWith('sample ')).map(line => JSON.parse(line.slice(7)))

test('#1786: a silence of the claude processes is printed at stop with its wall-clock times, and the samples around it', { skip }, () => {
  const dir = scratch()
  try {
    // 60 busy seconds, except five from 05:39:36 in which the two processes did nothing while the disk queued.
    const quiet = i => i >= 17 && i <= 21
    const samples = Array.from({ length: 60 }, (_, i) => quiet(i) ? sample(i, 0, { disks: [{ id: 0, queue: 9, busyPct: 100, readKB: 0, writeKB: 0 }] }) : sample(i, 1500 + i))
    writeSamples(dir, samples)
    const stopped = stop(dir)
    assert.equal(stopped.status, 0, stopped.stderr)
    const lines = stopped.stdout.split(/\r?\n/)
    assert.equal(lines[0], 'windows sampler: 40 ticks, 0 gaps over 1000 ms', 'the first line stays as it was')
    assert.equal(lines[1], 'windows samples: 60, read in 2 ms (median), 2 ms at most')
    const stretch = lines.indexOf('quiet stretch: claude processes at 0% of one core, samples 2026-01-31T05:39:37.000Z to 2026-01-31T05:39:39.000Z')
    assert.ok(stretch > 0, stopped.stdout)
    // The quietest stretch comes first: its three samples, the two before and the two after, each line as it was written.
    assert.deepEqual(lines.slice(stretch + 1, stretch + 8), samples.slice(15, 22).map(one => `sample ${JSON.stringify(one)}`))
    // Every other second can be looked up too: two lines a minute, one entry a second.
    const cpu = seconds(stopped.stdout, 'claude CPU', '2026-01-31T05:39')
    const disk = seconds(stopped.stdout, 'disk', '2026-01-31T05:39')
    assert.deepEqual([cpu?.length, disk?.length], [60, 60], stopped.stdout)
    assert.deepEqual(cpu.slice(18, 44), ['.', '.', ...samples.slice(0, 24).map(one => String(Math.round(one.claudeCpuMs / 10)))])
    assert.deepEqual(disk.slice(18, 44), ['.', '.', ...samples.slice(0, 24).map((_, i) => quiet(i) ? '9/100' : '0/1')])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#1786: a stall outside the three quietest stretches is still found by its time, with its CPU and its disk', { skip }, () => {
  const dir = scratch()
  try {
    // The three quietest stretches are the start, a change of test file and the end. In the stall, 05:40:00 to 05:40:04,
    // the claude processes still used some CPU, and the second of two disks had the queue.
    const idle = i => i < 3 || (i >= 25 && i < 28) || i >= 97
    const stalled = i => i >= 40 && i < 45
    const disks = [{ id: 0, queue: 0, busyPct: 2, readKB: 0, writeKB: 4 }, { id: 1, queue: 7, busyPct: 100, readKB: 0, writeKB: 0 }]
    writeSamples(dir, Array.from({ length: 100 }, (_, i) => stalled(i) ? sample(i, 400, { disks }) : sample(i, idle(i) ? 0 : 1500)))
    const stopped = stop(dir)
    assert.equal(stopped.status, 0, stopped.stderr)
    assert.equal(stopped.stdout.match(/^quiet stretch: claude processes at 0% /gm)?.length, 3, stopped.stdout)
    assert.ok(printedSamples(stopped.stdout).every(one => one.claudeCpuMs !== 400), 'the stall is in none of the three stretches')
    assert.deepEqual(seconds(stopped.stdout, 'claude CPU', '2026-01-31T05:40').slice(0, 6), ['40', '40', '40', '40', '40', '150'])
    assert.deepEqual(seconds(stopped.stdout, 'disk', '2026-01-31T05:40').slice(0, 6), ['7/100', '7/100', '7/100', '7/100', '7/100', '0/1'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#1786: two samples that end in the same second never share an entry: its CPU and its disk are of one of them', { skip }, () => {
  const dir = scratch()
  try {
    const disk = (queue, busyPct) => ({ disks: [{ id: 0, queue, busyPct, readKB: 0, writeKB: 0 }] })
    const short = { at: '2026-01-31T05:39:20.300Z', ms: 200 }
    const in22 = { ...short, at: '2026-01-31T05:39:22.300Z' }
    const in24 = { ...short, at: '2026-01-31T05:39:24.300Z' }
    writeSamples(dir, [
      // The last sample comes right after the one before, when one of the two processes is gone.
      sample(0, 1500, disk(9, 100)), sample(0, 10, { ...short, ...disk(0, 1), claude: 1 }),
      // The other way round: only the short one has two processes.
      sample(2, 900, { ...disk(8, 90), claude: 1 }), sample(2, 100, { ...in22, ...disk(1, 2) }),
      // Both have them: the longer one says more about the second.
      sample(4, 700, disk(7, 80)), sample(4, 20, { ...in24, ...disk(2, 3) })
    ])
    const stopped = stop(dir)
    assert.equal(stopped.status, 0, stopped.stderr)
    const [cpu, disks] = ['claude CPU', 'disk'].map(what => seconds(stopped.stdout, what, '2026-01-31T05:39'))
    assert.deepEqual([20, 22, 24].map(second => [cpu[second], disks[second]]), [['150', '9/100'], ['50', '1/2'], ['70', '7/80']])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#1786: a silence comes before earlier stretches whose CPU share only rounds to 0%', { skip }, () => {
  const dir = scratch()
  try {
    const samples = Array.from({ length: 40 }, (_, i) => sample(i, i % 10 < 2 || i % 10 > 4 ? 1500 : i < 30 ? 4 : 0))
    writeSamples(dir, samples)
    const stopped = stop(dir)
    assert.equal(stopped.status, 0, stopped.stderr)
    const found = stopped.stdout.split(/\r?\n/).filter(line => line.startsWith('quiet stretch: '))
    assert.equal(found.length, 3, stopped.stdout)
    assert.equal(found[0], `quiet stretch: claude processes at 0% of one core, samples ${samples[32].at} to ${samples[34].at}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#1786: stop prints at most three stretches, none without two claude processes, and skips a broken line', { skip }, () => {
  const dir = scratch()
  try {
    writeSamples(dir, Array.from({ length: 200 }, (_, i) => sample(i, i % 10 > 5 ? 0 : 1500)))
    const many = stop(dir)
    assert.equal(many.status, 0, many.stderr)
    assert.equal(many.stdout.match(/^quiet stretch: /gm)?.length, 3, many.stdout)
    const shown = printedSamples(many.stdout).map(one => one.at)
    assert.equal(shown.length, 21)
    assert.equal(new Set(shown).size, 21, 'no sample is printed twice')

    writeSamples(dir, [...Array.from({ length: 20 }, (_, i) => sample(i, 0, { claude: i % 2 })), '{"at":'])
    const other = stop(dir)
    assert.equal(other.status, 0, other.stderr)
    assert.match(other.stdout, /^windows samples: 20, read in 2 ms \(median\), 2 ms at most, 1 unreadable lines in samples\.jsonl; two claude processes never ran at once, so none is shown\r?$/m)
    assert.deepEqual(printedSamples(other.stdout), [])
    assert.doesNotMatch(other.stdout, /^(?:quiet stretch|claude CPU)/m)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#1786: a record with only broken lines, or whose saved samples are gone, is not reported as no samples', { skip }, () => {
  const dir = scratch()
  try {
    writeSamples(dir, ['{"at":', 'not a sample'])
    const broken = stop(dir)
    assert.equal(broken.status, 0, broken.stderr)
    assert.match(broken.stdout, /^windows samples: none, 2 unreadable lines in samples\.jsonl\r?$/m)

    writeSamples(dir, [])
    writeFileSync(join(dir, 'alive.json'), JSON.stringify({ ...ended, samples: 12, samplesSaved: 12 }))
    const gone = stop(dir)
    assert.equal(gone.status, 0, gone.stderr)
    assert.match(gone.stdout, /^windows samples: none, 12 saved ones not found in samples\.jsonl\r?$/m)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#1786: a sampler that cannot read Windows at all says so at stop, and still counts gaps', { skip }, async () => {
  const dir = scratch()
  try {
    // The class that takes the samples does not compile, so it does not load.
    await runChanged(dir, [['public static class Machine {', 'public static class Machine { not C#']])
    const stopped = stop(dir)
    assert.equal(stopped.status, 0, stopped.stderr)
    assert.match(stopped.stdout, /^windows sampler: [1-9]\d* ticks, 0 gaps over 60000 ms\r?\nwindows samples: none, sampling failed \([\w.,]+\)\r?$/m)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#1786: a process name that is not ASCII is printed right in Windows PowerShell and PowerShell 7', { skip }, () => {
  const dir = scratch()
  try {
    const processes = [{ name: 'Z\u00e4hler \u6d4b\u8bd5', id: 7, cpuMs: 1, readKB: 0, writeKB: 0, ops: 0 }]
    writeSamples(dir, Array.from({ length: 3 }, (_, i) => sample(i, 0, { processes })))
    const stopped = stop(dir)
    assert.equal(stopped.status, 0, stopped.stderr)
    // Plain ASCII in the log, whatever the console's encoding is: one that happens to match the wrong reading would hide it.
    assert.match(stopped.stdout, /^[ -~\r\n]+$/)
    assert.deepEqual(printedSamples(stopped.stdout).map(one => one.processes), [processes, processes, processes])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#1786: a sample that cannot be saved adds no gap and does not stop the loop', { skip }, async () => {
  const dir = scratch()
  try {
    // A folder where the samples should go, so every write of them fails.
    mkdirSync(join(dir, 'samples.jsonl'))
    const code = await runLoop(dir, ['-GapMs', '60000', '-SampleMs', '0'], () => aliveOf(dir)?.ticks >= 1)
    assert.equal(code, 0)
    const stopped = stop(dir)
    assert.equal(stopped.status, 0, stopped.stderr)
    assert.match(stopped.stdout, /^windows sampler: \d+ ticks, 0 gaps over 60000 ms\r?\nwindows samples: none, [1-9]\d* not saved \(the record is incomplete\)\r?$/m)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#1786: when the last samples cannot be saved after earlier ones were, stop says the record is incomplete', { skip }, async () => {
  const dir = scratch()
  const file = join(dir, 'samples.jsonl')
  try {
    // The first tick's sample is in the file; then it is read-only, so the samples of the way out are not added.
    const code = await runLoop(dir, ['-GapMs', '60000', '-SampleMs', '0'], () => {
      if (!(aliveOf(dir)?.ticks >= 1)) return false
      chmodSync(file, 0o444)
      return true
    })
    assert.equal(code, 0)
    chmodSync(file, 0o666)
    const saved = readFileSync(file, 'utf8').split('\n').filter(Boolean).length
    assert.ok(saved >= 1)
    const stopped = stop(dir)
    assert.equal(stopped.status, 0, stopped.stderr)
    assert.match(stopped.stdout, /^windows sampler: \d+ ticks, 0 gaps over 60000 ms\r?$/m)
    assert.match(stopped.stdout, new RegExp(`^windows samples: ${saved}, read in .*, [1-9]\\d* not saved \\(the record is incomplete\\)`, 'm'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#1786: a write that fails part-way leaves every sample in the file once, or none of those reported as not saved', { skip }, async () => {
  // Stands in for a full disk: the write has put whole samples and the start of another in the file when it fails.
  const failing = when => [['$state.samplesSaved += $samples.Count', `${when} { $script:hasFailed = $true; [System.IO.File]::AppendAllText($sampleFile, '{"at":"2026', $noBom); throw 'disk full' }; $state.samplesSaved += $samples.Count`]]
  const [once, always] = [scratch(), scratch()]
  try {
    await runChanged(once, failing('if (-not $script:hasFailed)'))
    const alive = aliveOf(once)
    const lines = sampleLines(once)
    assert.ok(alive.samples >= 2)
    assert.equal(lines.length, alive.samples, `one line for each sample: ${lines.map(line => line.slice(0, 50)).join('\n')}`)
    // The whole lines: under Windows PowerShell 5.1 two samples a few ms apart can have the same `at`.
    assert.equal(new Set(lines).size, alive.samples, 'no sample is in it twice')
    const saved = stop(once)
    assert.equal(saved.status, 0, saved.stderr)
    assert.match(saved.stdout, new RegExp(`^windows samples: ${alive.samples}, read in [\\d.]+ ms \\(median\\), [\\d.]+ ms at most(?:;.*)?\\r?$`, 'm'))

    // The last write fails too, and nothing comes after it.
    await runChanged(always, failing('if ($true)'))
    const lost = stop(always)
    assert.equal(lost.status, 0, lost.stderr)
    assert.match(lost.stdout, new RegExp(`^windows samples: none, ${aliveOf(always).samples} not saved \\(the record is incomplete\\)\\r?$`, 'm'))
  } finally {
    for (const dir of [once, always]) rmSync(dir, { recursive: true, force: true })
  }
})

// The real loop, saving at every tick. Right after its first save, `change` (PowerShell) is done to samples.jsonl from
// outside the loop, once; each later save leaves a copy of the file, samples.jsonl.<n>. It stops after three more saves.
const afterOutside = async (dir, change) => {
  const hook = `$samples.Clear(); $script:saves += 1; if ($script:saves -eq 1) { ${change} } else { Copy-Item -LiteralPath $sampleFile -Destination "$sampleFile.$script:saves" }`
  await runChanged(dir, [['($now - $aliveAt) -ge 10000', '($now - $aliveAt) -ge 0'], ['$samples.Clear()', hook]], () => aliveOf(dir)?.ticks >= 4)
  const alive = aliveOf(dir)
  assert.equal(alive.samplesSaved, alive.samples)
  const stopped = stop(dir)
  assert.equal(stopped.status, 0, stopped.stderr)
  return { samples: alive.samples, stdout: stopped.stdout, lines: linesOf(join(dir, 'samples.jsonl')) }
}
// Every line of a file, an empty one too; and those of them that are no sample.
const linesOf = file => readFileSync(file, 'utf8').split('\n').slice(0, -1)
const unreadableOf = lines => lines.filter(line => { try { return !JSON.parse(line).at } catch { return true } })
// stop's summary of the samples, with what it says is missing.
const summaryOf = (readable, missing = '') => new RegExp(`^windows samples: ${readable}, read in [\\d.]+ ms \\(median\\), [\\d.]+ ms at most${missing}(?:;.*)?\\r?$`, 'm')

test('#1786: a later save goes at the end of a file nobody else changed', { skip }, async () => {
  const dir = scratch()
  try {
    const { samples, stdout, lines } = await afterOutside(dir, '')
    assert.deepEqual([lines.length, unreadableOf(lines)], [samples, []])
    assert.match(stdout, summaryOf(samples))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#1786: a later save cuts off what a write that failed part-way left at the end', { skip }, async () => {
  const dir = scratch()
  try {
    // The start of a sample after the last whole one, as a write that failed part-way leaves it.
    const { samples, stdout, lines } = await afterOutside(dir, `[System.IO.File]::AppendAllText($sampleFile, '{"at":"2026', $noBom)`)
    assert.deepEqual([lines.length, unreadableOf(lines)], [samples, []])
    assert.match(stdout, summaryOf(samples))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#1786: a file cut short from outside loses only what was cut, and stop counts the cut line', { skip }, async () => {
  const dir = scratch()
  try {
    // 40 bytes of the first sample are left, the rest of its line is gone.
    const { samples, stdout, lines } = await afterOutside(dir, `$cut = [System.IO.File]::Open($sampleFile, 'Open', 'Write', 'ReadWrite'); $cut.SetLength(40); $cut.Dispose()`)
    assert.equal(lines.length, samples, lines.map(line => line.slice(0, 50)).join('\n'))
    assert.deepEqual(unreadableOf(lines), [lines[0]])
    assert.equal(lines[0].length, 40)
    assert.match(stdout, summaryOf(samples - 1, ', 1 unreadable lines in samples\\.jsonl'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#1786: a file removed from outside gets the later samples whole, and stop says one is not found', { skip }, async () => {
  const dir = scratch()
  try {
    const { samples, stdout, lines } = await afterOutside(dir, 'Remove-Item -LiteralPath $sampleFile')
    assert.deepEqual([lines.length, unreadableOf(lines)], [samples - 1, []])
    assert.match(stdout, summaryOf(samples - 1, ', 1 saved ones not found in samples\\.jsonl'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#1786: after a file was cut short, two more saves add no unreadable line', { skip }, async () => {
  const dir = scratch()
  try {
    await afterOutside(dir, `$cut = [System.IO.File]::Open($sampleFile, 'Open', 'Write', 'ReadWrite'); $cut.SetLength(40); $cut.Dispose()`)
    // The copies after the first save that came after the cut, and after each one later.
    const copies = Array.from({ length: 10 }, (_, i) => join(dir, `samples.jsonl.${i + 2}`)).filter(file => existsSync(file))
    assert.ok(copies.length >= 3, `${copies.length} saves after the cut`)
    assert.deepEqual(copies.map(file => unreadableOf(linesOf(file)).length), copies.map(() => 1))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#1786: what Windows does not give, or gives in another layout, is recorded as unknown, not as 0, and adds no gap', { skip }, async () => {
  const dir = scratch()
  try {
    // One process field is looked for where another is, and the disks get a request they do not know.
    const samples = await samplesOfChanged(dir, [['ReadBytes = 232', 'ReadBytes = 224'], ['DiskPerformance = 0x70020', 'DiskPerformance = 0']])
    for (const one of samples) {
      assert.deepEqual([one.claude, one.claudeCpuMs, one.processes], [null, null, null])
      for (const disk of one.disks ?? []) assert.deepEqual([disk.queue, disk.busyPct, disk.readKB, disk.writeKB], [null, null, null, null])
      // What can still be read is there.
      for (const field of ['ms', 'busyMs', 'idleMs', 'readMs']) assert.equal(typeof one[field], 'number', field)
    }
    const stopped = stop(dir)
    assert.equal(stopped.status, 0, stopped.stderr)
    assert.match(stopped.stdout, /^windows sampler: \d+ ticks, 0 gaps over 60000 ms\r?$/m)
    assert.match(stopped.stdout, new RegExp(`^windows samples: ${samples.length}, .*, the claude processes unknown in ${samples.length} of them\\r?$`, 'm'))
    assert.doesNotMatch(stopped.stdout, /^quiet stretch/m)
    for (const what of ['claude CPU', 'disk']) {
      const shown = new Set(seconds(stopped.stdout, what, samples[0].at.slice(0, 16)))
      assert.ok(shown.delete('?') && shown.delete('.') && shown.size === 0, `${what}: unknown where there is a sample, nothing elsewhere: ${stopped.stdout}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#1786: a process list whose names do not read right is unknown, not one without claude processes', { skip }, async () => {
  const dir = scratch()
  try {
    // The length of a name's buffer, with its closing zero, instead of the length of the name.
    for (const one of await samplesOfChanged(dir, [['NameLength = 56', 'NameLength = 58']])) assert.deepEqual([one.claude, one.claudeCpuMs, one.processes], [null, null, null])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#1786: a disk that cannot be opened is in every sample as unknown, beside the disks that can', { skip }, async t => {
  const dir = scratch()
  try {
    // The second disk is a folder, which Windows refuses to open as one. The process list is unknown too, so that the lines a minute are printed.
    const samples = await samplesOfChanged(dir, [['@"\\\\.\\PhysicalDrive" + i', `i == 1 ? @"${process.env.SystemRoot}" : @"\\\\.\\PhysicalDrive" + i`], ['ReadBytes = 232', 'ReadBytes = 224']])
    for (const one of samples) {
      one.disks.forEach(assertDisk)
      assert.deepEqual(one.disks.find(disk => disk.id === 1), { id: 1, queue: null, busyPct: null, readKB: null, writeKB: null })
    }
    // Whether Windows lets the other disks be read is up to the computer. Where it does, their numbers stand before the mark.
    const isRead = one => one.disks.some(disk => disk.busyPct !== null)
    if (!samples.some(isRead)) t.diagnostic('no disk of this computer could be read')
    const real = stop(dir)
    assert.equal(real.status, 0, real.stderr)
    const shown = seconds(real.stdout, 'disk', samples[0].at.slice(0, 16)).filter(one => one !== '.')
    assert.ok(shown.length >= 1 && shown.every(one => /^(?:\d+\/\d+)?\?$/.test(one)), real.stdout)
    if (samples.every(isRead)) assert.ok(shown.every(one => one !== '?'), real.stdout)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#1786: the disk line marks a second in which one disk is unknown, and mixes no numbers of it with another disk', { skip }, () => {
  const dir = scratch()
  try {
    // Disk 1 fails for a second. In the next its queue is known again, but not its busy share, which counts from the second before.
    const disk = (id, queue, busyPct) => ({ id, queue, busyPct, readKB: 0, writeKB: 0 })
    const second = [[disk(0, 0, 1), disk(1, 7, 90)], [disk(0, 0, 1), disk(1, null, null)], [disk(0, 0, 1), disk(1, 7, null)], [disk(0, 0, 1), disk(1, 6, 80)], [disk(0, null, null), disk(1, null, null)], null]
    writeSamples(dir, second.map((disks, i) => sample(i, 1500, { disks })))
    const stopped = stop(dir)
    assert.equal(stopped.status, 0, stopped.stderr)
    assert.deepEqual(seconds(stopped.stdout, 'disk', '2026-01-31T05:39').slice(20, 27), ['7/90', '0/1?', '0/1?', '6/80', '?', '?', '.'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#1786: the loop samples the system, each disk, and what the claude processes computed, wrote and wait for', { skip }, async () => {
  const dir = scratch()
  // Two real processes named claude: copies of Node that do nothing until the loop has ticked. Then one writes 8 MB and
  // 500 single bytes, and computes a few hash rounds, and both go back to waiting for their input, as two silent test processes do.
  const program = join(dir, 'claude.exe')
  copyFileSync(process.execPath, program)
  const work = `
    const fs = require('node:fs'), [folder, worker] = process.argv.slice(1)
    process.stdin.resume()
    if (worker) {
      const timer = setInterval(() => {
        if (!fs.existsSync(folder + '/alive.json')) return
        clearInterval(timer)
        fs.writeFileSync(folder + '/written', Buffer.alloc(8 << 20))
        const file = fs.openSync(folder + '/written', 'a')
        for (let i = 0; i < 500; i++) fs.writeSync(file, 'x')
        fs.closeSync(file)
        require('node:crypto').pbkdf2Sync('a', 'b', 200000, 64, 'sha512')
        fs.writeFileSync(folder + '/worked', '')
      }, 50).unref()
    }`
  const children = ['worker', ''].map(role => spawn(program, ['-e', work, dir, role], { stdio: ['pipe', 'ignore', 'inherit'], windowsHide: true }))
  const exits = children.map(child => new Promise(done => child.on('exit', done)))
  try {
    const code = await runLoop(dir, ['-SampleMs', '0'], () => aliveOf(dir)?.ticks >= 1 && existsSync(join(dir, 'worked')))
    assert.equal(code, 0)
    const samples = readFileSync(join(dir, 'samples.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
    for (const one of samples) {
      assert.ok(Math.abs(Date.now() - Date.parse(one.at)) < 600000, `at is the wall clock: ${one.at}`)
      for (const field of ['ms', 'busyMs', 'idleMs', 'claude', 'claudeCpuMs', 'readMs']) assert.equal(typeof one[field], 'number', field)
      assert.ok(one.claude >= 2, 'both processes are counted')
      // Null when Windows shows no disk.
      for (const disk of one.disks ?? []) assertDisk(disk)
      for (const child of children) {
        const row = one.processes.find(process => process.id === child.pid)
        assert.equal(row?.name, 'claude')
        assert.equal(typeof row.main, 'string')
        assert.ok(Object.values(row.threads).reduce((sum, count) => sum + count, 0) >= 1, 'its threads are counted by state')
      }
    }
    const total = (child, field) => samples.reduce((sum, one) => sum + one.processes.find(process => process.id === child.pid)[field], 0)
    assert.ok(total(children[0], 'writeKB') >= 8192, `the worker's 8 MB: ${total(children[0], 'writeKB')} KB`)
    assert.ok(total(children[0], 'cpuMs') >= 30, `the worker's hash rounds: ${total(children[0], 'cpuMs')} ms`)
    assert.ok(total(children[1], 'writeKB') < 8192, 'the other process did not write them')
    assert.ok(total(children[0], 'ops') >= 500, `the worker's 500 small writes: ${total(children[0], 'ops')} operations`)
    assert.ok(total(children[1], 'ops') < 500, 'the other process did not make them')
    const stopped = stop(dir)
    assert.equal(stopped.status, 0, stopped.stderr)
    assert.match(stopped.stdout, new RegExp(`^windows samples: ${samples.length}, read in [\\d.]+ ms \\(median\\), [\\d.]+ ms at most\\r?$`, 'm'))
  } finally {
    for (const child of children) child.kill()
    await Promise.race([Promise.all(exits), sleep(5000)])
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})

test('#1786: a sample also shows the other processes that used the most CPU, and those that moved the most bytes', { skip }, async () => {
  // Once the loop has ticked, one process that is not a claude process computes and another writes.
  const work = `
    const fs = require('node:fs'), [folder, role] = process.argv.slice(1)
    process.stdin.resume()
    const timer = setInterval(() => {
      if (!fs.existsSync(folder + '/alive.json')) return
      clearInterval(timer)
      if (role === 'writer') fs.writeFileSync(folder + '/written', Buffer.alloc(32 << 20))
      const before = process.cpuUsage()
      if (role === 'counter') require('node:crypto').pbkdf2Sync('a', 'b', 400000, 64, 'sha512')
      const used = process.cpuUsage(before)
      fs.writeFileSync(folder + '/done', String((used.user + used.system) / 1000))
    }, 50).unref()`
  // What a sample shows of the process. Where three others did more, it is the least of those three, so a busy computer fails nothing.
  const shown = (one, pid, amount) => {
    const others = one.processes.filter(process => process.name !== 'claude')
    const own = others.find(process => process.id === pid)
    return own ? amount(own) : others.map(amount).sort((a, b) => b - a)[2] ?? 0
  }
  const samplesBeside = async (role, changes) => {
    const dir = scratch()
    const program = join(dir, `${role}.exe`)
    copyFileSync(process.execPath, program)
    const child = spawn(program, ['-e', work, dir, role], { stdio: ['pipe', 'ignore', 'inherit'], windowsHide: true })
    const exited = new Promise(done => child.on('exit', done))
    try {
      const samples = await samplesOfChanged(dir, changes, () => existsSync(join(dir, 'done')))
      const row = samples.flatMap(one => one.processes).find(process => process.id === child.pid)
      if (row) assert.equal(row.name, role)
      return { used: Number(readFileSync(join(dir, 'done'), 'utf8')), sum: amount => samples.reduce((sum, one) => sum + shown(one, child.pid, amount), 0), count: samples.length }
    } finally {
      child.kill()
      await Promise.race([exited, sleep(5000)])
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    }
  }
  // The process that computes moves only a few bytes, and here the ranking by bytes shows nobody, so only its CPU time can show it.
  const counter = await samplesBeside('counter', [['OrderByDescending(one => one.Read + one.Written).Take(3)', 'OrderByDescending(one => one.Read + one.Written).Take(0)']])
  // Each sample leaves out less than one ms.
  assert.ok(counter.used >= 30 && counter.sum(one => one.cpuMs) >= counter.used - counter.count, `${counter.sum(one => one.cpuMs)} of ${counter.used} ms in ${counter.count} samples`)
  // The one that writes also uses a little CPU, so here the ranking by CPU time shows nobody.
  const writer = await samplesBeside('writer', [['OrderByDescending(one => one.Cpu).Take(3)', 'OrderByDescending(one => one.Cpu).Take(0)']])
  assert.ok(writer.sum(one => one.readKB + one.writeKB) >= 32768, `${writer.sum(one => one.writeKB)} KB in ${writer.count} samples`)
})

test('start returns at once, and stop ends the loop it started without ending it by force', { skip }, async () => {
  const dir = scratch()
  let pid = 0
  try {
    const began = Date.now()
    const started = spawnSync(shell, ['-NoProfile', '-File', script, 'start', dir], { encoding: 'utf8' })
    // The pid is read first, so `finally` can end the sampler even when an assertion below fails.
    pid = Number(started.stdout.match(/sampler started \(pid (\d+)\)/)?.[1])
    assert.equal(started.status, 0, started.stderr)
    assert.ok(Date.now() - began < 15000, 'start does not wait for the sampler')
    assert.ok(pid > 0, started.stdout)
    assert.ok(await waitFor(() => aliveOf(dir)?.ticks >= 1, 30000), 'the loop ticked')
    const stopped = stop(dir)
    assert.equal(stopped.status, 0, stopped.stderr)
    assert.match(stopped.stdout, /^windows sampler: \d+ ticks, \d+ gaps over 1000 ms\r?$/m)
    assert.equal(aliveOf(dir).ended, true)
    assert.ok(await waitFor(() => !pidAlive(pid), 5000), 'the loop has ended')
  } finally {
    if (pid && pidAlive(pid)) try { process.kill(pid) } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the board job starts and stops the sampler on Windows only, each step can neither fail nor hold the job, and nothing is uploaded', () => {
  const text = readFileSync(workflow, 'utf8')
  const jobs = Object.fromEntries(text.split(/^ {2}(?=[a-z-]+:\r?$)/m).slice(1).map(block => [block.slice(0, block.indexOf(':')), block]))
  const withSampler = Object.keys(jobs).filter(name => jobs[name].includes('ci-sampler.ps1'))
  assert.ok(withSampler.includes('board'), 'the board job runs the sampler')
  for (const name of withSampler) {
    const steps = jobs[name].split(/^ {6}- /m)
    const start = steps.findIndex(step => step.includes('scripts/ci-sampler.ps1 start "$env:RUNNER_TEMP/windows-sampler"'))
    const end = steps.findIndex(step => step.includes('scripts/ci-sampler.ps1 stop "$env:RUNNER_TEMP/windows-sampler"'))
    assert.ok(start > 0 && end > start, `${name}: start, then stop`)
    assert.match(steps[start], /^ +if: runner\.os == 'Windows'\r?$/m, `${name}: start on Windows only`)
    assert.match(steps[end], /^ +if: always\(\) && runner\.os == 'Windows'\r?$/m, `${name}: stop after a failure too`)
    for (const step of [steps[start], steps[end]]) {
      assert.match(step, /^ +continue-on-error: true\r?$/m, `${name}: cannot fail the job`)
      assert.match(step, /^ +timeout-minutes: 1\r?$/m, `${name}: cannot hold the job`)
    }
    assert.equal(steps.filter(step => step.includes('ci-sampler.ps1')).length, 2, `${name}: two sampler steps`)
    // Each sampler step gets a minute of its own on Windows, so the two never take time the job's tests had (#1249).
    const limit = jobs[name].match(/^ {4}timeout-minutes: \$\{\{ matrix\.os == 'windows-latest' && (\d+) \|\| (\d+) \}\}\r?$/m)
    assert.ok(limit, `${name}: a Windows limit of its own`)
    assert.equal(Number(limit[1]), Number(limit[2]) + 2, `${name}: one more minute for each sampler step`)
  }
  assert.equal(text.match(/windows-sampler/g).length, 2 * withSampler.length, 'the record is not uploaded or used elsewhere')
})
