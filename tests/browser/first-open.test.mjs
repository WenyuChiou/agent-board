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
const { STRINGS } = await import('../../hooks/strings.ts')
loader.deregister()

const NOW = Date.parse('2026-12-22T12:00:00Z')
const COMMAND = 'npx @wenyuchiou/agent-board setup'
const WORK = '## Synthetic\n<!-- auto session=abcd1234 agent=cursor state=working updated=2026-12-22T11:59:00Z -->\n### Synthetic work\n- [~] First step\n<!-- /auto session=abcd1234 -->\n'
const never = new Promise(() => {})

// The shipped page in a real browser on an empty board; only the board's answers are synthetic. No real home, program or
// board service is touched. `found`, `joined` and `untrusted` are the AIs on this computer, as /api/agents tells them, and a
// test may change them while the page is open. `look`, `question` and `setup` are awaited before their request is answered.
const opened = async (options, run) => {
  const { lang = 'en', isLan = false, found = [], connected = [], untrusted = [], look, question, setup, isTimed = false, width = 1280, height = 800 } = options
  const s = STRINGS[lang]
  const joined = new Set(connected)
  const reads = [], asked = [], posts = []
  let source = ''
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage({ viewport: { width, height } })
    if (isTimed) await page.clock.install({ time: NOW })
    const agentRow = agent => ({ agent, name: s.agentNames[agent], ...settingsAgentState(joined.has(agent), false, untrusted.includes(agent), found.includes(agent), s) })
    await page.route('**/*', async route => {
      const request = route.request()
      const url = new URL(request.url())
      if (url.pathname === '/api/board') {
        const model = serveModel(buildView(parseProgress(source), [], null, NOW, 0, {}, s), [], s, new Set(), isLan, undefined, false, { now: NOW, repoOf: () => null, versions: { board: 'synthetic', package: null }, unreadable: [] })
        return route.fulfill({ json: { model } })
      }
      if (url.pathname === '/api/agents' && url.searchParams.has('agent')) {
        const agent = url.searchParams.get('agent')
        const isSetup = url.searchParams.get('action') === 'setup'
        asked.push(agent)
        await question?.(agent)
        return route.fulfill({ json: { status: 200, count: 2, note: isSetup ? s.settingsAgentSetupConfirm(s.agentNames[agent], 2, false) : s.settingsAgentRemoveConfirm(s.agentNames[agent]) } })
      }
      if (url.pathname === '/api/agents') {
        reads.push(url.pathname)
        const status = await look?.(reads.length) ?? 200
        const rows = ['codex', 'cursor', 'grok', 'opencode'].map(agentRow)
        return route.fulfill({ status, json: status === 200 ? { rows: isLan ? rows.map(row => ({ ...row, button: null })) : rows } : {} })
      }
      if (url.pathname === '/api/agents/remove') {
        joined.delete(request.postDataJSON().agent)
        return route.fulfill({ json: { status: 200, note: 'Removed.' } })
      }
      if (url.pathname === '/api/agents/setup') {
        const { agent } = request.postDataJSON()
        posts.push(agent)
        const answer = await setup?.(agent, joined) ?? { status: 200, note: s.settingsAgentSetupDone(s.agentNames[agent]) }
        if (answer.status === 200) joined.add(agent)
        return route.fulfill({ status: answer.status, json: answer })
      }
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: servePage(s, 'synthetic', isLan) })
      return route.fulfill({ status: 404, body: '' })
    })
    await page.goto('https://agent-board.example.test/?t=synthetic')
    const start = page.locator('#board > .fresh')
    await start.waitFor()
    const row = agent => start.locator('.start-agents > li').filter({ hasText: s.agentNames[agent] })
    const press = (agent, label) => row(agent).getByRole('button', { name: `${label} ${s.agentNames[agent]}` })
    await run({ page, s, start, rows: start.locator('.start-agents > li'), row, press, joined, reads, asked, posts, show: text => { source = text } })
  } finally { await browser.close() }
}
// What the keyboard is on: a button by its name, anything else by its words.
const focused = page => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent ?? '')
const holdEnter = async page => {
  for (let times = 0; times < 8; times += 1) await page.keyboard.down('Enter')
  await page.keyboard.up('Enter')
}

test('an empty board lists the AIs found on this computer, one Set up button each and no command, in every language, light and dark, wide and at 375 px (#2681)', { timeout: 90_000 }, async () => {
  for (const lang of ['en', 'zh-TW', 'zh-CN']) {
    await opened({ lang, found: ['cursor', 'opencode'] }, async ({ page, s, start, rows, press }) => {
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
      await press('cursor', s.settingsAgentSetup).click()
      await press('cursor', s.settingsAgentConfirm).waitFor()
      await pictures('question')
    })
  }
})

