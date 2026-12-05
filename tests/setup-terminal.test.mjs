import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { bootstrap, locales, terminal, succeeded, claudeCalls, pluginCommands, assertTrusted } from './helpers/setup-fixture.mjs'

// #2146: after a yes the parts that succeeded share one "Set up:" line, a failed part keeps its own line, and the next steps
// follow with no heading or numbers.
const afterYes = stdout => stdout.split('[Y/n] ').pop()
const isSetUp = (stdout, part) => (stdout.match(/^Set up: (.*)\.$/m)?.[1] ?? '').split(', ').includes(part)
// These behavioral cases retain fresh homes and the real setup command for every run.
// They have their own CI file budget, away from the multi-language output/count cases (#1231). The next steps for a board
// script, command or skill that waits or changes while setup waits are in setup-next-steps.test.mjs (#1698, #2012).
test('terminal setup accepts one yes for files, Codex and Hermes trust, and both Claude plugin commands', () => terminal(f => {
  const result = f.invoke(['--agent', 'codex,hermes', '--lang', 'en'], 'yes\n')
  succeeded(result)
  assert.equal(result.stdout.split('Set these up? [Y/n]').length - 1, 1)
  assert.doesNotMatch(result.stdout, /This will:/)
  assert.match(result.stdout, /Ask Codex at .* whether it still trusts the board's hooks, and approve them if not[\s\S]*Approve the board's hooks in Hermes Agent[\s\S]*Install the Claude Code plugin/)
  for (const part of ['Codex', 'Hermes Agent', 'Claude Code plugin']) assert.ok(isSetUp(result.stdout, part), result.stdout)
  assertTrusted(f, result.stdout)
  assert.doesNotMatch(afterYes(result.stdout), /^Approve the board's hooks in Codex: failed\./m)
  assert.deepEqual(claudeCalls(f), pluginCommands)
  const next = afterYes(result.stdout)
  assert.match(next, /^Open a new session in each of: Codex, Hermes Agent, Claude Code\.$/m)
  // Each agent is named with its own way to open the board, on one line: Codex by $agent-board, Hermes Agent by its skill.
  assert.match(next, /^Then type \/agent-board in Claude Code\. In Codex, type \$agent-board\. In Hermes Agent, ask it to run the Agent Board skill\.$/m)
  assert.doesNotMatch(next, /in any of them/)
  assert.doesNotMatch(next, /--trust|--codex-trust|--hermes-trust|claude plugin/)
}))

test('terminal Enter means yes and the question is translated in all three languages', () => {
  for (const [i, lang] of locales.entries()) terminal(f => {
    const result = f.invoke(['--agent', 'cursor', '--lang', lang])
    succeeded(result)
    assert.ok(result.stdout.includes(bootstrap[i].question))
    assert.equal(existsSync(join(f.root, 'data', 'install-cursor.json')), true)
    assert.deepEqual(claudeCalls(f), pluginCommands)
  })
})

test('terminal setup --apply writes files only and leaves hook approval and the plugin to a typed yes', () => terminal(f => {
  const result = f.invoke(['--agent', 'codex,hermes,opencode,openclaw', '--lang', 'en', '--apply'], 'y\n')
  succeeded(result)
  assert.doesNotMatch(result.stdout, /Set these up\?|This will:/)
  assert.equal(existsSync(join(f.root, 'data', 'install-codex.json')), true)
  assert.equal(existsSync(join(f.env.HERMES_HOME, 'shell-hooks-allowlist.json')), false)
  assert.equal(f.commands.calls().some(call => call.method === 'config/batchWrite'), false)
  assert.deepEqual(claudeCalls(f), [])
  const next = result.stdout.split('Next steps:')[1]
  assert.match(next, /--codex-trust --codex-bin/)
  assert.match(next, /--hermes-trust/)
  assert.match(next, /claude plugin install agent-board@agent-board/)
  for (const host of ['opencode', 'openclaw']) assert.ok(next.includes(bootstrap[0][host]))
}))

test('terminal setup skips "marketplace add" when Claude Code already knows the marketplace', () => terminal(f => {
  mkdirSync(join(f.env.CLAUDE_CONFIG_DIR, 'plugins'), { recursive: true })
  writeFileSync(join(f.env.CLAUDE_CONFIG_DIR, 'plugins', 'known_marketplaces.json'), JSON.stringify({ 'agent-board': { source: { source: 'github', repo: 'WenyuChiou/agent-board' } } }))
  const result = f.invoke(['--agent', 'cursor', '--lang', 'en'], 'y\n')
  succeeded(result)
  assert.deepEqual(claudeCalls(f), [pluginCommands[1]])
  assert.doesNotMatch(result.stdout, /Claude Code marketplace:/)
  assert.ok(isSetUp(result.stdout, 'Claude Code plugin'), result.stdout)
}))

test('a Claude plugin install that exits 0 without installing the plugin is reported as failed', () => terminal(f => {
  f.env.AGENT_BOARD_TEST_CLAUDE_FAIL = 'silent'
  const result = f.invoke(['--agent', 'cursor', '--lang', 'en'], 'y\n')
  succeeded(result)
  assert.match(result.stdout, /Claude Code plugin: failed\. Run: claude plugin install agent-board@agent-board/)
  assert.doesNotMatch(afterYes(result.stdout).split('\n').filter(line => !line.includes(': failed. Run: ')).join('\n'), /Claude Code/)
}))

test('an agent whose files fail reports its hook approval as not done, with the command to run', () => terminal(f => {
  // The preload makes only the Codex file write fail; the preview and Hermes Agent are untouched.
  const preload = join(f.root, 'fail-codex-apply.cjs')
  writeFileSync(preload, "const a = process.argv; if ((a[1] || '').endsWith('setup-codex.mjs') && a.includes('--apply') && a[a.indexOf('--agent') + 1] === 'codex') { process.stderr.write(JSON.stringify({ error: { code: 'SYNTHETIC', message: 'synthetic write failure' } }) + '\\n'); process.exit(2) }\n")
  f.env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`
  const result = f.invoke(['--agent', 'codex,hermes', '--lang', 'en'], 'y\n')
  assert.ifError(result.error)
  assert.equal(result.status, 1, result.stdout)
  assert.match(result.stdout, /Codex files: failed\./)
  assert.match(result.stdout, /Approve the board's hooks in Codex: failed\. Run: .*--codex-trust/)
  // Hermes Agent's files and approval succeeded: it is named on the one line of what was set up, and has no line of its own.
  assert.ok(isSetUp(result.stdout, 'Hermes Agent'), result.stdout)
  assert.doesNotMatch(result.stdout, /Hermes Agent[^\n]*: failed/)
  assert.equal(f.commands.calls().some(call => call.method === 'config/batchWrite'), false)
}))

test('a failed Claude plugin part keeps files and both trust applies and does not skip the other plugin command', () => {
  for (const failure of ['marketplace', 'install', 'all']) terminal(f => {
    f.env.AGENT_BOARD_TEST_CLAUDE_FAIL = failure
    const result = f.invoke(['--agent', 'codex,hermes', '--lang', 'en'])
    succeeded(result)
    assertTrusted(f)
    assert.deepEqual(claudeCalls(f), pluginCommands)
    if (failure !== 'install') assert.match(result.stdout, /Claude Code marketplace: failed\. Run: claude plugin marketplace add WenyuChiou\/agent-board/)
    if (failure !== 'marketplace') assert.match(result.stdout, /Claude Code plugin: failed\. Run: claude plugin install agent-board@agent-board/)
    assert.ok(isSetUp(result.stdout, 'Codex') && isSetUp(result.stdout, 'Hermes Agent'), result.stdout)
  })
})

test('terminal setup with no Codex program promises no Codex approval, says it needs the path, and reads no failure (#1801)', () => terminal(f => {
  const result = f.invoke(['--agent', 'codex', '--lang', 'en'], 'y\n')
  succeeded(result)
  const [asked, after = ''] = result.stdout.split('Set these up? [Y/n]')
  assert.doesNotMatch(asked, /Approve the board's hooks in Codex|Ask Codex at/, `the list does not promise the approval\n${result.stdout}`)
  assert.match(asked, /Codex: setup could not find Codex\. Approving the board's hooks needs its full path.*--codex-trust --codex-bin '<full path to codex>'/, `before the question, the approval's path is named\n${result.stdout}`)
  assert.ok(isSetUp(after, 'Codex'), result.stdout)
  assert.doesNotMatch(result.stdout, /failed/, `nothing reads failed\n${result.stdout}`)
  assert.match(after, /--codex-trust --codex-bin '<full path to codex>'/, `the next steps keep the approval command\n${result.stdout}`)
  assert.equal(f.commands.calls().length, 0)
}, []))

test('a failed Codex trust part keeps Hermes trust and the Claude plugin installation', () => terminal(f => {
  f.env.AGENT_BOARD_TEST_CODEX_FAIL = '1'
  const result = f.invoke(['--agent', 'codex,hermes', '--lang', 'en'])
  succeeded(result)
  assert.match(result.stdout, /Approve the board's hooks in Codex: failed\. Run: .*--codex-trust --apply --codex-bin /)
  assert.doesNotMatch(result.stdout, /Hermes Agent[^\n]*: failed/)
  assert.equal(existsSync(join(f.env.HERMES_HOME, 'shell-hooks-allowlist.json')), true)
  assert.deepEqual(claudeCalls(f), pluginCommands)
}))

test('a conflicting agent is skipped once, with its retry command, while the other agent and plugin parts still finish', () => terminal(f => {
  writeFileSync(join(f.env.CODEX_HOME, 'hooks.json'), 'synthetic conflicting file')
  const result = f.invoke(['--agent', 'codex,hermes', '--lang', 'en'])
  assert.ifError(result.error)
  // As without a terminal, setup exits nonzero only when every selected agent is skipped.
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /Codex: skipped: /)
  assert.match(result.stdout, /Retry after fixing the conflicting files: .*--agent codex --apply/)
  assert.doesNotMatch(result.stdout, /Codex files:/)
  assert.equal(readFileSync(join(f.env.CODEX_HOME, 'hooks.json'), 'utf8'), 'synthetic conflicting file')
  assert.equal(existsSync(join(f.env.HERMES_HOME, 'shell-hooks-allowlist.json')), true)
  assert.deepEqual(claudeCalls(f), pluginCommands)
  assert.equal(f.commands.calls().some(call => call.program === 'codex'), false)
}))

test('terminal no and end of input write nothing and retain the manual apply step', () => {
  for (const answer of ['n\n', '']) terminal(f => {
    const result = f.invoke(['--agent', 'codex,hermes', '--lang', 'en'], answer)
    succeeded(result)
    assert.match(result.stdout, /Apply these changes: .*--apply/)
    assert.equal(existsSync(join(f.root, 'data')), false)
    assert.equal(existsSync(join(f.env.CODEX_HOME, 'hooks.json')), false)
    assert.equal(existsSync(join(f.env.HERMES_HOME, 'shell-hooks-allowlist.json')), false)
    assert.equal(existsSync(join(f.env.CLAUDE_CONFIG_DIR, 'plugins')), false)
    assert.deepEqual(f.commands.calls(), [])
  })
})

test('piped setup previews and applies only files while retaining manual trust and plugin guidance', () => terminal(f => {
  delete f.env.AGENT_BOARD_SETUP_TTY
  const preview = f.invoke(['--agent', 'codex,hermes', '--lang', 'en'])
  succeeded(preview)
  assert.doesNotMatch(preview.stdout, /Set these up\?|This will:/)
  assert.equal(existsSync(join(f.root, 'data')), false)
  const applied = f.invoke(['--agent', 'codex,hermes', '--lang', 'en', '--apply'])
  succeeded(applied)
  assert.match(applied.stdout, /--codex-trust --codex-bin/)
  assert.match(applied.stdout, /--hermes-trust/)
  assert.match(applied.stdout, /claude plugin install agent-board@agent-board/)
  assert.equal(existsSync(join(f.root, 'data', 'install-codex.json')), true)
  assert.equal(existsSync(join(f.env.HERMES_HOME, 'shell-hooks-allowlist.json')), false)
  assert.deepEqual(f.commands.calls(), [])
}))

test('JSON setup ignores the terminal test seam and applies files without trust or plugin commands', () => terminal(f => {
  for (const extra of [[], ['--apply']]) {
    const result = f.invoke(['--agent', 'codex,hermes', '--lang', 'en', '--json', ...extra])
    succeeded(result)
    assert.equal(JSON.parse(result.stdout).applied, extra.length > 0)
    assert.equal(existsSync(join(f.root, 'data', 'install-codex.json')), extra.length > 0)
    assert.equal(existsSync(join(f.env.HERMES_HOME, 'shell-hooks-allowlist.json')), false)
    assert.deepEqual(f.commands.calls(), [])
  }
}))

test('an unchanged terminal setup asks only the one Codex question and repeats no approval or installation that already succeeded (#2195)', () => terminal(f => {
  const args = ['--agent', 'codex,hermes', '--lang', 'en']
  succeeded(f.invoke(args, 'y\n'))
  assertTrusted(f)
  f.commands.clear()
  const result = f.invoke(args, 'y\n')
  succeeded(result)
  // Codex's trust is not known before the yes (#2195), so the one question left is whether it still trusts the hooks.
  assert.equal(result.stdout.split('Set these up? [Y/n]').length - 1, 1)
  assert.match(result.stdout, /Ask Codex at .* whether it still trusts the board's hooks, and approve them if not/)
  // Codex keeping its trust is a success: it is on the one line of what was set up, with no line of its own (#2146).
  assert.doesNotMatch(result.stdout, /Codex: the board's hooks are still trusted\./)
  assert.ok(isSetUp(result.stdout, 'Codex'), result.stdout)
  assert.doesNotMatch(result.stdout, /Approve the board's hooks|Install the Claude Code plugin|failed/)
  assert.equal(f.commands.calls().some(call => call.method === 'config/batchWrite'), false)
  assert.deepEqual(claudeCalls(f), [])
}))

test('terminal setup installs the plugin when only Claude Code is present', () => terminal(f => {
  for (const name of ['CODEX_HOME', 'GROK_HOME', 'HERMES_HOME', 'OPENCODE_CONFIG_DIR', 'OPENCLAW_STATE_DIR', 'DSH_HOME']) rmSync(f.env[name], { recursive: true, force: true })
  const result = f.invoke(['--lang', 'en'])
  succeeded(result)
  assert.match(result.stdout, /Install the Claude Code plugin/)
  assert.match(result.stdout, /Open a new session in Claude Code\.\r?\nThen type \/agent-board there\./)
  assert.deepEqual(claudeCalls(f), pluginCommands)
  assert.equal(existsSync(join(f.root, 'data')), false)
}, ['claude']))

const copiedClaudeSettings = f => {
  for (const name of ['CODEX_HOME', 'GROK_HOME', 'HERMES_HOME', 'OPENCODE_CONFIG_DIR', 'OPENCLAW_STATE_DIR', 'DSH_HOME']) rmSync(f.env[name], { recursive: true, force: true })
  writeFileSync(join(f.env.CLAUDE_CONFIG_DIR, 'settings.json'), JSON.stringify({ enabledPlugins: { 'agent-board@agent-board': true }, synthetic: 'keep' }))
}

test('a copied Claude enable setting still asks once and installs before reporting success', () => terminal(f => {
  copiedClaudeSettings(f)
  const result = f.invoke(['--lang', 'en'])
  succeeded(result)
  assert.equal(result.stdout.split('Set these up? [Y/n]').length - 1, 1)
  assert.deepEqual(claudeCalls(f), pluginCommands)
  assert.ok(isSetUp(result.stdout, 'Claude Code plugin'), result.stdout)
  assert.match(result.stdout, /Open a new session in Claude Code\./)
  assert.equal(existsSync(join(f.env.CLAUDE_CONFIG_DIR, 'plugins', 'installed_plugins.json')), true)
  assert.equal(JSON.parse(readFileSync(join(f.env.CLAUDE_CONFIG_DIR, 'settings.json'), 'utf8')).synthetic, 'keep')
  f.commands.clear()
  const repeated = f.invoke(['--lang', 'en'])
  succeeded(repeated)
  assert.doesNotMatch(repeated.stdout, /Set these up\?|Install the Claude Code plugin/)
  assert.deepEqual(claudeCalls(f), [])
}, ['claude']))

test('a copied Claude enable setting cannot make a silent plugin installation count as done', () => terminal(f => {
  copiedClaudeSettings(f)
  f.env.AGENT_BOARD_TEST_CLAUDE_FAIL = 'silent'
  const result = f.invoke(['--lang', 'en'])
  succeeded(result)
  assert.deepEqual(claudeCalls(f), pluginCommands)
  assert.match(result.stdout, /Claude Code plugin: failed\. Run: claude plugin install agent-board@agent-board/)
  assert.doesNotMatch(result.stdout, /Set up: [^\n]*Claude Code plugin|Open a new session in Claude Code\./)
  assert.equal(existsSync(join(f.env.CLAUDE_CONFIG_DIR, 'plugins', 'installed_plugins.json')), false)
}, ['claude']))

const installedClaude = f => {
  copiedClaudeSettings(f)
  const directory = join(f.env.CLAUDE_CONFIG_DIR, 'plugins')
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'agent-board@agent-board': [{ scope: 'user' }] } }))
}

