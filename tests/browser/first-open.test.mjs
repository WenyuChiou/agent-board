import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { artifacts, chromium } from './fixture.mjs'

const loader = registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.startsWith(new URL('../../hooks/', import.meta.url).href) && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier)) return next(`${specifier}.ts`, context)
  return next(specifier, context)
} })
const { buildView } = await import('../../hooks/view.ts')
const { parseProgress } = await import('../../hooks/parse.ts')
const { serveModel, servePage } = await import('../../hooks/serve.ts')
const { settingsAgentState } = await import('../../hooks/settings-agents.ts')
const { agentFacts } = await import('../../hooks/agent-facts.ts')
const { RECEIVER_ROUTES } = await import('../../hooks/receiver-routes.ts')
const { STRINGS } = await import('../../hooks/strings.ts')
loader.deregister()

const NOW = Date.parse('2026-12-22T12:00:00Z')
const COMMAND = /npx @wenyuchiou\/agent-board@\d+\.\d+\.\d+ setup/
const WORK = '## Synthetic\n<!-- auto session=abcd1234 agent=cursor state=working updated=2026-12-22T11:59:00Z -->\n### Synthetic work\n- [~] First step\n<!-- /auto session=abcd1234 -->\n'

// The shipped page in a real browser on an empty board; only the board's answers are synthetic. No real home, program or
// board service is touched. `found`, `joined` and `untrusted` are the AIs on this computer, as /api/agents tells them, and
// `notes` what it says beside one; a test may change them while the page is open. `look`, `question` and `setup` are awaited
// before their request is answered.
const opened = async (options, run) => {
  const { lang = 'en', isLan = false, agents = ['codex', 'cursor', 'grok', 'opencode'], found = [], connected = [], live = [], untrusted = [], look, question, setup, isTimed = false, width = 1280, height = 800 } = options
  const s = STRINGS[lang]
  const joined = new Set(connected), waiting = new Set(untrusted), notes = new Map()
  const reads = [], asked = [], posts = []
  const board = { text: '', isDown: false }
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage({ viewport: { width, height } })
    if (isTimed) await page.clock.install({ time: NOW })
    const factsOf = agent => agentFacts({ agent, isSetUp: joined.has(agent), isBroken: false, installed: true, trust: !waiting.has(agent), blocks: [], log: board.log ?? '', queued: [], routes: RECEIVER_ROUTES, now: NOW })
    const agentRow = agent => ({ agent, name: s.agentNames[agent], ...settingsAgentState(factsOf(agent), joined.has(agent), found.includes(agent), s, agent, NOW), facts: factsOf(agent), ...(notes.has(agent) ? { note: notes.get(agent) } : {}) })
    await page.route('**/*', async route => {
      const request = route.request()
      const url = new URL(request.url())
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: servePage(s, 'synthetic', isLan) })
      if (board.isDown) return route.abort()
      if (url.pathname === '/api/board') {
        const model = serveModel(buildView(parseProgress(board.text), [], null, NOW, 0, {}, s), [], s, new Set(), isLan, undefined, false, { now: NOW, repoOf: () => null, versions: { board: 'synthetic', package: null }, unreadable: [] })
        return route.fulfill({ json: { model, messaging: { connections: live.map(agent => ({ agent, id: `${agent}-1`, session: 'synthetic' })), messages: [] } } })
      }
      if (url.pathname === '/api/agents' && url.searchParams.has('agent')) {
        const agent = url.searchParams.get('agent')
        const isSetup = url.searchParams.get('action') === 'setup'
        asked.push(agent)
        await question?.(agent, asked.length)
        return route.fulfill({ json: { status: 200, count: 2, note: isSetup ? s.settingsAgentSetupConfirm(s.agentNames[agent], waiting.has(agent) ? 0 : 2, waiting.has(agent)) : s.settingsAgentRemoveConfirm(s.agentNames[agent]) } })
      }
      if (url.pathname === '/api/agents') {
        // The rows are as they were when the board was asked, however long its answer takes.
        const rows = agents.map(agentRow)
        reads.push(url.pathname)
        const status = await look?.(reads.length) ?? 200
        return route.fulfill({ status, json: status === 200 ? { rows } : {} })
      }
      if (url.pathname === '/api/agents/setup') {
        const { agent } = request.postDataJSON()
        posts.push(agent)
        const answer = await setup?.(agent) ?? { status: 200, note: s.settingsAgentSetupDone(s.agentNames[agent]) }
        if (answer.status === 200) { joined.add(agent); waiting.delete(agent) }
        return route.fulfill({ status: answer.status, json: answer })
      }
      return route.fulfill({ status: 404, body: '' })
    })
    await page.goto('https://agent-board.example.test/?t=synthetic')
    const start = page.locator('#board > .fresh')
    await start.waitFor()
    const row = agent => start.locator('.start-agents > li').filter({ hasText: s.agentNames[agent] })
    const settings = page.locator('#settings')
    await run({
      page, s, start, row, settings, joined, waiting, notes, reads, asked, posts, board,
      rows: start.locator('.start-agents > li'),
      press: agent => row(agent).getByRole('button', { name: `${s.settingsAgentSetup} ${s.agentNames[agent]}` }),
      inSettings: (agent, label = s.settingsAgentSetup) => settings.getByRole('button', { name: `${label} ${s.agentNames[agent]}` }),
      question: (agent, count = 2) => settings.locator('#settings-agent-ask').getByText(s.settingsAgentSetupConfirm(s.agentNames[agent], count, count === 0)),
      confirm: settings.getByRole('button', { name: s.settingsAgentConfirm }),
      close: settings.getByRole('button', { name: s.settingsClose }),
      said: settings.locator('#settings-result'),
      comeBack: () => page.evaluate(() => { window.dispatchEvent(new Event('focus')) }),
      // What the keyboard is on: the question, a button by its name, anything else by its words.
      focused: () => page.evaluate(() => {
        const at = document.activeElement
        return at?.id === 'settings-agent-ask' ? 'the question' : at?.getAttribute('aria-label') ?? at?.textContent ?? ''
      }),
      holdEnter: async () => {
        for (let times = 0; times < 8; times += 1) { await page.keyboard.down('Enter'); await page.waitForTimeout(20) }
        await page.keyboard.up('Enter')
      },
    })
  } finally { await browser.close() }
}
const never = new Promise(() => {})
const held = () => { let release = () => {}; const until = new Promise(done => { release = done }); return { until, release } }

