import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HOSTS, planUpdate, renderCommand } from '../scripts/install-place.mjs'
import { setupAgents } from '../scripts/setup-discovery.mjs'

// #1790: where an install is and what updates it, decided from its records alone, with made-up folders and no package start.
const posix = (exists = () => true) => ({ home: '/home/u', platform: 'linux', exists })
const root = '/home/u/.agent-board'
const shared = '/home/u/.agents/skills/agent-board/SKILL.md'
// A consistent record for each agent setup offers, and the folder that agent's hooks sit in.
const installs = {
  codex: { folder: '/home/u/.codex', record: { hostDir: '/home/u/.codex', config: '/home/u/.codex/hooks.json', files: { '/home/u/.codex/hooks.json': 'h', [shared]: 'h' } } },
  grok: { folder: '/home/u/.grok', record: { hostDir: '/home/u/.grok', config: '/home/u/.grok/hooks/agent-board-local.json', files: { [shared]: 'h' } } },
  cursor: { folder: '/home/u/.cursor', record: { config: '/home/u/.cursor/hooks.json', files: { '/home/u/.cursor/hooks.json': 'h' } } },
  muse: { folder: '/home/u/.config/muse', record: { config: '/home/u/.config/muse/settings.json', files: {} } },
  antigravity: { folder: '/home/u/.gemini/config', record: { config: '/home/u/.gemini/config/hooks.json', files: {} } },
  hermes: { folder: '/home/u/.hermes', record: { hostDir: '/home/u/.hermes', config: '/home/u/.hermes/config.yaml', files: { '/home/u/.hermes/skills/agent-board/SKILL.md': 'h' } } },
  opencode: { folder: '/home/u/.config/opencode', record: { hostDir: '/home/u/.config/opencode', files: { '/home/u/.config/opencode/plugins/agent-board-local.js': 'h' } } },
  openclaw: { folder: '/home/u/.openclaw', record: { hostDir: '/home/u/.openclaw', files: { '/home/u/.openclaw/skills/agent-board/SKILL.md': 'h' } } },
  deepseek: { folder: '/home/u/.dsh', record: { hostDir: '/home/u/.dsh', files: { '/home/u/.dsh/skills/agent-board/SKILL.md': 'h' } } },
}

test('the table has a row for every agent setup offers', () => {
  assert.deepEqual(Object.keys(HOSTS).sort(), [...setupAgents].sort())
  const plan = planUpdate([{ agent: 'newcomer', record: { files: {} } }], root, posix())
  assert.equal(plan.verdict, 'notice')
  assert.ok(plan.reasons.some(one => one.code === 'not-in-table'), JSON.stringify(plan.reasons))
})

test('a record that cannot be read keeps the notice', () => {
  for (const record of [undefined, null, 'text', 5, []]) {
    const plan = planUpdate([{ agent: 'cursor', record }], root, posix())
    assert.equal(plan.verdict, 'notice', JSON.stringify(record))
    assert.ok(plan.reasons.some(one => one.code === 'unreadable'), JSON.stringify(plan.reasons))
  }
})

test('each agent\'s recorded host folder, once gone, keeps the notice', () => {
  for (const agent of setupAgents) {
    const { folder, record } = installs[agent]
    const whole = planUpdate([{ agent, record }], root, posix())
    assert.equal(whole.verdict, 'update', `${agent}: ${JSON.stringify(whole.reasons)}`)
    const gone = planUpdate([{ agent, record }], root, posix(path => path !== folder))
    assert.equal(gone.verdict, 'notice', agent)
    assert.deepEqual(gone.missing, [folder], agent)
  }
})

test('the update\'s flags are the same whatever the host variables name', () => {
  const names = ['CODEX_HOME', 'GROK_HOME', 'HERMES_HOME', 'OPENCODE_CONFIG_DIR', 'XDG_CONFIG_HOME', 'OPENCLAW_STATE_DIR', 'DSH_HOME']
  const before = Object.fromEntries(names.map(name => [name, process.env[name]]))
  const plans = []
  try {
    for (const value of [undefined, '/elsewhere', installs.codex.folder]) {
      for (const name of names) { if (value === undefined) delete process.env[name]; else process.env[name] = value }
      plans.push(planUpdate(['codex', 'grok', 'opencode'].map(agent => ({ agent, record: installs[agent].record })), root, posix()))
    }
  } finally {
    for (const name of names) { if (before[name] === undefined) delete process.env[name]; else process.env[name] = before[name] }
  }
  assert.deepEqual(plans[1], plans[0])
  assert.deepEqual(plans[2], plans[0])
  assert.deepEqual(plans[0].commands[0].argv, ['setup', '--update', '--agent', 'codex,grok,opencode', '--codex-dir', '/home/u/.codex', '--grok-dir', '/home/u/.grok', '--opencode-dir', '/home/u/.config/opencode'])
})

test('the notice\'s command names a recorded home in the spelling its record holds', () => {
  const alias = { cursor: { config: '/home/U/.cursor/hooks.json', files: {} } }
  const plan = planUpdate([{ agent: 'cursor', record: alias.cursor }], '/home/U/.agent-board', posix())
  assert.equal(plan.verdict, 'update', JSON.stringify(plan.reasons))
  assert.deepEqual(plan.commands[0].argv, ['setup', '--update', '--agent', 'cursor', '--home', '/home/U'])
  const windows = planUpdate([{ agent: 'cursor', record: { config: 'C:\\USERS\\x\\.cursor\\hooks.json', files: {} } }], 'C:\\USERS\\x\\.agent-board', { home: 'C:\\Users\\x', platform: 'win32', exists: () => true })
  assert.deepEqual(windows.commands[0].argv, ['setup', '--update', '--agent', 'cursor', '--home', 'C:\\USERS\\x'])
})

test('with --chat on Windows, a home recorded in another letter case is never rewritten to the profile variable', () => {
  const options = { platform: 'win32', isChat: true, home: 'C:\\Users\\x', profile: 'C:\\Users\\x' }
  const other = ['setup', '--update', '--agent', 'cursor', '--home', 'C:\\USERS\\x']
  assert.equal(renderCommand(other, options), null)
  assert.equal(renderCommand(['setup', '--update', '--agent', 'cursor', '--home', 'C:\\Users\\x\\copy'], { ...options, profile: 'C:\\USERS\\x' }), null, 'a profile that is not the home is no stand-in for it')
  const exact = renderCommand(['setup', '--update', '--agent', 'cursor', '--home', 'C:\\Users\\x\\copy'], options)
  assert.equal(exact, 'setup --update --agent cursor --home "$env:USERPROFILE\\copy"')
})

test('a Codex record whose config and host folder are in another home, with no shared skill recorded, keeps the notice and starts nothing', () => {
  const record = { hostDir: '/home/b/.codex', config: '/home/b/.codex/hooks.json', files: { '/home/b/.codex/hooks.json': 'h' } }
  const plan = planUpdate([{ agent: 'codex', record }], '/home/b/.agent-board', posix())
  assert.equal(plan.verdict, 'notice')
  assert.ok(plan.reasons.some(one => one.code === 'no-home'), JSON.stringify(plan.reasons))
  // Under this home, the home is this one.
  const near = planUpdate([{ agent: 'codex', record: installs.codex.record && { ...installs.codex.record, files: { '/home/u/.codex/hooks.json': 'h' } } }], root, posix())
  assert.equal(near.verdict, 'update', JSON.stringify(near.reasons))
})
