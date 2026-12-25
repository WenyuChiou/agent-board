import type { BoundGuess } from '../types'

// What a step that waits on the person actually asks of them, which decides what the pane
// offers: a yes or no, a pick among options, a line of input, something to go and do, something
// to look at, or nothing for now because someone else has to answer first.
//
//   ask      offers                                   e.g.
//   confirm  好 · 不要                                 可以推到 main 嗎？
//   choose   one button per option                    用 win rate 還是 Elo？
//   input    a reply box                              API key 放在哪個檔？
//   do       copy the command · 做好了                 在本機跑 setup.ps1
//   review   open the link · 沒問題 · 要改              看一下預覽頁
//   wait     完成 (when it has arrived)                等王教授回推薦信
//   reply    a reply box, when nothing says otherwise

export type AskKind = 'confirm' | 'choose' | 'input' | 'do' | 'review' | 'wait' | 'reply'

export const ASK_KINDS: readonly AskKind[] = ['confirm', 'choose', 'input', 'do', 'review', 'wait', 'reply']

export type Ask = { kind: AskKind; options: string[]; command: string | null; link: string | null }

// The words are matched in Chinese (繁 and 简) and English alike, whichever the pane speaks.
const CHOICE = /(.+?)\s*(?:還是|还是|或是|\bor\b)\s*(.+?)[？?]/i
// Bare 或 also occurs inside words, so it has its own short, question-bounded scan.
const BARE_CHOICE = /(^|[？?])([^？?]{1,80}?)或(?!是|許|许|者|然|以上|以下|以內|以内|以外|以後|以后|更多|更少)([^？?]{1,80})([？?]|$)/
// Skip each scan when its marker is absent, including 或 inside common words.
const CHOICE_MARKER = /(?:還是|还是|或是|\bor\b)/i
// 或以上 and 或更多 set a bound (`Node 18 或以上？`), not a choice.
const BARE_MARKER = /或(?!是|許|许|者|然|以上|以下|以內|以内|以外|以後|以后|更多|更少)/
const CONFIRM =
  /(嗎|吗|可以嗎|可以吗|好嗎|好吗|要不要|可不可以|是否|\bok\?|\bokay\?)\s*[？?]?\s*$|^(可以|要不要|能不能|是否)|^(shall i|should i|can i|may i|is it ok|ok to)\b/i
const DO =
  /^(請|请|please)?\s*(在|到|去|幫我|帮我)?.{0,8}(跑|執行|执行|按|點|点|建立|建|登入|登录|安裝|安装|設定|设置|下載|下载|上傳|上传|貼|贴|開啟|开启|打開|打开|授權|授权|簽|签|寄|送出|push|run|install|click|log ?in|sign in|create|open|paste|set up)/i
const REVIEW = /(看一下|看看|檢查|检查|確認一下|确认一下|過目|过目|review|預覽|预览|校對|校对|讀一下|读一下|take a look|look at|check)/i
const WAIT = /^(等|在等|waiting for|waiting on|wait for|等待)/i
// An English yes/no question opens with an auxiliary or an action; a suffix can say yes/no explicitly.
const YES_NO =
  /^(is|are|can|could|should|shall|may|do|does|did|will|would|ok|okay|push|merge|deploy|ship|delete|remove|proceed|continue|go ahead|approve|publish|release|ready|want)\b[^?]*\?\s*$|\(\s*(?:y\s*\/\s*n|yes\s*\/\s*no|是\s*\/\s*否)\s*\)\s*$/i
