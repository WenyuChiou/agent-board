import { SURFACE_IDS } from '../messaging.ts'

// The OpenClaw terminal receiver (scripts/openclaw-receiver.ts, #2039). An idle OpenClaw session (`openclaw chat`) takes a
// board answer as a turn the board runs in the background with `openclaw agent --session-id <id>`; an open chat shows it once
// it is opened again. A message while a turn runs is never sent: the board refuses it, and the receiver waits while a chat
// turn holds the session's transcript. The record is the owner's live spike of that command (2026-11-29, a real model); the
// dated run through the board itself, with a Gateway, is still to come (the pull request for #2039 says so).
export const messagingReceiver = {
  host: 'OpenClaw',
  agent: 'openclaw',
  kind: 'live',
  surfaces: [{ name: 'CLI', id: SURFACE_IDS.cli, evidence: null, earlier: 'docs/validation/2026-11-29-openclaw-session-id-spike.md' }],
  routes: {
    idle: { line: 'reopen', record: 'docs/validation/2026-11-29-openclaw-session-id-spike.md', surfaces: [SURFACE_IDS.cli] },
    working: { line: 'none', record: null, surfaces: [] },
    ended: { line: 'none', record: null, surfaces: [] },
  },
  tier: 2,
  primitive: 'unknown',
  isImplemented: true,
}
