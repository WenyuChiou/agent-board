// A stand-in for a board page whose window is minimized: it names itself, says it is out of sight and keeps one request
// waiting on the board. It is apart from the life-cycle rehearsal so tests/kit.test.mjs can pin it without a browser.
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'

const askPage = async (server, headers, signal = AbortSignal.timeout(5000)) => {
  const url = new URL(server.url)
  return fetch(new URL('/api/board', url), {
    headers: { 'x-board-token': url.searchParams.get('t'), ...headers }, signal,
  })
}

// Each hidden page needs its own id: the server retires a page id once a newer page replaces it, and answers a
// retired id's poll with { moved: true } and no ETag.
let hiddenPages = 0
// `held` gives the first answer that carries a front mark, or null when none came within `limitMs`. The board answers a
// waiting page for any change, the clock's next minute included, so an answer without the mark is not the last word:
// like the real page (refresh in hooks/serve.ts), this one draws it and asks again at once (#2426). `answers` says what
// it was given, so a missing mark names itself.
export const hidePage = async (server, { limitMs = 4000 } = {}) => {
  const headers = { 'x-board-page': 'p-lifecycle-hidden-' + ++hiddenPages, 'x-board-visible': '0' }
  const first = await askPage(server, headers)
  assert.equal(first.status, 200, 'Hidden page got its first board')
  await first.arrayBuffer()
  let etag = first.headers.get('etag')
  assert.ok(etag, 'Hidden page board ETag')
  const answers = []
  const abort = new AbortController()
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(limitMs)])
  // The first request already registered this exact page as hidden. The held requests model its next polls.
  const poll = async () => {
    for (;;) {
      const response = await askPage(server, { ...headers, 'if-none-match': etag, 'x-board-wait': '1' }, signal)
      if (response.status === 304) {
        await response.arrayBuffer()
        answers.push('304')
        continue
      }
      // Refused or failed: whatever it carries is no board, and the real page asks later.
      if (response.status !== 200) {
        await response.arrayBuffer()
        answers.push(String(response.status))
        return null
      }
      const body = await response.json()
      const next = response.headers.get('etag')
      answers.push('200 ' + (body.front ? 'mark ' + body.front : body.moved ? 'moved' : 'no mark'))
      if (body.front) return { ...body, receivedAt: performance.now() }
      // Replaced by a newer page: the real page stops asking.
      if (!next) return null
      etag = next
    }
  }
  const held = poll().catch(error => {
    answers.push(signal.aborted ? 'stopped waiting' : 'no answer (' + error.name + ')')
    return null
  })
  return { held, answers, stop: async () => { abort.abort(); await held } }
}