// An agent often says what it did first and asks last (`我改了 3 個檔案。是否繼續？`): the last sentence asks too.
const isYesNo = (words: string): boolean => {
  const last = (words.split(/(?<=[。！!；;]|\.\s)/).map(one => one.trim()).filter(one => one !== '').at(-1) ?? words).trim()
  return CONFIRM.test(words) || YES_NO.test(words) || (last !== words.trim() && (CONFIRM.test(last) || YES_NO.test(last)))
}
const INPUT = /(提供|給我|给我|告訴我|告诉我|哪個|哪个|哪裡|哪里|多少|什麼|什么|幾|几|名稱|名称|路徑|路径|帳號|账号|金鑰|密钥|\bkey\b|token|網址|网址|which|where|what|how many|name of|path)/i
const URL = /https?:\/\/\S+/
const CODE = /`([^`]+)`/

// Whole-question wrappers do not change any inferred reading, including confirmation.
// A wrapper closed inside an option, or a word's own apostrophe, belongs to the text.
const questionWords = (text: string): string => {
  let question = text.trim()
  const pairs: Record<string, string> = { '"': '"', "'": "'", '“': '”', '「': '」', '『': '』', '(': ')' }
  while (question.length >= 2 && pairs[question[0]!] === question[question.length - 1]) {
    const open = question[0]!
    const close = pairs[open]!
    let depth = 1
    let end = -1
    for (let i = 1; i < question.length; i += 1) {
      const char = question[i]
      if (char === '\\') { i += 1; continue }
      // A possessive apostrophe inside a word is not the end of a quoted question.
      if (open === "'" && char === "'" && /[\p{L}\p{N}]/u.test(question[i - 1] ?? '') && /[\p{L}\p{N}]/u.test(question[i + 1] ?? '')) continue
      if (open !== close && char === open) depth += 1
      else if (char === close && --depth === 0) { end = i; break }
    }
    // The first wrapper must enclose the whole question, not just its first option.
    if (end !== question.length - 1) break
    question = question.slice(1, -1).trim()
  }
  return question
}

// An English choice that opens with a question word keeps the whole question frame in
// its first option (`Should the retry limit be 3` for `Should the retry limit be 3 or 5?`),
// and the button then sends that frame as the person's answer. Each frame below leaves
// the option itself after a verb the option directly follows, so an imperative
// (`Keep the old screenshots`) and a lead with no such verb (`Should I set the limit to 3`)
// stay whole. An infinitive after `want` stays whole except for the tool after `want to use`.
const QUESTION_FRAMES = [
  // `Should the retry limit be 3` — the option follows the copula. The copula must be
  // the question's main verb: the scan stops at a word that opens a subordinate clause
  // (`that`, `which`, `who`, `if`, …), so a copula buried in a relative or conditional
  // clause (`files that are backed up`) never strips. A leading `that` is the subject
  // itself (`Should that file be deleted`), not a clause. Words that head a noun-phrase
  // modifier (`after`, `before`, `as`) are not clause openers and do not stop the scan.
  /^(?:should|shall|can|could|may|might|will|would|do|does|did|is|are|was|were)\b(?:\s*that\s+)?(?:(?!\b(?:that|which|who|whom|whose|if|when|while|where|because|unless|although|though)\b).)*?\b(?:be|is|are|was|were)\s+/i,
  // `Is it 3` — the option follows a pronoun subject.
  /^(?:is|are|was|were)\s+(?:it|this|that|they|he|she|we|you|i)\s+/i,
  // `Do you want to use React` — the option follows the requested tool.
  /^(?:do|does|did|would|will|shall|should|can|could|may|might)\s+(?:you|we|they|he|she|it|i)\s+want\s+to\s+use\s+/i,
  // `Do you want 3` — the option is the verb's direct object.
  /^(?:do|does|did|would|will|shall|should|can|could|may|might)\s+(?:you|we|they|he|she|it|i)\s+(?:want|prefer|like|need|choose|pick|take|use)\b\s+(?!to\b)/i,
  // `Which do you prefer 3` — the same direct object after a which-clause.
  /^which\b[^,]*?\b(?:prefer|like|want|choose|pick|need)\b\s+(?!to\b)/i,
]
const stripQuestionFrame = (lead: string): string => {
  for (const frame of QUESTION_FRAMES) {
    const stripped = lead.replace(frame, '').trim()
    if (stripped !== '' && stripped !== lead) return stripped
  }
  return lead
}

// The lead-in goes whole: 是否要用 and 要不要 never leave 否要用 or 不要 on the first button.
const firstOption = (text: string): string =>
  stripQuestionFrame(text)
    .replace(/^(?:請問|请问)?\s*(?:你|您)?\s*(?:是否要用|是否要|要不要用|想要用|想用|要用|選擇|选择|是否|要不要|想要|要|用|選|选|是)\s*/, '')
    .trim()

// Options are parallel: when the first is one word, the words after the last option's first word and a
// preposition are the question's shared context (`MySQL or Postgres for the DB?`).
const SHARED_TAIL = /^(\S+)\s+(?:for|in|on|with|to|at|as|from|into|via)\s+\S.*$/i
const pairedLast = (first: string, last: string): string => /^[^\s㐀-鿿]+$/.test(first) ? last.replace(SHARED_TAIL, '$1') : last

// A question frame left on the first option (`Should the export keep 24 hours` for `Should the
// export keep 24 hours or 7 days of history?`) would send the question's own words as an answer
// (#1640). When the last option opens with a number, the options are parallel amounts: the first
// starts at the lead's last number (`24 hours`). The last option stays whole (`7 days of history`):
// words after it may be shared context or its own qualifier (`4 hours with a sandbox`), and the
// button must not drop a qualifier. A lead with no such number keeps its words, as before.
const NUMBER = /^\d/
// Words that join the last number to an earlier one (`3 to 5`, `1 day and 12 hours`, `3 - 5`).
const RANGE_JOIN = /^(?:and|or|to|through|thru|plus|\+|-|–|~)$/i
// Words that only ever bound a number (`at least 2`, `more than 3`, `between 3`): anywhere in the lead
// they keep the words whole (`at least a full 24 hours`).
const BOUND = /^(?:than|least|approximately|roughly|nearly|almost|between|within)$/i
// Words that bound a number only when they lead into it (`about the last 3`, `max of 3`, `from 2`);
// elsewhere they name the subject (`the export from staging`, `the maximum retry limit`).
const LEADING_BOUND = /^(?:most|under|over|below|above|about|around|from|max|min|maximum|minimum)$/i
// Words that can sit between a bound and its number (`about the last 24 hours`, `max of 3`).
const AMOUNT_LEAD = /^(?:the|a|an|last|first|next|past|of|just|only|another|full|whole|entire|extra|additional)$/i
const SPELLED = /^(?:a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty|hundred|thousand|half|few|a few|several|couple|dozen)$/i
const UNIT = /^(?:ms|s|secs?|seconds?|mins?|minutes?|h|hrs?|hours?|d|days?|w|wks?|weeks?|months?|y|yrs?|years?|[kmgt]i?b|bytes?|%)$/i
// The options are amounts but the first one's start is unclear: no buttons, only the reply box, rather
// than a button that starts with the question's words or sends a different amount (#1640).
const UNCLEAR_AMOUNTS: string[] = []
const parallelAmounts = (first: string, last: string): [string, string] | typeof UNCLEAR_AMOUNTS | null => {
  const lastWords = last.split(/\s+/)
  const firstWords = first.split(/\s+/)
  // Two times are parallel after any lead (`Meet at 10:30 or 11:00?`), not only after a question's words.
  const areTimes = isColoned(firstWords.at(-1) ?? '') && isColoned(lastWords[0] ?? '')
  if ((!CLAUSE_OPENING.test(first) && !areTimes) || CJK.test(first) || CJK.test(last)) return null
  if (!NUMBER.test(lastWords[0] ?? '')) return null
  const from = firstWords.findLastIndex(word => NUMBER.test(word))
  if (from <= 0) return null
  // When the last number is part of a longer amount, its start is unclear, so there are no buttons
  // rather than a shorter or unbounded amount: a compound amount (`1h 30m`, `1 day 12 hours`,
  // `1 day and 12 hours`), a range (`3 to 5 days`) or a bound (`at least 2 GB`, `up to 2 GB`).
  // A number in the subject (`worker 2 keep 24 hours`) is followed by no unit and joins nothing.
  const word = (index: number): string => (firstWords[index] ?? '').replace(/,$/, '')
  const amountEndsAt = (index: number): boolean => NUMBER.test(word(index)) || (UNIT.test(word(index)) && NUMBER.test(word(index - 1)))
  const before = word(from - 1)
  // A bound leading into the number, directly or across words like `the last` (`about the last 24
  // hours`, `max of 3`), means no buttons, so a button never drops it. A word that only bounds numbers
  // counts within the three words before that (`more than the usual 24 hours`); further back it is
  // in the subject (`the service within the cluster wait 24 hours`).
  let lead = from - 1
  while (lead > 0 && AMOUNT_LEAD.test(word(lead))) lead -= 1
  const bounded = LEADING_BOUND.test(word(lead)) || [lead, lead - 1, lead - 2].some(index => index >= 0 && BOUND.test(word(index)))
  // A join word other than `to` (`between three and 5`) means no buttons too. `to` joins a range
  // only after an amount, spelled or not (`3 to 5`, `three to 5`, `up to 5`); after a noun it only
  // names the value (`limit to 3`).
  if (amountEndsAt(from - 1) || bounded) return UNCLEAR_AMOUNTS
  if (RANGE_JOIN.test(before) && (before.toLowerCase() !== 'to' || amountEndsAt(from - 2) || SPELLED.test(word(from - 2)) || /^(?:up|down|from)$/i.test(word(from - 2)))) return UNCLEAR_AMOUNTS
  const amount = firstWords.slice(from)
  if (amount.length > lastWords.length) return UNCLEAR_AMOUNTS
  return [amount.join(' '), last]
}