test('Set up on the empty board asks in the row, sends what Settings sends, and the row changes without a reload (#2681)', { timeout: 60_000 }, async () => {
  await opened({ found: ['cursor', 'opencode'] }, async ({ page, s, start, rows, row, press, posts, show }) => {
    await page.evaluate(() => { window.isSamePage = true })
    const question = s.settingsAgentSetupConfirm('Cursor', 2, false)
    await press('cursor', s.settingsAgentSetup).press('Enter')
    await row('cursor').getByText(question).waitFor()
    assert.equal(await focused(page), question, 'the keyboard is on the question')
    await page.keyboard.press('Tab')
    assert.equal(await focused(page), `${s.settingsAgentConfirm} Cursor`)
    await page.keyboard.press('Tab')
    await page.keyboard.press('Enter')
    assert.equal(await focused(page), `${s.settingsAgentSetup} Cursor`, 'Cancel gives the keyboard back to Set up')
    assert.deepEqual(posts, [], 'nothing is sent before the person confirms')
    await press('cursor', s.settingsAgentSetup).click()
    await press('cursor', s.settingsAgentConfirm).click()
    await row('cursor').getByText(s.settingsAgentStart).waitFor()
    assert.deepEqual(posts, ['cursor'])
    assert.equal(await row('cursor').locator('button').count(), 0)
    await start.getByText(s.pgStartIn('Cursor')).waitFor()
    assert.equal(await press('opencode', s.settingsAgentSetup).count(), 1, 'the other AI can still be set up here')
    await press('opencode', s.settingsAgentSetup).press('Enter')
    await press('opencode', s.settingsAgentConfirm).press('Enter')
    await start.getByText(s.pgStartIn('Cursor / OpenCode')).waitFor()
    assert.equal(await rows.first().isVisible(), false, 'the list goes when every AI found is set up')
    assert.equal(await focused(page), s.pgStartIn('Cursor / OpenCode'), 'the keyboard is on the next step')
    show(WORK)
    await page.locator('#needs').waitFor()
    assert.equal(await start.count(), 0, 'an empty board no longer')
    assert.equal(await page.evaluate(() => window.isSamePage), true)
  })
})

test('a held Enter asks once and sends nothing by itself, and a late question does not take the keyboard from another row (#2681)', { timeout: 60_000 }, async () => {
  let release = () => {}
  let wait
  await opened({ found: ['cursor', 'opencode'], question: () => wait }, async ({ page, s, row, press, asked, posts }) => {
    await press('cursor', s.settingsAgentSetup).focus()
    await holdEnter(page)
    await press('cursor', s.settingsAgentConfirm).waitFor()
    await holdEnter(page)
    assert.deepEqual([asked, posts], [['cursor'], []])
    await press('cursor', s.settingsAgentConfirm).focus()
    await holdEnter(page)
    await row('cursor').getByText(s.settingsAgentStart).waitFor()
    await holdEnter(page)
    assert.deepEqual([asked, posts], [['cursor'], ['cursor']], 'one setup, and none of the next AI')
  })
  wait = new Promise(done => { release = done })
  await opened({ found: ['cursor', 'opencode'], question: () => wait }, async ({ page, s, row, press, posts }) => {
    await press('cursor', s.settingsAgentSetup).press('Enter')
    await row('cursor').getByText(s.pressPending).waitFor()
    await press('opencode', s.settingsAgentSetup).focus()
    release()
    await press('cursor', s.settingsAgentConfirm).waitFor()
    assert.equal(await focused(page), `${s.settingsAgentSetup} OpenCode`)
    assert.deepEqual(posts, [])
  })
})

test('a setup that fails says so in one short sentence, with the reason one press away in Settings, also when it left files behind (#2681)', { timeout: 60_000 }, async () => {
  const note = `agent-board: setup could not read ~/.cursor/hooks.json. Run ${COMMAND} --remove and try again.`
  for (const isHalfDone of [false, true]) {
    await opened({ found: ['cursor'], setup: (agent, joined) => { if (isHalfDone) joined.add(agent); return { status: 409, note } } }, async ({ page, s, start, row, press, reads }) => {
      await press('cursor', s.settingsAgentSetup).press('Enter')
      const looks = reads.length
      await press('cursor', s.settingsAgentConfirm).press('Enter')
      await press('cursor', s.pgConnectWhy).waitFor()
      while (reads.length === looks) await page.waitForTimeout(20)
      await page.waitForTimeout(100)
      assert.equal(await row('cursor').locator('.start-state').innerText(), s.pgConnectFailed)
      assert.equal(await focused(page), s.pgConnectFailed)
      const text = await start.innerText()
      assert.ok(!/~|\/|npx|remove/i.test(text), text)
      assert.ok(!text.includes(s.pgStartIn('Cursor')), 'an AI whose setup failed is not one to start')
      assert.equal(await press('cursor', s.settingsAgentSetup).count(), isHalfDone ? 0 : 1, 'another try is one press away, as in Settings')
      await press('cursor', s.pgConnectWhy).click()
      await page.locator('#settings-result').getByText(note).waitFor()
      if (!isHalfDone) return
      await page.locator('#settings-agent-list').getByRole('button', { name: `${s.settingsAgentRemove} Cursor` }).click()
      await page.locator('#settings-agent-yes').click()
      await page.locator('#settings-agent-list').getByRole('button', { name: `${s.settingsAgentSetup} Cursor` }).waitFor()
      await page.keyboard.press('Escape')
      assert.equal(await row('cursor').locator('.start-state').innerText(), s.settingsAgentNotSetUp, 'once it is removed, the failure is over')
    })
  }
})

