import { SURFACE_IDS } from '../messaging.ts'

// The Codex terminal session receiver (scripts/codex-app-receiver.ts on this surface, #2037): once the daemon no longer lists
// a thread, the board runs the session's next turn in the background with Codex's own resume command. An idle row, and an
// ended one the daemon ended, take a message; while a turn runs none is sent. The board's route table keeps a copy of this
// record in the shared Codex live entry (hooks/receiver-routes.ts), and a test pins the two together.
export const messagingReceiver = {
  host: 'Codex',
  agent: 'codex',
  kind: 'live',
  surfaces: [{ name: 'CLI, window closed', id: SURFACE_IDS.codexCli, evidence: 'docs/validation/2026-12-02-codex-cli-ended-resume-live.md' }],
  routes: {
    idle: { line: 'reopen', record: 'docs/validation/2026-12-02-codex-cli-ended-resume-live.md', surfaces: [SURFACE_IDS.codexCli] },
    working: { line: 'stepEnd', record: null, surfaces: [] },
    ended: { line: 'reopen', record: 'docs/validation/2026-12-02-codex-cli-ended-resume-live.md', surfaces: [SURFACE_IDS.codexCli] },
  },
  tier: 2,
  primitive: 'unknown',
  isImplemented: true,
}
