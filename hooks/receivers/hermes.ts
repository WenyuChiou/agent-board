import { SURFACE_IDS } from '../messaging.ts'

// Hermes Agent receives a board message in its own process (#233). The board's Hermes plugin
// (hooks/receivers/hermes-plugin/__init__.py) keeps the classic CLI session's mailbox open; while the session is idle it
// takes the session's next message through the board script and gives it to Hermes with ctx.inject_message, which an
// idle classic CLI runs as its next input. A message waits while a turn runs. The injected turn's `ACK <nonce>` line
// settles the card. The plugin also keeps a live record (its process id) while the CLI runs.
// No route has a live note yet, so the card keeps Copy: the live record with Hermes 0.16 classic CLI is still to come,
// and setup does not yet enable the plugin (`plugins.enabled`, a later pull request of #233). Ended: no route here; a
// closed session's background resume is a later pull request of #233.
export const messagingReceiver = {
  host: 'Hermes Agent',
  agent: 'hermes',
  kind: 'mailbox',
  surfaces: [{ name: 'CLI', id: SURFACE_IDS.cli, evidence: null }],
  tier: 1,
  primitive: '[P1]',
  isImplemented: true,
  routes: {
    idle: { line: 'now', record: null, surfaces: [SURFACE_IDS.cli] },
    working: { line: 'stepEnd', record: null, surfaces: [SURFACE_IDS.cli] },
    ended: { line: 'none', record: null, surfaces: [SURFACE_IDS.cli] },
  },
}
