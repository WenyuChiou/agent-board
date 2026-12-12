import type { Strings } from './i18n'

export type SettingsAgentRow = {
  agent: string
  name: string
  state: string
  button: 'setup' | 'remove' | null
  note?: string
}

// Hooks the agent has not approved come first: it skips them, so an old card of its own in progress.md does not mean it is on the board (#2433).
export const settingsAgentState = (isSetUp: boolean, hasBlock: boolean, isUntrusted: boolean, isFound: boolean, s: Strings): Pick<SettingsAgentRow, 'state' | 'button'> =>
  isSetUp && isUntrusted ? { state: s.settingsAgentApproval, button: 'setup' }
    : isSetUp && hasBlock ? { state: s.settingsAgentOnBoard, button: 'remove' }
      : isSetUp ? { state: s.settingsAgentStart, button: 'remove' }
        : isFound ? { state: s.settingsAgentNotSetUp, button: 'setup' }
          : { state: s.settingsAgentNotInstalled, button: null }
