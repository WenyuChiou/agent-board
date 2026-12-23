import { codexHomes } from '../helpers/codex-env.mjs'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from './fixture.mjs'

const loader = registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.startsWith(new URL('../../hooks/', import.meta.url).href) && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier)) return next(`${specifier}.ts`, context)
  return next(specifier, context)
} })
const { parseProgress } = await import('../../hooks/parse.ts')
const { buildView } = await import('../../hooks/view.ts')
const { serveModel, servePage } = await import('../../hooks/serve.ts')
const { STRINGS } = await import('../../hooks/strings.ts')
loader.deregister()

const PERSON = 'aaaa1111-0000-4000-8000-000000000001'
const RUN = 'bbbb2222-0000-4000-8000-000000000002'
const setupScript = fileURLToPath(new URL('../../scripts/setup-codex.mjs', import.meta.url))

// The board as the real hook writes it (#2272): a person's Codex session and a codex exec run whose
// history names no parent, each reported by the installed hook from a synthetic home. On a board
// that drops such a run, its block never reaches progress.md and the page has no line for it.
const boardFromHooks = () => {
  const home = mkdtempSync(join(tmpdir(), 'agent-board-background-runs-'))
  try {
    const codex = join(home, '.codex')
    const env = {
      ...process.env, HOME: home, USERPROFILE: home, LANG: 'en', CI: '1', AGENT_BOARD_SETUP_COMMAND: '', AGENT_BOARD_TEST_PID: String(process.pid),
      LOCALAPPDATA: join(home, 'AppData', 'Local'), APPDATA: join(home, 'AppData', 'Roaming'), CLAUDE_PROGRESS_FILE: '', CLAUDE_CONFIG_DIR: join(home, '.claude'),
      ...codexHomes(codex), GROK_HOME: join(home, '.grok'), HERMES_HOME: join(home, '.hermes'), XDG_CONFIG_HOME: join(home, '.config'),
      OPENCODE_CONFIG_DIR: join(home, '.config', 'opencode'), OPENCLAW_STATE_DIR: join(home, '.openclaw'), DSH_HOME: join(home, '.dsh'), CODEX_THREAD_ID: '',
    }
    const isolated = ['--home', home, '--codex-dir', codex, '--grok-dir', join(home, '.grok'), '--hermes-dir', join(home, '.hermes')]
    const run = (file, args, input) => {
      const result = spawnSync(process.execPath, [file, ...isolated, ...args], { env, input: input === undefined ? undefined : JSON.stringify(input), encoding: 'utf8', windowsHide: true, timeout: 30_000 })
      assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`)
    }
    run(setupScript, ['--apply'])
    const history = (id, meta) => {
      const file = join(codex, 'sessions', '2026', '10', '30', `rollout-2026-10-30T11-00-00-${id}.jsonl`)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, `${JSON.stringify({ timestamp: '2026-10-30T11:00:00Z', type: 'session_meta', payload: { id, cwd: join(home, 'synthetic'), ...meta } })}\n`)
      return file
    }
    const script = join(home, '.agent-board', 'agent-board.mjs')
    const cwd = join(home, 'synthetic')
    mkdirSync(cwd, { recursive: true })
    run(script, ['--codex-event'], { session_id: PERSON, hook_event_name: 'UserPromptSubmit', turn_id: 'turn-p', cwd, transcript_path: history(PERSON, { originator: 'codex-tui', source: 'vscode', thread_source: 'user' }) })
    run(script, ['--codex-report', '--session', PERSON], { title: 'Synthetic person work', project: 'synthetic', state: 'working', steps: ['- [~] Check the synthetic plan'] })
    run(script, ['--codex-event'], { session_id: RUN, hook_event_name: 'UserPromptSubmit', turn_id: 'turn-r', cwd, transcript_path: history(RUN, { originator: 'codex_exec', source: 'exec' }) })
    run(script, ['--codex-report', '--session', RUN], { title: 'Synthetic scripted run', project: 'synthetic', state: 'done', steps: ['- [x] Run the synthetic script'] })
    const progress = join(home, '.agent-board', 'progress.md')
    return existsSync(progress) ? readFileSync(progress, 'utf8') : ''
  } finally { rmSync(home, { recursive: true, force: true }) }
}
const board = boardFromHooks()
const NOW = Math.max(...[...board.matchAll(/updated=(\S+)/g)].map(match => Date.parse(match[1])).filter(Number.isFinite), Date.now())
const modelOf = s => serveModel(buildView(parseProgress(board), [], null, NOW, 0, {}, s, [], {}), [], s, new Set(), false, undefined, false, {
  now: NOW, repoOf: () => null, versions: { board: 'synthetic', package: null }, unreadable: [],
})

// The shipped page in a real browser; only HTTP responses are synthetic, and no real host or profile is opened.
test('the page draws a codex exec run with no parent on its Background runs line and draws no row for it', { timeout: 60_000 }, async () => {
  const browser = await chromium.launch({ headless: true })
  try {
    for (const lang of ['en', 'zh-CN']) {
      const s = STRINGS[lang]
      const model = modelOf(s)
      const context = await browser.newContext()
      try {
        const page = await context.newPage()
        // At a phone's width the views are tabs, so All can be opened by its name.
        await page.setViewportSize({ width: 375, height: 900 })
        await page.route('**/*', async route => {
          const path = new URL(route.request().url()).pathname
          if (path === '/api/board') await route.fulfill({ json: { model } })
          else if (path === '/') await route.fulfill({ contentType: 'text/html', body: servePage(s, 'synthetic') })
          else await route.fulfill({ status: 404, body: '' })
        })
        await page.goto('https://agent-board.example.test/?t=synthetic')
        // The page counts the run on its Background runs line.
        const drawn = page.locator('.notices p').filter({ hasText: s.backgroundRuns(1, '') })
        await drawn.waitFor({ state: 'visible', timeout: 10_000 })
        assert.equal(await drawn.innerText(), model.background)
        // The run is counted, never drawn as a row or a card of its own; the person's session is a row.
        await page.getByRole('tablist').getByRole('tab', { name: s.pgViewAll ?? 'All', exact: true }).click()
        await page.getByText('Synthetic person work').first().waitFor({ state: 'visible' })
        assert.equal(await drawn.innerText(), model.background)
        assert.equal(await page.getByText('Synthetic scripted run').count(), 0)
        assert.equal(await page.getByText('Run the synthetic script').count(), 0)
      } finally { await context.close() }
    }
  } finally { await browser.close() }
})
