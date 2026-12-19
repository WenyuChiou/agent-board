import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkAdded, codeLinesOf, headReader, loadConfig } from '../scripts/code-rules.mjs'

const script = fileURLToPath(new URL('../scripts/code-rules.mjs', import.meta.url))
const root = fileURLToPath(new URL('..', import.meta.url))
const config = loadConfig(root)
const SET_TIMEOUT_FILES = config.setTimeoutFiles
const check = rows => checkAdded(rows, config)
const added = (path, text) => [{ path, line: 7, text }]
// Lines are read whole, so this file builds the word from parts and passes its own rule.
const ONLY = '.only'

test('test children isolate the Codex database with the Codex home', () => {
  const failures = text => check(added('tests/helpers/example.mjs', text))
  assert.deepEqual(failures("{ ...process.env, CODEX_HOME: join(home, '.codex') }").map(item => item.rule), ['codex-sqlite-home'])
  assert.deepEqual(failures("{ ...process.env, ...codexHomes(join(home, '.codex')) }"), [])
  assert.deepEqual(failures('{ CODEX_HOME: home, CODEX_SQLITE_HOME: home }'), [])
  assert.deepEqual(failures("env.CODEX_HOME = join(home, '.codex')").map(item => item.rule), ['codex-sqlite-home'])
  assert.deepEqual(failures("f.env.CODEX_HOME = home; f.env.CODEX_SQLITE_HOME = home"), [])
  assert.deepEqual(failures("if (env.CODEX_HOME === home) return"), [])
  assert.deepEqual(failures("const env = { ...process.env, CODEX_HOME: home }; console.log(env.CODEX_SQLITE_HOME)").map(item => item.rule), ['codex-sqlite-home'])
})

test('a new setTimeout in a hooks file outside the allow-list fails with its cause and fix', () => {
  const [failure, ...rest] = check(added('hooks/new-thing.ts', '  const t = setTimeout(() => done(), 500)'))
  assert.equal(rest.length, 0)
  assert.equal(failure.rule, 'set-timeout-in-hooks')
  assert.match(failure.message, /^hooks\/new-thing\.ts:7: \[set-timeout-in-hooks\] .*setTimeoutFiles/)
})

test('setTimeout passes in an allow-listed hooks file, in generated bundles and outside hooks', () => {
  assert.ok(SET_TIMEOUT_FILES.includes('hooks/serve.ts'))
  assert.deepEqual(check(added('hooks/serve.ts', 'setTimeout(stop, 10)')), [])
  assert.deepEqual(check(added('hooks/board-script-3.ts', '"  setTimeout(stop, 10)",')), [])
  assert.deepEqual(check(added('scripts/new-tool.mjs', 'setTimeout(stop, 10)')), [])
  assert.deepEqual(check(added('hooks/new-thing.ts', 'const clearTimeout2 = mysetTimeoutValue')), [])
})