// A comma can sit inside one amount (`1 day, 12 hours or 2 days`, `3, 5 or 7 times`): when the
// lead opens with a number and the words before its comma end with an amount, the first option's
// start is unclear, so there are no buttons rather than one that sends a shorter amount (#1936).
const endsWithAmount = (text: string): boolean => {
  const words = text.trim().split(/\s+/)
  const last = words.at(-1) ?? ''
  return NUMBER.test(last) || (UNIT.test(last) && NUMBER.test(words.at(-2) ?? ''))
}
const amountBeforeComma = (before: string, lead: string): boolean => {
  const head = before.slice(0, before.lastIndexOf(lead)).trimEnd()
  return /[,，]$/.test(head) && endsWithAmount(head.slice(0, -1))
}

const lastOption = (text: string): string => {
  const option = text.trim()
  // These common nouns end in the same characters as question particles.
  const isNoun = /(?:毛呢|(?:酒|網|网|氧|清|書|书|水|茶|餐|咖啡)吧)$/.test(option)
  const withoutParticle = isNoun ? option : option.replace(/[呢嗎吗吧]$/, '').trim()
  return withoutParticle || option
}

// The colon inside a time (`10:30`) does not open a list, so the reader below gets a stand-in there
// and never cuts at it (#2690). A numbered label's colon still cuts: one with a space after it
// (`Step 3: 5 or 7?`), one that makes no time (`Step 3:5 or 7?`), one with a unit after its number
// (`Plan 2:30 days or 60 days?`) or a full-width one (`選項1：30 還是 60？`). Two numbers with a colon
// right around the choice word (`16:9 or 4:3?`, `10：30 還是 11：00？`) are the choices themselves, and so
// are the ones listed before them (`10：30、11：00 還是 12：00？`).
const TIME = /(?<!\d|\d[:：])(?:[01]?\d|2[0-3])(?::[0-5]\d){1,2}(?!\d|[:：]\d)/g
const COLONED_PAIR = /(?<!\d|\d[:：])(?:\d+(?:[:：]\d+)+\s*[、,，]\s*){0,9}\d+(?:[:：]\d+)+\s*(?:[,，]\s*)?(?:還是|还是|或是?|\bor\b)\s*\d+(?:[:：]\d+)+/gi
const UNIT_NEXT = /^\s*([%天日週周月年個个分秒次元]|小時|小时|(?:ms|secs?|seconds?|mins?|minutes?|h|hrs?|hours?|d|days?|weeks?|months?|years?|[kmgt]b)\b)/i
// Words that open with the same character as a unit (`分享`, `天氣`, `週會`, `個人`).
const UNIT_WORD = /^\s*(?:分[享析類类組组开開]|天[氣气]|[週周月年][會会報报末底]|年度|日期|[個个]人|次要|元件)/
const LAST_NUMBER = /(?:還是|还是|或是?|\bor\b)\s*\d+([:：]\d+)?(.*)/i
// Whether the number after the colon is an amount, so the colon closes a label. A label has a word right before its number, so
// `2:30 h or 3:30 h?` has none. A unit after the number that follows the choice word says it is an amount (`Plan 2:30 days or 3:30
// weeks?`), a time with no unit there says it is not (`10:30 個人會議還是 11:00？`), and a word that only opens like a unit is none
// (`10:30 週會還是下午？`) unless a plain number with the same one follows there (`選項 2:30 次要還是 60 次要？`). Only the words up to the end of the
// question tell.
const isLabelled = (before: string, after: string): boolean => {
  const unit = UNIT_NEXT.exec(after)?.[1]
  if (unit === undefined || !/[\p{L}\p{N})）\]】」]\s*$/u.test(before)) return false
  const last = LAST_NUMBER.exec(after.split(/[。！？!?；;\n]/)[0] ?? '')
  const lastUnit = UNIT_NEXT.exec(last?.[2] ?? '')?.[1]
  if (last?.[1] !== undefined) return lastUnit !== undefined && !UNIT_WORD.test(after)
  return !UNIT_WORD.test(after) || lastUnit?.toLowerCase() === unit.toLowerCase()
}
// The colon of a drive (`C:/data`, `C:\data`) or of a link (`https://`) belongs to a choice and never opens a list (#521).
// A link starts with a small letter: `Folder://server/share` is a label and a network path.
const PATH_COLON = /(?<![A-Za-z\d])(?:[A-Za-z]:(?=[\\/])|[a-z][a-z\d+.-]{0,20}:(?=\/\/))/g
const hideColons = (text: string): string => {
  const hidden = (part: string): string => part.replaceAll(':', '\uFDD0').replaceAll('：', '\uFDD1')
  return text.replace(PATH_COLON, hidden).replace(COLONED_PAIR, hidden)
    .replace(TIME, (time, at: number) => isLabelled(text.slice(Math.max(0, at - 9), at), text.slice(at + time.length, at + time.length + 200)) ? time : hidden(time))
}
const showColons = (text: string): string => text.replaceAll('\uFDD0', ':').replaceAll('\uFDD1', '：')
const isColoned = (text: string): boolean => /^\d+(?:[\uFDD0\uFDD1]\d+)+$/.test(text)

