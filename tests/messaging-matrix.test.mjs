import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { matrixFiles, readReceiverRecords, receiverRows, renderMatrix } from '../scripts/messaging-matrix.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const start = '<!-- messaging-matrix:start -->'
const end = '<!-- messaging-matrix:end -->'
const connectors = ['codex-message-connector.mjs', 'codex-session-connector.mjs', 'antigravity-session-connector.mjs']
const read = path => readFileSync(path, 'utf8')
const run = (directory, mode, cwd) => {
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  const result = spawnSync(process.execPath, [join(directory, 'scripts/messaging-matrix.mjs'), mode], {
    cwd, env, encoding: 'utf8', windowsHide: true, timeout: 30000,
  })
  assert.ifError(result.error)
  assert.equal(result.signal, null)
  return result
}
const fixture = action => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-board-matrix-'))
  try {
    mkdirSync(join(directory, 'scripts'))
    mkdirSync(join(directory, 'hooks'))
    mkdirSync(join(directory, 'docs/validation'), { recursive: true })
    for (const file of ['messaging-matrix.mjs', 'message-client.mjs', 'ws-stdio.mjs', 'setup-discovery.mjs', 'child-start.mjs', ...connectors]) copyFileSync(join(root, 'scripts', file), join(directory, 'scripts', file))
    for (const file of ['messaging.ts', 'i18n.ts', 'board-version.ts', 'released.ts', 'sha256.ts', 'clip.ts']) copyFileSync(join(root, 'hooks', file), join(directory, 'hooks', file))
    for (const file of matrixFiles) writeFileSync(join(directory, file), `Before ${file}\n${start}\n${end}\nAfter ${file}\n`)
    return action(directory)
  } finally { rmSync(directory, { recursive: true, force: true }) }
}
const putRecord = (directory, name, record) => {
  const path = join(directory, 'scripts', name)
  writeFileSync(path, 'export const messagingReceiver = ' + JSON.stringify(record) + '\n')
  return path
}

