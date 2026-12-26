import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { boardRun } from '../hooks/board-commands'
import { scanBlocks } from '../hooks/blocks'
import { agentFacts, isDamagedRecord, isMendedByMessage } from '../hooks/agent-facts'
import type { FactsLink, SetupRefusal } from '../hooks/agent-facts'
import { hermesHome } from '../hooks/hermes-home'
import { queuedReports } from '../hooks/pending-queue'
import type { Strings } from '../hooks/i18n'
import { RECEIVER_ROUTES } from '../hooks/receiver-routes'
import type { ReceiverRoutes } from '../hooks/messaging'
import { settingsAgentState } from '../hooks/settings-agents'
import type { SettingsAgentRow } from '../hooks/settings-agents'
import { findProgram } from './child-start.mjs'
import { codexTrustFromToml, discoverCodexBinary } from './codex-host'
import { homeShown, runCodexLocal, setupFailure } from './codex-local'
import type { LocalPlan, SetupInspection } from './codex-local'
import { ConnectTransaction } from './connect-transaction'
import { discoverSetupAgents, hasBoardPlugin, isBoardPluginDisabled, retiredAgents, setupAgents, setupRecordChanges } from './setup-discovery.mjs'

type AgentPlan = LocalPlan & { data: string; installed?: boolean; hooksTrusted?: boolean | 'unknown'; managedBy?: string }
type AgentResult = { status: number; note: string; count?: number }
export type SettingsAgentControl = {
  rows: (link?: FactsLink, routes?: readonly ReceiverRoutes[] | null) => Promise<SettingsAgentRow[]>
  preview: (agent: unknown, action: unknown) => Promise<AgentResult>
  change: (agent: unknown, action: 'setup' | 'remove') => Promise<AgentResult>
}

