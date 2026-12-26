import { EN } from '../hooks/strings-en'
import { ZH_TW } from '../hooks/i18n'
import { ZH_CN } from '../hooks/strings-zh-cn'
import { heavyProgress } from './kit/heavy-text'
import { paneLines } from './kit/pane-lines'
import { FILE, PANE, PROPS, engineBeneath, expect, test, type Engine, type On, type World } from './pane-helpers'

// A hard stop of the computer can leave zero bytes in the place of the text of progress.md (#2771). The board's own script
// puts a blank board back (tests/board-storage.test.mjs). The pane writes without a lock, so it leaves the file alone and
// says where to look.
const NOW = Date.parse('2026-10-16T12:00:00.000Z')
const SECTOR = '\0'.repeat(512)
const GOOD = '# Progress\n\n## Demo\n### Water the plants\n- [ ] Fern\n- [ ] Ivy\n'

const worldOf = (board: string, lang = 'en'): World => ({
  files: new Map([[FILE, board]]), mtime: NOW, hasTasks: true, written: [], ran: [], store: { inboxDone: {}, autoConnectOff: true, lang, opened: ['others', 'waiting'] },
})
const open = async ($: Engine, on: On, world: World) => {
  const clock = engineBeneath(on, world)
  await $.session.start({ cwd: '/work/persona_framework', surface: 'desktop', isInteractive: true })
  await clock.advance(10)
  return clock
}
const shown = async ($: Engine): Promise<string[]> => {
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop', props: PROPS })
  try { return paneLines(await ui.drawn()) } finally { await ui.unmount() }
}
const says = async ($: Engine, line: string): Promise<boolean> => {
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop', props: PROPS })
  try { return await ui.find({ type: 'Text', text: line }) !== undefined } finally { await ui.unmount() }
}

test('the pane says that a crash damaged the board for as long as it is, and leaves the file alone (#2771)', async ($, on) => {
  const world = worldOf(GOOD)
  const clock = await open($, on, world)
  expect(await says($, EN.boardDamagedHere)).toBe(false)
  for (const [board, isDamaged] of [['\0'.repeat(GOOD.length), true], [GOOD, false], [`${SECTOR}\n${GOOD}`, true], [`${GOOD}\0\0\0`, false]] as const) {
    world.files.set(FILE, board)
    world.mtime += 1
    await clock.advance(2100)
    expect(await says($, EN.boardDamagedHere)).toBe(isDamaged)
    expect(world.files.get(FILE)).toBe(board)
  }
})

for (const [lang, line] of [['zh-TW', ZH_TW.boardDamagedHere], ['zh-CN', ZH_CN.boardDamagedHere]] as const) test(`the pane says it in ${lang} (#2771)`, async ($, on) => {
  await open($, on, worldOf(SECTOR, lang))
  expect(await says($, line)).toBe(true)
})

test('a big board says it in the one warning row of its short form (#2771)', { timeoutMs: 30_000 }, async ($, on) => {
  const world = worldOf(`${heavyProgress('huge', { now: NOW })}\n${SECTOR}\n`)
  world.at = NOW
  world.store = { autoConnectOff: true, lang: 'en' }
  await open($, on, world)
  const lines = await shown($)
  expect(lines.some(line => line.includes(EN.boardDamagedHere.slice(0, 40)))).toBe(true)
  expect(lines.length).toBeLessThanOrEqual(5)
})
