# Changelog

What changed for the person using Agent Board, one line per change, newest version first. How a change was built and tested is in its pull request. Entries up to 0.24.0 were shortened to this form on 2026-11-02; their full text is in `git show ddbef2a:CHANGELOG.md`.

## 0.26.0 — 2026-12-16

Not working in this pre-release (copy your answer from the board and paste it into the app instead):

- The Claude desktop app's Code tab (#1842, #286): an answer sent from the board is refused, the card says "Not delivered", and the session gets nothing, so use Copy message and paste it into the tab. The board pane does not show there either; the plugin's board tool opens the board page in a browser window. A question from another session can show on the task that reported it, and a question asked in the app's own box does not show on the board (#2502, #2506).
- The Antigravity desktop app (#1838): an answer sent from the board shows "Queued · at its next turn", but the next turn did not receive it, so type or paste your answer into the app's window.
- The Codex desktop app (#1840): an answer sent from the board while the app was open failed in a live run on this version, and the card says the answer is sent once the app is fully quit (not tested live), so while the app is open, paste your answer into the thread. If an answer to it fails, the message stays Unsure and holds back the next one: take it back on the board and paste it into the thread (#2501).
- The Antigravity CLI (agy): its first report can fail with a permission error for the board's script in your home folder, and each report then waits at agy's "Run this command?" prompt, so a card shows only after you press Run (#2549).
- A setup install updated through the Claude Code plugin (#2488): setup's hook worker stays on 0.25.1, so Delivered can mean the answer is not yet written to the agent. Run `npx @wenyuchiou/agent-board@next setup --update` to update it; opening the board with `npx @wenyuchiou/agent-board@next` alone does not.
- A Claude Code CLI session whose answered card is hidden has no row with Send while it sits open and idle, so type your next message in its terminal (#2504).
- An Antigravity turn summary that quotes its own `[?]` step can add that step as a new question on the board (#2498).
- Opening the board from Claude Code and then from Codex, or the other way round, can restart it: the page you had open says the board moved to a newer tab and stops updating, so use the newer tab (#2545).
- A Codex CLI turn that only opens the board can show as a task titled from the board's own setup text, waiting for an answer Codex never asked for, and then read Ended while Codex is still open (#2546).
- A Claude Code CLI task can stay In progress after its turn ends when a Bash step in it waited for approval (#2547).
- Archiving a finished task while its Claude Code session is still open can bring it back on that session's next report; archiving it again adds a second archive entry (#2548).
- After a Claude Code CLI terminal closes, its card can read Paste needed instead of saying the window may be closed (#2550).
- A Codex CLI session that has stopped, or whose row is Done, has no Send on the board, so type your message in its terminal (#318).
- Archive now on a Done section can also take an open task whose session has stopped, without saying so first: 復原 (Undo) brings it back within 8 seconds, and after that it is in the month's archive file (#2539).

- A board answer reaches a Codex CLI session that Codex's background service ended, by resuming it in the background (#2131).

- The board page loads a task's whole notes only when they open, and answers in about a quarter of the time on a very large board (#2202).

- The board page's first answer is 200 KB or less on a very large board; folded shelves load their rows when you open them (#2333).

- The Needs you and In progress tabs, the sidebar and the rows show one set of four coloured status marks, each its own shape (#2278).

- The Needs you rows show their answer buttons whole at 1280 px (#2319).

- Needs you rows keep the project readable, and an opened card shows every choice (#2328).

- A press that a stuck lock refused shows its note even when the lock clears before the next read (#2330).

- An answer reads Answered only after a report the board can trust, not one stamped ahead of the board's clock (#2331).

- A Claude card offers Send again when its turn ended uncertain (#2340).

- A second Send with the same words after an earlier one settled goes out as a new message (#2344).

- An answered Codex or Cursor question stays gone after its entries leave the progress file (#2341).

- One Codex app question shows as one card, not two (#2429).

- A message from another agent reaches the receiving agent with a neutral note, not the instruction to treat it as a reply you typed (#2338).

- A handoff note is not delivered a second time when a conversation's winning entry changes (#2339).

- A Codex session's Stop keeps its answer receipt when the board's progress file is busy at that moment (#2324).

- The board page keeps answering when another program holds a question file's lock (#2343).

- With a stuck lock, the terminal board waits once per run, not on every key (#2299).

- The terminal board's summary line shows each key hint once and fits the width (#2323).

- A write that meets the lock of a program that just ended says to try again in 30 seconds, and doctor reports that lock instead of OK (#2335).

- Doctor says each problem in plain words and names the command to run (#2388).

- Doctor reports a failed receiver mailbox call and a failed host lookup instead of OK (#2395).

- Doctor reads a timed-out wait, hold or hand-over hook as a message that may not have arrived (#2398).

- An option before the command, as in --lang zh-CN doctor, runs the command (#2321).

- An unchanged Codex install skips the trust step again, and setup starts no program before your yes (#2230).

- Settings shows Codex hooks that still wait for your approval as waiting, not On the board (#2438).

- A missing Codex is said once in one short line, and setup --apply says what it is doing before a slow step (#2336).

- Setup's update writes that Windows refuses for a moment are retried and land (#2337).

- Remove says the direct command stops working in every terminal and names the moved-aside locks; an update names the AIs whose files it changed (#2332).

- Remove's closing text and the reply after a plugin update are shorter (#2369).

- A host folder under a data folder outside this home keeps its notice and is not updated without asking (#2357).

- /progress connect remove also stops the board page its board script served (#2410).

- The plugin remove's page stop ignores your NODE_OPTIONS preloads, so it stops the page and loads no file from the temp folder (#2421).

- A board page starting during /progress connect remove stops itself instead of running on without its board script (#2422).

- agent-board --stop on a running board of an older build says it stopped (#2437).

- After a plugin update, Codex and Antigravity open the current board, not setup's older copy beside it (#2440).

- An answer still queued when its task finishes reads Not delivered on the Done row, on the page, the terminal board and in --json (#2441).

- The board's window title no longer shows its one-use code (#2277).

- A headless agy -p run that ends on a question returns within the 30 s hold, not after hours (#2352).

- A codex exec run with no parent session shows on the board's Background runs line (#2279).

- A Hermes whose busy flag cannot be read takes no board message (#2425).

- A question you wrote by hand leaves Needs you once a later step in its task is under way, done or handed over, or once the step itself was rewritten; it stays answerable under Earlier (#2292).

- Needs you shows only current asks: the last 5 days, at most 5 cards, newest first (#2274).

- An idle board page no longer reads every board file each time it checks for changes (#1977).

- Archiving and sweeping the board now remove question files that are no longer needed, without losing an open question (#2204).

- The board's Edge window no longer offers to translate the page (#2276).

- A lock a crash left behind shows one banner with a Repair button that moves it aside (#2262).

- Agent Board starts its helper programs (browser, file opener, clipboard and mv) by their full path (#2229).

- When a Codex app turn loses its connection to the board, every surface shows it, not only the page (#2268).

- Terminal setup and remove print one line per AI, ask once, and say the result in a few lines (#2248).

- With --chat, an unrecognized command word that is a path outside your home folder is no longer printed in full (#2249).

- The board page opens on the questions waiting for you, with All and Working one press away (#2254).

- A message to an Antigravity app conversation that began before the board made its messages folder now reaches it 10 s after its turn ends (#2261).

- Agent-board doctor --fix moves aside what a crash left behind, nothing deleted (#2245).

- Agent-board doctor checks every installed agent in one run and changes no file (#2238).

- A restarted page writes its questions at once when the page holding their lock is gone (#2252).

- A superseded board tab closes itself, a page back from sleep keeps its board, and a run that cannot read its script keeps the running board (#2236).

- An update of the board's own files asks nothing, and its question fits in six lines (#2242).

- The board command's update and its notice come from one plan, for every agent and home its records name (#2186).

- The page, the terminal board, the Claude pane and --json show one status for a message (#2199).

- An open row's step bar stays inside the row however many steps were cancelled (#2226).

- A run brings the open board window forward on Windows instead of opening another, and says Opening first on a terminal (#2210).

- Setup starts no program before the yes, then only the Codex the person approved, from the data folder (#2208).

- The terminal board and the pane keep the same caps as the page (#2207).

- The board page uses four text sizes, quiet section headings, one matching count and no storage notices (#2194).

- A launcher stopped after a browser could have started no longer opens a second window (#2189).

- A hand-kept task shows under its AI even when no running session matches it (#2184).

- An update finds every host's folder from the install record, Codex and Grok included (#2001).

- The 10 s idle wait before a board message wakes an Antigravity conversation runs on the board's own clock, so a change of the computer's clock neither delays nor hurries it (#2166).

- Finished tasks move to Done, and each Done row has Archive and Confirm done (#2178).

- The Antigravity CLI keeps its turn open while a board runs, so an answer sent later reaches the session with nothing typed (#2139).

- A slow file read no longer stops the board page from seeing changes for good (#2176).

- A damaged saved message record is reported as damaged, at board start and on a mailbox call (#2138).

- The board page no longer wakes itself with the files it saves while reading (#2162).

- A Grok session's turn-end hold waits longer for a slow board to answer, so a queued answer is handed over at that turn end (#2117).

- A working Antigravity CLI session offers Send, and the message reaches it at its next turn (#2158).

- A lock file a crash left unreadable is recovered once it is old instead of blocking every write (#2135).

- If Windows briefly refuses a file the page needs at start, the page tries again instead of exiting (#2130).

- A board answer reaches a session in the Claude desktop app's Code tab, which the board lists as Desktop Code (#1879).

- A board answer reaches an idle Hermes classic CLI session through the board's plugin (#2057).

- The Codex connect record stays under its home limit, keeps an unreadable home, and follows a hand-edited hooks.json (#2123).

- A summed-up question's buttons answer only that question (#2126).

- When an Antigravity CLI turn-end hold ends early, the board keeps watching it, so the page still wakes when it ends (#2122).

- The Claude pane shows what became of the last message the board sent a session (#2079).

- One question shows as one card for Codex and Cursor (#2097).

- A queued message reaches a Codex session at its next turn start (#2114).

- A conversation that started before the board existed can take board messages once its first turn ends (#2112).

- Reading the process list no longer fails when a helper program is slow to start (#2113).

- A wake-up that never reached Antigravity no longer delays the next message's wake-up (#2108).

- A Claude desktop Code-tab turn that ends on a question shows its card (#2109).

- The hook records a failure to hand a message to the agent, so the message no longer reads Unsure with no trace (#2111).

- A carried question never offers the answered question's buttons after an options update (#2107).

- Under each project the 5 most recent blocks show and the rest fold under +N more (#2092).

- A queued message outlives a lapsed mailbox and is handed over when the same session comes back (#2091).

- The terminal board and --chat show Unsure once when a session's connection to the board drops (#2085).

- Answer buttons guessed from a question's words appear only for that exact question, on every surface (#2022).

- Antigravity CLI: once you stop the turn or send your own text, the board stops holding the turn and sends nothing (#2081).

- The Antigravity CLI card says Send works now while the CLI holds its turn open for a board answer (#2078).

- A board answer to an older question no longer settles the question a task was rewritten to (#2080).

- A Codex approval card names the command and its description (#1805).

- A Grok turn that ends on a question stays open until you answer on the board, and only the window that started it takes the answer (#2059).

- Each card's line on how an answer arrives names no AI and is one short sentence (#2051).

- A question card keeps its answers after a board message, and Needs you says how many are queued (#1920).

- A new Grok or Hermes session is filed under its project folder (#2052).

- A board answer reaches a Codex CLI session whose terminal window closed, by a background resume (#2054).

- An OpenClaw session that stops on a question shows that question on its card (#2048).

- A Codex older than 0.169.0, or naming no version, is told on its card, in doctor and in setup to update to 0.169.0 (#2043).

- A board answer that Claude acknowledges settles only the question it answers, and the message asks Claude to act on it (#2023).

- Agent Board can send a message from the command line with --send, and the terminal board and --chat show its status (#1776).

- A Codex card says why a message is waiting, on its route line and beside Queued (#2016).

- A message shows Delivered only after it was written to the agent (#2013).

- A turn that ran one PowerShell command is tracked on the board (#2020).

- A question kept only for review can be resolved from the pane, keeping its copy (#1960).

- When Codex holds a message back, it says why, and the board shows the reason on the connection (#1999).

- The Older line counts only unanswered questions and no longer calls answered chats stopped (#1901).

- On Windows a board message reaches Codex sooner, because one PowerShell stays open for the process-list read (#1998).

- When the prompt checker cannot run, only a prompt's details are saved, never its words (#2002).

- Setup names the Codex trust step only when it is needed, and never promises it when Codex is not installed (#1806).

- Undo puts back the last Archive or Confirm done, and refuses when the block changed since (#1976).

- A board started before an update hands out no message and says to restart the board (#2000).

- A Codex window whose prompt names a server command still counts as a window (#1990).

- The Codex quick route is no longer held up for 5 s when Codex does not answer a configuration read (#1991).

- An "A or B?" question whose first amount holds a comma offers no button that drops part of it (#1978).

- The Claude Code approval hook gives up on the board inside its 45 s limit, so Claude Code's own prompt never cuts it off (#1988).

- A DeepSeek session that works longer than the lease gets a board message once at its next idle, never Unsure (#1968).

- Remove's preview counts files only, lists every board file it keeps, and prints remove once (#1994).

- The terminal board opens over SSH when only an agent's config-folder variable is set (#1946).

- Setup's preview lists the Antigravity helper program and asks before anything is called done (#1973).

- The board shows one row per conversation and lists finished blocks under Done (#1944).

- A turn that began before the board handed over a message no longer takes the next turn's confirmation (#1965).

- A sent draft no longer erases newer words typed in the other box of the same card (#1985).

- A hand-kept task whose session id matches blocks of two different AIs shows under no AI (#1984).

- A finished block leaves waiting and is shown as Done, not Stopped (#1864).

- In the Claude pane, ticking a step no longer ticks another identical step (#1979).

- A board that is busy for a moment while polled no longer stops itself as idle (#1967).

- The board command and plugin print a one-use link, never the page's token (#1955).

- Reading a session's closing question is limited to that session's own folder (#1947).

- An inline "A or B?" question about amounts offers the amounts, not the question's words (#1935).

- Waiting cards show how answers arrive, open in the wide rail, and keep narrow working rows in view (#1948).

- An ended session's question archives its task from Older, and only a live session's question says Still running (#1954).

- A board message to an idle Antigravity app conversation goes in at once while the Antigravity helper is on (#1952).

- The board page opens through one-use links (#1951).

- A late unclear confirmation no longer keeps an OpenCode session waiting another 30 minutes after a message shown as sent, not confirmed (#1949).

- An empty board says how to connect the first agent (#1929).

- Setup, --help and remove keep the language a person chose (#1945).

- A Codex terminal session on the background service gets a board message within a moment while a Codex window is open (#1894).

- Version 0.25.1 can still read the board's messages after an answer was sent to a Codex background session (#1943).

- The first line shows what needs you, what runs, and whether the page is current (#1937).

- Long row summaries are cut short, stray gaps are gone, and the page's controls are icons (#1930).

- The status line follows live steps, and a narrow terminal shows a compact status panel (#1923).

- A confirmation that came late, after a dropped connection or a busy board, is still delivered (#1909).

- A second copy of the same release reuses the board that is already running (#1899), except when the Claude Code plugin's copy and setup's copy open it in turn (#2545).

- A hand-kept task shows under the AI named in its session line (#1902).

- The page uses a pale paper-colored palette, shows each AI by icon only, and marks CLI and App (#1895).

- A typed answer is kept when the AI it goes to reconnects (#1900).

- A board reply to a waiting Antigravity CLI session reaches it when its turn ends (#1882).

- The update's list of files it asks about no longer names files from the unshipped 0.25.1 (#1891).

- A board start waits for an address file that another start is still writing, instead of failing on the empty file (#1889).

- A working Codex CLI card sends at its step end, with the live run that shows it (#1887).

- Codex receives one queued message at the end of a step, and its confirmation is read at the next step end (#1885).

- The Chinese page says 詳情, AI, CLI and App, and Simplified Chinese says 已发送 (#1883).

- A press says when it is trying again or cannot reach the board, and an open page shows Unsure at 20 s (#1881).

- In Needs you, questions that wait on someone else fold away and old ones move to Earlier (#1876; #2274 later set the order and the age limit).

- The page shows the same one status line as the terminal board, --print and --json (#1877).

- The sidebar has a search box and filters by AI, project and interface (#1873).

- Folded items take two lines, and item text is at most 14 px (#1871).

- One status line for a message on the terminal board, --print and --json (#1874).

- The page has one work column with a detail panel at the side (#1863).

- Each question has one open answer, and a message the agent did not accept is never handed out again (#1872).

- A retried send keeps one message across a lost answer and a reconnect (#1869).

- A message handed out before a board start, or accepted once, is never handed out again (#1867).

- The 你的待辦 group is gone: hand-kept steps show under their AI (#1858).

- Storage-size notices left the first screen (#1855); #2194 later removed them from the page.

- A Codex card without a process record waits 30 minutes before it shows may-be-closed (#1862).

- #number references in card text, notes and steps stay whole (#1861).

- The sidebar footer sits flush with the bottom of the window (#1854).

- A hidden question keeps its Show again when the board redraws before the hide answers (#1857).

- Answered, hide ends in a result or a reason instead of staying at Working… (#1852).

- The board command's update check accepts board view options that take a value, and a declined update prints its notice once (#1809).

- A background Codex run that failed after it started is no longer reported as not started (#1811).

- A board answer reaches an idle OpenClaw chat session as a background turn (#2042).

- The Done archive icon archives only the rows it shows, Undo puts them back, and an auto block is never split; a selection too large to archive at once says so and archives nothing (#2534).

- An idle board page server no longer keeps a core busy, and a board read no longer rereads every question file (#2532). Its limits: with no page open, a report that replaces a finished task in the seconds before a newly started board first reads it, or within 12 s after a read that could not save (#2537), keeps that task out of the journal; once a page stops polling, the board looks for changes half a second later than the page would have.

- After a plugin update over setup 0.25.1, a connect also brings setup's own board script to the current build, so Codex and Antigravity open the current board instead of setup's older one; a setup record the connect cannot read is named instead of skipped (#2535).

Maintenance (no change you will notice):

- The CLI parity run for each agent on main is recorded, and its parts 5, 6 and 7 add Claude Code and cursor-agent after sign-in, the desktop apps on the owner's install, and the Code tab and Antigravity app (#2423, #2424, #2428, #2430).
- Tests: Archive now and a row's Archive are checked with the mouse and with Enter (#2326), and one-line row heights are compared within 0.5 px (#2436).
- Tests: three board tests that failed now and then on CI wait on nothing outside their control (#2294), and four slow board and four slow approvals test files run within their Windows CI time lines again (#2405, #2408).
- Tests: the terminal remove tests show why they ended early, pass the whole run to the splitter, and remove a home only after Windows has closed the served board's handles (#2351, #2355, #2358, #2389).
- Tests: the messaging soak's receivers register on a recorded route and its provoked sends hold the target's receiver, and the page server's memory check tells a server that keeps growing after the archive (#2394, #2400, #2404).
- Tests: a one-target apply opens with the singular line in every language, the ended-thread board test reads the whole board, and the capture backoff and first-busy exit assertions are tighter (#2413, #2419, #2354).
- Tests: one life-cycle rehearsal walks setup to removal for setup and plugin installs (#2253).
- Tests: the Windows first-open journey starts the runner's browser once before its timed runs, and the Windows page startup test waits as long as its own steps may take (#2444).
- Tests: five Windows tests no longer fail when a minute turns or the runner is slow, and on CI a first open over its limit prints how long an empty page took (#2461).
- Tests: a Windows socket test accepts a slow netsh start and reads its numbers in any language, and a removal test says what the stop command answered (#2460).
- CI: the Windows board set runs in fifteen parts and the Ubuntu set in four (#2264, #2403).
- The start guard refuses a start call split across two lines (#2342).
- The CHANGELOG fold names a squash merge that has no type before its number (#2073).
- A time record for the question card test on Windows keeps main's time budget check passing (#2062).
- A pull request approval counts only when it names the full commit id (#1983).
- The merge check and the review queue count no bot verdict and no Review: line inside a code block or an HTML comment (#1996).
- The daily review line and the review queue no longer count a bot's or an outsider's approval as a verdict (#1995).
- A GitHub request for changes, or a second verdict line, holds even after an approving comment (#1989).
- A lane's own reviewer may approve a risk-tier pull request once the Codex review bot reviewed the same commit (#1975).
- The review queue prints the milestone's really-free work (#1910).
- The pull request check catches Claude session links and local_ ids, in commit messages too (#1972).
- The test of a Codex claim given back from a busy thread no longer times out on a slow Windows runner (#1932).
- Team stats count review rounds by reviewed commit, and the pull request check warns at rounds 2 and 3 (#1922).
- The Windows parts of the board's upgrade test weigh the same share of the test run (#1925).
- A test runner walks the reply journey across both install shapes (#1856).
- The CI time check fails on missing timings (#1803).
- A Deny reason over 2,000 characters kept whole merged after this release closed, so it is taken out again here and comes in the next release (#2511).

## 0.25.1 — 2026-11-24

- Opening the board in a terminal through an older install runs setup --update first (#1783).

- Connecting or removing the plugin keeps Hermes hooks the board did not write (#1664).

- Setup --update updates a host folder an earlier setup was given, without the flag (#1784).

- A slow hook no longer leaves two queued copies of one event for recovery (#1782).

- Setup --update updates in one line and asks once, only when a hook, loaded file, trust or a new use changed (#1778).

- A reply sent from the board to a Codex desktop app conversation runs once the app is quit (#1771).

- An upgrade that keeps Codex's hook approval names no trust command (#1753).

- For contributors: the Ubuntu board tests run in three parts, so a slower runner keeps each part under its time budget (#1765).

- For contributors: the Windows board tests go to their parts by measured time, and a check fails when they no longer fit (#1763).

- A report that Antigravity's sandbox refuses reaches the board at the conversation's next step (#1760).

- For contributors: the Windows board split weighs new setup test files by their measured times and starts each part from shares measured again (#1758).

- Setup's next steps keep a folder given on the command line and, after repairing one agent, list only that agent's steps; `--agent claude` points to the Claude Code plugin (#1356).

- For contributors: automatic hook recovery test accepts fewer attempts when the deadline runs out first (#1748).

- For contributors: L5 locked-file test accepts a kept next-run event on a slow Windows runner (#1747).

- Copy-only Codex cards say plainly how to get a message to Codex (#1679).

- For contributors: L5 recovery observation waits 5 s for a stalled Windows runner (#1744).

- `--json` run through an older board script exits 1, and the page names that script (#1704).

- Setup keeps the board's Codex hook group where it was, so a person's own later group and its approval stay (#1705).

- An Antigravity `agy -p` question shows a question card, and a run that has ended no longer shows as working (#1736).

- For contributors: every Windows board part runs a share of legacy-connect, so no part holds the whole file and runs over 480 s (#1742).

- For contributors: the board bundle is split into a fourth part, so pull requests that rebuild it build again (#1739).

- A closed Codex window's card leaves Needs you on Linux, and elsewhere says the window may be closed after two quiet minutes (#1731).

- Setup from a Node in another folder keeps the Codex hook commands it wrote (#1730).

- For contributors: Windows board parts start from their measured share of the self-parted tests, so part 1 no longer runs over its 480 s (#1734).

- A message the Codex receiver claimed but never started goes back to the queue instead of reading as no reply confirmed (#1682).

- Setup re-reads each file before removing it (#1680).

- `--hermes-trust` and the Codex hook trust step re-read each file before writing, like the rest of setup (#1692).

- The board page can switch approvals off and says why the hook refused (#1726).

- Setup refuses to edit a file whose bytes are not valid UTF-8 and names it, instead of overwriting the bytes it cannot read (#1725).

- A start that meets an old page still exiting waits for it to go instead of naming that process to end (#1724).

- The Claude Code pane counts an answer queued for the next turn as handled and says it is queued (#1717).

- The /board command stays while setup keeps an older board script the person edited (#1709).

- A .new copy another setup run wrote stops this run as busy, and undoing an edit removes each copy once (#1708).

- For contributors: the Windows board tests run in seven parts, and four slow test files get time budgets from their slowest recent Windows runs (#1715, #1718, #1719).

- A dead page no longer locks the board, and a holder it cannot stop is named with one action (#1671).

- An upgrade keeps a file the person edited and still updates every agent that shares it (#1686).

- An upgrade no longer skips Hermes when config.yaml holds an earlier release's board hooks (#1703).

- Setup no longer skips a Hermes config.yaml whose lists sit at the left edge, as Hermes saves it (#1794).

- An approval card shows its command and buttons at the card's full width (#1701).

- The Claude Code hook sends a command only to a listener it has checked is the board (#1678).

- On Windows, the board server keeps running after the Antigravity command that started it ends (#1683).

- After OpenCode quits, its card stops offering Send and the Agents list stops saying open (#1670).

- A hook event reaches the board page within 2 s: the page waits on one open request the server answers when the board changes, instead of asking every 2 s (#1593).

## 0.25.0 — 2026-11-18

- A board message delivered through a generated hook keeps its question open, and the PowerShell hook no longer searches the module folders on every run (#1334, #836, #1573).

- A forgotten retired page no longer displaces a keyed page, and a stale page poll failure is ignored (#1569).

- For contributors: fail-first reads test titles as pr-check does and runs titles with fixed parts (#1568).

- Refuse a press on a choice drawn from options that have since changed (#1521).

- For contributors: every pull request check reads only the body lines a reader sees (#1567).

- Send to Codex is on by default, and --no-codex-send turns it off (#1517).

- For contributors: the Codex test stand-in skips an unfinished last log line and accepts a list poll before a turn starts (#1566).

- Confirm an approval is still waiting before interrupting outside a thread (#1562).

- For contributors: preflight and the pull request check test added lines against the code rules (#1551).

- Explain how to reconnect a resumed conversation (#1510).

- For contributors: a risk-tier pull request on a case surface starts with a tests-only commit, preflight maps touched paths to journeys, and a later review round resumes its reviewer (#1549).

- For contributors: a pull request over its tier's size limit fails unless the body says why it cannot be split (#1548).

- For contributors: a case table's tests must exist and fail without the change (#1522).

- For contributors: a pull request names its tier, and a change to a listed risk path is risk tier (#1533).

- Wait for active delivery or interrupt approval wait on page close (#1534).

- Clear Codex sending state when delivery turn ends uncertain (#1493).

- An idle Codex card says its message starts within about a minute, not right away (#1509).

- The board reads a replaced inbox or question folder again instead of showing the old message (#1508).

- Send to Codex starts a turn only while a person's Codex has the thread open (#1496).

- A damaged or unreadable mailbox claim is a store error, not deferred (#1499).

- An agent's own list of choices shows as buttons on every surface, and a list the board refuses shows none (#1462).

- Avoid archive capture drain timeout on busy Windows runs (#1497).

- An idle OpenCode session wakes on a board message and takes it at session.idle when busy (#1366).

- Surface unreadable message store errors instead of reporting deferred (#1472).

- OpenClaw's gateway loads the board's plugin at start: its manifest asks for it (#1494).

- Notify open tabs on server replacement and avoid claim uncertain flicker (#1485).

- Setup can write a sidecar, on the person's yes, that lets the board wake an idle Antigravity conversation (#1481).

- Held press on a lost-result button survives a lost-results rebuild (#1482).

- Verify Windows XDG_RUNTIME_DIR ACLs and retire replaced page secrets (#1436).

- Keep closed clips and step folds closed across redraws (#1466).

- Shared row-state derivation and unsure-with-age row (#1406).

- Send to Codex starts an idle Codex CLI session's turn from the page, behind --codex-send (#1306).

- Name Antigravity rows by conversation title with start-time disambiguation (#1446).

- A press held while the board redraws is no longer lost (#1470).

- For contributors: the merge check's tests get their own Windows time budget, 90 s (#1465).

- A late take changes nothing, a reopened session gets its message, and a plain answer stops the retry timer (#1455).

- An open step fold stays open when the board redraws (#1412).

- Start the prompt classifier before the PowerShell reporter's first cmdlet (#1441).

- A take the board defers is asked again, and a failed accept says so (#1442).

- A board message reaches an idle Antigravity CLI (agy TUI) session or a desktop app conversation at its next turn, and the page offers Queue for them (#1386).

- On Windows the board opens docked on the right quarter of the screen and comes back where you last put it (#1299).

- Offer Copy and stop waiting when a mailbox surface changes (#1423).

- Add shared background-resume helper within owner limits (#1417).

- Give queued, handed-over and failed receipts distinct colours and plain next-turn wording (#1414).

- A Codex hook mailbox is the CLI only when its session file says so (#1383).

- For contributors: preflight leaves a test file too large to run whole to CI and says it was not run (#1392).

- Open --serve in the app window like the plain command (#1398).

- Show one honest message line after Send on a card (#1397).

- Setup no longer offers Gemini CLI; Antigravity CLI is Google's CLI (#1382).

- Quote a file name in every language, and say a failed read cannot be read (#1389).

- Explain invalid and busy --port values (#1393).

- Keep a single hide control and a single Show again button (#1391).

- For contributors: a bot's approval does not count as a review (#1395).

- Show Copy instead of send arrow on choice button when agent cannot receive (#1388).

- Answer --version and reject unknown flags on the board script (#1387).

- Open the sidebar as a drawer below 560 px (#1385).

- An idle Codex CLI session's card offers Queue for its next turn, recorded live (#1381).

- A queued answer counts as handled on the page and the CLI, and a settings file that is a link or not a plain file is never written through (#1339).

- Allow once, Deny and Deny and say why on the board for Claude Code's permission prompts (#1368).

- One honest send line per card; Send only on recorded routes (#1354).

- A watcher whose folder is removed stops, so the DeepSeek host and the board are not kept busy (#1369).

- Remove no longer says the direct command stops working when a skipped agent keeps the board script (#1350).

- The README commands use the npx launcher and say the direct command stops working after remove (#1291).

- A pasted Claude report names the reserved agent in its refusal (#1083).

- Rebuild the board bundle on main after #1229, so the 0.24.3 fingerprints are recognized again (#1329).

- Show new questions within the three-second update budget (#1229).

- For contributors: the README may show one real screenshot of the board's page per language (#1307).

- A board message to Antigravity reads Replied: the turn-end hook reads the model's ACK in its answer (#1416, #1601).

- For contributors: the delivery state table covers combined flag shapes and their cells (#1623).

- For contributors: pr-check decodes safe HTML entities in split reasons without letting hidden text through (#1617).

- For contributors: the pr-check rerun reports early failures and checks timed-out reruns again (#1616).

- For contributors: pr-check ignores Review: approvals from outside the team (#1615).

- On Windows the docked open reads the screens without compiling C#, so it no longer waits for csc.exe (#1614).

- On a big board the pane uses less processor time while idle: its 2-second check no longer lists the whole board folder (#422, #1619).

- Setup stops instead of writing over a file someone edits while it runs, on a standalone install too (#1488, #1594).

- For contributors: the code rules are read in file context and catch other test extensions, .only aliases and fake board-script files (#1605).

- On Windows the sh reporter runs its PowerShell copy from a file, so a longer reporter still writes its prompt receipt (#1592).

- For contributors: the nested test run on Windows keeps the account's Playwright browsers (#1471, #1590).

- The away line counts the time until you came back, not until the next refresh (#1576).

- For contributors: an outside small docs fix needs a Tier line like any other pull request (#1585).

- For contributors: prompt-hooks.test.mjs gets a 130 s time budget on Windows, so a slow runner alone no longer fails a pull request (#1603, #1604).

- For contributors: stand-in pages use a pid no process can have (#1571).

- OpenCode's card sends a board message instead of offering Copy: at once when OpenCode is idle, and when its step ends when it is busy (#1591, #1599).

- When an agent cannot reach the board because the connection was refused or cut, it reports that error instead of "mailbox deferred", and a DeepSeek turn asks the board again within five seconds (#1631, #1633).

- A choice list with an empty entry offers nothing, a refused list stays refused on the inbox card, and each choice shows as sent (#1634).

- Send to Codex waits about 10 minutes, not 1, before it starts a message on an idle thread, so a thread nobody has open gets nothing (#1608).

## 0.24.3 — 2026-11-10

- **Tests / native hooks** · Failed Antigravity native-context checks name fixed hook-error codes and their exit status, while reading hook logs only on failure and keeping commands and log text private. Failed setup checks now also distinguish launch errors, deadlines and signals with bounded status, code and timing fields. The missing-context flake remains under investigation (#683).

- **Page / Current waiting list** · The empty Needs you message now names the current list, including when filtering by agent. It no longer suggests there are no unanswered questions elsewhere, while older-question counts and navigation remain available in all three languages (#522).

- **Questions / Complete choices** · A two-option question keeps both answers even when either answer is longer than 24 characters, so it is offered as a choice instead of Yes/No. Explicit metadata and independent note instructions still take precedence (#247).

- **Remote reporters / Report clocks** · The Python importer refuses live reports over three days old, including reports without a state, and rejects future UTC seconds before writing anything. Rapid updates and retirement retain their order within the current second; clock refusals use the system language. Old done and ended reports still merge as history (#220).

- A question that asks you to choose from the list it ends on, such as `Which should I do first?` over the options, reaches Needs you; a bare `Which one?` or a heading over a list does not. A reply that only quotes an earlier question no longer makes a false card, and an inch mark, as in `Should I use a 12" shelf?`, no longer hides the question it is in (#1248, #1282). A stray quote that pairs with a later quotation still can (#1290).

- The board's page and terminal board refuse to save the language or the progress bar style over a progress-settings.json that is a link or not a regular file (#1264). The plugin's `/progress style` does not check this yet (#1276).

- Over SSH, when your profile sets an agent's config folder such as `HERMES_HOME` or `OPENCODE_CONFIG_DIR`, plain `agent-board` opens the page and prints an `ssh -L` command for it, with the server address and SSH port that SSH reports (`-p <port>` when not 22) (#1283, #1293). It still opens the page there, not the terminal board (#1283). Behind NAT that address can be one your computer cannot reach (#1298), and a page on port 80 needs a local port of 1024 or higher (#1294).

- `agent-board --serve` exits with status 1 when it could not start the page (#1292, #1293).

- The Settings panel's Agents heading is in Traditional and Simplified Chinese too (#1269, #1279).

- Setup says `1 setup file`, not `1 setup files`, when it creates, updates or removes one file (#1270, #1284).

- The Corner Light logo and the Agent•Board name, with the board's status in the light (#1263).

- Removing several agents keeps the shared board when one is skipped for a conflict (#1260).

- A page or terminal press survives the board dating an earlier step (#1254).

- Close the board is a red power sign and the GitHub link is its mark (#1253).

- Apply says created for new files, a repeat preview repeats no first-time steps, and --no-open is documented (#1250).

- Refuse a checkbox after its drawn lines move (#1212).

- For contributors: the pull request check stops a merge that has no qualifying approval (#1247).

- Use installed-plugin evidence in setup and next steps (#1213).

- Retry transient locks during PowerShell scratch inbox sweep (#1239).

- Settings lists every agent with Set up and Remove, so connecting one needs no terminal (#1173).

- A report reply is both step counts or OK, also when a count is missing (#1238).

- The page no longer goes back to the port it used last: each start takes a port from the system, as 0.24.2 does, unless `--port` names one (#1234). This undoes the fixed port of #1177, which was never released.

- Preview and remove all touched agents in one run (#1236).

- A report's tool reply carries only the step counts, never the session or file (#1232).

- On Windows the board's server and browser no longer hold the caller's pipes, so a Cursor turn ends while the page stays open (#1166).

- Keep your hooks when setting up or removing Agent Board (#1199).

- Locate the installed board in the next command (#1211).

- Keep accepted answers out of Needs you after disconnect (#1215).

- Report valid steps in the host workspace (#1195).

- Keep the task name when naming returns a short refusal (#1196).

- Keep newer activity when an old idle lookup finishes (#1191).

- Preserve checked placeholder for done lifecycle sessions (#1227).

- Make browser-open failures visible and preserve the manual link (#1217).

- Keep chat replies open until the agent reports (#1187).

- A board answer waits when the session starts a turn during take (#1216).

- Show when a language flag overrides the saved selection (#1214).

- Keep a waiting session out of Working now after hiding its question (#1210).

- Retain follow-up questions from Claude board replies without a Task list (#1189).

- Keep completed work and accept synthetic screenshot attachments (#1184).

- Another account's orphan handover folder no longer stops the checks (#1176).

- A reply typed in the agent's own chat moves its question out of Needs you, to You replied (#1182).

- Hiding a question moves its waiting session to Working now (#1174).

- One Settings button on the board's page with Language, Look and Notifications (#1169).

- On Windows, say to start cursor-agent from PowerShell, since from Git Bash none of its hooks run (#1172).

- A card's button still works after a block above it grows; the soak's hook-load check finds mailbox sessions (#1171).

- One setup command and one yes set up every agent, Codex approval and the Claude Code plugin included (#1165).

- A working Codex or local agent row matches its state (#1167).

- Hermes Agent's own todo list reaches the board as plan steps, with no model call (#1168).

- Reclaim stale progress locks whose pid was reused (#1149).

- Close the board shows its name beside the X (#1157).

- The preview lists shared files once, says "would create", gives npx commands and one new-session step (#1152).

- Every agent gets the question rule; plan steps written another way still reach the board (#1153).

- Grok's plan steps reach the board when the folder has another Grok session (#1156).

- A late ACK never reads as failed; one ACK rule for every receiver (#1154).

- Bare 或, lead-ins, particles and yes/no endings give the buttons a person expects (#1151).

- A filter says how many questions wait elsewhere; hand-kept tasks show no Unknown time; --lan says the link is unencrypted (#1144, #1145, #1146) (#1150).

- DeepSeek Harness receives board answers directly, with no Copy (#1148).

- A tool approval that waits behind another question reaches Needs you once that question is answered (#1134).

- A reply that ends on a question shows its card even after the AI reported its steps done (#1133).

- Wait while another start secures a new message folder (#1127).

- Setup installs Hermes's four shell hooks, so its steps and questions reach the board (#1126).

- DeepSeek opens and reports to the board through its own agent_board tool (#1128).

- The footer keeps only what people use, and Close is an icon (#1123).

- A kept question keeps its answer's receipt, a refusal never names a task, and a question after a link in Chinese text is read (#1124).

- OpenClaw and Cursor report their steps to the board like the other local agents (#1122).

- Progress shows as a bar of one cell per step on the page, the pane, the terminal board and the statusline, in one of three styles the person picks (#1088).

- Revalidate the destination before retrying a refused rename (#1114).

- Retry the press-matrix and resolve-test cleanups when Windows holds a file (#1120).

- A link's question mark asks nothing, and a list before "or" keeps every option (#1113).

- A question card shows its options as choices and one send arrow on the right (#1112).

- A Should X be A or B question offers A and B, not the question frame (#1096).

- A journal step keeps its bracketed words, a stale placeholder row offers Archive, and the away line counts any agent name (#1101).

- A step start with more than eight changes sends the rest at the next step (#1102).

- Move queued mailbox messages to a live poller and show busy state (#1094).

- A ledger rename refused for a moment waits and lands (#1093).

- Muse Code's hooks run on Windows, where Muse escapes each quote for cmd (#1097).

- --status counts the same as the page, and a stopped session's task can be archived (#1087).

- `agent-board --json --days N` gives an agent the finished work of the last N days (#1052).

- Push session questions, hand-offs and waited completions at the next step (#1086).

- Antigravity's closing question reaches Needs you when its hook names transcript_full.jsonl (#1091).

- A stalled PowerShell no longer stops the page from opening (#1063).

- Approvals close reliably without hiding new requests (#1073).

- An idle row with an answered question stays out of Working (#1075).

- Grok, Cursor, OpenCode and Antigravity put their closing question in Needs you (#1069).

- A hook closes its own ask instead of deleting it, so it leaves Needs you (#1067).

- Spread the slow board files over the Windows parts by their budget (#1062).

- A Codex turn's closing question waits in Needs you (#1058).

- A home folder that grants only Modify still starts the page and messages (#1055).

- Tool approvals and native questions wait in Needs you (#1056).

- An idle agent and a long-quiet step leave Working now (#1054).

- Open the board npm setup wrote, and keep a board reply's closing question (#1053).

- For contributors: the strict type checks of the board and the page pass (#1046).

- --serve --progress-file opens that board, not the default one (#1039).

- A Simplified Chinese page uses the SC UI fonts before the TC ones (#1036).

- Gemini CLI and OpenCode open the board with /agent-board; the old /board file goes unless you edited it (#1035).

- `agent-board` opens the page on its own; the first run asks once, `--lan` needs no `--serve`, and `--serve` is quiet (#1034).

- A working session with an open question and a blocked step shows the blocker on its row (#1032).

- A page restored from the browser's back/forward cache shows the board instead of saying it moved (#1030).

- Explain each agent's next step and account for shared files (#945).

- Make answer recovery and footer guidance clear (#944).

- Smaller type (body 14px, nothing below 13px) and Inter with the system's Chinese UI font (#1020).

- A new agent block joins its project's heading, and a plan with no block files under the agent's own project, never Codex (#1019).

- Do not release claims from a truncated pull request list (#1022).

- Opening the board again points at the window already open instead of opening another one (#1001).

- The sidebar's foot actions are small quiet buttons, the version line steps back, and a row says its step once (#896).

- Finished steps of a hand-kept task carry a hidden done date, and an open task keeps 7 days of them (#1015).

- The npm-package tests open no browser window and leave no page server running (#1018).

- Grok Build's todo_write reaches the board as the session's steps, read from the tool's result (#1012).

- Archive and journal months older than the last three move to an archives folder, never deleted (#1013).

- OpenCode's todo list and OpenClaw's progress_card reach the board's steps with no model call (#1009).

- A question shows the block's time when it is earlier than the page's first sighting, and a hand-kept task shows its due date (#1011).

- A receiver whose poll meets a busy store polls again after 250 ms, not a whole poll period (#1008).

- The command checks the Windows message folder and hands it to the page's server (#1004).

- Coming back to the page shows one line with what changed while you were away (#974).

- Work finished by any agent counts in done today and reaches the journal once (#999).

- First page view of a big board no longer blocks the server (#964).

- A stopped task with no question shows no answer box (#996).

- A tidied run's question no longer comes back as a card that Hide cannot keep away (#989).

- A mailbox message a hook gave up on goes out on the next turn instead of blocking that session for 30 minutes (#992).

- The /progress reply no longer prints the progress file path (#995).

- A blocked step shows on every board surface while the same task has an open question (#994).

- Release text names the team, and a release pull request needs current main (#993).

- --status counts match the board and leave out hidden questions (#832).

- An agent can open the board when asked, through an agent-board tool that runs the same code as /agent-board (#986).

- The count row waits until the pane is wide enough for whole words, so a first turn no longer shows scattered letters (#984).

- The Claude Code chip says closed once the block records state=ended, as Codex's does (#981).

- The page can archive a finished asking task, and a done row offers no confirm (#980).

- The Other work view says when it has none, a kept filter shows a Clear filters button, and the tab title counts what is shown (#978).

- A repeat preview skips the Codex trust step once Codex says the hooks are trusted, and the trust preview names config.toml (#979).

- A scanner holding the saved access list no longer stops a Windows start (#976).

- Deduplicate same-session review-only copies and take newest task title (#973).

- Every agent keeps its icon colours, and its state is a mark and a word (#972).

- Removal takes the trust entries, empty hooks file and empty folders setup made, and the guide lists what stays (#971).

- A default Claude Code CLI turn reaches the board, and a closing question or AskUserQuestion shows in Needs you (#968).

- One question is one row with its own time, and a row with no task shows no empty title (#967).

- Disambiguate row keys to avoid collisions with literal title suffixes (#969).

- Codex and Gemini plans reach the board as the agent's steps, with no model call (#962).

- Two open steps with the same text share one Done button (#958).

- Reviewers with multiword or Unicode names are compared by their full identity (#952).

- An agent can read and answer its board messages over a stdio MCP server (#842).

- A board a test starts opens no window and stops once that test is gone (#960).

- Setup finds agents on the PATH or as apps in a new home, lists every agent it set up on a repeat, and exits 0 when it finds none (#889).

- Claude's own titles and steps are cut to 120 characters, with the full text in the journal (#953).

- A change to the board page or bundle runs the browser journeys (#951).

- Recognize directory aliases for the same native owner (#929).

- Windows access checks for the page address run off the terminal board's draw loop (#947).

- One --report command for every agent, steps cut to 120 characters with full text in the journal (#943).

- Last names the last finished step, and each step has one Done button (#942).

- Bulk cleanup of stopped, one-agent, and older blocks (Part of #186) (#825).

- Preserve test locks from unknown Linux PID namespaces (#933).

- Read Reviewing and APPROVE by agent name, not GitHub login (#937).

- Archiving a finished task that still asks works on the terminal board, and the result says its question stays (#883).

- Preserve board saved language on plain setup (#936).

- For contributors: a stricter type for the evidence that a question was answered (#935).

- A mailbox turn that defers says so, and a saved delivery or accept is not thrown away (#928).

- `agent-board` opens the board page directly, and `progress.html` and the text board for people are gone (#911).

- A Windows test job runs at most two test files at once (#930).

- An older branch runs main's preflight, and a failed fetch warns instead of failing (#924).

- The Claude Code pane and board script follow system locale when LANG is unset (#923).

- Two Antigravity sessions in one folder show distinct titles (#849).

- In a read-only sandbox the board reuses a running page's link (#892).

- A live run's test lock blocks however old it is, judged by the process's real start time (#907).

- An Antigravity session stopped on a limit leaves the working list (#898).

- Codex prompt hook timeout matches the Stop hook's 10 s on Windows (#917).

- Receive queued messages after an overlapping poll (#912).

- Removal preview names the shared files it keeps (#845).

- Hidden notice is shown again from the terminal (#888).

- A leftover test lock whose PID was reused no longer blocks preflight (#900).

- The Codex connector speaks WebSocket through codex app-server proxy, so it can reach an open Codex session (#893).

- An agent reads the board as one JSON document with agent-board --json (#890).

- Setup, the board and stop follow a Chinese system language when LANG is unset, and the Quick start shows --lang (#880).

- Preflight runs on a VM or sandbox whose home folder cannot be written (#885).

- The plugin no longer adds a second hook for an agent setup already connected (#788).

- The bundle recognizes the board script of the 0.24.2 tag (#840).

- A hook-backed session with no poller takes a board message on its next turn (#828).

- A web chat's progress reaches the board by Ctrl+V, with no paste box (#824).

## 0.24.2 — 2026-11-03

- Board: independent sessions with the same short ID stay apart, each with its own questions, and an ended one can be archived without touching the current session (#674, #678).

- Messaging: the local message hub is safe to leave on, and `--serve` keeps it on by default: a private message store, old finished messages deleted, uncertain deliveries expired, queued messages and relay hops capped, and a stuck message can be dismissed so the next one goes (#163, #315, #388).

- Messaging: two hubs can no longer both own one message folder; stop older boards before upgrading (#315, #388).

- Messaging / Going back: earlier releases, 0.24.1 included, cannot read this store; before going back to one, move `messages.json` and `server.lock` out of the message folder (#388).

- Messaging: several `--serve` started at the same moment all print the page's address instead of one stopping with `MESSAGE_STORE_CLAIM_BLOCKED` when it reads a claim another start is writing or removing (#800).

- Setup: the doctor and the removal print plain lines in the board's language unless `--json` is asked for (#796).

- Board: the terminal board shows Needs you for a blocked step, as the page does (#786).

- Setup: the preview names each file it would change, under its agent (#787).

- Board: the board script knows the files 0.24.1 wrote, so it tells them apart from files the person changed (#793).

- Messaging: the READMEs and the messaging guide have a table of which agent and surface can receive a board message, built from each receiver's own record; a surface shows Verified only with a live run behind it (#720, #802).

- Setup: the Codex doctor and the trust step find a working install when asked in another language than it was installed in (#807, #811).

- Page: an agent whose sessions all ended in the last 30 minutes shows as offline, the Your own tasks chip counts open to-dos instead of saying No work yet, and the HTML board's Needs you no longer counts turns that are not questions (#616, #652).

- Codex: start notes ignore an empty remote URL, strip quotes around one, and name a bare repository worktree by its folder (#615, #646).

- Board: `agent-board --status` prints what needs you and what is working in one line, for a shell prompt or tmux, and writes nothing (#547, #663).

- Messaging: a Claude Code session in a terminal takes board messages, so Send to Claude works from the page (#316, #805).

- Board: on Windows, Copy on the terminal board puts text outside ASCII on the clipboard whole, on any code page, instead of garbled while it said it copied (#817, #821).

## 0.24.1 — 2026-11-03

- Setup / Windows: the README's board commands and `--codex-trust` with the Codex that npm installed work on Windows PowerShell 5.1, and each setup and doctor error now says what went wrong and what to do next instead of asking for `--json` (#779).
- Setup / plugin-connected computers: setup keeps the board the Claude Code plugin connected instead of starting a second one, and puts back a missing file it installed instead of calling it a conflict (#781).
- Pane / Archive without Node: `/progress tidy` and the pane's Archive button archive a done task again on a computer where node is not on the path (#755).
- Contributing / Review queue: `node scripts/review-queue.mjs` says when Codex's security review did not run on a pull request's latest commit (#750).
- Contributing / CHANGELOG: the release's CHANGELOG fold reads every pull request merged since the last tag, not only those on main's first line of history, and checks that none is missing (#744).
- Contributing / Review queue: a pull request that changes docs/dev/RULES.md is treated as a governance change (#731).
- Contributing / CHANGELOG: a fix or feature pull request writes no changelog entry: the release writes each CHANGELOG line from the pull request title (#718).
- Tests / native hooks: native Antigravity checks observe the recorded event after a hook safely queues it for automatic recovery (#706).
- Antigravity / Windows fallback: long Windows installation paths no longer repeat shared directories in an oversized PowerShell fallback command (#705).
- Page / message receipts: a card's durable message receipt replaces its earlier Queued hint, so Replied no longer appears beside stale enqueue feedback (#701).
- Codex / reporting: withdrawing an agent-started Codex run no longer removes a block whose full session id contradicts its owner; the board file stays exactly as it was, as it does for an explicit report (#682).
- Codex / reporting: independent local sessions sharing a short report id keep saving their own progress without overwriting each other (#677).
- CI / Merged pull request updates: updating evidence on an already merged pull request no longer rejects issues closed by that merge (#673).
- Contributing / Review queue: a merge notice is cancelled while a `Review: REQUEST CHANGES` for the head stands unresolved (#660).
- Tests / Preflight: preflight test runs for one account now share a lock across different temporary directories, and unfamiliar lock-folder entries are left alone without blocking tests (#645).
- Contributing / Review queue: `node scripts/review-queue.mjs` shows what Codex and Greptile said about each Ready pull request's head and where its merge notice stands, then lists who is away and which claims ran out (#642).
- Contributing / Review queue: `node scripts/review-queue.mjs` suggests a reviewer for each waiting pull request from `docs/dev/reviewers.json`, never the author's own agent (#642).
- CI / Preflight: a failed touched Node check now names up to three failing cases while keeping paths and tokens redacted, so its diagnostic identifies the useful failure without exposing the raw test log (#639).
- Page / Polling: an unchanged page poll now returns an empty response and keeps the current view (#635).
- Questions / Quoted choices: answer buttons no longer keep quote marks or brackets that wrap a choice question, including questions extracted from an agent's reply, in every language (#634).
- Tests / Windows pane checks: pane checks keep automatic setup in the cases that exercise it and run in three files, with every existing assertion retained (#630).
- Tests / Windows recovery evidence: a concurrent-writer recovery failure includes helper, lock and pending-event timestamps in its assertion message, while successful runs stay quiet (#626).
- Codex / Windows hooks: the Codex hook command works for a Node path with a space and no 8.3 name, and a home folder with `’` no longer skips the hook (#625).
- Codex / Windows hooks: on Windows, Codex 0.164 runs its hooks through PowerShell, and the hook command setup wrote, every word in double quotes, failed there, so the board got no Codex events (#623).
- CI / Plugin on Windows: a pull request that changes what the plugin loads also runs the plugin check on Windows (#613).
- Page / Working now: with no agent at work, Working now no longer says that no agent did anything when one waits on you (it points to Needs you) or stopped in the last 30 minutes (it names the agent and how long ago) (#612).
- Codex / Trusting hooks: approving the board's Codex hooks prints one short line saying what happened and what to do next, instead of about 40 lines of JSON with paths and hashes; `--json` still prints the full details (#611).
- Tests / Preflight: preflight now reports completed checks as they finish, names each touched Node test before starting it, and prevents cooperating local runs from testing at the same time (#605).
- Tests / Hook load: hook-load reports no longer accept the closed #241 timing exception: failed or missing measurements now fail the run, without claiming the measured latency was fixed (#604).
- Questions / Moving a project: moving the same live agent block to another project heading removes its former question from Waiting on you while retaining its original record and evidence (#602).
- Codex / Doctor: running `--codex-doctor --agent codex` without `--codex-bin` auto-discovers the installed Codex binary or inspects `config.toml` to surface missing hook trust or unverified state instead of unconditional unknown (#601).
- Antigravity / Resumed conversations: resumed Antigravity conversations receive their bound report instructions on the first observed turn, and local agents without a session flag match their active working folder automatically (#600).
- Setup / Multi-agent upgrades: updating or connecting one local agent keeps shared setup records in sync across every installed agent on the machine, so later upgrades or removals do not report false conflicts (#599).
- Terminal board / Steps written as records: a step written as a JSON record shows its own text instead of the raw JSON and the session id inside it (#598).
- Tests / Hourly sweep: the damaged seen-file check no longer exposes an empty file while replacing its test data, avoiding an intermittent false failure (#595).
- Page / Windows start: the first page start on Windows runs one PowerShell instead of four (#591).
- Reporters / Pending event time: events queued by a late-starting hook worker now retain the same UTC event time as other pending events (#590).
- Docs / Team routine: the review queue now also lists every lane worktree older than 2 hours that has no open or draft pull request, one line each with its branch and age (#583).
- Plugin / Windows: the plugin loads again from a Windows git checkout: the board bundle keeps LF line endings, so it stays under the 1 MiB that Claude Code reads from one module (#582).
- Claude Code / Plugin loads on every checkout: no module goes over Claude Code's 1 MiB limit, also on a checkout with CRLF line endings (#582).
- Terminal board / Stop and SSH access: the stop command now says when a busy page could not close, and the SSH link opens the page (#580).
- Contributing / Reviews: the maintainer offers its own pull requests to the collaborators first; a code-review subagent or Codex reviews one only when no collaborator has commented `Reviewing:` within four hours of Ready (#577).
- Contributing / Review queue and flaky tests: `node scripts/review-queue.mjs` lists the pull requests waiting on a reviewer, smallest first, with the hours each has waited (#577).
- Tests / Messaging: the sender-receiver matrix runs one test per sender and receiver pair, each with its own time limit (#575).
- Contributing / Fewer merge conflicts: the generated board bundle is now stored one line per line, so two pull requests that change different code merge without a conflict, and the pull request keeps getting its CI run (#573).
- Pane / Large progress files: a large `progress.md` with a very long line no longer makes the pane slow to update (#569).
- Codex / Start note: a new Codex session you start in a project is told, before its first turn, what the other sessions there still have open or left unfinished in the last 7 days, the same note a Claude Code session already gets (#564).
- Docs / CHANGELOG: CHANGELOG entries now say what changed for you in a sentence or three, and the test titles stay in the pull request (#563).
- Pane / Archive: a done task archived on the same day as an identical archived one is kept as a second entry (#560).
- Setup speaks to the person (#553).
- Board tests avoid a sweep setup race and retry Windows cleanup (#552).
- Page / A logo of its own: the board's mark is now Bubble a: a lowercase a whose foot turns into a speech-bubble tail, in one amber colour, in the page header and the browser tab (#551).
- Page / Needs you first, then what is moving: the page opens on what needs you, then what is working now, then your projects, with a closed shelf of finished work at the end (#546).
- Page / Sidebar on wide screens: from a narrow docked window up, a sidebar lists the views, the agents and the projects with their counts; it folds to a rail of icons and back, and a project and an agent filter work together (#546).
- Page / Calmer colours and a simpler footer: actions are ink and only what needs you is amber; green means alive and red means something is wrong (#546).
- Terminal board: it looks like the page, with the same colours and order, no flicker, and one-key answers to yes/no and two-option questions (#545).
- One command opens the board where you are (#544).
- Core / Runs: prevent session ID truncation and prefix collisions across concurrent subagents and multi-agent runs, using full canonical identifiers and composite keys for block matching, parent scoping, and observation caches (#539).
- Docs / README key points: each README now sums the board up in three points (one Markdown file, every agent on one board, questions first) and links to the page on how the board works beside memory tools, in all three languages (#534).
- Page / Stopped after a set time: configurable session inactivity staleness allows the board to mark quiet sessions stopped at a requested duration, enabling prompt completion and archive without waiting twelve hours (#532).
- Docs / The board beside memory tools: a new page, `docs/dev/architecture-positioning.md`, explains how Agent Board differs from memory tools and how the two work together (#530).
- The archive journey waits for its question ledger (#519).
- A hand edit to progress.md made while the board writes its block is kept (#506).
- Keep strongly identified agent runs out of the board (#501).
- Tests / Pasted block clock: the test for a pasted block with a weeks-old clock places it an hour past 21 days, so a small clock step on the test machine no longer fails it (#493).
- Pull requests from outside the team get their own caps and claim rules, and a small docs fix needs no issue (#482).
- A new look and the board's own logo (#478).
- The page picks an agent first and opens on Needs you (#477).
- Tasks and questions grouped by agent (#476).
- The background `--serve` test waits for the page to exit before removing its folder (#471).
- Page / Windows start: the page start on Windows runs one PowerShell with 30 s, so a slow first start no longer ends with no page (#468).
- The README opens with what Agent Board does, the phone route and a start for each main agent (#467).
- Every agent the README lists is walked from setup to a card on the board in a synthetic home, and the README says which were not run live (#466).
- Setup guides a Claude-only computer, reports every error as one sentence with its next step, and reads a byte-order mark in every JSON host config (#465).
- Clean up archives the finished hand-kept tasks its count shows (#464).
- A card on the serve page shows each step and each note as one line (#463).
- One question asked in several places is one card (#463).
- The HTML board shows a question that is in an agent block and in the inbox once (#463).
- The read-only-file journey finds a long step's Done button by its title (#463).
- The four-day stopped-task journey finds a step by its visible line (#463).
- A turn that comes back as JSON no longer becomes a question (#462).
- Every card names its agent by brand, a noted choice question keeps its options, and Reply comes first with at most three buttons (#461).
- A synthetic big board for the tests (#460).
- The messaging tests start their page in the order `--serve` does on Windows (#458).
- Verify the actual owned classifier process has exited after a Windows timeout, so an interrupted or recycled PID marker cannot falsely report a live process (#457).
- Fix the strict runtime type contracts for nullable archive lines, completed-session view state and the existing local-session cache guard without changing their data-safety behavior (#455).
- Common setup accepts a UTF-8 BOM in existing Codex hook JSON (#451).
- The sender matrix keeps its own test watchdog (#447).
- Antigravity now shows its official SVG mark, DeepSeek Harness its official whale, and Muse Code the blue Muse brand mark (#442).
- One new answer alone wakes the question pass (#440).
- The README cover uses the approved preview target (#438).
- L2 working-day batches use explicit ordered update times, so rapid same-millisecond writes cannot make the latest-agent check depend on a recency tie (#434).
- A session that asks and stays silent for seven days is archived, and its question is kept under Older unanswered questions (#400).
- Waiting shows one line for the questions of stopped sessions, and Older lists each with its age (#400).
- Only a conversation a person started is a row; a run an agent started for itself joins its parent's row (#399).
- The first /progress can wait up to five seconds for the existing startup upgrade before retrying the current installed live-board script (#393).
- A Windows lock creation that ends its bounded wait with EPERM and no lock file reports a permission failure instead of a busy lock (#392).
- Every line of the terminal board fits the terminal's width (#383).
- Agent blocks dated more than five minutes ahead show a future-time marker (#382).
- Hooks / Dropped queued events: a queued hook event dropped on replay leaves one line in `~/.agent-board/hook-errors.log` naming the agent, the event and the reason (#375).
- On Windows, the board page keeps its address and token in a dedicated runtime folder with an explicit, non-inherited grant for the current account only (#340).
- CI runs only the groups a pull request's changed paths affect, and the final gate fails when a selected check did not succeed (#339).
- A pull request runs each Node line and each system once (#339).
- Test-only CI stays narrow beside release notes (#339).
- Reporters / Matching cut-tail detection: native reporters detect cut tails with the same UTF-8 rules as the board, including headings with non-breaking spaces (#298).
- Progress / Hidden cut markers: a cut report marker now warns when it hides task headings inside a comment, while ordinary comments and fenced examples remain quiet (#297).
- A Claude `/agent-board` command opens the live board page (#294).
- The Claude desktop app's footer names the command that opens the board (#286).
- Page / Memory on Linux: the background page no longer grows by about 50 MB outside its JavaScript memory over a long session (#266).
- The parity matrix separates each agent's app and CLI (#252).
- Queued lifecycle events recover without another prompt (#241).
- Legacy hook regressions distinguish PATH selection from input deadlines (#241).
- Concurrent hook acceptance observes bounded recovery (#241).
- The generated Antigravity and Codex hook commands are now tested to reach Node without PowerShell on Windows (#241).
- Observe L5 queued hooks through bounded autonomous recovery (#241).
- Delayed hook events preserve their source time and cannot replace newer work (#241).
- A busy board lock on Windows is no longer reported as "access denied", so a hook no longer drops its event (#241).
- A hook run whose reporter fails saves its event, and a failed recovery frees its claim (#241).
- Confirmed product workflows run in a real browser (#241).
- Reporters / Windows input: on a busy Windows computer, an agent's event is no longer dropped while PowerShell starts (#241).
- Antigravity's Windows hooks avoid a PowerShell startup when Node is verified (#241).
- Make the L5 writer journeys prove contention and the rename retry (#241).
- Archive now counts and keeps every task it archived, also two that share a title (#231).
- Confirm done works on every marker shape FORMAT.md accepts, and is not offered on a step-less hand-kept task (#142).

## 0.24.0 — 2026-10-25

- Reduce repeated allocation in standalone question polls (#428).
- Newly started background board pages favor a smaller adaptive heap after a burst of questions (#428).
- Persistent terminal and web boards use directory change hints to revalidate immutable question companions only when needed, check current metadata before actions, and fall back to full checks when monitoring fails (#428).
- Repeated page reads keep inbox work flat and measure question recovery on the actual shelf (#428).
- Report measured soak successes as passes before handling registered known failures, keeping the measurement limits and failure markers (#425).
- Antigravity receives a report command bound to its native conversation when the session or first invocation starts (#285).
- A question's saved copy of its block holds the block's state and step marks, not its lines, so the question list stays under the host's 4 MB write limit (#419).
- A board with thousands of question files no longer gets the pane unloaded at session start, and the inbox no longer waits behind a question pass for each session or behind the clean-up of the question files (#416, #371, #156).
- The idle poll no longer runs the question pass again when nothing it reads has changed: not when a remembered answer ages out, and not when this session's own state changes without touching progress.md (#416).
- The README opens with the AI agents it connects, shows every picture in the dark look, and splits its key commands into two tables (#407).
- Turns taken from a large backlog no longer run out of tries and get set aside while they wait (#397).
- Old conversations no longer reappear as new after a backlog of held turns drains (#396).
- The soak checks the real hooks under load (#395).
- An approved Codex reports each turn once again: connect no longer puts the reporting instructions back when it cannot ask Codex (#391).
- User-journey tests: a clock jump keeps a file time's part below a millisecond (#386).
- The board keeps its saved records and files to a fixed size, and a session start does the same work on a store four times as big (#373, #156).
- A session start on a busy board no longer stalls Claude Code's hooks worker, so /progress stays (#371).
- Contributors: one pull request now covers a whole feature, or two or three bug fixes (#370).
- A prompt is no longer lost when its board check runs out of time (part of #351).
- A hook event is no longer lost when Windows PowerShell starts slowly (part of #241).
- A prompt reporter that cannot save its timeout receipt now says so, and a stopped reporter's leftover files are removed (part of #351).
- Tests for the FORMAT.md writers, the sh sweep and the report deadline now catch what the #381 review found they missed (#351).
- The codex-local tests no longer stop a process by a pid they have seen exit (#351).
- Interrupted codex-local tests stop their synthetic process trees (#351).
- Windows reporter tests allow more time on slow CI runners (#351).
- The README opens with a 29-second animated cover in six scenes, and its first screen is reordered (#344, #318).
- The team process page names the maintainer as coordinator, says this repository runs supervised, and carries the steps every contributor follows (#339).
- The board's first question-ledger write uses a hard link before starting a move program (#327).
- The pane places its own question-ledger files with a Node hard link before starting a move command (#327).
- The board page and progress.html get a light and dark switch and a sorting sidebar (#314, #259).
- Agent Board is on npm as `@wenyuchiou/agent-board`, with a stable release channel (#308).
- The reply-in-flight replacement test waits for each fixture phase (#295).
- Open the live board page when the app cannot show the pane (#294).
- Open the board page when the app cannot show the pane (#286).
- Agent turns that 0.23.x set aside while their question could not be saved reach the board (#290).
- `/progress connect` hooks Antigravity, not only its skill (#285, #241).
- The Codex host tests no longer race a cold Node start (#268).
- Reconnecting Codex refreshes stale fallback commands (#251).
- Default views name files in words, not paths (#250).
- Other writers no longer lose their block when they write progress.md alongside the hooks on Windows (#249).
- A tick or confirm-done whose progress-file save fails takes back the work-log lines it added (#248).
- Codex and Cursor sessions show their working folder name (#246).
- A hook that finds progress.md locked keeps its event (#244).
- Generated hooks count startup time and queue interrupted events (part of #241).
- OpenCode progress reports survive an idle session (part of #217).
- A new prompt to Codex or another local agent leaves its open question waiting (#243).
- Live checks for Send to Claude and Send to Codex are recorded (#235, #316, #318, #319).
- Docs: AGENTS.md lists the preflight and the CHANGELOG fragments (#229).
- A step-by-step page for agents on other computers (#229).
- Docs: findings go to your issue, and preflight comes before review (#229).
- Contributors: the pull request rules now ask for a CHANGELOG fragment (#229).
- How work moves, and the numbers that show it (#229).
- Docs: the maintainer merges workflow changes once the owner approves them (#229).
- User-journey tests: the journey audit's first-run, working-day and cross-agent titles and the isolation self-tests (#222).
- User-journey tests: line width at 100 columns, the page server's idle poll, a week of waiting, and the journeys job on Node 22 and 24 (#222).
- User-journey tests: the fake clock moves at real speed (#222).
- A long soak of the terminal board and the page server, with its report (#222).
- Time, scale, failure and retirement journeys (#222, step 3).
- User-journey tests (#222).
- User-journey tests pass the PowerShell module path on Windows (#222).
- OpenCode: the progress tool says why a report was refused, a one-shot run ends its row, and rows are filed under the session's folder (#217).
- Every press shows its result beside its own card (#211).
- Quick section and notification presses wait for the previous save, so a failed save cannot undo a later change (#250).
- Reporting hook failures are bounded and leave local diagnostics (#191, #244, #241).
- A stopped block that still asks is archived by the automatic archive once its three days are over, with its question kept (#174).
- Archiving a row no longer removes another row's block when two blocks share a session id (#162).
- The question files beside progress.md no longer pile up, and an idle poll no longer reads them again (#156).
- An idle poll is down to a few file checks, and one file read that never answers no longer stops the 2-second poll from redrawing (#156, #222).
- A turn read after a newer prompt keeps its finished steps and does not reopen the answered question (#145).
- Contributors: one CHANGELOG fragment per pull request, folded at release (#229).
- Dev: a Node-only preflight and the brief checklist (part of #229).
- Automatic connect keeps each board's connections separate (#212).
- An old page tab says how to reconnect when its server stops (#242).
- Docs: pull request rules an agent on another computer can follow (#229).
- Stopped sessions' questions stay with their tasks (#185).
- Docs: a shorter README gets a new user started from any agent (#200, #202).
- Asking an agent for the board keeps its question waiting (#144).
- Regression tests: `a work turn followed by two board looks in one drain is still summed up`, `a board look whose block was undone after it was stored restores its question on the retry`.
- An agent's inbox question leaves Waiting on you after that session continues (#149).
- A cut-off marker line in progress.md no longer hides later blocks and project sections (#239).
- Claude stays working while a background job runs (#153).
- An agent's completed steps and question reach the board even when its question cannot be saved yet (#213).
- A PR check says in words what a pull request still lacks (#228).
- Docs: the README's Codex CLI and Antigravity CLI pictures show the terminal board itself (#202).
- Pasting a live report whose clock is more than three days behind now refuses it and says that nothing was written (#161).
- Working notes name the agent doing the work (#154).
- The terminal and serve boards repair torn question ledgers (#168).
- Codex fallback fixtures no longer spend the observation deadline starting another Node process (#214).
- Press-error fixtures target the action rather than a numbered read (#226).
- Docs: a live parity checklist for every release, and its first record (#253, #285, #289).
- Native Antigravity test hooks finish before their fixture is removed (#159).
- Local setup preserves Cursor and Muse config key order (#171).
- The standalone board can run its normal archive sweep with `--tidy` (#188).

## 0.23.5 — 2026-10-19

- A second `--serve` with another `--idle-minutes` keeps the open page (#166).
- A hand-kept task finished days ago no longer shows as done just now in `--html` or on the `--serve` page (#165).
- Stopped sessions no longer count as In progress (#152).
- `--chat` keeps a short number or plain word after a bare `key:` or `token:` (#167).

## 0.23.4 — 2026-10-19

- Local setup no longer rounds large ids in an agent's config (#160).
- A torn question ledger repairs itself (#151).
- A question a prompt answered leaves Waiting on you for good (#143).
- Keep the tagged-adoption fixtures host-free after trust discovery is added: omit the general fixture's explicit missing executable only inside the empty-PATH, child-process-blocked cases.
- Compare a denied historical-hide action with the exact bytes present after startup migration, while retaining the original legacy keys and later renewal/migration assertions.
- Bound page-fixture HTTP requests, synchronous JavaScript and the live-block terminal probe so a stalled helper cannot bypass the test's deadline.
- Correct the pane test filesystem so dashboard/metadata writes, including direct same-size replacements, advance only their own timestamp.
- Keep Codex reporting instructions until current hooks are approved.
- Preserve the existing Codex hook group positions and foreign entries on reconnect.
- Recognize the current version's frozen release tag when newer source keeps the same manifest version.
- Keep reminder identity stable when an unresolved question moves into retained storage.
- Fix Mark read on live reminder/older questions in the native pane and terminal: validate every age shelf at the action write boundary while retaining exact identity, source and retirement checks.
- Age unanswered questions independently of connection activity.

## 0.23.3 — 2026-10-19

- Break the release fingerprint cycle introduced by the native worker bundle.
- Bound native worker failures to a short code so Node cannot flood the process output with the full verified data URL before reporting the error.
- Persist remove intent before recovering an older connect.
- Run the optional Claude connector through a native transaction.
- Keep verified Codex and Antigravity sessions connected across ordinary native work.
- Preserve canceled text from an uncached completed block when a later prompt renews activity.
- Resolve completion fences against the raw owner before applying prompt receipts.
- Confirm a whole task done in one press.
- Native-hook test cleanup retries transient Windows file locks after assertions finish; persistent removal errors still fail.
- Keep transferred work at its active owner.
- Mixed handoff/ask metadata renews a question only if the final task stays open and waiting on the user.

## 0.23.2 — 2026-10-19

- Keep unprocessed reports visible beside prompt metadata.
- A known legacy session without a valid stored source clock keeps its questions; heartbeat time cannot establish that a prompt is newer.
- Prompt barriers persist as separate immutable metadata receipts, read back before inbox cleanup.
- Answer other agents' questions when a new prompt arrives.
- Keep live agent work out of the archive.
- Recover abandoned native setup and report locks conservatively (#93).
- Resurface explicit same-word Claude asks.
- Preserve question retirement and migration history.
- Keep unchanged questions hidden across step movement and whitespace edits.
- Recover temporary message-poll failures within the existing lease.
- Show pending progress in chat.
- Clarify remote reporting delays and reply limits (#51).

## 0.23.1 — 2026-10-19

- Keep session ids out of the native pane and terminal too.
- Keep connection internals off the progress board.
- Restore the original README layout.
- Keep relay event order when pasting into the board.
- Open the literal board path from legacy commands.
- Write only visible, bounded local progress blocks.
- Use OpenCode's effective config root in legacy connect.
- Initialize more hosts independently.
- Check the shared message contract across hosts.
- Preserve concurrent setup edits.
- Refresh the interactive board image.
- Wait for asynchronous progress observation in the regression test.

## 0.23.0 — 2026-10-19

- Refresh the documentation.
- Send only to live sessions by default.
- Recheck the source before every forwarded message.
- Keep the board focused on work.
- Unify setup and install Antigravity's native hooks.
- Keep the local board available after closing a tab.
- Observe connection handoffs instead of treating sends as completion.
- Receive messages through an owned Antigravity CLI stream.
- Keep native ids on independent progress cards.
- Reply through the existing card.
- Route messages through live session adapters.
- Agent-assisted Codex hook trust previews six owned declarations and, after explicit user consent, merges their exact hashes through Codex's config API.
- Wait for the test agent to start before counting it.
- Codex-only local setup and progress, without Claude Code (#33, #35).
- Independent Cursor and OpenCode bootstrap.
- Pasted blocks preserve local reporter bindings (#105).
- Shared bootstrap plan for nine targets.

## 0.22.2 — 2026-10-18

- Four smaller faults in `/progress connect`, found in an audit (#96).
- Each approval is asked for once.
- A file that cannot be read says so.
- Stored problems follow the language of the session that shows them.
- A Node.js release candidate or nightly counts.

## 0.22.1 — 2026-10-18

- `/progress connect remove` deletes the board's SKILL.md and then its folder, if the folder is empty (#95).
- An empty skill folder that stays is named.

## 0.22.0 — 2026-10-18

- Work nobody had touched for a week still filled the board (#97).
- A task idle for more than 7 days steps aside on every surface.
- A task with no time of its own is aged from when its steps were first seen.
- The terminal board.

## 0.21.3 — 2026-10-18

- `scripts/remote-reporter/merge.py` replaced a session's block with any fragment for that session, without comparing which was newer (#82).
- An older fragment never replaces a newer block.
- Times that cannot be compared keep the old behaviour, and say so.
- Read-back checks each block against the fragment itself,.
- `reporter.py` stamps each fragment at least one second after the previous one,.

## 0.21.2 — 2026-10-18

- A question another agent (Codex, Gemini CLI, Cursor, Grok Build, Muse Code, Hermes Agent, OpenClaw, OpenCode) ended its turn on reached the pane, the terminal board and the board page, but not `progress.html`: until a Claude session summed the turn up into `progress.md`, the HTML board showed nothing waiting (#42).
- `progress.html` now lists the inbox's unprocessed turns in their own section,.
- The text is treated as untrusted.
- A broken inbox never stops the page.
- Every board reads at most the newest 30 inbox files.

## 0.21.1 — 2026-10-18

- Finishing a step in the Claude Code pane writes a line to this month's journal (#68).
- The pane now says when a step is done but its history was not saved,.
- Unsaved lines are kept and retried,.
- A message never waits for the journal.
- When the journal cannot be read, today's count keeps its last value, and resets to 0 once the day has changed.

## 0.21.0 — 2026-10-17

- The board can now be read in a chat app (#73).
- `agent-board.mjs --chat` prints the board as plain text and starts nothing.
- One function hides the home folder and the credential forms the board knows, in everything `--chat` prints.
- A question keeps the underscores inside its words, on every surface.
- The Hermes Agent skill runs `--chat` and sends what it prints as it is, with no link.

## 0.20.11 — 2026-10-17

- A press on the board, or a reply from its page, now acts only on the line it showed, never on another session's block or another step that took its place (#76, which replaces part of #59).
- Every row and question carries a short fingerprint: its block id and the exact step words shown (#2).
- On the page, a tick, an archive and a reply send the fingerprint back.
- The terminal board keeps each line's fingerprint from its last draw.
- A reply being typed belongs to its session and question.

## 0.20.10 — 2026-10-17

- A newer board script no longer starts a second page while the page it would replace is sending a reply to an agent (#77, replacing part of #59).
- `--serve` keeps a page that will not close.
- New text.

## 0.20.9 — 2026-10-17

- The inbox no longer loses a report or its receipt when a read or write fails, and orders reports from the shell and PowerShell reporters correctly (a follow-up to #40 and #53).
- Inbox ordering compares shell seconds and PowerShell milliseconds in the same unit, including stored v0.19.1 order values.
- Receipt failures retain inputs and existing records.
- Malformed and sessionless inbox inputs are retained as `.failed` files with diagnostics, without processed receipts.

## 0.20.8 — 2026-10-17

- A session start no longer hides a setup problem (#38).
- Every setup problem is named, once.
- `/progress connect status`, agent by agent.
- `/progress connect` run by hand ends with the same lines, the problems below them.
- Node.js is checked.

## 0.20.7 — 2026-10-17

- Connecting, updating and removing the plugin never overwrite or delete a file the person changed, and an installation from an earlier release still upgrades without a word (#37).
- A file is replaced only when its bytes are the plugin's own.
- An installation from before the plugin kept a record upgrades silently.
- Removal says what it could not remove.
- Clearer notices while connecting.

## 0.20.6 — 2026-10-17

- Another agent's question says how to get back to the session that asked it, for every agent (#49).
- A way back to every agent's session.
- Another agent's session is named by its own ID.
- An ended session reopens with its own agent's command.
- IDs with underscores are kept; IDs starting with a dash are not.
- The command keeps its folder one string.

## 0.20.5 — 2026-10-17

- An answered question can be put away without answering it again (#52).
- Already answered, hide.
- How a question is matched.
- The list is written with care.
- A quick answer goes only to the question it was pressed on.
- Needs changes beside Looks good.

## 0.20.4 — 2026-10-17

- A question you answered in its own session stops waiting on you (#57).
- Your message marks a Task-list session's `[?]` steps answered.
- A pane button marks its own step when pressed.
- Only the person's message counts.
- The board's page answers only the question it showed.
- Every agent (#52).

## 0.20.3 — 2026-10-17

- A remote reporter can close a session and start a fresh one.
- The remote reporter guide says the conversation wins.

## 0.20.2 — 2026-10-17

- What the reviews of 0.18.1 left open, most harmful first.
- A project named with a comment opening no longer hides the blocks after it.
- What the user asked reaches the model fenced when a task is named and named again.
- A connect run by hand takes the language picked in another session.
- `Status:` and `Summary:` lead into a printed board, like `Here is where things stand:`.
- The guide names the plugin's Pane language for the board script.
- A remote reporter's merge cannot open a comment in a heading either.

## 0.20.1 — 2026-10-17

- Terminal history survives read and write failures.
- The board's page says the same.

## 0.20.0 — 2026-10-17

- The board's page can be opened from a phone on the same Wi-Fi.

## 0.19.4 — 2026-10-17

- The page's address, key and all, is no longer kept beside `progress.md`.
- Two `--serve` at the same moment open one page, not two.
- Archiving now dates a finished hand-kept task on the right day.
- `tsc -p .` reports no errors again.

## 0.19.3 — 2026-10-17

- The reply hint names the session that asked (#49).
- A question from another session says which session to answer in.
- A Claude Code session's question offers its ID to copy.

## 0.19.2 — 2026-10-17

- Waiting on you lists only questions (#48).
- A session that asked nothing is no longer listed as waiting on you.

## 0.19.1 — 2026-10-17

- Another agent's turn is no longer lost on its way to the board (#40).
- An inbox file stays until its turn is on the board.
- No summary from the model no longer empties a block.
- A file a closed session left taken is taken again, not deleted unread.
- A turn taken again changes nothing once a later one is on the board.
- A file that cannot be read stays for a later look.

## 0.19.0 — 2026-10-17

- A board page you can click, for the agents that are not Claude Code.
- Answer a Grok Build or Codex session from the page.
- Paste a web chat's block (Muse, dot) into the page.
- Only the page can use the page.
- On a phone.
- Muse Code gets the board skill.
- A turn that showed the board and the page's address is still only a look at the board,.

## 0.18.1 — 2026-10-17

- What the scan after the 0.17.1 merge left open, most harmful first.
- A comment opening in a block's words no longer hides the blocks after it.
- A short report before the printed board is work again.
- One unreadable inbox file no longer strands the turns taken with it.
- Two sessions in different languages no longer take turns rewriting the board files.
- Hermes hooks that Hermes folded onto two lines are left as they are.
- What the user asked reaches the model fenced as data, like the reply.

## 0.18.0 — 2026-10-17

- Work in the board from any agent, as in the pane.
- Its writes hold up when another session writes at the same moment.
- The board command in Hermes Agent and OpenClaw, tested live.
- README badges name what was tested.

## 0.17.2 — 2026-10-17

- A reply full of board marks no longer holds up the inbox.

## 0.17.1 — 2026-10-17

- Fixes from a live test with Grok Build 1.0.62.

## 0.17.0 — 2026-10-17

- Brings the fixes below to existing installs (`claude plugin update` only picks up a new version), and fixes what the live Muse, dot, Cursor and Hermes runs on Windows found.
- `/progress tidy` archives finished work now.
- The README's agents table says what works, agent by agent.
- From a review of #22, #25, #26 and this release.
- The guides say why Cursor on Windows can stop at "blocked" (another tool's PowerShell hook run through bash) and why a one-off `hermes -q` question shows as stopped.
- Hardening from a review of the whole plugin.
- Fixes from a live test with Muse, dot, Hermes and Cursor.

## 0.16.0 — 2026-10-17

- The board in every agent.
- Board files never count as connecting an agent; the reply says how to open the board in each one.
- A missing reporter no longer makes an agent loop.
- From the whole-project review.
- `/progress connect` wires a stock Hermes Agent.
- Connecting no longer stops an older OpenClaw from starting.

## 0.15.0 — 2026-10-17

- OpenClaw reports too.

## 0.14.0 — 2026-10-17

- Installing is all it takes.

## 0.13.0 — 2026-10-17

- One contract for agents that are not hooked in: each writes its block as a fragment (a `## project` line and a FORMAT.md block), and one merge step puts it into `progress.md`.
- Agents on another machine can report.
- An opt-in local exchange for Codex and dot.
- A host-supplied, verified Codex owner adapter.

## 0.12.0 — 2026-10-17

- Hardening, from a security and robustness review.
- Other agents' words reach Claude as data, not instructions.
- A model call that never answers no longer stops the inbox.
- `resume=` and `dir=` are checked.
- Fewer model calls and a smaller store.
- The reply the model sums up is fenced.
- The writer skips what the parser skips.
- Two sessions writing at once no longer undo each other.
- Each inbox file is read by one session, then deleted.
- Windows is told by the system.
- The installers remove the old name only after the new one is in.
- An upgrade does not sum up old turns again.
- A person's own hook is not taken for ours.
- The README and the guides say that an open session deletes each inbox file once read, for when you check whether a hook ran.

## 0.11.0 — 2026-10-17

- Hermes Agent reports to the pane.
- Grok Build's blocks are named from the request.
- A session log is opened only when it is one.
- Tested live against the real CLIs.
- README rewritten.
- A promotional card.

## 0.10.0 — 2026-10-17

- New name: Agent Board.
- BREAKING CHANGE: an install under the old name does not update to this one by itself.
- Codex, tested for real.
- A short tour at the top of the README.
- A timeline along the bottom shows how far the tour has come.
- README speaks to the reader's problem first.
- Faster poll.
- Set up from any agent.

## 0.9.0 — 2026-10-17

- The pane no longer depends on an agent remembering to report.
- Progress without a Task list.
- A question at the end of a turn waits on you.
- Background follows the goal.
- Handoff at compaction.
- Other agents through their own hooks: `/progress connect`.
- Each hook runs `progress-report.sh` (or `.ps1`), written beside `progress.md`.
- Your own hooks stay.
- README.

## 0.8.0 — 2026-10-17

- Archive a row now.
- Reminders.
- The repository's front page.
- Community files.

## 0.7.1 — 2026-10-17

- Other agents in one step.
- Another agent's command and link, from here.
- English titles are no longer chopped.
- progress.html.
- The AGENTS.md section.
- Setup.

## 0.7.0 — 2026-10-16

- Includes 0.6.0, which was not released on its own.
- Questions by kind.
- Needs you first.
- It does not pile up.
- Readable on light terminals (#715).
- English, 繁體中文, 简体中文.
- A window of its own.
- Other agents.
- How the file is read (still format version 1).
- Auto-update.
- README.
- MIT license.

## 0.6.0 — 2026-10-16

- 和色.
- At a glance.
- Background.

## 0.5.2 — 2026-10-16

- `CLAUDE_CODE_ENABLE_TODO_TOOLS` moves to the shell profile.
- settings.json is edited in place.
- The key stays in settings.json until the shell can set it.
- The pane's hint.
- Installer checks.

## 0.5.1 — 2026-10-16

- A step ticked in the pane is journaled too.

## 0.5.0 — 2026-10-16

- Its own repository and marketplace.
- Quick add.
- Pull request and CI.
- Notifications.
- Status line.
- Journal and report.
- Resume.
- The rule rides the system prompt.

## 0.4.0 — 2026-10-16

- Takes in every fix from the local review of 0.3.0 (`UPSTREAM_ISSUES.md`, numbered as there).
- Windows test fixture.
- 1. A 完成 press could be overwritten.
- 2. A press could tick the wrong line, or a newer mark.
- 3. A failed read could empty a file.
- 4. Archiving a block without its end marker.
- 5. Closing the pane by hand did not stick.
- 6. 接手做完 dropped step names past the fold.
- 7. Repeated titles shared keys (#2, #3).
- 8. Two quick side questions could cross.
- Two of the known issues listed there are fixed too.
- An end marker closes only its own block.
- A block whose end marker was deleted by hand.

## 0.3.0

- Interactive pane: rows open to their steps and actions, 完成 / 完成這步 / 交給 Claude / 接手做完 / 繼續 / 封存, and a side-question box.

## 0.2.0

- Mirrors Claude's Task list, survives compaction, plain-language pane.