test('the messaging matrix is generated from each receiver record and CI fails when it is stale', async () => {
  const outside = mkdtempSync(join(tmpdir(), 'agent-board-matrix-cwd-'))
  try {
    const records = await readReceiverRecords(root)
    for (const file of connectors) assert.ok(records.some(record => record.source === 'scripts/' + file), file)
    for (const record of records) {
      assert.equal(typeof record.isImplemented, 'boolean')
      assert.ok([1, 2, 3, 4].includes(record.tier))
      assert.match(record.primitive, /^(?:\[P[1-5]\]|unknown)$/)
    }
    for (const file of matrixFiles) {
      const table = renderMatrix(records, file, root)
      assert.ok(read(join(root, file)).replaceAll('\r\n', '\n').includes(table), file)
      for (const record of records) assert.ok(table.includes(record.source), record.source)
    }
    const checked = run(root, '--check', outside)
    assert.equal(checked.status, 0, checked.stderr)

    fixture(directory => {
      const initial = run(directory, '--check', outside)
      assert.equal(initial.status, 1)
      assert.match(initial.stderr, /stale/)
      for (const file of matrixFiles) assert.ok(!read(join(directory, file)).includes('| Host |'))
      assert.equal(run(directory, '--write', outside).status, 0)
      assert.equal(run(directory, '--check', outside).status, 0)
      assert.match(run(directory, '--write', outside).stdout, /Updated 0 /)
      for (const file of matrixFiles) {
        const path = join(directory, file), before = read(path)
        assert.ok(before.startsWith('Before ' + file + '\n'))
        assert.ok(before.endsWith('After ' + file + '\n'))
        writeFileSync(path, before.replace('Implemented', 'outdated'))
        const stale = run(directory, '--check', outside)
        assert.equal(stale.status, 1)
        assert.ok(stale.stderr.includes(file))
        assert.equal(read(path), before.replace('Implemented', 'outdated'))
        assert.equal(run(directory, '--write', outside).status, 0)
        assert.equal(read(path), before)
      }
      const before = connectors.map(file => read(join(directory, 'scripts', file)))
      putRecord(directory, 'new-receiver.mjs', {
        host: 'Synthetic Host', surfaces: [{ name: 'Synthetic IDE', evidence: null }],
        tier: 2, primitive: '[P4]', isImplemented: true,
      })
      assert.equal(run(directory, '--check', outside).status, 1)
      assert.equal(run(directory, '--write', outside).status, 0)
      assert.equal(run(directory, '--check', outside).status, 0)
      for (const file of matrixFiles) assert.match(read(join(directory, file)), /Synthetic Host \| Synthetic IDE \| 2 \| &#91;P4&#93; \| Implemented/)
      assert.deepEqual(connectors.map(file => read(join(directory, 'scripts', file))), before)

      writeFileSync(join(directory, 'hooks/typed.ts'), "export const messagingReceiver: { host: string, tier: number, primitive: string, isImplemented: boolean, surfaces: { name: string, evidence: null }[] } = { host: 'Typed Host', tier: 3, primitive: '[P3]', isImplemented: true, surfaces: [{ name: 'CLI', evidence: null }] }\n")
      writeFileSync(join(directory, 'scripts/named.mjs'), "const messagingReceiver = { host: 'Named Host', tier: 3, primitive: '[P3]', isImplemented: true, surfaces: [{ name: 'CLI', evidence: null }] }\nexport { messagingReceiver }\n")
      assert.equal(run(directory, '--check', outside).status, 1)
      assert.equal(run(directory, '--write', outside).status, 0)
      for (const file of matrixFiles) assert.match(read(join(directory, file)), /Named Host \| CLI[^]*Typed Host \| CLI/)

      const path = join(directory, 'docs/MESSAGING.md')
      writeFileSync(path, read(path).replace(end, ''))
      const bad = run(directory, '--write', outside)
      assert.equal(bad.status, 1)
      assert.match(bad.stderr, /markers/)
    })
  } finally { rmSync(outside, { recursive: true, force: true }) }
})

// #852: the first table names what a person opens. A way of delivering that nobody opens is no row there, and no row is there twice.
const peopleRows = table => {
  const lines = table.split('\n'), at = lines.findIndex(line => line.startsWith('| You open |'))
  assert.notEqual(at, -1, 'the table for a person comes first')
  assert.ok(at < lines.findIndex(line => line.startsWith('| Host |')))
  return lines.slice(at + 2, lines.indexOf('', at)).map(line => line.slice(2, -2).split(' | '))
}

test('the support table for a person has one row for each thing they open, in plain words (#852)', async () => {
  const table = renderMatrix(await readReceiverRecords(root), 'docs/MESSAGING.md', root)
  const rows = peopleRows(table), names = rows.map(row => row[0])
  assert.deepEqual(names, [...new Set(names)])
  assert.deepEqual(names.filter(name => name.startsWith('Antigravity')), ['Antigravity desktop app', 'Antigravity in a terminal (`agy`)'])
  for (const row of rows) {
    assert.equal(row.length, 5, row[0])
    assert.doesNotMatch(row.join(' '), /\bTUI\b|xclusive|owner|proxy|Daemon|stdin|P\d|nextTurn|stepEnd|afterWait/, row[0])
  }
  const row = name => rows.find(one => one[0] === name)
  assert.deepEqual(row('Antigravity in a terminal (`agy`)').slice(1, 4), ['At once, or with your next message to it', 'As its turn ends, or with your next message to it', 'Copy it yourself'])
  assert.deepEqual(row('Codex in a terminal').slice(1, 4), ['After a short wait, or with your next message to it', 'When the step it is on ends', 'The board continues the conversation in the background'])
  // Every surface of a receiver is named by some row: one with a new name would get a "Host: Surface" row of its own.
  assert.deepEqual(names.filter(name => name.includes(': ')), [])
  // A release's failed live run counts more than an older note that passed, here as in the README.
  const readme = readFileSync(join(root, 'README.md'), 'utf8')
  for (const [name, issue] of [['Claude desktop app, Code tab', 1842], ['Codex desktop app', 1840], ['Antigravity desktop app', 1838]]) {
    const failed = `Copy it yourself: [it failed in 0.26.0](https://github.com/WenyuChiou/agent-board/issues/${issue})`
    assert.deepEqual(row(name).slice(1, 3), [failed, failed], name)
    assert.ok(readme.includes(`[#${issue}](https://github.com/WenyuChiou/agent-board/issues/${issue})`), `the README no longer names #${issue}: take its \`failed\` out of the table too`)
  }
  assert.equal(row('Codex desktop app')[3], 'The board continues the conversation in the background')
  // No live note, no promise: the board offers only Copy there.
  assert.deepEqual(row('Hermes Agent in a terminal or a chat app').slice(1), ['Copy it yourself', 'Copy it yourself', 'Copy it yourself', 'Not yet'])
  assert.match(row('Claude Code in a terminal')[4], /^\[2026-11-16\]\(\.\.\/docs\/validation\/2026-11-16-[a-z-]+\.md\)$/)
})

test('a receiver that no row of the support table names gets a row of its own there (#852)', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-board-matrix-people-'))
  try {
    mkdirSync(join(directory, 'scripts'))
    putRecord(directory, 'new.mjs', {
      host: 'New Host', surfaces: [{ name: 'CLI', id: 'CLI', evidence: null }], tier: 3, primitive: '[P4]', isImplemented: true, agent: 'new', kind: 'mailbox',
      routes: { idle: { line: 'stepEnd', record: 'docs/validation/2026-01-02-synthetic.md', surfaces: ['CLI'] }, working: { line: 'chatOpen', record: 'docs/validation/2026-01-02-synthetic.md', surfaces: ['CLI'] }, ended: { line: 'nextTurn', record: null, surfaces: [] } },
    })
    const rows = peopleRows(renderMatrix(await readReceiverRecords(directory), 'docs/MESSAGING.md', directory))
    assert.deepEqual(rows.filter(one => one[0].startsWith('New Host')), [['New Host: CLI', 'As it ends the reply that asked you', 'When you open that chat again', 'Copy it yourself', 'Not yet']])
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

const watchImports = `
const fs = require('node:fs')
const { syncBuiltinESMExports } = require('node:module')
const log = process.env.MATRIX_WATCH_LOG
const append = fs.appendFileSync
let isNoting = false
const note = name => { if (isNoting) return; isNoting = true; append(log, name + '\\n'); isNoting = false }
const watch = (owner, label, names) => { for (const name of names) { const real = owner[name]; if (typeof real === 'function') owner[name] = function (...args) { note(label + '.' + name); return real.apply(this, args) } } }
watch(require('node:child_process'), 'child_process', ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'])
watch(require('node:net'), 'net', ['connect', 'createConnection', 'createServer'])
watch(require('node:net').Socket.prototype, 'socket', ['connect'])
watch(require('node:tls'), 'tls', ['connect'])
watch(require('node:dgram'), 'dgram', ['createSocket'])
watch(require('node:timers'), 'timers', ['setTimeout', 'setInterval', 'setImmediate'])
watch(require('node:http'), 'http', ['request', 'get', 'createServer'])
watch(require('node:https'), 'https', ['request', 'get'])
watch(fs, 'fs', ['writeFile', 'writeFileSync', 'appendFile', 'createWriteStream', 'copyFile', 'copyFileSync', 'writeSync', 'write', 'renameSync', 'unlinkSync', 'rmSync', 'mkdirSync', 'watch'])
watch(require('node:fs/promises'), 'fs/promises', ['writeFile', 'appendFile', 'open', 'copyFile', 'rename', 'rm', 'mkdir'])
watch(globalThis, 'global', ['fetch', 'setInterval', 'setTimeout', 'setImmediate'])
syncBuiltinESMExports()
`

test('scanning receiver records starts no process, connection, timer or file write', () => fixture(directory => {
  const preload = join(directory, 'watch.cjs')
  writeFileSync(preload, watchImports)
  const scan = cwd => {
    const log = join(directory, 'watched.log')
    writeFileSync(log, '')
    const result = spawnSync(process.execPath, ['--require', preload, join(cwd, 'scripts/messaging-matrix.mjs'), '--check'], {
      cwd, env: { ...process.env, NODE_TEST_CONTEXT: '', MATRIX_WATCH_LOG: log }, encoding: 'utf8', windowsHide: true, timeout: 30000,
    })
    assert.ifError(result.error)
    return { status: result.status, stderr: result.stderr, seen: read(log).split('\n').filter(Boolean) }
  }
  const real = scan(root)
  assert.equal(real.status, 0, real.stderr)
  assert.deepEqual(real.seen, [])

  // The watch itself works: a record module that starts something is seen.
  writeFileSync(join(directory, 'scripts/noisy-receiver.mjs'), "import { spawnSync } from 'node:child_process'\nimport { writeFileSync } from 'node:fs'\nimport { connect } from 'node:net'\nspawnSync(process.execPath, ['--version'])\nsetTimeout(() => {}, 1)\nwriteFileSync(process.env.MATRIX_WATCH_LOG + '.noise', '')\nconnect(1, '127.0.0.1').on('error', () => {})\nexport const messagingReceiver = { host: 'Noisy', tier: 4, primitive: '[P5]', isImplemented: false, surfaces: [{ name: 'CLI', evidence: null }] }\n")
  const noisy = scan(directory)
  for (const name of ['child_process.spawnSync', 'global.setTimeout', 'fs.writeFileSync', 'net.connect']) assert.ok(noisy.seen.includes(name), name + ': ' + JSON.stringify(noisy))
}))

test('a receiver record marks a surface Verified only when it names a live-run file that exists', () => fixture(directory => {
  const evidence = 'docs/validation/2026-11-03-synthetic-host-live.md'
  writeFileSync(join(directory, evidence), '# Synthetic live-run fixture, not native evidence\n')
  mkdirSync(join(directory, 'docs/validation/2026-11-03-synthetic-host-directory-live.md'))
  for (const name of ['synthetic-host-spike', 'codex-live', 'synthetic-hostile-live']) writeFileSync(join(directory, `docs/validation/2026-11-03-${name}.md`), '# Fixture\n')
  writeFileSync(join(directory, 'docs/validation/2026-99-99-synthetic-host-live.md'), '# Fixture\n')
  const record = {
    host: 'Synthetic Host', tier: 1, primitive: '[P1]', isImplemented: true,
    surfaces: [
      { name: 'CLI', evidence },
      { name: 'Desktop App', evidence: null },
      { name: 'IDE', evidence: 'docs/validation/2026-11-03-synthetic-host-missing-live.md' },
      { name: 'Directory', evidence: 'docs/validation/2026-11-03-synthetic-host-directory-live.md' },
      { name: 'Not live', evidence: 'docs/validation/2026-11-03-synthetic-host-spike.md' },
      { name: 'Other host', evidence: 'docs/validation/2026-11-03-codex-live.md' },
      { name: 'Longer host', evidence: 'docs/validation/2026-11-03-synthetic-hostile-live.md' },
      { name: 'Bad date', evidence: 'docs/validation/2026-99-99-synthetic-host-live.md' },
      { name: 'Earlier', evidence: null, earlier: 'docs/validation/2026-11-03-synthetic-host-spike.md' },
      { name: 'Undated', evidence: 'docs/validation/notes.md' },
      { name: 'Traversal', evidence: 'docs/validation/../validation/2026-11-03-synthetic-host-live.md' },
    ],
  }
  writeFileSync(join(directory, 'docs/validation/notes.md'), '# Not a dated live run\n')
  putRecord(directory, 'synthetic-receiver.mjs', record)
  const rows = receiverRows([{ ...record, source: 'scripts/synthetic-receiver.mjs' }], directory)
  assert.deepEqual(rows.map(row => row.status), ['Verified', ...record.surfaces.slice(1).map(() => 'Implemented')])
  assert.deepEqual(rows.map(row => row.evidence), [evidence, ...record.surfaces.slice(1).map(() => null)])
  assert.deepEqual(rows.filter(row => row.earlier).map(row => row.surface), ['Earlier'])
  assert.equal(receiverRows([{ ...record, isImplemented: false }], directory)[0].status, 'Proposed')
  assert.equal(receiverRows([{ ...record, isImplemented: false, tier: 4 }], directory)[0].status, 'Verified')

  const generated = run(directory, '--write', directory)
  assert.equal(generated.status, 0, generated.stderr)
  for (const file of matrixFiles) {
    const table = read(join(directory, file))
    assert.match(table, /Synthetic Host \| CLI \| 1 \| &#91;P1&#93; \| Verified/)
    assert.ok(table.includes((file.startsWith('docs/') ? '../' : '') + evidence))
    assert.ok(table.includes(file.includes('.zh-CN.') ? '未测试' : file.includes('.zh-TW.') ? '未測試' : 'Not tested'))
    assert.ok(!table.includes('missing-live.md'))
    assert.ok(table.includes('synthetic-host-spike.md'))
  }
  putRecord(directory, 'unnamed-primitive.mjs', { host: 'Unnamed Host', tier: 1, primitive: 'unknown', isImplemented: true, surfaces: [{ name: 'CLI', evidence: null }] })
  assert.equal(run(directory, '--write', directory).status, 0)
  for (const file of matrixFiles) assert.match(read(join(directory, file)), file.includes('.zh-') ? /Unnamed Host \| CLI \| 1 \| 未知 \|/ : /Unnamed Host \| CLI \| 1 \| Unknown \|/)
  rmSync(join(directory, evidence))
  assert.equal(run(directory, '--check', directory).status, 1)
  assert.equal(run(directory, '--write', directory).status, 0)
  for (const file of matrixFiles) assert.doesNotMatch(read(join(directory, file)), /\| Verified(?:（已驗證）|（已验证）)? \|/)
}))

test('a receiver record prints its idle, working and ended routes, and one that names a line the board does not know is refused', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-board-matrix-routes-'))
  try {
  mkdirSync(join(directory, 'scripts'))
  putRecord(directory, 'routed.mjs', {
    host: 'Routed Host', surfaces: [{ name: 'CLI', id: 'CLI', evidence: null }], tier: 3, primitive: '[P4]', isImplemented: true,
    agent: 'routed', kind: 'mailbox',
    routes: { idle: { line: 'nextTurn', record: null, surfaces: [] }, working: { line: 'stepEnd', record: 'docs/validation/2026-01-02-synthetic.md', surfaces: ['CLI'] }, ended: { line: 'none', record: null, surfaces: [] } },
  })
  mkdirSync(join(directory, 'docs/validation'), { recursive: true })
  writeFileSync(join(directory, 'docs/validation/2026-01-02-synthetic.md'), '# Synthetic\n')
  const table = renderMatrix(await readReceiverRecords(directory), 'docs/MESSAGING.md', directory)
  assert.match(table, /\| Idle \| Working \| Ended \|/)
  assert.match(table, /Routed Host \| CLI \| 3 \| &#91;P4&#93; \| Implemented \| Not tested \| \[scripts\/routed\.mjs\]\(\.\.\/scripts\/routed\.mjs\) \| nextTurn · no live note \| stepEnd · \[docs\/validation\/2026-01-02-synthetic\.md\]\([^)]*\) \| none · no live note \|/)
  // A module is imported once, so the refused record is another file.
  putRecord(directory, 'refused.mjs', {
    host: 'Routed Host', surfaces: [{ name: 'CLI', id: 'CLI', evidence: null }], tier: 3, primitive: '[P4]', isImplemented: true,
    agent: 'routed', kind: 'mailbox',
    routes: { idle: { line: 'sometime', record: null, surfaces: [] }, working: { line: 'stepEnd', record: null, surfaces: [] }, ended: { line: 'none', record: null, surfaces: [] } },
  })
  await assert.rejects(() => readReceiverRecords(directory), /Invalid messaging receiver record: scripts[\\/]refused\.mjs/)
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test('a routed receiver record requires known surface ids and explicit recorded surfaces', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-board-matrix-invalid-'))
  try {
    const record = {
      host: 'Synthetic Host', surfaces: [{ name: 'Synthetic CLI', id: 'CLI', evidence: null }],
      tier: 3, primitive: '[P4]', isImplemented: true, agent: 'synthetic', kind: 'mailbox',
      routes: { idle: { line: 'nextTurn', record: 'docs/validation/2026-01-02-synthetic.md', surfaces: ['CLI'] }, working: { line: 'nextTurn', record: null, surfaces: [] }, ended: { line: 'none', record: null, surfaces: [] } },
    }
    const cases = [
      ['missing-id', one => { delete one.surfaces[0].id }, /Invalid messaging receiver record/],
      ['unknown-id', one => { one.surfaces[0].id = 'Synthetic unknown' }, /Invalid messaging receiver record/],
      ['missing-surfaces', one => { delete one.routes.idle.surfaces }, /Invalid messaging receiver record/],
      ['empty-recorded-surfaces', one => { one.routes.idle.surfaces = [] }, /Invalid messaging receiver record/],
      ['other-surface', one => { one.routes.idle.surfaces = ['Web'] }, /A route names a surface its record does not list/],
    ]
    for (const [name, change, error] of cases) {
      const one = structuredClone(record), folder = join(directory, name)
      change(one)
      mkdirSync(join(folder, 'scripts'), { recursive: true })
      putRecord(folder, 'receiver.mjs', one)
      await assert.rejects(() => readReceiverRecords(folder), error, name)
    }
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test('the board and the matrix refuse the same malformed routes: a blank agent, a blank or two-line note, a note with no surface, a blank surface, a surface note outside the route or not in a plain object', async () => {
  const { isReceiverRoutes } = await import('../hooks/messaging.ts')
  const note = 'docs/validation/2026-01-02-synthetic.md'
  const entry = { agent: 'synthetic', kind: 'mailbox', routes: { idle: { line: 'nextTurn', record: note, surfaces: ['CLI', 'Web'] }, working: { line: 'nextTurn', record: null, surfaces: [] }, ended: { line: 'none', record: null, surfaces: [] } } }
  const idle = change => ({ ...entry, routes: { ...entry.routes, idle: { ...entry.routes.idle, ...change } } })
  // One list for both checks: the board reads routes from a routes file (isReceiverRoutes), the matrix from a receiver record.
  const bad = [
    ['blank agent', { ...entry, agent: '   ' }],
    ['empty record', idle({ record: '' })],
    ['record of spaces', idle({ record: '   ' })],
    ['two-line record', idle({ record: `${note}\n${note}` })],
    ['record with no surface', idle({ surfaces: [] })],
    ['blank surface', idle({ surfaces: ['CLI', ' '] })],
    ['surface note of spaces', idle({ surfaceRecords: { CLI: '   ' } })],
    ['two-line surface note', idle({ surfaceRecords: { CLI: `${note}\n${note}` } })],
    ['surface note outside the route', idle({ surfaceRecords: { TUI: note } })],
    ['surface notes in a list', idle({ surfaceRecords: [note] })],
    ['surface notes null', idle({ surfaceRecords: null })],
  ]
  const directory = mkdtempSync(join(tmpdir(), 'agent-board-matrix-both-'))
  try {
    // A module is imported once, so each record is a file of its own.
    const isReadByMatrix = async (name, one) => {
      const folder = join(directory, name.replaceAll(' ', '-'))
      mkdirSync(join(folder, 'scripts'), { recursive: true })
      putRecord(folder, 'receiver.mjs', { host: 'Synthetic Host', surfaces: [{ name: 'Synthetic CLI', id: 'CLI', evidence: null }, { name: 'Synthetic Web', id: 'Web', evidence: null }], tier: 3, primitive: '[P4]', isImplemented: true, ...one })
      try { await readReceiverRecords(folder); return true } catch (error) {
        if (/Invalid messaging receiver record/.test(error.message)) return false
        throw error
      }
    }
    // A route with no note of its own may carry a surface's note; both checks take it.
    const surfaceOnly = idle({ record: null, surfaceRecords: { CLI: note } })
    assert.deepEqual([isReceiverRoutes([entry]), isReceiverRoutes([surfaceOnly])], [true, true])
    assert.deepEqual([await isReadByMatrix('good', entry), await isReadByMatrix('surface only', surfaceOnly)], [true, true])
    assert.deepEqual(bad.filter(([, one]) => isReceiverRoutes([one])).map(([name]) => name), [], 'routes the board takes')
    // Only the board can be handed a Map (a record file writes plain data); routeRecord reads only a plain object's notes.
    assert.equal(isReceiverRoutes([idle({ surfaceRecords: new Map([['CLI', note]]) })]), false, 'surface notes in a Map')
    const taken = []
    for (const [name, one] of bad) if (await isReadByMatrix(name, one)) taken.push(name)
    assert.deepEqual(taken, [], 'routes the matrix takes')
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test("a surface note whose file is missing shows no live note on that surface's row, while the route's note still shows on the others", async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-board-matrix-surface-note-'))
  try {
    mkdirSync(join(directory, 'scripts'))
    mkdirSync(join(directory, 'docs/validation'), { recursive: true })
    writeFileSync(join(directory, 'docs/validation/2026-01-02-synthetic.md'), '# Synthetic\n')
    putRecord(directory, 'noted.mjs', {
      host: 'Noted Host', surfaces: [{ name: 'CLI', id: 'CLI', evidence: null }, { name: 'Web', id: 'Web', evidence: null }], tier: 3, primitive: '[P4]', isImplemented: true,
      agent: 'noted', kind: 'mailbox',
      routes: {
        idle: { line: 'nextTurn', record: 'docs/validation/2026-01-02-synthetic.md', surfaces: ['CLI', 'Web'], surfaceRecords: { Web: 'docs/validation/2026-01-03-missing.md' } },
        working: { line: 'nextTurn', record: null, surfaces: [] }, ended: { line: 'none', record: null, surfaces: [] },
      },
    })
    const rows = renderMatrix(await readReceiverRecords(directory), 'docs/MESSAGING.md', directory).split('\n')
    const idleOf = surface => rows.find(one => one.startsWith(`| Noted Host | ${surface} |`))?.split(' | ')[7]
    assert.match(idleOf('CLI'), /^nextTurn · \[docs\/validation\/2026-01-02-synthetic\.md\]\(/)
    assert.equal(idleOf('Web'), 'nextTurn · no live note')
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test('shape 23 matrix: each displayed surface names its registered id and only its own recorded routes', async () => {
  const records = (await readReceiverRecords(root)).filter(one => one.routes)
  const { SURFACE_IDS, routeRecord, routeLine } = await import('../hooks/messaging.ts')
  assert.ok(SURFACE_IDS, 'the shared surface ids are exported')
  const ids = new Set(Object.values(SURFACE_IDS))
  let checked = 0
  for (const record of records) for (const surface of record.surfaces) {
    assert.ok(ids.has(surface.id), `${record.source}: unknown id for ${surface.name}`)
    for (const [index, state] of ['idle', 'working', 'ended'].entries()) {
      const route = record.routes[state]
      assert.ok(Array.isArray(route.surfaces), `${record.source}: missing ${state} surfaces`)
      for (const id of route.surfaces) assert.ok(ids.has(id), `${record.source}: unknown ${state} surface ${id}`)
      for (const file of ['docs/MESSAGING.md', 'docs/MESSAGING.zh-TW.md', 'docs/MESSAGING.zh-CN.md']) {
        const row = renderMatrix([record], file, root).split('\n').find(line => line.startsWith(`| ${record.host} | ${surface.name} |`))
        assert.ok(row, `${record.source}: missing matrix row for ${surface.name}`)
        const cell = row.slice(2, -2).split(' | ')[7 + index]
        // A surface may have its own line on a route (#319): the row shows the line the card on that surface reads.
        assert.ok(cell.startsWith(`${routeLine(route, surface.id)} · `), `${record.source}: wrong ${state} line on ${surface.name}`)
        // A route's own note, or a surface's own note on it, shows on that surface's row only, and an unrecorded route shows none.
        for (const note of new Set(Object.values(record.routes).flatMap(one => [one.record, ...Object.values(one.surfaceRecords ?? {})]).filter(Boolean))) {
          assert.equal(cell.includes(note), note === routeRecord(route, surface.id) && route.surfaces.includes(surface.id), `${record.source}: wrong ${state} note on ${surface.name}`)
        }
        checked++
      }
    }
  }
  assert.ok(checked > 0)
})

test('the messaging matrix has no Gemini CLI row (#1327)', async () => {
  const records = await readReceiverRecords(root)
  assert.ok(!records.some(one => one.agent === 'gemini' || one.host === 'Gemini CLI'))
  assert.ok(!receiverRows(records).some(row => row.host === 'Gemini CLI'))
  assert.ok(!/^\| Gemini CLI \|/m.test(read(join(root, 'docs/MESSAGING.md'))))
})

test('a send-to-<agent>-live validation note verifies that agent, Codex daemon idle prints afterWait, and Claude Code CLI prints 2026-11-16 Verified (#1814)', async () => {
  await fixture(async directory => {
    for (const file of ['2026-11-03-send-to-synthetic-live.md', '2026-11-03-send-to-codex-live.md', '2026-11-03-send-to-synthetic-hostile-live.md', '2026-11-03-send-to-synthetic.md']) {
      writeFileSync(join(directory, 'docs/validation', file), '# Synthetic fixture\n')
    }
    const base = {
      host: 'Synthetic Host', agent: 'synthetic', tier: 1, primitive: '[P1]', isImplemented: true,
      surfaces: [
        { name: 'CLI', evidence: 'docs/validation/2026-11-03-send-to-synthetic-live.md' },
        { name: 'Other agent', evidence: 'docs/validation/2026-11-03-send-to-codex-live.md' },
        { name: 'Longer agent', evidence: 'docs/validation/2026-11-03-send-to-synthetic-hostile-live.md' },
        { name: 'Not live', evidence: 'docs/validation/2026-11-03-send-to-synthetic.md' },
      ],
    }
    assert.deepEqual(receiverRows([{ ...base, source: 'scripts/synthetic.mjs' }], directory).map(row => row.status), ['Verified', 'Implemented', 'Implemented', 'Implemented'])
    // Omitting `agent` falls back to host slug matching only.
    const noAgent = { ...base, agent: undefined, source: 'scripts/synthetic-no-agent.mjs' }
    assert.deepEqual(receiverRows([noAgent], directory).map(row => row.status), ['Implemented', 'Implemented', 'Implemented', 'Implemented'])
  })
  const records = await readReceiverRecords(root)
  const doc = read(join(root, 'docs/MESSAGING.md'))
  assert.ok(doc.includes('`afterWait` (after a wait of about 10 minutes)'), 'docs/MESSAGING.md intro documents afterWait')
  for (const file of ['docs/MESSAGING.md', 'docs/MESSAGING.zh-TW.md', 'docs/MESSAGING.zh-CN.md']) {
    assert.ok(renderMatrix(records, file, root).includes('`afterWait`'), `${file} intro includes afterWait`)
  }
  assert.ok(doc.includes('| Codex | Daemon | 1 | &#91;P1&#93; | Verified | [docs/validation/2026-11-13-codex-cli-wake-live.md](../docs/validation/2026-11-13-codex-cli-wake-live.md) | [scripts/codex-receiver.mjs](../scripts/codex-receiver.mjs) | afterWait · [docs/validation/2026-11-13-codex-cli-wake-live.md](../docs/validation/2026-11-13-codex-cli-wake-live.md) | stepEnd · no live note | none · no live note |'))
  assert.ok(doc.includes('| Claude Code | CLI | 1 | &#91;P1&#93; | Verified | [docs/validation/2026-11-16-send-to-claude-live.md](../docs/validation/2026-11-16-send-to-claude-live.md) | [hooks/receiver-record.ts](../hooks/receiver-record.ts) | now · [docs/validation/2026-11-16-send-to-claude-live.md](../docs/validation/2026-11-16-send-to-claude-live.md) | stepEnd · [docs/validation/2026-11-16-send-to-claude-live.md](../docs/validation/2026-11-16-send-to-claude-live.md) | none · no live note |'))
})
