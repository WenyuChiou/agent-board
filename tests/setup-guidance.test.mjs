import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { bootstrap, locales, fixture, terminal, succeeded } from './helpers/setup-fixture.mjs'

// Keep output/count contracts separate from terminal consent and failure flows (#1231).
// Every fixture still gets its own scratch home; no assertions or setup runs are shared.
test('setup bootstrap guidance stays identical to all three canonical string tables', () => {
  const tables = ['hooks/strings-en.ts', 'hooks/i18n.ts', 'hooks/strings-zh-cn.ts'].map(file => {
    const text = readFileSync(new URL('../' + file, import.meta.url), 'utf8')
    return JSON.parse(text.match(/  setupSummary: (\{[\s\S]*?\n  \}),/)[1])
  })
  assert.deepEqual(bootstrap, tables)
})

// Each agent a setup run names starts its own setup helper, two Node processes on Windows, and an apply starts it twice
// (a conflict check, then the writes): the CI time of this file is those starts (#2010). The next steps an apply prints are
// the ones its preview prints less the apply line, so English checks them after an apply and the other two languages, whose
// words come from the same tables, in a preview, which starts each helper once.
test('setup groups new sessions while retaining plugin restart instructions', () => {
  const hosts = { antigravity: 'Antigravity', cursor: 'Cursor', grok: 'Grok Build', muse: 'Muse Code', opencode: 'OpenCode', openclaw: 'OpenClaw', deepseek: 'DeepSeek' }
  for (const [index, lang] of locales.entries()) fixture(setup => {
    const said = setup('--agent', Object.keys(hosts).join(','), '--lang', lang, ...(lang === 'en' ? ['--apply'] : []))
    const start = bootstrap[index].start.replace('{agents}', Object.values(hosts).join(lang === 'en' ? ', ' : '、'))
    assert.equal(said.split(start).length - 1, 1)
    for (const host of ['opencode', 'openclaw', 'deepseek']) assert.ok(said.includes(bootstrap[index][host]), host)
  })
})