test('the empty board never waits without a word: a slow look gives the command, and a request without an answer lets go (#2681)', { timeout: 60_000 }, async () => {
  let release = () => {}
  await opened({ isTimed: true, found: ['cursor'], look: () => new Promise(done => { release = done }) }, async ({ page, s, start, row }) => {
    assert.equal((await start.innerText()).includes(COMMAND), false)
    await page.clock.fastForward(1000)
    await start.getByText(s.pgStartAny).waitFor()
    release()
    await row('cursor').waitFor()
    assert.equal((await start.innerText()).includes(COMMAND), false, 'the rows take its place')
  })
  let answer = () => {}
  const setup = () => new Promise(done => { answer = done })
  await opened({ isTimed: true, found: ['cursor', 'opencode'], question: agent => agent === 'opencode' ? never : undefined, setup }, async ({ page, s, row, press }) => {
    await press('opencode', s.settingsAgentSetup).click()
    await press('cursor', s.settingsAgentSetup).click()
    await row('cursor').getByText(s.settingsAgentsBusy).waitFor()
    await page.clock.fastForward(60_000)
    await row('opencode').getByText(s.pgConnectFailed, { exact: true }).waitFor()
    await press('cursor', s.settingsAgentSetup).click()
    await press('cursor', s.settingsAgentConfirm).click()
    await row('cursor').getByText(s.pressPending).waitFor()
    await page.clock.fastForward(60_000)
    await row('cursor').getByText(s.pgConnectFailed, { exact: true }).waitFor()
    answer({ status: 200, note: s.settingsAgentSetupDone('Cursor') })
    await row('cursor').getByText(s.settingsAgentStart).waitFor()
  })
})

test('a row keeps up with what happens elsewhere: a failed look after a setup, a setup in a terminal, a removal in Settings (#2681)', { timeout: 60_000 }, async () => {
  const comeBack = page => page.evaluate(() => { window.dispatchEvent(new Event('focus')) })
  await opened({ found: ['cursor', 'opencode'], look: time => time === 2 ? 500 : 200 }, async ({ page, s, start, row, press, joined }) => {
    await press('cursor', s.settingsAgentSetup).click()
    await press('cursor', s.settingsAgentConfirm).click()
    await row('cursor').getByText(s.settingsAgentSetupDone('Cursor')).waitFor()
    await page.waitForTimeout(200)
    assert.equal(await row('cursor').locator('.start-state').innerText(), s.settingsAgentSetupDone('Cursor'), 'the failed look takes nothing back')
    joined.add('opencode')
    await comeBack(page)
    await start.getByText(s.pgStartIn('Cursor / OpenCode')).waitFor()
  })
  // Codex set up but not approved, Cursor set up: once Cursor is removed there is nothing to start, and both can be set up here.
  await opened({ found: ['codex', 'cursor'], connected: ['codex', 'cursor'], untrusted: ['codex'] }, async ({ page, s, start, row, press }) => {
    await start.getByText(s.pgStartIn('Cursor')).waitFor()
    await row('codex').getByText(s.settingsAgentApproval).waitFor()
    await page.locator('[data-settings-toggle]:visible').first().click()
    await page.locator('#settings-agent-list').getByRole('button', { name: `${s.settingsAgentRemove} Cursor` }).click()
    await page.locator('#settings-agent-yes').click()
    await page.locator('#settings-agent-list').getByRole('button', { name: `${s.settingsAgentSetup} Cursor` }).waitFor()
    await page.keyboard.press('Escape')
    await start.getByText(s.pgConnectHere).waitFor()
    for (const agent of ['codex', 'cursor']) assert.equal(await press(agent, s.settingsAgentSetup).count(), 1, agent)
  })
})

test('an empty board gives the command only when no AI is found, and no list when every one found is set up (#2681)', { timeout: 60_000 }, async () => {
  await opened({}, async ({ s, start, rows }) => {
    await start.getByText(s.pgNoAgents).waitFor()
    assert.ok(s.pgNoAgents.includes(COMMAND))
    assert.equal(await rows.count(), 0)
  })
  await opened({ found: ['cursor'], connected: ['cursor'] }, async ({ s, start, rows }) => {
    await start.getByText(s.pgStartIn('Cursor')).waitFor()
    assert.equal(await rows.first().isVisible(), false)
  })
})

test('the empty board on the network offers no button and asks for no AIs (#2681)', { timeout: 60_000 }, async () => {
  await opened({ isLan: true, found: ['cursor'], width: 375 }, async ({ page, s, start, reads }) => {
    await start.getByText(s.pgStartAny).waitFor()
    await page.evaluate(() => { window.dispatchEvent(new Event('focus')) })
    await page.waitForTimeout(200)
    assert.equal(await start.locator('button').count(), 0)
    assert.deepEqual(reads, [])
  })
})
