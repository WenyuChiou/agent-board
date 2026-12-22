import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import { chromium } from './fixture.mjs'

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

// The shipped page in a real browser on an empty board; only the board's answers are synthetic. No real home, program or
// board service is touched. `found` and `connected` are the AIs on this computer, as /api/agents tells them.
const opened = async (options, run) => {
  const { lang = 'en', isLan = false, found = [], connected = [], setup = () => ({ status: 200 }), width = 1280, height = 800, held = null } = options
  const s = STRINGS[lang]
  const joined = new Set(connected)
  const posts = []
  const reads = []
  let source = ''
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage({ viewport: { width, height } })
    await page.route('**/*', async route => {
      const request = route.request()
      const url = new URL(request.url())
      if (url.pathname === '/api/board') {
        const model = serveModel(buildView(parseProgress(source), [], null, NOW, 0, {}, s), [], s, new Set(), isLan, undefined, false, { now: NOW, repoOf: () => null, versions: { board: 'synthetic', package: null }, unreadable: [] })
        return route.fulfill({ json: { model } })
      }
      if (url.pathname === '/api/agents' && url.searchParams.has('agent')) {
        const name = s.agentNames[url.searchParams.get('agent')]
        assert.equal(url.searchParams.get('action'), 'setup')
        return route.fulfill({ json: { status: 200, count: 2, note: s.settingsAgentSetupConfirm(name, 2, false) } })
      }
      if (url.pathname === '/api/agents') {
        reads.push(url.pathname)
        await held
        const rows = ['codex', 'cursor', 'grok', 'opencode'].map(agent => ({ agent, name: s.agentNames[agent], ...settingsAgentState(joined.has(agent), false, false, found.includes(agent), s) }))
        return route.fulfill({ json: { rows: isLan ? rows.map(row => ({ ...row, button: null })) : rows } })
      }
      if (url.pathname === '/api/agents/setup') {
        const { agent } = request.postDataJSON()
        posts.push(request.postDataJSON())
        const answer = setup(agent)
        if (answer.status === 200) joined.add(agent)
        return route.fulfill({ status: answer.status, json: { status: answer.status, note: answer.note ?? s.settingsAgentSetupDone(s.agentNames[agent]) } })
      }
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: servePage(s, 'synthetic', isLan) })
      return route.fulfill({ status: 404, body: '' })
    })
    await page.goto('https://agent-board.example.test/?t=synthetic')
    const start = page.locator('#board > .fresh')
    await start.waitFor()
    await run({ page, s, start, rows: start.locator('.start-agents > li'), posts, reads, show: text => { source = text } })
  } finally { await browser.close() }
}
const focused = page => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? '')

test('an empty board lists the AIs found on this computer, one Connect button each and no command, in every language and at 375 px (#2681)', { timeout: 60_000 }, async () => {
  for (const [lang, width] of [['en', 1280], ['zh-TW', 375], ['zh-CN', 375]]) {
    await opened({ lang, width, found: ['cursor', 'opencode'] }, async ({ page, s, start, rows }) => {
      await rows.first().waitFor()
      assert.deepEqual(await rows.locator('strong').allInnerTexts(), [s.agentNames.cursor, s.agentNames.opencode])
      assert.deepEqual(await rows.locator('button').allInnerTexts(), [s.settingsAgentSetup, s.settingsAgentSetup])
      const text = await start.innerText()
      assert.ok(text.includes(s.pgConnectHere), text)
      assert.ok(!text.includes('npx'), text)
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `${lang}: nothing is wider than the window`)
    })
  }
})

