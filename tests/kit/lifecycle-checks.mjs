// Small verdicts the life-cycle rehearsal (tests/e2e/lifecycle.test.mjs) takes from what the board and the plugin
// worker answer. They are apart so tests/kit.test.mjs can pin them without a browser or a world.
import assert from 'node:assert/strict'

// The text a person reads from the Claude plugin worker. The worker writes { state, result } and the text is in
// result.text (scripts/connect-transaction.ts); a top-level `text` would read as empty and pass every cap.
export const workerText = reply => {
  assert.ok(reply && typeof reply === 'object' && 'state' in reply && reply.result && typeof reply.result.text === 'string',
    'The Claude worker wrote { state, result } with result.text')
  return reply.result.text
}

// How GET /api/item answered. Until #2143 lands the route does not exist: the board's catch-all answers 404 with an
// empty JSON object, and that is the one response that counts as the known missing route. An HTTP 500, another status
// or no answer at all is a fault and is never the known TODO.
export const itemRoute = item => {
  if (item?.status === 200) return 'served'
  if (item?.status === 404 && item.body.trim() === '{}') return 'absent'
  return 'error'
}

// A plain label for a faulty item route. It carries none of the words of step 4's known symptoms.
export const itemFault = item => 'the item route ' + (item ? 'answered HTTP ' + item.status : 'gave no answer in time')

// Whether an installed board script is the release's own bytes. An installed script is one header line and then the
// release script, which loses its own `globalThis.AGENT_BOARD` line the way tests/kit/home-0251.mjs reads it.
export const isReleaseScript = (installed, release) =>
  installed.slice(installed.indexOf('\n') + 1) === (release.startsWith('globalThis.AGENT_BOARD') ? release.slice(release.indexOf('\n') + 1) : release)

// A step the walk could not take. A person's sandbox may skip it; on CI a window always opens, so there a skipped step is a fault:
// the walk knows a sandbox only by the board's own words, which a real fault in opening the page prints too (#2475).
export const skipOrFail = (step, reason, env) => {
  if (env.CI) throw new Error('skipped on CI, where every step runs: ' + reason)
  return step.skip(reason)
}

// What an update printed before the board it opens: up to its question or, with none asked, up to the board's first line, which
// starts with the board's name and two spaces. Without that line all of it counts, so a changed board cannot read as an update that
// printed nothing. The error stream counts whole: the board is never on it, and a person sees both.
export const updateText = ({ stdout, stderr }, asked, boardName) => {
  if (asked !== undefined && stdout.includes(asked)) return stdout.slice(0, stdout.indexOf(asked) + asked.length) + stderr
  const all = stdout.split('\n')
  const at = all.findIndex(line => line.startsWith(boardName + '  '))
  return (at < 0 ? stdout : all.slice(0, at).map(line => line + '\n').join('')) + stderr
}

// The account's own settings in an installed script's first line: the language and the progress file.
export const scriptSettings = script => {
  const [, json] = /^globalThis\.AGENT_BOARD = (\{.*\})\r?$/.exec(script.split('\n', 1)[0]) ?? []
  assert.ok(json, 'The installed script starts with its settings')
  const { lang, path } = JSON.parse(json)
  return { lang, path }
}