// A list item never opens like a clause or a question: a subject, an auxiliary, a question
// word or a joining word marks the words before the list (`Which size`, `If it fails`).
const CLAUSE_OPENING =
  /^(?:i|we|you|he|she|they|should|shall|can|could|may|might|will|would|do|does|did|is|are|was|were|which|what|how|who|where|when|why|whether|if|once|after|before|since|because|unless|although|though|while|so|then|but|and)\b/i
const CJK = /[㐀-鿿]/
// `Small, medium, large or huge?` and `A、B 還是 C？` list every option before the last one
// (#1111). The list is the run after the last colon or full stop: items split at `、`, or at
// commas in a text with no Chinese (where a comma joins clauses). Short words opening a
// question (`Which size, small, medium or large?`) lead it and are dropped. A comma also
// follows a lead-in (`Great, ship or hold?`, `Tests pass, merge now or wait?`), so a comma
// run is a list only with three items before `or`, a comma before `or`, or a question that
// opens it. Anything else, such as a clause (`A first, or B?`, `先開旗標，還是全部開？`), is
// not a list: null.
const listBefore = (before: string): string[] | typeof UNCLEAR_AMOUNTS | null => {
  const run = (before.split(/[：:；;。]/).at(-1) ?? '').trim()
  const isListed = run.includes('、')
  if (!isListed && (CJK.test(run) || !run.includes(','))) return null
  const items = run.split(isListed ? '、' : ',').map(one => one.trim())
  const isSerial = items.at(-1) === ''
  if (isSerial) items.pop()
  const first = firstOption(items[0] ?? '')
  const isAsked = first !== items[0] || CLAUSE_OPENING.test(first)
  // `Do you want 1 day, 12 hours or 2 days?`: after a question frame, a comma between an amount
  // with a unit and a number may sit inside one amount, as in `amountBeforeComma`. Bare numbers
  // (`Do you want 3, 5 or 7?`), a lead-in of its own (`Which count, 3, 5 or 7?`) and a `、` list stay a list (#1936).
  if (!isListed && first !== items[0] && endsWithAmount(first) && !NUMBER.test(first.split(/\s+/).at(-1) ?? '') && NUMBER.test(items[1] ?? '')) return UNCLEAR_AMOUNTS
  if (first === items[0] && CLAUSE_OPENING.test(first)) {
    if (first.split(/\s+/).length > 4) return null
    items.shift()
  } else items[0] = first
  const isItem = (one: string): boolean => one !== '' && one.length <= 40 && one.split(/\s+/).length <= 4 && !CLAUSE_OPENING.test(one)
  const isList = isListed || items.length >= 3 || isSerial || isAsked || items.every(isColoned)
  // A list-shaped run with a bad entry is refused whole: falling through to the pairing
  // below would salvage a shorter list from the valid remainder (#1500).
  if (isList && items.length >= 2 && !items.every(isItem)) return UNCLEAR_AMOUNTS
  return isList && items.length >= 2 && items.every(isItem) ? items : null
}

