import { SURFACE_IDS } from '../messaging.ts'

// Grok Build's Stop hold (#1404, scripts/hook-delivery.ts deliverGrokStopHold): a turn that ended on a question stays open
// until the person answers on the board, and the hold blocks the stop with the answer, so Grok goes on in the same turn. An
// answer that finds no hold is taken at the session's next `end_turn` Stop. Both go in when the step ends, so neither
// keeps the 20-second clock of a route that goes in now. A session that has ended takes nothing yet (the resume, rows 21-22).
export const messagingReceiver = {
  host: 'Grok Build',
  agent: 'grok',
  kind: 'mailbox',
  surfaces: [{ name: 'CLI', id: SURFACE_IDS.cli, evidence: 'docs/validation/2026-11-29-grok-stop-hold-live.md' }],
  tier: 3,
  primitive: 'unknown',
  isImplemented: true,
  routes: {
    idle: { line: 'stepEnd', record: 'docs/validation/2026-11-29-grok-stop-hold-live.md', surfaces: [SURFACE_IDS.cli] },
    working: { line: 'stepEnd', record: 'docs/validation/2026-11-29-grok-stop-hold-live.md', surfaces: [SURFACE_IDS.cli] },
    ended: { line: 'none', record: null, surfaces: [] },
  },
}