const disabledClaude = (f, hasReceipt = true) => {
  if (hasReceipt) installedClaude(f)
  else copiedClaudeSettings(f)
  writeFileSync(join(f.env.CLAUDE_CONFIG_DIR, 'settings.json'), JSON.stringify({ enabledPlugins: { 'agent-board@agent-board': false }, synthetic: 'keep' }))
}
const enableCommand = 'claude plugin enable agent-board@agent-board --scope user'
const assertDisabledGuidance = (f, result, index) => {
  succeeded(result)
  assert.ok(result.stdout.includes(enableCommand), 'a disabled plugin needs a manual enable instruction, not a ready-session claim')
  assert.ok(result.stdout.includes(bootstrap[index].enablePlugin.replace('{command}', enableCommand)))
  const settings = JSON.parse(readFileSync(join(f.env.CLAUDE_CONFIG_DIR, 'settings.json'), 'utf8'))
  assert.equal(settings.enabledPlugins['agent-board@agent-board'], false, 'setup must preserve the disabled preference')
  assert.equal(settings.synthetic, 'keep')
}

for (const [index, lang] of locales.entries()) {
  test('an installed Claude-only repeat gives session guidance instead of reinstall instructions in ' + lang, () => terminal(f => {
    installedClaude(f)
    const result = f.invoke(['--lang', lang])
    succeeded(result)
    assert.ok(!result.stdout.includes(bootstrap[index].plugin), 'the installed plugin must not be offered for installation again')
    assert.ok(result.stdout.includes(bootstrap[index].openOne.replace('{agents}', 'Claude Code')))
    assert.ok(result.stdout.includes(bootstrap[index].thenBoardOne))
    assert.deepEqual(claudeCalls(f), [])
    assert.equal(JSON.parse(readFileSync(join(f.env.CLAUDE_CONFIG_DIR, 'settings.json'), 'utf8')).synthetic, 'keep')
    assert.equal(existsSync(join(f.root, 'data')), false)
  }, ['claude']))

  test('a files-only setup keeps installed Claude out of plugin instructions in ' + lang, () => terminal(f => {
    installedClaude(f)
    const result = f.invoke(['--agent', 'grok', '--lang', lang, '--apply'])
    succeeded(result)
    assert.ok(!result.stdout.includes(bootstrap[index].plugin), 'another selected agent must not reintroduce Claude install guidance')
    const agents = ['Grok Build', 'Claude Code'].join(lang === 'en' ? ', ' : '、')
    assert.ok(result.stdout.includes(bootstrap[index].start.replace('{agents}', agents)))
    assert.deepEqual(claudeCalls(f), [], 'files-only setup must not run plugin commands')
    assert.equal(JSON.parse(readFileSync(join(f.env.CLAUDE_CONFIG_DIR, 'settings.json'), 'utf8')).synthetic, 'keep')
  }, ['claude']))

  test('a disabled installed Claude-only repeat gives manual enable guidance in ' + lang, () => terminal(f => {
    disabledClaude(f)
    const result = f.invoke(['--lang', lang])
    assertDisabledGuidance(f, result, index)
    assert.ok(!result.stdout.includes(bootstrap[index].openOne.replace('{agents}', 'Claude Code')))
    assert.doesNotMatch(result.stdout, /claude plugin install agent-board@agent-board/)
    assert.deepEqual(claudeCalls(f), [])
  }, ['claude']))

  test('a files-only setup preserves a disabled Claude preference in ' + lang, () => terminal(f => {
    disabledClaude(f)
    const result = f.invoke(['--agent', 'grok', '--lang', lang, '--apply'])
    assertDisabledGuidance(f, result, index)
    assert.ok(result.stdout.includes(bootstrap[index].startOne.replace('{agents}', 'Grok Build')))
    assert.doesNotMatch(result.stdout, /claude plugin install agent-board@agent-board/)
    assert.deepEqual(claudeCalls(f), [])
  }, ['claude']))
}