// Two times that a second choice word joins are two choices, never one button that sends both (`10:30, 11:00 or 12:00 or 13:00?`).
const eachTime = (option: string): string[] => {
  const each = option.split(/\s*(?:還是|还是|或是?|\bor\b)\s*/i)
  return each.every(one => /^\d+[\uFDD0\uFDD1:：]\d/.test(one)) ? each : [option]
}

// Splits `0.6.0 還是 1.0.0？` or a list Claude gave into options. The first option is the
// clause right before 還是 / or, so `先開旗標，還是全部開？` and `A first, or B?` read too.
// `What about 10:30, 11:00 or 12:00?` only asks: with nothing but times up to the choice word, its `about` bounds none of them
// and belongs to none. Before anything else it may name the subject (`What about 10:30, keep or move it?`) and stays (#2690).
const ASKS_TIMES = /\b(?:what|how)\s+about\s+(?=(?:\d+(?:[\uFDD0\uFDD1]\d+)+(?!\d)(?:\s*[ap]\.?m\b\.?)?(?:\s*,)?\s*)+or\b)/i
const optionsOf = (text: string): string[] => {
  const read = optionsIn(hideColons(text).replace(ASKS_TIMES, ''))
  return read === UNCLEAR_AMOUNTS ? read : read.flatMap(eachTime).map(showColons)
}
const optionsIn = (text: string): string[] => {
  const hasChoice = CHOICE_MARKER.test(text)
  const hasBareChoice = BARE_MARKER.test(text)
  if (!hasChoice && !hasBareChoice) return []
  const match = hasChoice ? CHOICE.exec(text) : null
  const bare = hasBareChoice ? BARE_CHOICE.exec(text) : null
  if (bare !== null && (bare[1] !== '' || bare[4] !== '')) {
    const before = bare[2] ?? ''
    const after = bare[3] ?? ''
    const clauses = before.split(/[，,：:；;。]/).map(one => one.trim()).filter(one => one !== '')
    const options = [firstOption(clauses.at(-1) ?? ''), lastOption(after)]
    // The words after 或 stay in one clause: a 或 in a statement never pairs with a later sentence's ？.
    const isOneClause = !/[，,。；;：:]|是否|要不要|[嗎吗]./.test(after)
    // 「可以刪除分支或標籤嗎？」 and 「是否同意條款或隱私政策？」 ask for permission over both, not which one.
    const isPermission = /^(?:請問|请问)?\s*(?:你|您)?\s*(?:可以|能不能|可不可以|能否|可否|是否(?:同意|允許|允许|需要|可以|能))/.test(clauses.at(-1) ?? '')
    const isShort = options.every(one => one !== '' && one.length <= 40)
    const isSingle = !CHOICE_MARKER.test(before) && !CHOICE_MARKER.test(after) && !before.includes('或') && !after.includes('或')
    const isEarlier = match === null || bare.index + (bare[1]?.length ?? 0) + before.length < match.index + (match[1]?.length ?? 0)
    if (isOneClause && !isPermission && isShort && isSingle && isEarlier) return options
  }
  if (match === null) return []
  const listed = listBefore(match[1] ?? '')
  if (listed === UNCLEAR_AMOUNTS) return UNCLEAR_AMOUNTS
  if (listed !== null) return [...listed, lastOption(match[2] ?? '')].filter(one => one !== '')
  const clauses = (match[1] ?? '')
    .split(/[，,：:；;。]/)
    .map(one => one.trim())
    .filter(one => one !== '')
  const lead = clauses[clauses.length - 1] ?? ''
  const rest = lastOption(match[2] ?? '')
  // Reply length must not turn a real choice into a yes/no question; interfaces clip labels.
  const first = firstOption(lead)
  if (NUMBER.test(first) && amountBeforeComma(match[1] ?? '', lead)) return UNCLEAR_AMOUNTS
  const amounts = parallelAmounts(first, rest)
  if (amounts !== null) return amounts
  return [first, pairedLast(first, rest)].filter(one => one !== '')
}

