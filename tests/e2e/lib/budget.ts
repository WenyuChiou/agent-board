// Plain Node reads these constants through budget.mjs; pane journeys import this file.
// File operations are counted by lib/soak-probe.mjs, which leaves out the clock preload's own reads.
export const PANE_MS = 3000
export const PAGE_MS = 4000
// #359: from a hook event to the changed light on the page, 95 times out of 100, now that the page keeps one
// request open and the server answers it from a file watch. When the watch fails, a timer check still shows
// the change within PAGE_FALLBACK_MS. PAGE_MS stays the older whole-page budget the other journeys use.
export const PAGE_EVENT_MS = 2000
export const PAGE_EVENT_SAMPLES = 20
export const PAGE_FALLBACK_MS = 3000
// Receipt slack on top of the connector and page polls: covers one delivery round trip on a loaded CI runner.
export const RECEIPT_SLACK_MS = 2000
// D24: file operations per idle poll. The page server's check is in l4-time.test.mjs. The pane's
// is in tests/ledger-reads.test.tsx (#156), since plain Node cannot load the pane. The pane's
// poll traded its folder listing for two stats (#422), so the count is seven: the stats of
// progress.md, the answered file, the settings file, the seen file, the ledger and the folder,
// and the inbox listing. The page server's check shares the number and stays under it.
export const IDLE_POLL_FILE_OPS = 7
// The page server's own ceiling, #254's: six per idle poll at D24's scale, one under the pane's.
export const PAGE_IDLE_POLL_FILE_OPS = 6
// D24, the plan's scale budget: 100 live sessions, 300 blocks, 1,000 question records.
export const LIVE_SESSIONS = 100
export const BLOCKS = 300
export const LEDGER_RECORDS = 1000
// D24's journal, as #254 lists it: 1,000 lines.
export const JOURNAL_LINES = 1000
export const BUILD_VIEW_MS = 50
// #192: the inbox drain scale target — 50 queued turns handled in one pure drain pass,
// with no model call for the ones that are not questions. The engine's per-poll file cap
// (hooks/register.tsx pendingTurns) is a separate, engine-owned limit; this number counts
// the pure peekInbox pass only, which is what tests/performance-budgets.test.mjs measures.
export const INBOX_DRAIN_TURNS = 50
// The plan's budget for one hook run. It equals the host's limit for Antigravity and for Codex's
// prompt hook (HOOK_TIMEOUTS in hooks/hook-safety.ts). tests/e2e/l4-time.test.mjs asserts that, so
// a change to the host limit fails there. Codex waits 10 s for its Stop hook. A host that gives up
// on a hook loses the event (#241).
export const HOOK_TIMEOUT_MS = 3000
// #241 (Expected) asks for "under 1 s on a 5 MB file". A loaded runner cannot time 1 s absolutely,
// so the journey limits what the 5 MB file adds to the same hook on a small file.
export const BIG_FILE_HOOK_MS = 1000
// Retirement caps (tests/e2e/retirement.test.mjs): 30 simulated days. Each day starts six
// sessions: four ask a question and finish (a done block leaves 12 hours after its last write)
// and two are left stopped (a stopped block leaves 3 days after its last write). The scheduled
// sweep runs every second night, so a stopped block can wait one sweep longer.
export const RETIREMENT_DAYS = 30
export const RETIREMENT_QUESTIONS_PER_DAY = 4
// The most a day's end holds: the 2 stopped blocks of each of the 2 earlier days that the last
// sweep kept (still inside their 3 days), plus the 6 blocks the day itself started.
export const RETIREMENT_LIVE_BLOCKS = 2 * 2 + 6
// One test block is a title, a context line and two steps between two markers: about 225 bytes
// with its share of the project headings. A third more leaves room for longer titles.
export const RETIREMENT_BLOCK_BYTES = 300
export const RETIREMENT_PROGRESS_BYTES = RETIREMENT_LIVE_BLOCKS * RETIREMENT_BLOCK_BYTES
// A reporter run deletes inbox files by age, and the two reporters (hooks/hook-reporters.ts) use
// different rules. PowerShell removes files older than 2 days (AddDays(-2)), and sh runs
// find -mtime +2, which counts whole days and so keeps a file until it is 3 days old. The test runs
// the reporter of its own system, so the cap is the larger rule, sh's: 3 days of the 2 turn files
// a day, plus the file that run writes. PowerShell stays under it. It counts turn files; the
// reporters' count file dropped.log is checked on its own.
export const RETIREMENT_INBOX_FILES = 3 * 2 + 1
// #768, docs/validation/USER-SIM.md "Fast enough": a setup preview within 10 s, the board and its page open within 5 s.
// tests/e2e/l4-startup-time.test.mjs times each from a new empty home, in each of this many runs.
export const SETUP_PREVIEW_MS = 10_000
export const BOARD_OPEN_MS = 5000
export const PAGE_OPEN_MS = 5000
// #2148 step 2 on a shared CI runner: the board's launch, a real browser's start and its first drawn frame, more than the
// page-open time above (the command to the page's HTML). Windows runners took 3,400 to 5,555 ms, launch 1.1 to 1.8 s of it,
// with the first world of a run the slowest (up to 9,056 ms once, with other Windows jobs timing out in the same run).
// #2443: the first world of a run took 5.6 to 18.4 s on the Windows runner before a warm-up draw (tests/e2e/lifecycle.test.mjs)
// and the others 3.2 to 4.8 s, so the limit stays at 8,000 ms and the one-time cost moved out of the timed draw.
// The owner's computer keeps G3's 4,000 ms (#2190).
export const COLD_DRAW_CI_MS = 8000
// The page is read in this many new browsers, one after the other, and the browser's own time is the quickest of them (#2531):
// nine CI jobs from 2026-12-15 to 12-23 failed the limit at 8,105 to 20,942 ms. In all nine the board answered for the page
// and its data within 70 ms together. The rest was the browser: up to 18.8 s before it asked for the page, or seconds after.
export const COLD_DRAW_READS = 3
export const STARTUP_RUNS = 5
// #2140: what the owner's computer showed on 2026-12-02 with a 1.46 MB progress file. tests/kit.test.mjs holds the
// synthetic huge preset, read by the board of the commit below, within this share of each size. The 1.6 to 3.1 s per
// request is one computer's time: the kit prints its own and no run asserts it.
export const KIT_OWNER_HUGE = { apiBytes: 3_070_000, elements: 23_800, visibleChars: 129_000 }
export const KIT_TOLERANCE = 0.2
export const KIT_BASELINE_REF = '1bf341fdc29c2bd7537acbd93b9b1304258d3db4'
// The board page's first answer on the huge preset (#2291), its quickest time over the warm requests, and
// --json's middle time over three runs.
export const SERVE_FIRST_BYTES = 200 * 1024
export const SERVE_LIST_MS = 300
// A server's first requests still get faster while Node compiles the code that now runs often (188, 127, 114, then 73
// to 86 ms each on one PC), so a timed run of warm requests starts after this many (#2479).
export const SERVE_WARM_UP_REQUESTS = 4
// The quickest of this many is held to SERVE_LIST_MS. Test files run side by side on a shared runner, and what the others
// take can only add to a request, up to twice its time in CI (#2479). A board that is slow has no quick request.
export const SERVE_TIMED_REQUESTS = 6
export const SERVE_JSON_MS = 1000