test('consenting to another agent does not report a disabled installed Claude plugin ready', () => terminal(f => {
  disabledClaude(f)
  const result = f.invoke(['--agent', 'grok', '--lang', 'en'])
  assertDisabledGuidance(f, result, 0)
  assert.match(result.stdout, /Open a new session in Grok Build\./)
  assert.doesNotMatch(result.stdout, /Open a new session in each of:.*Claude Code/)
  assert.deepEqual(claudeCalls(f), [])
}, ['claude']))

test('a successful installation with a disabled preference still requires manual enabling', () => terminal(f => {
  disabledClaude(f, false)
  const result = f.invoke(['--lang', 'en'])
  assertDisabledGuidance(f, result, 0)
  assert.deepEqual(claudeCalls(f), pluginCommands)
  assert.ok(isSetUp(result.stdout, 'Claude Code plugin'), result.stdout)
  assert.doesNotMatch(result.stdout, /Open a new session in Claude Code\./)
}, ['claude']))

// #2146: the terminal preview is one line per AI and per approval before one question, and a yes prints 3 lines or less when
// every part succeeds. The files are behind --verbose; the Antigravity sidecar is never asked about.
const linesOf = text => text.split(/\r?\n/).filter(line => line.trim() !== '')
const previewOf = stdout => linesOf(`${stdout.split('[Y/n] ')[0]}[Y/n]`)