// A note that opens by asking for a look or an action. These are stricter than REVIEW and DO, which
// find their word anywhere (`按照`, `runs`, `reviewers`) and would take a choice away from its question.
const NOTE_LOOK = /^(請|请|please\s+)?\s*(看一下|看看|檢查|检查|確認一下|确认一下|過目|过目|review(?![\w-])|take a look|look at|check(?![\w-]))/i
const NOTE_ACT = /^(請|请|please\s+)?\s*(在|到|去|幫我|帮我)?\s*(跑|執行|执行|按(?!照)|點|点|run(?![\w-])|install(?![\w-])|click(?![\w-])|open(?![\w-])|paste(?![\w-])|set up(?![\w-])|log ?in(?![\w-])|sign in(?![\w-]))/i
// A note with its own reading decides the kind unless it holds a choice. `fromNote` is the
// options the note already yielded, so the choice scan is not run twice for one note.
const noteDecides = (note: string, fromNote: string[]): boolean =>
  note !== '' && fromNote.length < 2 &&
  (isYesNo(note) || URL.test(note) || CODE.test(note) || NOTE_LOOK.test(note) || NOTE_ACT.test(note))

// The question is read before the note, and the first of them with two options is used; a lone
// option reads as before, from the note when there is one, else from the question.
// A note that asks, points to or tells something of its own decides the kind, so the question's
// options are not used then.
const optionsRead = (subject: string, note: string): string[] => {
  const fromQuestion = optionsOf(subject)
  const fromNote = optionsOf(note)
  if (fromQuestion.length >= 2 && !noteDecides(note, fromNote)) return fromQuestion

  return fromNote.length >= 2 || note !== '' ? fromNote : fromQuestion
}