test('a new start or finder in a setup, launcher or board file fails unless its line ends with a start-ok reason', () => {
  // Each line is judged alone: these paths exist in the checkout, and their own line 7 is not the one under test.
  const alone = rows => checkAdded(rows, config, undefined, { readFile: () => undefined })
  const files = ['bin/agent-board.mjs', 'scripts/setup-agent.mjs', 'scripts/setup-codex.mjs', 'scripts/codex-local.ts', 'scripts/codex-host.ts', 'scripts/codex-receiver.mjs', 'scripts/codex-message-connector.mjs', 'scripts/settings-agents.ts', 'scripts/board-cli.ts']
  for (const path of files) {
    for (const text of ['  const child = spawn(tool, [])', '  spawnSync(tool, args, { cwd })', '  execFile(tool, args, done)', '  execFileSync(tool, args)', '  exec(command)', '  execSync(command)', '  fork(script)', '  const found = findOnPath([\'codex\'])', '  discoverCodexBinary()', '  resolveCodexExecutable({})', '  spawn (tool, [])', '  findOnPath ([\'codex\'])']) {
      const [failure, ...rest] = alone(added(path, text))
      assert.equal(failure?.rule, 'start-through-child-start', `${path}: ${text}`)
      assert.equal(rest.length, 0)
      assert.match(failure.message, /scripts\/child-start\.mjs.*start-ok/)
    }
  }
  assert.deepEqual(alone(added('scripts/board-cli.ts', '  const child = spawn(tool, []) // start-ok: board-server helper')), [], 'a marked line passes')
  assert.equal(alone(added('scripts/board-cli.ts', '  const child = spawn(tool, []) // start-ok:')).length, 1, 'a mark with no reason fails')
  // Everything else is outside the rule: other files, member calls such as RegExp.exec, names that only contain a word, comments and strings.
  assert.deepEqual(alone(added('scripts/board-serve.ts', '  const child = spawn(tool, [])')), [])
  assert.deepEqual(alone(added('scripts/board-cli.ts', '  const match = /x/.exec(text), done = child.spawn')), [])
  assert.deepEqual(alone(added('scripts/board-cli.ts', '  const respawn = restart(tool), execFileName = "spawn(x)" // spawn(tool)')), [])
  assert.deepEqual(alone(added('scripts/setup-agent.mjs', '  const child = startOwn(script, [])')), [])
})

