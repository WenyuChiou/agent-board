# Asking Claude Code what needs you, 2026-12-25

Part of [#884](https://github.com/WenyuChiou/agent-board/issues/884): asking "What needs me?" gets a short answer from the board, in the agent's own words, in one read. This is the Claude Code half; Hermes passed on 2026-11-07, and Codex is still to be tried.

**What ran.** Claude Code CLI 2.1.355 on Windows 11, headless (`claude -p`, Claude Sonnet 5.6), with this branch loaded through `--plugin-dir`, in a home folder kept for tests. The board was made up: two projects, two questions, one stuck task, one task in progress and one finished. The tools that run commands, read files, search or start agents were refused, no other MCP server was loaded, and each question was a new session. No page could open: the run was marked as an SSH session, for which the board prints a link instead.

| Asked | What Claude Code called | Answer |
|---|---|---|
| "What needs me?" | `agent-board` with `read: "now"`, once | The two questions and the stuck task, each with its agent, project and age; then the task in progress in one sentence. PASS |
| 「現在有什麼要我處理？」 | the same, once | The same three in Chinese, first; then what is in progress and what was finished. PASS |
| "How is work going across my agents, and what got finished lately?" | `agent-board` with `read: "all"`, once | The three that need the person, first; then in progress; then finished. PASS |
| "Open Agent Board." | `agent-board` with no input, once | The page's link. PASS |

Each run took 4 to 5 seconds. Before the call Claude Code loaded the tool's description with one ToolSearch, as it does for every plugin tool. No answer held the JSON.

A first try had no board script beside its board file. The tool said so and named the two ways to fix it, and no page was started.

**Size.** On the test kit's heavy board (`tests/kit`: 16 questions, 8 tasks in progress, 313 waiting, 26 stopped, 26 finished) the whole document is 79,789 characters; `read: "now"` leaves out the three long lists and keeps their counts, which is about 8,400.

**Not tried.** The Claude desktop app and the VS Code extension; an interactive terminal session; a real board.