// One list of choices, kept whole or refused whole: the twin of `validOptions` (parse.ts)
// for lists read from a question's words, so a guessed list and an explicit list refuse alike.
const wholeList = (list: readonly string[]): string[] | null => {
  const normalized = list.map(one => one.replace(/\s+/g, ' ').trim())
  if (normalized.length < 2 || normalized.length > 9 || normalized.some(one => one === '' || [...one].length > 120 || one.includes('<!--') || one.includes('-->'))) return null
  return normalized
}

// Choices read from a question's own shown words, bound to them (#1500). The same word rules
// as before, run at establishment time; mirror surfaces read the stored binding, and
// file-backed readers re-derive the same binding from the step's shown words on every pass.
// Undefined when the words hold no choice at all, or when the note
// has a reading of its own (a look, an action, a yes or no): then the kind inference decides.
// A present binding with no options means the words refused whole — unclear amounts, too many
// options, a bad entry — and binds to the reply box, never to a shorter list or a yes and no.
// The raw words are stored, as the renderer holds them; the gate strips wrappers to compare.
export const guessBinding = (producer: string, subject: string, note: string): BoundGuess | undefined => {
  const subjectWords = questionWords(subject)
  const noteWords = questionWords(note)
  const read = optionsRead(subjectWords, noteWords)
  if (read === UNCLEAR_AMOUNTS) return { producer, subject, note, options: [] }
  const options = wholeList(read)
  if (options !== null) return { producer, subject, note, options }
  // A list was read but refused whole: it binds to the reply box, never to a shorter list.
  if (read.length > 0) return { producer, subject, note, options: [] }
  // No list was read: a yes-or-no question, or a note with a reading of its own, leaves no
  // binding, and the kind inference decides. Only a choice marker with neither binds empty.
  if (isYesNo(subjectWords) || isYesNo(noteWords)) return undefined
  if (noteDecides(noteWords, optionsOf(noteWords))) return undefined
  if (CHOICE_MARKER.test(subjectWords) || CHOICE_MARKER.test(noteWords) || BARE_MARKER.test(subjectWords) || BARE_MARKER.test(noteWords)) return { producer, subject, note, options: [] }
  return undefined
}

const kindOf = (value: unknown): AskKind | null => ASK_KINDS.find(one => one === value) ?? null

// A list of choices the agent gave and the board refuses (#1277). It is a state of its own, not
// "no list given": the question then has no answer buttons at all, only the free reply.
export const REFUSED_OPTIONS: unique symbol = Symbol('refused options')
// A task's list is its choices only when its kind is `choose` or not set: with `ask: "confirm"`
// (or any other kind) the question is that kind on every surface and the list is not offered.
export const offersList = (ask: unknown): boolean => (kindOf(ask) ?? 'choose') === 'choose'
// What a caller hands `askOf` for a list it already checked whole (`validOptions`): nothing given
// stays undefined and offers no options, a valid list goes as it is, an empty one is refused.
export const optionsGiven = (checked: readonly string[] | null | undefined): readonly string[] | typeof REFUSED_OPTIONS | undefined =>
  checked === undefined ? undefined : checked === null || checked.length === 0 ? REFUSED_OPTIONS : checked

