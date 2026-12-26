import type { On } from 'claude-code'
import { EN, FILE, JOBS, LIVE_SCRIPT, engineBeneath, expect, installedBoard, outside, test, type Engine, type World } from './pane-helpers'

// The desktop app's footer status line is plain text and cannot be pressed, so the Code tab draws one button
// above the input box while that line shows (#286).
const KEY = 'agent-board::open'
const ABOVE = { plugin: 'agent-board', component: 'AbovePrompt', surface: 'desktop', props: { hasSurvey: false } } as const

const codeTab = (more: Partial<World> = {}): World => ({
  files: new Map([[FILE, JOBS], [LIVE_SCRIPT, installedBoard()]]), mtime: 1, hasTasks: true, hasNoSurface: true,
  ran: [], debugLog: [], store: { autoConnectOff: true, lang: 'en' }, ...more,
})

const begin = ($: Engine) => $.session.start({ cwd: '/work/demo', surface: 'desktop', isInteractive: true })

// The app's own row above the input box, which stands wherever the plugin draws nothing.
const appRow = (on: On): void => {
  on('ui.render', { component: 'AbovePrompt' }, ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>the app's own row</Text>
  })
}

test('one press on the Code tab opens the pane while the footer status shows', async ($, on) => {
  // Closed by hand, so the pane is not opened at the start and the footer line is what the person sees.
  const world = codeTab({ store: { autoConnectOff: true, closedByPerson: true, lang: 'en' } })
  const clock = engineBeneath(on, world)
  const seen = outside(on, world)
  appRow(on)
  await begin($)
  await clock.advance(10)
  expect(seen.status.at(-1)).toContain(EN.statusBoardPage)
  const ui = await $.ui.mount(ABOVE)
  await ui.press({ key: KEY })
  expect(world.paneOpenCalls).toBe(1)
  expect(seen.status.at(-1)).toBeUndefined()
  expect(await ui.find({ type: 'Button', key: KEY })).toBeUndefined()
  expect(world.ran?.some(argv => argv.includes('--serve'))).toBe(false)
  await ui.unmount()
})

test('one press on the Code tab opens the board page when no pane can be placed, and says where it is', async ($, on) => {
  const url = `http://127.0.0.1:34567/?t=${'a'.repeat(32)}`
  const world = codeTab({ paneReason: 'no attached surface places panes (desktop)', liveOutput: `${EN.serveAt(url)}\n` })
  const clock = engineBeneath(on, world)
  outside(on, world)
  appRow(on)
  await begin($)
  await clock.advance(10)
  const ui = await $.ui.mount(ABOVE)
  await ui.press({ key: KEY })
  expect(world.ran?.filter(argv => argv.includes('--serve')).length).toBe(1)
  expect(world.debugLog?.some(entry => entry.to === 'transcript' && entry.text.includes(url))).toBe(true)
  await ui.unmount()
})

test('the open-board button is drawn only for the Code tab, and not over a survey', async ($, on) => {
  const world = codeTab({ store: { autoConnectOff: true, closedByPerson: true, lang: 'en' } })
  const clock = engineBeneath(on, world)
  outside(on, world)
  appRow(on)
  await begin($)
  await clock.advance(10)
  for (const one of [{ ...ABOVE, surface: 'terminal' }, { ...ABOVE, props: { hasSurvey: true } }] as const) {
    const other = await $.ui.mount(one)
    expect(await other.find({ type: 'Button', key: KEY })).toBeUndefined()
    await other.unmount()
  }
  const ui = await $.ui.mount(ABOVE)
  expect(await ui.find({ type: 'Button', key: KEY })).toBeDefined()
  await ui.unmount()
})
