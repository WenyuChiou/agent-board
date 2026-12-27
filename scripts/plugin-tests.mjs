// Runs the plugin test files two at a time. `claude plugin test .` starts min(files, CPUs) children, so on a
// 4-vCPU runner four pane test files share the CPU. The suspected cause of the 5 s per-test limit tripping
// (#697, #1079) is that pane tests run slower then; neither that slowdown nor contention versus a lighter tail of
// tests is proven, and running two files at once is expected, not shown, to help. No test, limit or timeout is changed
// here, nothing is retried, and a file that did not run is never counted as passed: the run fails and says so.
// Usage: node scripts/plugin-tests.mjs [test file ...]   (no arguments: every *.test.ts and *.test.tsx under the
// current folder, as `claude plugin test --help` says the kit does; node_modules and .git are skipped)
import { spawn } from 'node:child_process'
import { readdirSync, writeSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const AT_ONCE = 2
export const DEFAULT_FILE_WEIGHT_MS = 5_000
// Measured Windows plugin test durations (run 47060370950) used for heaviest-first LPT sharding so parts finish in parallel without changing tests or timeouts (#2173).
export const PLUGIN_FILE_WEIGHTS_MS = Object.freeze({
  'tests/pane.test.tsx': 506_600,
  'tests/pane-sessions.test.tsx': 372_300,
  'tests/pane-connect.test.tsx': 172_900,
  'tests/ledger-reads.test.tsx': 141_600,
  'tests/storage.test.tsx': 105_700,
  'tests/storage-days.test.tsx': 70_900,
  'tests/inbox-backlog.test.tsx': 65_600,
  'tests/receiver-wiring.test.tsx': 62_000,
  'tests/pane-tick-identity.test.tsx': 34_500,
  'tests/page-open.test.tsx': 33_500,
  'tests/claude-questions.test.tsx': 31_800,
  'tests/journeys.test.tsx': 27_500,
  'tests/start-queue.test.tsx': 23_400,
  'tests/start-gap.test.tsx': 16_600,
  'tests/ledger-size.test.tsx': 16_500,
  'tests/inbox-backlog-repro.test.tsx': 15_000,
  'tests/claude-desktop-surface.test.tsx': 12_000,
  'tests/progress-bar-pane.test.tsx': 11_000,
  'tests/old-months.test.tsx': 11_000,
  'tests/step-history.test.tsx': 10_000,
})
const PART_RE = /^([1-9]\d*)\/([1-9]\d*)$/
// Letters and digits of any script, space and _ . / - ( ) only: on Windows the name goes inside double quotes to a
// shell, where these stay literal; a quote, %, !, ^, &, |, <, > or ; would not, so such a name is refused.
export const SAFE_NAME = /^[\p{L}\p{N} _./()-]+$/u
const REPORT = 'claude-plugin-test-report '

export const parsePart = (part = '') => {
  const trimmed = String(part).trim()
  if (!trimmed) return { index: 1, total: 1 }
  const match = PART_RE.exec(trimmed)
  if (!match) throw new Error(`Invalid CI_TEST_PART "${part}": expected "<index>/<total>" with 1 <= index <= total`)
  const index = Number(match[1])
  const total = Number(match[2])
  if (index > total) throw new Error(`Invalid CI_TEST_PART "${part}": expected 1 <= index <= total`)
  return { index, total }
}

// Greedy LPT assignment sorted by weight desc, then path asc, keeping each part's files heaviest-first so slow files start immediately with AT_ONCE = 2.
export const selectPartFiles = (files, part = '', weights = PLUGIN_FILE_WEIGHTS_MS) => {
  const { index, total } = parsePart(part)
  if (total === 1) return [...files]
  const ordered = [...files].sort((a, b) => (weights[b] ?? DEFAULT_FILE_WEIGHT_MS) - (weights[a] ?? DEFAULT_FILE_WEIGHT_MS) || a.localeCompare(b))
  const buckets = Array.from({ length: total }, () => ({ load: 0, files: [] }))
  for (const file of ordered) {
    let target = buckets[0]
    for (let i = 1; i < buckets.length; i++) {
      if (buckets[i].load < target.load) target = buckets[i]
    }
    target.files.push(file)
    target.load += weights[file] ?? DEFAULT_FILE_WEIGHT_MS
  }
  return buckets[index - 1].files
}

// With `unread`, a folder that cannot be read is put there and the search goes on; without it the error is thrown.
export const listTestFiles = (root = '.', dir = '', unread) => {
  const found = []
  let entries
  try { entries = readdirSync(dir ? `${root}/${dir}` : root, { withFileTypes: true }) } catch (error) {
    if (!unread) throw error
    unread.push({ folder: dir || root, reason: error.code ?? error.message })
    return found
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue
    const path = dir ? `${dir}/${entry.name}` : entry.name
    if (entry.isDirectory()) found.push(...listTestFiles(root, path, unread))
    else if (/\.test\.tsx?$/.test(entry.name)) found.push(path)
  }
  return found.sort()
}

// Runs `run(file)` for each file with at most `limit` in flight; `onDone(file, result)` fires as each finishes.
export const runPool = async (files, run, { limit = AT_ONCE, onDone = () => {} } = {}) => {
  const results = []
  let next = 0
  const worker = async () => {
    while (next < files.length) {
      const file = files[next++]
      const result = await run(file)
      results.push({ file, ...result })
      onDone(file, result)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, files.length) }, worker))
  return results
}

// How one file's child starts. Windows needs a shell for the claude .cmd shim, and the name goes in double quotes so
// a space keeps it one argument; elsewhere the arguments reach the program as they are, with no shell.
export const childCommand = (file, command = 'claude', platform = process.platform) => {
  const args = ['plugin', 'test', '--file', file, '.']
  return platform === 'win32'
    ? { command: `${command} plugin test --file "${file}" .`, shell: true }
    : { command, args, shell: false }
}