test('an empty board lists the AIs found on this computer, one Set up button each and no command, in every language, light and dark, wide and at 375 px (#2681)', { timeout: 90_000 }, async () => {
  for (const lang of ['en', 'zh-TW', 'zh-CN']) {
    await opened({ lang, found: ['cursor', 'opencode'] }, async ({ page, s, start, rows, press, question }) => {
      await rows.first().waitFor()
      assert.deepEqual(await rows.locator('strong').allInnerTexts(), [s.agentNames.cursor, s.agentNames.opencode])
      assert.deepEqual(await rows.locator('button').allInnerTexts(), [s.settingsAgentSetup, s.settingsAgentSetup])
      const text = await start.innerText()
      assert.ok(text.includes(s.pgConnectHere), text)
      assert.ok(!text.includes('npx'), text)
      const pictures = async state => {
        for (const width of [1280, 375]) for (const colorScheme of ['light', 'dark']) {
          await page.setViewportSize({ width, height: 800 })
          await page.emulateMedia({ colorScheme })
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `${lang} ${width}: nothing is wider than the window`)
          await page.screenshot({ path: join(artifacts, `synthetic-first-open-${state}-${lang}-${width}-${colorScheme}.png`), fullPage: true, animations: 'disabled' })
        }
      }
      await pictures('list')
      await press('cursor').click()
      await question('cursor').waitFor()
      await pictures('question')
    })
  }
})

