// The board script is kept in parts because Claude Code does not load a plugin module over 1 MiB (#582), and
// scripts/build-board.ts asks for a new split point once a part passes SOFT_MODULE. Moving a split point only
// moves lines between parts: the assembled bundle must stay the same text (#2149).
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { BUNDLE_ENTRY, bundleFromDir, bundleFromRef, bundleParts } from '../scripts/bundle-text.mjs'
import { SOFT_MODULE, crlfSize, moduleBudget } from '../scripts/bundle-parts.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
const parts = bundleParts(read(BUNDLE_ENTRY))
const sha256 = text => createHash('sha256').update(text).digest('hex')
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()

test('part 1 of the board script is 900,000 bytes or less with CRLF line endings', () => {
  assert.equal(parts[0], 'hooks/board-script-1.ts')
  const size = crlfSize(read(parts[0]))
  assert.ok(size > 0)
  assert.ok(size <= SOFT_MODULE, `${parts[0]} is ${size} bytes with CRLF line endings`)
  // No other part takes its place near the limit, so the build prints no "add a split point soon" note.
  const { problems, notes } = moduleBudget(Object.fromEntries(parts.map(path => [path, read(path)])))
  assert.deepEqual(problems, [])
  assert.deepEqual(notes, [])
})

test('the board script still has 4 parts', () => {
  assert.deepEqual(parts, [1, 2, 3, 4].map(number => `hooks/board-script-${number}.ts`))
})

// Against the bundle main holds at this branch's merge base. Only comparable while the branch changes no code the
// bundle is built from (on main itself the merge base is the head); a branch that does change it skips this guard.
const generated = path => /^hooks\/board-script(?:-\d+)?\.ts$/.test(path) || path === 'scripts/build-board.ts'
const mainBase = () => {
  try { return git('merge-base', 'HEAD', 'origin/main') } catch { return undefined }
}

test('the assembled bundle has the same SHA-256 as the one built from main', t => {
  const base = mainBase()
  if (base === undefined) return t.skip('no origin/main in this checkout')
  const changed = git('diff', '--name-only', base, 'HEAD', '--', 'hooks', 'scripts', 'types', 'package.json').split('\n').filter(Boolean)
  const sources = changed.filter(path => !generated(path))
  if (sources.length > 0) return t.skip(`this branch changes bundle sources: ${sources.join(', ')}`)
  const assembled = bundleFromDir(root)
  assert.ok(assembled.length > 0)
  assert.equal(sha256(assembled), sha256(bundleFromRef(root, base)))
})