// What Claude said (`metadata.ask`, `options`, `command`, `link`), a guessed list bound to this
// exact question, else what the words imply for the kind alone. Without a binding a choice
// question gets the reply box, never buttons read from its words (#1500).
export const askOf = (
  subject: string,
  note: string,
  given: { ask?: unknown; options?: unknown; command?: unknown; link?: unknown; guessed?: BoundGuess; producer?: string } = {},
): Ask => {
  const subjectWords = questionWords(subject)
  const noteWords = questionWords(note)
  const text = `${noteWords} ${subjectWords}`.trim()
  const command = typeof given.command === 'string' && given.command.trim() !== '' ? given.command.trim() : (text.includes('`') ? CODE.exec(text)?.[1] ?? null : null)
  const link = typeof given.link === 'string' && given.link.trim() !== '' ? given.link.trim() : (text.includes('http') ? URL.exec(text)?.[0] ?? null : null)
  // A refused list leaves the reply box only, whatever kind the agent set: no buttons read from
  // the words (choices, or a yes and no), and none from `ask`, which another board never sees.
  const isRefused = given.options === REFUSED_OPTIONS || (Array.isArray(given.options) && given.options.length === 0)
  if (isRefused) return { kind: 'reply', options: [], command, link }
  // What the agent gave wins whole, over any guessed binding.
  const explicit = Array.isArray(given.options)
    ? given.options.filter((one): one is string => typeof one === 'string' && one.trim() !== '').map(one => one.trim())
    : undefined
  // A guessed binding is offered only for the exact question it was read from, under the same
  // producer: any other question shows the reply box, so a reworded or re-asked question never
  // keeps buttons read from earlier words, and never falls back to a yes and no read from the
  // new words either.
  const guessed = given.guessed
  const isBound = explicit === undefined && guessed !== undefined && (given.producer === undefined || guessed.producer === given.producer) && questionWords(guessed.subject) === subjectWords && questionWords(guessed.note) === noteWords
  if (explicit === undefined && guessed !== undefined && !isBound) return { kind: 'reply', options: [], command, link }
  if (isBound) {
    const options = wholeList(guessed.options) ?? []
    const said = kindOf(given.ask)
    // A present-but-empty binding is a refusal: it binds to the reply box whatever
    // kind the agent stated, never to a yes and no — and never to a wait action.
    if (options.length === 0) return { kind: 'reply', options: [], command, link }
    if (said !== null && options.length >= 2) return { kind: said, options, command, link }
    if (WAIT.test(noteWords) || (noteWords === '' && WAIT.test(subjectWords))) return { kind: 'wait', options: [], command, link }
    return options.length >= 2 ? { kind: 'choose', options, command, link } : { kind: 'reply', options: [], command, link }
  }
  const options = explicit ?? []
  const said = kindOf(given.ask)
  if (said !== null) return { kind: said, options, command, link }

  const words = noteWords || subjectWords
  let kind: AskKind = 'reply'
  if (WAIT.test(noteWords) || (noteWords === '' && WAIT.test(subjectWords))) kind = 'wait'
  else if (options.length >= 2) kind = 'choose'
  // With no binding, an unclear parse still binds to the reply box, as the binder's empty
  // binding does on the bound path: a button must never drop the bound or the amount (#1640).
  else if (explicit === undefined && optionsRead(subjectWords, noteWords) === UNCLEAR_AMOUNTS) kind = 'reply'
  else if (isYesNo(words)) kind = 'confirm'
  else if (link !== null || REVIEW.test(words)) kind = 'review'
  else if (command !== null || DO.test(words)) kind = 'do'
  else if (INPUT.test(words)) kind = 'input'

  return { kind, options: kind === 'choose' ? options : [], command, link }
}

// How urgent: something the person can settle now comes before something that waits on
// someone else.
export const askRank = (kind: AskKind): number => (kind === 'wait' ? 2 : kind === 'reply' || kind === 'input' ? 1 : 0)

// Whether the ask the mirror holds is still the ask the pane drew: the same question, the
// same kind, and the same options in the same order. A button drawn from options that have
// since changed is stale, even when the question words are unchanged (#1483).
export type AskDrawn = { key: string; questionId?: string; text: string; note: string; kind: AskKind; options: string[] }
export const isSameAskDrawn = (current: AskDrawn, drawn: AskDrawn): boolean =>
  current.key === drawn.key && current.questionId === drawn.questionId && current.text === drawn.text && current.note === drawn.note && current.kind === drawn.kind && current.options.length === drawn.options.length && current.options.every((option, index) => option === drawn.options[index])