test("Set up on the empty board goes to that AI's question in Settings, and the list follows the board without a reload (#2681)", { timeout: 60_000 }, async () => {
  await opened({ found: ['cursor', 'opencode'] }, async ({ page, s, start, rows, row, press, settings, inSettings, question, confirm, close, said, focused, asked, posts, board }) => {
    await page.evaluate(() => { window.isSamePage = true })
    await press('cursor').press('Enter')
    await question('cursor').waitFor()
    assert.equal(await focused(), 'the question')
    await page.keyboard.press('Enter')
    await page.keyboard.press('Shift+Tab')
    assert.equal(await focused(), `${s.settingsAgentSetup} OpenCode`)
    await page.keyboard.press('Tab')
    assert.equal(await focused(), s.settingsAgentConfirm)
    await page.keyboard.press('Tab')
    await page.keyboard.press('Enter')
    assert.equal(await question('cursor').isVisible(), false, 'Cancel takes the question away')
    assert.equal(await focused(), `${s.settingsAgentSetup} Cursor`)
    assert.deepEqual([asked, posts], [['cursor'], []], 'nothing is sent before the person confirms')
    await page.keyboard.press('Enter')
    await question('cursor').waitFor()
    await page.keyboard.press('Tab')
    await page.keyboard.press('Enter')
    await said.getByText(s.settingsAgentSetupDone('Cursor')).waitFor()
    await inSettings('cursor', s.settingsAgentRemove).waitFor()
    assert.deepEqual(posts, ['cursor'])
    await close.click()
    assert.equal(await row('cursor').innerText().then(text => text.replace(/\s+/g, ' ')), `Cursor ${s.factNotYet} · ${s.factPaste}`)
    assert.equal(await focused(), s.pgStartIn('Cursor'), 'the pressed button is gone: the keyboard is on the next step')
    await press('opencode').press('Enter')
    await confirm.press('Enter')
    await inSettings('opencode', s.settingsAgentRemove).waitFor()
    await page.keyboard.press('Escape')
    await start.getByText(s.pgStartIn('Cursor / OpenCode')).waitFor()
    assert.equal(await rows.first().isVisible(), false, 'the list goes when every AI found is set up')
    board.text = WORK
    await page.locator('#needs').waitFor()
    assert.equal(await start.count(), 0, 'an empty board no longer')
    assert.equal(await settings.isVisible(), false)
    assert.equal(await page.evaluate(() => window.isSamePage), true)
  })
})

test('a Set up press in Settings shows its question whole, with both buttons, also below what the press before it said (#2685)', { timeout: 60_000 }, async () => {
  const found = ['codex', 'cursor', 'opencode', 'grok', 'muse', 'hermes', 'openclaw', 'antigravity', 'deepseek']
  for (const viewport of [{ width: 1280, height: 720 }, { width: 1280, height: 520 }, { width: 375, height: 667 }]) {
    await opened({ agents: found, found }, async ({ page, s, press, inSettings, question, confirm, settings, said }) => {
      const buttons = [confirm, settings.getByRole('button', { name: s.settingsAgentCancel })]
      const words = settings.locator('#settings-agent-question')
      const whole = async when => {
        for (const part of [words, ...buttons]) {
          const seen = await part.evaluate(node => {
            const { left, right, top, bottom } = node.getBoundingClientRect()
            return [[left + 4, top + 2], [right - 4, bottom - 2]].map(([x, y]) => node.contains(document.elementFromPoint(x, y)))
          })
          assert.deepEqual(seen, [true, true], `${await part.innerText()}, ${when}, at ${viewport.width}x${viewport.height}`)
        }
      }
      await page.setViewportSize(viewport)
      await press('cursor').click()
      await question('cursor').waitFor()
      await whole('from the empty board')
      await page.waitForTimeout(550)
      await confirm.click()
      await said.getByText(s.settingsAgentSetupDone('Cursor')).waitFor()
      await inSettings('opencode').click()
      await question('opencode').waitFor()
      await whole('after another setup')
    })
  }
})