// `claude plugin test` makes a folder with three files in the system's temp folder for every test. On GitHub's Windows
// machines that is the system disk, which now and then answers nothing for about four seconds: both files' tests then
// stand still and go over their limit (#1786). RUNNER_TEMP is on the other disk, where the checkout is.
export const childEnv = (env = process.env, platform = process.platform) =>
  platform === 'win32' && env.RUNNER_TEMP ? { ...env, TEMP: env.RUNNER_TEMP, TMP: env.RUNNER_TEMP } : env

// The names reach a shell on Windows, so anything outside the safe set is refused first, and counts as a failure.
export const runChild = (file, command = 'claude', platform = process.platform, from = process.env) =>
  new Promise(done => {
    if (!SAFE_NAME.test(file)) return done({ code: 1, output: `plugin-tests: refusing test file name ${JSON.stringify(file)}: only letters, digits, space and _ . / - ( ) are allowed\n` })
    const one = childCommand(file, command, platform)
    const env = childEnv(from, platform)
    const child = one.shell
      ? spawn(one.command, { stdio: ['ignore', 'pipe', 'pipe'], shell: true, env })
      : spawn(one.command, one.args, { stdio: ['ignore', 'pipe', 'pipe'], env })
    // The two streams are kept apart, so a warning that arrives between two pieces of the report's line does not cut it
    // (#1425), and each is decoded as a whole, so a letter split between two pieces stays one letter (#1428).
    let report = '', warnings = ''
    child.stdout.setEncoding('utf8').on('data', text => { report += text })
    child.stderr.setEncoding('utf8').on('data', text => { warnings += text })
    const output = () => `${report}${report === '' || report.endsWith('\n') ? '' : '\n'}${warnings}`
    child.on('error', error => done({ code: 1, output: `${output()}${error.message}\n` }))
    child.on('close', code => done({ code: code ?? 1, output: output() }))
  })

const sameFile = (a, b) => typeof a === 'string' && a.replace(/\\/g, '/').replace(/^\.\//, '') === b.replace(/^\.\//, '')

// Why a finished child does not count as a pass, or null. Exit 0 alone is not enough: the report must be there,
// whole, for this file, with every test passed.
export const failureReason = (file, { code, output }) => {
  if (code !== 0) return `exit ${code}`
  const lines = output.split(/\r?\n/).filter(line => line.startsWith(REPORT))
  if (!lines.length) return 'no test report in the output'
  for (const line of lines) {
    let report
    try { report = JSON.parse(line.slice(REPORT.length)) } catch { return 'test report is not valid JSON (cut off?)' }
    if (!sameFile(report?.file, file)) return `test report is for ${JSON.stringify(report?.file)}, not this file`
    if (!Array.isArray(report.results) || !report.results.length) return 'test report has no results'
    // Every entry must be a result object that names its test (a non-empty title) and whose failure is null; a
    // missing, unnamed or malformed entry is a failure too.
    const named = result => result !== null && typeof result === 'object' && typeof result.title === 'string' && result.title !== ''
    const bad = report.results.findIndex(result => !named(result) || result.failure !== null)
    if (bad !== -1) return `test failed: ${named(report.results[bad]) ? report.results[bad].title : `result ${bad + 1} is malformed`}`
  }
  return null
}

// The files `main` has not started yet, in the order they start.
let waiting = []

// Once nobody reads the output any more, a file would pass or fail unseen (#1428). So the run ends as failed there and
// then, also at its last line, and the files not started are named.
export const failWhenClosed = () => process.stdout.on('error', error => {
  try { writeSync(2, `plugin-tests: the output was closed (${error.code ?? error.message}); files not started: ${waiting.join(', ') || 'none'}\n`) } catch {}
  process.exit(1)
})

export const main = async (argv = process.argv.slice(2), run = runChild, part = argv.length ? '' : (process.env.CI_TEST_PART ?? '')) => {
  let parsedPart
  try {
    parsedPart = parsePart(part)
  } catch (error) {
    console.error(`plugin-tests: ${error.message}`)
    return 1
  }
  const unread = []
  const allFiles = argv.length ? argv : listTestFiles('.', '', unread)
  for (const one of unread) console.error(`plugin-tests: cannot read the folder ${one.folder} (${one.reason}), so the test files in it do not run`)
  const files = selectPartFiles(allFiles, part)
  if (!files.length) {
    console.error(`plugin-tests: no test files found${parsedPart.total > 1 ? ` for part ${parsedPart.index}/${parsedPart.total}` : ''}`)
    return 1
  }
  const started = Date.now()
  waiting = files
  const results = await runPool(files, file => { waiting = waiting.slice(1); return run(file) }, {
    onDone: (file, result) => {
      const reason = failureReason(file, result)
      process.stdout.write(`${result.output.endsWith('\n') ? result.output : `${result.output}\n`}${reason ? `plugin-tests: FAILED ${file} (${reason})\n` : ''}`)
    },
  })
  const failed = results.filter(result => failureReason(result.file, result) !== null)
  const label = parsedPart.total > 1 ? `plugin-tests (part ${parsedPart.index}/${parsedPart.total})` : 'plugin-tests'
  console.log(`${label}: ${results.length - failed.length}/${results.length} files passed, ${AT_ONCE} at a time, ${((Date.now() - started) / 1000).toFixed(1)} s${failed.length ? `; failed: ${failed.map(r => r.file).join(', ')}` : ''}`)
  return failed.length || unread.length ? 1 : 0
}

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) {
  failWhenClosed()
  process.exitCode = await main()
}
