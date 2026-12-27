import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import * as runner from '../scripts/plugin-tests.mjs'
import { failureReason, listTestFiles, runChild, runPool } from '../scripts/plugin-tests.mjs'

const report = (file, results) => `claude-plugin-test-report ${JSON.stringify({ file, results })}\n`
const pass = { title: 'a', ms: 1, failure: null, advice: [] }

test('lists .test.ts and .test.tsx files at any depth, skipping node_modules', async () => {
  const root = await mkdtemp(join(tmpdir(), 'plugin-tests-'))
  try {
    for (const dir of ['tests', 'tests/nested/deep', 'node_modules/pkg']) await mkdir(join(root, dir), { recursive: true })
    for (const name of ['tests/b.test.tsx', 'tests/a.test.ts', 'tests/c.test.mjs', 'tests/helpers.ts', 'tests/nested/deep/n.test.ts', 'node_modules/pkg/x.test.ts']) await writeFile(join(root, name), '')
    assert.deepEqual(listTestFiles(root), ['tests/a.test.ts', 'tests/b.test.tsx', 'tests/nested/deep/n.test.ts'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('runs at most two at once and reports each as it finishes', async () => {
  let active = 0
  let peak = 0
  const done = []
  const run = async file => {
    active++
    peak = Math.max(peak, active)
    await new Promise(resolve => setTimeout(resolve, 5))
    active--
    return { code: 0, output: file }
  }
  const results = await runPool(['a', 'b', 'c', 'd', 'e'], run, { onDone: file => done.push(file) })
  assert.equal(peak, 2)
  assert.equal(results.length, 5)
  assert.equal(done.length, 5)
})

test('the run fails when one file fails, after every file has run', async () => {
  const files = ['tests/a.test.ts', 'tests/b.test.ts', 'tests/c.test.ts']
  const ran = []
  const run = async file => {
    ran.push(file)
    return { code: 0, output: report(file, [file === 'tests/b.test.ts' ? { ...pass, failure: 'boom' } : pass]) }
  }
  assert.equal(await runner.main(files, run), 1)
  assert.deepEqual([...ran].sort(), files)
  ran.length = 0
  assert.equal(await runner.main(files, async file => (ran.push(file), { code: 0, output: report(file, [pass]) })), 0)
  assert.deepEqual([...ran].sort(), files)
})

test('a child counts as passed only with exit 0 and a whole, matching report with every test passed', () => {
  assert.equal(failureReason('tests/x.test.ts', { code: 0, output: report('tests/x.test.ts', [pass, pass]) }), null)
  assert.equal(failureReason('tests/x.test.ts', { code: 0, output: `noise\r\n${report('tests/x.test.ts', [pass])}` }), null)
})

test('exit 0 with no report, a cut-off report, a failed result, another file, or no results counts as failed; so does exit 1', () => {
  const file = 'tests/x.test.ts'
  const full = report(file, [pass])
  for (const output of ['', 'ok\n', full.slice(0, full.length - 12), report(file, [pass, { ...pass, failure: 'boom' }]), report('tests/y.test.ts', [pass]), report(file, [])]) {
    assert.notEqual(failureReason(file, { code: 0, output }), null, output)
  }
  assert.notEqual(failureReason(file, { code: 1, output: full }), null)
})

test('a report with a malformed result entry counts as failed, wherever the entry is', () => {
  const file = 'tests/x.test.ts'
  for (const results of [[null, { ...pass, failure: 'boom' }], [null], [pass, null], ['text'], [pass, {}]]) {
    assert.notEqual(failureReason(file, { code: 0, output: report(file, results) }), null, JSON.stringify(results))
  }
})

test('a result that names no test counts as failed even with exit 0 and a null failure', () => {
  const file = 'tests/x.test.ts'
  for (const results of [[{ failure: null }], [pass, { failure: null }], [{ title: '', failure: null }], [{ title: 3, failure: null }]]) {
    assert.match(failureReason(file, { code: 0, output: report(file, results) }), /malformed/, JSON.stringify(results))
  }
})

test('the CI step named Pane and hook tests runs the runner script, not claude plugin test .', async () => {
  const lines = (await readFile(new URL('../.github/workflows/test.yml', import.meta.url), 'utf8')).split(/\r?\n/)
  const start = lines.findIndex(line => /^\s*- name:\s*Pane and hook tests\s*$/.test(line))
  assert.notEqual(start, -1, 'the Pane and hook tests step is missing')
  const indent = lines[start].match(/^\s*/)[0].length
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s*- /.test(lines[i]) && lines[i].match(/^\s*/)[0].length <= indent) { end = i; break }
  }
  const runs = lines.slice(start + 1, end).map(line => line.match(/^\s*run:\s*(.+?)\s*$/)).filter(Boolean).map(match => match[1])
  assert.deepEqual(runs, ['node scripts/plugin-tests.mjs'])
  assert.ok(!runs.some(run => run.includes('claude plugin test')))
})

test('names with spaces or letters outside ASCII reach the test runner as one argument on both systems', () => {
  for (const name of ['tests/a b.test.ts', 'tests/día.test.ts', 'tests/名前.test.tsx']) {
    const win = runner.childCommand(name, 'claude', 'win32')
    assert.equal(win.shell, true)
    assert.equal(win.command, `claude plugin test --file "${name}" .`)
    assert.deepEqual(runner.childCommand(name, 'claude', 'linux'), { command: 'claude', args: ['plugin', 'test', '--file', name, '.'], shell: false })
  }
})

test('file names a Windows shell would read as syntax never reach a shell and count as failed', async () => {
  for (const name of ['tests/a"b.test.ts', 'tests/a&b.test.ts', 'tests/a;b.test.ts', 'tests/a%PATH%.test.ts', 'tests/a|b.test.ts']) {
    for (const platform of ['win32', 'linux']) {
      const result = await runChild(name, 'claude', platform)
      assert.equal(result.code, 1)
      assert.match(result.output, /refusing test file name/)
      assert.notEqual(failureReason(name, result), null)
    }
  }
})

test('on a Windows CI machine the plugin tests work in the temp folder of the runner, not on the system disk; elsewhere nothing changes (#1786)', async () => {
  const from = { ...process.env, TEMP: 'on-the-system-disk', TMP: 'on-the-system-disk' }
  const told = async env => (await runChild('tests/a.test.ts', 'node -p "process.env.TEMP + 0 + process.env.TMP"', 'win32', env)).output.trim()
  assert.equal(await told({ ...from, RUNNER_TEMP: 'beside-the-checkout' }), 'beside-the-checkout0beside-the-checkout')
  delete from.RUNNER_TEMP
  assert.equal(await told(from), 'on-the-system-disk0on-the-system-disk')
  const linux = { TMPDIR: '/tmp', RUNNER_TEMP: '/home/runner/work/_temp' }
  assert.equal(runner.childEnv(linux, 'linux'), linux)
})

test('selectPartFiles partitions every file across parts with no gaps or duplicates and orders heaviest first (#2173)', () => {
  assert.equal(typeof runner.selectPartFiles, 'function')
  const all = listTestFiles()
  assert.deepEqual(runner.selectPartFiles(all, ''), all)
  assert.deepEqual(runner.selectPartFiles(all, '1/1'), all)

  const parts = ['1/3', '2/3', '3/3'].map(part => runner.selectPartFiles(all, part))
  assert.equal(parts[0][0], 'tests/pane.test.tsx')
  assert.equal(parts[1][0], 'tests/pane-sessions.test.tsx')
  assert.equal(parts[2][0], 'tests/pane-connect.test.tsx')

  const combined = parts.flat()
  assert.equal(combined.length, all.length)
  assert.deepEqual([...new Set(combined)].sort(), [...all].sort())
})

test('main honors CI_TEST_PART and rejects invalid part values (#2173)', async () => {
  const input = ['tests/alpha.test.ts', 'tests/beta.test.ts', 'tests/pane.test.tsx', 'tests/pane-sessions.test.tsx']
  const expectedPart2 = runner.selectPartFiles(input, '2/2')
  const seen = []
  const runFake = async file => {
    seen.push(file)
    return { code: 0, output: report(file, [pass]) }
  }
  const code = await runner.main(input, runFake, '2/2')
  assert.equal(code, 0)
  assert.deepEqual(seen, expectedPart2)

  const previousPart = process.env.CI_TEST_PART
  try {
    process.env.CI_TEST_PART = '12/13'
    const allSeen = []
    assert.equal(await runner.main(input, async file => (allSeen.push(file), { code: 0, output: report(file, [pass]) })), 0)
    assert.deepEqual(allSeen, input)

    process.env.CI_TEST_PART = '2/3'
    const envPartSeen = []
    assert.equal(await runner.main([], async file => (envPartSeen.push(file), { code: 0, output: report(file, [pass]) })), 0)
    assert.deepEqual(envPartSeen, runner.selectPartFiles(listTestFiles(), '2/3'))
  } finally {
    if (previousPart === undefined) delete process.env.CI_TEST_PART
    else process.env.CI_TEST_PART = previousPart
  }

  for (const badPart of ['4/3', '0/3', 'invalid']) {
    let calls = 0
    const badCode = await runner.main(['tests/alpha.test.ts'], async () => {
      calls++
      return { code: 0, output: '' }
    }, badPart)
    assert.equal(badCode, 1)
    assert.equal(calls, 0)
  }
})

test('a warning between two pieces of the report, cut inside a letter, leaves the report whole (#1425)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'plugin-tests-'))
  try {
    const file = 'tests/a.test.ts', title = 'réponse', child = join(root, 'child.mjs')
    await writeFile(child, `const text = Buffer.from(${JSON.stringify(report(file, [{ ...pass, title }]))}), cut = text.indexOf(Buffer.from('é')) + 1
process.stdout.write(text.subarray(0, cut))
setTimeout(() => process.stderr.write('a warning\\n'), 150)
setTimeout(() => process.stdout.write(text.subarray(cut)), 300)
`)
    const result = await runChild(file, `node "${child}"`, 'win32')
    assert.equal(failureReason(file, result), null, result.output)
    assert.ok(result.output.includes(title), result.output)
    assert.match(result.output, /^a warning$/m)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a folder that cannot be read is named, the files elsewhere still run, and the run fails (#1428)', async t => {
  const root = await mkdtemp(join(tmpdir(), 'plugin-tests-')), from = process.cwd(), read = fs.readdirSync
  try {
    for (const dir of ['tests/closed', 'tests/open']) await mkdir(join(root, dir), { recursive: true })
    for (const name of ['tests/closed/a.test.ts', 'tests/open/b.test.ts']) await writeFile(join(root, name), '')
    t.mock.method(fs, 'readdirSync', (path, ...rest) => {
      if (String(path).endsWith('tests/closed')) throw Object.assign(new Error('made up'), { code: 'EACCES' })
      return read(path, ...rest)
    })
    syncBuiltinESMExports()
    const said = t.mock.method(console, 'error', () => {}), ran = []
    process.chdir(root)
    assert.equal(await runner.main([], async file => (ran.push(file), { code: 0, output: report(file, [pass]) }), ''), 1)
    assert.deepEqual(ran, ['tests/open/b.test.ts'])
    assert.match(said.mock.calls.map(call => call.arguments.join(' ')).join('\n'), /tests\/closed.*EACCES/)
  } finally {
    process.chdir(from)
    t.mock.restoreAll()
    syncBuiltinESMExports()
    await rm(root, { recursive: true, force: true })
  }
})

test('with a program that is not there every file is tried and the run fails (#1428)', async () => {
  const files = ['tests/a.test.ts', 'tests/b.test.ts', 'tests/c.test.ts'], results = []
  assert.equal(await runner.main(files, async file => {
    const result = await runChild(file, 'agent-board-no-such-program')
    results.push([file, failureReason(file, result), result.output !== ''])
    return result
  }, ''), 1)
  assert.deepEqual(results.sort(), files.map(file => [file, 'exit 1', true]))
})

test('when nobody reads the output any more, the run fails there and names the files not started (#1428)', async () => {
  // The first file ends at once, the others only after the reader is gone. With eight files the run is stopped on the way,
  // with two at its last lines. A file named twice counts twice.
  for (const [names, left] of [['abcdefga', 'fga'], ['ab', '']]) {
    const files = [...names].map(name => `tests/${name}.test.ts`)
    const child = spawn(process.execPath, ['--input-type=module', '-e', `import { failWhenClosed, main } from ${JSON.stringify(new URL('../scripts/plugin-tests.mjs', import.meta.url).href)}
let calls = 0
const gone = new Promise(resolve => process.stdin.once('data', resolve))
failWhenClosed()
process.exitCode = await main(${JSON.stringify(files)}, async file => {
  const call = ++calls
  if (call > 1) await gone
  if (call > 3) await new Promise(resolve => setTimeout(resolve, 20_000))
  return { code: 0, output: 'claude-plugin-test-report ' + JSON.stringify({ file, results: [${JSON.stringify(pass)}] }) + '\\n' }
}, '')
process.stdin.destroy()`], { stdio: ['pipe', 'pipe', 'pipe'] })
    let said = ''
    child.stderr.setEncoding('utf8').on('data', text => { said += text })
    child.stdout.once('data', () => child.stdout.destroy())
    child.stdout.once('close', () => child.stdin.write('gone\n'))
    assert.equal(await new Promise(resolve => child.on('close', resolve)), 1, said)
    const named = /^plugin-tests: the output was closed \(\w+\); files not started: (.*)$/m.exec(said)?.[1] ?? said
    assert.ok(left === '' ? named === 'none' : named.endsWith([...left].map(name => `tests/${name}.test.ts`).join(', ')), said)
  }
})
