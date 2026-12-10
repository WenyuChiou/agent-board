import { SURFACE_IDS } from './messaging'
import type { ReceiverRoutes, Route, RouteKind, RowState } from './messaging'
import { messagingReceiver as claude } from './receiver-record'
import { messagingReceiver as deepseek } from './receivers/deepseek'
import { messagingReceiver as antigravity } from './receivers/hook-mailbox-antigravity'
import { messagingReceiver as codex } from './receivers/hook-mailbox-codex'
import { messagingReceiver as cursor } from './receivers/hook-mailbox-cursor'
import { messagingReceiver as grok } from './receivers/hook-mailbox-grok'
import { messagingReceiver as hermes } from './receivers/hermes'
import { messagingReceiver as muse } from './receivers/hook-mailbox-muse'
import { messagingReceiver as opencode } from './receivers/opencode'
import { messagingReceiver as openclaw } from './receivers/openclaw'
import { messagingReceiver as antigravityHold } from './receivers/hold-antigravity'
import { messagingReceiver as antigravitySidecar } from './receivers/sidecar-antigravity'

// A record module is plain data, so its lines read as strings here; the cast is the one place that trusts them, and a test checks each.
type RecordShape = { agent: string; kind: string; routes: { [state in RowState]: { line: string; record: string | null; surfaces: string[]; surfaceRecords?: Record<string, string>; surfaceLines?: Record<string, string> } } }
const fromRecord = (one: RecordShape): ReceiverRoutes => {
  const read = (state: RowState): Route => one.routes[state] as Route
  return { agent: one.agent, kind: one.kind as RouteKind, routes: { idle: read('idle'), working: read('working'), ended: read('ended') } }
}

// The routes the board knows, one per receiver record in hooks/. The adapters in scripts/ (the Codex owner
// connectors, the Codex daemon receiver, the Codex desktop app receiver and the Antigravity stream) cannot be imported
// here, so their routes are copied below, and a test pins each copy to the record it came from. Four Codex records are
// live receivers: their entry is shared, and each note and line covers only the surfaces it names (the Codex
// daemon's idle line is `afterWait`, #1814; the desktop app's idle line is `reopen`, #557; a closed terminal window's idle and ended lines are `reopen`, #2037). The Antigravity sidecar's entry
// holds only while its sidecar polls, and there it takes the mailbox's place on the app's surface (#1396). The Antigravity hold's entry holds for one agy TUI session only while that session's turn-end hold keeps looking at the board (#2045). An agent not listed has no route: its card shows Copy.
export const RECEIVER_ROUTES: readonly ReceiverRoutes[] = [
  fromRecord(claude), fromRecord(deepseek), fromRecord(antigravity), { ...fromRecord(antigravitySidecar), sidecar: true }, { ...fromRecord(antigravityHold), hold: true }, fromRecord(codex), fromRecord(cursor), fromRecord(grok), fromRecord(muse), fromRecord(hermes), fromRecord(opencode), fromRecord(openclaw),
  { agent: 'codex', kind: 'live', routes: { idle: { line: 'now', record: 'docs/validation/2026-11-13-codex-cli-wake-live.md', surfaces: [SURFACE_IDS.codexDaemon, SURFACE_IDS.codexApp, SURFACE_IDS.codexCli], surfaceRecords: { [SURFACE_IDS.codexApp]: 'docs/validation/2026-11-22-codex-app-reopen-live.md', [SURFACE_IDS.codexCli]: 'docs/validation/2026-12-02-codex-cli-ended-resume-live.md' }, surfaceLines: { [SURFACE_IDS.codexDaemon]: 'afterWait', [SURFACE_IDS.codexApp]: 'reopen', [SURFACE_IDS.codexCli]: 'reopen' } }, working: { line: 'stepEnd', record: null, surfaces: [] }, ended: { line: 'none', record: 'docs/validation/2026-12-02-codex-cli-ended-resume-live.md', surfaces: [SURFACE_IDS.codexCli], surfaceLines: { [SURFACE_IDS.codexCli]: 'reopen' } } } },
  { agent: 'codex', kind: 'turn', routes: { idle: { line: 'none', record: null, surfaces: [] }, working: { line: 'now', record: 'docs/validation/2026-11-04-codex-cli-proxy-live.md', surfaces: [SURFACE_IDS.codexProxy] }, ended: { line: 'none', record: null, surfaces: [] } } },
  { agent: 'antigravity', kind: 'live', routes: { idle: { line: 'now', record: null, surfaces: [] }, working: { line: 'stepEnd', record: null, surfaces: [] }, ended: { line: 'none', record: null, surfaces: [] } } },
]