test('a start or finder split across lines fails unless marked, while multi-line imports, member calls and comments pass (#2219)', () => {
  const alone = rows => checkAdded(rows, config, undefined, { readFile: () => undefined })
  const rows = (path, ...texts) => texts.map((text, i) => ({ path, line: 7 + i, text }))
  const checkFile = (path, source, addedLineNums) => {
    const lines = source.split(/\r?\n/)
    return checkAdded(
      addedLineNums.map(line => ({ path, line, text: lines[line - 1] })),
      config,
      undefined,
      { files: { [path]: source } },
    )
  }

  // 1. Standalone split calls fail on the name line.
  {
    const hits = alone(rows('scripts/board-cli.ts', '  const child = spawn', '    (file, args)'))
    assert.equal(hits.length, 1)
    assert.equal(hits[0].rule, 'start-through-child-start')
    assert.equal(hits[0].line, 7)
  }
  {
    const hits = alone(rows('scripts/setup-agent.mjs', '  const found = findOnPath', "    (['codex'])"))
    assert.equal(hits.length, 1)
    assert.equal(hits[0].rule, 'start-through-child-start')
    assert.equal(hits[0].line, 7)
  }
  for (const pair of [['  const child = spawn', '    ?.(file, args)'], ['  const child = spawn?.', '    (file, args)']]) {
    const hits = alone(rows('scripts/board-cli.ts', ...pair))
    assert.equal(hits.length, 1, pair.join(' / '))
    assert.equal(hits[0].line, 7)
  }
  {
    const hits = alone(rows('scripts/board-cli.ts', '  const child = spawn', '    // comment', '    (file, args)'))
    assert.equal(hits.length, 1)
    assert.equal(hits[0].line, 7)
  }

  // 2. Marked split calls.
  assert.deepEqual(alone(rows('scripts/board-cli.ts', '  const child = spawn // start-ok: helper', '    (file, args)')), [])
  assert.deepEqual(alone(rows('scripts/board-cli.ts', '  const child = spawn', '    (file, args) // start-ok: helper')), [])
  {
    const hits = alone(rows('scripts/board-cli.ts', '  const child = spawn // start-ok:', '    (file, args)'))
    assert.equal(hits.length, 1)
    assert.equal(hits[0].line, 7)
  }
  {
    const hits = alone(rows('scripts/board-cli.ts', '  const child = spawn', '    (file, args) // start-ok:'))
    assert.equal(hits.length, 1)
    assert.equal(hits[0].line, 7)
  }

  // 3. Full-file context (options.files).
  {
    const src = 'const child = spawn\n  (file, args)\n'
    const both = checkFile('scripts/board-cli.ts', src, [1, 2])
    assert.equal(both.length, 1)
    assert.equal(both[0].line, 1)
    const headOnly = checkFile('scripts/board-cli.ts', src, [1])
    assert.equal(headOnly.length, 1)
    assert.equal(headOnly[0].line, 1)
    const openOnly = checkFile('scripts/board-cli.ts', src, [2])
    assert.equal(openOnly.length, 1)
    assert.equal(openOnly[0].line, 2)
  }
  assert.deepEqual(checkFile('scripts/board-cli.ts', 'const child = spawn // start-ok: helper\n  (file, args)\n', [2]), [])
  assert.deepEqual(checkFile('scripts/board-cli.ts', 'const child = spawn\n  (file, args) // start-ok: helper\n', [2]), [])
  assert.deepEqual(checkFile('scripts/board-cli.ts', 'const child = spawn\n  (file, args) // start-ok: helper\n', [1, 2]), [])
  assert.deepEqual(checkFile('scripts/board-cli.ts', 'const child = spawn\n  (file, args) // start-ok: helper\n', [1]), [])
  {
    const blockSrc = 'const child = spawn /* note\n  */ (file, args)\n'
    const hits = checkFile('scripts/board-cli.ts', blockSrc, [1, 2])
    assert.equal(hits.length, 1)
    assert.equal(hits[0].line, 1)
  }

  // 4. Passing cases (must NOT false-positive).
  assert.deepEqual(alone(rows('scripts/board-cli.ts', 'import {', '  spawn,', '  spawnSync', "} from 'node:child_process'")), [])
  assert.deepEqual(alone(rows('scripts/board-cli.ts', '  const fn = spawn', '  return fn')), [])
  assert.deepEqual(alone(rows('scripts/board-cli.ts', '  const m = /x/.exec', '    (text)')), [])
  assert.deepEqual(alone(rows('scripts/board-cli.ts', '  const m = /x/.', '    exec', '    (text)')), [])
  assert.deepEqual(alone(rows('scripts/board-cli.ts', '// spawn', '(a + b)')), [])
  assert.deepEqual(alone(rows('scripts/board-cli.ts', "'spawn'", '(a + b)')), [])
  assert.deepEqual(alone(rows('scripts/board-cli.ts', '  const fn = spawn', '  // (not a call)')), [])
  assert.deepEqual(alone(rows('scripts/board-cli.ts', '  const fn = spawn', '  "(not a call)"')), [])
  assert.deepEqual(alone([{ path: 'scripts/board-cli.ts', line: 7, text: '  const fn = spawn' }, { path: 'scripts/board-cli.ts', line: 20, text: '  (a + b)' }]), [])
  assert.deepEqual(alone([{ path: 'scripts/board-cli.ts', line: 7, text: '  const fn = spawn' }, { path: 'scripts/setup-agent.mjs', line: 8, text: '  (a + b)' }]), [])

  // 5. CLI end-to-end check in a temp git repo.
  const dir = mkdtempSync(join(tmpdir(), 'code-rules-split-'))
  try {
    const git = (...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' })
    const run = head => spawnSync(process.execPath, [script, '--repo-dir', dir, '--base', 'main', '--head', head], { encoding: 'utf8' })
    git('init', '-q', '-b', 'main')
    mkdirSync(join(dir, 'scripts'))
    writeFileSync(join(dir, 'scripts', 'code-rules.json'), JSON.stringify({ setTimeoutFiles: [] }))
    writeFileSync(join(dir, 'scripts', 'board-cli.ts'), 'export const a = 1\n')
    git('add', '.'); git('commit', '-q', '-m', 'base')

    git('checkout', '-q', '-b', 'bad-split', 'main')
    writeFileSync(join(dir, 'scripts', 'board-cli.ts'), 'const child = spawn\n  (file, args)\n')
    git('add', '.'); git('commit', '-q', '-m', 'bad-split')

    git('checkout', '-q', '-b', 'good-import', 'main')
    writeFileSync(join(dir, 'scripts', 'board-cli.ts'), "import {\n  spawn,\n  spawnSync\n} from 'node:child_process'\n")
    git('add', '.'); git('commit', '-q', '-m', 'good-import')

    const bad = run('bad-split')
    assert.equal(bad.status, 1)
    assert.match(bad.stderr, /FAIL scripts\/board-cli\.ts:1: \[start-through-child-start\]/)
    const good = run('good-import')
    assert.equal(good.status, 0, good.stderr)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a committed .only in a test file fails and a normal test passes', () => {
  const [failure] = check(added('tests/x.test.mjs', `test${ONLY}('one', () => {})`))
  assert.equal(failure.rule, 'only-in-tests')
  assert.equal(check(added('tests/x.test.mjs', `  describe${ONLY}('group', () => {})`)).length, 1)
  assert.deepEqual(check(added('tests/x.test.mjs', "test('one', () => {})")), [])
  assert.deepEqual(check(added('scripts/x.mjs', `test${ONLY}('one', () => {})`)), [])
})

test('the command exits 1 on a hit and 0 on a clean diff, over base...head only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'code-rules-'))
  try {
    const git = (...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' })
    git('init', '-q', '-b', 'main')
    mkdirSync(join(dir, 'hooks'))
    writeFileSync(join(dir, 'hooks', 'old.ts'), 'setTimeout(a, 1)\n')
    git('add', 'hooks/old.ts'); git('commit', '-q', '-m', 'base')
    git('checkout', '-q', '-b', 'clean')
    writeFileSync(join(dir, 'hooks', 'old.ts'), 'setTimeout(a, 1)\nconst b = 2\n')
    git('commit', '-q', '-am', 'clean')
    git('checkout', '-q', '-b', 'dirty', 'main')
    writeFileSync(join(dir, 'hooks', 'fresh.ts'), 'setTimeout(a, 1)\n')
    git('add', 'hooks/fresh.ts'); git('commit', '-q', '-m', 'dirty')
    const run = head => spawnSync(process.execPath, [script, '--repo-dir', dir, '--base', 'main', '--head', head], { encoding: 'utf8' })
    const clean = run('clean')
    assert.equal(clean.status, 0, clean.stderr)
    assert.match(clean.stdout, /PASS/)
    const dirty = run('dirty')
    assert.equal(dirty.status, 1)
    assert.match(dirty.stderr, /FAIL hooks\/fresh\.ts:1: \[set-timeout-in-hooks\]/)
    assert.equal(run('no-such-branch').status, 1)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('comments, strings and regexes pass when they only name the word, while code in file context and template interpolations fails (#1561)', () => {
  const safeFile = [
    '// a setTimeout here',
    'const a = 1 // then setTimeout( later',
    'const b = 1 /* setTimeout( */ + 2',
    '/*',
    ' * setTimeout(done, 1) on a doc comment line',
    ' */',
    "const c = 'setTimeout('",
    'const d = `setTimeout( is only words here`',
    'const e = `line one',
    "  can't // setTimeout(done, 1) inside template text",
    '`;',
    "const f = 'continued string \\",
    "  setTimeout(done, 1) still inside string';",
    'const re = /setTimeout/',
  ].join('\n')
  const safeRows = safeFile.split('\n').map((text, i) => ({ path: 'hooks/new-thing.ts', line: i + 1, text }))
  assert.deepEqual(checkAdded(safeRows, config, undefined, { files: { 'hooks/new-thing.ts': safeFile } }), [])

  assert.deepEqual(check(added('tests/x.test.mjs', `// it${ONLY}('skipped')`)), [])
  assert.deepEqual(check(added('tests/x.test.mjs', `'it${ONLY}("a title")', // in a string`)), [])
  assert.deepEqual(check(added('tests/x.test.mjs', `const pat = /it\\${ONLY}/`)), [])

  const singleLineFail = [
    'if (ok) setTimeout(go, 5) // later',
    'log(`wait ${ok ? setTimeout(go, 1) : 0} then`)',
    "const text = `${'}' + setTimeout(done, 10)}`",
    "const later = s.replace(/'/g, '') && setTimeout(done, 1)",
    'const wait = setTimeout',
  ]
  for (const text of singleLineFail) assert.equal(check(added('hooks/new-thing.ts', text)).length, 1, text)

  // Context-dependent added lines read from line 1 of the head file (#1561):
  const contextCases = [
    ['template close then call', 'const s = `open\n`; setTimeout(done, 1)\n', 2],
    ['block comment close then call', '/* open\n*/ setTimeout(done, 1)\n', 2],
    ['multi-line template text with quote and // before interpolation', "const s = `top\nit's // text ${setTimeout(done, 1)}\n`\n", 2],
    ['backslash-continued string then close and call', "const s = 'hello \\\n'; setTimeout(done, 1)\n", 2],
    ['backslash-continued CRLF string then close and call', "const s = 'hello \\\r\n'; setTimeout(done, 1)\r\n", 2],
  ]
  for (const [label, source, line] of contextCases) {
    const text = source.split(/\r?\n/)[line - 1]
    const hits = checkAdded([{ path: 'hooks/new-thing.ts', line, text }], config, undefined, { files: { 'hooks/new-thing.ts': source } })
    assert.equal(hits.length, 1, label)
    assert.equal(hits[0].rule, 'set-timeout-in-hooks', label)
  }

  // Condition regex (`if (...)` and `for await (...)`) still permits later code on following lines.
  const condRegex = "if (enabled) /`/.test(text); setTimeout(done, 1)\n"
  assert.equal(codeLinesOf(condRegex)[0].includes('setTimeout'), true)
  const forAwaitSource = 'for await (const item of items) /`/.test(item)\nsetTimeout(done, 1)\n'
  const forAwaitHits = checkAdded(
    [{ path: 'hooks/new-thing.ts', line: 2, text: 'setTimeout(done, 1)' }],
    config,
    undefined,
    { files: { 'hooks/new-thing.ts': forAwaitSource } },
  )
  assert.equal(forAwaitHits.length, 1)

  // JSX text apostrophes inside .tsx and .jsx files do not hide executable `{...}` expressions (#1561 review).
  const tsxHook = "const view = <Text>Don't {setTimeout(done, 1)}</Text>\n"
  assert.equal(checkAdded([{ path: 'hooks/view.tsx', line: 1, text: tsxHook }], config, undefined, { files: { 'hooks/view.tsx': tsxHook } }).length, 1)
  const jsxTest = `const view = <>Don't {test${ONLY}('a', () => {})}</>\n`
  assert.equal(checkAdded([{ path: 'tests/view.test.jsx', line: 1, text: jsxTest }], config, undefined, { files: { 'tests/view.test.jsx': jsxTest } }).length, 1)
  const tsxGeneric = 'const fn = <T extends Item>(x: T) => setTimeout(done, 1)\nconst view = <T>text</T>\n'
  assert.equal(checkAdded([{ path: 'hooks/view.tsx', line: 1, text: 'const fn = <T extends Item>(x: T) => setTimeout(done, 1)' }], config, undefined, { files: { 'hooks/view.tsx': tsxGeneric } }).length, 1)
  const tsxCommaGeneric = 'const fn = <T,>(x: T) => setTimeout(done, 1)\nconst view = <T>text</T>\n'
  assert.equal(checkAdded([{ path: 'hooks/view.tsx', line: 1, text: 'const fn = <T,>(x: T) => setTimeout(done, 1)' }], config, undefined, { files: { 'hooks/view.tsx': tsxCommaGeneric } }).length, 1)

  // A failed git show read for a changed file stops the CLI reader instead of silently falling back (#1561 review).
  const badRead = headReader({
    cwd: root,
    head: 'HEAD',
    requiredPaths: new Set(['hooks/new-thing.ts']),
    run: () => ({ status: 128, stdout: '', stderr: 'fatal: read failure' }),
  })
  assert.throws(() => badRead('hooks/new-thing.ts'), /could not read hooks\/new-thing\.ts/)
})

test('test extensions (.js, .cjs, .jsx), aliases before .only, and hand-written board-script files fail (#1563)', () => {
  for (const path of ['tests/example.test.js', 'tests/example.test.cjs', 'tests/example.test.jsx']) {
    const [hit] = check(added(path, `test${ONLY}('one', () => {})`))
    assert.equal(hit?.rule, 'only-in-tests', path)
  }
  const [aliasHit] = check(added('tests/example.test.mjs', `const mytest = test; mytest${ONLY}('one', () => {})`))
  assert.equal(aliasHit?.rule, 'only-in-tests')
  assert.deepEqual(check(added('tests/example.test.mjs', "const item = { name: 'only' }")), [])

  // Hand-written file named like a bundle fails even with a synthetic part header if board-script.ts does not import it.
  const fakePart = '// Generated by scripts/build-board.ts: part 987 of the board bundle; do not edit by hand.\nexport const LINES = [\nsetTimeout(stop, 10)\n]\n'
  const [bundleHit] = checkAdded(
    [{ path: 'hooks/board-script-987.ts', line: 3, text: 'setTimeout(stop, 10)' }],
    config,
    undefined,
    { files: { 'hooks/board-script.ts': readFileSync(join(root, 'hooks/board-script.ts'), 'utf8'), 'hooks/board-script-987.ts': fakePart } },
  )
  assert.equal(bundleHit?.rule, 'set-timeout-in-hooks')
  assert.equal(check(added('hooks/board-script-987.ts', 'setTimeout(stop, 10)')).length, 1)
})

test('CLI execution reads full files from --head even when another branch is checked out (#1561, #1563)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'code-rules-context-'))
  try {
    const git = (...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' })
    const run = head => spawnSync(process.execPath, [script, '--repo-dir', dir, '--base', 'main', '--head', head], { encoding: 'utf8' })
    git('init', '-q', '-b', 'main')
    mkdirSync(join(dir, 'hooks')); mkdirSync(join(dir, 'scripts')); mkdirSync(join(dir, 'tests'))
    writeFileSync(join(dir, 'scripts', 'code-rules.json'), JSON.stringify({ setTimeoutFiles: [] }))
    writeFileSync(join(dir, 'hooks', 'ctx.ts'), 'const s = `open\n`\n/* block\n*/\nconst q = "a \\\n"\n')
    git('add', '.'); git('commit', '-q', '-m', 'base')

    // Branch that safely adds comment/string/template mentions passes.
    git('checkout', '-q', '-b', 'safe', 'main')
    writeFileSync(join(dir, 'hooks', 'ctx.ts'), 'const s = `open\n  // setTimeout(done, 1)\n`\n/* block\n * setTimeout(done, 1)\n*/\nconst q = "a \\\n  setTimeout(done, 1)"\n')
    writeFileSync(join(dir, 'tests', 'example.test.js'), `// it${ONLY}("note")\n`)
    git('add', '.'); git('commit', '-q', '-m', 'safe')

    // Another branch checked out at HEAD while we still test `safe`, plus a failing branch `unsafe`.
    git('checkout', '-q', '-b', 'unsafe', 'main')
    mkdirSync(join(dir, 'tests'), { recursive: true })
    writeFileSync(join(dir, 'hooks', 'ctx.ts'), 'const s = `open\n`; setTimeout(done, 1)\n/* block\n*/ setTimeout(done, 1)\nconst q = "a \\\n"; setTimeout(done, 1)\n')
    writeFileSync(join(dir, 'hooks', 'board-script-987.ts'), 'setTimeout(done, 1)\n')
    writeFileSync(join(dir, 'tests', 'example.test.jsx'), `const mytest = test; mytest${ONLY}("x", () => {})\n`)
    git('add', '.'); git('commit', '-q', '-m', 'unsafe')

    // An authentic generated entry + part passes even when checked via CLI.
    git('checkout', '-q', '-b', 'bundle', 'main')
    writeFileSync(join(dir, 'hooks', 'board-script.ts'), [
      '// Generated by scripts/build-board.ts from scripts/board-cli.ts; do not edit by hand.',
      "import { LINES as PART_1 } from './board-script-1.ts'",
      "export const BOARD_SCRIPT = [...PART_1].join('\\n')",
    ].join('\n') + '\n')
    writeFileSync(join(dir, 'hooks', 'board-script-1.ts'), [
      '// Generated by scripts/build-board.ts: part 1 of the board bundle; do not edit by hand.',
      'export const LINES = [',
      '"setTimeout(done, 1)"',
      ']',
    ].join('\n') + '\n')
    git('add', '.'); git('commit', '-q', '-m', 'bundle')

    assert.equal(run('safe').status, 0, run('safe').stderr)
    assert.equal(run('bundle').status, 0, run('bundle').stderr)
    const bad = run('unsafe')
    assert.equal(bad.status, 1)
    assert.match(bad.stderr, /hooks\/ctx\.ts:2: \[set-timeout-in-hooks\]/)
    assert.match(bad.stderr, /hooks\/ctx\.ts:4: \[set-timeout-in-hooks\]/)
    assert.match(bad.stderr, /hooks\/ctx\.ts:6: \[set-timeout-in-hooks\]/)
    assert.match(bad.stderr, /hooks\/board-script-987\.ts:1: \[set-timeout-in-hooks\]/)
    assert.match(bad.stderr, /tests\/example\.test\.jsx:1: \[only-in-tests\]/)
    assert.match(bad.stderr, /code-rules: 5 FAIL/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a .only after a statement prefix fails, and this test file, which builds the word from parts, passes', () => {
  assert.equal(check(added('tests/x.test.mjs', `if (enabled) it${ONLY}("one", () => {})`)).length, 1)
  assert.equal(check(added('tests/x.test.mjs', `for (const x of y) { test${ONLY}("one", () => {}) }`)).length, 1)
  assert.equal(check(added('tests/x.test.mjs', `ok && describe${ONLY}("group", () => {})`)).length, 1)
  const own = readFileSync(new URL('./code-rules.test.mjs', import.meta.url), 'utf8').split(/\r?\n/)
  assert.deepEqual(check(own.map((text, i) => ({ path: 'tests/code-rules.test.mjs', line: i + 1, text }))), [])
})

test('the list is data read from the pull request checkout: its own entry passes, a moved file needs its new path, bad data fails', () => {
  const dir = mkdtempSync(join(tmpdir(), 'code-rules-list-'))
  try {
    const git = (...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' })
    const run = head => spawnSync(process.execPath, [script, '--repo-dir', dir, '--base', 'main', '--head', head], { encoding: 'utf8' })
    git('init', '-q', '-b', 'main')
    mkdirSync(join(dir, 'hooks')); mkdirSync(join(dir, 'scripts'))
    writeFileSync(join(dir, 'hooks', 'old.ts'), 'setTimeout(a, 1)\n')
    writeFileSync(join(dir, 'scripts', 'code-rules.json'), JSON.stringify({ setTimeoutFiles: ['hooks/old.ts'] }))
    git('add', '.'); git('commit', '-q', '-m', 'base')
    // The same pull request adds a file with a timer and lists it: passes.
    git('checkout', '-q', '-b', 'listed', 'main')
    writeFileSync(join(dir, 'hooks', 'fresh.ts'), 'setTimeout(a, 1)\n')
    writeFileSync(join(dir, 'scripts', 'code-rules.json'), JSON.stringify({ setTimeoutFiles: ['hooks/old.ts', 'hooks/fresh.ts'] }))
    git('add', '.'); git('commit', '-q', '-m', 'listed')
    const listed = run('listed')
    assert.equal(listed.status, 0, listed.stderr)
    // The same file without the entry fails and says where to add it.
    git('checkout', '-q', '-b', 'unlisted', 'main')
    writeFileSync(join(dir, 'hooks', 'fresh.ts'), 'setTimeout(a, 1)\n')
    git('add', '.'); git('commit', '-q', '-m', 'unlisted')
    const unlisted = run('unlisted')
    assert.equal(unlisted.status, 1)
    assert.match(unlisted.stderr, /scripts\/code-rules\.json in the same pull request/)
    // A rename reads as an added file at the new path: it fails until the list moves with it, then passes.
    git('checkout', '-q', '-b', 'moved', 'main')
    git('mv', 'hooks/old.ts', 'hooks/new.ts'); git('commit', '-q', '-m', 'moved')
    assert.equal(run('moved').status, 1)
    writeFileSync(join(dir, 'scripts', 'code-rules.json'), JSON.stringify({ setTimeoutFiles: ['hooks/new.ts'] }))
    git('add', '.'); git('commit', '-q', '-m', 'list moved')
    assert.equal(run('moved').status, 0)
    // A list that is not the expected data stops the check instead of passing it.
    git('checkout', '-q', '-b', 'broken', 'main')
    writeFileSync(join(dir, 'scripts', 'code-rules.json'), '{ not json')
    git('add', '.'); git('commit', '-q', '-m', 'broken')
    const broken = run('broken')
    assert.equal(broken.status, 1)
    assert.match(broken.stderr, /not readable JSON/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a pull request that deletes the list fails closed, and a branch cut before the list existed uses the checker list', () => {
  const dir = mkdtempSync(join(tmpdir(), 'code-rules-gone-'))
  try {
    const git = (...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' })
    const run = head => spawnSync(process.execPath, [script, '--repo-dir', dir, '--base', 'main', '--head', head], { encoding: 'utf8' })
    git('init', '-q', '-b', 'main')
    mkdirSync(join(dir, 'hooks')); mkdirSync(join(dir, 'scripts'))
    writeFileSync(join(dir, 'hooks', 'plain.ts'), 'export const a = 1\n')
    git('add', '.'); git('commit', '-q', '-m', 'before the list')
    git('branch', 'early')
    writeFileSync(join(dir, 'scripts', 'code-rules.json'), JSON.stringify({ setTimeoutFiles: [] }))
    git('add', '.'); git('commit', '-q', '-m', 'the list')
    // Removing the list, with nothing else changed, stops the check instead of falling back to the checker's list.
    git('checkout', '-q', '-b', 'deleted', 'main')
    git('rm', '-q', 'scripts/code-rules.json'); git('commit', '-q', '-m', 'deleted')
    const deleted = run('deleted')
    assert.equal(deleted.status, 1, deleted.stdout)
    assert.match(deleted.stderr, /removes scripts\/code-rules\.json/)
    // A branch cut before the list existed is judged by the checker's own list: a clean change passes, a new timer fails.
    git('checkout', '-q', 'early')
    writeFileSync(join(dir, 'hooks', 'plain.ts'), 'export const a = 2\n')
    git('add', '.'); git('commit', '-q', '-m', 'early change')
    const early = run('early')
    assert.equal(early.status, 0, early.stderr)
    writeFileSync(join(dir, 'hooks', 'fresh.ts'), 'setTimeout(a, 1)\n')
    git('add', '.'); git('commit', '-q', '-m', 'early timer')
    assert.equal(run('early').status, 1)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('the pr-check workflow runs the base checker on the pull request checkout with the base and head shas', () => {
  const workflow = readFileSync(new URL('../.github/workflows/pr-check.yml', import.meta.url), 'utf8')
  const step = workflow.slice(workflow.indexOf('- name: Code rules'))
  assert.match(step, /run: node checker\/scripts\/code-rules\.mjs --repo-dir pr --base \$\{\{ github\.event\.pull_request\.base\.sha \}\} --head \$\{\{ github\.event\.pull_request\.head\.sha \}\}/)
  assert.match(step, /hashFiles\('checker\/scripts\/code-rules\.mjs'\)/)
  assert.doesNotMatch(step, /pr\/scripts\//)
  assert.match(workflow, /scripts\/code-rules\.json/)
})