test('Connect on the empty board asks in the row, sends what Settings sends, and the row changes without a reload (#2681)', { timeout: 60_000 }, async () => {
  await opened({ found: ['cursor', 'opencode'] }, async ({ page, s, start, rows, posts, show }) => {
    await page.evaluate(() => { window.isSamePage = true })
    const cursor = rows.filter({ hasText: s.agentNames.cursor })
    await cursor.getByRole('button', { name: `${s.settingsAgentSetup} Cursor` }).press('Enter')
    await cursor.getByText(s.settingsAgentSetupConfirm('Cursor', 2, false)).waitFor()
    assert.deepEqual(posts, [], 'nothing is sent before the person confirms')
    assert.equal(await focused(page), `${s.settingsAgentConfirm} Cursor`)
    await page.keyboard.press('Tab')
    await page.keyboard.press('Enter')
    assert.equal(await focused(page), `${s.settingsAgentSetup} Cursor`, 'Cancel gives the keyboard back to Connect')
    await page.keyboard.press('Enter')
    await cursor.getByText(s.settingsAgentSetupConfirm('Cursor', 2, false)).waitFor()
    await page.keyboard.press('Enter')
    await cursor.getByText(s.settingsAgentStart).waitFor()
    assert.deepEqual(posts, [{ agent: 'cursor' }])
    assert.equal(await cursor.locator('button').count(), 0)
    assert.equal(await rows.filter({ hasText: s.agentNames.opencode }).getByRole('button').count(), 1, 'the other AI can still be connected')
    show(WORK)
    await page.locator('#needs').waitFor()
    assert.equal(await start.count(), 0, 'the list goes when the board has work')
    assert.equal(await page.evaluate(() => window.isSamePage), true)
  })
})

test('a connection that fails says so in one short sentence, with the reason one press away in Settings (#2681)', { timeout: 60_000 }, async () => {
  const note = `agent-board: setup could not read ~/.cursor/hooks.json. Run ${COMMAND} --remove and try again.`
  await opened({ found: ['cursor'], setup: () => ({ status: 409, note }) }, async ({ page, s, start, rows }) => {
    await rows.getByRole('button', { name: `${s.settingsAgentSetup} Cursor` }).click()
    await rows.getByRole('button', { name: `${s.settingsAgentConfirm} Cursor` }).click()
    await rows.getByText(s.pgConnectFailed, { exact: true }).waitFor()
    const text = await start.innerText()
    assert.ok(!/~|\/|npx|remove/i.test(text), text)
    assert.equal(await focused(page), `${s.settingsAgentSetup} Cursor`, 'the keyboard is back at Connect, ready for another try')
    await rows.getByRole('button', { name: `${s.pgConnectWhy} Cursor` }).click()
    await page.locator('#settings-result').getByText(note).waitFor()
  })
})

test('an empty board gives the command only when no AI is found, and names the AI when one is connected already (#2681)', { timeout: 60_000 }, async () => {
  await opened({}, async ({ s, start, rows }) => {
    await start.getByText(s.pgNoAgents).waitFor()
    assert.ok(s.pgNoAgents.includes(COMMAND))
    assert.equal(await rows.count(), 0)
  })
  await opened({ found: ['cursor', 'opencode'], connected: ['cursor'] }, async ({ s, start, rows }) => {
    await start.getByText(s.pgStartIn('Cursor')).waitFor()
    assert.equal(await rows.count(), 0)
  })
})

test('the empty board on the network offers no Connect button and asks for no AIs (#2681)', { timeout: 60_000 }, async () => {
  await opened({ isLan: true, found: ['cursor'], width: 375 }, async ({ s, start, reads }) => {
    await start.getByText(s.pgStartAny).waitFor()
    assert.equal(await start.locator('button').count(), 0)
    assert.deepEqual(reads, [])
  })
})

test('in Settings the switch the keyboard is on stays in view when the AI rows arrive above it (#2681)', { timeout: 60_000 }, async () => {
  let release
  const held = new Promise(done => { release = done })
  await opened({ held, found: ['cursor', 'opencode'], width: 375, height: 480 }, async ({ page }) => {
    await page.locator('[data-settings-toggle]:visible').first().click()
    const control = page.locator('#settings .settings-switch').first()
    await control.focus()
    await page.evaluate(() => { document.querySelector('.settings-panel').scrollTop = 0 })
    release()
    await page.locator('#settings-agent-list > li').first().waitFor()
    const isInView = () => control.evaluate(node => { const { top, bottom } = node.getBoundingClientRect(); return top >= 0 && bottom <= innerHeight })
    assert.equal(await isInView(), true)
    assert.equal(await control.evaluate(node => node === document.activeElement), true)
  })
})