test('npm setup groups shared files, accurate counts, commands and sessions in every language', () => {
  for (const [index, lang] of locales.entries()) fixture((setup, { launch, env, root }) => {
    const bin = join(root, 'synthetic bin')
    mkdirSync(bin)
    const codex = join(bin, process.platform === 'win32' ? 'codex.cmd' : 'codex')
    writeFileSync(codex, 'synthetic', { mode: 0o755 })
    env.PATH = [bin, env.PATH].join(delimiter)
    const args = ['--agent', 'codex,hermes', '--lang', lang]
    // How setup was started decides its commands and its plans, not the language: checked once (#2010).
    if (lang === 'en') {
      const direct = setup(...args)
      assert.ok(direct.includes(process.execPath), direct)
      assert.doesNotMatch(direct, /npx @wenyuchiou\/agent-board/)
    }
    const plans = JSON.parse(launch(...args, '--json')).plans
    if (lang === 'en') assert.deepEqual(plans, JSON.parse(setup(...args, '--json')).plans)
    const common = new Set(plans[0].changes.map(change => change.file).filter(file => plans[1].changes.some(change => change.file === file)))
    assert.ok(common.size >= 4)
    const text = launch(...args)
    const lines = text.split(/\r?\n/)
    assert.ok(lines[0].startsWith(`${bootstrap[index].shared}:`), text)
    for (const file of common) {
      const shown = file.startsWith(`${env.HOME}/`) || file.startsWith(`${env.HOME}\\`) ? `~${file.slice(env.HOME.length)}` : file
      assert.equal(lines.filter(line => line === `  ${shown}`).length, 1, text)
      assert.ok(lines.slice(1, common.size + 1).includes(`  ${shown}`), text)
    }
    const ownCounts = []
    for (const [i, name] of ['Codex', 'Hermes Agent'].entries()) {
      const own = plans[i].changes.filter(change => !common.has(change.file))
      assert.ok(own.length > 0 && own.every(change => change.action === 'create'))
      ownCounts.push(own.length)
      const status = bootstrap[index].previewCreate.replace('{count}', own.length)
      assert.ok(lines.includes(`${name}: ${status}`), text)
    }
    const start = bootstrap[index].start.replace('{agents}', ['Codex', 'Hermes Agent'].join(lang === 'en' ? ', ' : '、'))
    const applied = launch(...args, '--apply')
    for (const [i, name] of ['Codex', 'Hermes Agent'].entries()) {
      const status = bootstrap[index].appliedCreate.replace('{count}', ownCounts[i])
      assert.ok(applied.split(/\r?\n/).includes(`${name}: ${status}`), applied)
    }
    assert.ok(applied.includes(`${bootstrap[index].shared}: ${bootstrap[index].appliedCreate.replace('{count}', common.size)}`), applied)
    for (const output of [text, applied]) {
      assert.equal(output.split(start).length - 1, 1, output)
      const quote = value => /^[\w./:@=-]+$/.test(value) ? value : process.platform === 'win32'
        ? `'${value.replaceAll("'", "''")}'` : `'${value.replaceAll("'", "'\\''")}'`
      const board = `npx @wenyuchiou/agent-board --home ${quote(env.HOME)} --data-dir ${quote(join(root, 'data'))} --progress-file ${quote(env.CLAUDE_PROGRESS_FILE)} --lang ${lang}`
      assert.ok(output.includes(`${board} --agent codex --codex-trust --codex-bin `))
      assert.ok(output.includes(`${board} --agent hermes --hermes-trust`))
      assert.ok(output.includes(bootstrap[index].board.replace('{command}', board)))
      assert.doesNotMatch(output, /& '/)
      assert.ok(!output.includes(process.execPath), output)
    }
    const repeated = launch(...args)
    for (const name of ['Codex', 'Hermes Agent']) assert.ok(repeated.includes(`${name}: ${bootstrap[index].ready}`), repeated)
  })
})

test('setup with one agent asks for one new session, without "each of"', () => {
  for (const [index, lang] of locales.entries()) fixture(setup => {
    const said = setup('--agent', 'hermes', '--lang', lang)
    assert.ok(said.includes(bootstrap[index].startOne.replace('{agents}', 'Hermes Agent')), said)
    assert.ok(!said.includes(bootstrap[index].start.replace('{agents}', 'Hermes Agent')), said)
  })
})

// setup --apply first says how many AIs it sets up, then each one as it finishes (#2314); its result follows those lines.
const applyResult = (text, agents) => text.split(/\r?\n/).slice(1 + agents)

test('setup separates newly created and updated files in its preview and apply (#1246)', () => fixture((setup, { env }) => {
  writeFileSync(join(env.CODEX_HOME, 'hooks.json'), '{"hooks":{},"synthetic":true}\n')
  const args = ['--agent', 'codex', '--lang', 'en']
  const plan = JSON.parse(setup(...args, '--json')).plans[0]
  const created = plan.changes.filter(change => change.action === 'create').length
  const updated = plan.changes.filter(change => change.action === 'update').length
  assert.ok(created > 0 && updated > 0)
  const line = setup(...args).split(/\r?\n/)[0]
  const previewCreateMsg = created === 1 ? bootstrap[0].previewCreateOne : bootstrap[0].previewCreate
  const previewUpdateMsg = updated === 1 ? bootstrap[0].previewOne : bootstrap[0].preview
  assert.ok(line.includes(previewCreateMsg.replace('{count}', created)), line)
  assert.ok(line.includes(previewUpdateMsg.replace('{count}', updated)), line)
  const appliedLine = applyResult(setup(...args, '--apply'), 1)[0]
  const appliedCreateMsg = created === 1 ? bootstrap[0].appliedCreateOne : bootstrap[0].appliedCreate
  const appliedUpdateMsg = updated === 1 ? bootstrap[0].appliedOne : bootstrap[0].applied
  assert.ok(appliedLine.includes(appliedCreateMsg.replace('{count}', created)), appliedLine)
  assert.ok(appliedLine.includes(appliedUpdateMsg.replace('{count}', updated)), appliedLine)
}))

test('a repeat preview when every agent is already set up omits first-time steps and lists only open ones (#1246)', () => fixture(setup => {
  const applied = setup('--agent', 'opencode', '--lang', 'en', '--apply')
  assert.match(applied, /created \d+ setup files/)
  assert.match(applied, /restart OpenCode/i)
  assert.match(applied, /Then start a new session/i)
  assert.match(applied, /Open the board:/i)

  const repeat = setup('--agent', 'opencode', '--lang', 'en')
  assert.match(repeat, /OpenCode: already set up/)
  assert.doesNotMatch(repeat, /restart OpenCode/i)
  assert.doesNotMatch(repeat, /Then start a new session/i)
  assert.doesNotMatch(repeat, /Open the board:/i)
  assert.match(repeat, /Claude Code: run claude plugin/i)
}))

// The READMEs' Quick start is two command blocks and three bullets; the option itself is in the setup guide.
// A README may give --no-open only inside the complete command that also has --html: with --no-open alone, an
// interactive terminal over SSH or without a display gets the terminal board, not a page.
test('the setup guide documents --html --no-open, and no README gives a command with --no-open but not --html (#1246)', () => {
  const setup = readFileSync(new URL('../docs/SETUP.md', import.meta.url), 'utf8')
  assert.match(setup, /`--html --no-open`/)
  assert.match(setup, /`--no-open` alone does not/)
  for (const file of ['README.md', 'README.zh-TW.md', 'README.zh-CN.md']) {
    const text = readFileSync(new URL('../' + file, import.meta.url), 'utf8')
    // Every code span and every shell line holds commands or a flag list; a span may join several commands
    // (`a && b`, `a; b`, `a | b`, `a & b`), so look at each command that holds the flag on its own.
    const pieces = [...text.matchAll(/`([^`\n]+)`/g)].map(match => match[1]).concat(text.split(/\r?\n/).filter(line => /^\s*(?:npx|agent-board|node)\b/.test(line)))
    // Match whole option tokens: a path such as ./--html is not the flag.
    const has = (command, flag) => command.split(/\s+/).includes(flag)
    const lacking = piece => piece.split(/&&|\|\||[;|&]/).filter(command => has(command, '--no-open') && !has(command, '--html'))
    for (const piece of pieces) assert.deepEqual(lacking(piece), [], `${file}: ${piece} gives --no-open without --html`)
    // A joined pair where only the first command has --html is caught, not passed as one span.
    assert.deepEqual(lacking('npx a --html && npx a --no-open'), [' npx a --no-open'])
    assert.deepEqual(lacking('npx a --html & npx a --no-open'), [' npx a --no-open'])
    // A path that merely contains the flag's spelling does not count as the flag.
    assert.deepEqual(lacking('npx a --data-dir ./--html --no-open'), ['npx a --data-dir ./--html --no-open'])
  }
})

// A pasted block cannot wait for a new session, so setup and the board command are separate blocks with the
// session step as one plain line between them (a Claude-only setup has no board script until that session starts).
test('every Quick start is the setup block, the new-session line, then the board block (no comment line)', () => {
  const lines = { 'README.md': 'Then open a new session of your agent and run:', 'README.zh-TW.md': '然後開一個 agent 的新對話，執行：', 'README.zh-CN.md': '然后开一个 agent 的新对话，运行：' }
  for (const [file, line] of Object.entries(lines)) {
    const text = readFileSync(new URL('../' + file, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
    const expected = '```sh\nnpx @wenyuchiou/agent-board@next setup\n```\n\n' + line + '\n\n```sh\nnpx @wenyuchiou/agent-board@next\n```\n'
    assert.ok(text.includes(expected), file)
    assert.doesNotMatch(text, /^# .*(?:session|對話|对话)/m, file)
  }
})

// The count hangs on the order of the two agents, and the language only on the words around it: English takes both
// orders, and each other language one, so every order still meets two languages (#2010).
test('the Antigravity apply summary accounts for every file counted by its preview', () => {
  const runs = [['en', 'cursor,antigravity'], ['en', 'antigravity,cursor'], ['zh-TW', 'cursor,antigravity'], ['zh-CN', 'antigravity,cursor']]
  assert.deepEqual([...new Set(runs.map(([lang]) => lang))], locales)
  for (const [lang, targets] of runs) fixture(setup => {
    const args = ['--agent', targets, '--lang', lang]
    const preview = setup(...args)
    const applied = applyResult(setup(...args, '--apply'), 2).join('\n')
    const counts = text => text.split(/\r?\n/).find(line => line.startsWith('Antigravity:')).match(/\d+/g)?.map(Number) ?? []
    const before = counts(preview)
    const after = counts(applied)
    assert.equal(before.length, 1)
    assert.ok(before[0] > 0)
    assert.equal(after.reduce((sum, n) => sum + n, 0), before[0], 'Antigravity preview/apply lost the files another selected agent already updated')
    const repeated = setup(...args)
    assert.ok(repeated.split(/\r?\n/).find(line => line.startsWith('Antigravity:')).includes(bootstrap[locales.indexOf(lang)].ready), repeated)
  })
})

// Two setup runs only: the bootstrap contract above checks all three canonical tables.
test('on Windows setup says to start cursor-agent from PowerShell, in its preview and after a yes (#1159)', () => {
  const isWindows = process.platform === 'win32'
  fixture(setup => {
    const preview = setup('--agent', 'cursor', '--lang', 'zh-TW')
    assert.equal(preview.includes(bootstrap[1].cursorWindows), isWindows, preview)
  })
  terminal(f => {
    const result = f.invoke(['--agent', 'cursor', '--lang', 'en'], 'y\n')
    succeeded(result)
    assert.equal(result.stdout.split('[Y/n] ').pop().includes(bootstrap[0].cursorWindows), isWindows, result.stdout)
  })
})

test('setup prints 1 setup file in the singular for a count of one in all six messages (#1270)', () => {
  const en = bootstrap[0]
  const keys = ['previewCreate', 'preview', 'previewRemove', 'appliedCreate', 'applied', 'appliedRemove']
  for (const key of keys) {
    const plural = en[key].replace('{count}', '1')
    const singular = en[`${key}One`].replace('{count}', '1')
    assert.equal(singular, en[key].replace('{count} setup files', '1 setup file'))
    assert.match(singular, /\b1 setup file\b/)
    assert.match(plural, /\b1 setup files\b/)
    assert.notEqual(singular, plural)
  }
  fixture((setup, { env }) => {
    setup('--agent', 'cursor', '--lang', 'en', '--apply')
    writeFileSync(join(env.HOME, '.cursor', 'hooks.json'), '{"version":1}\n')
    const preview = setup('--agent', 'cursor', '--lang', 'en')
    assert.match(preview, /would (?:create|update) 1 setup file\b/)
    assert.doesNotMatch(preview, /1 setup files\b/)
    const applied = setup('--agent', 'cursor', '--lang', 'en', '--apply')
    assert.match(applied, /(?:created|updated) 1 setup file\b/)
    assert.doesNotMatch(applied, /1 setup files\b/)
  })
})

test('a removal that changes one file says removed 1 setup file in the singular (#1270)', () => {
  fixture((setup, { env }) => {
    // The person's own Cursor hook, kept before setup and put back by hand after it, so the
    // removal has only the install record left to take away.
    const own = '{"version":1,"hooks":{"stop":[{"command":"echo synthetic"}]}}\n'
    mkdirSync(join(env.HOME, '.cursor'))
    writeFileSync(join(env.HOME, '.cursor', 'hooks.json'), own)
    setup('--agent', 'cursor', '--lang', 'en', '--apply')
    setup('--agent', 'muse', '--lang', 'en', '--apply')
    writeFileSync(join(env.HOME, '.cursor', 'hooks.json'), own)
    const preview = setup('--agent', 'cursor', '--lang', 'en', '--remove')
    assert.match(preview, /would remove 1 setup file\b/)
    assert.doesNotMatch(preview, /1 setup files\b/)
    const applied = setup('--agent', 'cursor', '--lang', 'en', '--remove', '--apply')
    assert.match(applied, /removed 1 setup file\b/)
    assert.doesNotMatch(applied, /1 setup files\b/)
  })
})

test('a trust command names an explicit home and omits the default home (#1303)', () => {
  fixture((setup, { env, root }) => {
    const bin = join(root, 'synthetic bin')
    mkdirSync(bin)
    const codex = join(bin, process.platform === 'win32' ? 'codex.cmd' : 'codex')
    writeFileSync(codex, 'synthetic', { mode: 0o755 })
    const installer = fileURLToPath(new URL('../scripts/setup-agent.mjs', import.meta.url))
    // An explicit home other than the account's own, with no CODEX_HOME to fall back on:
    // the trust step must name it, or the command would approve the default home instead.
    const elsewhere = join(root, 'elsewhere-home')
    mkdirSync(elsewhere, { recursive: true })
    const { CODEX_HOME: _codexHome, ...withoutCodexHome } = env
    const named = spawnSync(process.execPath, [installer, '--home', elsewhere, '--agent', 'codex', '--codex-bin', codex, '--lang', 'en', '--data-dir', join(root, 'data'), '--progress-file', env.CLAUDE_PROGRESS_FILE], { env: withoutCodexHome, encoding: 'utf8', windowsHide: true })
    assert.equal(named.status, 0, named.stderr)
    assert.match(named.stdout, /--home .* --codex-trust --codex-bin/, `the trust command names the home\n${named.stdout}`)
    assert.ok(named.stdout.includes(elsewhere), `the trust command names this home\n${named.stdout}`)
    // Without --home the command stays as before: HOME is the scratch home, so it is the default.
    const plain = spawnSync(process.execPath, [installer, '--agent', 'codex', '--codex-bin', codex, '--lang', 'en', '--data-dir', join(root, 'data'), '--progress-file', env.CLAUDE_PROGRESS_FILE], { env, encoding: 'utf8', windowsHide: true })
    assert.equal(plain.status, 0, plain.stderr)
    assert.doesNotMatch(plain.stdout, /--home /, `no --home for the default home\n${plain.stdout}`)
    assert.match(plain.stdout, /--codex-trust --codex-bin/, `the trust step is still there\n${plain.stdout}`)
  })
})

// A Codex directory whose name holds a curly apostrophe: PowerShell ends a single-quoted
// string at the curly quotes too, so the printed trust command must double it (#1303).
test('a trust command for a Codex directory with a curly apostrophe parses in PowerShell (#1303)', { skip: process.platform !== 'win32' && 'Windows only' }, () => {
  fixture((setup, { env, root }) => {
    const bin = join(root, 'synthetic bin')
    mkdirSync(bin)
    const codex = join(bin, 'codex.cmd')
    writeFileSync(codex, 'synthetic', { mode: 0o755 })
    const dir = join(root, 'Codex\u2019s Home')
    mkdirSync(dir, { recursive: true })
    const said = setup('--agent', 'codex', '--codex-dir', dir, '--codex-bin', codex, '--lang', 'en')
    // The trust command itself must carry the selected directory: a whole-output
    // check could match the apply step while the trust command omits --codex-dir.
    const command = /preview with (.+ --codex-trust --codex-bin .+?), then run it again/.exec(said)?.[1]
    assert.ok(command, `the output carries the trust command\n${said}`)
    // Parse the --codex-dir argument out of the captured trust command and compare it
    // with the selected directory, undoing the doubled quotes PowerShell needs: the
    // printed directory doubles the curly apostrophe, like the straight one.
    const captured = /(?:^|\s)--codex-dir '((?:[^'\u2018\u2019\u201A\u201B]|['\u2018\u2019\u201A\u201B]{2})*)'/.exec(command)?.[1]
    assert.ok(captured !== undefined, `the trust command names a Codex directory\n${command}`)
    assert.equal(captured.replace(/(['\u2018\u2019\u201A\u201B])\1/g, '$1'), dir, `the trust command names the selected directory\n${command}`)
    // And the printed command parses in PowerShell instead of ending the string at the apostrophe.
    const file = join(root, 'trust-command.txt')
    writeFileSync(file, command)
    const script = `$t = $null; $e = $null; [System.Management.Automation.Language.Parser]::ParseInput([System.IO.File]::ReadAllText('${file.replaceAll("'", "''")}'), [ref]$t, [ref]$e) | Out-Null; if ($e) { $e | ForEach-Object { Write-Error $_.Message }; exit 1 }`
    const parsed = spawnSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8', windowsHide: true })
    assert.equal(parsed.status, 0, parsed.stdout + parsed.stderr)
  })
})