test('an Enter held down and a double click press one button, on the list and in Settings (#2681)', { timeout: 60_000 }, async () => {
  await opened({ found: ['cursor', 'opencode'] }, async ({ page, s, press, settings, question, confirm, close, said, holdEnter, asked, posts }) => {
    await press('cursor').focus()
    await holdEnter()
    await question('cursor').waitFor()
    assert.deepEqual([asked, posts], [['cursor'], []])
    await confirm.focus()
    await holdEnter()
    await said.getByText(s.settingsAgentSetupDone('Cursor')).waitFor()
    assert.deepEqual([asked, posts], [['cursor'], ['cursor']])
    await close.focus()
    await holdEnter()
    assert.equal(await settings.isVisible(), false, 'closed, and not opened again by the button that has the keyboard now')
    const { x, y, width, height } = await press('opencode').boundingBox()
    for (const size of [1280, 375]) {
      await page.setViewportSize({ width: size, height: 800 })
      await press('opencode').dblclick()
      await question('opencode').waitFor()
      await page.keyboard.press('Escape')
    }
    assert.ok(x >= 0 && y >= 0 && width >= 24 && height >= 24)
    assert.deepEqual([asked, posts], [['cursor', 'opencode', 'opencode'], ['cursor']])
  })
})

test('a question belongs to the press that asked for it: a close, a newer press, a changed row and a failed look each end it (#2681)', { timeout: 60_000 }, async () => {
  const cursor = held()
  await opened({ found: ['cursor', 'opencode'], question: (agent, time) => agent === 'cursor' && time === 1 ? cursor.until : undefined }, async ({ page, press, settings, inSettings, question, confirm, close, said, posts, s }) => {
    await press('cursor').click()
    await close.click()
    await press('opencode').click()
    await question('opencode').waitFor()
    cursor.release()
    await page.waitForTimeout(200)
    assert.equal(await question('opencode').isVisible(), true, 'the late question for Cursor changes nothing')
    await inSettings('cursor').click()
    await question('cursor').waitFor()
    await confirm.press('Enter')
    await said.getByText(s.settingsAgentSetupDone('Cursor')).waitFor()
    assert.deepEqual(posts, ['cursor'])
    assert.equal(await settings.isVisible(), true)
  })
  await opened({ found: ['cursor'], question: (agent, time) => time === 1 ? never : undefined }, async ({ press, question, close }) => {
    await press('cursor').click()
    await close.click()
    await press('cursor').click()
    await question('cursor').waitFor()
  })
  // Set up in a terminal while the list still says that it is not.
  const late = held()
  await opened({ found: ['cursor'], question: () => late.until }, async ({ page, s, press, inSettings, question, joined, posts, focused }) => {
    joined.add('cursor')
    await press('cursor').click()
    await inSettings('cursor', s.settingsAgentRemove).waitFor()
    late.release()
    await page.waitForTimeout(200)
    assert.equal(await question('cursor').isVisible(), false)
    assert.equal(await focused(), s.settingsClose)
    assert.deepEqual(posts, [])
  })
  // Codex waits for approval, then its setup is removed elsewhere: its button is the same, the question would not be.
  await opened({ found: ['codex'], connected: ['codex'], untrusted: ['codex'] }, async ({ s, press, question, joined, waiting, comeBack, focused }) => {
    await press('codex').click()
    await question('codex', 0).waitFor()
    joined.delete('codex')
    waiting.delete('codex')
    await comeBack()
    await question('codex', 0).waitFor({ state: 'hidden' })
    assert.equal(await focused(), `${s.settingsAgentSetup} Codex`)
  })
  // The same button and state, but the board would refuse now; then a look that fails, which holds no row at all.
  let status = 200
  await opened({ found: ['cursor'], look: () => status }, async ({ s, press, settings, inSettings, question, said, notes, comeBack, focused, posts }) => {
    await press('cursor').click()
    await question('cursor').waitFor()
    notes.set('cursor', 'Synthetic refusal')
    await comeBack()
    await settings.getByText('Synthetic refusal').waitFor()
    assert.deepEqual([await question('cursor').isVisible(), await focused()], [false, `${s.settingsAgentSetup} Cursor`])
    await inSettings('cursor').press('Enter')
    await question('cursor').waitFor()
    status = 500
    await comeBack()
    await said.getByText(s.settingsAgentsReadFailed).waitFor()
    assert.deepEqual([await question('cursor').isVisible(), await focused(), posts], [false, `${s.settingsAgentSetup} Cursor`, []])
  })
})

