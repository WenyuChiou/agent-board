// The question a reply ends on, read from the reply's own words. Everything is made inside `questionKit`, which names
// nothing outside itself but the `clip` it is given: the hook worker is generated source, and it embeds this function's text
// to find the question to save before it queues an event, with the code the board reads a direct event with
// (`hooks/hook-safety.ts`, #2622). This file imports nothing, so the worker's source loads on its own. The lines inside
// are not indented, so the patterns stay as they were.
export const questionKit = (clip: (text: string, limit: number) => string) => {
// A run of `*` or `_` is emphasis only as one of a pair: an opening run at the start of a word and the next run of
// the same marker and length, closing at the end of one (`**old.log**`, `_notes.md_`, `**foo.bar**/**bar.baz**`).
// Any other run is a character the reply wrote, and stays: inside a word (`snake_case`), after a name's dot
// (`self._cache`, `pkg.__init__`, `a.*b`), before one (`__init__.py`, `*.md`), beside a slash (`src/**/*.log`), or
// with no partner (`src/**foo.log`). Dropping one made the question name another file or pattern (#2562).
type Run = { at: number; size: number; opens: boolean; closes: boolean; isInner: boolean; isAfterDot: boolean }
// Chinese, Japanese and Korean put no space between words, so a marker beside their letters is at a word's edge.
const WORD = /(?![\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}])[\p{L}\p{N}]/u
const NAME_GOES_ON = /^\.[\p{L}\p{N}_*]/u
const runsOf = (line: string, mark: string): Run[] =>
  [...line.matchAll(mark === '*' ? /\*+/g : /_+/g)].map(found => {
    const [at, size] = [found.index, found[0].length]
    const [before, after] = [line[at - 1] ?? ' ', line[at + size] ?? ' ']
    // One marker that touches a dot is part of a name or a glob, on either side of it (`*.md`, `logs.*`).
    const isOfName = (inner: string): boolean => /[\s/\\]/.test(inner) || size === 1 && inner === '.'
    const isBold = mark === '*' && size > 1
    // Bold after a sentence's dot opens before a word (`Done.**Should I …?**`). One `*` there is a pattern, even before a
    // capital (`a.*b`, `foo.*Test*`), and `_` there is a name (`self._cache`).
    const opensSentence = isBold && /\p{L}/u.test(after)
    return {
      at,
      size,
      // Bold may sit inside a word (`**A**or**B**`); one `*` there multiplies (`2*3`) and `_` joins a name (`snake_case`).
      // Stars beside a slash are a glob (`**/test**`, `src/**/*.log`), even where bold around a path would read the same.
      opens: (isBold || !WORD.test(before)) && (before !== '.' || opensSentence) && !isOfName(after),
      // One marker after a dot never closes: a glob ends that way (`logs.*`), and so does a word in a sentence (`*Done.*`).
      closes: !isOfName(before) && (isBold || !WORD.test(after))
        && !NAME_GOES_ON.test(line.slice(at + size)),
      isInner: WORD.test(before) && WORD.test(after),
      isAfterDot: before === '.',
    }
  })
// The runs that are emphasis. A closing run pairs only with the nearest earlier run of its length, so a name's own
// run in between (`__init__.py or pkg.__init__`) keeps a far opening run from reaching over it. Two runs that are
// both inside words never pair: bold inside a word has a partner at a word's edge (`**A**or**B**`), while two
// names each with a run inside (`foo**bar.log or baz**qux.log`) are two patterns. A run inside a word stops a far
// opening run too, even one that cannot open (`_private_name_`, `*test*unit*`), so the name stays whole. Two runs
// that both follow a dot are one pattern (`foo.*Test.*`), not emphasis.
const emphasisRuns = (line: string): Run[] => {
  const paired: Run[] = []
  for (const mark of ['*', '_']) {
    const last = new Map<number, Run>()
    for (const run of runsOf(line, mark)) {
      const open = last.get(run.size)
      if (run.closes && open?.opens === true && !(open.isInner && run.isInner) && !(open.isAfterDot && run.isAfterDot)) {
        paired.push(open, run)
        last.delete(run.size)
      } else last.set(run.size, run)
    }
  }
  return paired.sort((a, b) => b.at - a.at)
}