export const createSettingsAgents = (o: { args: string[]; progress: string; script: string; words: () => Strings; readProgress: () => string }): SettingsAgentControl => {
  const flag = (name: string): string | undefined => {
    const at = o.args.indexOf(name)
    return at < 0 ? undefined : o.args[at + 1]
  }
  const baked = (globalThis as { AGENT_BOARD?: { codexRoot?: string } }).AGENT_BOARD
  const home = resolve(flag('--home') ?? homedir())
  const data = resolve(flag('--data-dir') ?? baked?.codexRoot ?? join(home, '.agent-board'))
  const context = ['--home', home, '--data-dir', data, '--progress-file', o.progress, '--json']
  for (const name of ['--codex-dir', '--grok-dir', '--hermes-dir', '--opencode-dir', '--openclaw-dir', '--deepseek-dir']) {
    const value = flag(name)
    if (value !== undefined) context.push(name, value)
  }
  const record = (agent: string): string => join(data, `install-${agent}.json`)
  // A retired agent (Gemini CLI, #1327) is never offered for setup, but an install an earlier
  // release wrote still counts as an install: Settings shows its row with Remove only, and it
  // keeps the board needed when another agent is removed.
  const recorded: readonly string[] = [...setupAgents, ...retiredAgents]
  const isKnown = (agent: unknown, action: unknown): agent is string => typeof agent === 'string'
    && (agent === 'claude' || setupAgents.some(one => one === agent) || action === 'remove' && retiredAgents.some(one => one === agent))
  const execute = async (agent: string, mode: string, isApplying = false): Promise<AgentPlan> => {
    let result: unknown
    // Setup's record of an approval speaks for one Codex, so the check names the one this board was started with, if any (#2611).
    const binary = agent !== 'codex' ? undefined : mode === '--codex-trust'
      ? findProgram('codex', { named: flag('--codex-bin'), searches: [[discoverCodexBinary, process.env, process.platform, process.arch], 'path'] }) : undefined
    const extra = binary === undefined ? [] : ['--codex-bin', binary]
    await runCodexLocal([...context, mode, '--agent', agent, ...extra, ...(isApplying ? ['--apply'] : [])], o.progress, o.words(), undefined, {
      output: value => { result = value },
      // This guard runs inside the installer's lock, after it checks its observed files.
      beforeApply: mode === '--codex-remove' ? plan => protectRemoval(agent, plan) : undefined,
    })
    if (result === undefined) throw new Error('UNKNOWN')
    return result as AgentPlan
  }
  type Inspected = { installed: boolean | null; blocked?: SetupRefusal; trust: boolean | 'unknown' | undefined }
  // Doctor's own reading of a set-up agent (scripts/doctor.ts): its files, and the approval they show. It starts no program.
  const inspect = async (agent: string, connector: ConnectTransaction['state'] | undefined): Promise<Inspected> => {
    try {
      let result: SetupInspection | undefined
      const binary = flag('--codex-bin')
      await runCodexLocal([...context, '--codex-doctor', '--agent', agent, ...(binary === undefined ? [] : ['--codex-bin', binary])], o.progress, o.words(), undefined, {
        output: () => { throw new Error('UNKNOWN') },
        inspectSetup: value => { result = value },
        connector,
      })
      if (result === undefined) throw new Error('UNKNOWN')
      if (agent !== 'codex' || !result.installed) return { installed: result.installed, blocked: result.blocked, trust: result.hermesTrust }
      if (result.codexTrust === true) return { installed: true, trust: true }
      const config = join(resolve(flag('--codex-dir') ?? (process.env.CODEX_HOME || join(home, '.codex'))), 'config.toml')
      return { installed: true, trust: existsSync(config) ? codexTrustFromToml(readFileSync(config, 'utf8')) : false }
    } catch { return { installed: null, trust: agent === 'codex' ? 'unknown' : undefined } }
  }
  // The command the guide gives, when it finds this install by itself; with folders of its own, the board's script and each folder.
  const isUsualPlace = data === join(homedir(), '.agent-board') && !['--home', '--codex-dir', '--grok-dir', '--hermes-dir', '--opencode-dir', '--openclaw-dir', '--deepseek-dir'].some(name => flag(name) !== undefined)
  const terminalRemoval = (agent: string): string => agent === 'claude'
    ? 'claude plugin uninstall agent-board@agent-board --scope user'
    : isUsualPlace ? `npx @wenyuchiou/agent-board remove --agent ${agent}`
    : `${boardRun(o.script)} ${['--codex-remove', ...context.filter(arg => arg !== '--json'), '--agent', agent, '--apply'].map(value => /^[\w./:@=-]+$/.test(value) ? value : process.platform === 'win32' ? `'${value.replaceAll("'", "''")}'` : `'${value.replaceAll("'", "'\\''")}'`).join(' ')}`
  const refusal = (agent: string): string => o.words().settingsAgentCloseFirst(o.words().agentNames[agent] ?? agent, terminalRemoval(agent))
  const identity = (file: string): string => {
    let path = resolve(file)
    try { path = realpathSync(path) } catch {}
    return process.platform === 'win32' ? path.toLowerCase() : path
  }
  const protectRemoval = (agent: string, plan: LocalPlan): void => {
    const isLast = !recorded.some(other => other !== agent && existsSync(record(other)))
    const needed = [o.script, join(dirname(o.progress), 'agent-board.mjs'), o.progress].map(identity)
    const removesNeeded = plan.changes.some(change => change.action === 'remove' && needed.some(file => {
      const from = relative(identity(change.file), file)
      return from === '' || from !== '..' && !from.startsWith(`..${sep}`) && !isAbsolute(from)
    }))
    if (isLast || removesNeeded) throw Object.assign(new Error('BOARD_RUNNING'), { note: refusal(agent) })
  }
  type Snapshot = { at: number; installed: Set<string>; broken: Set<string>; connected: Set<string>; found: Set<string>; hasClaude: boolean; inspected: Map<string, Inspected> }
  let cached: Snapshot | null = null
  let reading: Promise<Snapshot | null> | null = null
  let isBusy = false
  let generation = 0
  const detect = async (): Promise<Snapshot | null> => {
    if (cached !== null && Date.now() - cached.at < 10_000) return cached
    if (reading !== null) return reading
    const observed = generation
    reading = (async () => {
      const installed = new Set<string>()
      // A record that cannot be read, or is damaged, marks only its own row: the other agents still
      // show. The row counts as set up, since setup itself refuses to touch that agent until the
      // record is moved away, and its note says so.
      const broken = new Set<string>()
      for (const agent of recorded) if (existsSync(record(agent))) {
        installed.add(agent)
        try { if (isDamagedRecord(readFileSync(record(agent), 'utf8'))) broken.add(agent) } catch { broken.add(agent) }
      }
      // A damaged connect record must not hide the agents either. A press still reads it and reports it.
      let connector: ConnectTransaction['state'] | undefined
      try { connector = new ConnectTransaction(home, undefined).state } catch {}
      const connected = new Set<string>()
      if (connector !== undefined && !connector.disabled) for (const agent of connector.setup?.agents ?? []) if (agent.hook === 'configured') connected.add(agent.agent)
      const found = new Set<string>(discoverSetupAgents(home, data, {
        codex: flag('--codex-dir') || process.env.CODEX_HOME,
        grok: flag('--grok-dir') || process.env.GROK_HOME,
        hermes: flag('--hermes-dir') || hermesHome(home, sep, process.env, process.platform),
        opencode: flag('--opencode-dir') || process.env.OPENCODE_CONFIG_DIR || (process.env.XDG_CONFIG_HOME ? join(process.env.XDG_CONFIG_HOME, 'opencode') : undefined),
        openclaw: flag('--openclaw-dir') || process.env.OPENCLAW_STATE_DIR,
        deepseek: flag('--deepseek-dir') || process.env.DSH_HOME,
      }, !o.args.includes('--home')))
      const claudeDirectory = process.env.CLAUDE_CONFIG_DIR || join(home, '.claude')
      // Installed and not turned off, as setup reads it: copied settings alone are not an install (#1203).
      const hasClaude = hasBoardPlugin(claudeDirectory) && !isBoardPluginDisabled(claudeDirectory) && connector?.disabled !== true
      const inspected: Snapshot['inspected'] = new Map()
      // One agent's check that cannot be made must not hide the others.
      for (const agent of setupAgents) if (installed.has(agent) || connected.has(agent)) {
        inspected.set(agent, await inspect(agent, installed.has(agent) ? undefined : connector))
        // One check reads files in one go, and a hook gives the board 150 ms to answer: what waits is answered between two checks.
        await new Promise(done => setImmediate(done))
      }
      if (observed !== generation) return null
      const snapshot = { at: Date.now(), installed, broken, connected, found, hasClaude, inspected }
      if (inspected.get('codex')?.trust !== 'unknown') cached = snapshot
      return snapshot
    })().finally(() => { reading = null })
    return reading
  }
  const hookLog = (): string => {
    try { return readFileSync(join(home, '.agent-board', 'hook-errors.log'), 'utf8') } catch { return '' }
  }
  const rows = async (link?: FactsLink, routes: readonly ReceiverRoutes[] | null = RECEIVER_ROUTES): Promise<SettingsAgentRow[]> => {
    let snapshot: Snapshot | null
    do { snapshot = await detect() } while (snapshot === null)
    const blocks = scanBlocks(o.readProgress().split('\n'))
    const log = hookLog(), now = Date.now()
    const queued = queuedReports({ readdirSync: (dir: string) => readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => entry.name), readFileSync }, { join, resolve }, join(data, 'pending'), o.progress, process.platform === 'win32')
    const setUp = new Set([...snapshot.installed, ...snapshot.connected])
    const agents: string[] = [...setupAgents, ...retiredAgents.filter(agent => setUp.has(agent)), ...(snapshot.hasClaude ? ['claude'] : [])]
    return agents.map(agent => {
      const isSetUp = agent === 'claude' || setUp.has(agent)
      // Claude Code's plugin and a retired agent's old hooks have no setup check.
      const checked = snapshot.inspected.get(agent) ?? { installed: true, trust: undefined }
      const facts = agentFacts({ agent, isSetUp, isManaged: snapshot.connected.has(agent) && !snapshot.installed.has(agent), isBroken: snapshot.broken.has(agent), ...checked, blocks, log, queued, routes, link, now })
      const state = settingsAgentState(facts, isSetUp, snapshot.found.has(agent), o.words(), agent, now)
      const name = o.words().agentNames[agent] ?? agent
      const blocked = snapshot.inspected.get(agent)?.blocked
      const note = snapshot.broken.has(agent) ? setupFailure(Object.assign(new Error('INVALID_INSTALL_RECORD'), { record: `install-${agent}.json`, folder: homeShown(data) }), agent, o.words()).message
        : isMendedByMessage(facts.reports) ? o.words().factStoppedStep
        : snapshot.connected.has(agent) && !snapshot.installed.has(agent) ? facts.reports.kind === 'needsRepair' ? o.words().localSummary.connectRepair : o.words().settingsAgentConnector(name)
        : blocked !== undefined ? setupFailure(new Error(blocked), agent, o.words()).message
        : isSetUp && (agent === 'claude' || setUp.size === 1) ? refusal(agent) : undefined
      return { agent, name, ...state, facts, ...(note === undefined ? {} : { note }) }
    })
  }
  const failed = (error: unknown, agent: string): AgentResult => ({ status: 409, note: (error as { note?: string })?.note ?? setupFailure(error, agent, o.words()).message })
  const preview = async (agent: unknown, action: unknown): Promise<AgentResult> => {
    if (!isKnown(agent, action) || action !== 'setup' && action !== 'remove') return { status: 400, note: o.words().settingsAgentInvalid }
    if (isBusy) return { status: 409, note: o.words().settingsAgentsBusy }
    if (agent === 'claude') return { status: 409, note: refusal(agent) }
    try {
      const plan = await checkedPlan(agent, action)
      const count = new Set([...plan.changes.map(change => change.file), ...(action === 'setup' ? setupRecordChanges(plan, [agent]) : [])]).size
      const name = o.words().agentNames[agent] ?? agent
      return { status: 200, count, note: action === 'setup' ? o.words().settingsAgentSetupConfirm(name, count, agent === 'codex' || agent === 'hermes') : o.words().settingsAgentRemoveConfirm(name) }
    } catch (error) { return failed(error, agent) }
  }
  const change = async (agent: unknown, action: 'setup' | 'remove'): Promise<AgentResult> => {
    if (!isKnown(agent, action)) return { status: 400, note: o.words().settingsAgentInvalid }
    if (isBusy) return { status: 409, note: o.words().settingsAgentsBusy }
    if (agent === 'claude') return { status: 409, note: refusal(agent) }
    isBusy = true
    try {
      const plan = await checkedPlan(agent, action)
      if (action === 'remove' || plan.changes.length) await execute(agent, action === 'setup' ? '--codex-setup' : '--codex-remove', true)
      if (action === 'setup' && (agent === 'codex' || agent === 'hermes')) await execute(agent, agent === 'codex' ? '--codex-trust' : '--hermes-trust', true)
      const name = o.words().agentNames[agent] ?? agent
      return { status: 200, note: action === 'setup' ? o.words().settingsAgentSetupDone(name) : o.words().settingsAgentRemoved(name) }
    } catch (error) { return failed(error, agent) }
    finally { generation++; cached = null; isBusy = false }
  }
  const checkedPlan = async (agent: string, action: 'setup' | 'remove'): Promise<AgentPlan> => {
    const connector = new ConnectTransaction(home, undefined).state
    const note = o.words().settingsAgentConnector(o.words().agentNames[agent] ?? agent)
    if (!connector.disabled && connector.setup?.agents.some(one => one.agent === agent && one.hook === 'configured') && !existsSync(record(agent))) throw Object.assign(new Error('BOARD_RUNNING'), { note })
    const plan = await execute(agent, action === 'setup' ? '--codex-setup' : '--codex-remove')
    if (plan.managedBy === 'connector') throw Object.assign(new Error('BOARD_RUNNING'), { note })
    if (plan.conflicts.length) throw new Error('INSTALL_CONFLICT')
    if (action === 'remove') protectRemoval(agent, plan)
    return plan
  }
  return { rows, preview, change }
}
