import { RELEASED } from './released.ts'

// The release this board is. scripts/build-released.ts writes the table oldest first and ends it with the current version.
export const boardVersion = RELEASED.at(-1)!.version

// npm's default may be an older release than this board (one installed with @next), and setup from it writes the older board
// and hooks over this one. So a line that tells a person to run setup names this board's own version (#2133).
export const SETUP_COMMAND = `npx @wenyuchiou/agent-board@${boardVersion} setup`
