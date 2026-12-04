// A 0.25.1 home (#2140): the installer and board of the tag agent-board--v0.25.1, read from git, set up in an
// isolated world of its own. The board it installs is checked against the hash hooks/released.ts holds for 0.25.1.
// Needs the repository's tags (`git fetch --tags`).
//   node tests/kit/home-0251.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { RELEASED } from '../../hooks/released.ts'
import { sha256 } from '../../hooks/sha256.ts'
import { makeWorld } from '../e2e/lib/world.mjs'
import { runProcess } from '../e2e/lib/surfaces.mjs'

export const VERSION = '0.25.1'
const repository = fileURLToPath(new URL('../..', import.meta.url))
const git = (...args) => execFileSync('git', args, { cwd: repository, maxBuffer: 64 * 1024 * 1024 })

// The files of the release, as the tag holds them.
const releaseFiles = (folder, version) => {
  const tag = `agent-board--v${version}`
  // A missing tag fails here, by name: nothing is skipped and no other release stands in for it.
  try { git('rev-parse', '-q', '--verify', `refs/tags/${tag}`) } catch {
    throw new Error(`The tag ${tag} is not here: fetch the tags (git fetch --tags) and run again`)
  }
  const names = git('ls-tree', '-r', '--name-only', tag, 'package.json', 'bin', 'scripts', 'hooks').toString('utf8').split('\n').filter(Boolean)
  // One git process reads every file: one per file took 7 s on Windows and held up the tests running beside it (#2228).
  const batch = execFileSync('git', ['cat-file', '--batch'], { cwd: repository, input: names.map(name => `${tag}:${name}\n`).join(''), maxBuffer: 64 * 1024 * 1024 })
  let at = 0
  for (const name of names) {
    // Each answer is a "<hash> blob <bytes>" line, that many bytes and a newline.
    const end = batch.indexOf('\n', at)
    const size = Number(/^[0-9a-f]+ blob (\d+)$/.exec(batch.toString('utf8', at, end))?.[1])
    assert.ok(Number.isInteger(size), `git gave no file ${tag}:${name}`)
    mkdirSync(dirname(join(folder, name)), { recursive: true })
    writeFileSync(join(folder, name), batch.subarray(end + 1, end + 1 + size))
    at = end + size + 2
  }
}

const isInside = (root, file) => {
  const path = relative(root, file)
  return Boolean(path) && !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`)
}

// The installed board is a released one when the text after its first line has the release's hash.
export const isBoardOf = (text, version = VERSION) => {
  const row = RELEASED.find(one => one.version === version)
  return Boolean(row) && row.board.includes(sha256(text.slice(text.indexOf('\n') + 1)))
}

// Sets up 0.25.1 in a new world and returns it with the installed board's path. The caller closes the world.
export const home0251 = async ({ agent = 'codex', lang = 'en', version = VERSION } = {}) => {
  const world = makeWorld({ lang })
  const release = mkdtempSync(join(tmpdir(), 'agent-board-kit-0251-'))
  try {
    releaseFiles(release, version)
    const args = [join(release, 'scripts', 'setup-agent.mjs'), '--home', world.home, '--agent', agent, '--codex-dir', world.env.CODEX_HOME, '--progress-file', world.path, '--lang', lang, '--json']
    const setup = async extra => {
      const result = await runProcess(process.execPath, [...args, ...extra], { env: world.env, cwd: world.root })
      assert.equal(result.status, 0, result.stderr || result.stdout)
      return JSON.parse(result.stdout)
    }
    // Nothing is applied unless every file the preview names is inside this world.
    const preview = await setup([])
    const planned = preview.plans.flatMap(plan => plan.changes.map(change => change.file))
    assert.ok(planned.length > 0 && planned.every(file => isInside(world.root, file)), 'The 0.25.1 setup would write outside its world')
    assert.equal((await setup(['--apply'])).applied, true)
    const board = join(world.home, '.agent-board', 'agent-board.mjs')
    assert.ok(isBoardOf(readFileSync(board, 'utf8'), version), `The installed board is not the released ${version} board`)
    return { world, board, files: planned }
  } catch (error) {
    await world.close()
    throw error
  } finally { rmSync(release, { recursive: true, force: true }) }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { world, files } = await home0251()
  try {
    process.stdout.write(`kit home version=${VERSION} files=${files.length}: ${files.map(file => relative(world.root, file).split(sep).join('/')).join(' ')}\n`)
  } finally { await world.close() }
}