test('a question takes the keyboard only from where the press left it, and a key or a click meant for something else confirms nothing (#2681)', { timeout: 60_000 }, async () => {
  const cursor = held()
  await opened({ found: ['cursor', 'opencode'], question: agent => agent === 'cursor' ? cursor.until : undefined }, async ({ page, s, press, settings, question, close, focused, asked, posts }) => {
    // Two presses of Enter, one after the other: the second one closes what the first one opened.
    await press('cursor').focus()
    await page.keyboard.press('Enter')
    await page.keyboard.press('Enter')
    assert.deepEqual([await settings.isVisible(), await focused()], [false, `${s.settingsAgentSetup} Cursor`])
    // On the way to OpenCode when Cursor's question comes.
    await page.keyboard.press('Enter')
    await page.keyboard.press('Tab')
    await page.keyboard.press('Tab')
    cursor.release()
    await question('cursor').waitFor()
    assert.equal(await focused(), `${s.settingsAgentSetup} OpenCode`)
    await page.keyboard.press('Enter')
    await question('opencode').waitFor()
    assert.deepEqual([asked, posts, await focused()], [['cursor', 'cursor', 'opencode'], [], 'the question'])
    await close.click()
  })
  // Seven AIs in a small window. The clock stands still, so the first click comes in the moment the question does.
  const agents = ['codex', 'cursor', 'grok', 'opencode', 'antigravity', 'hermes', 'openclaw']
  await opened({ agents, found: agents, isTimed: true, width: 375, height: 667 }, async ({ page, s, press, inSettings, question, confirm, focused, posts }) => {
    await press('openclaw').waitFor()
    await page.clock.pauseAt(NOW + 60_000)
    await press('openclaw').click()
    await question('openclaw').waitFor()
    for (const place of [question('openclaw'), confirm]) {
      const { y, height } = await place.boundingBox()
      assert.ok(y >= 0 && y + height <= 667, `inside the window: ${y} and ${height} high`)
    }
    await confirm.click()
    assert.equal(await question('openclaw').isVisible(), true)
    // A button that went down as the question came up, and is let go only later.
    const { x, y, width, height } = await confirm.boundingBox()
    await page.mouse.move(x + width / 2, y + height / 2)
    await page.mouse.down()
    await page.clock.fastForward(600)
    // A second pointer elsewhere in Settings does not make the first one a later press.
    await page.locator('#settings-close').dispatchEvent('pointerdown')
    await page.mouse.up()
    assert.deepEqual([await question('openclaw').isVisible(), await focused()], [true, 'the question'])
    await page.keyboard.press('Enter')
    assert.deepEqual([await question('openclaw').isVisible(), posts], [true, []])
    // A touch that scrolls, a press let go beside Confirm and one of the middle button make no click; an assistive tool's click
    // has no press before it.
    await page.locator('#settings-agent-cancel').click()
    for (const [agent, end, place, button = 0] of [['openclaw', 'pointercancel', () => confirm], ['hermes', 'pointerup', () => question('hermes')], ['codex', 'pointerup', () => confirm, 1]]) {
      await inSettings(agent).click()
      await question(agent).waitFor()
      await confirm.dispatchEvent('pointerdown', { pointerId: 9, button })
      await place().dispatchEvent(end, { pointerId: 9, button })
      await page.clock.fastForward(600)
      await confirm.dispatchEvent('click', { detail: 1 })
      await question(agent).waitFor({ state: 'hidden' })
      await inSettings(agent, s.settingsAgentRemove).waitFor()
    }
    assert.deepEqual(posts, ['openclaw', 'hermes', 'codex'])
  })
})

