import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

const loader = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith(new URL('../hooks/', import.meta.url).href) && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier)) return nextResolve(`${specifier}.ts`, context)
    return nextResolve(specifier, context)
  },
})
let board, parseProgress, buildView, serveModel, STRINGS
try {
  board = await import('../hooks/board.ts')
  ;({ parseProgress } = await import('../hooks/parse.ts'))
  ;({ buildView } = await import('../hooks/view.ts'))
  ;({ serveModel } = await import('../hooks/serve.ts'))
  ;({ STRINGS } = await import('../hooks/strings.ts'))
} finally { loader.deregister() }

const now = Date.parse('2026-11-05T06:00:00Z')
const progress = `## Synthetic guidance
<!-- auto session=a11ce101 agent=codex state=waiting updated=2026-11-05T06:00:00Z -->
### Inspect the synthetic choice
- [?] Blue or green?
<!-- /auto session=a11ce101 -->
`
const viewFor = words => buildView(parseProgress(progress), [], null, now, 0, {}, words)

test('a hideable question exposes its exact restore key and no key is offered for review-only questions', () => {
  for (const words of Object.values(STRINGS)) {
    const view = viewFor(words)
    assert.ok(view.waiting[0]?.hideKey)
    const model = serveModel(view, [], words)
    assert.equal(model.asks[0].unhideKey, `hidden:${view.waiting[0].hideKey}`)
    const review = { ...view, waiting: view.waiting.map(one => ({ ...one, canHide: false })) }
    assert.equal(serveModel(review, [], words).asks[0].unhideKey, undefined)
  }
})

test('the terminal footer at 100 columns clips a Latin word only at a whole-word boundary', () => {
  const view = viewFor(STRINGS.en)
  const state = board.pinned(board.emptyBoardState, board.boardItems(view, []))
  for (const width of [80, 100, 120]) {
    const footer = board.boardScreen(view, [], state, STRINGS.en, { width, isColor: false }).trimEnd().split('\n').at(-1)
    assert.ok(board.displayColumns(footer) <= width, footer)
    assert.ok(footer.endsWith(STRINGS.en.boardKeysMove), footer)
    const shortened = footer.split(' · ' + STRINGS.en.boardKeysMove)[0]
    if (!shortened.endsWith('…')) continue
    const prefix = shortened.slice(0, -1)
    const full = board.boardScreen(view, [], state, STRINGS.en, { width: 1000, isColor: false }).trimEnd().split('\n').at(-1).split(' · ' + STRINGS.en.boardKeysMove)[0]
    assert.ok(full.startsWith(prefix), prefix)
    assert.ok(!/[A-Za-z0-9]$/.test(prefix) || !/[A-Za-z0-9]/.test(full[prefix.length] || ''), footer)
  }
})

test('no line of the terminal board is wider than a narrow window, and its keys and counts still show', () => {
  const queued = { messages: [], connections: [] }
  const working = progress.replace('state=waiting', 'state=working').replace('- [?] Blue or green?', '- [~] Paint it')
  const stopped = `${progress}
## Synthetic shelf
<!-- auto session=a11ce102 agent=codex state=idle updated=2026-11-04T01:00:00Z -->
### Left halfway
- [ ] Go on
<!-- /auto session=a11ce102 -->
<!-- auto session=a11ce103 agent=claude state=working updated=2026-10-20T06:00:00Z -->
### Stopped long ago
- [~] Go on
<!-- /auto session=a11ce103 -->
`
  const warning = 'A synthetic warning that is longer than any of the windows this test looks at, so it takes more than one line.'
  const details = 'Run this synthetic command to repair the board, then open it again: node agent-board.mjs doctor --fix'
  for (const [lang, words] of Object.entries(STRINGS)) for (const text of [progress, working, stopped, '## Empty\n']) for (let width = 40; width <= 90; width += 1) {
    const view = { ...buildView(parseProgress(text), [], null, now, 0, {}, words), ...(text === stopped ? { isSharedLockBlocked: true, stoppedAsking: 12, warning, details } : {}) }
    const state = board.pinned(board.emptyBoardState, board.boardWatchItems(view, [], board.emptyBoardState, words, queued))
    const lines = board.boardScreen(view, [], state, words, { width, isColor: false }).trimEnd().split('\n')
    for (const line of lines) assert.ok(board.displayColumns(line, lang !== 'en') <= width, `${lang} at ${width}: ${line}`)
    assert.ok(lines[0].startsWith(words.paneTitle) && ['⚠', '◐', '⚑', '✓'].every(mark => new RegExp(`${mark} \\d`).test(lines[0])), lines[0])
    // What stopped the board, and what to run, is read whole.
    const whole = lines.join('').replaceAll(' ', '')
    if (text === stopped) for (const notice of [words.sharedLockTerminal, warning, details]) assert.ok(whole.includes(notice.replaceAll(' ', '')), `${lang} at ${width}: ${notice}`)
    // A command broken over two lines could not be copied.
    if (text === stopped) assert.ok(lines.some(line => line.includes('npx @wenyuchiou/agent-board doctor --fix')), `${lang} at ${width}: ${lines.slice(0, 6).join(' / ')}`)
    const footer = lines.find(line => line.includes('Enter'))
    assert.ok(footer.includes('Enter') && footer.includes('q') && !footer.startsWith(' '), footer)
    // The question's own keys come first, before the ones that move and quit.
    const own = board.boardScreen(view, [], state, words, { width: 1000, isColor: false }).trimEnd().split('\n').at(-1).split(' ')[0]
    assert.ok(text !== progress || footer.startsWith(`${own} `), `${lang} at ${width}: ${footer}`)
  }
})

test('the count line keeps its words where they fit, and at 80 columns drops them only when a long count does not', () => {
  const words = STRINGS.en, view = viewFor(words)
  const first = (one, width) => board.boardScreen(one, [], board.emptyBoardState, words, { width, isColor: false }).split('\n')[0]
  assert.equal(first(view, 68), 'Progress  ⚠ 1 waiting  ◐ 0 in progress  ⚑ 0 due soon  ✓ 0 done today')
  assert.equal(first(view, 67), 'Progress  ⚠ 1  ◐ 0  ⚑ 0  ✓ 0')
  assert.equal(first({ ...view, overview: { ...view.overview, today: 1234567890123 } }, 80), 'Progress  ⚠ 1 waiting  ◐ 0 in progress  ⚑ 0 due soon  ✓ 1234567890123 done today')
  assert.equal(first({ ...view, overview: { ...view.overview, today: 12345678901234 } }, 80), 'Progress  ⚠ 1  ◐ 0  ⚑ 0  ✓ 12345678901234')
})

test('the terminal footer preserves Chinese glyphs and its column budget', () => {
  for (const words of [STRINGS['zh-TW'], STRINGS['zh-CN']]) {
    const view = viewFor(words)
    const state = board.pinned(board.emptyBoardState, board.boardItems(view, []))
    const footer = board.boardScreen(view, [], state, words, { width: 100, isColor: false }).trimEnd().split('\n').at(-1)
    assert.ok(board.displayColumns(footer, true) <= 100, footer)
    assert.ok(footer.endsWith(words.boardKeysMove), footer)
    assert.ok(!footer.includes('\ufffd'), footer)
  }
})
