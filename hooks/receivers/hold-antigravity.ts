import { SURFACE_IDS } from '../messaging.ts'

// The agy TUI turn-end hold's route (#2045). When a turn ends on a question, the second Stop command (`deliverAntigravityStopWait`
// in scripts/hook-delivery.ts, #1841) keeps the turn open, as `StopHold` for up to four hours while a board runs (as `StopWait`,
// from a config written before it, for up to 28 s), and takes the person's answer the moment it is queued:
// no turn starts and nothing is claimed until then. Every look it makes at the board names its session's mailbox, and the board
// offers this route, `now`, only for that session and only while those looks keep coming (holdRoutes in hooks/messaging.ts);
// otherwise the mailbox's next-turn route stands. When the person stops the turn during the hold (Esc, Ctrl+C) or sends their
// own text into it (alt+m), agy may drop what the hold prints, but its log says so at once, so the hold ends there, claims
// nothing and says it ended: the route reads `nextTurn` again and the answer waits for the next turn. `StopHold` also ends so
// when the person types and sends anything (Enter) or agy quits, so nobody waits on it. The editor and the desktop app never hold, so their routes
// do not change.
// `hold` marks the entry hooks/receiver-routes.ts makes from this record.
export const messagingReceiver = {
  host: 'Antigravity',
  agent: 'antigravity',
  kind: 'mailbox',
  hold: true,
  surfaces: [{ name: 'agy TUI', id: SURFACE_IDS.antigravityTui, evidence: 'docs/validation/2026-11-26-antigravity-agy-stop-route-live.md' }],
  tier: 1,
  primitive: 'unknown',
  isImplemented: true,
  // Working: only an idle session holds; while a turn runs, the mailbox's next-turn route and its note stand.
  routes: {
    idle: { line: 'now', record: 'docs/validation/2026-11-26-antigravity-agy-stop-route-live.md', surfaces: [SURFACE_IDS.antigravityTui] },
    working: { line: 'nextTurn', record: 'docs/validation/2026-12-02-antigravity-agy-working-mailbox-live.md', surfaces: [SURFACE_IDS.antigravityTui] },
    ended: { line: 'none', record: null, surfaces: [] },
  },
}
