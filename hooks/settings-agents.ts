import { factsLine } from './agent-facts'
import type { AgentFacts } from './agent-facts'
import type { Strings } from './i18n'

export type SettingsAgentRow = {
  agent: string
  name: string
  state: string
  button: 'setup' | 'remove' | null
  note?: string
  facts?: AgentFacts
}

// Hooks the agent has not approved, or from another version, offer setup, which asks for the approval (#2433) or writes them anew. An AI that is not set up and not found on
// this computer has nothing to press.
export const settingsAgentState = (facts: AgentFacts, isSetUp: boolean, isFound: boolean, s: Strings, agent: string, now: number): Pick<SettingsAgentRow, 'state' | 'button'> =>
  isSetUp ? { state: factsLine(facts, s, agent, now), button: facts.reports.kind === 'approval' || facts.reports.kind === 'setupAgain' ? 'setup' : 'remove' }
    : isFound ? { state: factsLine(facts, s, agent, now), button: 'setup' }
      : { state: s.settingsAgentNotInstalled, button: null }
