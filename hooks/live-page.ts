import type { Strings } from './i18n'
import { sha256 } from './sha256.ts'

// A page /progress starts closes this long after its last open tab stops asking, so the link it
// leaves in a transcript does not keep working until the computer restarts.
export const LIVE_PAGE_IDLE_MINUTES = 30

// The board script /progress connect installs beside progress.md, for a Windows or a POSIX path.
export const liveBoardScript = (progress: string): string => progress.replace(/[^\\/]*$/, 'agent-board.mjs')

// What /progress runs where no pane can be placed: the installed board script starts its live page,
// or reuses the running one. An explicit open also asks the script to open the browser.
export const liveBoardArgv = (script: string, lang: string, isInteractive = false): string[] => [
  'node',
  script,
  '--serve',
  ...(isInteractive ? [] : ['--no-open']),
  '--quiet-board',
  '--idle-minutes',
  String(LIVE_PAGE_IDLE_MINUTES),
  '--lang',
  lang,
]

// What the agent's board tool takes: nothing opens the page, `read` answers with the board itself (#884).
export const boardToolInput = (s: Pick<Strings, 'liveBoardToolRead'>): Record<string, unknown> => ({
  type: 'object',
  properties: { read: { type: 'string', enum: ['now', 'all'], description: s.liveBoardToolRead } },
  additionalProperties: false,
})

export const boardReadArgv = (script: string, lang: string): string[] => ['node', script, '--json', '--lang', lang]

// The document --json prints, as the agent gets it, or the board's own sentence about why there is none; null is neither.
// Without isWhole the long lists stay out and their counts stay in: on a heavy board they are nine tenths of the text.
export const boardRead = (stdout: string, isWhole: boolean): { text: string; isError: boolean } | null => {
  try {
    const board = JSON.parse(stdout) as Record<string, unknown> | null
    if (typeof board?.error === 'string' && board.error !== '') return { text: board.error, isError: true }
    if (typeof board?.schemaVersion !== 'number' || !Array.isArray(board.needs)) return null
    const { waiting, stopped, doneRecently, ...now } = board
    return { text: JSON.stringify(isWhole ? board : now), isError: false }
  } catch { return null }
}

// The plugin publishes only the counts and processed filenames its separate page process needs.
export const pageStatePath = (progress: string): string => progress.replace(/[^\\/]*$/, 'progress-page-state.json')

// Each processed filename has immutable evidence, independent of the mutable counts snapshot.
export const pageDonePath = (progress: string, hash: string): string => pageStatePath(progress).replace(/\.json$/, `-done-${hash}.json`)
export const pageDoneHash = (name: string): string | null => /^progress-page-state-done-([a-f0-9]{64})\.json$/.exec(name)?.[1] ?? null
export const readPageDone = (text: string, hash: string): { name: string; stamp: string } | null => {
  if (sha256(text) !== hash) return null
  try {
    const value = JSON.parse(text) as { version?: unknown; name?: unknown; stamp?: unknown }
    if (value.version !== 1 || typeof value.name !== 'string' || !/^[^\\/]+\.json$/.test(value.name) || typeof value.stamp !== 'string' || !/^[^:]+:\d+$/.test(value.stamp)) return null
    return { name: value.name, stamp: value.stamp }
  } catch { return null }
}

type PageState = { inboxDone: Record<string, string>; store: number; pruned: unknown }

export const readPageState = (text: string, previous: PageState = { inboxDone: {}, store: 0, pruned: {} }): PageState => {
  try {
    const value = JSON.parse(text) as { version?: unknown; inboxDone?: unknown; store?: unknown; pruned?: unknown }
    const done = value.inboxDone
    if (value.version !== 1 || done === null || typeof done !== 'object' || Array.isArray(done) || Object.values(done).some(stamp => typeof stamp !== 'string') || typeof value.store !== 'number' || !Number.isFinite(value.store) || value.store < 0 || value.pruned === null || typeof value.pruned !== 'object' || Array.isArray(value.pruned)) return previous
    return {
      inboxDone: { ...done } as Record<string, string>,
      store: value.store,
      pruned: value.pruned,
    }
  } catch { return previous }
}

// The page /progress hands out, read from the script's output. Only a last line that is this
// language's address line, with a local address, is a link; any other output is data. `isKept`
// says the script kept an open page because a reply may still be on its way.
// A last line saying a window opened is the one answer without a link: the board says it only
// when that window loaded the page (#1650).
export const liveBoardPage = (stdout: string, s: Pick<Strings, 'serveAt' | 'serveKept'> & Partial<Pick<Strings, 'boardPageWindowOpened'>>): { url: string; isKept: boolean; opened?: 'window' } | null => {
  const lines = stdout.trimEnd().split(/\r?\n/)
  const line = lines.at(-1) ?? ''
  const isKept = lines.slice(0, -1).includes(s.serveKept)
  if (typeof s.boardPageWindowOpened === 'string' && line === s.boardPageWindowOpened) return { url: '', isKept, opened: 'window' }
  const match = /http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/(?:open\/[A-Za-z0-9_-]+|\?t=[A-Za-z0-9_-]+)$/.exec(line)
  const url = match?.[0]
  if (url === undefined || Number(match?.[1]) > 65535 || line !== s.serveAt(url)) return null
  return { url, isKept }
}

// The board's note beside the link it printed (#1650): a window it started that was not seen to load
// the page, a page that looks open already, no browser, or over SSH how to forward the page's port
// to the computer in front of the person. The board writes it to stderr so the address stays the last
// line of stdout; /progress shows it with the link. Only a whole line this language words for this very
// link counts, so no other text from the run reaches the reply. The forwarding line holds the SSH
// target, which the plugin does not know: it takes one token there (a host, with `-p <port> ` before
// it when the SSH port is not 22) and nothing else.
const HOST_MARK = '\uE000'
export const liveBoardNote = (stderr: string, url: string, s: Pick<Strings, 'boardPageLaunchedLink' | 'boardPageAlreadyOpenLink' | 'serveBrowserNone' | 'serveSshHint'>): string | null => {
  const notes = [s.boardPageLaunchedLink(url), s.boardPageAlreadyOpenLink(url), s.serveBrowserNone(url)]
  const port = Number(/^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\//.exec(url)?.[1])
  const [head = '', tail = ''] = Number.isInteger(port) ? s.serveSshHint(port, HOST_MARK, url).split(HOST_MARK) : []
  const isForward = (line: string): boolean =>
    head !== '' && line.length > head.length + tail.length && line.startsWith(head) && line.endsWith(tail)
    && /^(?:-p [1-9]\d{0,4} )?\S{1,255}$/.test(line.slice(head.length, line.length - tail.length))
  return stderr.split(/\r?\n/).find(line => notes.includes(line) || isForward(line)) ?? null
}

// The board's own refusal, from a run that exited with an error: its last line when it is one the
// board words for a page that gave no link (busy, or an older page kept), so /progress passes it on
// as it is, with no retry command of its own (#1650).
export const liveBoardRefusal = (stdout: string, s: Pick<Strings, 'serveBusy' | 'serveKeptNoLink'>): string | null => {
  const line = stdout.trimEnd().split(/\r?\n/).at(-1) ?? ''
  return line === s.serveBusy || line === s.serveKeptNoLink ? line : null
}