test('terminal setup preview is one line per AI and per approval, with no file list and no "This will:" block', () => terminal(f => {
  const result = f.invoke(['--agent', 'codex,hermes', '--lang', 'en'], 'n\n')
  succeeded(result)
  const preview = previewOf(result.stdout)
  assert.equal(result.stdout.split('[Y/n]').length - 1, 1, result.stdout)
  assert.ok(preview.every(line => !line.startsWith('  ') && !line.startsWith('- ')), result.stdout)
  assert.doesNotMatch(result.stdout, /This will:/)
  for (const heading of [/^Shared: would create \d+ setup files?$/, /^Codex: would create \d+ setup files?/, /^Hermes Agent: would create \d+ setup files?/]) assert.equal(preview.filter(line => heading.test(line)).length, 1, result.stdout)
  assert.equal(preview.filter(line => /^Ask Codex at .* whether it still trusts the board's hooks, and approve them if not$/.test(line)).length, 1, result.stdout)
  assert.equal(preview.filter(line => line === "Approve the board's hooks in Hermes Agent").length, 1, result.stdout)
  assert.equal(preview.filter(line => line === 'Install the Claude Code plugin').length, 1, result.stdout)
  assert.equal(preview.at(-1), 'Set these up? [Y/n]', result.stdout)
  assert.equal(existsSync(join(f.root, 'data')), false)
}))

test('--verbose brings the file list back in terminal setup, with one question', () => terminal(f => {
  const result = f.invoke(['--agent', 'codex,hermes', '--lang', 'en', '--verbose'], 'n\n')
  succeeded(result)
  assert.ok(previewOf(result.stdout).some(line => line.startsWith('  ') && line.endsWith(join('CODEX_HOME', 'hooks.json'))), result.stdout)
  assert.doesNotMatch(result.stdout, /This will:/)
  assert.equal(result.stdout.split('[Y/n]').length - 1, 1, result.stdout)
}))

test('terminal setup prints 3 lines or less after a yes when every part succeeds', () => terminal(f => {
  const result = f.invoke(['--agent', 'codex,hermes', '--lang', 'en'], 'y\n')
  succeeded(result)
  // The stand-in Codex names no version, so one line says to update Codex: that is advice, not a part. It is counted: the
  // parts take 3 lines, and that line is the one more.
  const after = linesOf(afterYes(result.stdout))
  const advice = 'Codex: names no version, so the board reads it as older than the 0.169.0 that messages from the board need: update Codex to 0.169.0 or newer'
  assert.equal(after.length, 4, `${after.length} lines\n${result.stdout}`)
  assert.equal(after.filter(line => line === advice).length, 1, result.stdout)
  const parts = after.filter(line => line !== advice)
  assert.equal(parts.length, 3, result.stdout)
  assert.deepEqual(parts, [
    'Set up: Codex, Hermes Agent, Claude Code plugin.',
    'Open a new session in each of: Codex, Hermes Agent, Claude Code.',
    'Then type /agent-board in Claude Code. In Codex, type $agent-board. In Hermes Agent, ask it to run the Agent Board skill.',
  ], result.stdout)
  assert.doesNotMatch(result.stdout, /: done\.|Next steps:|--codex-trust|--hermes-trust|claude plugin/)
  assertTrusted(f)
  assert.deepEqual(claudeCalls(f), pluginCommands)
}))

test('a failed part keeps its line and retry command while the parts that succeeded share one line', () => terminal(f => {
  const preload = join(f.root, 'fail-codex-apply.cjs')
  writeFileSync(preload, "const a = process.argv; if ((a[1] || '').endsWith('setup-codex.mjs') && a.includes('--apply') && a[a.indexOf('--agent') + 1] === 'codex') { process.stderr.write(JSON.stringify({ error: { code: 'SYNTHETIC', message: 'synthetic write failure' } }) + '\\n'); process.exit(2) }\n")
  f.env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`
  const result = f.invoke(['--agent', 'codex,hermes', '--lang', 'en'], 'y\n')
  assert.equal(result.status, 1, result.stdout)
  const after = afterYes(result.stdout)
  assert.match(after, /^Codex files: failed\. Run: \S.*--agent codex --apply$/m)
  assert.match(after, /^Approve the board's hooks in Codex: failed\. Run: .*--codex-trust/m)
  assert.ok(isSetUp(after, 'Hermes Agent') && !isSetUp(after, 'Codex'), result.stdout)
  assert.doesNotMatch(after, /Hermes Agent[^\n]*: (?:done|failed)/)
  assert.equal(f.commands.calls().some(call => call.method === 'config/batchWrite'), false)
}))

test('terminal setup preview names an edited file without --verbose and lists no other file', () => terminal(f => {
  writeFileSync(join(f.env.CODEX_HOME, 'hooks.json'), 'synthetic conflicting file')
  const result = f.invoke(['--agent', 'codex,hermes', '--lang', 'en'], 'y\n')
  assert.equal(result.status, 0, result.stderr)
  const preview = previewOf(result.stdout)
  assert.ok(preview.some(line => line.startsWith('Codex: skipped: ') && line.includes(join('CODEX_HOME', 'hooks.json'))), result.stdout)
  assert.ok(preview.every(line => !line.startsWith('  ')), result.stdout)
  assert.match(afterYes(result.stdout), /Retry after fixing the conflicting files: .*--agent codex --apply/)
  assert.equal(readFileSync(join(f.env.CODEX_HOME, 'hooks.json'), 'utf8'), 'synthetic conflicting file')
  assert.ok(isSetUp(result.stdout, 'Hermes Agent'), result.stdout)
}))

test('terminal setup with no Codex program names the approval command once before the question and once after, in 4 lines or less', () => terminal(f => {
  const result = f.invoke(['--agent', 'codex', '--lang', 'en'], 'y\n')
  succeeded(result)
  const [asked, after] = [result.stdout.split('[Y/n] ')[0], afterYes(result.stdout)]
  assert.equal(linesOf(asked).filter(line => line.includes("--codex-trust --codex-bin '<full path to codex>'")).length, 1, result.stdout)
  assert.equal(linesOf(after).filter(line => line.includes("--codex-trust --codex-bin '<full path to codex>'")).length, 1, result.stdout)
  assert.ok(linesOf(after).length <= 4, result.stdout)
  assert.doesNotMatch(result.stdout, /failed/)
}, []))

test('terminal setup never asks the sidecar question, and a plain yes writes no sidecar', () => terminal(f => {
  mkdirSync(join(f.env.HOME, '.gemini', 'antigravity'), { recursive: true })
  const result = f.invoke(['--agent', 'antigravity', '--lang', 'en'], 'y\ny\n')
  succeeded(result)
  assert.ok(!result.stdout.includes('[y/N]'), result.stdout)
  assert.doesNotMatch(result.stdout, /Antigravity sidecar|asked next/)
  assert.ok(isSetUp(result.stdout, 'Antigravity'), result.stdout)
  assert.equal(existsSync(join(f.env.HOME, '.gemini', 'config', 'sidecars', 'agent-board')), false)
}))

// Hermes's approval and the plugin install answer the same way on any runner: no Codex is asked, so no Codex timeout or
// version probe can add a line in one language and not another.
test('zh-TW and zh-CN terminal setup keep the English line counts', () => {
  const counts = {}
  for (const [i, lang] of locales.entries()) terminal(f => {
    const result = f.invoke(['--agent', 'hermes', '--lang', lang], 'y\n')
    succeeded(result)
    const [asked, after] = result.stdout.split(bootstrap[i].question)
    assert.doesNotMatch(result.stdout, /This will:|會做這幾件事：|会做这几件事：/)
    counts[lang] = [linesOf(asked).length, linesOf(after).length]
    assert.ok(!f.commands.calls().some(call => call.program === 'codex'), result.stdout)
  }, ['hermes', 'claude'])
  assert.deepEqual([counts['zh-TW'], counts['zh-CN']], [counts.en, counts.en], JSON.stringify(counts))
})