test('a look while Settings is open leaves the same rows and the keyboard where they are (#2681)', { timeout: 60_000 }, async () => {
  const setup = held()
  await opened({ found: ['cursor', 'opencode'], setup: () => setup.until }, async ({ page, s, press, inSettings, question, confirm, comeBack, focused, asked }) => {
    await page.locator('#settings-toggle').click()
    const { x, y, width, height } = await inSettings('opencode').boundingBox()
    await page.mouse.move(x + width / 2, y + height / 2)
    await page.mouse.down()
    const looked = page.waitForResponse('**/api/agents')
    await comeBack()
    await looked
    await page.waitForTimeout(200)
    await page.mouse.up()
    await question('opencode').waitFor()
    await page.keyboard.press('Escape')
    // Cursor's setup ends while Settings is open once more, for OpenCode.
    await press('cursor').press('Enter')
    await question('cursor').waitFor()
    await page.waitForTimeout(600)
    await confirm.click()
    await page.keyboard.press('Escape')
    await press('opencode').press('Enter')
    setup.release()
    await inSettings('cursor', s.settingsAgentRemove).waitFor()
    await page.waitForTimeout(200)
    assert.equal(await focused(), s.settingsClose)
    assert.deepEqual(asked, ['opencode', 'cursor'], 'one setup at a time: OpenCode has no question yet')
  })
})

test('a row whose time moves on shows the new one and keeps its button, with the keyboard on it (#2684)', { timeout: 60_000 }, async () => {
  await opened({ connected: ['cursor'], found: ['opencode'] }, async ({ page, s, row, settings, inSettings, comeBack, focused, board }) => {
    const { minutes } = s.doctor.plain.ago
    const failed = async ago => {
      board.log = `${new Date(NOW - ago * 60_000).toISOString()} cursor REPORTER_FAILED LOCK_BUSY`
      const looked = page.waitForResponse('**/api/agents')
      await comeBack()
      await looked
      await row('cursor').getByText(s.factStopped(minutes(ago))).waitFor()
    }
    await failed(30)
    await page.locator('#settings-toggle').click()
    const button = inSettings('cursor', s.settingsAgentRemove)
    await button.focus()
    const name = await focused()
    await button.evaluate(node => { node.dataset.same = 'yes' })
    await failed(5)
    await settings.getByText(s.factStopped(minutes(5))).waitFor()
    assert.equal(await focused(), name)
    assert.equal(await button.getAttribute('data-same'), 'yes', 'the button itself stays: a press on its way is not lost')
  })
})

test('closing Settings gives the keyboard back to the button that opened it, or to what stands there now (#2681)', { timeout: 60_000 }, async () => {
  const ways = [({ page }) => page.keyboard.press('Escape'), ({ close }) => close.press('Enter'), ({ page }) => page.mouse.click(5, 5)]
  await opened({ found: ['cursor', 'opencode'] }, async context => {
    const { page, s, press, settings, inSettings, question, focused, joined, board } = context
    for (const leave of ways) {
      await press('opencode').press('Enter')
      await question('opencode').waitFor()
      await leave(context)
      await settings.waitFor({ state: 'hidden' })
      assert.equal(await focused(), `${s.settingsAgentSetup} OpenCode`)
    }
    joined.add('opencode')
    await press('opencode').press('Enter')
    await inSettings('opencode', s.settingsAgentRemove).waitFor()
    await page.keyboard.press('Escape')
    assert.equal(await focused(), s.pgStartIn('OpenCode'))
    await press('cursor').press('Enter')
    await question('cursor').waitFor()
    board.text = WORK
    await page.locator('#needs').waitFor({ state: 'attached' })
    assert.equal(await question('cursor').isVisible(), true, 'the first task does not close Settings')
    await page.keyboard.press('Escape')
    assert.equal(await focused(), s.settingsTitle, 'the list is gone')
  })
})