const withoutEmphasis = (line: string): string => {
  const plain = line.replace(/#+/g, '').replace(/^\s*>+\s?/, '')
  // A marker between a sentence's dot and the next word (`**Done.**Should I …?`, `Done.**Should I …?**`) hid the
  // space that ends the sentence: dropping it gives the space back.
  const kept = emphasisRuns(plain).reduce((text, run) => text.slice(0, run.at)
    + (/[.…]/.test(text[run.at - 1] ?? '') && /\p{L}/u.test(text[run.at + run.size] ?? '') ? ' ' : '')
    + text.slice(run.at + run.size), plain)
    // Bold left after a sentence's dot with no partner (`Done.**Should I push?`) still starts the next sentence.
    // Spacing it only now, after pairing, keeps a closer from turning into an opener (`**Done.**Should I push?`).
    .replace(/([.…])(?=\*{2,}\p{L})/gu, '$1 ')
  // Bold that opens the line before a word and never closes (`**Should I push this?`) lost its partner, not its meaning.
  return kept.replace(/^(\s*)\*{2,}(?=[\p{L}\p{N}])(?!.*\*)/u, '$1')
}

// JSON objects and arrays are data, not prose. Only a top-level, nonempty string can
// say what an object means; arrays have no usable field. Scalars stay as written.
const normalizeReplyValue = (answer: string): { text: string | null; isStructured: boolean } => {
  let parsed: unknown
  try {
    parsed = JSON.parse(answer.trim().replace(/^\uFEFF/, '').trim()) as unknown
  } catch {
    return { text: answer, isStructured: false }
  }
  if (parsed === null || typeof parsed !== 'object') return { text: answer, isStructured: false }
  if (Array.isArray(parsed)) return { text: null, isStructured: true }
  const fields = parsed as Record<string, unknown>
  for (const key of ['question', 'ask', 'text', 'message', 'reply', 'answer']) {
    const value = Object.prototype.hasOwnProperty.call(fields, key) ? fields[key] : undefined
    if (typeof value === 'string' && value.trim() !== '') return { text: value.trim(), isStructured: true }
  }
  return { text: null, isStructured: true }
}

const normalizeReply = (answer: string): string | null => normalizeReplyValue(answer).text

// The question a reply ends on, if its last paragraph asks one: the last sentence there
// with a question mark, without code or markdown. A reply that ends on a statement asks
// nothing, even if it asked something earlier.
const lastQuestion = (answer: string, isFull = false): string | null => {
  const prose = normalizeReply(answer)
  return prose === null ? null : lastQuestionInProse(prose, isFull)
}

// A web link, without the punctuation or closing quote that follows it in a sentence
// (`… at https://x.dev/a?`, `“Review https://x.dev/a?”`).
const LINK = /https?:\/\/[^\s<>"'`“”‘’「」『』，。！？、；：（）]*[^\s<>"'`“”‘’「」『』.,;:!?？。！，、；：（)\]）]/g

// A dot that does not end a sentence (#2562): inside a file name (`progress.md`, `README.zh-TW.md`,
// `.gitignore`), a version (`v1.2.3`), a path (`./a`, `../a`) or a bare address (`example.com`), it has a
// letter, digit, underscore or slash right after it. The dots of a common abbreviation do not end
// one either (`e.g.`, `i.e.`, `vs.`, `cf.`, `Mr.`, `Mrs.`, `Ms.`, `Dr.`), even with a space after.
// A dot followed by a space (`Updated progress.md. Want me to read it?`), a closing mark or the end
// still ends a sentence, so the sentence before the question is dropped as before.
const ABBREVIATION = /\b(?:[Ee]\.g|[Ii]\.e|[Vv]s|[Cc]f|Mr|Mrs|Ms|Dr)\./g
// Two dots in a word stay in it (`foo..json`, `a..b`); the last of three ends a sentence before a letter
// (`Done...Should I …?`). Chinese, Japanese and Korean after a plain dot start a sentence too (`我改好了.要推嗎？`), as
// `WORD` reads them.
const INNER_DOT = /\.(?=[*/\\\u0003\u0004]|\.[/\\])|(?<=[\p{L}\p{N}_])\.(?=\.(?!\.))|(?<!\.\.)\.(?=_|(?![\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}])[\p{L}\p{N}])/gu
const withoutInnerDots = (line: string): string => line.replace(ABBREVIATION, one => one.replace(/\./g, '\u0002')).replace(INNER_DOT, '\u0002')

// A question whose choices follow as a list (#1243) counts only under every guard below, since
// a false question under Needs you costs more trust than a missed one. A summary's heading
// (`What changed?`), a recap (`What did you ask for?`) and an answered FAQ (`**Should I make
// any changes?**`) all sit over a list too, and none of them waits on the person.
const LIST_ITEM = /^( {0,3})(?:(?:[-*+•]|\d+[.)]|[A-Za-z][.)])\s+|\d+、\s*)(.*)$/
// A choice is a short label. An item that is a sentence, or asks, explains or answers instead.
// One word may still end on a period (`1. PostgreSQL.`); a share (`Docker — 70%`) is a result.
const isChoice = (item: string): boolean => {
  const label = /^[^\s.]+\.$/.test(item) ? item.slice(0, -1) : item

  return label !== '' && label.length <= 60 && !/[?？。！]|[.!]\s/.test(label) && !/[.!;；:：]$/.test(label) && !/\d\s*[%％]/.test(label)
}
// Words only the agent says to the person. With them an open `what` asks to pick too; a yes or
// no (`Do you want the details?`) over a list does not.
const ASKS_YOU = /\b(?:do you (?:want|prefer|need)|would you (?:like|prefer|rather)|want me to)\b|要我|[你您](?:要|想|希望|偏好|需要)/i
// `Should I …?` is also how an FAQ heading words the person's own question. It counts only with
// a word that asks to pick, on a line that is not set as a heading.
const ASKS_ME = /\b(?:should|shall|can|could|may) (?:I|we)\b|我該|我應該|我应该|該用|该用|要用|要選|要选/i
const PICKS = /\b(?:which|or)\b|哪|還是|还是|或是/i
const PICKS_OPEN = /\bwhat\b|什麼|什么/i
// A question about what already happened is a recap, whoever it names.
const IS_PAST = /\b(?:did|was|were|had|have|has)\b|了|過|过|剛|刚|之前|先前|原先|上次/i
// A bare `Which database first?` (`先用哪個資料庫？`, the #1243 report's own shape) asks for one
// thing to do next. Only that exact shape counts: with a verb (`Which jobs ran first?`) or for
// several (`先做哪些工作？`) it is a timeline's heading, answered by its list.
// The one word must not be a verb in the past (`Which finished first?`, `Which ran first?`).
const ASKS_ORDER = /^which (?:one|(?!(?:ran|went|came|began|broke|built|won|got|made|took|wrote|did|was|were|had|left|lost|fell|sent|spent|ate|saw|ended)\b)(?![\p{L}-]*ed\b)[\p{L}-]+) (?:first|next)[?？]$|^(?:先|下一步|接下來|接下来)[^，,。.]{0,4}哪(?:個|个|一)[^，,。.？?]{0,8}[？?]$/iu
const asksToPick = (question: string, isHeading: boolean): boolean => {
  // A heading, bold line or `Q:` over a list is a section the list answers (an FAQ, a survey's
  // results), whoever its words name.
  if (isHeading || IS_PAST.test(question)) return false
  if (ASKS_YOU.test(question)) return PICKS.test(question) || PICKS_OPEN.test(question)

  return PICKS.test(question) && ASKS_ME.test(question) || ASKS_ORDER.test(question)
}
const IS_HEADING = /^\s*(?:#|>|(?:Q|問|问)\s*[:：.])|^\s*([*_]{1,3})\S.*\1\s*$/i

// The question line over a list of choices that ends the reply, or null. Blank lines may sit
// between the question and the list and between the choices; any other line ends the list.
// A question introduced by a label (`Survey results:`, `The CI timeline:`) or a caption with no
// end mark (`Completed intake form with the customer's answers`) heads a section of a report,
// so it is null too. A sentence the agent ends before it (`Done.`) leaves the question its own.
// An item is judged by its words: italics around all of it (`*macOS is already selected.*`) are no part of them, even
// where one `*` after a dot stays in the text. An item that reads as a sentence that way is a note, not a choice, as on
// main, even when it was meant as a pattern (`*error logs.*`): no card is safer than a card of notes.
const unwrapped = (item: string): string => item.replace(/^([*_])(?=[\p{L}\p{N}])(.*\S)\1$/u, '$2')
const lineOverChoices = (prose: string): string | null => {
  const lines = prose.split(/\r?\n/)
  let at = lines.length
  let count = 0
  // Every choice sits at one indent: an item nested under another explains it.
  let indent: string | undefined
  while (at > 0) {
    const line = lines[at - 1] ?? ''
    const item = LIST_ITEM.exec(line)
    if (line.trim() !== '' && (item === null || item[1] !== (indent ??= item[1]) || !isChoice(unwrapped(withoutEmphasis(item[2] ?? '').trim())))) break
    if (item !== null) count += 1
    at -= 1
  }
  const line = lines[at - 1] ?? ''
  const lead = lines.slice(0, Math.max(at - 1, 0)).filter(one => one.trim() !== '').at(-1) ?? ''

  const isCaption = lead.trim() !== '' && !/[.。!！?？)）」』"”'…]\s*$/.test(withoutEmphasis(lead).trim())

  return count < 2 || LIST_ITEM.test(line) || isCaption ? null : line
}

const OPENERS: Record<string, string> = { '“': '”', '‘': '’', '「': '」', '『': '』' }
const CLOSERS = new Set(Object.values(OPENERS))
// A question mark inside a quote that follows other words is a question told about, not one
// put to the person: `… and asked "Blue or green?"` (#1273). Two shapes do ask: a quote that
// wraps the whole question, and a quoted last option after `or` (`"red" row or "blue row?"`),
// unless the sentence reports what was asked or said (`The test asked either "x" or "Ready?"`).
const REPORTS = /\b(?:ask(?:ed|s)?|sa(?:id|ys)|wr(?:ote|ites)|repl(?:ied|ies)|typed|prompt(?:ed|s)?)\b|問|问|說|说|寫|写|回覆|回复/i
const isLoneQuote = (line: string, at: number): boolean => {
  const before = line[at - 1] ?? ' '
  return /\d/.test(before) || /\S/.test(before) && /^(?:\s|$)/.test(line.slice(at + 1))
}
const isQuoted = (line: string, mark: number): boolean => {
  const open: number[] = []
  let straight = -1
  for (let i = 0; i < mark; i += 1) {
    const char = line[i] ?? ''
    if (char === '\\') i += 1
    // A straight quote closes the open one. With none open, it also stands alone as an inch mark
    // (`a 12" shelf`) or after a word with nothing after it (`fast" is`), and then opens nothing.
    else if (char === '"') straight = straight >= 0 || isLoneQuote(line, i) ? -1 : i
    else if (char in OPENERS) open.push(i)
    else if (CLOSERS.has(char)) open.pop()
  }
  // A quote the reply talks about (`escape " here?`) has no partner after the mark.
  if (straight >= 0 && line.indexOf('"', mark + 1) !== -1) open.push(straight)
  // An apostrophe also sits inside words, so a single quote counts only when it closes right
  // after the mark and opens at the start of a word.
  if (/^[?？]["”」』)）]*'/.test(line.slice(mark))) {
    for (let i = mark - 1; i >= 0; i -= 1) {
      if (line[i] === "'" && !/[\p{L}\p{N}]/u.test(line[i - 1] ?? '')) { open.push(i); break }
    }
  }

  return open.some(from => {
    const before = line.slice(0, from).replace(/^.*[.。!！?？]/, '')
    const lead = before.replace(/["'“‘「『(（\s]/g, '')
    return lead !== '' && (REPORTS.test(before) || !/(?:\bor|還是|还是|或是|或)$/i.test(line.slice(0, from).trim()))
  })
}

// For callers that already normalized the reply: do not parse it a second time.
const lastQuestionInProse = (answer: string, isFull = false): string | null => {
  // A straight quote in code (`name"`) is a character the reply shows, not a quotation, and a `*` or `_` there
  // (`_file_name_`, `a.*b`) is no emphasis: each stands in as another mark until the question is put back together.
  const prose = answer.replace(/```[\s\S]*?```/g, '\n\n')
    .replace(/`([^`]*)`/g, (_, code: string) => code.replace(/"/g, '\u0001').replace(/\*/g, '\u0003').replace(/_/g, '\u0004'))
  const paragraphs = prose.split(/\n\s*\n/).map(one => one.trim()).filter(one => one !== '')
  const last = paragraphs.at(-1)
  if (last === undefined) return null
  const lines = last
    .split(/\r?\n/)
    .map(line => withoutEmphasis(line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '')).trim())
    .filter(line => line !== '')
  // A link's own `?` and `.` (`http://127.0.0.1:5173/?t=…`) neither ask nor end a sentence
  // (#1108): each link stands in as a mark with neither, and is put back in the question. So does
  // each dot that ends no sentence (#2562).
  const links: string[] = []
  const hidden = (line: string): string => withoutInnerDots(line.replace(LINK, link => `\u0000${links.push(link) - 1}\u0000`))
  let tail = hidden(lines.at(-1) ?? '')
  const isOverList = !/[?？]/.test(tail)
  let isHeading = false
  if (isOverList) {
    const line = lineOverChoices(prose)
    if (line === null) return null
    isHeading = IS_HEADING.test(line)
    tail = hidden(withoutEmphasis(line).trim())
    // The line must end on its question mark: a question the same line goes on to answer
    // (`Why did it fail? The cache was stale.`) asks nothing.
    if (!/[?？]$/.test(tail)) return null
  }
  // Keep closing wrappers after the question mark so choice parsing can distinguish
  // a wrapped question from a word's own leading apostrophe, such as '90s.
  const sentence = [...tail.matchAll(/[^.。!！?？]*[?？]["'”」』)]*/g)].at(-1)
  if (sentence === undefined) return null
  if (isQuoted(tail, (sentence.index ?? 0) + sentence[0].search(/[?？]/))) return null
  const question = sentence[0].replace(/\u0000(\d+)\u0000/g, (_, at: string) => links[Number(at)] ?? '').replace(/\u0001/g, '"').replace(/\u0002/g, '.')
    .replace(/\u0003/g, '*').replace(/\u0004/g, '_').trim()
  // The question itself must be put to the person, not the line it ends: `You asked for a
  // summary. What changed?` over a list asks nothing.
  if (isOverList && !asksToPick(question, isHeading)) return null

  return question === '' ? null : isFull ? question : clip(question, 120)
}
return { normalizeReplyValue, normalizeReply, lastQuestion, lastQuestionInProse }
}
