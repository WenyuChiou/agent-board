// Caps tests for --print, --watch and the Claude Code pane on the synthetic huge home (#2147).
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context) } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error
    return next(`${specifier}.ts`, context)
  }
} })
import { parseProgress } from '../hooks/parse.ts'
import { ZH_TW } from '../hooks/i18n.ts'
import { capsOf, OUTPUTS, verdictOf } from './kit/check-caps.mjs'
import { heavyProgress } from './kit/heavy-progress.mjs'
import { KIT_NOW } from './kit/heavy-text.ts'
import { paneLines } from './kit/pane-lines.ts'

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
    assert.equal(Number(/●\s*(\d+)/.exec(firstLine)?.[1] ?? -1), expectedNeeds)
    assert.equal(Number(/▸\s*(\d+)/.exec(firstLine)?.[1] ?? -1), expectedWorking)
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