test('a setup that fails says why in Settings and changes nothing in the list, also when Settings was closed meanwhile (#2681)', { timeout: 60_000 }, async () => {
  const note = `agent-board: setup could not read ~/.cursor/hooks.json. Run npx @wenyuchiou/agent-board setup --remove and try again.`
  const answer = held()
  await opened({ found: ['cursor'], setup: async () => { await answer.until; return { status: 409, note } } }, async ({ s, start, row, press, question, confirm, close, said, posts }) => {
    await press('cursor').click()
    await confirm.press('Enter')
    await close.click()
    await press('cursor').click()
    await said.getByText(s.settingsAgentsBusy).waitFor()
    await close.click()
    answer.release()
    await start.page().waitForTimeout(200)
    assert.equal(await row('cursor').innerText().then(text => text.replace(/\s+/g, ' ')), `Cursor ${s.settingsAgentNotSetUp} ${s.settingsAgentSetup}`)
    assert.ok(!/~|npx|--remove/.test(await start.innerText()))
    await press('cursor').click()
    await said.getByText(note).waitFor()
    await question('cursor').waitFor()
    await close.click()
    await press('cursor').click()
    await question('cursor').waitFor()
    assert.equal(await said.innerText(), '', 'what was said once is not said again')
    assert.deepEqual(posts, ['cursor'])
  })
})

test('the empty board never waits without a word: a slow look, a failed one, and an answer the board kept (#2681)', { timeout: 60_000 }, async () => {
  const slow = held()
  await opened({ isTimed: true, found: ['cursor'], look: () => slow.until }, async ({ page, s, start, row }) => {
    assert.doesNotMatch(await start.innerText(), COMMAND)
    await page.clock.fastForward(1000)
    await start.getByText(s.pgStartAny).waitFor()
    slow.release()
    await row('cursor').waitFor()
    assert.doesNotMatch(await start.innerText(), COMMAND, 'the rows take its place')
  })
  await opened({ isTimed: true, found: ['cursor', 'opencode'], look: time => time === 1 ? 500 : 200 }, async ({ page, s, start, rows, row, press, settings, comeBack, joined }) => {
    await start.getByText(s.pgStartAny).waitFor()
    await comeBack()
    await rows.first().waitFor()
    // Set up in a terminal less than ten seconds after the board looked: the first answer is the kept one.
    const before = await press('opencode').elementHandle()
    const kept = page.waitForResponse('**/api/agents')
    await comeBack()
    await kept
    await page.waitForTimeout(200)
    assert.equal(await before.evaluate(node => node.isConnected), true, 'the same rows are not drawn again')
    joined.add('cursor')
    await page.clock.fastForward(10_000)
    await start.getByText(s.pgStartIn('Cursor')).waitFor()
    assert.equal(await row('cursor').locator('button').count(), 0)
    assert.equal(await settings.isVisible(), false)
    assert.equal(await settings.locator('#settings-result').innerText(), '', 'a failed look with Settings closed says nothing there')
  })
})

test('the list never says the opposite of a setup that has just worked, also when the look after it fails (#2681)', { timeout: 60_000 }, async () => {
  // Without a connected AI the command stands in for the old rows; with one, its name does.
  for (const live of [[], ['claude']]) {
    let status = 200
    const setup = held()
    await opened({ found: ['cursor', 'opencode'], live, look: () => status, setup: () => setup.until }, async ({ s, start, rows, row, press, confirm, close, comeBack }) => {
      const names = [...live.map(agent => s.agentNames[agent]), 'Cursor'].join(' / ')
      await press('cursor').click()
      await confirm.press('Enter')
      await close.click()
      status = 500
      setup.release()
      await rows.first().waitFor({ state: 'detached' })
      await start.getByText(live.length === 0 ? s.pgStartAny : s.pgStartIn(s.agentNames.claude), { exact: true }).waitFor()
      status = 200
      await comeBack()
      await start.getByText(s.pgStartIn(names), { exact: true }).waitFor()
      assert.equal(await row('cursor').innerText().then(text => text.replace(/\s+/g, ' ')), `Cursor ${s.factNotYet} · ${s.factPaste}`)
      assert.equal(await press('opencode').isVisible(), true)
    })
  }
})

