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
// A file the bundle is built from: Bun puts a `// <path>` banner line before each module it bundles. The package
// manifest and lockfile count too, since they pick the versions of any bundled dependency.
const bundleSources = (changed, bundles) => {
  const banners = new Set(bundles.flatMap(code => code.split('\n').filter(line => line.startsWith('// '))))
  return changed.filter(path => !generated(path) && (banners.has(`// ${path}`) || /^(package\.json|bun\.lockb?|package-lock\.json)$/.test(path)))
}
// The merge base to compare with, or why the guard cannot run here; `run` runs git and throws as execFileSync does.
const mainBase = run => {
  try { run('rev-parse', '--verify', '--quiet', 'origin/main^{commit}') } catch { return { skip: 'no origin/main in this checkout' } }
  try { return { base: run('merge-base', 'HEAD', 'origin/main') } } catch (error) {
    const said = String(error.stderr ?? '').trim() || error.message
    return { skip: `git merge-base HEAD origin/main failed: ${said}` }
  }
}
const gitPiped = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

test('the assembled bundle has the same SHA-256 as the one built from main', t => {
  const { base, skip } = mainBase(gitPiped)
  if (skip !== undefined) return t.skip(skip)
  const assembled = bundleFromDir(root)
  const atBase = bundleFromRef(root, base)
  const changed = git('diff', '--name-only', base, 'HEAD').split('\n').filter(Boolean)
  const sources = bundleSources(changed, [assembled, atBase])
  if (sources.length > 0) return t.skip(`this branch changes files the bundle is built from: ${sources.join(', ')}`)
  assert.ok(assembled.length > 0)
  assert.equal(sha256(assembled), sha256(atBase))
})

const syntheticBundle = ['// hooks/messaging.ts', 'export const a = 1', '// scripts/board-cli.ts', 'run()'].join('\n')

test('the bundle SHA guard keeps running when a branch changes a script the bundle is not built from', () => {
  assert.ok(syntheticBundle.includes('// scripts/board-cli.ts'))
  assert.deepEqual(bundleSources(['scripts/pr-check.mjs', 'docs/GUIDE.md', 'hooks/board-script-1.ts', 'scripts/build-board.ts'], [syntheticBundle]), [])
})

test('the bundle SHA guard skips, naming the file, when a branch changes a module the bundle is built from', () => {
  assert.deepEqual(bundleSources(['scripts/pr-check.mjs', 'hooks/messaging.ts', 'package.json'], [syntheticBundle]), ['hooks/messaging.ts', 'package.json'])
})

test('the bundle SHA guard says git\'s own error when the merge base cannot be found', () => {
  const failing = (...args) => {
    if (args[0] === 'rev-parse') return 'abc'
    throw Object.assign(new Error('Command failed: git merge-base HEAD origin/main'), { stderr: 'fatal: Not a valid object name origin/main\n' })
  }
  assert.deepEqual(mainBase(failing), { skip: 'git merge-base HEAD origin/main failed: fatal: Not a valid object name origin/main' })
  assert.deepEqual(mainBase(() => { throw new Error('exit 1') }), { skip: 'no origin/main in this checkout' })
  assert.deepEqual(mainBase(() => 'f00d'), { base: 'f00d' })
})
