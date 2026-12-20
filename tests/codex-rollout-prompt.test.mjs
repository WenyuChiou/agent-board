import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context) } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error
    return next(specifier + '.ts', context)
  }
} })
const { isBoardTurn, readTurn, transcriptTail } = await import('../hooks/inbox.ts')
const { peekInbox } = await import('../hooks/board.ts')
const { STRINGS } = await import('../hooks/strings.ts')

// What a Codex session log holds for a turn (#2546): the person's request, then, when the request names a skill, the
// skill's whole text as a second user-role message, then the reply. A newer Codex marks where each message came from.
const SKILL_TEXT = '<skill>\n<name>agent-board</name>\n<path>~/.agents/skills/agent-board/SKILL.md</path>\n---\nname: agent-board\n---\n\n'
  + 'Run the board command. To report a task, Cursor runs `agent-board.mjs --codex-report --agent cursor` in the project folder, '
  + 'so the board shows Cursor progress. The title is the task summary; each step is a checklist line. '
  + 'Other local agents run it with their own name, and it finds the one session open in that folder. '.repeat(14) + '\n</skill>'
const message = (role, words, provenance) => JSON.stringify({
  type: 'response_item',
  payload: {
    type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text: words }],
    ...(provenance === undefined ? {} : { internal_chat_message_metadata_passthrough: { content_item_kinds: ['x'], content_item_metadata: [{ provenance: { type: provenance } }] } }),
  },
})
const toolOutput = words => JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'c1', output: [{ type: 'input_text', text: words }] } })
const rollout = ({ marks, request, extra = [], reply }) => [
  JSON.stringify({ type: 'session_meta', payload: { id: 's1' } }),
  message('user', '# AGENTS.md instructions for /work\n\n<INSTRUCTIONS>Be brief.</INSTRUCTIONS>', marks ? 'agents_md' : undefined),
  message('user', '<environment_context>\n<cwd>/work</cwd>\n</environment_context>', marks ? 'harness' : undefined),
  message('user', request, marks ? 'user' : undefined),
  ...extra,
  message('assistant', reply),
].join('\n')

const skillTurn = marks => {
  const log = rollout({ marks, request: '$agent-board', extra: [message('user', SKILL_TEXT, marks ? 'skills' : undefined)], reply: 'Opened the board.' })
  const tail = transcriptTail(log)
  assert.deepEqual(tail, { prompt: '$agent-board', answer: 'Opened the board.' })
  // A request that is only the board command is a look at the board, so the turn never becomes a task of its own.
  assert.equal(isBoardTurn({ agent: 'codex', event: 'turn', session: 's1', id: 'x', cwd: '', project: '', transcript: '', ...tail }), true)
}

const readFileTurn = marks => {
  const request = 'Tell me what notes.txt says'
  const log = rollout({
    marks, request,
    extra: [toolOutput('TODO: connect Cursor to the board and check that its progress shows up'), message('user', SKILL_TEXT, marks ? 'skills' : undefined)],
    reply: 'It lists one item about Cursor.',
  })
  assert.deepEqual(transcriptTail(log), { prompt: request, answer: 'It lists one item about Cursor.' })
}

test('Codex: the skill text an $agent-board turn read is no request, in a log that marks each message', () => skillTurn(true))

test('Codex: the skill text an $agent-board turn read is no request, in an older log with no marks', () => skillTurn(false))

test('Codex: a file the turn only read does not become its request, in a log that marks each message', () => readFileTurn(true))

test('Codex: a file the turn only read does not become its request, in an older log with no marks', () => readFileTurn(false))

test('Codex: a $agent-board turn that read the skill is not a pending task on the board', () => {
  const log = rollout({ marks: true, request: '$agent-board', extra: [message('user', SKILL_TEXT, 'skills')], reply: 'Opened the board.' })
  const body = JSON.stringify({ hook_event_name: 'Stop', session_id: 's1', turn_id: 't1', cwd: '/work', transcript_path: '/logs/rollout-s1.jsonl', last_assistant_message: 'Opened the board.' })
  assert.equal(readTurn('codex-turn-1797433990-1.json', body)?.prompt, '', 'the Stop hook leaves the request out')
  const turns = peekInbox([{ name: 'codex-turn-1797433990-1.json', body, at: 1797433990000 }], path => path === '/logs/rollout-s1.jsonl' ? log : '', undefined, STRINGS.en)
  assert.deepEqual(turns, [])
})

test('Codex: a request typed alongside the selected skill is still the request', () => {
  const log = rollout({ marks: true, request: '$agent-board and tell me what needs me', extra: [message('user', SKILL_TEXT, 'skills')], reply: 'Nothing needs you.' })
  assert.equal(transcriptTail(log).prompt, '$agent-board and tell me what needs me')
})

const wrapperLikeRequest = marks => {
  const request = '<skill> in my notes.md: what does that tag do?'
  const log = rollout({ marks, request, reply: 'It marks a skill block.' })
  assert.equal(transcriptTail(log).prompt, request)
}

test('Codex: a request the person typed that starts like a skill wrapper is still the request, in a log that marks each message', () => wrapperLikeRequest(true))

test('Codex: a request the person typed that starts like a skill wrapper is still the request, in an older log with no marks', () => wrapperLikeRequest(false))