test('a lost board leaves the buttons of the list on, and Settings says what it cannot do until the board is back (#2681)', { timeout: 60_000 }, async () => {
  await opened({ found: ['cursor'] }, async ({ page, s, press, inSettings, question, close, said, comeBack, focused, board }) => {
    await press('cursor').waitFor()
    board.isDown = true
    await comeBack()
    await page.getByText(s.serveOffline).first().waitFor()
    assert.equal(await press('cursor').isEnabled(), true)
    await press('cursor').click()
    await said.getByText(s.settingsAgentsReadFailed).waitFor()
    assert.equal(await question('cursor').isVisible(), false)
    board.isDown = false
    await comeBack()
    // The rows of the last good answer stay in Settings, so only the sentence says that the next one has come.
    await said.getByText(s.settingsAgentsReadFailed).waitFor({ state: 'hidden' })
    assert.equal(await said.innerText(), '', 'the next answer takes the failure away')
    await close.click()
    await press('cursor').click()
    await question('cursor').waitFor()
    assert.equal(await focused(), 'the question')
    board.isDown = true
    await comeBack()
    await question('cursor').waitFor({ state: 'hidden' })
    assert.equal(await focused(), s.settingsClose, 'the button of that AI is off, so Close has the keyboard')
  })
  // The AIs come only after the board was lost, and the board stays lost for a while: their buttons come back with it.
  const first = held()
  await opened({ found: ['cursor'], look: () => first.until }, async ({ page, s, press, board }) => {
    const button = page.locator('[data-settings-agent="cursor"]')
    board.isDown = true
    await page.getByText(s.serveOffline).first().waitFor()
    first.release()
    await press('cursor').waitFor()
    await page.waitForFunction(() => document.querySelector('[data-settings-agent="cursor"]').disabled)
    board.isDown = false
    await page.waitForFunction(text => !document.body.innerText.includes(text), s.serveOffline)
    assert.equal(await button.isEnabled(), true)
  })
})

test('the list names the AIs that are connected already, and goes when none is left to set up (#2681)', { timeout: 60_000 }, async () => {
  await opened({}, async ({ s, start, rows }) => {
    await start.getByText(s.pgNoAgents).waitFor()
    assert.match(s.pgNoAgents, COMMAND)
    assert.equal(await rows.count(), 0)
  })
  await opened({ found: ['cursor'], connected: ['cursor'] }, async ({ s, start, rows }) => {
    await start.getByText(s.pgStartIn('Cursor')).waitFor()
    assert.equal(await rows.first().isVisible(), false)
  })
  // A Claude Code session that opened the board is connected; the other AI is still offered.
  await opened({ found: ['cursor'], live: ['claude'] }, async ({ s, start, press }) => {
    await press('cursor').waitFor()
    await start.getByText(s.pgStartIn(s.agentNames.claude)).waitFor()
  })
})

test('the empty board on the network offers no button and asks for no AIs (#2681)', { timeout: 60_000 }, async () => {
  await opened({ isLan: true, found: ['cursor'], width: 375 }, async ({ page, s, start, settings, comeBack, reads }) => {
    await start.getByText(s.pgStartAny).waitFor()
    await comeBack()
    await page.waitForTimeout(200)
    assert.deepEqual(reads, [])
    await page.locator('#settings-toggle').click()
    await settings.getByText(s.settingsAgentNotSetUp).first().waitFor()
    assert.equal(await start.locator('button').count(), 0, 'nor after Settings has read them')
  })
})
