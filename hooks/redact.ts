// The patterns that mask a credential or the home folder in a line of words, kept apart from the board's views so a hook
// script can mask a line without loading them (#1798). `hooks/board.ts` re-exports `redact`.
//
// Everything is made inside `redactionKit`, which names nothing outside itself: the hook worker is generated source, and it
// embeds this function's text to mask an approval's command before it queues one, with the code the board script masks with
// (`hooks/hook-safety.ts`, #2622). The lines inside are not indented, so the patterns stay as they were.
export const redactionKit = () => {
const MASK = '•••'

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// Every way the home folder is written: both slashes, the doubled backslashes that JSON and
// Python error messages print, and on Windows the form Git Bash gives (/c/Users/me). A folder
// name may hold spaces.
const homeForms = (home: string): string[] => {
  const folder = home.replace(/[\\/]+$/, '')
  if (folder === '') return []
  const slashed = folder.replace(/\\/g, '/')
  const drive = /^([A-Za-z]):\//.exec(slashed)
  const forms = new Set([folder, slashed, slashed.replace(/\//g, '\\'), slashed.replace(/\//g, '\\\\'), ...(drive === null ? [] : [`/${drive[1]}${slashed.slice(2)}`])])

  return [...forms].sort((a, b) => b.length - a.length)
}

// Another account's folder, or this one written as this computer does not report it (WSL's
// /mnt/c/Users/me). A name here may hold spaces ("Jane Doe"), up to three words: where it ends
// is the slash after it, and more words than that is a sentence, not a name. A path in a link
// (`https://site/home/x`) is not one: a word comes before its slash.
const NAME_WORD = '[^\\\\/\\s:*?"<>|`\'()]+'
const OTHER_HOMES = new RegExp(`(?<![\\w.-])(?:[A-Za-z]:[\\\\/]Users|\\/mnt\\/[A-Za-z]\\/Users|\\/Users|\\/home)[\\\\/]${NAME_WORD}(?: ${NAME_WORD}){0,2}(?=[\\\\/])`, 'gi')

// A secret's name, then its value: quoted (it may hold spaces) or up to the next space. A quote
// that is never closed hides the rest of the line: where the value ends is not known. The name
// before the keyword is kept short, so a long unbroken word is not tried from every letter.
const VALUE = `"[^"\\n]*(?:"|$)|'[^'\\n]*(?:'|$)|\\S+`
const ASSIGNED = new RegExp(`([\\w-]{0,40}(?:key|secret|token|pass(?:word|wd)?|pwd|credentials?)["']?[ \\t]*[:=][ \\t]*)(${VALUE})`, 'gim')
const FLAG = new RegExp(`(--(?:password|token|secret|api-key)[= ])(?:${VALUE})`, 'gim')
const BEARER = /\b(Bearer)\s+\S+/gi
// "Basic" is also a plain word ("Basic setup"): what follows must look like an encoded
// value, four letters or more with a capital, a digit, + / or = after its first letter.
const BASIC = /\b([Bb]asic)\s+(?=\S[A-Za-z0-9+/_-]*[A-Z0-9+/=])[A-Za-z0-9+/_-]{4,}={0,2}/g
const PREFIXED = /(?<![A-Za-z0-9])(?:(?:sk-|sk_(?:live|test)_|rk_|xox[abprs]-|glpat-|AIza|hf_|npm_|gh[pousr]_|github_pat_)[\w-]+|A(?:KIA|SIA)[0-9A-Z]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)/g
// A user may be empty (`redis://:secret@host`) and a password may hold an @ or a / (an access
// key does): it runs to the last @ before a space, and the host follows. That also hides the @
// of a link's own query (`http://host:3000/a?mail=a@b.com`): the safe side. `ssh://git@host`,
// `https://a@b.com` and `mailto:` have no password.
const USER_PASS = /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/?#@:]*:\S*@/gi
// The board's own address carries its key as ?t=; other links carry theirs under these names.
const KEYED = 't|token|access_token|id_token|auth|key|api_key|apikey|secret|sig|signature'
const KEYED_LATER = new RegExp(`&(?:${KEYED})=[^&\\s#]*`, 'gi')
const KEYED_FIRST_MORE = new RegExp(`\\?(?:${KEYED})=[^&\\s#]*&`, 'gi')
const KEYED_FIRST = new RegExp(`\\?(?:${KEYED})=[^&\\s#]*`, 'gi')

// `home` is the person's home folder (`os.homedir()`); on Windows a folder's letters may be
// written in any case.
const redact = (text: string, home: string, isWindows = false): string => {
  const forms = homeForms(home)
  const own = forms.length === 0 ? null : new RegExp(`(?<![\\w.-])(?:${forms.map(escapeRegExp).join('|')})(?![\\w-]|\\.\\w)`, isWindows ? 'gi' : 'g')

  return (own === null ? text : text.replace(own, '~'))
    .replace(OTHER_HOMES, '~')
    .replace(USER_PASS, `$1${MASK}@`)
    .replace(KEYED_LATER, '')
    .replace(KEYED_FIRST_MORE, '?')
    .replace(KEYED_FIRST, '')
    .replace(FLAG, `$1${MASK}`)
    .replace(BEARER, `$1 ${MASK}`)
    .replace(BASIC, `$1 ${MASK}`)
    .replace(ASSIGNED, (assignment, head: string, value: string, at: number, whole: string) => {
      // A bare key/token label can describe a quota or other ordinary work ("key: 100",
      // "token: budget"). Only a number of up to five digits or one plain word stays, and only
      // when the label stands alone ("api.key:", "$key:" are names). A one-time code, a value
      // mixing letters and digits ("hunter2"), a code in capitals, an assignment, a quoted
      // value or a long token is masked.
      const isDescription = /^(?:key|token)[ \t]*:[ \t]*$/i.test(head) && (at === 0 || /\s/.test(whole[at - 1] ?? '')) && /^(?:\d{1,5}|[A-Za-z][a-z]{0,18})$/.test(value)
      return isDescription ? assignment : `${head}${MASK}`
    })
    .replace(PREFIXED, MASK)
}

// A command an agent asks to run, as one line of words for a card (#1798). The line is made first (a run of spaces, tabs and line
// breaks becomes one space; control characters, bidi marks and other white space become a mark, see `approvalWords`) and masked
// after, so a secret split by a tab or two spaces is still one `--flag value`. `redact` runs, then the forms below that a command
// line has and a sentence does not. A list of forms never names every secret: the
// page on the local network never gets this line, and the board script keeps no more of it than the first 2,000 characters.
const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb\u034f\ufe00-\ufe0f\u{E0000}-\u{E007F}]+/gu
const PASS_FLAG = new RegExp(`(--(?:[\\w-]*-)?(?:password|passwd|pwd|pass|token|secret|api-?key|access-?key|private-?key|auth|credentials?|key)(?:[= ]+))(?:${VALUE})`, 'gi')
// curl -u user:pass, --user user:pass, and a proxy's. The short -u also takes its
// argument attached (-uuser:pass); a long flag never does, so only -u may skip the separator.
const USER_FLAG = /((?:^|\s)(?:-u|--user|--proxy-user)(?:[= ]+|(?<=-u)))(?:"[^"]*:[^"]*"|'[^']*:[^']*'|[^\s:]*:\S*)/gi
// sshpass -p X, and an attached -pX with a digit or a capital in it, or six letters or more
// (mysql takes a bare -p as a prompt; -print, -perm and -pi do not match). A quoted span
// after -p is one argument, so the whole span is the value, spaces inside it included, and
// letters attached to its closing quote are the same word. Quotes mark a value the person
// typed on purpose, so a quoted span is always masked; the digit, capital and length
// heuristic is only for an unquoted value, where a short lowercase word is a flag or a
// prompt, not a password. A password may itself start with a dash or an equals sign (-p-Secret1, -p=Secret1); the
// heuristic then reads the letters after them, so -p- and -p=abc stay as written (Greptile on #1805).
const SSHPASS = new RegExp(`(\\bsshpass\\s+(?:-\\S+\\s+)*-p\\s*)(?:${VALUE})`, 'gi')
const SHORT_P = /(?<=\s)(-p)("[^"\n]*(?:"|$)\S*|'[^'\n]*(?:'|$)\S*|[-=]*[^\s=-]\S*)/g
// `approvalWords` turns each run of characters a shell may not split at into a mark while the patterns run: SPLIT_MARK where
// PowerShell splits and a POSIX shell does not (a no-break space, a carriage return, the other kinds of white space), MARK
// where neither does (a zero-width space, a bidi or other control mark). A mark may also stand between a secret's name and
// its value.
const MARK = '\ufffd'
const SPLIT_MARK = '\ufffc'
const ANY_MARK = '[\\ufffc\\ufffd]'
// A secret's value that is not one plain quoted span is masked to the end of the line (#1805's round cap): two spans side by
// side, a span with an escape in it or a word right after it, a quote inside an unquoted word, an unclosed quote, or an escape
// (a backslash, or PowerShell's backtick) right before a space, which joins the next word to the secret. A pattern cannot tell
// where a shell argument like that ends, so the card gives up the rest of the command instead. After a flag the quote or the
// escaped space must be in its value's word; after `key:` or `password=` any later quote counts, since such a pair often sits
// inside a quoted header or JSON, and an escaped space counts in the value's word. So does a mark in the value's word: one
// shell keeps it in the word and another may split there, so where the secret ends is not known either (#1805).
// The words after the secret could be kept by reading one shell argument whole (#2055).
const PLAIN_SPAN = `(?:"[^"\\\\\`\\n]*"|'[^'\\\\\\n]*')(?:\\s|$)`
const SEPARATOR = `(?:[= ]|${ANY_MARK})+`
const FLAG_START = `--(?:[\\w-]*-)?(?:password|passwd|pwd|pass|token|secret|api-?key|access-?key|private-?key|auth|credentials?|key)${SEPARATOR}|(?:^|(?<=\\s|${ANY_MARK}))(?:-u|--user|--proxy-user)(?:${SEPARATOR}|(?<=-u))|\\bsshpass(?:\\s|${ANY_MARK})+(?:-[^\\s\\ufffc\\ufffd]+(?:\\s|${ANY_MARK})+)*-p(?:\\s|${ANY_MARK})*|(?<=\\s|${ANY_MARK})-p`
const KEY_START = `[\\w-]{0,40}(?:key|secret|token|pass(?:word|wd)?|pwd|credentials?)["']?(?:[ \\t]|${ANY_MARK})*[:=](?:[ \\t]|${ANY_MARK})*`
// One word's characters up to its end: anything but white space, a quote or an escape, or an escape that is not before a space.
const WORD_PART = `(?:[^\\s"'\\\\\`]|[\\\\\`](?!\\s))*`
const ESCAPED_SPACE = `[\\\\\`]\\s`
const UNCLEAR_SECRET = new RegExp(`(${FLAG_START})(?!${PLAIN_SPAN})(?=${WORD_PART}(?:["']|${ESCAPED_SPACE}|${ANY_MARK})).*$|(${KEY_START})(?!${PLAIN_SPAN})(?=.*["']|${WORD_PART}(?:${ESCAPED_SPACE}|${ANY_MARK})).*$`, 'i')

// A link's user and password (`scheme://user:password@host`) run, as curl reads a link, to the last @ before its first `/`,
// `?` or `#`. In one quoted span the password may hold a space, where `redact` stops: QUOTED_LINK masks it up to the last @
// before the span's closing quote. Where the part after `://` holds a colon, and a quote, an escape, white space or a mark
// before an @, a shell may join or split the link in ways a pattern cannot follow (quoted pieces side by side, an escaped
// quote, a word after a closing quote), so the card gives up the rest of the line from `://` on (UNCLEAR_LINK), as for a
// secret above. It reads `://` alone, so a scheme of any length counts, and each lookahead reads the part once.
const LINK = '\\b[a-z][a-z0-9+.-]{0,30}:\\/\\/'
const IN_SPAN = '(?:(?!\\1)[^\\n])'
const QUOTED_LINK = new RegExp(`(["'])(${IN_SPAN}*?${LINK}(?:(?!\\1)[^/?#@:\\n])*:)${IN_SPAN}*@`, 'gi')
const UNCLEAR_LINK = new RegExp(`(:\\/\\/)(?=[^/?#:\\n]*:)(?=[^/?#\\n"'\\\\\`\\s\\ufffc\\ufffd]*["'\\\\\`\\s\\ufffc\\ufffd][^/?#\\n]*@).*$`)

const maskCommand = (line: string, home: string, isWindows: boolean): string =>
  redact(line.replace(UNCLEAR_SECRET, (_whole, flag: string | undefined, key: string | undefined) => `${flag ?? key ?? ''}${MASK}`)
    .replace(QUOTED_LINK, `$1$2${MASK}@`)
    .replace(UNCLEAR_LINK, `$1${MASK}`), home, isWindows)
    .replace(PASS_FLAG, `$1${MASK}`)
    .replace(USER_FLAG, `$1${MASK}`)
    .replace(SSHPASS, `$1${MASK}`)
    .replace(SHORT_P, (whole, flag: string, value: string) => value.startsWith('"') || value.startsWith("'") || /[A-Z0-9]/.test(value) || value.replace(/^[-=]+/, '').length >= 6 ? `${flag}${MASK}` : whole)

// A POSIX shell splits a command at a space, a tab or a line break, and nowhere else. PowerShell also splits at a no-break
// space, a carriage return, a form feed and the other kinds of white space, but not at a zero-width space or a control mark.
// So the patterns run on each shell's reading: first with every mark inside its word, then with each SPLIT_MARK as a space,
// then once more with every mark left as a space, which is how the card shows it. Each run only masks more, and a secret that
// holds a mark is masked whole, or to the end of the line (#1805). A word of marks alone (the carriage return of a Windows line
// break) is white space; a mark character already in the command counts as a MARK.
const PS_SPACES = /[\r\v\f\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/g
const SPLIT_MARKS = /\ufffc+/g
const ANY_MARKS = /[\ufffc\ufffd]+/g
const asSpaces = (line: string, marks: RegExp): string => line.replace(marks, ' ').replace(/ +/g, ' ').trim()

const approvalWords = (text: string, home: string, isWindows: boolean, max: number): string => {
  const line = text.replace(/[\ufffc\ufffd]/g, MARK).replace(/[\t\n]+/g, ' ').replace(PS_SPACES, SPLIT_MARK).replace(CONTROLS, MARK)
    .replace(/[^\S ]+/g, MARK).replace(/(?<=^| )[\ufffc\ufffd]+(?= |$)/g, '').replace(/ +/g, ' ').trim().slice(0, 20000)
  const posix = maskCommand(line, home, isWindows)
  const power = posix.includes(SPLIT_MARK) ? maskCommand(asSpaces(posix, SPLIT_MARKS), home, isWindows) : posix
  const shown = power.includes(MARK) ? maskCommand(asSpaces(power, ANY_MARKS), home, isWindows) : power

  // The cut to `max` comes last, so a secret is never half cut into a shape the patterns no longer know.
  return shown.slice(0, max)
}

return { homeForms, redact, CONTROLS, approvalWords }
}

export const { homeForms, redact, CONTROLS, approvalWords } = redactionKit()
