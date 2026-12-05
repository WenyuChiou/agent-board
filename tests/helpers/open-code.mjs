// The board opens its own window at `/#o=<code>`, with `&k=<key>` for approvals (#2273): the page
// trades the code by POST /api/redeem, so no title shows it. These help tests act as that window.

// A stand-in browser's load of an address, as script text for a patched board (`target` in scope):
// the code after the # is traded as the page does, and any other address is fetched as it is.
export const BROWSER_LOAD = "(u => { const m = /^#o=([\\w-]+)/.exec(u.hash); return m ? fetch(new URL('/api/redeem', u.origin), { method: 'POST', headers: { origin: u.origin, 'content-type': 'application/json' }, body: JSON.stringify({ code: m[1] }) }) : fetch(u.origin + u.pathname + u.search) })(new URL(String(target)))"

// The parts of an address the board opened its window at.
export const openParts = url => {
  const at = new URL(url)
  const match = /^#o=([\w-]+)(?:&k=([\w-]+))?$/.exec(at.hash)
  return { origin: at.origin, path: at.pathname + at.search, code: match?.[1] ?? '', key: match?.[2] ?? '', openPath: `${at.origin}/open/${match?.[1] ?? ''}` }
}

// The trade the page makes; `headers` replaces the page's own.
export const redeem = (origin, code, headers = { origin, 'content-type': 'application/json' }, method = 'POST') =>
  fetch(new URL('/api/redeem', origin), { method, headers, body: method === 'GET' ? undefined : JSON.stringify({ code }) })
