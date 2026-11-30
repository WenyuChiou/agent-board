import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as prCheck from '../scripts/pr-check.mjs'
import {
  addedLines, apiReader, authorKey, evidenceFirst, EVIDENCE_FROM, isAncestor, authorLine, binaryImages, cap, CASES_FROM, cases, changelog, checkIssue, checkPr,
  duplicateIssue, duplicatePr, findingLink, isOutsideAssociation, isSmallDocsFix, issueLine, issueTitleKeys,
  main, naming, needsBundle, outsideClaim, privateData, report, reportMarkdown, reviewOf, rulesPage, sections,
  riskPathsOf, ROUND_CAP, rounds, size, SIZE_FROM, SIZE_NORMAL, SIZE_RISK, stripComments, SURFACE_FROM, surface, testTitles,
  tier, TIER_FROM, tierOf, titleKnown, verdict, FAIL_FIRST_FROM, caseRows, isLaneReviewer,
} from '../scripts/pr-check.mjs'

const script = fileURLToPath(new URL('../scripts/pr-check.mjs', import.meta.url))
const branch = 'fix/synthetic-check'
const template = '## What and why\n\n## Checks\n\n- [ ] Run the tests\n'
const body = `<!-- instructions -->\nFixes #42\nAuthor: Codex (local), branch \`${branch}\`; supervisor fixes in docs\n\n## What and why\nChecks a synthetic change.\n\n## Checks\n- [x] Run the tests - passed\n`
const coveringTitle = 'a synthetic check explains the result'
const titles = testTitles([{ path: 'tests/x.test.mjs', text: `test('${coveringTitle}', () => {})` }])
const entry = `- A synthetic change (#42). Tests: \`${coveringTitle}\`.`
const changelogData = (text = `# Changelog\n\n## Unreleased\n\n${entry}\n\n## 1.0.0\n`) => ({
  text,
  added: [{ path: 'CHANGELOG.md', line: 5, text: linesOf(text)[4] }],
  issue: 42, titles, isRelease: false, isDocsOnly: false,
})
const linesOf = text => text.split('\n')
const syntheticPr = () => ({
  number: 17, title: 'fix: explain synthetic checks', body, branch, head: 'abcdef1234567890abcdef1234567890abcdef12',
  template, changelogText: changelogData().text, added: changelogData().added,
  paths: ['CHANGELOG.md', 'tests/x.test.mjs'], changedPaths: ['CHANGELOG.md', 'tests/x.test.mjs'], testFiles: [{ path: 'tests/x.test.mjs', text: `test('${coveringTitle}', () => {})` }],
  issueData: { state: 'open' }, issueComments: [{ body: `Claim: codex, ${branch}, until 2030-01-01 00:00 UTC` }],
  open: [], prComments: [{ body: 'Review: APPROVE abcdef1234567890abcdef1234567890abcdef12 by independent reviewer' }], labels: [], isDraft: false,
})

const fragmentPr = (path = 'changelog.d/42-synthetic-check.md', text = entry) => ({
  ...syntheticPr(),
  changelogText: '', paths: [path, 'tests/x.test.mjs'], changedPaths: [path, 'tests/x.test.mjs'],
  addedPaths: [path], headPaths: [path, 'tests/x.test.mjs'],
  added: text.split('\n').map((text, i) => ({ path, line: i + 1, text })),
})

