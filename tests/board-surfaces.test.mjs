import { codexHomes } from './helpers/codex-env.mjs'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context) } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error
    return next(`${specifier}.ts`, context)
  }
} })
import { ZH_TW } from '../hooks/i18n.ts'
import { parseProgress } from '../hooks/parse.ts'
import { chat } from './e2e/lib/surfaces.mjs'
import { ISOLATED_VARIABLES } from './e2e/lib/spawn.mjs'
import { capsOf, OUTPUTS, verdictOf } from './kit/check-caps.mjs'
import { heavyProgress } from './kit/heavy-progress.mjs'
import { KIT_NOW } from './kit/heavy-text.ts'
import { paneLines } from './kit/pane-lines.ts'

test('the journey chat reader runs the retained chat surface', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-board-e2e-chat-reader-'))
  try {
    const script = join(root, 'probe.mjs')
    writeFileSync(script, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))')
    const env = { ...process.env, ...Object.fromEntries(ISOLATED_VARIABLES.map(name => [name, join(root, name)])) }
    Object.assign(env, codexHomes(env.CODEX_HOME))
    const result = await chat({ script, root, env })
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout), ['--chat'])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('check-caps --print and --watch stay within 40 and 24 lines on huge and match page counts (#2147)', async () => {
  assert.ok('watch' in OUTPUTS && 'pane' in OUTPUTS)
  const [{ boardScreen, boardText, emptyBoardState }, { serveModel }, { buildView }] = await Promise.all([
    import('../hooks/board.ts'),
    import('../hooks/serve.ts'),
    import('../hooks/view.ts'),
  ])
  const view = buildView(parseProgress(heavyProgress('huge')), [], null, KIT_NOW, 0, {}, ZH_TW)
  const model = serveModel(view, [], ZH_TW, new Set(), false, undefined, false, { now: KIT_NOW, repoOf: () => null, versions: { board: '', package: null }, unreadable: [] })
  const expectedNeeds = model.view.n - model.view.needs.handled.length
  const expectedWorking = model.view.working.length

  const printText = boardText(view, [], ZH_TW, { width: 80, isColor: false })
  const watchText = boardScreen(view, [], emptyBoardState, ZH_TW, { width: 80, isColor: false })
  for (const [kind, text, max] of [['print', printText, 40], ['watch', watchText, 24]]) {
    const verdict = verdictOf('huge', kind, { status: 0, text }, { lines: max })
    assert.equal(verdict.isPassing, true, verdict.line)
    assert.ok(capsOf(text).lines <= max)
    const firstLine = text.split('\n')[0] ?? ''
    assert.equal(Number(/⚠\s*(\d+)/.exec(firstLine)?.[1] ?? -1), expectedNeeds)
    assert.equal(Number(/◐\s*(\d+)/.exec(firstLine)?.[1] ?? -1), expectedWorking)
  }
})

test('paneLines counts rendered pane rows cleanly (#2147)', () => {
  const tree = {
    type: 'Box',
    props: { flexDirection: 'column' },
    children: [
      {
        type: 'Box',
        props: { flexDirection: 'row' },
        children: [
          { type: 'Text', props: {}, children: ['進度'] },
          { type: 'Button', props: {}, children: ['● 3 等你'] },
          { type: 'Button', props: {}, children: ['▸ 75 進行中'] },
        ],
      },
      { type: 'Button', props: {}, children: ['▸ 進行中 (75)'] },
      { type: 'Button', props: {}, children: ['▸ 296 項已停止'] },
    ],
  }
  assert.deepEqual(paneLines(tree), ['進度 ● 3 等你 ▸ 75 進行中', '▸ 進行中 (75)', '▸ 296 項已停止'])
})
