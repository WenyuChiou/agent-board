import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { closeSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { bootstrap, fixture, locales } from './helpers/setup-fixture.mjs'

const installer = fileURLToPath(new URL('../scripts/setup-agent.mjs', import.meta.url))
const realHelper = fileURLToPath(new URL('../scripts/setup-codex.mjs', import.meta.url))

// A stand-in for the helper setup starts once per agent. Before it applies an agent it copies what setup has printed so far
// (stdout goes to a file the test owns) and then waits a moment, as a slow apply would; the apply itself is the real one.
const slowHelper = (f, out, seen) => {
  const file = join(f.root, 'slow-helper.mjs')
  writeFileSync(file, `import { appendFileSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
const args = process.argv.slice(2)
if (args.includes('--apply')) {
  appendFileSync(${JSON.stringify(seen)}, JSON.stringify(readFileSync(${JSON.stringify(out)}, 'utf8')) + '\\n')
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300)
}
const child = spawnSync(process.execPath, [${JSON.stringify(realHelper)}, ...args], { encoding: 'utf8', windowsHide: true })
process.stdout.write(child.stdout)
process.stderr.write(child.stderr)
process.exitCode = child.status ?? 1
`)
  return file
}

test('setup --apply prints its first line before a slow step ends, then each agent as it finishes, in every language', () => {
  for (const [index, lang] of locales.entries()) fixture((setup, f) => {
    const out = join(f.root, 'stdout.txt'), seen = join(f.root, 'seen.jsonl')
    writeFileSync(out, '')
    writeFileSync(seen, '')
    const helper = slowHelper(f, out, seen)
    const fd = openSync(out, 'a')
    let result
    try {
      result = spawnSync(process.execPath, [installer, '--home', f.env.HOME, '--data-dir', join(f.root, 'data'), '--progress-file', f.env.CLAUDE_PROGRESS_FILE, '--agent', 'codex,hermes', '--lang', lang, '--apply'],
        { env: { ...f.env, AGENT_BOARD_TEST_PID: String(process.pid), AGENT_BOARD_SETUP_HELPER: helper }, stdio: ['ignore', fd, 'pipe'], encoding: 'utf8', windowsHide: true, timeout: 60_000 })
    } finally { closeSync(fd) }
    assert.equal(result.status, 0, result.stderr)
    const snapshots = readFileSync(seen, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    assert.equal(snapshots.length, 2, 'the helper applied two agents')
    const first = bootstrap[index].applyStart.replace('{count}', '2')
    assert.equal(snapshots[0], `${first}\n`, 'the first line is on screen before the first slow apply')
    assert.ok(snapshots[1].startsWith(`${first}\n`) && snapshots[1].trimEnd().split('\n').length === 2, `the first agent's line is on screen before the second apply\n${snapshots[1]}`)
    assert.ok(readFileSync(out, 'utf8').startsWith(snapshots[1]), 'the final result follows the progress lines')
  })
})