let currentFixtureHead = null
const fixture = (t, testTitle = coveringTitle) => {
  const directory = mkdtempSync(join(tmpdir(), 'synthetic-pr-check-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const put = (path, text) => {
    const target = join(directory, path)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, text)
  }
  const git = (...args) => {
    const execution = spawnSync('git', args, { cwd: directory, encoding: 'utf8' })
    assert.equal(execution.status, 0, execution.stderr || execution.error?.message)
    return execution.stdout.trim()
  }
  const commit = () => {
    git('add', '--', '.github/pull_request_template.md', 'CHANGELOG.md', 'tests/x.test.mjs')
    git('-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'test: synthetic fixture')
    return git('rev-parse', 'HEAD')
  }
  git('init', '--initial-branch=main')
  put('.github/pull_request_template.md', template)
  put('CHANGELOG.md', '# Changelog\n\n## Unreleased\n\n## 1.0.0\n')
  put('tests/x.test.mjs', `test('${coveringTitle}', () => {})\n`)
  const base = commit()
  git('switch', '-c', branch)
  put('CHANGELOG.md', `# Changelog\n\n## Unreleased\n\n- A synthetic change (#42). Tests: \`${testTitle}\`.\n\n## 1.0.0\n`)
  const head = commit()
  currentFixtureHead = head
  put('body.txt', body)
  const run = (args = [], env = {}) => runMain(['--body-file', join(directory, 'body.txt'), '--title', 'fix: synthetic check', '--base', base, '--repo-dir', directory, '--offline', '--no-bundle', ...args], env)
  return { directory, put, git, base, head, run }
}

// Runs main in this process as the command line would: starting Node for every case is slow on Windows CI.
const runMain = async (args, env = {}) => {
  const stdout = []
  const stderr = []
  const { log, error } = console
  const changed = { GITHUB_STEP_SUMMARY: undefined, ...env }
  const saved = Object.fromEntries(Object.keys(changed).map(key => [key, process.env[key]]))
  const apply = values => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  console.log = text => stdout.push(text)
  console.error = text => stderr.push(text)
  apply(changed)
  try {
    return { status: await main(args), stdout: stdout.join('\n'), stderr: stderr.join('\n') }
  } finally {
    console.log = log
    console.error = error
    apply(saved)
  }
}

test('pr-check accepts a conforming pull request body and a CHANGELOG entry whose test titles exist', async t => {
  const execution = await fixture(t).run()
  assert.equal(execution.status, 0, execution.stderr || execution.stdout)
  assert.match(execution.stdout, /all checks passed/)
  for (const check of ['issue status', 'review']) assert.ok(execution.stdout.includes(`${check}: skipped (offline)`))
  // The team has no claim or limit on open pull requests to skip.
  for (const check of ['claim', 'cap']) assert.equal(execution.stdout.includes(`${check}: skipped`), false)
})

test('pr-check keeps the fragment of a pull request opened before the change and asks a fix or feature for no entry', async t => {
  const kept = checkPr(fragmentPr())
  assert.deepEqual(kept.problems, [])
  assert.ok(kept.info.includes("changelog: changelog.d/42-synthetic-check.md is kept as this pull request's entry; a new pull request adds no fragment (CONTRIBUTING rule 6)."))
  // A kept fragment still has to fold at release, so it names its issue and its covering tests.
  assert.ok(checkPr(fragmentPr(undefined, '- A change (#42).')).problems.some(item => /does not name its covering tests/.test(item.message)))
  assert.ok(checkPr(fragmentPr(undefined, '- A change (#42). Tests: `an unknown synthetic title`.')).problems.some(item => /is not the title/.test(item.message)))
  assert.ok(checkPr(fragmentPr(undefined, `- A change (#43). Tests: \`${coveringTitle}\`.`)).problems.some(item => item.message === 'the new entry does not name #42.'))
  for (const name of ['0042-synthetic.md', '42-Bad.md', 'nested/42-entry.md']) {
    assert.deepEqual(checkPr(fragmentPr(`changelog.d/${name}`)).problems.map(item => item.message), [`invalid fragment name: changelog.d/${name}.`], name)
  }
  for (const title of ['fix: explain synthetic checks', 'feat: explain synthetic checks', 'feat!: explain synthetic checks']) {
    const plain = checkPr({ ...syntheticPr(), title, changelogText: '# Changelog\n\n## 1.0.0\n', added: [], paths: ['tests/x.test.mjs'], changedPaths: ['tests/x.test.mjs'] })
    assert.deepEqual(plain.problems, [], title)
    assert.ok(plain.info.includes('changelog: no entry needed; the release writes the line from the pull request title.'), title)
  }
  const f = fixture(t)
  f.put('changelog.d/42-Bad.md', entry + '\n')
  f.git('add', '--', 'changelog.d/42-Bad.md')
  f.git('-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'test: synthetic fragment')
  const refused = await f.run()
  assert.equal(refused.status, 1, refused.stdout + refused.stderr)
  assert.match(refused.stdout, /FAIL changelog: invalid fragment name: changelog\.d\/42-Bad\.md/)
})

test('pr-check asks a fix or feature that edits CHANGELOG.md for its line under Unreleased', () => {
  const emptyChangelog = '# Changelog\n\n## Unreleased\n\n## 1.0.0\n'
  const edited = { ...syntheticPr(), changelogText: emptyChangelog, added: [] }
  assert.deepEqual(checkPr(edited).problems.map(item => item.message), ['no entry was added under Unreleased.'])
  assert.deepEqual(checkPr({ ...edited, title: 'docs: explain synthetic checks' }).problems, [])
  // Several listed issues no longer ask a fragment each; the one line is checked against the first.
  assert.deepEqual(checkPr({ ...syntheticPr(), ...twoIssueLookups() }).problems, [])
})

test('pr-check gives only the edited fragment problem for another issue\'s fragment', () => {
  for (const path of ['changelog.d/229-old.md', 'changelog.d/229-Bad.md']) {
    for (const isRemoved of [false, true]) {
      const data = syntheticPr()
      data.paths.push(path)
      if (!isRemoved) data.added.push({ path, line: 1, text: entry })
      const problems = checkPr(data).problems.filter(item => item.check === 'changelog')
      assert.equal(problems.length, 1)
      assert.match(problems[0].message, /existing fragment was edited or removed/)
      assert.match(problems[0].fix, /restore that fragment/)
    }
  }
})

test('pr-check reads a fragment without crashing on a huge issue number', async t => {
  const digits = '9'.repeat(400)
  const hugeBody = body.replace('Fixes #42', `Fixes #${digits}`)
  assert.equal(checkPr({ ...fragmentPr('changelog.d/42-synthetic.md'), body: hugeBody }).problems.some(item => item.check === 'changelog'), false)
  const huge = checkPr({ ...fragmentPr(`changelog.d/${digits}-synthetic.md`), body: hugeBody }).problems.filter(item => item.check === 'changelog')
  assert.deepEqual(huge.map(item => item.message), [`the new entry does not name #${digits}.`])
  const f = fixture(t)
  f.put('body.txt', hugeBody)
  f.put('changelog.d/42-Synthetic.md', entry + '\n')
  f.git('add', '--', 'changelog.d')
  f.git('-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'test: synthetic huge issue')
  const checked = await f.run()
  assert.equal(checked.status, 1, checked.stdout + checked.stderr)
  assert.match(checked.stdout, /FAIL changelog: invalid fragment name/)
  assert.equal(checked.stderr, '')
})

test('pr-check still accepts an entry under Unreleased and says the release uses it', () => {
  const checked = checkPr(syntheticPr())
  assert.deepEqual(checked.problems, [])
  assert.ok(checked.info.includes('changelog: Unreleased entry accepted; the release uses it in place of the title.'))
})

test('pr-check does not call an invalid legacy entry accepted', () => {
  const data = syntheticPr()
  data.added = data.added.map(item => ({ ...item, text: item.text.replace(coveringTitle, 'an unknown synthetic title') }))
  const checked = checkPr(data)
  assert.ok(checked.problems.some(item => item.check === 'changelog'))
  assert.equal(checked.info.some(line => /Unreleased entry accepted/.test(line)), false)
})

test('pr-check refuses a fix that edits an existing fragment', () => {
  const data = fragmentPr()
  data.addedPaths = []
  assert.ok(checkPr(data).problems.some(item => /existing fragment was edited or removed/.test(item.message)))
  data.added = []
  data.changedPaths = []
  assert.ok(checkPr(data).problems.some(item => /existing fragment was edited or removed/.test(item.message)))
})

test('pr-check lets a chore(changelog) pull request remove every fragment, but not leave one or come from outside', () => {
  const fold = () => ({
    ...syntheticPr(), title: 'chore(changelog): fold the synthetic fragments into Unreleased',
    paths: ['CHANGELOG.md', 'changelog.d/229-old.md'], changedPaths: ['CHANGELOG.md', 'changelog.d/229-old.md'],
    addedPaths: [], headPaths: ['CHANGELOG.md', 'changelog.d/README.md'],
    added: [{ path: 'CHANGELOG.md', line: 4, text: '- A synthetic change, shortened (#229).' }],
  })
  const checked = checkPr(fold())
  assert.deepEqual(checked.problems.filter(item => item.check === 'changelog'), [])
  assert.ok(checked.info.includes('changelog: Unreleased lines not checked for a pull request that folds the old fragments.'))
  const left = fold()
  left.headPaths.push('changelog.d/230-left.md')
  assert.deepEqual(checkPr(left).problems.filter(item => item.check === 'changelog').map(item => item.message), ['the fold leaves fragments unfolded in changelog.d/.'])
  const outside = { ...fold(), association: 'CONTRIBUTOR' }
  assert.ok(checkPr(outside).problems.some(item => /existing fragment was edited or removed/.test(item.message)))
})

test('pr-check refuses a release that leaves fragments unfolded', async t => {
  const data = { ...syntheticPr(), title: 'chore(release): 1.1.0', headPaths: ['changelog.d/README.md', 'changelog.d/42-synthetic.md'] }
  assert.ok(checkPr(data).problems.some(item => /leaves fragments unfolded/.test(item.message)))
  data.headPaths = ['changelog.d/README.md']
  data.paths.push('changelog.d/42-folded.md')
  assert.deepEqual(checkPr(data).problems, [])
  const f = fixture(t)
  f.put('changelog.d/42-synthetic.md', entry + '\n')
  f.git('add', '--', 'changelog.d/42-synthetic.md')
  f.git('-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'test: synthetic unfolded release')
  const head = f.git('rev-parse', 'HEAD')
  f.put('event.json', JSON.stringify({ repository: { full_name: 'synthetic/example' }, pull_request: { number: 17, title: 'chore(release): 1.1.0', body, draft: false, labels: [], head: { ref: branch, sha: head }, base: { sha: f.base } } }))
  f.git('switch', 'main')
  const checked = await runMain(['--event', join(f.directory, 'event.json'), '--repo-dir', f.directory, '--offline'])
  assert.equal(checked.status, 1, checked.stdout + checked.stderr)
  assert.match(checked.stdout, /leaves fragments unfolded/)
})

test('pr-check validates that a release pull request CHANGELOG section includes every merged fix and feature PR', () => {
  const baseData = {
    ...syntheticPr(),
    title: 'chore(release): 1.1.0',
    headPaths: ['changelog.d/README.md', 'CHANGELOG.md'],
    paths: ['CHANGELOG.md'],
    changedPaths: ['CHANGELOG.md'],
    addedPaths: [],
    changelogText: '# Changelog\n\n## 1.1.0 — 2026-02-01\n\n- Fix something (#101).\n- Feat something (#102).\n\n## 1.0.0 — 2026-01-01\n',
  }

  // 1. All releaseNumbers are present in ## 1.1.0 section: PASS
  const ok = checkPr({ ...baseData, releaseNumbers: [101, 102] })
  assert.deepEqual(ok.problems.filter(p => p.check === 'changelog'), [])
  assert.ok(ok.info.some(i => i.includes('includes all 2 merged fix and feature pull requests')))

  // 2. Missing pull request #103: FAIL
  const missing = checkPr({ ...baseData, releaseNumbers: [101, 102, 103] })
  const changelogProblems = missing.problems.filter(p => p.check === 'changelog')
  assert.equal(changelogProblems.length, 1)
  assert.match(changelogProblems[0].message, /is missing pull request #103/)
  assert.match(changelogProblems[0].fix, /changelog-fold\.mjs 1\.1\.0 --write/)

  // 3. Section for version is missing altogether when releaseNumbers exist: FAIL
  const noSection = checkPr({ ...baseData, changelogText: '# Changelog\n\n## 1.0.0 — 2026-01-01\n', releaseNumbers: [101] })
  assert.ok(noSection.problems.some(p => p.check === 'changelog' && /has no section for version 1\.1\.0/.test(p.message)))

  // 4. A pull request that wrote its own line naming issue #101 (for PR #102) passes when releaseNumbers includes only title-only PR #100
  const customEntryData = {
    ...baseData,
    changelogText: '# Changelog\n\n## 1.1.0 — 2026-02-01\n\n- Fix something (#100).\n- Custom entry for issue (#101).\n\n## 1.0.0 — 2026-01-01\n',
    releaseNumbers: [100],
  }
  const customOk = checkPr(customEntryData)
  assert.deepEqual(customOk.problems.filter(p => p.check === 'changelog'), [])

  // Missing title-only PR #99 fails
  const missingTitleOnly = checkPr({ ...customEntryData, releaseNumbers: [100, 99] })
  assert.ok(missingTitleOnly.problems.some(p => p.check === 'changelog' && /is missing pull request #99/.test(p.message)))
})

test('pr-check fails a body without a Fixes or Part of line and says how to add it', () => {
  const checked = issueLine('Author: codex, fix/example', 'fix: example')
  assert.equal(checked.problems.length, 1)
  assert.match(checked.problems[0].fix, /Fixes #N.*Part of #N/)
  assert.equal(issueLine('<!-- hidden -->\n\nPart of #42\n', 'fix: example').issue, 42)
  assert.equal(issueLine('Fixes #42\nResolves: #43', 'fix: example').problems.length, 1)
  assert.equal(issueLine('Fixes #42\n<!-- Closes #43 -->', 'fix: example').problems.length, 0)
})

test('pr-check accepts a body that names one issue on its first line', () => {
  const checked = issueLine('Fixes #42\nAuthor: codex, fix/example', 'fix: example')
  assert.equal(checked.issue, 42)
  assert.equal(checked.kind, 'fixes')
  assert.deepEqual(checked.issues, [42])
  assert.deepEqual(checked.problems, [])
})

test('pr-check accepts three Fixes or Part of lines on a fix title', () => {
  const checked = issueLine('Fixes #42\nFixes #43\nPart of #44\nAuthor: codex, fix/example', 'fix(cli): example')
  assert.equal(checked.issue, 42)
  assert.deepEqual(checked.issues, [42, 43, 44])
  assert.deepEqual(checked.problems, [])
})

test('pr-check refuses four issue lines on a fix title and accepts them on a feature title', () => {
  const four = 'Fixes #1\nFixes #2\nFixes #3\nFixes #4\nAuthor: codex, fix/example'
  for (const title of ['fix: example', 'fix(cli): example', 'fix!: example']) {
    const checked = issueLine(four, title)
    assert.equal(checked.problems.length, 1, title)
    assert.match(checked.problems[0].message, /names 4 issues; the most is 3/)
    assert.match(checked.problems[0].fix, /3 or fewer.*another pull request/)
  }
  assert.deepEqual(issueLine(four, 'feat(board): example').problems, [])
  assert.deepEqual(issueLine('Part of #1\nPart of #2\nPart of #3\nPart of #4\nPart of #5\nPart of #6', 'feat: example').issues, [1, 2, 3, 4, 5, 6])
})

test('pr-check refuses an issue listed twice', () => {
  const checked = issueLine('Fixes #42\nFixes #43\nPart of #42\nAuthor: codex, fix/example', 'fix: example')
  assert.equal(checked.problems.length, 1)
  assert.match(checked.problems[0].message, /#42 is listed more than once/)
  assert.match(checked.problems[0].fix, /one "Fixes #N" or "Part of #N" line/)
})

test('pr-check ends the list of issues at the first line that is not an issue line', () => {
  const afterAuthor = issueLine('Fixes #42\nAuthor: codex, fix/example\nFixes #43', 'fix: example')
  assert.deepEqual(afterAuthor.issues, [42])
  assert.equal(afterAuthor.problems.length, 1)
  assert.match(afterAuthor.problems[0].message, /closing keyword also names #43/)
  assert.match(afterAuthor.problems[0].fix, /covers only its first issue/)
  const afterTwo = issueLine('Fixes #42\nFixes #43\nCloses #44', 'fix: example')
  assert.equal(afterTwo.problems.length, 1)
  assert.match(afterTwo.problems[0].fix, /closes only the issues on its first lines/)
  const afterClosing = issueLine('Fixes #42\nCloses #43\nFixes #44', 'fix: example')
  assert.deepEqual(afterClosing.issues, [42])
  assert.equal(afterClosing.problems.length, 2)
  const afterProse = issueLine('Fixes #42\nThis explains it.\nPart of #43', 'fix: example')
  assert.deepEqual(afterProse.issues, [42])
  assert.equal(afterProse.problems.length, 0)
  assert.deepEqual(issueLine('This explains it.\nFixes #42', 'fix: example').issues, [])
})

test('pr-check fails an Author line that names another branch', () => {
  assert.ok(authorLine('Author: codex, fix/other', branch).problems.length)
  assert.ok(authorLine(`Author: codex, ${branch}-extra`, branch).problems.length)
  assert.ok(authorLine('Author: codex, fix/axb', 'fix/a.b').problems.length)
  assert.ok(authorLine('Author: <agent>, fix/example', 'fix/example').problems.length)
  assert.ok(authorLine('Author: dot fix/example', 'fix/example').problems.length)
  assert.ok(authorLine('Author: dot fix/example, notes', 'fix/example').problems.length)
  assert.equal(authorLine('Author: dot, `fix/example`', 'fix/example').problems.length, 0)
  assert.equal(authorLine(body, branch).agent, 'codex')
  assert.equal(authorLine(body, branch).problems.length, 0)
})

test('pr-check fails an empty template section and an unchanged checkbox', () => {
  const checked = sections('## What and why\n<!-- empty -->\n## Checks\n- [ ] Run the tests\n', template)
  assert.equal(checked.problems.length, 2)
  assert.equal(sections('## What and why\nDone\n## Checks\n- [x] Run the tests\n', template).problems.length, 1)
  assert.equal(sections(body.replace('## What and why', '## WHAT AND WHY'), template).problems.length, 0)
  assert.equal(sections(body.replace('- [x] Run the tests - passed', '- [ ] Run the tests - not run: unavailable'), template).problems.length, 0)
})

test('pr-check fails a CHANGELOG title that no test has and names it', async t => {
  const execution = await fixture(t, 'a synthetic nonexistent test').run()
  assert.equal(execution.status, 1)
  assert.match(execution.stdout, /"a synthetic nonexistent test" is not the title/)
  assert.match(execution.stdout, /Fix:/)
})

test('pr-check fails an entry added under a released version instead of Unreleased', () => {
  const checked = changelog({ ...changelogData('# Changelog\n\n## Unreleased\n\n## 1.0.0\n\n' + entry), added: [{ path: 'CHANGELOG.md', line: 7, text: entry }] })
  assert.equal(checked.problems.length, 1)
  assert.match(checked.problems[0].message, /## 1.0.0/)
  assert.match(checked.problems[0].fix, /move.*Unreleased/)
  const missing = changelog({ ...changelogData(), text: '# Changelog\n## 1.0.0\n' })
  assert.match(missing.problems[0].fix, /above the newest version/)
})

test('pr-check matches template-literal test titles and placeholder names', () => {
  const parsed = testTitles([{ path: 'tests/nested/x.test.tsx', text: [
    'test(`the ${agent} reports ${state}`, () => {})',
    'it.only("a fixed title", () => {})',
    "test.skip('a \\'quoted\\' title', () => {})",
    'it.todo("a \\\"double\\\" title")',
    'test(`a static backtick title`, () => {})',
    "test('a \\\\ path', () => {})",
  ].join('\n') }])
  assert.ok(titleKnown('the codex reports working', parsed))
  assert.ok(titleKnown('the <agent> reports <state>', parsed))
  assert.ok(titleKnown('the <who> reports <what>', parsed))
  // A placeholder names a template title of the same shape only, so it cannot stand for any title.
  assert.equal(titleKnown('a <kind> title', parsed), false)
  assert.equal(titleKnown('<any>', parsed), false)
  assert.equal(titleKnown('the <agent> reports', parsed), false)
  // Matching runs in linear time: before, adjacent placeholders built a pattern that took minutes.
  const many = testTitles([{ path: 'tests/x.test.mjs', text: 'test(`${a}${b}${c}${d}${e}${f}${g}${h}x`, () => {})' }])
  const started = Date.now()
  assert.equal(titleKnown(`${'a'.repeat(20000)}!`, many), false)
  assert.ok(titleKnown(`${'a'.repeat(20000)}x`, many))
  assert.equal(titleKnown(`${'<a>'.repeat(50)}!`, { ...titles, exact: new Set(Array.from({ length: 50 }, (_, index) => `synthetic title ${index}`)) }), false)
  assert.ok(Date.now() - started < 10000)
  // A template title with no words matches nothing, or it would stand for any title.
  const bare = testTitles([{ path: 'tests/x.test.mjs', text: ['test(`${name}`, () => {})', 'test(`${a} ${b}`, () => {})'].join('\n') }])
  for (const span of ['<any>', '<x> <y>', 'any made-up title']) assert.equal(titleKnown(span, bare), false, span)
  assert.ok(titleKnown("a 'quoted' title", parsed))
  assert.ok(titleKnown('a "double" title', parsed))
  assert.ok(titleKnown('a \\ path', parsed))
  assert.ok(titleKnown('a static backtick title', parsed))
  assert.equal(titleKnown('the  reports working', parsed), false)
  assert.equal(titleKnown('prefix the codex reports working', parsed), false)
})

const openPr = (number, author, extra = {}) => ({ number, title: 'fix: synthetic', body: `Fixes #${number}\nAuthor: ${author}, fix/synthetic-${number}`, createdAt: `2030-01-01T00:00:${String(number).padStart(2, '0')}Z`, labels: [], ...extra })

test('pr-check reads the agent on the Author line, with its lane, as the key the weekly table counts by', () => {
  assert.equal(authorKey('<!-- Author: hidden -->\nAuthor:  `Codex  (Phase1)`, branch `fix/x`'), 'codex (phase1)')
  assert.equal(authorKey('Author: dot, fix/x'), authorKey('Author: `Dot`, fix/y'))
  assert.notEqual(authorKey('Author: codex (phase1), fix/x'), authorKey('Author: codex (e2e), fix/x'))
  assert.equal(authorKey('Fixes #1'), null)
})

test('pr-check finds a session id, a home-folder path and a token link in added docs and the body', () => {
  const token = 'syntheticToken01234567890123456789'
  const session = '12345678-abcd-4ef0-9876-abcdef123456'
  const text = `${session} C:\\Users\\private-synthetic\\file https://example.invalid/?token=${token}`
  const checked = privateData({ added: [{ path: 'docs/example.txt', line: 7, text }], body: text })
  assert.equal(checked.problems.length, 6)
  const output = report(checked, 'synthetic') + reportMarkdown(checked, 'synthetic')
  assert.match(output, /docs\/example.*line 7/)
  assert.match(output, /body line 1/)
  for (const value of [token, session, 'private-synthetic']) assert.equal(output.includes(value), false)
  for (const value of ['/mnt/c/Users/private-synthetic/file', '/var/home/private-synthetic/file', 'file:///home/private-synthetic/file', 'vscode-remote://wsl+Ubuntu/home/private-synthetic/file', 'ssh://synthetic@host.invalid/home/private-synthetic/file','/home/private-synthetic/file', '/Users/private-synthetic/file', 'C:\\\\Users\\\\private-synthetic\\\\file', 'C:/Users/private-synthetic/file']) {
    assert.equal(privateData({ added: [], body: value }).problems.length, 1)
  }
  for (const value of ['/home/you/file', '/Users/<name>/file', 'C:/Users/runner/file', '/home/$USER/file', '/home/%USER%/file', '00000000-0000-0000-0000-000000000001', 'https://github.com/users/octocat/projects/1', 'https://example.com/home/index.html', 'https://docs.github.com/en/rest/users/users']) {
    assert.equal(privateData({ added: [], body: value }).problems.length, 0, value)
  }
})

// Synthetic ids only (#1959): the link's id and the local_ ids are made up.
const syntheticSessionLink = 'https://claude.ai/code/session_01SyntheticExample7Qx2Vb9'
const syntheticLocalUuid = 'local_12345678-abcd-4ef0-8123-456789abcdef'
const syntheticLocalHex = 'local_0123456789abcdef0123456789abcdef'

test('pr-check finds a Claude Code session link and a Claude app session id in the body and added docs', () => {
  for (const value of [syntheticSessionLink, syntheticLocalUuid, syntheticLocalHex, `(see ${syntheticSessionLink}).`, `id=${syntheticLocalUuid},`]) {
    const fromBody = privateData({ added: [], body: `Synthetic note\n${value}` })
    assert.equal(fromBody.problems.length, 1, value)
    assert.match(fromBody.problems[0].message, /session (link|id) in body line 2/, value)
    const fromDocs = privateData({ added: [{ path: 'docs/validation/synthetic-record.md', line: 4, text: value }], body: '' })
    assert.equal(fromDocs.problems.length, 1, value)
    assert.match(fromDocs.problems[0].message, /session (link|id) in docs\/validation\/synthetic-record\.md line 4/, value)
    const output = report(fromDocs, 'synthetic') + reportMarkdown(fromDocs, 'synthetic')
    for (const id of ['01SyntheticExample7Qx2Vb9', '12345678-abcd', '0123456789abcdef0123']) assert.equal(output.includes(id), false, value)
  }
  // Placeholders, a public screenshot link and a made-up id of repeated digits still pass.
  for (const value of ['claude.ai/code/session_<id>', 'local_<session-id>', 'https://claude.ai/code/session_000000000000', 'local_00000000-0000-0000-0000-000000000001', 'local_00000000000000000000000000000001', 'https://github.com/user-attachments/assets/12345678-abcd-4ef0-9876-abcdef123456', '00000000-0000-0000-0000-000000000001', 'a local_variable name']) {
    assert.deepEqual(privateData({ added: [{ path: 'docs/synthetic.md', line: 1, text: value }], body: value }).problems, [], value)
  }
})

test('pr-check finds a session id, a session link and a local_ id in the commit messages of the branch', async t => {
  const sessionUuid = '12345678-abcd-4ef0-9876-abcdef123456'
  // The control bytes a record or field separator might use do not hide what follows them (#1972 review).
  for (const value of [syntheticSessionLink, syntheticLocalUuid, syntheticLocalHex, `Claude-Session: ${syntheticSessionLink}`, `Session: ${sessionUuid}`, `x\x1f y\x1e ${syntheticSessionLink}`]) {
    const setup = fixture(t)
    // Precondition: the branch as the fixture makes it passes.
    const before = await setup.run()
    assert.equal(before.status, 0, before.stdout + before.stderr)
    setup.put('tests/x.test.mjs', `test('${coveringTitle}', () => {})\n// synthetic\n`)
    setup.git('add', '--', 'tests/x.test.mjs')
    setup.git('-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'test: a synthetic second commit', '-m', `Why: synthetic.\n\n${value}`)
    const sha = setup.git('rev-parse', 'HEAD')
    const failed = await setup.run()
    assert.equal(failed.status, 1, value)
    assert.match(failed.stdout, new RegExp(`session (link|id) in commit ${sha.slice(0, 7)} message line 5`), value)
    assert.match(failed.stdout, /new branch whose commits leave it out/, value)
    for (const id of ['01SyntheticExample7Qx2Vb9', '12345678-abcd', '0123456789abcdef0123']) assert.equal(failed.stdout.includes(id), false, value)
  }
  // A commit message with only placeholders, a screenshot link and a repeated-digit id passes.
  const setup = fixture(t)
  setup.put('tests/x.test.mjs', `test('${coveringTitle}', () => {})\n// synthetic\n`)
  setup.git('add', '--', 'tests/x.test.mjs')
  setup.git('-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'test: a synthetic second commit', '-m', 'See https://github.com/user-attachments/assets/12345678-abcd-4ef0-9876-abcdef123456 and 00000000-0000-0000-0000-000000000001.\n\nCo-Authored-By: Synthetic <noreply@anthropic.com>')
  const passed = await setup.run()
  assert.equal(passed.status, 0, passed.stdout + passed.stderr)
})

test('pr-check finds an email address in added docs and the body, but not git, noreply or example addresses', () => {
  // An address inside a link counts as much as one on its own, in the body or in added docs.
  for (const value of ['Contact private.synthetic@gmail.com', 'mailto:synthetic.person@university.edu', 'https://forms.example.org/x?to=private.synthetic@gmail.com', 'https://host.example.org/people/synthetic.person@university.edu/']) {
    const checked = privateData({ added: [{ path: 'docs/validation/synthetic-usersim.md', line: 3, text: value }], body: '' })
    assert.equal(checked.problems.length, 1, value)
    assert.match(checked.problems[0].message, /email address in docs\/validation\/synthetic-usersim\.md line 3/)
    assert.equal(report(checked, 'synthetic').includes('private.synthetic'), false)
  }
  assert.equal(privateData({ added: [], body: 'See https://forms.example.org/x?to=private.synthetic@gmail.com' }).problems.length, 1)
  for (const value of ['git@github.com:WenyuChiou/agent-board.git', 'Co-Authored-By: Synthetic <noreply@anthropic.com>', '12345+octocat@users.noreply.github.com', 'name@example.com', 'synthetic@example.invalid', 'npx @wenyuchiou/agent-board@next', 'claude plugin install agent-board@agent-board', 'react@18.3.1', 'https://synthetic@host.invalid/x']) {
    assert.equal(privateData({ added: [], body: value }).problems.length, 0, value)
  }
})

test('pr-check accepts public GitHub attachment IDs while checking every other private value', () => {
  const asset = '12345678-abcd-4ef0-9876-abcdef123456'
  const session = '87654321-dcba-4fed-9876-fedcba654321'
  const url = `https://github.com/user-attachments/assets/${asset}`
  for (const body of [url, `![Synthetic settings](${url})`, `<img alt="Synthetic settings" src="${url}">`, `<${url}>`]) {
    assert.deepEqual(privateData({ added: [], body }).problems, [], body)
    assert.deepEqual(privateData({ added: [{ path: 'docs/synthetic.md', line: 1, text: body }], body: '' }).problems, [], body)
  }
  for (const body of [
    `${url} ${session}`,
    `https://example.invalid/user-attachments/assets/${asset}`,
    `https://example.invalid/https://github.com/user-attachments/assets/${asset}`,
    `https://github.com.example.invalid/user-attachments/assets/${asset}`,
    `https://github.com/other/${asset}`,
    `https://github.com/USER-ATTACHMENTS/assets/${asset}`,
    `https://github.com/${session}/../user-attachments/assets/${asset}`,
    `https://github.com/%2e%2e/${session}/../user-attachments/assets/${asset}`,
    `${url}/other`, `${url}?other=1`, `${url}#other`,
    `https://someone@github.com/user-attachments/assets/${asset}`,
  ]) {
    assert.ok(privateData({ added: [], body }).problems.some(item => /session id/.test(item.message)), body)
  }
  for (const [value, kind] of [
    ['https://example.invalid/?token=syntheticToken01234567890123456789', 'token'],
    ['person.synthetic@gmail.com', 'email address'],
    ['/home/private-synthetic/file', 'home-folder path'],
  ]) {
    const checked = privateData({ added: [], body: `${url} ${value}` })
    assert.equal(checked.problems.length, 1)
    assert.ok(checked.problems[0].message.includes(kind), kind)
  }
  const image = privateData({ added: [], body: `![Actual settings](${url})` })
  assert.equal(image.problems.length, 1)
  assert.match(image.problems[0].message, /image without synthetic alt text/)
})

test('pr-check asks for the rules page when CONTRIBUTING.md, team-process.md or RELEASING.md changes', () => {
  for (const path of ['CONTRIBUTING.md', 'docs/dev/team-process.md', 'docs/RELEASING.md']) {
    const checked = rulesPage({ paths: [path, 'tests/x.test.mjs'], body: '' })
    assert.equal(checked.problems.length, 1, path)
    assert.equal(checked.problems[0].check, 'rules-page')
    assert.equal(rulesPage({ paths: [path, 'docs/dev/RULES.md'], body: '' }).problems.length, 0)
    assert.equal(rulesPage({ paths: [path], body: 'Rules page: unchanged, only a typo in an example.' }).problems.length, 0)
    // A reason inside a template comment, or with no words after the comma, does not count.
    assert.equal(rulesPage({ paths: [path], body: '<!-- Rules page: unchanged, reason -->' }).problems.length, 1)
    assert.equal(rulesPage({ paths: [path], body: 'Rules page: unchanged, ' }).problems.length, 1)
  }
  assert.equal(rulesPage({ paths: ['README.md', 'docs/GUIDE.md'], body: '' }).problems.length, 0)
  // Deleting or renaming the rules page away does not count as changing it.
  const without = ['CONTRIBUTING.md', 'README.md']
  assert.match(rulesPage({ paths: ['CONTRIBUTING.md', 'docs/dev/RULES.md'], body: '', headPaths: new Set(without) }).problems[0].message, /not in the head/)
  assert.match(rulesPage({ paths: ['CONTRIBUTING.md', 'docs/dev/RULES.md', 'docs/dev/OLD-RULES.md'], body: '', headPaths: new Set([...without, 'docs/dev/OLD-RULES.md']) }).problems[0].message, /not in the head/)
  assert.equal(rulesPage({ paths: ['CONTRIBUTING.md'], body: 'Rules page: unchanged, a typo.', headPaths: new Set(without) }).problems.length, 1)
  assert.equal(rulesPage({ paths: ['CONTRIBUTING.md', 'docs/dev/RULES.md'], body: '', headPaths: new Set([...without, 'docs/dev/RULES.md']) }).problems.length, 0)
  assert.equal(checkPr({ ...syntheticPr(), paths: ['CONTRIBUTING.md'], changedPaths: ['CONTRIBUTING.md'] }).problems.some(item => item.check === 'rules-page'), true)
})

test('pr-check requires synthetic alt text for images in the body', () => {
  for (const text of ['![Board](example.svg)', '<img src="example.svg">', '<img alt="Board" src="example.svg">', '<img data-alt="Synthetic board" src="example.svg">', '<img title=\' alt="Synthetic"\'>']) {
    assert.equal(privateData({ added: [], body: text }).problems.length, 1)
  }
  for (const text of ['![Synthetic board](example.svg)', '<img alt="Synthetic board" src="example.svg">', "<img alt='SYNTHETIC board'>", '<img alt=Synthetic>']) {
    assert.equal(privateData({ added: [], body: text }).problems.length, 0)
  }
})

test('pr-check exempts releases, asks an entry only of fix and feature pull requests and permits Tests none only for documentation changes', () => {
  const optional = changelog({ ...changelogData(), added: [], isRequired: false })
  assert.equal(optional.problems.length, 0)
  assert.match(optional.info[0], /no entry needed/)
  assert.equal(changelog({ ...changelogData(), text: '# Changelog\n## 1.0.0\n', isRequired: false }).problems.length, 0)
  assert.equal(changelog({ ...changelogData('# Changelog\n\n## Unreleased\n\n- A change (#42). Tests: `an unknown synthetic title`\n'), isRequired: false }).problems.some(item => /is not the title/.test(item.message)), true)
  assert.equal(checkPr({ ...syntheticPr(), title: 'docs: explain synthetic checks', added: [] }).problems.length, 0)
  assert.ok(checkPr({ ...syntheticPr(), title: 'feat!: synthetic', added: [] }).problems.some(item => item.check === 'changelog'))
  const split = '# Changelog\n\n## Unreleased\n\n- A change (#42). Tests: `a synthetic\ncheck explains the result`\n'
  const spanning = changelog({ ...changelogData(split), added: [5, 6].map(line => ({ path: 'CHANGELOG.md', line, text: linesOf(split)[line - 1] })) })
  assert.deepEqual(spanning.problems.map(item => item.message), ['the entry contains no known covering test title.'])
  assert.equal(issueLine('', 'chore(release): 1.0.0').issue, null)
  assert.equal(issueLine('', 'chore(release): 1.0.0').problems.length, 0)
  assert.equal(changelog({ ...changelogData(), text: '', isRelease: true }).problems.length, 0)
  const none = changelogData('# Changelog\n\n## Unreleased\n\n- A synthetic change (#42). Tests: none\n')
  assert.equal(changelog({ ...none, isDocsOnly: true }).problems.length, 0)
  assert.equal(changelog(none).problems.length, 1)
  assert.equal(changelog({ ...changelogData('# Changelog\n\n## Unreleased\n\n- A change (#42). Tests: none; `an unknown synthetic title`\n'), isDocsOnly: true }).problems.length, 1)
  assert.ok(changelog({ ...changelogData(), added: [] }).problems.length)
  assert.ok(changelog({ ...changelogData(), issue: 420 }).problems.length)
  assert.ok(changelog(changelogData('# Changelog\n\n## Unreleased\n\n- A change (#42).\n')).problems.length)
  assert.ok(changelog(changelogData('# Changelog\n\n## Unreleased\n\n- A change (#42). Tests: `tests/x.test.mjs`\n')).problems.length)
})

test('pr-check tracks added line numbers across hunks and ignores deleted files and newline markers', () => {
  const diff = [
    'diff --git a/docs/example.md b/docs/example.md', '--- a/docs/example.md', '+++ b/docs/example.md',
    '@@ -1 +1,2 @@', '-old', '+new', '+++ content', '\\ No newline at end of file',
    '@@ -9,0 +11,2 @@', '+later', '+last',
    'diff --git a/old.md b/old.md', '--- a/old.md', '+++ /dev/null', '@@ -1 +0,0 @@', '-removed',
    'diff --git "a/docs/with space.md" "b/docs/with space.md"', '--- /dev/null', '+++ "b/docs/with space.md"', '@@ -0,0 +1 @@', '+created',
    'diff --git "a/docs/\\303\\251.md" "b/docs/\\303\\251.md"', '--- /dev/null', '+++ "b/docs/\\303\\251.md"', '@@ -0,0 +1 @@', '+unicode',
    // What git really writes for a name with a space and no other special character: a tab after it.
    'diff --git a/docs/README x.md b/docs/README x.md', '--- /dev/null', '+++ b/docs/README x.md\t', '@@ -0,0 +1 @@', '+spaced',
  ].join('\n')
  assert.deepEqual(addedLines(diff), [
    { path: 'docs/example.md', line: 1, text: 'new' },
    { path: 'docs/example.md', line: 2, text: '++ content' },
    { path: 'docs/example.md', line: 11, text: 'later' },
    { path: 'docs/example.md', line: 12, text: 'last' },
    { path: 'docs/with space.md', line: 1, text: 'created' },
    { path: 'docs/é.md', line: 1, text: 'unicode' },
    { path: 'docs/README x.md', line: 1, text: 'spaced' },
  ])
})

test('pr-check checks naming, the paths that need the bundle and comment stripping', () => {
  assert.equal(naming('fix(parser)!: synthetic', branch).problems.length, 0)
  assert.equal(naming('bad title', 'Bad/branch').problems.length, 2)
  assert.equal(needsBundle(['docs/example.md']), false)
  assert.equal(needsBundle(['scripts/example.mjs']), true)
  assert.equal(needsBundle(['hooks/example.ts']), true)
  assert.equal(stripComments('a<!-- hidden\ntext -->b'), 'ab')
})

test('pr-check rejects embedded bitmaps and binary images except generated social previews and the page screenshots', () => {
  assert.equal(privateData({ body: '', added: [{ path: 'docs/example.svg', line: 2, text: '<image href="data:image/png;base64,synthetic">' }] }).problems.length, 1)
  assert.equal(binaryImages(['docs/example.png', 'docs/images/social-preview-en.png', 'docs/example.svg']).problems.length, 1)
  assert.equal(binaryImages(['docs/with space.JPG']).problems.length, 1)
  assert.equal(binaryImages(['docs/images/page-en-dark.png', 'docs/images/page-zh-TW-dark.png', 'docs/images/page-zh-CN-dark.png']).problems.length, 0)
  assert.equal(binaryImages(['docs/images/page-fr-dark.png', 'docs/images/page-en-light.png', 'docs/images/page-en-dark.jpg', 'docs/images/sub/page-en-dark.png', 'docs/validation/page-en-dark.png', 'docs/images/PAGE-en-dark.png', 'docs/images\\page-en-dark.png', 'docs/images/../images/page-en-dark.png']).problems.length, 8)
  for (const text of ['Bearer synthetic01234567890123456789', 'ghp_synthetic01234567890123456789', 'github_pat_synthetic01234567890123456789', 'sk-ant-synthetic01234567890123456789', 'xoxb-synthetic0123456789', 'AKIA1234567890ABCDEF']) {
    const checked = privateData({ body: text, added: [] })
    assert.equal(checked.problems.length, 1)
    assert.equal(report(checked, text).includes(text), false)
  }
})

test('pr-check reports the last review verdict and distinguishes current and older heads', () => {
  const head = syntheticPr().head
  const comments = [{ body: 'Review: APPROVE 1234567' }, { body: `Review: REQUEST CHANGES ${head}` }]
  assert.match(verdict(comments, head).info[0], /REQUEST CHANGES.*current head/)
  assert.match(verdict(comments.slice(0, 1), head).info[0], /older head/)
  assert.match(verdict([], head).info[0], /no review verdict/)
  assert.deepEqual(reviewOf('Checks complete\nReview: APPROVE ABCDEF0 by independent\nReview: REQUEST CHANGES 1234567'), { kind: 'APPROVE', sha: 'abcdef0', reviewer: 'independent' })
  assert.deepEqual(reviewOf('Review: REQUEST CHANGES `ABCDEF0`'), { kind: 'REQUEST CHANGES', sha: 'abcdef0' })
  assert.equal(reviewOf('Checks complete without a verdict'), null)
  assert.match(verdict([{ body: `Checks complete\nReview: REQUEST CHANGES \`${head}\`` }], head).info[0], /REQUEST CHANGES.*current head/)
})

// The Codex review bot's state comment for a head, as it posts it on the pull request.
const codexBotState = (sha, hasFindings = false) => ({
  user: { login: 'chatgpt-codex-connector[bot]', type: 'Bot' },
  body: `Codex review\n<!-- codex-review-state:v1 ${JSON.stringify({ code_review: { commit_sha: sha, has_unresolved_findings: hasFindings } })} -->`,
})

test('a reviewer the author\'s lane started new for this review may approve a light, normal or risk pull request, never a release one (#1375, #1974)', () => {
  const head = syntheticPr().head
  const fresh = [{ body: `Review: APPROVE ${head} by codex (gpt-6.1-terra, read-only, started new for this review), lane codex` }]
  const named = [{ body: `Review: APPROVE ${head} by codex, lane codex` }]
  const selfApproval = (comments, tier, isRelease = false) => verdict(comments, head, { authorAgent: 'codex', number: 7, tier, isRelease }).problems.filter(item => item.check === 'review').length
  assert.equal(selfApproval(fresh, 'light'), 0)
  assert.equal(selfApproval(fresh, 'normal'), 0)
  assert.equal(selfApproval([codexBotState(head), ...fresh], 'risk'), 0)
  assert.equal(selfApproval([codexBotState(head), ...fresh], 'risk', true), 1)
  assert.equal(selfApproval(fresh, null), 1)
  assert.equal(selfApproval(named, 'risk'), 1)
  assert.equal(isLaneReviewer({ isFresh: true }, 'risk'), true)
  assert.equal(isLaneReviewer({ isFresh: true }, 'risk', { isRelease: true }), false)
  assert.equal(isLaneReviewer({ isFresh: true }, 'normal', { isRelease: true }), false)
  assert.equal(selfApproval(named, 'normal'), 1)
  // On a release no reviewer a lane started counts, whatever its name, and no verdict on the maintainer route (#1974).
  const other = suffix => [codexBotState(head), { body: `Review: APPROVE ${head} by sonnet_900 (read-only, started new for this review), lane codex${suffix}` }]
  for (const tier of ['risk', 'normal', null]) {
    for (const suffix of ['', ', maintainer route']) {
      assert.equal(selfApproval(other(suffix), tier, true), 1, `${tier}${suffix}`)
      assert.match(verdict(other(suffix), head, { authorAgent: 'codex', number: 7, tier, isRelease: true }).problems[0]?.message ?? '', /release pull request/)
    }
  }
  assert.equal(selfApproval([{ body: `Review: APPROVE ${head} by sonnet_900, lane claude` }], 'risk', true), 0)
  assert.equal(selfApproval([{ body: `Review: APPROVE ${head} by sonnet_900, lane claude, maintainer route` }], 'risk', true), 1)
  assert.equal(prCheck.approvalGap({ kind: 'APPROVE', isFresh: true }, { tier: 'risk', isRelease: true, codexState: 'clean' }), 'release')
  assert.equal(prCheck.approvalGap({ kind: 'APPROVE', isFresh: true }, { tier: 'normal', isRelease: true, codexState: 'clean' }), 'release')
  assert.equal(prCheck.approvalGap({ kind: 'APPROVE', isFresh: true }, { tier: 'normal' }), null)
  // Nor does a line with the maintainer's note and no route: it says the maintainer started its reviewer (#1974).
  const noted = [codexBotState(head), { body: `Review: APPROVE ${head} by sonnet_900 (read-only, started new for this review by the maintainer), lane claude` }]
  assert.equal(reviewOf(noted[1]).isMaintainerNote, true)
  for (const tier of ['risk', 'normal', 'light', null]) {
    assert.equal(selfApproval(noted, tier, true), 1, `${tier}`)
    assert.match(verdict(noted, head, { authorAgent: 'codex', number: 7, tier, isRelease: true }).problems[0]?.message ?? '', /release pull request/)
    // Off a release the maintainer's note and route add nothing: the line reads as an ordinary approval.
    assert.equal(selfApproval(noted, tier), 0, `${tier}`)
  }
  // One function decides for the PR check and the review queue. Each way of saying how the reviewer was started only
  // adds a reason; only the lane's note lifts the author check, and only where a lane's own reviewer may approve.
  const gap = (review, options) => prCheck.approvalGap({ kind: 'APPROVE', ...review }, options)
  assert.equal(gap({ isMaintainerNote: true }, { tier: 'risk', isRelease: true }), 'release')
  assert.equal(gap({ isMaintainerRoute: true }, { isRelease: true }), 'release')
  assert.equal(gap({}, { tier: 'risk', isRelease: true }), null)
  assert.equal(gap({}, { tier: 'risk', isRelease: true, isByAuthor: true }), 'author')
  for (const tier of ['light', 'normal', 'risk', null]) {
    assert.equal(gap({ isFresh: true }, { tier, isSurfaceNone: true, codexState: 'clean' }), 'surface-none', `${tier}`)
    assert.equal(gap({ isFresh: true, isMaintainerNote: true, isMaintainerRoute: true }, { tier, isSurfaceNone: true, codexState: 'clean' }), 'surface-none', `${tier}`)
    assert.equal(gap({ isMaintainerNote: true, isMaintainerRoute: true }, { tier, isSurfaceNone: true }), null, `${tier}`)
    assert.equal(gap({ isMaintainerNote: true, isMaintainerRoute: true }, { tier, isByAuthor: true }), 'author', `${tier}`)
  }
  assert.equal(gap({ isFresh: true }, { tier: 'light', isByAuthor: true }), null)
  assert.equal(gap({ isFresh: true }, { tier: null, isByAuthor: true }), 'author')
  assert.equal(gap({ isFresh: true, isMaintainerNote: true }, { tier: 'risk', codexState: 'stale' }), 'no-codex-review')
  assert.equal(gap({ isFresh: true }, { tier: 'risk', codexState: 'open', isByAuthor: true }), null)
  assert.equal(prCheck.approvalGap({ kind: 'REQUEST CHANGES', isFresh: true }, { isRelease: true }), null)
  // Only the whole note in the parentheses after the name counts: not a negation, and not the words elsewhere.
  const negated = [{ body: `Review: APPROVE ${head} by codex (not started new for this review), lane codex` }]
  const elsewhere = [{ body: `Review: APPROVE ${head} by codex, lane codex, started new for this review` }]
  assert.equal(selfApproval(negated, 'normal'), 1)
  assert.equal(selfApproval(elsewhere, 'normal'), 1)
  assert.equal(tierOf('Fixes #1\nAuthor: codex, fix/x\nTier: normal\n'), 'normal')
  assert.equal(tierOf('Tier: `risk`, a release'), 'risk')
  assert.equal(tierOf('Tier: <risk, normal or light: the highest any change reaches>'), null)
  assert.equal(tierOf('<!--\nTier: light\n-->'), null)
})

test('an approval naming a short sha of the head is refused (#1257)', () => {
  const head = syntheticPr().head
  const refused = (comments, options = {}) => verdict(comments, head, { number: 7, ...options }).problems.filter(item => item.check === 'review')
  const fullSha = refused([{ body: `Review: APPROVE ${head} by muse, lane muse` }])
  assert.equal(fullSha.length, 0)
  const short = refused([{ body: `Review: APPROVE ${head.slice(0, 7)} by muse, lane muse` }])
  assert.equal(short.length, 1)
  assert.match(short[0].message, /full head sha/)
  assert.match(short[0].fix, /40-character head sha/)
  // A draft is told, not failed, as for every other review state.
  const draft = verdict([{ body: `Review: APPROVE ${head.slice(0, 12)} by muse, lane muse` }], head, { number: 7, isDraft: true })
  assert.equal(draft.problems.length, 0)
  assert.match(draft.info.join('\n'), /not the full head sha/)
})

test('a sha token longer than the head is refused', () => {
  const head = syntheticPr().head
  const refused = body => verdict([{ body }], head, { number: 7 }).problems.filter(item => item.check === 'review').length
  assert.equal(refused(`Review: APPROVE ${head}0 by muse, lane muse`), 1)
  assert.equal(refused(`Review: APPROVE ${head}xyz by muse, lane muse`), 1)
  assert.equal(refused(`Review: APPROVE \`${head}\`0 by muse, lane muse`), 1)
})

test('the full sha matches in either letter case and in backticks', () => {
  const head = syntheticPr().head
  const refused = body => verdict([{ body }], head, { number: 7 }).problems.filter(item => item.check === 'review').length
  assert.equal(refused(`Review: APPROVE ${head.toUpperCase()} by muse, lane muse`), 0)
  assert.equal(refused(`Review: APPROVE \`${head}\` by muse, lane muse`), 0)
  assert.equal(refused(`Checks complete\nReview: APPROVE ${head} by muse, lane muse`), 0)
  assert.equal(refused(`Review: APPROVE ${head} by codex (read-only, started new for this review), lane claude, maintainer route`), 0)
  // A GitHub review names its commit in full.
  assert.equal(verdict([{ state: 'APPROVED', commit_id: head, body: '', user: { login: 'team reviewer' } }], head, { number: 7 }).problems.length, 0)
})

test('a lane\'s fresh reviewer still needs the full sha', () => {
  const head = syntheticPr().head
  const comments = [{ body: `Review: APPROVE ${head.slice(0, 7)} by codex (read-only, started new for this review), lane codex` }]
  const problems = verdict(comments, head, { authorAgent: 'codex', number: 7, tier: 'normal' }).problems.filter(item => item.check === 'review')
  assert.equal(problems.length, 1)
  assert.match(problems[0].message, /full head sha/)
})

test('a short approval after a full one is refused, not skipped', () => {
  const head = syntheticPr().head
  const comments = [{ body: `Review: APPROVE ${head} by muse, lane muse` }, { body: `Review: APPROVE ${head.slice(0, 7)} by muse, lane muse` }]
  assert.equal(verdict(comments, head, { number: 7 }).problems.filter(item => item.check === 'review').length, 1)
})

test('a request for changes holds whatever sha length it names', () => {
  const head = syntheticPr().head
  const comments = [{ body: `Review: APPROVE ${head} by muse, lane muse` }, { body: `Review: REQUEST CHANGES ${head.slice(0, 7)} by muse, lane muse` }]
  const problems = verdict(comments, head, { number: 7 }).problems.filter(item => item.check === 'review')
  assert.equal(problems.length, 1)
  assert.match(problems[0].message, /requested changes/)
})

test('the PR check takes a risk-tier approval from the lane of the author when it was started new for this review, but not on a release pull request (#1974)', () => {
  const pr = syntheticPr()
  const fresh = [codexBotState(pr.head), { body: `Review: APPROVE ${pr.head} by codex (read-only, started new for this review), lane codex` }]
  const reviewProblems = extra => checkPr({ ...pr, body: `${body}Tier: risk
`, prComments: fresh, ...extra }).problems.filter(item => item.check === 'review')
  assert.deepEqual(reviewProblems({}), [])
  assert.equal(reviewProblems({ title: 'chore(release): Agent Board 9.9.9' }).length, 1)
  const other = [codexBotState(pr.head), { body: `Review: APPROVE ${pr.head} by sonnet_900 (read-only, started new for this review), lane codex` }]
  assert.equal(reviewProblems({ title: 'chore(release): Agent Board 9.9.9', prComments: other }).length, 1)
  assert.match(reviewProblems({ title: 'chore(release): Agent Board 9.9.9', prComments: other })[0]?.message ?? '', /release pull request/)
  // The maintainer's note alone closes a release too, and a plain outside approval still opens it (#1974).
  const noted = [{ body: `Review: APPROVE ${pr.head} by sonnet_900 (read-only, started new for this review by the maintainer), lane claude` }]
  assert.match(reviewProblems({ title: 'chore(release): Agent Board 9.9.9', prComments: noted })[0]?.message ?? '', /release pull request/)
  assert.deepEqual(reviewProblems({ title: 'chore(release): Agent Board 9.9.9', prComments: [{ body: `Review: APPROVE ${pr.head} by sonnet_900, lane dot` }] }), [])
})

test('a risk-tier approval by a reviewer started new for this review counts only once the Codex review bot reviewed that head, and never for a lane under risk-tier review, even when its line ends with the maintainer route; a maintainer-route verdict with the maintainer\'s note is read as before (#1974)', () => {
  const pr = syntheticPr()
  const line = (who, suffix = '') => ({ body: `Review: APPROVE ${pr.head} by ${who} (read-only, started new for this review), lane codex${suffix}` })
  const problems = (comments, surface = 'delivery') => checkPr({ ...pr, body: `${body}Tier: risk\nSurface: ${surface}\n`, prComments: comments }).problems.filter(item => item.check === 'review')
  assert.equal(problems([line('codex')]).length, 1)
  assert.match(problems([line('codex')])[0].message, /Codex review bot has not reviewed/)
  assert.equal(problems([codexBotState('1234567'), line('codex')]).length, 1)
  assert.deepEqual(problems([codexBotState(pr.head), line('codex')]), [])
  assert.deepEqual(problems([codexBotState(pr.head.slice(0, 10), true), line('codex')]), [])
  // The newest state comment decides: a later one for an older head means this head was not reviewed.
  assert.equal(problems([codexBotState(pr.head), codexBotState('1234567'), line('codex')]).length, 1)
  // A state comment from anyone but the bot is not the bot's review.
  assert.equal(problems([{ ...codexBotState(pr.head), user: { login: 'alice' } }, line('codex')]).length, 1)
  // Nor is one from an account that only has the bot's name: the bot's own comments come as a Bot account.
  assert.equal(problems([{ ...codexBotState(pr.head), user: { login: 'chatgpt-codex-connector', type: 'User' } }, line('codex')]).length, 1)
  assert.equal(problems([{ ...codexBotState(pr.head), user: { login: 'chatgpt-codex-connector' } }, line('codex')]).length, 1)
  assert.deepEqual(problems([{ ...codexBotState(pr.head), user: { login: 'chatgpt-codex-connector', type: 'Bot' } }, line('codex')]), [])
  // A reviewer whose name is not the author's is held to the same condition.
  assert.equal(problems([line('sonnet_900')]).length, 1)
  // A lane under risk-tier review takes the maintainer route, even with the bot's review of the head.
  assert.equal(problems([codexBotState(pr.head), line('codex')], 'none').length, 1)
  assert.match(problems([codexBotState(pr.head), line('codex')], 'none')[0].message, /maintainer route/)
  // A line with the lane's own note is a lane's own reviewer's even when it ends `, maintainer route`: its conditions hold.
  assert.equal(problems([line('codex_900', ', maintainer route')], 'none').length, 1)
  assert.match(problems([line('codex_900', ', maintainer route')], 'none')[0]?.message ?? '', /maintainer route/)
  assert.equal(problems([line('codex_900', ', maintainer route.')]).length, 1)
  assert.match(problems([line('codex_900', ', maintainer route')])[0]?.message ?? '', /Codex review bot has not reviewed/)
  // The maintainer route's verdict with the maintainer's note, and a draft, are read as before.
  const maintainer = { body: `Review: APPROVE ${pr.head} by sonnet_900 (read-only, started new for this review by the maintainer), lane claude, maintainer route` }
  assert.deepEqual(problems([maintainer], 'none'), [])
  assert.deepEqual(problems([maintainer]), [])
  // A lane under risk-tier review takes the maintainer route on every tier its body names, and a line with both notes
  // keeps the lane's conditions.
  for (const tier of ['light', 'normal']) {
    const held = checkPr({ ...pr, body: `${body}Tier: ${tier}\nSurface: none\n`, prComments: [codexBotState(pr.head), line('sonnet_900')] }).problems.filter(item => item.check === 'review')
    assert.equal(held.length, 1, tier)
    assert.match(held[0]?.message ?? '', /lane under risk-tier review/, tier)
    assert.deepEqual(checkPr({ ...pr, body: `${body}Tier: ${tier}\nSurface: none\n`, prComments: [maintainer] }).problems.filter(item => item.check === 'review'), [], tier)
  }
  const both = { body: `Review: APPROVE ${pr.head} by sonnet_900 (started new for this review, started new for this review by the maintainer), lane claude, maintainer route` }
  assert.match(problems([codexBotState(pr.head), both], 'none')[0]?.message ?? '', /lane under risk-tier review/)
  assert.match(problems([both])[0]?.message ?? '', /Codex review bot has not reviewed/)
  assert.deepEqual(problems([codexBotState(pr.head), both]), [])
  // A state whose code review did not complete is not the bot's review of that head (Gemini Carbon, #1974).
  const unfinished = status => ({ ...codexBotState(pr.head), body: `Codex review\n<!-- codex-review-state:v1 ${JSON.stringify({ code_review: { commit_sha: pr.head, has_unresolved_findings: false, status } })} -->` })
  assert.equal(problems([unfinished('failed'), line('codex')]).length, 1)
  assert.equal(problems([unfinished('in_progress'), line('codex')]).length, 1)
  assert.deepEqual(problems([unfinished('completed'), line('codex')]), [])
  // The tier is read as the tier check reads it: a `Tier:` after a Unicode line separator is not a line of its own.
  const hidden = checkPr({ ...pr, body: `${body}Notes\u2028Tier: normal\nTier: risk\nSurface: delivery\n`, prComments: [line('codex')] }).problems.filter(item => item.check === 'review')
  assert.equal(hidden.length, 1)
  assert.match(hidden[0]?.message ?? '', /Codex review bot has not reviewed/)
  assert.equal(prCheck.tierOf('Notes\u2028Tier: normal\nTier: risk\n'), 'risk')
  assert.deepEqual(checkPr({ ...pr, isDraft: true, body: `${body}Tier: risk\nSurface: delivery\n`, prComments: [line('codex')] }).problems.filter(item => item.check === 'review'), [])
  // Off the risk tier nothing changes.
  assert.deepEqual(checkPr({ ...pr, body: `${body}Tier: normal\n`, prComments: [line('codex')] }).problems.filter(item => item.check === 'review'), [])
})

test('a reviewer whose name carries a note in parentheses of its own still reads as started new for this review from a later parenthesis, so the risk-tier conditions hold for it too (#1974)', () => {
  const pr = syntheticPr()
  const problems = (comments, tier = 'risk', surface = 'delivery') => checkPr({ ...pr, body: `${body}Tier: ${tier}\nSurface: ${surface}\n`, prComments: comments }).problems.filter(item => item.check === 'review')
  const named = who => ({ body: `Review: APPROVE ${pr.head} by ${who} (read-only, started new for this review), lane example` })
  // Not named like the author: without the bot's review of the head it does not count.
  assert.equal(problems([named('sonnet (desktop)')]).length, 1)
  assert.deepEqual(problems([codexBotState(pr.head), named('sonnet (desktop)')]), [])
  assert.equal(problems([codexBotState(pr.head), named('sonnet (desktop)')], 'risk', 'none').length, 1)
  // A parenthesis that does not close before another opens is no note: the line reads as the author approving.
  const unclosed = { body: `Review: APPROVE ${pr.head} by codex (desktop) (unfinished, lane example, started new for this review, (note)` }
  assert.equal(problems([codexBotState(pr.head), unclosed], 'normal').length, 1)
  // Named like the author: it is the lane's own reviewer, not the author approving.
  assert.deepEqual(problems([codexBotState(pr.head), named('codex (local)')]), [])
  assert.deepEqual(problems([named('codex (local)')], 'normal'), [])
  // The note counts only inside the parentheses that follow the name, not after the lane.
  assert.equal(problems([codexBotState(pr.head), { body: `Review: APPROVE ${pr.head} by codex (local), lane example (started new for this review)` }], 'normal').length, 1)
})

test('a verdict line that carries the words started new for this review but does not read as that one note in the parentheses after the reviewer\'s name is no approval, and the PR check says to write it in the R2 form (#1974)', () => {
  const pr = syntheticPr()
  const read = rest => reviewOf(`Review: APPROVE ${pr.head} ${rest}`)
  // The forms in use read as before: the name up to the first comma, the note, the route.
  assert.deepEqual(read('by AB01 PM-main, lane AB01 PM-main'), { kind: 'APPROVE', sha: pr.head, reviewer: 'AB01 PM-main' })
  assert.deepEqual(read('by codex_824 (read-only, GPT Terra 6.1, started new for this review), lane AB01 PM-main'), { kind: 'APPROVE', sha: pr.head, reviewer: 'codex_824 (read-only', isFresh: true })
  assert.deepEqual(read('by codex_826 (read-only, GPT Terra 6.1, started new for this review by the maintainer), lane AB01 PM-main, maintainer route'), { kind: 'APPROVE', sha: pr.head, reviewer: 'codex_826 (read-only', isMaintainerNote: true, isMaintainerRoute: true })
  assert.deepEqual(read('by codex_827 (read-only, started new for this review by the maintainer), lane AB01 PM-main'), { kind: 'APPROVE', sha: pr.head, reviewer: 'codex_827 (read-only', isMaintainerNote: true })
  assert.deepEqual(read("by Muse's pr-reviewer subagent (Claude Opus 5.5, read-only, started new for this review), lane AB03"), { kind: 'APPROVE', sha: pr.head, reviewer: "Muse's pr-reviewer subagent (Claude Opus 5.5", isFresh: true })
  assert.deepEqual(read('by codex (desktop) (read-only, started new for this review), lane x'), { kind: 'APPROVE', sha: pr.head, reviewer: 'codex (desktop) (read-only', isFresh: true })
  assert.deepEqual(read('by  codex ( read-only ,  started  new for this review ) , lane x'), { kind: 'APPROVE', sha: pr.head, reviewer: 'codex ( read-only', isFresh: true })
  assert.deepEqual(read('by codex (READ-ONLY, STARTED NEW FOR THIS REVIEW), LANE X, MAINTAINER ROUTE.'), { kind: 'APPROVE', sha: pr.head, reviewer: 'codex (READ-ONLY', isFresh: true, isMaintainerRoute: true })
  assert.deepEqual(read('by codex_900, lane x, maintainer route.'), { kind: 'APPROVE', sha: pr.head, reviewer: 'codex_900', isMaintainerRoute: true })
  // Without the words, a loose line reads as it always did.
  assert.deepEqual(read('by independent reviewer'), { kind: 'APPROVE', sha: pr.head, reviewer: 'independent reviewer' })
  assert.deepEqual(read('by codex (cloud, lane x'), { kind: 'APPROVE', sha: pr.head, reviewer: 'codex (cloud' })
  // With the words anywhere but as that one note, cleanly placed, the line cannot be read.
  for (const rest of [
    'by codex (desktop) (unfinished, lane example, started new for this review, (note)',
    'by codex (unfinished, lane example, checked by assistant (started new for this review)',
    'by sonnet (read-only, started new for this review, model (desktop)), lane example',
    'by codex (not started new for this review), lane codex',
    'by codex (local), lane x (started new for this review)',
    'by codex, lane codex, started new for this review',
    'by codex (read-only), lane x, checked by bot (started new for this review)',
    ', checked by codex (started new for this review)',
    'by sonnet (read-only; started new for this review), lane x',
    'by codex (read-only, started new for this review)) , lane x',
  ]) assert.equal(read(rest)?.isUnreadable, true, rest)
  // A request for changes always counts, however it is written.
  assert.equal(reviewOf(`Review: REQUEST CHANGES ${pr.head} by sonnet (read-only, started new for this review, model (desktop)), lane example`).isUnreadable, undefined)
  const problems = (comments, tier) => checkPr({ ...pr, body: `${body}Tier: ${tier}\nSurface: delivery\n`, prComments: comments }).problems.filter(item => item.check === 'review')
  const line = rest => ({ body: `Review: APPROVE ${pr.head} ${rest}` })
  // Round 3's two lines: the author's own name on a normal-tier pull request, and a nested note on a risk-tier one.
  const own = line('by codex (unfinished, lane example, checked by assistant (started new for this review)')
  const nested = line('by sonnet (read-only, started new for this review, model (desktop)), lane example')
  for (const [comments, tier] of [[[codexBotState(pr.head), own], 'normal'], [[codexBotState(pr.head), nested], 'risk'], [[codexBotState(pr.head), line('by sonnet_900, lane example'), nested], 'risk']]) {
    const found = problems(comments, tier)
    assert.equal(found.length, 1, tier)
    assert.match(found[0].message, /cannot be read/)
    assert.match(found[0].fix, /started new for this review\), lane/)
  }
  assert.deepEqual(problems([codexBotState(pr.head), nested, line('by sonnet_900, lane example')], 'risk'), [])
})

test('a verdict line ends at any line break and needs a name with a letter or digit before its note, so a note on the next line or after no name never reads as started new for this review (#1974)', () => {
  const pr = syntheticPr()
  const problems = (comments, tier) => checkPr({ ...pr, body: `${body}Tier: ${tier}\nSurface: delivery\n`, prComments: comments }).problems.filter(item => item.check === 'review')
  // Round 4: a note after a lone carriage return, or another line break, belongs to the next line, so the author's own
  // name approves nothing.
  for (const broken of ['\r', '\u2028', '\u2029']) {
    const own = { body: `Review: APPROVE ${pr.head} by codex${broken}Assistant (started new for this review)` }
    assert.equal(reviewOf(own.body).isFresh, undefined, JSON.stringify(broken))
    assert.equal(reviewOf(own.body).reviewer, 'codex', JSON.stringify(broken))
    const found = problems([codexBotState(pr.head), own], 'normal')
    assert.equal(found.length, 1, JSON.stringify(broken))
    assert.match(found[0].message, /cannot approve their own/)
  }
  // An approval whose words are split over lines cannot be read (round 5).
  assert.equal(reviewOf(`Review: APPROVE\n${pr.head} by codex (started new for this review), lane x`).isUnreadable, true)
  assert.equal(reviewOf(`Review:\nAPPROVE ${pr.head} by codex (started new for this review), lane x`).isUnreadable, true)
  assert.equal(reviewOf(`Review:\tAPPROVE\t${pr.head} by codex (read-only, started new for this review), lane x`).isFresh, true)
  // The words after no name, or after a name with no letter or digit, cannot be read.
  for (const name of ['', '-', '`', '\u200b', '  ']) {
    assert.equal(reviewOf(`Review: APPROVE ${pr.head} by ${name} (started new for this review), lane x`)?.isUnreadable, true, JSON.stringify(name))
  }
  assert.equal(reviewOf(`Review: APPROVE ${pr.head} by 小花 (started new for this review), lane x`).isFresh, true)
  // Without the words such a line names no reviewer either, so it cannot be read (round 5).
  assert.equal(reviewOf(`Review: APPROVE ${pr.head} by - (desktop), lane x`).isUnreadable, true)
})

test('an approval counts only when its own line names the reviewer right after the sha, and a request for changes is read wherever main reads one, so no approval main refuses counts and no request for changes main reads is lost (#1974)', () => {
  const pr = syntheticPr()
  const problems = (comments, tier, surface = 'delivery') => checkPr({ ...pr, body: `${body}Tier: ${tier}\nSurface: ${surface}\n`, prComments: comments }).problems.filter(item => item.check === 'review')
  const account = text => ({ body: text, user: { login: 'shared-account' } })
  // Round 5: an approval with no name on its own line, or not in the R2 form, is no approval, never one by the account.
  const unnamed = [
    `Review: APPROVE ${pr.head}`,
    `Review: APPROVE ${pr.head} by \rcodex (started new for this review), lane x`,
    `Review: APPROVE ${pr.head} by , lane x`,
    `Review: APPROVE ${pr.head} by -`,
    `Review: APPROVE ${pr.head} by (read-only)`,
    `Review: APPROVE ${pr.head} by \u200b`,
    `Review: APPROVE ${pr.head}zz by gemini`,
    `Review: APPROVE ${pr.head}0 by gemini`,
    `Review: APPROVE ${pr.head} with notes by gemini`,
    `Review: APPROVE\u00a0${pr.head} by gemini`,
    `Review: APPROVE ${pr.head} by\u00a0gemini`,
    `Review: APPROVE\n${pr.head} by gemini`,
    `Review: APPROVE \`${pr.head} by gemini`,
  ]
  for (const line of unnamed) {
    const read = reviewOf(account(line))
    assert.equal(read?.kind, 'APPROVE', JSON.stringify(line))
    assert.equal(read.isUnreadable, true, JSON.stringify(line))
    assert.equal(read.reviewer, undefined, JSON.stringify(line))
  }
  // The PR check says to post it again with the name, on a normal pull request and on a risk one with Surface: none.
  const nameless = account(`Review: APPROVE ${pr.head} by \rcodex (started new for this review), lane x`)
  for (const [tier, surface] of [['normal', 'delivery'], ['risk', 'none']]) {
    const found = problems([codexBotState(pr.head), nameless], tier, surface)
    assert.equal(found.length, 1, tier)
    assert.match(found[0].message, /does not name its reviewer/)
    assert.match(found[0].fix, /by <reviewer>, lane <lane>`, on one line/)
  }
  // The forms in use read as before.
  assert.deepEqual(reviewOf(`Review: APPROVE ${pr.head} by gemini, lane x`), { kind: 'APPROVE', sha: pr.head, reviewer: 'gemini' })
  assert.deepEqual(reviewOf(`Review: APPROVE \`${pr.head}\` by owner`), { kind: 'APPROVE', sha: pr.head, reviewer: 'owner' })
  assert.deepEqual(reviewOf(`Review:\tAPPROVE\t${pr.head}\tby\tgemini`), { kind: 'APPROVE', sha: pr.head, reviewer: 'gemini' })
  // A request for changes is read wherever main's pattern reads one, by the account when it names nobody.
  const requests = [
    [`Review: REQUEST CHANGES\u00a0${pr.head} by x`, 'x'],
    [`Review: REQUEST CHANGES\n${pr.head} by x`, 'x'],
    [`Review:\nREQUEST CHANGES\f${pr.head}`, 'shared-account'],
    [`Review: REQUEST CHANGES ${pr.head}`, 'shared-account'],
  ]
  for (const [line, reviewer] of requests) {
    const read = reviewOf(account(line))
    assert.equal(read?.kind, 'REQUEST CHANGES', JSON.stringify(line))
    assert.equal(read.reviewer, reviewer, JSON.stringify(line))
  }
  // So a later request for changes written that way still stops an earlier approval.
  const found = problems([codexBotState(pr.head), { body: `Review: APPROVE ${pr.head} by sonnet_900, lane example` }, { body: `Review: REQUEST CHANGES\u00a0${pr.head} by x` }], 'normal')
  assert.equal(found.length, 1)
  assert.match(found[0].message, /requested changes/)
  // The first verdict line in a comment is the one read, as on main, and the queue takes its name from the same reading.
  const two = `Review: REQUEST CHANGES\u00a0${pr.head} by independent\nReview: APPROVE ${pr.head} by codex`
  assert.deepEqual(reviewOf(two), { kind: 'REQUEST CHANGES', sha: pr.head, reviewer: 'independent' })
  assert.equal(prCheck.verdictNameOf?.(two), 'independent')
  assert.equal(prCheck.verdictNameOf?.(`Review: APPROVE ${pr.head} by \rcodex`), null)
  assert.equal(reviewOf(`Review: APPROVE ${pr.head} by gemini\nReview: REQUEST CHANGES ${pr.head}`).kind, 'APPROVE')
  // Over every line here and rounds 3 and 4: a request for changes wherever main reads one, an approval only where main reads one.
  const mainReads = text => text.match(/^Review:\s*(APPROVE|REQUEST CHANGES)\s+`?([0-9a-fA-F]{7,40})`?/mi)?.[1].toUpperCase() ?? null
  const earlier = [
    `Review: APPROVE ${pr.head} by codex (unfinished, lane example, checked by assistant (started new for this review)`,
    `Review: APPROVE ${pr.head} by sonnet (read-only, started new for this review, model (desktop)), lane example`,
    `Review: APPROVE ${pr.head} by codex\rAssistant (started new for this review)`,
    `Review: APPROVE ${pr.head} by (started new for this review), lane x`,
  ]
  for (const line of [...unnamed, ...requests.map(([one]) => one), ...earlier, two]) {
    const read = reviewOf(account(line))
    if (mainReads(line) === 'REQUEST CHANGES') assert.equal(read?.kind, 'REQUEST CHANGES', JSON.stringify(line))
    if (read?.kind === 'APPROVE' && read.isUnreadable !== true) assert.equal(mainReads(line), 'APPROVE', JSON.stringify(line))
  }
})

test('approval gate: a ready pull request requires a qualifying review approval on the exact head (#1219)', () => {
  const head = syntheticPr().head
  const basePr = { ...syntheticPr(), prComments: [] }

  // 1. Ready PR with no review fails
  const noReview = checkPr(basePr)
  assert.ok(noReview.problems.some(p => p.check === 'review' && p.message.includes('needs a qualifying review approval')))

  // 2. Draft PR with no review passes
  const draftNoReview = checkPr({ ...basePr, isDraft: true })
  assert.equal(draftNoReview.problems.filter(p => p.check === 'review').length, 0)

  // 3. Ready PR with APPROVE on older head fails (stale approval after new push)
  const staleApproval = checkPr({ ...basePr, prComments: [{ body: 'Review: APPROVE 1234567890abcdef1234567890abcdef12345678 by independent reviewer' }] })
  assert.ok(staleApproval.problems.some(p => p.check === 'review' && p.message.includes('older head')))

  // 4. Ready PR with REQUEST CHANGES on current head fails
  const changesRequested = checkPr({ ...basePr, prComments: [{ body: `Review: REQUEST CHANGES ${head} by independent reviewer` }] })
  assert.ok(changesRequested.problems.some(p => p.check === 'review' && p.message.includes('requested changes')))

  // 5. Ready PR with self-approval fails (R2 violation)
  const selfApproved = checkPr({ ...basePr, prComments: [{ body: `Review: APPROVE ${head} by codex (cloud)` }] })
  assert.ok(selfApproved.problems.some(p => p.check === 'review' && p.message.includes('RULES.md, R2')))

  // 6. Ready PR with qualifying APPROVE on exact head passes
  const qualifying = checkPr({ ...basePr, prComments: [{ body: `Review: APPROVE ${head} by Muse Spark, Muse's reviewer` }] })
  assert.equal(qualifying.problems.filter(p => p.check === 'review').length, 0)

  // 7. Retrospective comparison: #1187 style passes, #1189 style fails
  const pr1187 = checkPr({
    ...basePr,
    body: 'Author: codex, fix/test-branch\n\n' + basePr.body,
    head: 'dce069670aa82e61e480e5f7831bf8548c18a63f',
    prComments: [{ body: "Review: APPROVE dce069670aa82e61e480e5f7831bf8548c18a63f by Muse Spark, Muse's reviewer" }]
  })
  assert.equal(pr1187.problems.filter(p => p.check === 'review').length, 0)

  const pr1189 = checkPr({
    ...basePr,
    body: 'Author: antigravity, fix/test-branch\n\n' + basePr.body,
    head: '0031e5df25a34216c69c7421d21c0c301d8c7c68',
    prComments: [{ body: 'Review: APPROVE 0031e5df25a34216c69c7421d21c0c301d8c7c68 by R2 reviewer (antigravity)' }]
  })
  assert.ok(pr1189.problems.some(p => p.check === 'review' && p.message.includes('RULES.md, R2')))

  // 8. A review bot's APPROVED review or Review: APPROVE comment never counts as a qualifying approval (#1343),
  // while its REQUEST CHANGES / CHANGES_REQUESTED verdict still blocks.
  for (const botReview of [
    { state: 'APPROVED', commit_id: head, body: '', user: { login: 'greptile-apps[bot]', type: 'Bot' } },
    { state: 'APPROVED', commit_id: head, body: '', user: { login: 'review-app[bot]' } },
    { state: 'APPROVED', commit_id: head, body: '', user: { login: 'review-app', type: 'Bot' } },
    { body: `Review: APPROVE ${head} by bot`, user: { login: 'greptile-apps[bot]', type: 'Bot' } },
    { body: `Review: APPROVE ${head} by bot`, user: { login: 'review-app[bot]' } },
  ]) {
    assert.equal(reviewOf(botReview), null)
    const blocked = checkPr({ ...basePr, prComments: [botReview] })
    assert.ok(blocked.problems.some(p => p.check === 'review' && p.message.includes('needs a qualifying review approval')))
  }
  assert.deepEqual(
    reviewOf({ state: 'CHANGES_REQUESTED', commit_id: head, body: '', user: { login: 'greptile-apps[bot]', type: 'Bot' } }),
    { kind: 'REQUEST CHANGES', sha: head.toLowerCase(), reviewer: 'greptile-apps[bot]' },
  )
  assert.deepEqual(
    reviewOf({ body: `Review: REQUEST CHANGES ${head}`, user: { login: 'greptile-apps[bot]', type: 'Bot' } }),
    { kind: 'REQUEST CHANGES', sha: head.toLowerCase(), reviewer: 'greptile-apps[bot]' },
  )
  const humanApprovedAfterBot = checkPr({
    ...basePr,
    prComments: [
      { body: `Review: APPROVE ${head} by Muse Spark` },
      { state: 'APPROVED', commit_id: head, body: '', user: { login: 'greptile-apps[bot]', type: 'Bot' } },
    ],
  })
  assert.equal(humanApprovedAfterBot.problems.filter(p => p.check === 'review').length, 0)
  assert.equal(humanApprovedAfterBot.info.filter(line => line.startsWith('review: ignored approval')).length, 1)
})

test('pr-check ignores approvals from outside associations with a note while keeping team approvals and outside change requests (#1535)', () => {
  const head = syntheticPr().head
  const basePr = { ...syntheticPr(), prComments: [] }

  for (const association of ['NONE', 'CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', 'FIRST_TIMER', 'MANNEQUIN']) {
    for (const outsider of [
      { body: `Review: APPROVE ${head} by visitor`, user: { login: 'visitor', type: 'User' }, author_association: association },
      { state: 'APPROVED', commit_id: head, body: '', user: { login: 'visitor', type: 'User' }, author_association: association },
    ]) {
      assert.equal(reviewOf(outsider), null, association)
      const checked = checkPr({ ...basePr, prComments: [outsider] })
      assert.ok(checked.problems.some(p => p.check === 'review' && p.message.includes('needs a qualifying review approval')), association)
      const ignoredNotes = checked.info.filter(line => line.startsWith('review: ignored approval'))
      assert.equal(ignoredNotes.length, 1, association)
      assert.match(ignoredNotes[0], /visitor/, association)
      assert.match(ignoredNotes[0], new RegExp(`outside association \\(${association}\\)`), association)
    }
  }

  for (const association of ['OWNER', 'MEMBER', 'COLLABORATOR', 'member']) {
    const teamApproval = { body: `Review: APPROVE ${head} by team reviewer`, user: { login: 'teammate', type: 'User' }, author_association: association }
    assert.deepEqual(reviewOf(teamApproval), { kind: 'APPROVE', sha: head.toLowerCase(), reviewer: 'team reviewer' }, association)
    const checked = checkPr({ ...basePr, prComments: [teamApproval] })
    assert.equal(checked.problems.filter(p => p.check === 'review').length, 0, association)
    assert.equal(checked.info.filter(line => line.startsWith('review: ignored approval')).length, 0, association)
  }

  const teamPlusOutsideApproval = checkPr({
    ...basePr,
    prComments: [
      { body: `Review: APPROVE ${head} by team reviewer`, user: { login: 'teammate', type: 'User' }, author_association: 'COLLABORATOR' },
      { body: `Review: APPROVE ${head} by visitor`, user: { login: 'visitor', type: 'User' }, author_association: 'NONE' },
    ],
  })
  assert.equal(teamPlusOutsideApproval.problems.filter(p => p.check === 'review').length, 0)
  assert.equal(teamPlusOutsideApproval.info.filter(line => line.startsWith('review: ignored approval')).length, 1)

  for (const outsideHold of [
    { body: `Review: REQUEST CHANGES ${head} by visitor`, user: { login: 'visitor', type: 'User' }, author_association: 'NONE' },
    { state: 'CHANGES_REQUESTED', commit_id: head, body: '', user: { login: 'contributor', type: 'User' }, author_association: 'CONTRIBUTOR' },
  ]) {
    const held = checkPr({
      ...basePr,
      prComments: [
        { body: `Review: APPROVE ${head} by team reviewer`, user: { login: 'teammate', type: 'User' }, author_association: 'MEMBER' },
        outsideHold,
      ],
    })
    assert.ok(held.problems.some(p => p.check === 'review' && p.message.includes('latest review requested changes')))
  }
})

test('pr-check combines issue state and draft information without mutating inputs', () => {
  const data = syntheticPr()
  const before = JSON.stringify(data)
  assert.deepEqual(checkPr(data).problems, [])
  assert.equal(JSON.stringify(data), before)
  assert.ok(checkPr({ ...data, issueData: { state: 'closed' } }).problems.some(item => item.check === 'issue'))
  assert.ok(checkPr({ ...data, issueData: { state: 'open', pull_request: {} } }).problems.some(item => item.check === 'issue'))
  assert.ok(checkPr({ ...data, isDraft: true }).info.some(line => /gh pr ready 17/.test(line)))
})

// What a pull request that lists #42 and #43 reads from GitHub; the second issue's lookup can be overridden.
const twoIssueLookups = (second = {}) => ({
  body: body.replace('Fixes #42', 'Fixes #42\nFixes #43'),
  moreIssues: { 43: { issueData: { state: 'open' }, issueComments: [{ body: `Claim: codex, ${branch}, until 2030-01-01 00:00 UTC` }], ...second } },
})

// Two listed issues, so only the state of the second is in question.
const twoIssuePr = (second = {}) => ({ ...syntheticPr(), ...twoIssueLookups(second) })

test('pr-check checks the state of every listed issue', () => {
  const closed = checkPr(twoIssuePr({ issueData: { state: 'closed' } }))
  assert.equal(closed.problems.length, 1)
  assert.match(closed.problems[0].message, /^#43 must be an open issue/)
  const missing = checkPr(twoIssuePr({ issueData: false, issueComments: [] }))
  assert.equal(missing.problems.length, 1)
  assert.match(missing.problems[0].message, /^issue #43 does not exist/)
  const offline = checkPr({ ...twoIssuePr(), moreIssues: undefined })
  assert.deepEqual(offline.problems, [])
  assert.ok(offline.info.includes('issue status: skipped (offline).'))
})

test('pr-check reads committed files rather than dirty working files and appends a safe Markdown summary', async t => {
  const setup = fixture(t)
  setup.put('CHANGELOG.md', 'not the committed changelog')
  setup.put('tests/x.test.mjs', 'not the committed tests')
  const summary = join(setup.directory, 'summary.md')
  setup.put('summary.md', 'Existing summary\n')
  const execution = await setup.run([], { GITHUB_STEP_SUMMARY: summary })
  assert.equal(execution.status, 0, execution.stdout + execution.stderr)
  assert.match(readFileSync(summary, 'utf8'), /^Existing summary\n## pr-check:/)
  assert.match(readFileSync(summary, 'utf8'), /all checks passed/)
  const unsafe = reportMarkdown({ problems: [{ check: 'synthetic', message: '<img src=x> [click](https://example.invalid)', fix: 'Use <name>' }], info: [] }, 'synthetic')
  assert.equal(unsafe.includes('<img'), false)
  assert.ok(unsafe.includes('&lt;img'))
})

test('pr-check prints each message on one line whatever line breaks the pull request text holds', () => {
  const printed = report({ problems: [{ check: 'synthetic', message: 'a\n::error::injected', fix: 'b\r\n::warning::injected' }], info: ['c\u2028::notice::injected', 'd\u0085::group::injected'] }, 'h\n::add-mask::injected')
  // The header, the failure and its fix, two info lines and the count.
  assert.equal(linesOf(printed).length, 6)
  assert.equal(linesOf(printed).some(line => line.trimStart().startsWith('::')), false)
})

test('pr-check checks CI event commits even when another branch is checked out and leaves the bundle to test.yml', t => {
  const setup = fixture(t)
  // A scripts/ change would run the pull request's own bundle code; in CI test.yml checks it instead.
  setup.put('scripts/synthetic.mjs', 'export const synthetic = true\n')
  setup.git('add', '--', 'scripts/synthetic.mjs')
  setup.git('-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'fix: synthetic script')
  const head = setup.git('rev-parse', 'HEAD')
  setup.put('event.json', JSON.stringify({ repository: { full_name: 'synthetic/example' }, pull_request: { number: 17, title: 'fix: synthetic check', body, draft: true, created_at: '2030-01-01T00:00:00Z', labels: [], head: { ref: branch, sha: head }, base: { sha: setup.base } } }))
  setup.git('switch', 'main')
  // The one run through the command line: it proves the entry point and what GitHub Actions reads.
  const execution = spawnSync(process.execPath, [script, '--event', join(setup.directory, 'event.json'), '--repo-dir', setup.directory, '--offline'], { encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: '' } })
  assert.equal(execution.status, 0, execution.stdout + execution.stderr)
  assert.match(execution.stdout, /#17 fix\/synthetic-check/)
  assert.match(execution.stdout, /info draft:/)
  assert.match(execution.stdout, /info bundle: checked by test\.yml/)
  assert.match(execution.stdout, /^::stop-commands::([0-9a-f]{32})\r?\n[\s\S]*\r?\n::\1::\r?\n$/)
})

test('pr-check treats an edited merged pull request as archived metadata instead of rejecting its closed issue', async t => {
  const setup = fixture(t)
  const args = eventArgs(setup, 'COLLABORATOR')
  const path = join(setup.directory, 'event.json')
  const event = JSON.parse(readFileSync(path, 'utf8'))
  event.action = 'edited'
  event.pull_request.state = 'closed'
  event.pull_request.merged = true
  setup.put('event.json', JSON.stringify(event))
  const calls = []
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  globalThis.fetch = async url => {
    calls.push(url.pathname)
    const payload = url.pathname.endsWith('/issues/42') ? { state: 'closed' } : []
    return { ok: true, status: 200, json: async () => payload, headers: new Headers() }
  }
  const checked = await runMain(args, apiEnv)
  assert.equal(checked.status, 0, checked.stdout + checked.stderr)
  assert.match(checked.stdout, /not run: the pull request is already merged/)
  assert.equal(checked.stdout.includes('all checks passed'), false)
  assert.deepEqual(calls, [])
})

test('pr-check still rejects private data in an edited merged pull request body', async t => {
  const setup = fixture(t)
  const args = eventArgs(setup, 'COLLABORATOR')
  const event = JSON.parse(readFileSync(join(setup.directory, 'event.json'), 'utf8'))
  event.action = 'edited'
  event.pull_request = { ...event.pull_request, state: 'closed', merged: true, body: body + '\nPrivate path: /home/synthetic/private/progress.md\n' }
  setup.put('event.json', JSON.stringify(event))
  const checked = await runMain(args, apiEnv)
  assert.equal(checked.status, 1, checked.stdout + checked.stderr)
  assert.match(checked.stdout, /FAIL private-data/)
  assert.equal(checked.stdout.includes('/home/synthetic/private'), false)
})

test('pr-check still rejects closed or missing issues unless the event is both closed and merged', async t => {
  const setup = fixture(t)
  const args = eventArgs(setup, 'COLLABORATOR')
  const originalEvent = JSON.parse(readFileSync(join(setup.directory, 'event.json'), 'utf8'))
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  for (const lifecycle of [
    { state: 'open', merged: false },
    { state: 'closed', merged: false },
    { state: 'open', merged: true },
    { state: 'closed', merged: 'true' },
    { state: 'closed' },
  ]) {
    for (const isMissing of [false, true]) {
      setup.put('event.json', JSON.stringify({ ...originalEvent, action: 'edited', pull_request: { ...originalEvent.pull_request, ...lifecycle } }))
      const calls = []
      globalThis.fetch = async url => {
        calls.push(url.pathname)
        const isIssue = url.pathname.endsWith('/issues/42')
        const payload = isIssue ? { state: 'closed' } : url.pathname.endsWith('/pulls/17') ? { head: { sha: '0'.repeat(40) } } : []
        return { ok: !(isIssue && isMissing), status: isIssue && isMissing ? 404 : 200, json: async () => payload, headers: new Headers() }
      }
      const checked = await runMain(args, apiEnv)
      assert.equal(checked.status, 1, JSON.stringify(lifecycle) + checked.stdout + checked.stderr)
      assert.match(checked.stdout, isMissing ? /#42 does not exist/ : /#42 must be an open issue/)
      assert.ok(calls.some(path => path.endsWith('/issues/42')))
      assert.equal(checked.stdout.includes('not run: the pull request is already merged'), false)
    }
  }
})

test('pr-check leaves the bundle to CI in a checkout that converts line endings', async t => {
  const setup = fixture(t)
  setup.put('scripts/synthetic.mjs', 'export const synthetic = true\n')
  setup.git('add', '--', 'scripts/synthetic.mjs')
  setup.git('-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'fix: synthetic script')
  // What a checkout with core.autocrlf=true leaves on disk.
  setup.put('hooks/board-script.ts', ['// Synthetic bundle', 'export const BOARD_SCRIPT = ""', ''].join('\r\n'))
  const execution = await runMain(['--body-file', join(setup.directory, 'body.txt'), '--title', 'fix: synthetic check', '--base', setup.base, '--repo-dir', setup.directory, '--offline'])
  assert.equal(execution.status, 0, execution.stdout + execution.stderr)
  assert.match(execution.stdout, /info bundle not checked: hooks\/board-script\*\.ts have CRLF line endings/)
})

test('pr-check leaves the bundle to CI when only a bundle part has CRLF line endings', async t => {
  const setup = fixture(t)
  setup.put('scripts/synthetic.mjs', 'export const synthetic = true\n')
  setup.git('add', '--', 'scripts/synthetic.mjs')
  setup.git('-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'fix: synthetic script')
  // The entry is short and keeps LF; the part that holds the lines is the file a converting checkout rewrites.
  setup.put('hooks/board-script.ts', ['// Synthetic entry', "import { LINES as PART_1 } from './board-script-1.ts'", "export const BOARD_SCRIPT = [...PART_1].join('\\n')", ''].join('\n'))
  setup.put('hooks/board-script-1.ts', ['// Synthetic part', 'export const LINES = [', '"a"', ']', ''].join('\r\n'))
  const execution = await runMain(['--body-file', join(setup.directory, 'body.txt'), '--title', 'fix: synthetic check', '--base', setup.base, '--repo-dir', setup.directory, '--offline'])
  assert.equal(execution.status, 0, execution.stdout + execution.stderr)
  assert.match(execution.stdout, /info bundle not checked: hooks\/board-script\*\.ts have CRLF line endings/)
})

test('pr-check reads gh API lists line by line and reports a missing issue as missing, not as a network error', async () => {
  const calls = []
  const answers = {
    'repos/synthetic/example/issues/42': { status: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)\n' },
    'repos/synthetic/example/issues/43': { status: 1, stdout: '', stderr: 'gh: This issue was deleted (HTTP 410)\n' },
    'repos/synthetic/example/issues/44': { status: 1, stdout: '', stderr: 'gh: Server Error (HTTP 500)\n' },
    'repos/synthetic/example/pulls?state=open&per_page=100': { status: 0, stdout: '{"number":1}\n{"number":2}\n', stderr: '' },
  }
  const run = (program, args) => {
    calls.push([program, ...args])
    return answers[args.at(-1)] ?? { status: 1, stdout: '', stderr: 'gh: synthetic-secret detail' }
  }
  const api = apiReader({}, 'synthetic/example', '.', run)
  assert.equal(await api('issues/42', { isMissingAllowed: true }), false)
  assert.equal(await api('issues/43', { isMissingAllowed: true }), false)
  await assert.rejects(api('issues/44', { isMissingAllowed: true }), /network check failed for repos\/synthetic\/example\/issues\/44; --offline/)
  await assert.rejects(api('issues/42'), /network check failed/)
  assert.deepEqual(await api('pulls?state=open', { isList: true }), [{ number: 1 }, { number: 2 }])
  assert.deepEqual(calls.at(-1), ['gh', 'api', '--paginate', '--jq', '.[] | tojson', 'repos/synthetic/example/pulls?state=open&per_page=100'])
  await assert.rejects(api('issues/45'), error => !error.message.includes('synthetic-secret'))
})

test('pr-check prints usage and returns environment errors without exposing input secrets', async t => {
  const setup = fixture(t)
  const help = await runMain(['--help'])
  assert.equal(help.status, 0)
  assert.match(help.stdout, /Usage:/)
  for (const args of [[], ['--pr', 'no'], ['--body-file', 'missing'], ['--event', 'missing'], ['--pr', '1', '--event', 'file'], ['--body', 'synthetic-secret'], ['--offline', '--offline']]) {
    const execution = await runMain(args)
    assert.equal(execution.status, 2, JSON.stringify(args))
    assert.match(execution.stderr, /pr-check:/)
    assert.equal(execution.stderr.includes('synthetic-secret'), false)
  }
  setup.put('bad.json', '{invalid synthetic data')
  assert.equal((await runMain(['--event', join(setup.directory, 'bad.json')])).status, 2)
  const summaryFailure = await setup.run([], { GITHUB_STEP_SUMMARY: setup.directory })
  assert.equal(summaryFailure.status, 2)
  assert.match(summaryFailure.stderr, /could not append/)
  assert.equal(summaryFailure.stdout.includes('all checks passed'), false)
})

test('pr-check judges pictures by name and a moved file at its old path as well as its new one', async t => {
  const setup = fixture(t)
  // A .gitattributes line would make git call the picture text, so its name is what counts.
  setup.put('.gitattributes', '*.png text\n')
  setup.put('docs/synthetic.png', 'synthetic text standing in for a picture\n')
  setup.put('CHANGELOG.md', '# Changelog\n\n## Unreleased\n\n- A synthetic change (#42). Tests: none (documentation only).\n\n## 1.0.0\n')
  setup.git('mv', 'tests/x.test.mjs', 'docs/x.md')
  setup.git('add', '--', '.gitattributes', 'docs/synthetic.png', 'CHANGELOG.md')
  setup.git('-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'docs: synthetic move')
  const execution = await setup.run()
  assert.equal(execution.status, 1, execution.stdout + execution.stderr)
  assert.match(execution.stdout, /binary image added or changed: docs\/synthetic\.png/)
  assert.match(execution.stdout, /"Tests: none" is only allowed for documentation-only changes/)
})

test('pr-check paginates CI API data and fails closed on network errors', async t => {
  const setup = fixture(t)
  const event = join(setup.directory, 'event.json')
  setup.put('event.json', JSON.stringify({ repository: { full_name: 'synthetic/example' }, pull_request: { number: 17, title: 'fix: synthetic check', body, draft: false, created_at: '2030-01-01T00:00:00Z', labels: [], head: { ref: branch, sha: setup.head }, base: { sha: setup.base } } }))
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  const env = { GITHUB_API_URL: 'https://api.example.invalid', GITHUB_TOKEN: 'synthetic-token-value' }
  const calls = []
  globalThis.fetch = async (url, options) => {
    calls.push({ host: url.host, authorization: options.headers.Authorization })
    assert.equal(options.redirect, 'error')
    assert.equal(url.searchParams.get('per_page'), '100')
    const isClaim = url.pathname.endsWith('/issues/42/comments')
    const isSecond = url.searchParams.has('page')
    const payload = url.pathname.endsWith('/pulls/17') ? { number: 17, title: 'fix: synthetic check', body, draft: false, labels: [], head: { ref: branch, sha: setup.head } } : url.pathname.endsWith('/issues/17/comments') ? [{ body: `Review: APPROVE ${setup.head} by independent reviewer` }] : isClaim ? (isSecond ? [{ body: `Claim: codex, ${branch}` }] : []) : url.pathname.endsWith('/issues/42') ? { state: 'open' } : []
    return { ok: true, status: 200, json: async () => payload, headers: new Headers(isClaim && !isSecond ? { link: '<https://api.example.invalid/repos/synthetic/example/issues/42/comments?per_page=100&page=2>; rel="next"' } : {}) }
  }
  const args = ['--event', event, '--repo-dir', setup.directory]
  const passed = await runMain(args, env)
  assert.equal(passed.status, 0, passed.stdout + passed.stderr)
  // The reviews are read even with an approving comment, for the round count (#1503); the pull request itself is read
  // as it is now (#1258).
  assert.equal(calls.length, 7)
  assert.ok(calls.every(call => call.host === 'api.example.invalid' && call.authorization === 'Bearer synthetic-token-value'))
  globalThis.fetch = async url => (url.pathname.endsWith('/issues/42') ? { ok: false, status: 404, headers: new Headers() } : { ok: true, status: 200, json: async () => (url.pathname.endsWith('/pulls/17') ? { head: { sha: '0'.repeat(40) } } : []), headers: new Headers() })
  const missing = await runMain(args, env)
  assert.equal(missing.status, 1)
  assert.match(missing.stdout, /issue #42 does not exist/)
  assert.equal(missing.stdout.includes('FAIL claim'), false)
  globalThis.fetch = async () => { throw new Error('synthetic secret network detail') }
  const failed = await runMain(args, env)
  assert.equal(failed.status, 2)
  // --offline cannot be used in CI, so the event run says to re-run the job instead.
  assert.match(failed.stderr, /network check failed.*re-run the job/)
  assert.equal(failed.stderr.includes('synthetic secret'), false)
  calls.length = 0
  globalThis.fetch = async (url, options) => {
    calls.push({ host: url.host, authorization: options.headers.Authorization })
    return { ok: true, status: 200, json: async () => (url.pathname.endsWith('/pulls/17') ? { head: { sha: '0'.repeat(40) } } : url.pathname.endsWith('/issues/42') ? { state: 'open' } : []), headers: new Headers({ link: '<https://untrusted.invalid/?token=synthetic01234567890123456789>; rel="next"' }) }
  }
  assert.equal((await runMain(args, env)).status, 2)
  assert.equal(calls.some(call => call.host === 'untrusted.invalid'), false)
})

test('pr-check reads the pull request as it is now, so a re-run of a draft event cannot pass a ready one with changes requested (#1258)', async t => {
  const setup = fixture(t)
  const head = setup.git('rev-parse', 'HEAD')
  // The event of a run started while the pull request was a draft: a re-run of that run reuses it.
  setup.put('event.json', JSON.stringify({ repository: { full_name: 'synthetic/example' }, pull_request: { number: 17, title: 'fix: synthetic check', body, draft: true, author_association: 'OWNER', created_at: '2030-01-01T00:00:00Z', labels: [], head: { ref: branch, sha: head }, base: { sha: setup.base } } }))
  const args = ['--event', join(setup.directory, 'event.json'), '--repo-dir', setup.directory]
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  const env = { GITHUB_API_URL: 'https://api.example.invalid', GITHUB_TOKEN: 'synthetic-token-value' }
  const answer = liveHead => async url => {
    const payload = url.pathname.endsWith('/pulls/17') ? { number: 17, title: 'fix: synthetic check', body, draft: false, labels: [], head: { ref: branch, sha: liveHead } }
      : url.pathname.endsWith('/issues/17/comments') ? [{ body: `Review: REQUEST CHANGES ${head} by independent reviewer` }]
        : url.pathname.endsWith('/issues/42') ? { state: 'open' } : []
    return { ok: true, status: 200, json: async () => payload, headers: new Headers() }
  }
  // Marked ready since, on the same head: checked as ready, so the request for changes holds it.
  globalThis.fetch = answer(head)
  const ready = await runMain(args, env)
  assert.equal(ready.status, 1, ready.stdout + ready.stderr)
  assert.match(ready.stdout, /the latest review requested changes/)
  // A newer head since: this run is for the old head, which is checked as the event has it.
  globalThis.fetch = answer('f'.repeat(40))
  const older = await runMain(args, env)
  assert.equal(older.status, 0, older.stdout + older.stderr)
  // An API answer to pulls/17 without a valid head fails closed rather than keeping the draft event (#1538).
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => [], headers: new Headers() })
  const malformed = await runMain(args, env)
  assert.equal(malformed.status, 2)
  assert.match(malformed.stderr, /pull request metadata is incomplete or invalid/)
})

test('pr-check reads the release numbers after reading the pull request as it is now, so an event from before a rename to a release still checks its changelog (#1258)', async t => {
  const setup = fixture(t)
  const head = setup.git('rev-parse', 'HEAD')
  // main: the last release tag on the fixture base, then a fix merged after it. The event is from before the pull request
  // was renamed a release; the release section it now needs is missing, so the changelog check must fail it.
  setup.git('switch', 'main')
  setup.git('tag', 'agent-board--v1.0.0')
  setup.put('late.txt', 'late\n')
  setup.git('add', '--', 'late.txt')
  setup.git('-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'fix: a late synthetic fix (#101)')
  const base = setup.git('rev-parse', 'HEAD')
  setup.put('event.json', JSON.stringify({ repository: { full_name: 'synthetic/example' }, pull_request: { number: 17, title: 'fix: synthetic check', body, draft: false, author_association: 'OWNER', created_at: '2030-01-01T00:00:00Z', labels: [], head: { ref: branch, sha: head }, base: { sha: base } } }))
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  globalThis.fetch = async url => {
    const payload = url.pathname.endsWith('/pulls/17') ? { number: 17, title: 'chore(release): 1.1.0', body, draft: false, labels: [], head: { ref: branch, sha: head } }
      : url.pathname.endsWith('/issues/17/comments') ? [{ body: `Review: APPROVE ${head} by independent reviewer` }]
        : url.pathname.endsWith('/issues/42') ? { state: 'open' } : []
    return { ok: true, status: 200, json: async () => payload, headers: new Headers() }
  }
  const renamed = await runMain(['--event', join(setup.directory, 'event.json'), '--repo-dir', setup.directory], { GITHUB_API_URL: 'https://api.example.invalid', GITHUB_TOKEN: 'synthetic-token-value' })
  assert.equal(renamed.status, 1, renamed.stdout + renamed.stderr)
  assert.match(renamed.stdout, /CHANGELOG\.md has no section for version 1\.1\.0/)
})

test('pr-check looks up each further issue with the token and reads a repeated issue once', async t => {
  const setup = fixture(t)
  const head = setup.git('rev-parse', 'HEAD')
  const eventFor = text => {
    setup.put('event.json', JSON.stringify({ repository: { full_name: 'synthetic/example' }, pull_request: { number: 17, title: 'fix: synthetic check', body: text, draft: false, author_association: 'OWNER', created_at: '2030-01-01T00:00:00Z', labels: [], head: { ref: branch, sha: head }, base: { sha: setup.base } } }))
    return ['--event', join(setup.directory, 'event.json'), '--repo-dir', setup.directory]
  }
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  const env = { GITHUB_API_URL: 'https://api.example.invalid', GITHUB_TOKEN: 'synthetic-token-value' }
  const calls = []
  // The team needs no claim, so no issue has a comment on it and the pull request still passes.
  const answer = async (url, options) => {
    calls.push({ path: url.pathname, authorization: options.headers.Authorization })
    const issue = url.pathname.match(/\/issues\/(\d+)(\/comments)?$/)
    const payload = url.pathname.endsWith('/pulls/17') ? { head: { sha: '0'.repeat(40) } } : url.pathname.endsWith('/issues/17/comments') ? [{ body: `Review: APPROVE ${head} by independent reviewer` }] : !issue ? [] : !issue[2] ? { state: 'open' } : []
    return { ok: true, status: 200, json: async () => payload, headers: new Headers() }
  }
  const listed = body.replace('Fixes #42', 'Fixes #42\nFixes #43')
  globalThis.fetch = answer
  const passed = await runMain(eventFor(listed), env)
  assert.equal(passed.status, 0, passed.stdout + passed.stderr)
  assert.equal(passed.stdout.includes('claim'), false)
  for (const path of ['/issues/42', '/issues/43']) {
    assert.ok(calls.some(call => call.path.endsWith(path)), path)
  }
  assert.ok(calls.every(call => call.authorization === 'Bearer synthetic-token-value'))
  // An issue listed twice is read once, with the repeat itself reported.
  calls.length = 0
  const repeated = await runMain(eventFor(listed.replace('Fixes #43', 'Fixes #43\nFixes #43')), env)
  assert.equal(repeated.status, 1)
  assert.equal(calls.filter(call => call.path.endsWith('/issues/43')).length, 1)
  assert.match(repeated.stdout, /#43 is listed more than once/)
})

// Pull requests from outside the team (#482): a made-up newcomer who is not the owner, a member or a collaborator.
const outsideNow = Date.parse('2030-06-01T12:00:00Z')
const outsideOpen = (number, login, extra = {}) => ({ ...openPr(number, `${login}-agent`), isOutside: true, association: 'NONE', login, ...extra })
const teamOpen = count => Array.from({ length: count }, (_, index) => openPr(index + 1, `agent-${index + 1}`))
const claimBy = (login, text, extra = {}) => ({ user: { login }, body: text, created_at: '2030-05-31T12:00:00Z', ...extra })
const readyLabels = [{ name: 'enhancement' }, { name: 'ready' }, { name: 'for-agent' }]
// syntheticPr, written by a newcomer who claimed a ready issue from their own login.
const outsidePr = (extra = {}) => ({
  ...syntheticPr(), association: 'NONE', login: 'newcomer', now: outsideNow,
  issueData: { state: 'open', labels: readyLabels },
  issueComments: [claimBy('newcomer', `Claim: newcomer, ${branch}, until 2030-06-02 12:00 UTC`)],
  ...extra,
})

// The event of a pull request in the fixture, and GitHub's answers for issue #42 and the open pull requests.
const eventArgs = (setup, association, login = 'newcomer') => {
  setup.put('event.json', JSON.stringify({ repository: { full_name: 'synthetic/example' }, pull_request: { number: 17, title: 'fix: synthetic check', body, draft: false, created_at: '2030-01-01T00:00:00Z', labels: [], author_association: association, user: { login }, head: { ref: branch, sha: setup.head }, base: { sha: setup.base } } }))
  return ['--event', join(setup.directory, 'event.json'), '--repo-dir', setup.directory]
}
const apiEnv = { GITHUB_API_URL: 'https://api.example.invalid', GITHUB_TOKEN: 'synthetic-token-value' }
const githubAnswers = (calls, { labels = [], comments = [], pulls = [], reviews = [] }) => async url => {
  calls.push(url.pathname)
  const isPrComments = url.pathname.endsWith('/issues/17/comments')
  const defaultReview = currentFixtureHead ? [{ body: `Review: APPROVE ${currentFixtureHead} by independent reviewer` }] : []
  const payload = url.pathname.endsWith('/pulls/17') ? { head: { sha: '0'.repeat(40) } } :
    isPrComments ? (reviews.length ? reviews : defaultReview) :
    url.pathname.endsWith('/issues/42') ? { state: 'open', labels } :
    url.pathname.endsWith('/issues/42/comments') ? comments :
    url.pathname.endsWith('/pulls') ? pulls : []
  return { ok: true, status: 200, json: async () => payload, headers: new Headers() }
}
const pullItem = (number, association, login) => ({ number, title: 'fix: synthetic', body: `Fixes #${number}\nAuthor: agent-${number}, fix/synthetic-${number}`, created_at: `2030-01-01T00:00:${String(number).padStart(2, '0')}Z`, labels: [], author_association: association, user: { login } })

test("pr-check counts an outside author's open pull requests by login, apart from the team's", () => {
  assert.ok(['NONE', 'CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', 'first_timer'].every(isOutsideAssociation))
  assert.ok([undefined, null, '', 'OWNER', 'member', 'COLLABORATOR'].every(value => !isOutsideAssociation(value)))
  // The third pull request of one login fails and the two older ones keep their slots; a login is not case-sensitive.
  const own = [outsideOpen(21, 'newcomer'), outsideOpen(22, 'Newcomer'), outsideOpen(23, 'newcomer'), outsideOpen(24, 'visitor')]
  assert.equal(cap({ open: own, number: 22, isOutside: true, login: 'Newcomer' }).problems.length, 0)
  const third = cap({ open: own, number: 23, isOutside: true, login: 'newcomer' })
  assert.equal(third.problems.length, 1)
  assert.match(third.problems[0].message, /"newcomer" would have 3 open pull requests, over 2 per login: #21, #22, #23/)
  assert.equal(cap({ open: own, number: 24, isOutside: true, login: 'visitor' }).problems.length, 0)
  assert.match(cap({ open: own.slice(0, 2), number: null, body: 'Author: x, fix/x', isOutside: true, login: 'newcomer' }).problems[0].message, /#21, #22, this one/)
  // Four in all, whoever wrote them: the fifth fails.
  const four = ['a', 'b', 'c', 'd'].map((login, index) => outsideOpen(31 + index, login))
  assert.equal(cap({ open: four, number: 34, isOutside: true, login: 'd' }).problems.length, 0)
  const fifth = cap({ open: [...four, outsideOpen(35, 'e')], number: 35, isOutside: true, login: 'e' })
  assert.equal(fifth.problems.length, 1)
  assert.match(fifth.problems[0].message, /5 outside pull requests would be open, over the 4 in all; counted: #31, #32, #33, #34, #35/)
  // The team's pull requests, however many, take no outside slot.
  assert.equal(cap({ open: [...teamOpen(12), ...four], number: 34, isOutside: true, login: 'd' }).problems.length, 0)
  assert.equal(cap({ open: [...teamOpen(12), outsideOpen(31, 'a')], number: 31, isOutside: true, login: 'a' }).problems.length, 0)
  // Nor does the name an outside pull request puts on its Author line take a slot of the team's author.
  const named = [openPr(1, 'dot'), openPr(2, 'dot'), outsideOpen(31, 'newcomer', { body: 'Fixes #31\nAuthor: dot, fix/synthetic-31', createdAt: '2029-12-31T00:00:00Z' })]
  assert.equal(cap({ open: named, number: 31, isOutside: true, login: 'newcomer' }).problems.length, 0)
  // No exemption applies to a pull request from outside: a governance, cap-exempt or release one still takes a slot.
  const exempt = [outsideOpen(21, 'newcomer', { isGovernance: true }), outsideOpen(22, 'newcomer', { labels: [{ name: 'cap-exempt' }] }), outsideOpen(23, 'newcomer', { title: 'chore(release): synthetic' })]
  assert.equal(cap({ open: exempt, number: 22, isOutside: true, login: 'newcomer' }).problems.length, 0)
  assert.equal(cap({ open: exempt, number: 23, isOutside: true, login: 'newcomer' }).problems.length, 1)
  // The same through checkPr: a governance file does not make an outside pull request exempt, and the owner's is.
  const open = [outsideOpen(21, 'newcomer'), outsideOpen(22, 'newcomer'), outsideOpen(17, 'newcomer', { createdAt: '2030-01-02T00:00:00Z' })]
  const governed = outsidePr({ open, paths: [...syntheticPr().paths, 'CONTRIBUTING.md'] })
  assert.ok(checkPr(governed).problems.some(item => item.check === 'cap'))
  assert.equal(checkPr({ ...governed, association: 'OWNER' }).problems.some(item => item.check === 'cap'), false)
})

test('pr-check fails an outside pull request whose claim was written by someone else or whose issue is not ready', async t => {
  const problemsOf = data => checkPr(data).problems
  const claimProblems = data => problemsOf(data).filter(item => item.check === 'claim')
  const issueProblems = data => problemsOf(data).filter(item => item.check === 'issue')
  const own = claimBy('newcomer', `Claim: newcomer, ${branch}, until 2030-06-02 12:00 UTC`)
  const theirs = (text, extra) => claimBy('maintainer', text, extra)
  assert.deepEqual(problemsOf(outsidePr()), [])
  // The author's own claim running out while the pull request is open is no failure, and a login is not case-sensitive.
  assert.deepEqual(problemsOf(outsidePr({ issueComments: [claimBy('Newcomer', `Claim: newcomer, ${branch}, until 2030-05-01 00:00 UTC`)] })), [])
  // A claim another login wrote does not count, even when it names this author and branch.
  const elsewhere = claimProblems(outsidePr({ issueComments: [theirs(`Claim: newcomer, ${branch}, until 2030-05-01 00:00 UTC`)] }))
  assert.equal(elsewhere.length, 1)
  assert.match(elsewhere[0].message, /no comment starting "Claim:" from newcomer names this branch/)
  for (const comments of [
    [claimBy('newcomer', `I would like this one: ${branch}`)],
    [claimBy('newcomer', 'Claim: newcomer, fix/another-branch, until 2030-06-02 12:00 UTC')],
    [claimBy('newcomer', `Claim: newcomer, ${branch}-2, until 2030-06-02 12:00 UTC`)],
    [{ body: `Claim: newcomer, ${branch}` }],
    [],
  ]) assert.equal(claimProblems(outsidePr({ issueComments: comments })).length, 1, JSON.stringify(comments))
  // The branch may be quoted or followed by punctuation, and the owner's agents' "T…Z" end time is read too.
  for (const text of [`Claim: newcomer, '${branch}', until 2030-06-02 12:00 UTC`, `Claim: newcomer, ${branch}: starting now`]) {
    assert.equal(claimProblems(outsidePr({ issueComments: [claimBy('newcomer', text)] })).length, 0, text)
  }
  assert.equal(claimProblems(outsidePr({ issueComments: [theirs('Claim: claude (pm), docs/x, until 2030-06-02T00:00Z'), own] })).length, 1)
  assert.equal(claimProblems(outsidePr({ issueComments: [theirs('Claim: claude (pm), docs/x, until 2030-06-01T11:59Z'), own] })).length, 0)
  // A takeover is a claim too, for the author and for others.
  assert.equal(claimProblems(outsidePr({ issueComments: [claimBy('newcomer', `Claim taken over: newcomer, ${branch}`)] })).length, 0)
  assert.equal(claimProblems(outsidePr({ issueComments: [theirs('Claim taken over: dot, docs/x, until 2030-06-02 00:00 UTC'), own] })).length, 1)
  // Only an earlier live claim blocks: the claim that came first wins (rule 3), by comment time and, at the same time, by order.
  const live = 'Claim: claude (pm), docs/x, until 2030-06-02 00:00 UTC'
  assert.equal(claimProblems(outsidePr({ issueComments: [theirs(live), own] })).length, 1)
  assert.equal(claimProblems(outsidePr({ issueComments: [own, theirs(live)] })).length, 0)
  assert.equal(claimProblems(outsidePr({ issueComments: [theirs(live, { created_at: '2030-05-31T11:00:00Z' }), own] })).length, 1)
  assert.equal(claimProblems(outsidePr({ issueComments: [theirs(live, { created_at: '2030-05-31T13:00:00Z' }), own] })).length, 0)
  // A claim that ran out before the author claimed does not carry over: their live claim after the author's is a later one.
  const ranOut = theirs('Claim: claude (pm), docs/x, until 2030-05-31 11:30 UTC', { created_at: '2030-05-31T11:00:00Z' })
  assert.equal(claimProblems(outsidePr({ issueComments: [ranOut, own, theirs(live, { created_at: '2030-05-31T13:00:00Z' })] })).length, 0)
  // Their renewal after the author's claim does not make a later claim of an earlier one, and a new claim after a handover is later.
  assert.equal(claimProblems(outsidePr({ issueComments: [theirs(live, { created_at: '2030-05-31T11:00:00Z' }), own, theirs(live, { created_at: '2030-05-31T13:00:00Z' })] })).length, 1)
  assert.equal(claimProblems(outsidePr({ issueComments: [theirs(live, { created_at: '2030-05-31T10:00:00Z' }), theirs('Handover: docs/x, done: none, left: all', { created_at: '2030-05-31T11:00:00Z' }), own, theirs(live, { created_at: '2030-05-31T13:00:00Z' })] })).length, 0)
  // Another login's claim blocks the issue while it is live: by its time, 7 days for "waiting for a slot", else 2 days.
  const held = claimProblems(outsidePr({ issueComments: [theirs('Claim: claude (pm), docs/x, until 2030-06-02 00:00 UTC'), own] }))
  assert.equal(held.length, 1)
  assert.match(held[0].message, /maintainer holds a live claim/)
  for (const text of ['Claim: claude (pm), docs/x, waiting for a slot', 'Claim: dot, docs/x']) {
    assert.equal(claimProblems(outsidePr({ issueComments: [theirs(text), own] })).length, 1, text)
    assert.equal(claimProblems(outsidePr({ issueComments: [theirs(text, { created_at: '2030-05-20T00:00:00Z' }), own] })).length, 0, text)
  }
  assert.equal(claimProblems(outsidePr({ issueComments: [theirs('Claim: claude (pm), docs/x, until 2030-06-01 11:59 UTC'), own] })).length, 0)
  assert.equal(claimProblems(outsidePr({ issueComments: [theirs('Claim: claude (pm), docs/x, until 2030-06-02 00:00 UTC'), theirs('Handover: docs/x, done: all, left: none'), own] })).length, 0)
  assert.match(outsideClaim({ comments: [], login: 'newcomer', branch, issue: 43 }).problems[0].message, /no comment on #43 starting "Claim:"/)
  assert.match(outsideClaim({ comments: [own], login: undefined, branch }).problems[0].message, /login is unknown/)
  // The issue needs ready and for-agent and must not be blocked.
  assert.equal(issueProblems(outsidePr()).length, 0)
  assert.match(issueProblems(outsidePr({ issueData: { state: 'open', labels: [{ name: 'ready' }] } }))[0].message, /^#42 is not labelled "for-agent"/)
  assert.match(issueProblems(outsidePr({ issueData: { state: 'open', labels: [{ name: 'enhancement' }, 'for-agent'] } }))[0].message, /^#42 is not labelled "ready"/)
  assert.match(issueProblems(outsidePr({ issueData: { state: 'open' } }))[0].message, /^#42 is not labelled "ready" and "for-agent"/)
  assert.match(issueProblems(outsidePr({ issueData: { state: 'open', labels: [...readyLabels, { name: 'blocked' }] } }))[0].message, /^#42 is labelled "blocked"/)
  // Each listed issue is judged on its own.
  const two = second => ({ ...twoIssuePr(second), association: 'NONE', login: 'newcomer', now: outsideNow, issueData: { state: 'open', labels: readyLabels }, issueComments: [own] })
  assert.deepEqual(problemsOf(two({ issueData: { state: 'open', labels: readyLabels }, issueComments: [own] })), [])
  const second = problemsOf(two({ issueData: { state: 'open', labels: [{ name: 'ready' }] }, issueComments: [] })).map(item => item.message)
  assert.equal(second.length, 2)
  assert.ok(second.some(message => /no comment on #43 starting "Claim:"/.test(message)))
  assert.ok(second.some(message => /^#43 is not labelled "for-agent"/.test(message)))
  // A release title from outside fails.
  const release = problemsOf(outsidePr({ title: 'chore(release): Agent Board 9.9.9' })).filter(item => item.check === 'outside')
  assert.equal(release.length, 1)
  assert.match(release[0].message, /release pull request comes from the team/)
  // In CI the association and login come from the event, and the labels and comment authors from the API.
  const setup = fixture(t)
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  const calls = []
  globalThis.fetch = githubAnswers(calls, { labels: [{ name: 'enhancement' }], comments: [claimBy('maintainer', `Claim: codex, ${branch}, until 2099-01-01 00:00 UTC`)] })
  const failed = await runMain(eventArgs(setup, 'NONE'), apiEnv)
  assert.equal(failed.status, 1, failed.stdout + failed.stderr)
  assert.match(failed.stdout, /FAIL claim: no comment starting "Claim:" from newcomer names this branch/)
  assert.match(failed.stdout, /FAIL claim: maintainer holds a live claim/)
  assert.match(failed.stdout, /FAIL issue: #42 is not labelled "ready" and "for-agent"/)
  globalThis.fetch = githubAnswers(calls, { labels: readyLabels, comments: [claimBy('newcomer', `Claim: newcomer, ${branch}, until 2000-01-01 00:00 UTC`)] })
  const passed = await runMain(eventArgs(setup, 'NONE'), apiEnv)
  assert.equal(passed.status, 0, passed.stdout + passed.stderr)
  // An event without them: the association and login are read from this pull request's entry in the open list.
  const notClaimed = { labels: readyLabels, comments: [{ body: `Claim: codex, ${branch}, until 2099-01-01 00:00 UTC` }] }
  globalThis.fetch = githubAnswers(calls, { ...notClaimed, pulls: [pullItem(17, 'NONE', 'newcomer')] })
  const listed = await runMain(eventArgs(setup, undefined, null), apiEnv)
  assert.equal(listed.status, 1, listed.stdout + listed.stderr)
  assert.match(listed.stdout, /FAIL claim: no comment starting "Claim:" from newcomer names this branch/)
  // Found in neither, the author reads as the team.
  globalThis.fetch = githubAnswers(calls, notClaimed)
  const unknown = await runMain(eventArgs(setup, undefined, null), apiEnv)
  assert.equal(unknown.status, 0, unknown.stdout + unknown.stderr)
})

test('pr-check lets a small docs pull request from an outside author through without an issue or a claim', () => {
  const docsFiles = ['README.md', 'docs/CONTRIBUTOR-PATH.md']
  const addedIn = count => Array.from({ length: count }, (_, index) => ({ path: 'docs/CONTRIBUTOR-PATH.md', line: index + 1, text: `A synthetic sentence ${index}.` }))
  const docsBody = 'Author: newcomer, docs/synthetic-check\n\n## What and why\nExplains a step.\n\n## Checks\n- [x] Run the tests - passed\n'
  const docsPr = (extra = {}) => outsidePr({
    title: 'docs: explain the first step', body: docsBody, branch: 'docs/synthetic-check',
    paths: docsFiles, changedPaths: docsFiles, addedPaths: [], headPaths: docsFiles, changelogText: '', added: addedIn(10),
    issueData: null, issueComments: null, ...extra,
  })
  const passed = checkPr(docsPr())
  assert.deepEqual(passed.problems, [])
  assert.ok(passed.info.includes('issue: a small docs fix needs no issue line.'))
  assert.deepEqual(checkPr(docsPr({ title: 'docs(readme): explain the first step' })).problems, [])
  // The lane is for outside pull requests: the owner's agents, and a run that does not know the author, still need the issue line (and no claim).
  for (const association of ['OWNER', 'MEMBER', 'COLLABORATOR', undefined]) {
    const team = docsPr({ association, login: undefined })
    const missing = checkPr(team).problems
    assert.equal(missing.length, 1, String(association))
    assert.equal(missing[0].check, 'issue')
    assert.match(missing[0].message, /first non-empty body line must name one issue/)
    assert.deepEqual(checkPr({ ...team, body: `Part of #42\n${docsBody}`, issueData: { state: 'open' }, issueComments: [] }).problems, [], String(association))
  }
  // Naming an issue it has no claim on, and that is not ready, is no failure either.
  const named = checkPr(docsPr({ body: `Part of #42\n${docsBody}`, issueData: { state: 'open', labels: [] }, issueComments: [] }))
  assert.deepEqual(named.problems, [])
  assert.ok(named.info.includes('claim: a small docs fix needs none.'))
  // Anything bigger follows the normal rules, so the missing issue line fails.
  for (const extra of [
    { paths: [...docsFiles, 'docs/a.md', 'docs/b.md'] },
    { added: addedIn(51) },
    { paths: ['docs/FORMAT.md'] },
    { paths: ['docs/dev/team-process.md'] },
    { paths: ['docs/preview/render.ts'] },
    { paths: ['CONTRIBUTING.md'] },
    { paths: ['scripts/synthetic.mjs'] },
    { title: 'fix: explain the first step' },
  ]) assert.ok(checkPr(docsPr(extra)).problems.some(item => item.check === 'issue'), JSON.stringify(extra))
  assert.deepEqual(checkPr(docsPr({ added: addedIn(50), paths: ['README.md', 'README.zh-TW.md', 'docs/guides/synthetic.md'] })).problems, [])
  // The tier is not part of the exemption: above #1531 a small docs fix names its tier like any other (#1577).
  const numbered = checkPr(docsPr({ number: TIER_FROM + 1 }))
  assert.deepEqual(numbered.problems.map(item => item.check), ['tier'])
  assert.match(numbered.problems[0].message, /no `Tier:` line/)
  assert.deepEqual(checkPr(docsPr({ number: TIER_FROM + 1, body: `${docsBody}Tier: light\n` })).problems, [])
  assert.equal(isSmallDocsFix({ title: 'docs: x', paths: [], added: [] }), false)
  assert.equal(isSmallDocsFix({ title: 'docsify: x', paths: ['README.md'], added: [] }), false)
  assert.equal(isSmallDocsFix({ title: 'docs: x', paths: ['docs/Dev/CI.md'], added: [] }), false)
})

test('pr-check only notes, and does not fail, a large or governance-touching outside pull request', async t => {
  const stat = (path, added, deleted = 0) => ({ path, added, deleted })
  const notes = data => checkPr(data).info.filter(line => line.startsWith('outside note:'))
  const files = count => Array.from({ length: count }, (_, index) => stat(`docs/synthetic-${index}.md`, 1))
  assert.deepEqual(notes(outsidePr({ numstat: [stat('scripts/pr-check.mjs', 300, 200)] })), [])
  const large = outsidePr({ numstat: [stat('scripts/pr-check.mjs', 300, 201)] })
  assert.deepEqual(checkPr(large).problems, [])
  assert.equal(notes(large).length, 1)
  assert.match(notes(large)[0], /501 changed lines in 1 file .*ask on the issue first \(CONTRIBUTING\.md, Outside contributors\)/)
  assert.deepEqual(notes(outsidePr({ numstat: files(15) })), [])
  const many = outsidePr({ numstat: files(16) })
  assert.deepEqual(checkPr(many).problems, [])
  assert.match(notes(many)[0], /16 changed lines in 16 files/)
  // Changelog fragments and the generated files (the bundle entry, its parts and the release table) are not counted.
  const generated = [stat('changelog.d/42-synthetic-check.md', 900), stat('hooks/board-script.ts', 900, 900), stat('hooks/board-script-1.ts', 900, 900), stat('hooks/board-script-2.ts', 900, 900), stat('hooks/released.ts', 900), stat('scripts/pr-check.mjs', 10), ...files(14)]
  assert.deepEqual(notes(outsidePr({ numstat: generated })), [])
  // A change to a file the maintainer looks at first is noted by name and still passes.
  for (const path of ['AGENTS.md', 'CONTRIBUTING.md', '.github/workflows/test.yml', 'package.json', '.claude-plugin/plugin.json']) {
    const checked = checkPr(outsidePr({ paths: [...syntheticPr().paths, path] }))
    // CONTRIBUTING.md also asks for the rules page (docs/dev/RULES.md, R5), which is a check of its own.
    assert.deepEqual(checked.problems.filter(item => item.check !== 'rules-page'), [], path)
    assert.ok(checked.info.some(line => line.startsWith('outside note:') && line.includes(path) && /ask on the issue first/.test(line)), path)
  }
  assert.deepEqual(notes(outsidePr({ paths: [...syntheticPr().paths, 'docs/CONTRIBUTOR-PATH.md', 'scripts/pr-check.mjs', 'hooks/pane.tsx'] })), [])
  // The notes are for outside pull requests only.
  const owner = { ...large, association: 'OWNER', paths: [...large.paths, 'AGENTS.md'] }
  assert.deepEqual(notes(owner), [])
  assert.deepEqual(notes({ ...owner, association: undefined }), [])
  // In CI the size comes from git's numstat on the pull request's commits: a binary file counts no lines.
  const setup = fixture(t)
  setup.put('docs/synthetic.md', `${Array.from({ length: 501 }, (_, index) => `Line ${index}.`).join('\n')}\n`)
  setup.put('docs/synthetic.dat', 'binary\0data\n')
  setup.put('hooks/board-script.ts', 'generated\n'.repeat(600))
  setup.put('hooks/board-script-1.ts', 'generated\n'.repeat(600))
  setup.git('add', '--', 'docs/synthetic.md', 'docs/synthetic.dat', 'hooks/board-script.ts', 'hooks/board-script-1.ts')
  setup.git('-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'docs: synthetic size')
  const head = setup.git('rev-parse', 'HEAD')
  setup.put('event.json', JSON.stringify({ repository: { full_name: 'synthetic/example' }, pull_request: { number: 17, title: 'fix: synthetic check', body, draft: false, created_at: '2030-01-01T00:00:00Z', labels: [], author_association: 'NONE', user: { login: 'newcomer' }, head: { ref: branch, sha: head }, base: { sha: setup.base } } }))
  const execution = await runMain(['--event', join(setup.directory, 'event.json'), '--repo-dir', setup.directory, '--offline'])
  assert.equal(execution.status, 0, execution.stdout + execution.stderr)
  // 501 lines of the new page and 2 of the fixture's CHANGELOG entry, in three files; the generated bundle and its parts are left out.
  assert.match(execution.stdout, /info outside note: 503 changed lines in 3 files/)
})

test('pr-check notes an outside change to the team process page like any other governance file', () => {
  const checked = checkPr(outsidePr({ paths: [...syntheticPr().paths, 'docs/dev/team-process.md'] }))
  // The page also asks for the rules page (docs/dev/RULES.md, R5), which is a check of its own.
  assert.deepEqual(checked.problems.filter(item => item.check !== 'rules-page'), [])
  assert.ok(checked.info.some(line => line.startsWith('outside note:') && line.includes('docs/dev/team-process.md') && /ask on the issue first/.test(line)))
  // The team's own change to the page is not noted.
  assert.deepEqual(checkPr({ ...outsidePr({ paths: [...syntheticPr().paths, 'docs/dev/team-process.md'] }), association: 'OWNER' }).info.filter(line => line.startsWith('outside note:')), [])
})

// A local run that does not know the author says the claim and the cap were not checked, rather than pass them silently.
const unknownAuthorNote = 'claim and cap: not checked, the author is unknown here. The team needs neither; a contributor from outside the team needs both (CONTRIBUTING rules 3 and 10), and CI checks them.'

test('pr-check passes a team pull request with no claim on its issue', async t => {
  // The owner, a member, a collaborator and a run that does not know the author need no claim on any issue.
  for (const association of ['OWNER', 'MEMBER', 'COLLABORATOR', undefined]) {
    const team = { ...syntheticPr(), association, login: 'WenyuChiou', now: outsideNow }
    for (const issueComments of [[], [claimBy('someone', 'Claim: dot, fix/another, until 2030-06-02 00:00 UTC')], [{ body: `Claim: dot, ${branch}, until 2030-06-02 00:00 UTC` }]]) {
      const checked = checkPr({ ...team, issueData: { state: 'open', labels: [] }, issueComments })
      assert.deepEqual(checked.problems, [], String(association))
      assert.deepEqual(checked.info.filter(line => /claim/.test(line)), association ? [] : [unknownAuthorNote], String(association))
    }
    // Offline, and with several issues listed, there is still no claim to check or to skip.
    assert.deepEqual(checkPr({ ...team, issueData: null, issueComments: null }).info.filter(line => /claim/.test(line)), association ? [] : [unknownAuthorNote])
    const two = checkPr({ ...twoIssuePr({ issueComments: [] }), association, issueComments: [] })
    assert.deepEqual(two.problems, [], String(association))
    // The issue itself is still judged: a closed one fails whoever wrote the pull request.
    assert.ok(checkPr({ ...team, issueData: { state: 'closed' }, issueComments: [] }).problems.some(item => item.check === 'issue'))
  }
  // In CI the owner's pull request is read from the event, and an issue with no comment at all is enough.
  const setup = fixture(t)
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  const calls = []
  globalThis.fetch = githubAnswers(calls, { labels: [], comments: [] })
  const passed = await runMain(eventArgs(setup, 'OWNER', 'WenyuChiou'), apiEnv)
  assert.equal(passed.status, 0, passed.stdout + passed.stderr)
  assert.equal(passed.stdout.includes('claim'), false)
  // A team author's check does not read the issue's comments for a claim (#607); it still reads /pulls to flag
  // a second pull request fixing the same issue (#1325).
  assert.equal(calls.some(path => path.endsWith('/issues/42/comments')), false, calls.join(' '))
  assert.equal(calls.some(path => path.endsWith('/pulls')), true, calls.join(' '))
})

test('pr-check passes a team pull request when more than eight pull requests are open', async t => {
  for (const association of ['OWNER', 'MEMBER', 'COLLABORATOR', undefined]) {
    const team = { ...syntheticPr(), association, login: 'WenyuChiou', now: outsideNow }
    // Nine pull requests of nine agents are open ahead of this one, and a new pull request has no number yet.
    const nine = teamOpen(9)
    for (const number of [17, null]) {
      const checked = checkPr({ ...team, number, open: nine })
      assert.deepEqual(checked.problems, [], String(association))
      assert.deepEqual(checked.info.filter(line => /cap/.test(line)), association ? [] : [unknownAuthorNote], String(association))
    }
    // Three open pull requests of one agent and its lane take no slot from a fourth.
    const codex = [1, 2, 3].map(number => openPr(number, 'codex (local)'))
    assert.deepEqual(checkPr({ ...team, open: codex }).problems, [], String(association))
    // Outside pull requests do not change that, and a team release is still not taken for an outside one.
    const outside = [21, 22, 23, 24, 25].map(number => outsideOpen(number, `visitor-${number}`))
    assert.deepEqual(checkPr({ ...team, open: [...nine, ...outside] }).problems, [], String(association))
    assert.equal(checkPr({ ...team, title: 'chore(release): Agent Board 9.9.9', open: nine }).problems.some(item => item.check === 'outside' || item.check === 'cap'), false)
  }
  // In CI the owner's pull request is read from the event: twelve of the owner's are open, and no file list is read for any.
  const setup = fixture(t)
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  const calls = []
  const pulls = [...Array.from({ length: 12 }, (_, index) => pullItem(index + 1, 'OWNER', 'WenyuChiou')), ...[21, 22, 23, 24].map(number => pullItem(number, 'NONE', `visitor-${number}`))]
  globalThis.fetch = githubAnswers(calls, { labels: [], comments: [{ body: `Claim: codex, ${branch}, until 2030-01-01 00:00 UTC` }], pulls })
  const passed = await runMain(eventArgs(setup, 'OWNER', 'WenyuChiou'), apiEnv)
  assert.equal(passed.status, 0, passed.stdout + passed.stderr)
  assert.equal(calls.some(path => path.endsWith('/files')), false)
})

test('pr-check flags duplicate open issues, duplicate open pull requests and lane findings without a PR link, and accepts a PR fixing its own issue (#1257/#1259)', async t => {
  // 1. Duplicate open issue title is flagged with the existing open issue number; PRs in /issues and self are ignored.
  const openIssues = [
    { number: 88, state: 'open', title: 'fix(board): stale card badge stays visible after exit' },
    { number: 89, state: 'closed', title: 'fix(board): closed issue with same title' },
    { number: 1257, state: 'open', title: "fix(pr-check): an approval needs the full head sha, and a lane's own fresh reviewer is not refused" },
    { number: 1259, state: 'open', title: "fix(pr-check): an approval needs the full head sha, and a lane's own fresh reviewer is not refused", pull_request: { url: 'https://api.example.invalid/pulls/1259' } },
  ]
  const dupExact = duplicateIssue({ title: 'Fix(board): stale card badge stays visible after exit.', openIssues })
  assert.equal(dupExact.problems.length, 1)
  assert.equal(dupExact.problems[0].check, 'duplicate-issue')
  assert.match(dupExact.problems[0].message, /#88/)
  // Conventional prefix change still matches when descriptive body carries enough words.
  const dupPrefix = duplicateIssue({ title: 'ci(board): stale card badge stays visible after exit', openIssues })
  assert.equal(dupPrefix.problems.length, 1)
  assert.match(dupPrefix.problems[0].message, /#88/)
  // Short generic remainder after prefix is not falsely equated across distinct prefixes.
  assert.deepEqual(issueTitleKeys('fix(board): add badge'), ['fix(board): add badge'])
  // Closed issue, self-edit, and opening/checking an older issue when a later duplicate exists are not flagged, whereas editing an older issue to match a newer open one flags it (#1355).
  assert.deepEqual(duplicateIssue({ title: 'fix(board): closed issue with same title', openIssues }).problems, [])
  assert.deepEqual(duplicateIssue({ number: 88, title: 'fix(board): stale card badge stays visible after exit', openIssues }).problems, [])
  const openWithNewer = [...openIssues, { number: 200, state: 'open', title: 'fix(board): stale card badge stays visible after exit' }]
  assert.deepEqual(duplicateIssue({
    number: 88,
    action: 'opened',
    title: 'fix(board): stale card badge stays visible after exit',
    openIssues: openWithNewer,
  }).problems, [])
  const renamedOlder = duplicateIssue({
    number: 88,
    action: 'edited',
    title: 'fix(board): stale card badge stays visible after exit',
    openIssues: openWithNewer,
  })
  assert.equal(renamedOlder.problems.length, 1)
  assert.match(renamedOlder.problems[0].message, /open issue #200 already has a matching title/)
  assert.deepEqual(duplicateIssue({
    number: 1257,
    action: 'edited',
    title: 'docs(dev): clarify worktree usage',
    openIssues: [
      ...openIssues,
      { number: 1257, state: 'open', title: 'docs(dev): clarify worktree usage' },
      { number: 1259, state: 'open', pull_request: {}, title: 'docs(dev): clarify worktree usage' },
    ],
  }).problems, [])
  // Offline issue check skips duplicate lookup cleanly.
  assert.ok(checkIssue({ title: 'fix(board): new title', body: '', openIssues: null }).info.includes('duplicate-issue: skipped (offline).'))

  // 2. Duplicate open PR fixing the same issue flags only the later PR with the earlier PR's number; Part of #N steps are allowed.
  const firstPr = duplicatePr({
    number: 1213,
    createdAt: '2026-11-01T00:00:00Z',
    title: 'fix: first fix',
    body: 'Fixes #1203\nAuthor: claude, fix/1203-first',
    open: [{ number: 1240, createdAt: '2026-11-02T00:00:00Z', title: 'fix: duplicate fix', body: 'Fixes #1203\nAuthor: codex, fix/1203-second', headRef: 'fix/1203-second' }],
  })
  assert.deepEqual(firstPr.problems, [])
  const secondPr = duplicatePr({
    number: 1240,
    createdAt: '2026-11-02T00:00:00Z',
    title: 'fix: duplicate fix',
    body: 'Fixes #1203\nAuthor: codex, fix/1203-second',
    open: [{ number: 1213, createdAt: '2026-11-01T00:00:00Z', title: 'fix: first fix', body: 'Fixes #1203\nAuthor: claude, fix/1203-first', headRef: 'fix/1203-first' }],
  })
  assert.equal(secondPr.problems.length, 1)
  assert.equal(secondPr.problems[0].check, 'duplicate-pr')
  assert.match(secondPr.problems[0].message, /#1203.*#1213/)
  assert.deepEqual(duplicatePr({
    number: 1213,
    title: 'fix: first fix',
    body: 'Fixes #1203',
    open: [{ number: 1240, body: 'Fixes #1203', headRef: 'fix/1203-second' }],
  }).problems, [])
  const splitPr = duplicatePr({
    number: 1344,
    title: 'refactor: step two',
    body: 'Part of #209\nAuthor: codex, refactor/step-two',
    open: [{ number: 1338, title: 'docs: step one', body: 'Part of #209\nAuthor: claude, docs/step-one', headRef: 'docs/step-one' }],
  })
  assert.deepEqual(splitPr.problems, [])
  // Local preflight (--body-file, number: null) ignores our own branch's PR while still flagging another branch.
  assert.deepEqual(duplicatePr({
    number: null, branch: 'fix/own', title: 'fix: own', body: 'Fixes #42',
    open: [{ number: 50, body: 'Fixes #42', headRef: 'fix/own' }],
  }).problems, [])
  assert.equal(duplicatePr({
    number: null, branch: 'fix/own', title: 'fix: own', body: 'Fixes #42',
    open: [{ number: 51, body: 'Fixes #42', headRef: 'fix/other' }],
  }).problems.length, 1)

  // 3. A PR fixing its own issue (#1257 with its PR #1259 sharing the same title) is not a duplicate on either side.
  const sharedTitle = "fix(pr-check): an approval needs the full head sha, and a lane's own fresh reviewer is not refused"
  assert.deepEqual(duplicateIssue({
    number: 1257,
    title: sharedTitle,
    openIssues,
  }).problems, [])
  const ownPrBody = `Fixes #1257\nAuthor: codex, branch \`${branch}\`\n\n## What and why\nApprove full head sha.\n\n## Checks\n- [x] Run the tests - passed\n`
  const selfPr = checkPr({
    ...syntheticPr(),
    number: 1259,
    title: sharedTitle,
    body: ownPrBody,
    changelogText: '# Changelog\n\n## Unreleased\n\n- Check full head sha (#1257). Tests: `a synthetic check explains the result`.\n\n## 1.0.0\n',
    added: [{ path: 'CHANGELOG.md', line: 5, text: '- Check full head sha (#1257). Tests: `a synthetic check explains the result`.' }],
    association: 'COLLABORATOR',
    open: [{ number: 1259, title: sharedTitle, body: ownPrBody, headRef: branch }],
  })
  assert.deepEqual(selfPr.problems, [])

  // 4. A lane finding (a Finding: title) must link the PR it came from; normal reports and linked findings pass.
  const missingLink = findingLink({
    title: 'Finding: button flickers on resize',
    body: 'Found while reviewing the board resize change.\n\nPart of #209\nAuthor: antigravity, lane check\n',
  })
  assert.equal(missingLink.problems.length, 1)
  assert.equal(missingLink.problems[0].check, 'finding-link')
  assert.deepEqual(findingLink({
    title: 'Finding: button flickers on resize',
    body: 'Found in PR #1299 while reviewing the board resize change.\n\nAuthor: antigravity, lane check\n',
  }).problems, [])
  assert.deepEqual(findingLink({
    title: 'Finding: button flickers on resize',
    body: '### Pull request it came from\n\nhttps://github.com/WenyuChiou/agent-board/pull/1306\n\nAuthor: claude\n',
  }).problems, [])
  assert.deepEqual(findingLink({
    title: 'bug: window opens off screen',
    body: 'I found while using the app that the window opened off screen.\n\n### Pull request it came from\n\n_No response_\n',
  }).problems, [])
  // Team members and outside contributors filing ordinary bug reports ("review" / "Finding" in plain UI prose) pass without a source PR link.
  assert.deepEqual(findingLink({
    title: 'bug: window opens off screen',
    body: 'I found while using the app that the window opened off screen.\n\n### Agent name\n\nantigravity\n\n### Pull request it came from\n\n_No response_\n',
    association: 'OWNER',
  }).problems, [])
  assert.deepEqual(findingLink({
    title: 'bug: review button disappears',
    body: 'The review button disappears when I open the app.',
    association: 'OWNER',
  }).problems, [])
  assert.deepEqual(findingLink({
    title: 'Bug: Finding the right config path fails',
    body: 'Steps to reproduce when starting locally.',
    association: 'NONE',
  }).problems, [])
  assert.deepEqual(findingLink({
    title: 'Bug: Finding the right config path fails',
    body: 'Steps to reproduce when starting locally.',
    association: 'OWNER',
  }).problems, [])
  assert.equal(findingLink({ title: 'docs: small check', body: 'Broken link in README.', isFinding: true }).problems.length, 1)
  // Neither the form's Agent name field, an author association nor review prose makes a report a lane finding (#1348).
  assert.deepEqual(findingLink({
    title: 'fix(board): resize glitch',
    body: '### What happened, and what you expected\n\nFound while reviewing the resize change.\n\n### Agent name\n\nantigravity\n\n### Pull request it came from\n\n_No response_\n',
  }).problems, [])
  assert.deepEqual(findingLink({
    title: 'fix(board): resize glitch',
    body: 'Found during a review of the resize layout.',
    association: 'COLLABORATOR',
  }).problems, [])
  // Unrelated issue references, hex colors ("from #123456 to #abcdef", #000000) do not count as a source PR link.
  assert.equal(findingLink({
    title: 'Finding: resize glitch',
    body: 'Found during a review of the resize layout.\nAuthor: codex\nRelated roadmap: #209\nColor: #000000\n',
  }).problems.length, 1)
  assert.equal(findingLink({
    title: 'fix(board): Finding: theme glitch',
    body: 'Found during a review of the board theme.\nAuthor: codex\nThe color changes from #123456 to #abcdef.\n',
  }).problems.length, 1)
  assert.deepEqual(findingLink({
    title: 'Finding: resize glitch',
    body: '### Pull request it came from\n\n#1299\n\n### What happened, and what you expected\n\nFound during a review of the resize layout.\n',
    association: 'COLLABORATOR',
  }).problems, [])

  // 5. CLI --event for both issues (duplicate + missing finding link, plus form-shaped event) and PR (duplicate Fixes #42 for team author).
  const setup = fixture(t)
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  globalThis.fetch = async url => {
    const payload = url.pathname.endsWith('/issues') ? openIssues : []
    return { ok: true, status: 200, json: async () => payload, headers: new Headers() }
  }
  setup.put('issue-dup.json', JSON.stringify({
    repository: { full_name: 'synthetic/example' },
    issue: { number: 200, state: 'open', title: 'fix(board): stale card badge stays visible after exit', body: 'Finding: leftover badge.\nAuthor: antigravity' },
  }))
  const dupIssueRun = await runMain(['--event', join(setup.directory, 'issue-dup.json')], apiEnv)
  assert.equal(dupIssueRun.status, 1, dupIssueRun.stdout + dupIssueRun.stderr)
  assert.match(dupIssueRun.stdout, /FAIL duplicate-issue: open issue #88/)
  // A "Finding:" line in the body does not make the issue a lane finding; only its title does (#1348).
  assert.doesNotMatch(dupIssueRun.stdout, /FAIL finding-link:/)

  setup.put('issue-form.json', JSON.stringify({
    repository: { full_name: 'synthetic/example' },
    issue: {
      number: 201,
      state: 'open',
      author_association: 'NONE',
      title: 'Finding: form finding without link',
      body: '### What happened, and what you expected\n\nFound while reviewing the resize change.\n\n### Agent name\n\nantigravity\n\n### Pull request it came from\n\n_No response_\n',
    },
  }))
  const formFindingRun = await runMain(['--event', join(setup.directory, 'issue-form.json')], apiEnv)
  assert.equal(formFindingRun.status, 1, formFindingRun.stdout + formFindingRun.stderr)
  assert.match(formFindingRun.stdout, /FAIL finding-link:/)

  setup.put('issue-self.json', JSON.stringify({
    action: 'edited',
    repository: { full_name: 'synthetic/example' },
    issue: { number: 1257, state: 'open', title: sharedTitle, body: 'Found in #1259 follow-up.\nAuthor: codex' },
  }))
  const ownIssueRun = await runMain(['--event', join(setup.directory, 'issue-self.json')], apiEnv)
  assert.equal(ownIssueRun.status, 0, ownIssueRun.stdout + ownIssueRun.stderr)

  // Editing an older issue to match a newer open one flags the newer issue via --event; opened does not (#1355).
  const openWithNewerEvents = [...openIssues, { number: 200, state: 'open', title: 'fix(board): stale card badge stays visible after exit' }]
  globalThis.fetch = async url => {
    const payload = url.pathname.endsWith('/issues') ? openWithNewerEvents : []
    return { ok: true, status: 200, json: async () => payload, headers: new Headers() }
  }
  setup.put('issue-opened-older.json', JSON.stringify({
    action: 'opened',
    repository: { full_name: 'synthetic/example' },
    issue: { number: 88, state: 'open', title: 'fix(board): stale card badge stays visible after exit', body: 'Older issue.' },
  }))
  const openedOlderRun = await runMain(['--event', join(setup.directory, 'issue-opened-older.json')], apiEnv)
  assert.equal(openedOlderRun.status, 0, openedOlderRun.stdout + openedOlderRun.stderr)

  setup.put('issue-edited-older.json', JSON.stringify({
    action: 'edited',
    repository: { full_name: 'synthetic/example' },
    issue: { number: 88, state: 'open', title: 'fix(board): stale card badge stays visible after exit', body: 'Renamed older issue.' },
  }))
  const editedOlderRun = await runMain(['--event', join(setup.directory, 'issue-edited-older.json')], apiEnv)
  assert.equal(editedOlderRun.status, 1, editedOlderRun.stdout + editedOlderRun.stderr)
  assert.match(editedOlderRun.stdout, /FAIL duplicate-issue: open issue #200 already has a matching title/)

  globalThis.fetch = async url => {
    const payload = url.pathname.endsWith('/issues') ? openIssues : []
    return { ok: true, status: 200, json: async () => payload, headers: new Headers() }
  }

  // 6. --comment-issue posts a visible notice comment on a flagged issue and updates it when fixed, failing closed on write error.
  const writes = []
  globalThis.fetch = async (url, options = {}) => {
    const method = (options.method ?? 'GET').toUpperCase()
    if (method !== 'GET') {
      writes.push({ method, path: url.pathname, body: JSON.parse(options.body) })
      return { ok: true, status: 201, json: async () => ({ id: 901 }), headers: new Headers() }
    }
    const payload = url.pathname.endsWith('/issues') ? openIssues : []
    return { ok: true, status: 200, json: async () => payload, headers: new Headers() }
  }
  const commentDupRun = await runMain(['--event', join(setup.directory, 'issue-dup.json'), '--comment-issue'], apiEnv)
  assert.equal(commentDupRun.status, 1, commentDupRun.stdout + commentDupRun.stderr)
  assert.equal(writes.length, 1)
  assert.equal(writes[0].method, 'POST')
  assert.match(writes[0].path, /\/issues\/200\/comments$/)
  assert.match(writes[0].body.body, /<!-- issue-check:notice -->/)
  assert.match(writes[0].body.body, /#88/)

  writes.length = 0
  globalThis.fetch = async (url, options = {}) => {
    const method = (options.method ?? 'GET').toUpperCase()
    if (method !== 'GET') {
      writes.push({ method, path: url.pathname, body: JSON.parse(options.body) })
      return { ok: true, status: 200, json: async () => ({ id: 901 }), headers: new Headers() }
    }
    if (url.pathname.endsWith('/issues/1257/comments')) {
      return {
        ok: true,
        status: 200,
        json: async () => [{ id: 901, user: { login: 'github-actions[bot]', type: 'Bot' }, body: '<!-- issue-check:notice -->\n**issue-check** flagged' }],
        headers: new Headers(),
      }
    }
    return { ok: true, status: 200, json: async () => (url.pathname.endsWith('/issues') ? openIssues : []), headers: new Headers() }
  }
  const commentResolvedRun = await runMain(['--event', join(setup.directory, 'issue-self.json'), '--comment-issue'], apiEnv)
  assert.equal(commentResolvedRun.status, 0, commentResolvedRun.stdout + commentResolvedRun.stderr)
  assert.equal(writes.length, 1)
  assert.equal(writes[0].method, 'PATCH')
  assert.match(writes[0].path, /\/issues\/comments\/901$/)
  assert.match(writes[0].body.body, /all checks passed/)

  globalThis.fetch = async (url, options = {}) => {
    const method = (options.method ?? 'GET').toUpperCase()
    if (method !== 'GET') return { ok: false, status: 403, headers: new Headers() }
    return { ok: true, status: 200, json: async () => (url.pathname.endsWith('/issues') ? openIssues : []), headers: new Headers() }
  }
  const writeFailedRun = await runMain(['--event', join(setup.directory, 'issue-dup.json'), '--comment-issue'], apiEnv)
  assert.equal(writeFailedRun.status, 2)

  // 7. Duplicate open pull requests only fail the later pull request (#17 stays clean against #99, fails against earlier #12).
  const calls = []
  globalThis.fetch = githubAnswers(calls, {
    pulls: [{ number: 99, created_at: '2030-01-02T00:00:00Z', title: 'fix: later competing fix', body: 'Fixes #42\nAuthor: claude, fix/42-later', head: { ref: 'fix/42-later' } }],
  })
  const origPrRun = await runMain(eventArgs(setup, 'OWNER', 'WenyuChiou'), apiEnv)
  assert.equal(origPrRun.status, 0, origPrRun.stdout + origPrRun.stderr)

  calls.length = 0
  globalThis.fetch = githubAnswers(calls, {
    pulls: [{ number: 12, created_at: '2029-12-01T00:00:00Z', title: 'fix: earlier fix', body: 'Fixes #42\nAuthor: claude, fix/42-first', head: { ref: 'fix/42-first' } }],
  })
  const dupPrRun = await runMain(eventArgs(setup, 'OWNER', 'WenyuChiou'), apiEnv)
  assert.equal(dupPrRun.status, 1, dupPrRun.stdout + dupPrRun.stderr)
  assert.match(dupPrRun.stdout, /FAIL duplicate-pr: issue #42 already has an open pull request #12/)
})

test('a lane finding is recognised only by its Finding: title or --finding, and its source only by a pull request link (#1348 shape set)', () => {
  const finding = 'Finding: badge stays after exit'
  const shapes = [
    // [what, input, flagged]
    ['an owner report with the word review', { title: 'bug: review button disappears', body: 'The review button disappears when I open the app.', association: 'OWNER' }, false],
    ['a title starting Finding the (outside author)', { title: 'Bug: Finding the right config path fails', body: 'Steps to reproduce.', association: 'NONE' }, false],
    ['a title starting Finding the (owner)', { title: 'Bug: Finding the right config path fails', body: 'Steps to reproduce.', association: 'OWNER' }, false],
    ['generic review prose from a collaborator', { title: 'fix(board): resize glitch', body: 'Found during a review of the resize layout.', association: 'COLLABORATOR' }, false],
    ['an Author line with review prose and no Finding title', { title: 'fix(board): button flickers on resize', body: 'Found while reviewing the board resize change.\nAuthor: antigravity, lane check\n' }, false],
    ['the form with an agent name and no pull request', { title: 'fix(board): resize glitch', body: '### Agent name\n\nantigravity\n\n### Pull request it came from\n\n_No response_\n' }, false],
    ['the form with "no" in the pull request section', { title: 'bug: window opens off screen', body: '### Pull request it came from\n\nno\n' }, false],
    ['a colour after came from', { title: finding, body: 'Found during a PR review.\nThe colour came from #123456.\n' }, true],
    ['colours from and to', { title: finding, body: 'The color changes from #123456 to #abcdef.\n' }, true],
    ['only roadmap issue links', { title: finding, body: 'Part of #209\nRelated roadmap: #209\n' }, true],
    ['PR #N in the body', { title: finding, body: 'Found in PR #1299.\n' }, false],
    ['a pull request URL', { title: finding, body: 'Seen in https://github.com/synthetic/example/pull/1306\n' }, false],
    ['#N in the form section', { title: finding, body: '### Pull request it came from\n\n#1299\n' }, false],
    ['the issue itself in the form section', { title: finding, number: 1299, body: '### Pull request it came from\n\n#1299\n' }, true],
    ['a [finding] title after a type prefix', { title: 'fix(board): [finding] badge stays after exit', body: 'No link here.' }, true],
    ['--finding with no link', { title: 'docs: small check', body: 'Broken link in README.', isFinding: true }, true],
  ]
  for (const [what, input, flagged] of shapes) {
    const problems = findingLink(input).problems
    assert.equal(problems.length, flagged ? 1 : 0, what)
    if (flagged) assert.equal(problems[0].check, 'finding-link', what)
  }
})

test('a local preflight run with no pull request number finds its own pull request by head or branch, so only the later of two is flagged (#1348)', () => {
  const open = [
    { number: 1213, createdAt: '2026-11-01T00:00:00Z', body: 'Fixes #1203', headRef: 'fix/1203-first', headSha: 'a'.repeat(40) },
    { number: 1240, createdAt: '2026-11-02T00:00:00Z', body: 'Fixes #1203', headRef: 'fix/1203-second', headSha: 'b'.repeat(40) },
  ]
  const local = branch => ({ number: null, title: 'fix: x', body: 'Fixes #1203', branch, open })
  // The original's branch is not flagged for the later pull request.
  assert.deepEqual(duplicatePr(local('fix/1203-first')).problems, [])
  // The later one's branch is flagged, naming the original.
  const later = duplicatePr(local('fix/1203-second'))
  assert.equal(later.problems.length, 1)
  assert.match(later.problems[0].message, /#1203.*#1213/)
  // The head commit wins over a branch name another fork may reuse.
  assert.deepEqual(duplicatePr({ ...local('fix/1203-second'), head: 'a'.repeat(40) }).problems, [])
  // A branch with no pull request yet is later than every open one.
  assert.equal(duplicatePr(local('fix/1203-third')).problems.length, 2)
})

test('a reused branch name does not hide the earlier pull request, a CRLF or indented form section reads right, and a pull request in another repository is not the issue itself (#1348 round 3)', () => {
  // Two forks may both push fix/shared: a local run at the later one's head still names the earlier one.
  const open = [
    { number: 1213, createdAt: '2026-11-01T00:00:00Z', body: 'Fixes #1203', headRef: 'fix/shared', headSha: 'a'.repeat(40) },
    { number: 1240, createdAt: '2026-11-02T00:00:00Z', body: 'Fixes #1203', headRef: 'fix/shared', headSha: 'b'.repeat(40) },
  ]
  const atHead = head => duplicatePr({ number: null, title: 'fix: x', body: 'Fixes #1203', branch: 'fix/shared', head, open })
  const later = atHead('b'.repeat(40))
  assert.equal(later.problems.length, 1)
  assert.match(later.problems[0].message, /#1203.*#1213/)
  assert.deepEqual(atHead('a'.repeat(40)).problems, [])
  // Two pull requests at one commit, the later listed first: the run's branch picks its own, and a local name neither uses
  // takes the earliest, so the original is never flagged against itself (#1348 round 4).
  const shared = 'c'.repeat(40)
  const sameCommit = [
    { number: 1240, createdAt: '2026-11-02T00:00:00Z', body: 'Fixes #1203', headRef: 'fix/second', headSha: shared },
    { number: 1213, createdAt: '2026-11-01T00:00:00Z', body: 'Fixes #1203', headRef: 'fix/first', headSha: shared },
  ]
  const onBranch = branch => duplicatePr({ number: null, title: 'fix: x', body: 'Fixes #1203', branch, head: shared, open: sameCommit })
  assert.deepEqual(onBranch('fix/first').problems, [])
  assert.match(onBranch('fix/second').problems[0]?.message ?? '', /#1203.*#1213/)
  assert.deepEqual(onBranch('mywork').problems, [])
  assert.match(onBranch('mywork').info.join('\n'), /#1213, #1240 .*cannot tell/)
  // Two forks with one branch name and one commit cannot be told apart locally: the run says so, flags neither, and still
  // flags an older pull request but not a later one (#1348 round 5).
  const forks = [
    ...sameCommit.map(other => ({ ...other, headRef: 'fix/shared' })),
    { number: 1300, createdAt: '2026-11-05T00:00:00Z', body: 'Fixes #1203', headRef: 'fix/later', headSha: 'e'.repeat(40) },
    { number: 1100, createdAt: '2026-10-20T00:00:00Z', body: 'Fixes #1203', headRef: 'fix/older', headSha: 'f'.repeat(40) },
  ]
  const forkRun = duplicatePr({ number: null, title: 'fix: x', body: 'Fixes #1203', branch: 'fix/shared', head: shared, open: forks })
  assert.match(forkRun.info.join('\n'), /#1213, #1240 .*cannot tell/)
  assert.deepEqual(forkRun.problems.map(item => item.message), ['issue #1203 already has an open pull request #1100.'])
  const finding = 'Finding: badge stays after exit'
  const shapes = [
    // [what, input, flagged]
    ['a CRLF form section', { title: finding, number: 1400, body: '### Pull request it came from\r\n\r\n#1299\r\n' }, false],
    ['an indented next heading is not the answer', { title: finding, number: 1400, body: '### Pull request it came from\n\n  ### Notes about #1299\n' }, true],
    ['a pull request with the same number in another repository', { title: finding, number: 1299, repo: 'synthetic/board', body: 'Seen in https://github.com/synthetic/other/pull/1299\n' }, false],
    ['the issue itself by its own repository URL', { title: finding, number: 1299, repo: 'synthetic/board', body: 'Seen in https://github.com/synthetic/board/pull/1299\n' }, true],
  ]
  for (const [what, input, flagged] of shapes) {
    const problems = findingLink(input).problems
    assert.equal(problems.length, flagged ? 1 : 0, what)
    if (flagged) assert.equal(problems[0].check, 'finding-link', what)
  }
})

const riskBody = line => `Fixes #1\nAuthor: codex, fix/x\nTier: risk\n${line === undefined ? '' : `${line}\n`}`

test('pr-check wants one Tier line, and the risk tier for a change to a path risk-paths.md lists (#1531)', () => {
  const listed = riskPathsOf('# Risk-tier paths\r\n\r\nThe large shared file `hooks/serve.ts` is not listed.\r\n\r\n- `hooks/connect.ts`\r\n* `.claude-plugin/`\r\n- `SECURITY.md` and more\r\n')
  assert.deepEqual(listed, ['hooks/connect.ts', '.claude-plugin/'])
  const run = (lines, extra = {}) => tier({ body: `Fixes #1\nAuthor: codex, fix/x\n${lines}\n`, title: 'fix(x): y', number: TIER_FROM + 1, paths: ['hooks/a.ts'], riskPaths: listed, ...extra })
  const only = (checked, pattern) => {
    assert.deepEqual(checked.problems.map(item => item.check), ['tier'])
    assert.match(checked.problems[0].message, pattern)
  }
  only(run(''), /no `Tier:` line/)
  only(run('<!--\nTier: normal\n-->'), /no `Tier:` line/)
  only(run('Tier: <risk, normal or light: the highest any change reaches>'), /template's placeholder/)
  only(run('Tier: normal\nTier: risk'), /2 `Tier:` lines/)
  // An empty line or the placeholder counts as a line too, so a second one cannot hide behind it.
  only(run('Tier:\nTier: normal'), /2 `Tier:` lines/)
  only(run('Tier: <risk, normal or light: the highest any change reaches>\nTier: light'), /2 `Tier:` lines/)
  only(run('Tier:'), /`Tier:` line names no tier/)
  // A line with a lone \r or a Unicode line separator in it still counts, and still reads as its tier.
  only(run('Tier: risk note\nTier: normal'), /2 `Tier:` lines/)
  only(run('Tier: risk\rnote\nTier: normal'), /2 `Tier:` lines/)
  assert.deepEqual(run('Tier: risk note', { paths: ['hooks/connect.ts'] }).problems, [])
  assert.deepEqual(surface({ body: 'Fixes #1\nTier: risk note\n', number: TIER_FROM + 1 }).problems.map(item => item.check), ['surface'])
  only(run('Tier: medium'), /"medium", which is not a tier/)
  // The value is read as the surface, cases and round checks read it: two backticks are not a tier they see.
  only(run('Tier: ``risk``'), /"``risk``", which is not a tier/)
  const doubled = checkPr({ ...syntheticPr(), number: TIER_FROM + 1, body: `${body}Tier: \`\`risk\`\`\n` })
  assert.ok(doubled.problems.some(item => item.check === 'tier' && /which is not a tier/.test(item.message)))
  assert.deepEqual(run('Tier: `normal`').problems, [])
  assert.deepEqual(run('Tier: light').problems, [])
  // A listed file, a file under a listed folder; the risk tier on either passes.
  only(run('Tier: normal', { paths: ['hooks/a.ts', 'hooks/connect.ts'] }), /`Tier: normal`, but the pull request changes `hooks\/connect\.ts`, which docs\/dev\/risk-paths\.md lists/)
  only(run('Tier: light', { paths: ['.claude-plugin/plugin.json'] }), /`Tier: light`, but the pull request changes `\.claude-plugin\/plugin\.json`/)
  assert.match(run('Tier: normal', { paths: ['hooks/connect.ts', '.claude-plugin/a', '.claude-plugin/b', '.claude-plugin/c'] }).problems[0].message, /and 1 more/)
  assert.deepEqual(run('Tier: risk', { paths: ['hooks/connect.ts'] }).problems, [])
  // Unread at the base: a note, never a pass in silence; not given (a caller with no list): nothing.
  assert.deepEqual(run('Tier: normal', { paths: ['hooks/connect.ts'], riskPaths: null }).problems, [])
  assert.match(run('Tier: normal', { paths: ['hooks/connect.ts'], riskPaths: null }).info.join('\n'), /could not be read at the base/)
  assert.match(run('Tier: risk', { paths: ['hooks/connect.ts'], riskPaths: null }).info.join('\n'), /could not be read at the base/)
  assert.deepEqual(run('Tier: normal', { paths: ['hooks/connect.ts'], riskPaths: undefined }), { problems: [], info: [] })
  // A release, and a pull request from before the rule, are not checked.
  assert.deepEqual(run('', { title: 'chore(release): 1.2.3' }).problems, [])
  assert.deepEqual(run('Tier: light', { number: TIER_FROM, paths: ['hooks/connect.ts'] }).problems, [])
  // A local run gets a note for a missing line; a wrong tier still fails locally.
  const noted = run('', { number: null })
  assert.deepEqual(noted.problems, [])
  assert.match(noted.info.join('\n'), /tier: the body has no `Tier:` line\. The PR check fails a pull request without one/)
  only(run('Tier: normal', { number: null, paths: ['hooks/connect.ts'] }), /`Tier: normal`, but/)
})

test('pr-check reads risk-paths.md as the base lists it and counts a moved file by its old path too (#1531)', async t => {
  const setup = fixture(t)
  const commit = message => {
    setup.git('add', '-A')
    setup.git('-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message)
    return setup.git('rev-parse', 'HEAD')
  }
  setup.git('switch', '-q', 'main')
  setup.put('docs/dev/risk-paths.md', '# Risk-tier paths\n\n- `hooks/listed.ts`\n')
  setup.put('hooks/listed.ts', 'export const listed = true\n')
  const base = commit('test: synthetic risk list')
  setup.git('switch', '-q', '-c', 'fix/synthetic-tier')
  // The branch moves the listed file and takes it off its own copy of the list.
  setup.git('mv', 'hooks/listed.ts', 'hooks/moved.ts')
  setup.put('docs/dev/risk-paths.md', '# Risk-tier paths\n\n- `hooks/other.ts`\n')
  commit('fix: synthetic move')
  const runWith = async line => {
    setup.put('body.txt', `Fixes #42\nAuthor: Codex (local), branch \`fix/synthetic-tier\`\n${line}\n\n## What and why\nChecks a synthetic change.\n\n## Checks\n- [x] Run the tests - passed\n`)
    return runMain(['--body-file', join(setup.directory, 'body.txt'), '--title', 'fix: synthetic check', '--base', base, '--repo-dir', setup.directory, '--offline', '--no-bundle'])
  }
  const normal = await runWith('Tier: normal')
  assert.match(normal.stdout, /FAIL tier: `Tier: normal`, but the pull request changes `hooks\/listed\.ts`, which docs\/dev\/risk-paths\.md lists/, normal.stdout)
  assert.doesNotMatch((await runWith('Tier: risk\nSurface: data')).stdout, /FAIL tier/)
})
const surfaceRun = (line, extra = {}) => surface({ body: riskBody(line), title: 'fix(x): y', number: SURFACE_FROM + 1, ...extra })

test('pr-check limits the changed lines of a pull request by its tier, unless the body says why it cannot be split (#1545)', () => {
  const lines = (count, path = 'scripts/x.mjs') => [{ path, added: count, deleted: 0 }]
  const risk = 'Tier: risk\nSurface: delivery'
  const run = (body, numstat, extra = {}) => size({ body, numstat, number: SIZE_FROM + 1, ...extra })
  assert.equal(run(risk, lines(SIZE_RISK)).problems.length, 0)
  assert.match(run(risk, lines(SIZE_RISK + 1)).problems[0]?.message ?? '', /401 changed lines .* more than 400, the limit on the risk tier/)
  // A reason on the Surface line, or a Size line, lets it through; the template's placeholder does not.
  assert.equal(run('Tier: risk\nSurface: delivery, cannot split: one migration', lines(SIZE_RISK + 1)).problems.length, 0)
  assert.equal(run(`${risk}\nSize: cannot split: the schema and its reader change together`, lines(SIZE_RISK + 1)).problems.length, 0)
  assert.equal(run(`${risk}\nSize: cannot split: <reason>`, lines(SIZE_RISK + 1)).problems.length, 1)
  // The placeholder twice, or the clause twice, is still no reason.
  assert.equal(run(`${risk}\nSurface: delivery, cannot split: <reason>, cannot split: <reason>`, lines(SIZE_RISK + 1)).problems.length, 1)
  assert.equal(run(`${risk}\nSize: cannot split: <reason> <reason>`, lines(SIZE_RISK + 1)).problems.length, 1)
  // Formatting around the placeholder is still no reason; a reason has a letter or a digit, in any language.
  assert.equal(run(`${risk}\nSurface: delivery, cannot split: \`<reason>\``, lines(SIZE_RISK + 1)).problems.length, 1)
  assert.equal(run(`${risk}\nSize: cannot split: **<reason>**`, lines(SIZE_RISK + 1)).problems.length, 1)
  assert.equal(run(`${risk}\nSize: cannot split: 同一個遷移`, lines(SIZE_RISK + 1)).problems.length, 0)
  // Real entities in visible prose count, while entity-encoded placeholders, unknown/invisible entities, HTML tags and
  // empty Markdown links/images remain hidden/empty in both size and surface; a leading unclosed `<` still counts (#1556).
  assert.equal(run(`${risk}\nSize: cannot split: one migration &amp; its reader`, lines(SIZE_RISK + 1)).problems.length, 0)
  let nestedPlaceholder = '<reason>'
  for (let i = 0; i < 8; i++) nestedPlaceholder = nestedPlaceholder.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const hiddenSplitTexts = [
    '&#8203;',
    '&lt;reason&gt;',
    '&amp;lt;reason&amp;gt;',
    '&#60;reason&#x3E;',
    '&ZeroWidthSpace;',
    '&constructor;',
    '\u3164',
    '<placeholder<reason>>',
    '<span title="&gt;hidden"></span>',
    '<span title=">hidden"></span>',
    '<span title=a"b></span>',
    '<span title=a\'b></span>',
    '<span title="a"b"></span>',
    '[](<3>)',
    '![](<3>)',
    '[](<&#51;(((x)))>)',
    '[](<a)b>)',
    '[](https://example.com "a)b")',
    "[](https://example.com 'a)b')",
    '[](https://example.com/a\\)b)',
    "[](https://example.com/a'b(c'd)e)",
    '[]( "hidden words")',
    '[]( (foo)bar)',
    '[]( (hidden words))',
    '[][ref]',
    '![][ref]',
    nestedPlaceholder,
  ]
  for (const hidden of hiddenSplitTexts) {
    assert.equal(run(`${risk}\nSize: cannot split: ${hidden}`, lines(SIZE_RISK + 1)).problems.length, 1, hidden)
    assert.equal(run(`Tier: risk\nSurface: delivery + data, cannot split: ${hidden}`, lines(SIZE_RISK + 1)).problems.length, 1, hidden)
  }
  assert.equal(run(`${risk}\nSize: cannot split: <- the schema and its reader change together`, lines(SIZE_RISK + 1)).problems.length, 0)
  // The template's own lines are not a reason, and neither is one inside a code fence or an HTML comment.
  const template = readFileSync(new URL('../.github/pull_request_template.md', import.meta.url), 'utf8')
  assert.equal(run(template, lines(SIZE_NORMAL + 1)).problems.length, 1)
  assert.equal(run(template.replace(/^Tier:.*$/m, 'Tier: risk'), lines(SIZE_RISK + 1)).problems.length, 1)
  assert.equal(run([risk, '```', 'Size: cannot split: shown as an example', '```'].join('\n'), lines(SIZE_RISK + 1)).problems.length, 1)
  assert.equal(run(`${risk}\n<!-- Size: cannot split: a hidden reason -->`, lines(SIZE_RISK + 1)).problems.length, 1)
  // Tests, generated files and string tables do not count.
  assert.equal(run(risk, [...lines(SIZE_RISK), ...lines(500, 'tests/x.test.mjs'), ...lines(500, 'hooks/released.ts'), ...lines(500, 'hooks/strings-en.ts')]).problems.length, 0)
  // The normal tier: a note above 400, a failure above 800; a body with no tier is read as normal.
  const normal = run('Tier: normal', lines(SIZE_RISK + 1))
  assert.equal(normal.problems.length, 0)
  assert.match(normal.info.join('\n'), /size note: 401 changed lines/)
  assert.match(run('Tier: normal', lines(SIZE_NORMAL + 1)).problems[0]?.message ?? '', /more than 800, the limit on the normal tier/)
  assert.equal(run('', lines(SIZE_NORMAL + 1)).problems.length, 1)
  // The light tier, a release, a pull request from before the rule, and a run with no line counts have no limit.
  assert.equal(run('Tier: light', lines(5000)).problems.length, 0)
  assert.equal(run(risk, lines(5000), { title: 'chore(release): agent-board 0.25.0' }).problems.length, 0)
  assert.equal(run(risk, lines(5000), { number: SIZE_FROM }).problems.length, 0)
  assert.equal(run(risk, undefined).problems.length, 0)
})

test('pr-check fails a risk pull request with no Surface line, an unknown value, or two values without cannot split', () => {
  const missing = surfaceRun()
  assert.equal(missing.problems.length, 1)
  assert.equal(missing.problems[0].check, 'surface')
  assert.match(missing.problems[0].message, /no `Surface:` line/)
  assert.match(missing.problems[0].fix, /Surface: delivery/)
  assert.match(surfaceRun('Surface: speed').problems[0].message, /"speed", which is not a surface/)
  assert.match(surfaceRun('Surface: delivery + data').problems[0].message, /2 surfaces without a reason/)
  assert.deepEqual(surfaceRun('Surface: `wording`').problems, [])
  assert.deepEqual(surfaceRun('Surface: launch').problems, [])
  assert.deepEqual(surfaceRun('Surface: none').problems, [])
  assert.equal(surfaceRun('Surface: none + delivery').problems.length, 1)
  assert.match(surfaceRun('Surface: none', { paths: ['CONTRIBUTING.md'] }).problems[0].message, /not `rules-text`/)
  assert.deepEqual(surfaceRun('<!--\nSurface: data\n-->').problems.map(item => item.check), ['surface'])
  // A local --body-file run has no number and is checked as a new pull request.
  assert.equal(surfaceRun(undefined, { number: null }).problems.length, 1)
})

test('pr-check fails a rules or security file unless the Surface is rules-text', () => {
  for (const path of ['SECURITY.md', 'AGENTS.md', 'CONTRIBUTING.md', 'docs/dev/RULES.md']) {
    assert.match(surfaceRun('Surface: wording', { paths: [path, 'hooks/x.ts'] }).problems[0]?.message ?? '', /rules or security file/, path)
  }
  assert.deepEqual(surfaceRun('Surface: rules-text', { paths: ['AGENTS.md'] }).problems, [])
})

test('pr-check notes more than 300 changed lines, not counting tests, generated files or string tables', () => {
  const big = [{ path: 'hooks/a.ts', added: 200, deleted: 101 }]
  assert.match(surfaceRun('Surface: data', { numstat: big }).info.join('\n'), /301 changed lines/)
  const uncounted = [{ path: 'hooks/a.ts', added: 300, deleted: 0 }, { path: 'tests/a.test.mjs', added: 900, deleted: 0 }, { path: 'hooks/strings-en.ts', added: 900, deleted: 0 }, { path: 'hooks/i18n.ts', added: 900, deleted: 0 }, { path: 'hooks/board-script.ts', added: 900, deleted: 0 }]
  assert.deepEqual(surfaceRun('Surface: data', { numstat: uncounted }).info, [])
  assert.deepEqual(surfaceRun('Surface: data', { numstat: big }).problems, [])
})

test('pr-check notes a delivery change that touches setup files and a setup-writes change that touches delivery files', () => {
  assert.match(surfaceRun('Surface: delivery', { paths: ['hooks/connect.ts'] }).info.join('\n'), /setup files/)
  assert.match(surfaceRun('Surface: setup-writes', { paths: ['hooks/receivers/x.ts'] }).info.join('\n'), /message delivery files/)
  assert.deepEqual(surfaceRun('Surface: delivery', { paths: ['scripts/codex-local.ts'] }).info, [])
  assert.deepEqual(surfaceRun('Surface: setup-writes', { paths: ['scripts/codex-local.ts'] }).info, [])
})

test('pr-check accepts two surfaces with cannot split and says it waits for an answer', () => {
  const checked = surfaceRun('Surface: delivery + setup-writes, cannot split: main breaks between steps', { paths: ['hooks/connect.ts', 'hooks/messaging.ts'] })
  assert.deepEqual(checked.problems, [])
  assert.match(checked.info.join('\n'), /cannot split: main breaks between steps" waits for the maintainer's or the owner's answer before the first review/)
  for (const empty of [
    'Surface: delivery + data, cannot split:',
    'Surface: delivery + data, cannot split:   ',
    'Surface: delivery + data, cannot split: <reason>',
    'Surface: delivery + data, cannot split: <reason>, cannot split: <reason>',
    'Surface: delivery + data, cannot split: `<reason>`',
    'Surface: delivery + data, cannot split: &#8203;',
    'Surface: delivery + data, cannot split: &lt;reason&gt;',
    'Surface: delivery + data, cannot split: &amp;lt;reason&amp;gt;',
    'Surface: delivery + data, cannot split: &#60;reason&#x3E;',
    'Surface: delivery + data, cannot split: &ZeroWidthSpace;',
    'Surface: delivery + data, cannot split: &constructor;',
    'Surface: delivery + data, cannot split: \u3164',
    'Surface: delivery + data, cannot split: <placeholder<reason>>',
    'Surface: delivery + data, cannot split: <span title="&gt;hidden"></span>',
    'Surface: delivery + data, cannot split: <span title=">hidden"></span>',
    'Surface: delivery + data, cannot split: <span title=a"b></span>',
    "Surface: delivery + data, cannot split: <span title=a'b></span>",
    'Surface: delivery + data, cannot split: <span title="a"b"></span>',
    'Surface: delivery + data, cannot split: [](<3>)',
    'Surface: delivery + data, cannot split: ![](<3>)',
    'Surface: delivery + data, cannot split: [](<&#51;(((x)))>)',
    'Surface: delivery + data, cannot split: [](<a)b>)',
    'Surface: delivery + data, cannot split: [](https://example.com "a)b")',
    "Surface: delivery + data, cannot split: [](https://example.com 'a)b')",
    'Surface: delivery + data, cannot split: [](https://example.com/a\\)b)',
    "Surface: delivery + data, cannot split: [](https://example.com/a'b(c'd)e)",
    'Surface: delivery + data, cannot split: []( "hidden words")',
    'Surface: delivery + data, cannot split: []( (foo)bar)',
    'Surface: delivery + data, cannot split: []( (hidden words))',
    'Surface: delivery + data, cannot split: [][ref]',
    'Surface: delivery + data, cannot split: ![][ref]',
  ]) {
    assert.match(surfaceRun(empty).problems[0]?.message ?? '', /`cannot split:` with no reason/, empty)
  }
  assert.deepEqual(surfaceRun('Surface: delivery + data, cannot split: one migration &amp; its reader').problems, [])
  // A filled reason may start with `<`; only the template's own `<reason>` is a placeholder.
  assert.deepEqual(surfaceRun('Surface: delivery + data, cannot split: <30 seconds of a broken main still blocks a release').problems, [])
  // The exception covers two surfaces, not three.
  assert.match(surfaceRun('Surface: delivery + data + launch, cannot split: main breaks between steps').problems[0]?.message ?? '', /3 surfaces; `cannot split:` covers two at most/)
})

test('pr-check reads one Surface line outside code fences and skips the template placeholder', () => {
  assert.match(surfaceRun('Surface: none\nSurface: delivery').problems[0]?.message ?? '', /2 `Surface:` lines/)
  assert.equal(surfaceRun('Surface: data\nSurface: data').problems.length, 1)
  const example = '```\nSurface: delivery\n```\nSurface: rules-text'
  assert.deepEqual(surfaceRun(example, { paths: ['CONTRIBUTING.md'] }).problems, [])
  assert.deepEqual(surfaceRun('~~~md\nSurface: data\n```\nSurface: wording\n~~~\nSurface: launch').problems, [])
  assert.match(surfaceRun('```\nSurface: delivery\n```').problems[0]?.message ?? '', /no `Surface:` line/)
  const placeholder = 'Surface: <risk tier only: one of delivery, setup-writes, data, wording, launch or rules-text>'
  assert.match(surfaceRun(placeholder).problems[0]?.message ?? '', /template's placeholder/)
  assert.deepEqual(surfaceRun(`${placeholder}\nSurface: data`).problems, [])
  // A longer fence holds shorter fence lines; only a fence of the same character at least as long closes it.
  const nested = 'Surface: rules-text\n````md\n```\nSurface: delivery\n```\n````'
  assert.deepEqual(surfaceRun(nested, { paths: ['CONTRIBUTING.md'] }).problems, [])
  // A comment marker inside a fence is text, and so is a fence marker inside a comment.
  assert.deepEqual(surfaceRun('```html\n<!-- not closed\n```\nSurface: data').problems, [])
  assert.deepEqual(surfaceRun('<!--\n```\n-->\nSurface: data').problems, [])
  assert.deepEqual(surfaceRun('<!-- note --> \nSurface: data <!-- why -->').problems, [])
  // A comment marker inside a code span on one line is text too.
  assert.deepEqual(surfaceRun('Note: `<!--` opens a comment, and ``a ` <!-- b`` too.\nSurface: data').problems, [])
  assert.deepEqual(surfaceRun('A lone ` tick, then <!-- a comment -->\nSurface: data').problems, [])
  // The tier is read as a reader sees it, so a comment marker in a fenced example does not hide `Tier: risk` from this check.
  const hidden = surface({ body: 'Fixes #1\nAuthor: codex, fix/x\n```\n<!--\n```\nTier: risk\nSurface: speed\n', title: 'fix(x): y', number: SURFACE_FROM + 1 })
  assert.match(hidden.problems[0]?.message ?? '', /"speed", which is not a surface/)
})

test('pr-check reads the tier when a comment marker sits inside a code fence or a code span (#1492)', () => {
  // The issue's example: a fenced example holding the marker before `Tier: risk` made tierOf() return null.
  assert.equal(tierOf('```\n<!--\n```\nTier: risk\n'), 'risk')
  assert.equal(tierOf('Note: `<!--` opens a comment.\nTier: risk\n'), 'risk')
  // An example `Tier:` line inside a fence is not a line.
  assert.equal(tierOf('```\nTier: risk\n```\n'), null)
  assert.equal(tierOf('```\nTier: risk\n```\nTier: light\n'), 'light')
})

test('pr-check reads the issue line and its closing keywords when a comment marker sits inside a code fence or a code span (#1492)', () => {
  // A fenced example holding the marker before `Fixes #42` hid the line.
  assert.equal(issueLine('```\n<!--\n```\nFixes #42\n', 'fix: example').issue, 42)
  // A code span holding the marker before a closing keyword hid the keyword: a prose line ends the issue list
  // either way, so the span case is read through the closing-keyword scan.
  assert.equal(issueLine('Fixes #42\nNote: `<!--` opens a comment.\nCloses #43\n', 'fix: example').problems.length, 1)
  // An example `Fixes` line inside a fence is not a line.
  assert.equal(issueLine('```\nFixes #42\n```\n', 'fix: example').problems.length, 1)
})

test('pr-check still finds a duplicate pull request when its Fixes line follows a comment marker in a fence (#1492)', () => {
  const other = body => ({ number: 1213, createdAt: '2026-11-01T00:00:00Z', title: 'fix: first fix', body, headRef: 'fix/1203-first' })
  const second = open => duplicatePr({
    number: 1240,
    createdAt: '2026-11-02T00:00:00Z',
    title: 'fix: duplicate fix',
    body: 'Fixes #1203\nAuthor: codex, fix/1203-second',
    open,
  })
  // A code span holding the marker on a prose line ends the leading run either way, so only the fence case is read
  // here; the span case is covered by the issueLine closing-keyword test.
  assert.equal(second([other('```\n<!--\n```\nFixes #1203\nAuthor: claude, fix/1203-first')]).problems.length, 1)
})

test('pr-check reads the Author line when a comment marker sits inside a code fence or a code span (#1492)', () => {
  assert.equal(authorLine('```\n<!--\n```\nAuthor: codex, fix/synthetic-check\n', branch).agent, 'codex')
  assert.equal(authorLine('```\n<!--\n```\nAuthor: codex, fix/synthetic-check\n', branch).problems.length, 0)
  assert.equal(authorLine('Note: `<!--` opens a comment.\nAuthor: codex, fix/synthetic-check\n', branch).agent, 'codex')
  assert.equal(authorLine('Note: `<!--` opens a comment.\nAuthor: codex, fix/synthetic-check\n', branch).problems.length, 0)
  assert.equal(authorKey('```\n<!--\n```\nAuthor: `Codex (Phase1)`, branch `fix/x`'), 'codex (phase1)')
  assert.equal(authorKey('Note: `<!--` opens a comment.\nAuthor: `Codex (Phase1)`, branch `fix/x`'), 'codex (phase1)')
})

test('pr-check reads the template sections and checklist when a comment marker sits inside a code fence or a code span (#1492)', () => {
  const done = '## What and why\nDone\n'
  const checks = '## Checks\n- [x] Run the tests - passed\n'
  // A fenced example holding the marker before `## Checks` hid the section (#1491).
  assert.deepEqual(sections(done + '```\n<!--\n```\n' + checks, template).problems, [])
  assert.deepEqual(sections(done + 'Note: `<!--` opens a comment.\n' + checks, template).problems, [])
  // The checklist item is still read when the marker comes first: an exact template checkbox with no result is flagged.
  const exact = '## Checks\n- [x] Run the tests\n'
  const flagged = body => sections(body, template).problems.map(item => item.message).join('\n')
  assert.match(flagged(done + '```\n<!--\n```\n' + exact), /template checkbox has no result/)
  assert.match(flagged(done + 'Note: `<!--` opens a comment.\n' + exact), /template checkbox has no result/)
})

test('pr-check counts a fenced block as a section answer (#1492)', () => {
  // A section whose whole answer is a fenced block (pasted preflight output) is not empty:
  // merged PR #1459's Checks section is exactly this. The first head of this fix dropped fenced
  // content from the answer, so this test fails there; it passes on the base, which kept it.
  const done = '## What and why\nDone\n'
  const checks = '## Checks\n```\nPASS the branch contains the base.\n```\n'
  assert.deepEqual(sections(done + checks, template).problems, [])
  // An empty fence is still no answer.
  assert.match(sections(done + '## Checks\n```\n```\n', template).problems.map(item => item.message).join('\n'), /"Checks" section is missing or empty/)
})

test('pr-check finds the source pull request link when a comment marker sits inside a code fence or a code span (#1492)', () => {
  const finding = body => findingLink({ title: 'Finding: button flickers on resize', body })
  assert.deepEqual(finding('Found while reviewing.\n\n```\n<!-- example\n```\nFound in PR #1299.\n').problems, [])
  assert.deepEqual(finding('Found while reviewing. `<!--` is a marker.\nFound in PR #1299.\n').problems, [])
})

test('pr-check leaves the Surface line to risk pull requests above SURFACE_FROM that are not releases', () => {
  assert.deepEqual(surface({ body: 'Fixes #1\nTier: normal\n', title: 'fix(x): y', number: SURFACE_FROM + 1 }).problems, [])
  assert.deepEqual(surfaceRun(undefined, { number: SURFACE_FROM }).problems, [])
  assert.equal(surfaceRun(undefined, { number: SURFACE_FROM + 1 }).problems.length, 1)
  assert.deepEqual(surfaceRun(undefined, { title: 'chore(release): Agent Board 1.0.0' }).problems, [])
  assert.equal(checkPr({ ...syntheticPr(), number: SURFACE_FROM + 1, body: `${body}Tier: risk\n` }).problems.filter(item => item.check === 'surface').length, 1)
})

const caseTableText = (...rows) => `## Cases\n\n| State | Event | Expected result | Test |\n|---|---|---|---|\n${rows.join('\n')}\n`
const caseRow = (test = 'receiver keeps the turn') => `| attached | leave refused | stays attached | ${test} |`
const casesRun = (text, extra = {}) => cases({ body: `Fixes #1\nAuthor: codex, fix/x\nTier: risk\nSurface: ${extra.surface ?? 'delivery'}\n${text ?? ''}`, title: 'fix(x): y', number: CASES_FROM + 1, ...extra })

test('pr-check asks a risk-tier pull request on delivery, setup-writes, data or launch for a Cases line', () => {
  for (const surfaceName of ['delivery', 'setup-writes', 'data', 'launch']) {
    const missing = casesRun(undefined, { surface: surfaceName })
    assert.equal(missing.problems.length, 1, surfaceName)
    assert.equal(missing.problems[0].check, 'cases')
    assert.match(missing.problems[0].message, new RegExp(`on ${surfaceName} has no \`Cases:\` line`))
    assert.match(missing.problems[0].fix, /CONTRIBUTING\.md rule 2/)
  }
  assert.match(casesRun('Cases: <n> rows or none, <reason>').problems[0].message, /placeholder is still there/)
  assert.match(casesRun('Cases: none, x\nCases: none, y').problems[0].message, /2 `Cases:` lines/)
  for (const other of ['wording', 'rules-text', 'none']) assert.deepEqual(casesRun(undefined, { surface: other }).problems, [], other)
  assert.deepEqual(casesRun(undefined, { number: CASES_FROM }).problems, [])
  assert.deepEqual(casesRun(undefined, { title: 'chore(release): Agent Board 1.0.0' }).problems, [])
  assert.deepEqual(cases({ body: 'Fixes #1\nTier: normal\nSurface: delivery\n', title: 'fix(x): y', number: CASES_FROM + 1 }).problems, [])
  assert.equal(casesRun(undefined, { number: null }).problems.length, 1)
  assert.equal(checkPr({ ...syntheticPr(), number: CASES_FROM + 1, body: `${body}Tier: risk\nSurface: data\n` }).problems.filter(item => item.check === 'cases').length, 1)
})

test('pr-check accepts Cases: none with a reason and refuses it without one', () => {
  assert.deepEqual(casesRun('Cases: none, one event in one state').problems, [])
  assert.deepEqual(casesRun('Cases: `none`, one event in one state').problems, [])
  for (const empty of ['Cases: none', 'Cases: none,', 'Cases: none, <reason>']) {
    assert.match(casesRun(empty).problems[0]?.message ?? '', /says `none` with no reason/, empty)
  }
  assert.match(casesRun('Cases: several').problems[0]?.message ?? '', /neither "<n> rows" nor "none/)
  // An example in a fence or a comment is not a line.
  assert.match(casesRun('```\nCases: none, why\n```').problems[0]?.message ?? '', /has no `Cases:` line/)
  assert.match(casesRun('<!--\nCases: none, why\n-->').problems[0]?.message ?? '', /has no `Cases:` line/)
})

test('pr-check wants a ## Cases table when the Cases line names rows', () => {
  const noTable = /names a table, but the body has no "## Cases" table/
  const notInForm = /table is not in the form pr-check reads: its header is not/
  assert.match(casesRun('Cases: 2 rows').problems[0]?.message ?? '', noTable)
  assert.match(casesRun('Cases: 2 rows\n## Cases\n\n| State | Event | Expected result | Test |\n|---|---|---|---|\n').problems[0]?.message ?? '', noTable)
  assert.match(casesRun(`Cases: 1 rows\n${caseTableText(caseRow()).replace('Event', 'When')}`).problems[0]?.message ?? '', notInForm)
  assert.match(casesRun(`Cases: 1 rows\n\`\`\`\n${caseTableText(caseRow())}\`\`\`\n`).problems[0]?.message ?? '', noTable)
  const full = casesRun(`Cases: 2 rows\n${caseTableText(caseRow(), caseRow('second test'))}`)
  assert.deepEqual(full.problems, [])
  assert.deepEqual(full.info, ['cases: 2 rows.'])
  // The line goes above the table: below it fails, and inside the section above the rows passes (codex_395).
  const below = casesRun(`${caseTableText(caseRow())}\nCases: 1 rows\n`)
  assert.equal(below.problems.length, 1)
  assert.match(below.problems[0].message, /`Cases:` line is below the case table/)
  assert.deepEqual(casesRun(caseTableText(caseRow()).replace('## Cases\n\n', '## Cases\n\nCases: 1 rows\n\n')).problems, [])
  // A count that differs from the table is a problem.
  const off = casesRun(`Cases: 3 rows\n${caseTableText(caseRow(), caseRow())}`)
  assert.equal(off.problems.length, 1)
  assert.match(off.problems[0].message, /says 3 rows; the table has 2/)
  assert.match(off.problems[0].fix, /Cases: 2 rows/)
})

test('pr-check reads the Cases line once, so every form it accepts is held to its place above the table', () => {
  // The place is read from the same line the count is read from, so no form the parser accepts passes below the table
  // (Fable 5.2 on #1514, after codex_395 and codex_396).
  const table = caseTableText(caseRow())
  const forms = ['Cases: 1 rows', 'Cases: `1 rows`', 'Cases: ``1 rows``', 'Cases: ```1 rows', 'cases: 1 rows', 'Cases: 1 rows', 'Cases:\f1 rows', '<!-- a -->Cases: 1 rows']
  for (const form of forms) {
    assert.deepEqual(casesRun(`${form}\n${table}`).problems, [], `above: ${form}`)
    assert.deepEqual(casesRun(table.replace('## Cases\n\n', `## Cases\n\n${form}\n\n`)).problems, [], `inside, above the rows: ${form}`)
    const below = casesRun(`${table}\n${form}\n`).problems
    assert.equal(below.length, 1, `below: ${form}`)
    assert.match(below[0].message, /below the case table/, `below: ${form}`)
  }
  // The template's placeholder above and the real line below is still below.
  const placeholder = casesRun(`Cases: <n> rows or none, <reason>\n${table}\nCases: 1 rows\n`).problems
  assert.equal(placeholder.length, 1)
  assert.match(placeholder[0].message, /below the case table/)
  // Shapes the rules do not name stay unread, above and below the table, so they cannot drift without a test failing.
  for (const shape of ['  Cases: 1 rows', '- Cases: 1 rows', '> Cases: 1 rows']) {
    assert.match(casesRun(`${shape}\n${table}`).problems[0]?.message ?? '', /has no `Cases:` line/, `above: ${shape}`)
    assert.match(casesRun(`${table}\n${shape}\n`).problems[0]?.message ?? '', /has no `Cases:` line/, `below: ${shape}`)
  }
})

// The one form of the case table pr-check reads (#1503); every other shape fails with the form in its fix.
const formFix = /header line "\| State \| Event \| Expected result \| Test \|", the line "\|---\|---\|---\|---\|"/
const offForm = (text, reason) => {
  const checked = casesRun(text)
  assert.equal(checked.problems.length, 1, JSON.stringify(checked))
  assert.match(checked.problems[0].message, /^the "## Cases" table is not in the form pr-check reads: /)
  assert.match(checked.problems[0].message, reason)
  assert.match(checked.problems[0].fix, formFix)
  assert.deepEqual(checked.info, [])
}

test('pr-check reads the template form of the case table: header in any letter case, colons in the rule, prose around it', () => {
  const table = '## Cases\n\nThe cases, from the issue:\n\n| STATE | event | Expected Result | test |\n| :--- | :---: | ---: | --- |\n| attached | leave refused | stays attached | keeps the turn |\n| idle | send | starts a turn | starts it |\n'
  assert.deepEqual(casesRun(`Cases: 2 rows\n${table}`).problems, [])
  // Prose after a blank line under the last row is prose, with a pipe in it too.
  const after = casesRun(`Cases: 2 rows\n${table}\nRow 2 covers send | resend from the issue.\n\nMore words.\n`)
  assert.deepEqual(after.problems, [])
  assert.deepEqual(after.info, ['cases: 2 rows.'])
  // A heading right under the last row ends the section, as does the end of the body.
  assert.deepEqual(casesRun(`Cases: 2 rows\n${table}## Tests\n\nWords.\n`).problems, [])
  assert.deepEqual(casesRun(`Cases: 2 rows\n${table.trimEnd()}`).problems, [])
  // A comment line right under the last row ends the table on GitHub and shows nothing, so it passes (GitHub's renderer
  // checked for codex_397: no extra row).
  assert.deepEqual(casesRun(`Cases: 2 rows\n${table}<!-- a note -->\n\nWords.\n`).problems, [])
})

test('pr-check fails a line right under the case table last row, which GitHub can show as one more row', () => {
  // GitHub's Markdown can join a line right under a table's last row to the table, so a blank line comes first (#1513, from codex_390).
  const underRow = /the line right under its last row is not blank; on GitHub such a line can show as one more row/
  for (const line of ['Row 2 covers send | resend from the issue.', 'Plain words.', '--- | ---', '```', '- a list item']) {
    offForm(`Cases: 1 rows\n${caseTableText(caseRow())}${line}\n`, underRow)
  }
  // The form names the blank line, so the fix says what to write.
  assert.match(casesRun(`Cases: 1 rows\n${caseTableText(caseRow())}Plain words.\n`).problems[0].fix, /leave a blank line under the last row/)
})

test('pr-check fails a case table without outer pipes and names the form it reads', () => {
  offForm('Cases: 2 rows\n## Cases\n\nState | Event | Expected result | Test\n--- | --- | --- | ---\nattached | leave refused | stays attached | keeps the turn\nidle | send | starts a turn | starts it\n', /its lines do not start with "\|"/)
  offForm(`Cases: 1 rows\n${caseTableText('| attached | leave refused | stays attached | keeps the turn')}`, /row 1 does not start and end with "\|"/)
})

test('pr-check keeps an escaped pipe inside its case table cell', () => {
  const row = '| attached | leave \\| rejoin | stays attached | keeps the turn |'
  assert.deepEqual(casesRun(`Cases: 1 rows\n${caseTableText(row)}`).problems, [])
  // The text after the escaped pipe is not the next cell, so it cannot stand in for a test.
  const untested = casesRun(`Cases: 1 rows\n${caseTableText('| attached | leave \\| rejoin | stays attached | |')}`)
  assert.equal(untested.problems.length, 1)
  assert.match(untested.problems[0].message, /^1 rows of the case table name no test/)
})

test('pr-check fails a case table whose rows a blank line or a comment splits', () => {
  const split = /a blank line, a code fence, a comment or prose splits its rows, or a second table follows it/
  offForm(`Cases: 1 rows\n${caseTableText(caseRow(), '', caseRow('second test'))}`, split)
  offForm(`Cases: 1 rows\n${caseTableText(caseRow(), '<!-- later -->', caseRow('second test'))}`, split)
  offForm(`Cases: 1 rows\n${caseTableText(caseRow(), 'and then:', caseRow('second test'))}`, split)
})

test('pr-check fails a case table with a code fence in it or a second table after it', () => {
  const split = /a blank line, a code fence, a comment or prose splits its rows, or a second table follows it/
  // The fence hides its own lines, and the rows on either side of it are still not neighbours.
  offForm(`Cases: 2 rows\n${caseTableText(caseRow(), '```', 'an example', '```', caseRow('second test'))}`, split)
  offForm(`Cases: 3 rows\n${caseTableText(caseRow(), '~~~', 'x', '~~~', '| Name | Value |', '|---|---|')}`, split)
  offForm(`Cases: 1 rows\n${caseTableText(caseRow())}\n| Name | Value |\n|---|---|\n| a | b |\n`, split)
  // A second table without outer pipes, after the case table or before it, fails too (codex_387).
  const second = /the section has a second table, with or without outer pipes/
  offForm(`Cases: 1 rows\n${caseTableText(caseRow())}\nName | Value | More | Last\n--- | --- | --- | ---\na | b | c | d\n`, second)
  offForm(`Cases: 1 rows\n## Cases\n\nName | Value\n:--- | ---:\na | b\n\n| State | Event | Expected result | Test |\n|---|---|---|---|\n${caseRow()}\n`, second)
  // Prose with a dash, or a thematic break, is not a table.
  assert.deepEqual(casesRun(`Cases: 1 rows\n${caseTableText(caseRow())}\nThe case - one event - is listed.\n\n---\n`).problems, [])
  // Nor is a "--- | ---" line under prose of another cell count, after the case table or before it (GFM; codex_388).
  assert.deepEqual(casesRun(`Cases: 1 rows\n${caseTableText(caseRow())}\nExample:\n--- | ---\nEnd.\n`).problems, [])
  assert.deepEqual(casesRun(`Cases: 1 rows\n## Cases\n\nExample:\n--- | ---\nEnd.\n\n| State | Event | Expected result | Test |\n|---|---|---|---|\n${caseRow()}\n`).problems, [])
  // A table under the next heading is not in the Cases section.
  assert.deepEqual(casesRun(`Cases: 1 rows\n${caseTableText(caseRow())}\n## Notes\n\n| Name | Value |\n|---|---|\n| a | b |\n`).problems, [])
})

test('pr-check fails a case table with another column, another order or another header name', () => {
  const header = /its header is not "\| State \| Event \| Expected result \| Test \|"/
  offForm('Cases: 1 rows\n## Cases\n\n| State | Event | Expected result | Test | Notes |\n|---|---|---|---|---|\n| attached | leave refused | stays attached | keeps the turn | none |\n', header)
  offForm('Cases: 1 rows\n## Cases\n\n| Event | State | Expected result | Test |\n|---|---|---|---|\n| leave refused | attached | stays attached | keeps the turn |\n', header)
  offForm(`Cases: 1 rows\n${caseTableText(caseRow()).replace('State', 'Where')}`, header)
  offForm(`Cases: 1 rows\n${caseTableText(caseRow()).replace('Expected result', 'Expected')}`, header)
  offForm(`Cases: 1 rows\n${caseTableText(caseRow()).replace('|---|---|---|---|', '|---|---|---|')}`, /the line under its header is not "\|---\|---\|---\|---\|"/)
  offForm(`Cases: 2 rows\n${caseTableText(caseRow(), '| idle | send | starts a turn |')}`, /row 2 has 3 cells where four are read/)
  offForm(`Cases: 1 rows\n${caseTableText('| attached | leave refused | stays attached | keeps the turn | extra |')}`, /row 1 has 5 cells where four are read/)
})

test('pr-check counts a case table row of placeholders as a row with empty cells', () => {
  // A row is never dropped: the template's own row counts, and fails on its empty cells.
  const template = casesRun(`Cases: 1 rows\n${caseTableText(caseRow(), '| <state> | <event> | <result> | <test> |')}`)
  assert.deepEqual(template.info, ['cases: 2 rows.'])
  assert.deepEqual(template.problems.map(item => item.message.replace(/[.;].*$/, '')), ['the `Cases:` line says 1 rows', '1 rows of the case table leave State, Event or Expected result empty', '1 rows of the case table name no test'])
  const gap = casesRun(`Cases: 2 rows\n${caseTableText(caseRow(), '| <state> | send | starts a turn | starts it |')}`)
  assert.equal(gap.problems.length, 1)
  assert.match(gap.problems[0].message, /^1 rows of the case table leave State, Event or Expected result empty/)
  for (const dots of ['...', '…', '']) {
    assert.match(casesRun(`Cases: 1 rows\n${caseTableText(`| attached | leave refused | ${dots} | keeps the turn |`)}`).problems[0]?.message ?? '', /leave State, Event or Expected result empty/)
  }
})

test('pr-check asks for cases when one of two surfaces that cannot split is a case surface', () => {
  const two = surfaceName => casesRun(undefined, { surface: `${surfaceName}, cannot split: main breaks between steps` })
  assert.match(two('wording + delivery').problems[0]?.message ?? '', /on delivery has no `Cases:` line/)
  assert.match(two('setup-writes + data').problems[0]?.message ?? '', /on setup-writes has no `Cases:` line/)
  assert.deepEqual(two('wording + rules-text').problems, [])
  assert.deepEqual(casesRun('Cases: none, one event in one state', { surface: 'wording + delivery, cannot split: main breaks between steps' }).problems, [])
})

test('pr-check fails a case table row without a test on a draft too', () => {
  const text = `Cases: 2 rows\n${caseTableText(caseRow(), caseRow(''))}`
  for (const isDraft of [false, true]) {
    const checked = casesRun(text, { isDraft })
    assert.equal(checked.problems.length, 1)
    assert.match(checked.problems[0].message, /^1 rows of the case table name no test/)
    assert.match(checked.problems[0].fix, /title of the test planned for each row.*on a draft too/)
    assert.equal(checked.problems[0].check, 'cases')
  }
  assert.match(casesRun(`Cases: 1 rows\n${caseTableText(caseRow('<test>'))}`, { isDraft: true }).problems[0]?.message ?? '', /^1 rows of the case table name no test/)
})

test('pr-check fails the round count of a risk-tier pull request whose reviews cannot be read', async t => {
  const unread = /FAIL rounds: the reviews of this pull request could not be read, so its review rounds are not counted/
  const setup = fixture(t)
  const event = join(setup.directory, 'event.json')
  const put = (number, text) => setup.put('event.json', JSON.stringify({ repository: { full_name: 'synthetic/example' }, pull_request: { number, title: 'fix: synthetic check', body: text, draft: false, created_at: '2030-01-01T00:00:00Z', labels: [], head: { ref: branch, sha: setup.head }, base: { sha: setup.base } } }))
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  const env = { GITHUB_API_URL: 'https://api.example.invalid', GITHUB_TOKEN: 'synthetic-token-value' }
  const args = ['--event', event, '--repo-dir', setup.directory]
  const answers = isReviewsDown => async url => {
    if (isReviewsDown && url.pathname.endsWith('/reviews')) return { ok: false, status: 502, headers: new Headers() }
    const payload = /\/pulls\/\d+$/.test(url.pathname) ? { head: { sha: '0'.repeat(40) } } : /\/issues\/\d+\/comments$/.test(url.pathname) && !url.pathname.endsWith('/issues/42/comments') ? [{ body: `Review: APPROVE ${setup.head} by independent reviewer` }] : url.pathname.endsWith('/issues/42') ? { state: 'open' } : []
    return { ok: true, status: 200, json: async () => payload, headers: new Headers() }
  }
  const risk = `${body}Tier: risk\nSurface: none\n`
  put(CASES_FROM + 1, risk)
  globalThis.fetch = answers(true)
  const down = await runMain(args, env)
  assert.equal(down.status, 1, down.stdout + down.stderr)
  assert.match(down.stdout, unread)
  globalThis.fetch = answers(false)
  assert.equal(unread.test((await runMain(args, env)).stdout), false)
  // Outside the round count's reach nothing changes: another tier, or a pull request from before the rule.
  globalThis.fetch = answers(true)
  put(CASES_FROM + 1, body)
  assert.equal(unread.test((await runMain(args, env)).stdout), false)
  put(CASES_FROM, risk)
  assert.equal(unread.test((await runMain(args, env)).stdout), false)
  const pr = { ...syntheticPr(), number: CASES_FROM + 1, body: risk, isReviewsUnread: true }
  assert.equal(checkPr(pr).problems.filter(item => item.check === 'rounds').length, 1)
  assert.equal(checkPr({ ...pr, title: 'chore(release): Agent Board 1.0.0' }).problems.filter(item => item.check === 'rounds').length, 0)
})

const roundComments = (...entries) => entries.map(([kind, sha]) => ({ body: `Review: ${kind} ${sha.padEnd(40, '0')} by someone` }))
const roundsRun = (comments, line, extra = {}) => rounds(comments, { body: `Fixes #1\nTier: risk\n${line ?? ''}\n`, title: 'fix(x): y', number: CASES_FROM + 1, ...extra })
const rc = sha => ['REQUEST CHANGES', sha]
const roundHeads = k => roundComments(...Array.from({ length: k }, (_, i) => rc(`a${i}`)))

const roundWarningPr = (comments, extra = {}) => {
  const pr = syntheticPr()
  return { ...pr, body: `${body}Tier: risk\n`, prComments: [...comments, ...pr.prComments], ...extra }
}
const warningReport = pr => report(checkPr(pr), 'synthetic')
const diagnosisWarning = '2 REQUEST CHANGES rounds: if both found the same kind of fault, `Question:` on the issue and the maintainer\'s Fable diagnosis come before the next fix (team-process line 68)'
const takeoverWarning = "the third round was the author's last (team-process line 65)"

test('pr-check reads verdicts in one place: a bot\'s line, a hidden line and an outside approval are no verdict, and an outside request for changes is', () => {
  const first = 'a'.repeat(40)
  const second = 'b'.repeat(40)
  const third = 'c'.repeat(40)
  const items = [
    { body: `Review: APPROVE ${first}`, user: { login: 'helper[bot]' }, author_association: 'MEMBER' },
    { body: `Review: REQUEST CHANGES ${first}`, user: { login: 'helper', type: 'Bot' }, author_association: 'NONE' },
    { body: `\`\`\`\nReview: REQUEST CHANGES ${first}\n\`\`\`` },
    { body: `<!--\nReview: APPROVE ${first}\n-->` },
    { body: `Review: APPROVE ${first}`, user: { login: 'visitor' }, author_association: 'NONE' },
    { body: `Review: REQUEST CHANGES ${first}`, user: { login: 'visitor' }, author_association: 'NONE' },
    { body: `Review: APPROVE ${first}`, state: 'CHANGES_REQUESTED', commit_id: second, user: { login: 'reviewer' }, author_association: 'MEMBER' },
    `Review: APPROVE ${third} by teammate`,
  ]
  assert.deepEqual(prCheck.verdictsOf(items), [
    { kind: 'REQUEST CHANGES', sha: first, reviewer: 'visitor' },
    { kind: 'REQUEST CHANGES', sha: second, reviewer: 'reviewer' },
    { kind: 'APPROVE', sha: third, reviewer: 'teammate' },
  ])
})

test('pr-check reads a GitHub review that approves on its own commit, whatever verdict line its body quotes', () => {
  const earlier = 'a'.repeat(40)
  const reviewed = 'b'.repeat(40)
  const items = [{ body: `Fixed since:
Review: REQUEST CHANGES ${earlier}`, state: 'APPROVED', commit_id: reviewed, user: { login: 'reviewer' }, author_association: 'MEMBER' }]
  assert.deepEqual(prCheck.verdictsOf(items), [{ kind: 'APPROVE', sha: reviewed, reviewer: 'reviewer' }])
  assert.equal(prCheck.roundsOf(items), 0)
})

test('pr-check round warnings are not cleared by a diagnosis, takeover or round cap line from a bot or an outside author', () => {
  const pr = roundWarningPr(roundHeads(3))
  const markers = ['Fable diagnosis: https://example.invalid/report', 'Takeover: reviewer takes the branch', 'Round cap: settled work remains']
  const authors = [
    { user: { login: 'helper[bot]', type: 'Bot' }, author_association: 'MEMBER' },
    { user: { login: 'visitor', type: 'User' }, author_association: 'NONE' },
  ]
  for (const source of ['prComments', 'prReviews', 'issueComments']) {
    for (const marker of markers) {
      for (const author of authors) {
        const item = { ...author, body: marker, state: 'COMMENTED' }
        const text = warningReport({ ...pr, [source]: [...(pr[source] ?? []), item] })
        assert.ok(text.includes(diagnosisWarning), `${source}: ${marker}`)
        assert.ok(text.includes(takeoverWarning), `${source}: ${marker}`)
      }
    }
  }
})

test('pr-check round warnings appear at two and three distinct requests for changes', () => {
  const before = warningReport(roundWarningPr(roundHeads(1)))
  assert.doesNotMatch(before, /^WARN /m)
  const repeated = warningReport(roundWarningPr([...roundHeads(1), ...roundHeads(1)]))
  assert.doesNotMatch(repeated, /^WARN /m)
  const second = warningReport(roundWarningPr(roundHeads(2)))
  assert.ok(second.includes(`WARN ${diagnosisWarning}`), second)
  assert.equal(second.includes(takeoverWarning), false)
  const checked = checkPr(roundWarningPr(roundHeads(3)))
  const third = report(checked, 'synthetic')
  assert.ok(third.includes(`WARN ${diagnosisWarning}`), third)
  assert.ok(third.includes(`WARN ${takeoverWarning}`), third)
  assert.deepEqual(checked.problems, [])
})

test('pr-check round warning for diagnosis clears only with a visible diagnosis link', () => {
  const pr = roundWarningPr(roundHeads(2))
  assert.ok(warningReport(pr).includes(diagnosisWarning))
  const diagnosis = 'Fable diagnosis: https://example.invalid/diagnosis'
  const hasWarning = value => warningReport(value).includes(diagnosisWarning)
  assert.equal(hasWarning({ ...pr, body: `${pr.body}${diagnosis}\n` }), false)
  assert.equal(hasWarning({ ...pr, prComments: [...pr.prComments, { body: 'Fable diagnosis: [report](https://example.invalid/report)' }] }), false)
  assert.equal(hasWarning({ ...pr, issueComments: [{ body: diagnosis }] }), false)
  const more = { ...pr, body: pr.body.replace('Fixes #42\n', 'Fixes #42\nPart of #43\n'), moreIssues: { 43: { issueData: { state: 'open' }, issueComments: [{ body: diagnosis }] } } }
  assert.equal(hasWarning(more), false)
  assert.equal(hasWarning({ ...pr, moreIssues: { 43: { issueComments: [{ body: diagnosis }] } } }), true)
  for (const example of ['Fable diagnosis: pending', `\`\`\`\n${diagnosis}\n\`\`\``, `<!--\n${diagnosis}\n-->`, `> ${diagnosis}`]) {
    assert.equal(hasWarning({ ...pr, prComments: [...pr.prComments, { body: example }] }), true, example)
  }
})

test('pr-check round warnings treat takeover and round cap comments separately from diagnosis', () => {
  const pr = roundWarningPr(roundHeads(3))
  const both = warningReport(pr)
  assert.ok(both.includes(diagnosisWarning), both)
  assert.ok(both.includes(takeoverWarning), both)
  for (const marker of ['Takeover: reviewer takes the branch', 'Round cap: settled work remains']) {
    const text = warningReport({ ...pr, prComments: [...pr.prComments, { body: marker }] })
    assert.ok(text.includes(diagnosisWarning), text)
    assert.equal(text.includes(takeoverWarning), false, text)
  }
  const bodyCap = warningReport({ ...pr, body: `${pr.body}Round cap: #99\n` })
  assert.ok(bodyCap.includes(diagnosisWarning), bodyCap)
  assert.ok(bodyCap.includes(takeoverWarning), bodyCap)
  // A marker in a GitHub review's body counts as one in a comment.
  const inReview = warningReport({ ...pr, prReviews: [{ body: 'Fable diagnosis: https://example.invalid/report\nTakeover: reviewer takes the branch', state: 'COMMENTED' }] })
  assert.equal(inReview.includes(diagnosisWarning), false, inReview)
  assert.equal(inReview.includes(takeoverWarning), false, inReview)
  const diagnosis = warningReport({ ...pr, prComments: [...pr.prComments, { body: 'Fable diagnosis: https://example.invalid/report' }] })
  assert.equal(diagnosis.includes(diagnosisWarning), false)
  assert.ok(diagnosis.includes(takeoverWarning), diagnosis)
})

test('pr-check round warnings are limited to risk pull requests, draft or ready, and leave the command successful', async t => {
  const risk = roundWarningPr(roundHeads(2))
  assert.ok(warningReport(risk).includes(diagnosisWarning))
  for (const tier of ['light', 'normal']) assert.doesNotMatch(warningReport({ ...risk, body: risk.body.replace('Tier: risk', `Tier: ${tier}`) }), /^WARN /m)
  // Back in draft after its rounds, the pull request still needs the stop before the next fix.
  assert.ok(warningReport({ ...risk, isDraft: true }).includes(diagnosisWarning))

  const setup = fixture(t)
  const event = join(setup.directory, 'event.json')
  const summary = join(setup.directory, 'summary.md')
  const text = `${body}Tier: risk\n`
  setup.put('event.json', JSON.stringify({ repository: { full_name: 'synthetic/example' }, pull_request: { number: 17, title: 'fix: synthetic check', body: text, draft: false, author_association: 'MEMBER', created_at: '2030-01-01T00:00:00Z', labels: [], head: { ref: branch, sha: setup.head }, base: { sha: setup.base } } }))
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  let issueComments = []
  let isIssueReadFailing = false
  globalThis.fetch = async url => {
    const payload = /\/pulls\/17$/.test(url.pathname) ? { head: { sha: '0'.repeat(40) } }
      : url.pathname.endsWith('/issues/17/comments') ? [...roundHeads(2), { body: `Review: APPROVE ${setup.head} by independent reviewer` }]
        : url.pathname.endsWith('/issues/42') ? { state: 'open' }
          : url.pathname.endsWith('/issues/42/comments') ? issueComments : []
    if (isIssueReadFailing && url.pathname.endsWith('/issues/42/comments')) return { ok: false, status: 502, json: async () => ({ message: 'synthetic outage' }), headers: new Headers() }
    return { ok: true, status: 200, json: async () => payload, headers: new Headers() }
  }
  const env = { GITHUB_API_URL: 'https://api.example.invalid', GITHUB_TOKEN: 'synthetic-token-value', GITHUB_STEP_SUMMARY: summary }
  const execution = await runMain(['--event', event, '--repo-dir', setup.directory], env)
  assert.equal(execution.status, 0, execution.stdout + execution.stderr)
  assert.ok(execution.stdout.includes(`WARN ${diagnosisWarning}`), execution.stdout)
  assert.match(readFileSync(summary, 'utf8'), /\*\*WARN\*\* 2 REQUEST CHANGES rounds/)
  // A team member's risk-tier pull request reads its issue's comments, so a diagnosis link there clears the warning.
  issueComments = [{ body: 'Fable diagnosis: https://example.invalid/report' }]
  const cleared = await runMain(['--event', event, '--repo-dir', setup.directory], env)
  assert.equal(cleared.status, 0, cleared.stdout + cleared.stderr)
  assert.equal(cleared.stdout.includes(diagnosisWarning), false, cleared.stdout)
  // A failed read of those comments leaves the warning up and never fails the check.
  isIssueReadFailing = true
  const failedRead = await runMain(['--event', event, '--repo-dir', setup.directory], env)
  assert.equal(failedRead.status, 0, failedRead.stdout + failedRead.stderr)
  assert.ok(failedRead.stdout.includes(`WARN ${diagnosisWarning}`), failedRead.stdout)
})

test('pr-check counts one round per head with REQUEST CHANGES over the whole pull request', () => {
  // The #1366 shape: 2, APPROVE, 2, APPROVE, 5 heads with two verdicts on one: nine rounds, an APPROVE does not reset it.
  const shape = roundComments(rc('a1'), rc('a2'), ['APPROVE', 'a3'], rc('b1'), rc('b2'), ['APPROVE', 'b3'], rc('c1'), rc('c2'), rc('c2'), rc('c3'), rc('c4'), rc('c5'))
  assert.equal(roundsRun(shape).problems.length, 1)
  assert.match(roundsRun(shape).problems[0].message, /has had 9 review rounds/)
  // A short sha and its full sha are one head; the same head twice is one round.
  const same = [{ body: 'Review: REQUEST CHANGES abcdef1' }, { body: `Review: REQUEST CHANGES ${'abcdef1'.padEnd(40, '2')}` }, { body: 'Review: REQUEST CHANGES abcdef1 by a second reviewer' }]
  assert.deepEqual(roundsRun([...same, ...roundHeads(2)]).info, ['review rounds: 3 of 5.'])
  // A person's review state counts as reviewOf reads it; a bot's review, as a state or a written line, starts no round.
  const states = [{ state: 'CHANGES_REQUESTED', commit_id: 'd1'.padEnd(40, '0'), user: { login: 'x' } }, { state: 'CHANGES_REQUESTED', commit_id: 'd2'.padEnd(40, '0'), user: { login: 'bot[bot]', type: 'Bot' } }, { body: `Review: REQUEST CHANGES ${'d4'.padEnd(40, '0')}`, user: { login: 'reviewer-bot[bot]' } }, { state: 'APPROVED', commit_id: 'd3'.padEnd(40, '0'), user: { login: 'y' } }, ...roundHeads(2)]
  assert.deepEqual(roundsRun(states).info, ['review rounds: 3 of 5.'])
  // A review that requests changes counts by its state even when its body quotes an earlier approval (codex_395).
  const quotesApproval = { state: 'CHANGES_REQUESTED', commit_id: 'f9'.padEnd(40, '0'), user: { login: 'x' }, body: `Review: APPROVE ${'a0'.padEnd(40, '0')} was the last verdict.\nA new P1.` }
  assert.deepEqual(roundsRun([quotesApproval, ...roundHeads(2)]).info, ['review rounds: 3 of 5.'])
  // A verdict quoted in a code fence or an HTML comment is an example and starts no round.
  const quoted = [{ body: `An example:\n\`\`\`\nReview: REQUEST CHANGES ${'e1'.padEnd(40, '0')}\n\`\`\`` }, { body: `<!--\nReview: REQUEST CHANGES ${'e2'.padEnd(40, '0')}\n-->` }, `\`\`\`\nReview: REQUEST CHANGES ${'e3'.padEnd(40, '0')}\n\`\`\``, ...roundHeads(2)]
  assert.deepEqual(roundsRun(quoted).info, [])
  // A verdict line outside the fence still counts when the comment also quotes one inside.
  const header = { body: `Review: REQUEST CHANGES ${'e4'.padEnd(40, '0')} by codex_1, maintainer route\n\`\`\`text\nReview: REQUEST CHANGES ${'e4'.padEnd(40, '0')}\n\`\`\`` }
  assert.deepEqual(roundsRun([header, ...roundHeads(2)]).info, ['review rounds: 3 of 5.'])
})

test('pr-check stops a risk-tier pull request at five rounds until its body names the split', () => {
  assert.deepEqual(roundsRun(roundHeads(2)).info, [])
  assert.deepEqual(roundsRun(roundHeads(4)).info, ['review rounds: 4 of 5.'])
  assert.deepEqual(roundsRun(roundHeads(4)).problems, [])
  const stopped = roundsRun(roundHeads(ROUND_CAP))
  assert.equal(stopped.problems.length, 1)
  assert.equal(stopped.problems[0].check, 'rounds')
  assert.match(stopped.problems[0].message, /5 review rounds; it stops at 5 \(RULES\.md, R6\)/)
  assert.match(stopped.problems[0].fix, /team-process\.md, From claim to merge/)
  assert.deepEqual(roundsRun(roundHeads(5), 'Round cap: #1, #2').problems, [])
  assert.match(roundsRun(roundHeads(5), 'Round cap: #7').info.join('\n'), /stopped, the rest is in #7/)
  assert.equal(roundsRun(roundHeads(5), 'Round cap: <#A, #B>').problems.length, 1)
  assert.equal(roundsRun(roundHeads(5), '```\nRound cap: #1, #2\n```').problems.length, 1)
  assert.deepEqual(roundsRun(roundHeads(6), 'Round cap: #1, #2').problems, [])
  const draft = roundsRun(roundHeads(5), undefined, { isDraft: true })
  assert.deepEqual(draft.problems, [])
  assert.match(draft.info.join('\n'), /review rounds: 5; at the cap of 5, so it needs a "Round cap:" line before it is ready/)
  assert.deepEqual(rounds(roundHeads(5), { body: 'Fixes #1\nTier: normal\n', title: 'fix(x): y', number: CASES_FROM + 1 }).problems, [])
  assert.deepEqual(roundsRun(roundHeads(5), undefined, { number: CASES_FROM }).problems, [])
  assert.deepEqual(roundsRun(roundHeads(5), undefined, { title: 'chore(release): Agent Board 1.0.0' }).problems, [])
  const inCheckPr = checkPr({ ...syntheticPr(), number: CASES_FROM + 1, body: `${body}Tier: risk\n`, prComments: roundHeads(5) })
  assert.equal(inCheckPr.problems.filter(item => item.check === 'rounds').length, 1)
  // Review states are counted even when a comment approves and the verdict leaves them out of prComments.
  const reviewStates = Array.from({ length: 4 }, (_, i) => ({ state: 'CHANGES_REQUESTED', commit_id: `f${i}`.padEnd(40, '0'), user: { login: 'x' } }))
  const afterApproval = checkPr({ ...syntheticPr(), number: CASES_FROM + 1, body: `${body}Tier: risk\n`, prComments: [...roundHeads(1), { body: `Review: APPROVE ${'f9'.padEnd(40, '0')} by someone` }], prReviews: reviewStates })
  assert.equal(afterApproval.problems.filter(item => item.check === 'rounds').length, 1)
})

test('pr-check lets a risk-tier pull request at five rounds take one more round when its body says words only, and not a sixth', () => {
  const words = 'Round cap: one more round, words only'
  const fifth = roundsRun(roundHeads(5), words)
  assert.deepEqual(fifth.problems, [])
  assert.deepEqual(fifth.info, ['review rounds: 5; one more round, docs and comments only.'])
  assert.equal(roundsRun(roundHeads(6), words).problems.length, 1)
  assert.equal(roundsRun(roundHeads(6), words).problems[0].check, 'rounds')
  // The split form still passes above the cap, and a placeholder or a hidden line is no filled line.
  assert.deepEqual(roundsRun(roundHeads(6), `${words}\nRound cap: #3`).problems, [])
  assert.equal(roundsRun(roundHeads(5), 'Round cap: <one more round, words only>').problems.length, 1)
  assert.equal(roundsRun(roundHeads(5), `<!--\n${words}\n-->`).problems.length, 1)
  assert.match(roundsRun(roundHeads(5)).problems[0].fix, /one more round, words only/)
})

const evidenceBody = line => `Fixes #1\nAuthor: codex, fix/x\nTier: risk\n${line}\n`
const evidenceRun = (line, firstCommitPaths, extra = {}) => evidenceFirst({ body: evidenceBody(line), title: 'fix(x): y', number: EVIDENCE_FROM + 1, firstCommitPaths, ...extra })

test('pr-check fails a case-surface pull request whose first commit changes code, and exempts tests, the state table and the other cases (#1544)', () => {
  for (const surfaceName of ['delivery', 'setup-writes', 'data', 'launch']) {
    const failed = evidenceRun(`Surface: ${surfaceName}`, ['tests/x.test.mjs', 'hooks/messaging.ts'])
    assert.deepEqual(failed.problems.map(item => item.check), ['evidence'], surfaceName)
    assert.match(failed.problems[0].message, /changes `hooks\/messaging\.ts`/)
  }
  assert.equal(evidenceRun('Surface: delivery + wording, cannot split: one change', ['hooks/messaging.ts']).problems.length, 1)
  // Pass: only tests and the state table.
  assert.deepEqual(evidenceRun('Surface: delivery', ['tests/x.test.mjs', 'hooks/delivery-states.ts']).problems, [])
  // Exemptions: other surfaces, other tiers, a release, no commit data, a number up to EVIDENCE_FROM, no Surface line.
  assert.deepEqual(evidenceRun('Surface: wording', ['hooks/messaging.ts']).problems, [])
  assert.deepEqual(evidenceRun('Surface: rules-text', ['scripts/pr-check.mjs']).problems, [])
  assert.deepEqual(evidenceRun('Surface: delivery', ['hooks/messaging.ts'], { body: evidenceBody('Surface: delivery').replace('risk', 'normal') }).problems, [])
  assert.deepEqual(evidenceRun('Surface: delivery', ['hooks/messaging.ts'], { title: 'chore(release): 1.2.0' }).problems, [])
  assert.deepEqual(evidenceRun('Surface: delivery', undefined).problems, [])
  assert.deepEqual(evidenceRun('Surface: delivery', []).problems, [])
  assert.deepEqual(evidenceRun('Surface: delivery', ['hooks/messaging.ts'], { number: EVIDENCE_FROM }).problems, [])
  assert.deepEqual(evidenceFirst({ body: evidenceBody(''), number: EVIDENCE_FROM + 1, firstCommitPaths: ['hooks/messaging.ts'] }).problems, [])
})

test('pr-check reads the first commit of the branch, not a merge of main or the commits it brought (#1544)', async t => {
  const setup = fixture(t)
  const commit = message => {
    setup.git('add', '-A', '--', '.', ':!body.txt')
    setup.git('-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message)
    return setup.git('rev-parse', 'HEAD')
  }
  setup.git('switch', '-q', 'main')
  const base = setup.git('rev-parse', 'HEAD')
  setup.git('switch', '-q', '-c', 'fix/synthetic-evidence')
  setup.put('tests/y.test.mjs', 'test("y", () => {})\n')
  commit('test: first')
  setup.put('hooks/messaging.ts', 'export const sent = true\n')
  commit('fix: code after the test')
  const runWith = (name = 'fix/synthetic-evidence') => {
    setup.put('body.txt', `Fixes #42\nAuthor: Codex (local), branch \`${name}\`\nTier: risk\nSurface: delivery\n\n## What and why\nChecks a synthetic change.\n\n## Checks\n- [x] Run the tests - passed\n`)
    return runMain(['--body-file', join(setup.directory, 'body.txt'), '--title', 'fix: synthetic check', '--base', base, '--repo-dir', setup.directory, '--offline', '--no-bundle'])
  }
  assert.doesNotMatch((await runWith()).stdout, /FAIL evidence/)
  // Main moves on and the branch merges it: the merge and main's commit are not the first commit.
  setup.git('switch', '-q', 'main')
  setup.put('hooks/other.ts', 'export const other = true\n')
  commit('chore: main moves')
  setup.git('switch', '-q', 'fix/synthetic-evidence')
  setup.git('-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', '-c', 'commit.gpgsign=false', 'merge', '-q', '--no-edit', 'main')
  assert.doesNotMatch((await runWith()).stdout, /FAIL evidence/)
  // A branch whose first commit is code fails.
  setup.git('switch', '-q', '-c', 'fix/synthetic-code-first', base)
  setup.put('hooks/messaging.ts', 'export const sent = true\n')
  commit('fix: code first')
  setup.put('tests/y.test.mjs', 'test("y", () => {})\n')
  commit('test: after')
  const failed = await runWith('fix/synthetic-code-first')
  assert.match(failed.stdout, /FAIL evidence: the first commit of this delivery pull request changes `hooks\/messaging\.ts`/, failed.stdout)
})

const firstHead = 'abcdef1234567890abcdef1234567890abcdef12'
const firstTitles = testTitles([{ path: 'tests/x.test.mjs', text: "test('receiver keeps the turn', () => {})\ntest(`a ${name} receiver keeps it`, () => {})\n" }])
const firstRun = (text = '', extra = {}) => {
  const rows = extra.rows ?? [caseRow('`receiver keeps the turn`')]
  const body = `Fixes #1\nAuthor: codex, fix/x\nTier: risk\nSurface: delivery\nCases: ${rows.length} rows\n\n${caseTableText(...rows)}\n## Checks\n\n${text}\n`
  return cases({ body, title: 'fix(x): y', number: FAIL_FIRST_FROM + 1, titles: firstTitles, head: firstHead, isDraft: false, ...extra })
}
const firstLine = 'Fail-first: 1 of 1 new or changed tests fail on 1111111a and pass on abcdef12.'

test('pr-check wants each case row to name, in backticks, a test that is in tests/ at the head (#1520)', () => {
  assert.deepEqual(firstRun(firstLine).problems, [])
  // Code in backticks beside a title is fine; a template title is named with <name>.
  assert.deepEqual(firstRun(firstLine, { rows: [caseRow('`--no-codex-send`, then `receiver keeps the turn`'), caseRow('`a <name> receiver keeps it`')] }).problems, [])
  for (const cell of ['receiver keeps the turn', '`a receiver that is not written`', '`--no-codex-send`']) {
    const checked = firstRun(firstLine, { rows: [caseRow('`receiver keeps the turn`'), caseRow(cell)] })
    assert.equal(checked.problems.length, 1, cell)
    assert.equal(checked.problems[0].check, 'cases')
    assert.match(checked.problems[0].message, /row 2 of the case table names no test of tests\/ in backticks/, cell)
    assert.match(checked.problems[0].fix, /exact title in backticks/)
  }
  // On a draft the table comes before the code, so a test not written yet is a note.
  const draft = firstRun('', { rows: [caseRow('`a receiver that is not written`')], isDraft: true })
  assert.deepEqual(draft.problems, [])
  assert.ok(draft.info.some(line => /row 1 .*no test of tests\/ yet/.test(line)), draft.info.join('\n'))
  // Pull requests up to FAIL_FIRST_FROM keep the rules they opened with.
  assert.deepEqual(firstRun('', { rows: [caseRow('not a title')], number: FAIL_FIRST_FROM }).problems, [])
  assert.deepEqual(caseRows(caseTableText(caseRow('`receiver keeps the turn`'))).map(cells => cells[3]), ['`receiver keeps the turn`'])
  assert.deepEqual(caseRows('no table here'), [])
})

test('pr-check wants a Fail-first line for the current head on a Ready risk-tier pull request with a case table (#1520)', () => {
  const only = (text, extra) => firstRun(text, extra).problems.map(item => item.message).join('\n')
  assert.deepEqual(firstRun(firstLine).problems, [])
  // Preflight's own output line, pasted as it is or as a list item, is read too.
  assert.deepEqual(firstRun(`PASS ${firstLine}`).problems, [])
  assert.deepEqual(firstRun(`- ${firstLine}`).problems, [])
  assert.deepEqual(firstRun('Fail-first: none, the change is a sentence only a person can judge').problems, [])
  assert.match(only(''), /has no `Fail-first:` line/)
  assert.match(firstRun('').problems[0].fix, /node scripts\/preflight\.mjs --body-file/)
  assert.match(only(firstLine.replace('abcdef12', '22222222')), /`Fail-first:` line is for 22222222, not the head abcdef12/)
  assert.match(only(firstLine.replace('1 of 1', '1 of 2')), /says 1 of 2/)
  assert.match(only(firstLine.replace('1 of 1', '0 of 0')), /counts no new or changed test/)
  assert.match(only('Fail-first: none'), /says `none` with no reason/)
  assert.match(only('Fail-first: <the line preflight prints, or none, <reason>>'), /placeholder is still there/)
  assert.match(only('Fail-first: the tests fail first'), /neither/)
  assert.match(only(`${firstLine}\n${firstLine}`), /2 `Fail-first:` lines/)
  // An example in a fence or a comment is not the line.
  assert.match(only(`\`\`\`\n${firstLine}\n\`\`\``), /has no `Fail-first:` line/)
  assert.match(only(`<!--\n${firstLine}\n-->`), /has no `Fail-first:` line/)
  // A draft, a pull request up to FAIL_FIRST_FROM, and a table-less risk pull request need no line.
  assert.deepEqual(firstRun('', { isDraft: true }).problems, [])
  assert.deepEqual(firstRun('', { number: FAIL_FIRST_FROM }).problems, [])
  assert.deepEqual(cases({ body: 'Fixes #1\nTier: risk\nSurface: delivery\nCases: none, one event in one state\n', title: 'fix(x): y', number: FAIL_FIRST_FROM + 1, titles: firstTitles, head: firstHead, isDraft: false }).problems, [])
  // On another surface a case table is not required, but one the body has is held to the same tests.
  const wording = `Fixes #1\nTier: risk\nSurface: wording\n\n${caseTableText(caseRow('`receiver keeps the turn`'))}\n`
  const voluntary = (text, extra = {}) => cases({ body: `${wording}${text}`, title: 'fix(x): y', number: FAIL_FIRST_FROM + 1, titles: firstTitles, head: firstHead, isDraft: false, ...extra }).problems.map(item => item.message)
  assert.deepEqual(voluntary(''), ['a Ready risk-tier pull request with a case table has no `Fail-first:` line.'])
  assert.deepEqual(voluntary(`\n${firstLine}\n`), [])
  assert.deepEqual(voluntary('', { isDraft: true }), [])
  assert.deepEqual(voluntary('', { number: FAIL_FIRST_FROM }), [])
  assert.deepEqual(cases({ body: 'Fixes #1\nTier: risk\nSurface: wording\n', title: 'fix(x): y', number: FAIL_FIRST_FROM + 1, titles: firstTitles, head: firstHead, isDraft: false }).problems, [])
  // A voluntary table's row with no test fails, on a draft too, as a required table's does.
  const emptyCell = `Fixes #1\nTier: risk\nSurface: wording\n\n${caseTableText(caseRow('`receiver keeps the turn`'), caseRow(''))}\n${firstLine}\n`
  for (const isDraft of [false, true]) {
    assert.deepEqual(cases({ body: emptyCell, title: 'fix(x): y', number: FAIL_FIRST_FROM + 1, titles: firstTitles, head: firstHead, isDraft }).problems.map(item => item.message), ['1 rows of the case table name no test.'])
  }
  // A table under `Cases: none` is held to the same tests.
  const underNone = `Fixes #1\nTier: risk\nSurface: delivery\nCases: none, one event in one state\n\n${caseTableText(caseRow('`a receiver that is not written`'))}\n`
  const keptMessages = cases({ body: underNone, title: 'fix(x): y', number: FAIL_FIRST_FROM + 1, titles: firstTitles, head: firstHead, isDraft: false }).problems.map(item => item.message)
  assert.deepEqual(keptMessages, ['row 1 of the case table names no test of tests/ in backticks.', 'a Ready risk-tier pull request with a case table has no `Fail-first:` line.'])
  // A table pr-check cannot read fails under `Cases: none` and on another surface too, with or without the line.
  const split = `${caseTableText(caseRow('`receiver keeps the turn`'))}\n${caseRow('`receiver keeps the turn`')}\n`
  const formError = 'the "## Cases" table is not in the form pr-check reads: a blank line, a code fence, a comment or prose splits its rows, or a second table follows it.'
  for (const surface of ['Surface: delivery\nCases: none, one event in one state', 'Surface: wording']) {
    for (const line of ['', `\n${firstLine}\n`]) {
      const messages = cases({ body: `Fixes #1\nTier: risk\n${surface}\n\n${split}${line}`, title: 'fix(x): y', number: FAIL_FIRST_FROM + 1, titles: firstTitles, head: firstHead, isDraft: false }).problems.map(item => item.message)
      assert.deepEqual(messages, [formError], `${surface} ${line}`)
    }
  }
  // Prose with a pipe in it is no table: the section has nothing to hold, on any surface.
  for (const surface of ['Surface: delivery\nCases: none, one event in one state', 'Surface: wording']) {
    const prose = `Fixes #1\nTier: risk\n${surface}\n\n## Cases\n\nThe receiver reads a | b as one word, so no case is new.\n`
    assert.deepEqual(cases({ body: prose, title: 'fix(x): y', number: FAIL_FIRST_FROM + 1, titles: firstTitles, head: firstHead, isDraft: false }).problems, [], surface)
  }
  // checkPr reads the head's tests and the head itself.
  const risky = { ...syntheticPr(), number: FAIL_FIRST_FROM + 1, testFiles: [{ path: 'tests/x.test.mjs', text: "test('receiver keeps the turn', () => {})" }], body: `${body}Tier: risk\nSurface: data\nCases: 1 rows\n\n${caseTableText(caseRow('`receiver keeps the turn`'))}\n` }
  assert.deepEqual(checkPr(risky).problems.filter(item => item.check === 'cases').map(item => item.message), ['a Ready risk-tier pull request with a case table has no `Fail-first:` line.'])
  assert.deepEqual(checkPr({ ...risky, body: `${risky.body}\n${firstLine}\n` }).problems.filter(item => item.check === 'cases'), [])
})

test('pr-check judges the paths of a branch made only of a merge of a code topic, and a merge of main alone still passes (#1544)', async t => {
  const setup = fixture(t)
  const git = (...args) => setup.git('-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', '-c', 'commit.gpgsign=false', ...args)
  setup.git('switch', '-q', 'main')
  const base = setup.git('rev-parse', 'HEAD')
  setup.git('switch', '-q', '-c', 'topic/code')
  setup.put('hooks/messaging.ts', 'export const sent = true\n')
  setup.git('add', '--', 'hooks/messaging.ts')
  git('commit', '-q', '-m', 'fix: code topic')
  setup.git('switch', '-q', '-c', 'fix/synthetic-merge-only', base)
  git('merge', '-q', '--no-ff', '-m', 'merge the topic', 'topic/code')
  const runWith = (name, against = base) => {
    setup.put('body.txt', `Fixes #42
Author: Codex (local), branch \`${name}\`
Tier: risk
Surface: delivery

## What and why
Checks a synthetic change.

## Checks
- [x] Run the tests - passed
`)
    return runMain(['--body-file', join(setup.directory, 'body.txt'), '--title', 'fix: synthetic check', '--base', against, '--repo-dir', setup.directory, '--offline', '--no-bundle'])
  }
  const failed = await runWith('fix/synthetic-merge-only')
  assert.match(failed.stdout, /FAIL evidence: the first commit of this delivery pull request changes `hooks\/messaging\.ts`/, failed.stdout)
  // A topic merged first and a test committed after it: the merge is the branch's first commit, so its code still fails.
  setup.git('switch', '-q', '-c', 'fix/synthetic-merge-then-test', base)
  git('merge', '-q', '--no-ff', '-m', 'merge the topic', 'topic/code')
  setup.put('tests/synthetic-later.test.mjs', "import { test } from 'node:test'\ntest('synthetic later', () => {})\n")
  setup.git('add', '--', 'tests/synthetic-later.test.mjs')
  git('commit', '-q', '-m', 'test: after the merge')
  const later = await runWith('fix/synthetic-merge-then-test')
  assert.match(later.stdout, /FAIL evidence: the first commit of this delivery pull request changes `hooks\/messaging\.ts`/, later.stdout)
  // A branch that only merges main (which moved on) has no change of its own and passes.
  setup.git('switch', '-q', 'main')
  setup.put('hooks/other.ts', 'export const other = true\n')
  setup.git('add', '--', 'hooks/other.ts')
  git('commit', '-q', '-m', 'chore: main moves')
  const main2 = setup.git('rev-parse', 'HEAD')
  setup.git('switch', '-q', '-c', 'fix/synthetic-main-only', base)
  git('merge', '-q', '--no-ff', '-m', 'merge main', main2)
  assert.doesNotMatch((await runWith('fix/synthetic-main-only', main2)).stdout, /FAIL evidence/)
})

test('pr-check stops when git cannot tell whether a merge parent is in the base, instead of guessing (#1544)', () => {
  assert.equal(isAncestor({ status: 0 }), true)
  assert.equal(isAncestor({ status: 1 }), false)
  assert.throws(() => isAncestor({ status: 128 }, 'abc1234'), /git could not tell whether abc1234 is in the base/)
  assert.throws(() => isAncestor({ status: null, error: new Error('spawn git ENOENT') }), /git could not tell/)
})

// #1982: holes the diagnosis of #1257 found outside it (rows 5, 5b, 6, 17 and 20). Each sequence is read as
// main's fetch builds it: the reviews join the comments only while no comment approves.
const HOLE_HEAD = syntheticPr().head
const holeRun = (comments, reviews = [], extra = {}) => {
  const isApproved = comments.some(comment => reviewOf(comment)?.kind === 'APPROVE')
  const data = { ...syntheticPr(), prComments: [...comments, ...(isApproved ? [] : reviews)], prReviews: reviews, ...extra }
  return checkPr(data).problems.filter(item => item.check === 'review')
}
const holeApproval = (at = '2026-11-28T10:00:00Z') => ({ body: `Review: APPROVE ${HOLE_HEAD} by independent reviewer`, created_at: at, user: { login: 'team' } })

test('the hole sequences start from an approval that passes', () => {
  assert.deepEqual(holeRun([holeApproval()]), [])
  // A GitHub request for changes on an older head, or one submitted before the approving comment, does not hold.
  assert.deepEqual(holeRun([holeApproval()], [{ state: 'CHANGES_REQUESTED', commit_id: 'f'.repeat(40), submitted_at: '2026-11-28T11:00:00Z', user: { login: 'team' } }]), [])
  assert.deepEqual(holeRun([holeApproval()], [{ state: 'CHANGES_REQUESTED', commit_id: HOLE_HEAD, submitted_at: '2026-11-28T09:00:00Z', user: { login: 'team' } }]), [])
})

test('a GitHub request for changes on the head after the approving comment holds', () => {
  const later = { state: 'CHANGES_REQUESTED', commit_id: HOLE_HEAD, submitted_at: '2026-11-28T11:00:00Z', user: { login: 'team' } }
  assert.equal(holeRun([holeApproval()], [later]).length, 1)
  // A tie in time cannot be ordered, so it refuses too.
  assert.equal(holeRun([holeApproval()], [{ ...later, submitted_at: '2026-11-28T10:00:00Z' }]).length, 1)
})

test('a GitHub approval does not clear a comment\'s request for changes', () => {
  const asked = { body: `Review: REQUEST CHANGES ${HOLE_HEAD} by independent reviewer`, created_at: '2026-11-28T10:00:00Z', user: { login: 'team' } }
  const approved = { state: 'APPROVED', commit_id: HOLE_HEAD, body: '', submitted_at: '2026-11-28T11:00:00Z', user: { login: 'team' } }
  assert.equal(holeRun([asked], [approved]).length, 1)
})

test('an approving comment with a second Review: line is refused', () => {
  const both = [`Review: APPROVE ${HOLE_HEAD} by independent reviewer`, `Review: REQUEST CHANGES ${HOLE_HEAD} by independent reviewer`]
  assert.equal(holeRun([{ body: both.join('\n'), created_at: '2026-11-28T10:00:00Z', user: { login: 'team' } }]).length, 1)
  assert.equal(holeRun([{ body: [...both].reverse().join('\n'), created_at: '2026-11-28T10:00:00Z', user: { login: 'team' } }]).length, 1)
})

test('a GitHub request for changes never approves, whatever it quotes', () => {
  const quoting = { state: 'CHANGES_REQUESTED', commit_id: HOLE_HEAD, body: `Quoting the earlier verdict:\nReview: APPROVE ${HOLE_HEAD} by independent reviewer`, submitted_at: '2026-11-28T11:00:00Z', user: { login: 'team' } }
  assert.equal(holeRun([], [quoting]).length, 1)
})

test('reviews that could not be read hold an approving comment', () => {
  assert.equal(holeRun([holeApproval()], [], { isReviewsUnread: true }).length, 1)
})

// #1926 (owner, 2026-11-27): the merge check reads its verdicts as `verdictsOf` does. A bot's `Review:` line or GitHub
// review is never a verdict (a bot's P0 or P1 stops a merge through R2's thread rule instead), and a line in a code fence
// or an HTML comment is an example, not a review. Synthetic data only.
const reviewProblems1926 = prComments => checkPr({ ...syntheticPr(), prComments }).problems.filter(p => p.check === 'review')
const head1926 = syntheticPr().head
const approval1926 = { body: `Review: APPROVE ${head1926} by independent reviewer`, user: { login: 'teammate', type: 'User' }, author_association: 'COLLABORATOR' }

test("a bot's Review: REQUEST CHANGES line after an approval does not block the merge", () => {
  assert.deepEqual(reviewProblems1926([approval1926]), [])
  const bot = { body: `Review: REQUEST CHANGES ${head1926}`, user: { login: 'greptile-apps[bot]', type: 'Bot' } }
  assert.deepEqual(reviewProblems1926([approval1926, bot]), [])
})

test("a bot's GitHub request for changes after an approval does not block the merge", () => {
  const bot = { state: 'CHANGES_REQUESTED', commit_id: head1926, body: '', user: { login: 'review-app[bot]' }, submitted_at: '2030-01-02T00:00:00Z' }
  assert.deepEqual(checkPr({ ...syntheticPr(), prComments: [approval1926, bot], prReviews: [bot] }).problems.filter(p => p.check === 'review'), [])
})

test('a Review: APPROVE line in a code fence is not an approval', () => {
  const fenced = { ...approval1926, body: `Example of the form:\n\n\`\`\`\nReview: APPROVE ${head1926} by independent reviewer\n\`\`\`` }
  const problems = reviewProblems1926([fenced])
  assert.equal(problems.length, 1)
  assert.match(problems[0].message, /needs a qualifying review approval/)
})

test('a Review: APPROVE line in an HTML comment is not an approval', () => {
  const hidden = { ...approval1926, body: `Notes for later.\n<!--\nReview: APPROVE ${head1926} by independent reviewer\n-->` }
  const problems = reviewProblems1926([hidden])
  assert.equal(problems.length, 1)
  assert.match(problems[0].message, /needs a qualifying review approval/)
})

test('a fenced Review: REQUEST CHANGES line quoted after an approval does not block the merge', () => {
  const quoted = { body: `The last round said:\n\n~~~\nReview: REQUEST CHANGES ${head1926} by earlier reviewer\n~~~`, user: { login: 'teammate', type: 'User' }, author_association: 'COLLABORATOR' }
  assert.deepEqual(reviewProblems1926([approval1926, quoted]), [])
})

test("a bot comment that quotes a fenced approval before its own request for changes does not block the merge", () => {
  const bot = { body: `For reference:\n\n\`\`\`\nReview: APPROVE ${head1926} by example\n\`\`\`\n\nReview: REQUEST CHANGES ${head1926}`, user: { login: 'greptile-apps[bot]', type: 'Bot' } }
  assert.deepEqual(reviewProblems1926([approval1926, bot]), [])
})

test('a GitHub approval of the head still counts when a team comment only quotes an approval in a code fence', async t => {
  const setup = fixture(t)
  const event = join(setup.directory, 'event.json')
  setup.put('event.json', JSON.stringify({ repository: { full_name: 'synthetic/example' }, pull_request: { number: 18, title: 'fix: synthetic check', body, draft: false, created_at: '2030-01-01T00:00:00Z', labels: [], head: { ref: branch, sha: setup.head }, base: { sha: setup.base } } }))
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  const fenced = { body: `The form is:\n\n\`\`\`\nReview: APPROVE ${setup.head} by example reviewer\n\`\`\``, user: { login: 'teammate', type: 'User' }, author_association: 'COLLABORATOR' }
  const approved = { state: 'APPROVED', commit_id: setup.head, body: '', user: { login: 'teammate', type: 'User' }, author_association: 'COLLABORATOR', submitted_at: '2030-01-02T00:00:00Z' }
  globalThis.fetch = async url => {
    const payload = /\/pulls\/\d+$/.test(url.pathname) ? { head: { sha: '0'.repeat(40) } }
      : url.pathname.endsWith('/issues/18/comments') ? [fenced]
      : url.pathname.endsWith('/pulls/18/reviews') ? [approved]
      : url.pathname.endsWith('/issues/42') ? { state: 'open' } : []
    return { ok: true, status: 200, json: async () => payload, headers: new Headers() }
  }
  const run = await runMain(['--event', event, '--repo-dir', setup.directory], { GITHUB_API_URL: 'https://api.example.invalid', GITHUB_TOKEN: 'synthetic-token-value' })
  assert.doesNotMatch(run.stdout, /FAIL review/, run.stdout)
  assert.match(run.stdout, /review: APPROVE/, run.stdout)
})
