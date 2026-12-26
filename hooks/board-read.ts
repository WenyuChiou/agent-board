import type { Strings } from './i18n'
import { asData, dataBlock } from './mirror'

// What the agent's board tool takes: nothing opens the page, `read` answers with the board itself (#884).
export const boardToolInput = (s: Pick<Strings, 'liveBoardToolRead'>): Record<string, unknown> => ({
  type: 'object',
  properties: { read: { type: 'string', enum: ['now', 'all'], description: s.liveBoardToolRead } },
  additionalProperties: false,
})

export const boardReadArgv = (script: string, lang: string): string[] => ['node', script, '--json', '--lang', lang]

// A question can be long, and its last words are often what the person has to decide.
const VALUE_LIMIT = 2000

const isCounts = (counts: unknown): boolean => typeof counts === 'object' && counts !== null && !Array.isArray(counts)

// The document --json prints, as the agent gets it, or the board's own sentence about why there is none; null is neither.
// Its values are other agents' words, so each is made fit to be shown as data and the document stands in a data block.
// Without isWhole the long lists stay out and their counts stay in: on a heavy board they are nine tenths of the text.
export const boardRead = (stdout: string, isWhole: boolean, s: Strings): { text: string; isError: boolean } | null => {
  try {
    const board = JSON.parse(stdout) as Record<string, unknown> | null
    if (typeof board?.error === 'string' && board.error !== '') return { text: asData(board.error, VALUE_LIMIT), isError: true }
    if (typeof board?.schemaVersion !== 'number' || !Array.isArray(board.needs) || !isCounts(board.counts)) return null
    const { waiting, stopped, doneRecently, ...now } = board
    const document = JSON.stringify(isWhole ? board : now, (_key, value: unknown) => typeof value === 'string' ? asData(value, VALUE_LIMIT) : value)
    return { text: dataBlock([document], s).join('\n'), isError: false }
  } catch { return null }
}
