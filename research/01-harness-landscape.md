# 01 — The agent-harness landscape (as of 2026-12-11) and what each does well

Research for a new Anthropic-first CLI harness (Messages API via `@anthropic-ai/sdk`, node 26, default `claude-opus-5-5`). Research only, no code.

**Method.** Primary sources first: official docs, repo source files, author blog posts, GitHub issues. Where a claim comes from my prior knowledge and was not re-checked this session it is marked *(prior knowledge)*. Version numbers and dates are as the sources state them.

---

## 0. TL;DR

- The big 2026 trend is **subtraction**. Claude Code dropped `Glob`/`Grep` (macOS/Linux) and turned todo tools off by default for new models. Codex removed `read_file`/`grep_files` and made `update_plan` opt-in. OpenCode v2 dropped its fuzzy edit matchers and its todo tool. Cursor removed most of its 2024 guardrails and static context. Anthropic's harness research says "every component in a harness encodes an assumption about what the model can't do on its own", so it gets re-examined with each model.
- The **tool core is the same almost everywhere**: shell + read + str_replace-edit + write (+ search). The edit format depends on the model family. Anthropic models get exact string replace; OpenAI models get `apply_patch`. Cursor, Cline and OpenCode all route by model.
- **Context management is where harnesses differ most, and where they fail most.** Compaction is lossy. The best designs keep the full log outside the window and let the agent query it back: Cursor's history-file reference, Crush's `recall` ledger, pi's tree + `context_edit`, Anthropic Managed Agents' `getEvents()`.
- **Long-running processes are a solved-in-theory, broken-in-practice area.** Codex has a PTY session plus `yield_time_ms` and `write_stdin`. Claude Code auto-backgrounds a command at its timeout and has a `Monitor` tool. The Anthropic API now has **async tools** (`status:"running"` tool results plus a `wait_20261101` tool). Even so, Claude Code users report background handles getting orphaned after compaction.
- **Permissions are moving from per-call prompts to a sandbox plus a classifier.** Examples: Claude Code auto mode (Sonnet 5 classifier, default since v2.1.283), Codex Guardian auto-review plus Seatbelt/bwrap profiles with a domain-filtering proxy, OpenHands LLM security analyzer. Amp and pi go YOLO and push policy into plugins.
- **Code Mode** (the model writes JS that calls tools) shipped in Claude Code (experimental `REPL`), Codex (`exec` on embedded V8) and OpenCode (`execute`). Field data: 71–80% of turns still call a single tool, and ~92% of Claude Code Bash calls already chain commands. It's a niche win, not a default.

---

## 1. Per-harness profiles

### 1.1 Claude Code (Anthropic) — v2.1.3xx, Dec 2026

Source: https://code.claude.com/docs/en/tools-reference (read in full), /code-mode, /context-window, /permission-modes, /checkpointing.

**Tools (default set).** `Agent`, `AskUserQuestion`, `Bash`, `Edit`, `Write`, `Read`, `NotebookEdit`, `WebFetch`, `WebSearch`, `LSP`, `Monitor`, `Skill`, `ToolSearch`, `EnterPlanMode`/`ExitPlanMode`, `EnterWorktree`/`ExitWorktree`, `TaskStop`, `SendMessage`/`ListAgents` (cross-session messaging), `CronCreate`/`List`/`Delete`, `ScheduleWakeup`, `Workflow`, `REPL` (Code Mode only), `ReportFindings`, `SendFeedback`, `PushNotification`, plus misc cloud/plugin tools.
- **`Glob` and `Grep` are absent by default on macOS/Linux/WSL.** Claude searches with `find`/`grep` through Bash. In Claude's shell those run embedded `bfs` and `ugrep`. The tools come back only if Bash is removed or they're named in `--tools`.
- **Task/todo tools (`TaskCreate`/`TaskGet`/`TaskList`/`TaskUpdate`, legacy `TodoWrite`) are off by default on newer models.** They default on only for Opus 4.7, Sonnet 4.6, Haiku 4.5 and earlier (since v2.1.268). Reason given: "On newer models, Claude keeps track of multi-step work without a written checklist, and the tools' definitions and reminders take up context."
- `TaskOutput` was removed in v2.1.277. Claude now `Read`s a background task's output file.

**Read.** Returns `cat -n`-style line numbers.
- One call returns at most 25,000 tokens (`CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS`). A whole-file read over 256 KB is refused.
- A read over the token limit returns page 1 plus a `PARTIAL view` notice explaining how to page with `offset`/`limit`.
- `allow_large: true` (v2.1.296+) sizes the read against the remaining context.
- Handles images (resized), PDFs (>10 pages need `pages`, max 20 per call, via `pdftoppm`) and notebooks.
- Refuses binaries such as `.xlsx` or `.zip` and suggests a skill or script instead. Reading a directory is an error; the model is told to use `ls`.

**Edit.** Exact `old_string` → `new_string`, which must be unique unless `replace_all`.
- **Read-before-edit is now relaxed for newer models.** They can edit an unread file when reading it wouldn't prompt.
- A file changed on disk since the last read can still be edited if `old_string` matches current content uniquely. The result then flags that the file has other changes.
- Viewing a file via `cat`, `sed -n`, `rg` and similar (single file, no pipes) counts as a read.
- Refuses non-UTF-8 files.
- Long-running complaint: #3471 "Too many edit file errors" (open 2025-07 → updated 2026-08). Root cause in one analysis: the Read output uses a tab-like `→` after the line number, so tab-indented files become visually ambiguous. https://github.com/anthropics/claude-code/issues/3471

**Bash.** Each command is a separate process.
- `cd` persists only from a foreground command that exits 0 and stays inside the project dirs. Env vars do NOT persist (use `CLAUDE_ENV_FILE`). Rc-file aliases and functions are captured.
- Timeout: 2 min default, 10 min max.
- **On timeout the command moves to the background instead of being killed.** The result says: "Command did not complete within its 120s timeout and was moved to the background" + task ID + output file path.
- `run_in_background: true`. Unattended runs have background limits: 30 min default, 2 h max.
- **Output**: streamed to a file.
  - Valid result: inline up to ~30k chars. Beyond that, a file path + a 2k-char preview.
  - Failure: inline up to ~10k chars, then a head+tail excerpt.
  - Exit 1 counts as benign only for `grep`, `rg`, `find`, `diff`, `test`, `git diff` and a few others.
- Optional memory cgroup cap (`CLAUDE_CODE_TOOL_MEMORY_LIMIT`).

**Monitor.** Runs a script in the background and feeds each stdout line back as an event. It can also watch a WebSocket. Deadline 5 min default, 30 min max.

**Context management.**
- Auto-compact; `/compact [focus]`; `/autocompact 500k`; idle compaction.
- `/rewind` → "Summarize from here / up to here" gives **partial compaction**. The original messages stay in the transcript.
- Documented **what survives compaction**: system prompt, root CLAUDE.md, auto memory, skill descriptions, plan file, fresh git status, up to 5 most-recently-modified files (text or path), invoked skill bodies (capped), plus a reminder of still-running background tasks.
- Tool search defers MCP tools.
- Illustrative startup budget: system prompt ~4.2k tokens, CLAUDE.md etc. on top.
- 1M-context models available.

**Code Mode (experimental, v2.1.323+).** Claude writes JS run by a `REPL` tool, e.g. ``$`rg ...`.text()`` and `await edit(...)`.
- The user sees the individual tool calls; the code is in the transcript viewer.
- Auto-mode classifier reviews the *code*, not each call.
- 10-min limit, or up to 2 h in the background.
- Requires Opus/Sonnet/Haiku 5.5 or Fable 5.2.

**Permissions.**
- Modes: `default`, `acceptEdits`, `plan`, `auto`, `dontAsk`, `bypassPermissions`.
- **Auto mode is the starting mode since v2.1.283.** A separate classifier (Sonnet 5 by default) sees user messages, CLAUDE.md and most tool calls. It blocks things like download-and-execute, exfiltration, prod deploys, force pushes and destroying pre-existing files. It falls back to prompting after 3 blocks in a row or 20 total.
- Deny rules apply in every mode. Some actions are never auto-approved (critical-path `rm`, explicit `ask` rules).
- Rules look like `Bash(npm run *)`, `Edit(/src/**)`, `WebFetch(domain:...)`.
- OS sandbox: Seatbelt on macOS, bubblewrap on Linux, network via proxy allowlist *(prior knowledge: Oct 2025 launch claimed ~84% fewer prompts)*.

**Checkpoints.** Every user prompt creates a checkpoint; the last 100 per session are kept, for ~30 days.
- Restore code / conversation / both.
- **Bash-only file changes are NOT tracked**, and most subagent edits aren't either. https://code.claude.com/docs/en/checkpointing
- `/branch` / `--fork-session` to fork a session.

**Subagents.**
- `Agent` tool; built-ins *(prior knowledge: Explore, Plan, general-purpose)*.
- Background by default. Forks inherit the full parent conversation. "Agent teams" (named teammates with messaging).
- `Workflow` tool for scripted multi-subagent orchestration.
- `SubagentHandback` (auto mode) lets the classifier review the final report.
- The parent sees only the final result.

**Other.** Hooks (PreToolUse/PostToolUse/SessionStart/...; `updatedToolOutput` can redact), skills, plugins/"mods", CLAUDE.md/AGENTS.md hierarchy + path-scoped rules, `-p --output-format stream-json`, Agent SDK, MCP, cross-session messaging.

**What it does well.** The most complete product. Clearly specified tool limits. Smart output overflow (inline → file + preview). Auto-background on timeout. Documented compaction survival set. Partial summarization from the rewind menu. Classifier-based auto mode. Hooks everywhere.

**Weaknesses users cite.**
- Prompt/tool churn between releases (tracked at https://cchistory.mariozechner.at).
- Subagent opacity.
- Compaction orphaning background tasks and subagent outputs (#29193, #23821, #32099, #32795).
- Flicker.
- Edit-match failures.

### 1.2 OpenAI Codex CLI — v0.173.0 (Dec 2, 2026)

Sources: https://openai.com/index/inside-the-codex-sandbox/ (2026-11-18), `codex-rs/core/src/tools/handlers/shell_spec.rs`, `codex-rs/core/assets/tools/apply_patch.lark`, https://blakecrosley.com/guides/codex (changelog digest).

**Tools.** Shell (`exec_command` + `write_stdin`), `apply_patch`, web search, `view_image`, and subagent tools (multi-agent v2, on by default since v0.168). `read_file`/`grep_files` were **removed in v0.117**: reading is done with shell `cat`/`sed`/`rg`. `update_plan` has been **opt-in since v0.152** (default false).

**`exec_command` schema** (shell_spec.rs):
- Parameters: `cmd`, `workdir`, `shell`, `login`, `tty` ("True allocates a PTY"), `yield_time_ms` ("Defaults to 10000 ms; effective range is 250-30000 ms"), `max_output_tokens` ("Defaults to 10000 tokens").
- Output schema: `{chunk_id, wall_time_seconds, exit_code?, session_id?, original_token_count, output}`.
- **If the process is still running at the yield deadline, the call returns a `session_id`.** The model then polls with `write_stdin(session_id, chars="", yield_time_ms)` (default 250 ms for stdin) or sends input.
- This is the cleanest "never block, never lose a process" shell design in the field.
- Known bug class: yield acting as a floor instead of a ceiling (#17233).

**`apply_patch`.**
- A freeform/custom tool constrained by a Lark grammar: `*** Begin Patch` / `*** Add File:` / `*** Delete File:` / `*** Update File:` [`*** Move to:`] / `@@ [context]` hunks with ` `/`-`/`+` lines / `*** End of File` / `*** End Patch`.
- No line numbers. 3 lines of context. Nested `@@ class X` / `@@ def y` headers to disambiguate. Relative paths only.
- OpenAI models are trained on it. Other models fail often (Grok 4 50.7% and GLM-4.7 46.2% patch failure in Can Bölük's benchmark).

**Sandbox.** No VMs/containers; uses native OS sandboxing on the user's real environment.
- **macOS**: `sandbox-exec` with SBPL from `(deny default)`.
- **Linux**: vendored **bubblewrap** + seccomp-bpf (Landlock now legacy). `--unshare-net/ipc/pid`, `no_new_privs`, deny paths via `--ro-bind-data`.
- **Windows**: MXC.
- **Permission profiles**: `:read-only`, `:workspace` (write workspace; `.git`, `.codex`, `.agents`, `.aws` read-only; network off), `:danger-full-access`, plus custom `[permissions.<name>]` with read/write/deny globs.
- **Network**: off, full, or via `codex-network-proxy` (HTTP+SOCKS5, domain allow/deny, unmatched domains can be suspended pending approval). Children inherit the sandbox.
- `codex sandbox --permission-profile X -- cmd` tests a profile.
- Per-command escalation: `sandbox_permissions: use_default | with_additional_permissions | require_escalated` (+ `justification`).

**Approvals.** `approval_policy`: `on-request` … `never`. `untrusted` was retired in v0.149; per-project `trust_level` replaces it. Also a granular policy.
- **Guardian** = auto-review of approval requests by a model (`--approve-for-me`, `approvals_reviewer = auto_review`).
- Untrusted directories don't load project config, MCP or AGENTS.md (v0.150/0.169).

**Context.**
- Auto-compaction (`model_auto_compact_token_limit`, `compact_prompt`), remote/encrypted compaction via the provider.
- `/compact`.
- Context windows 272K–500K for GPT-6.x.

**Sessions.** Rollout JSONL *(prior knowledge)*.
- `codex resume`; `codex exec resume` restores sandbox permissions, cwd and network approvals; `codex exec fork`.
- `/import` brings in Claude Code and Cursor sessions (v0.145).

**Headless.** `codex exec --json`, `--output-schema`, app-server (`--remote`), hooks (PreToolUse with `onFailure=block`, PreModelRequest, Interrupt...). MCP client only: `codex mcp-server` was removed in v0.154. Lazy stdio MCP startup. Per-tool `output_token_limit`.

**Code Mode.** `exec` runs JS in an in-process V8 runtime with `tools.*`, `wait(cell_id)`, `yield_control`, `store/load` (openai/codex#15276).

**Memories.** v2 default (`~/.codex/memories_v2/`).

**What it does well.** Real PTY sessions with yield/poll. Rigorous cross-OS sandbox with a domain-filtering proxy and named profiles. Explicit escalation requests with justification. A trained-in patch grammar. Resume/fork that restores permissions.

### 1.3 OpenCode (anomalyco, formerly sst) — v2, Nov 2026

Sources: https://opencode.ai/docs/tools/, /snapshots/, /permissions/, `packages/opencode/src/session/compaction.ts`, issues #45199, #59321, #21208.

**Tools.**
- **Files**: `read` (numbered lines, 2,000 lines / 50 KiB per page, lines >2,000 chars shortened; images/PDF up to 20 MiB; directories give a non-recursive listing), `glob`/`grep` (default limit 100, 30 s timeout), `edit` (`oldString`/`newString`/`replaceAll`, exact once), `write`, `patch` (Codex format, **only for GPT models**).
- **Commands**: `shell` (`command`, `workdir`, `timeout` ms default 2 min, `background` → notify on completion; large output shortened, full output kept in a managed file).
- **Web/interaction**: `webfetch`, `websearch`, `question` (multi-choice with free-form always allowed), `skill`.
- **Automation**: `subagent` (always background, returns a `sessionID` you can pass again to continue the same child; default nesting depth 1), `execute` (Code Mode JS, `fetch` only, no fs), worktree tools, session rename/move.
- **Browser**: a namespace in the desktop app.
- **No todo tool and no LSP tool listed in v2.**

**Edit history.**
- v1 had a chain of fuzzy "replacers": Simple → LineTrimmed → BlockAnchor (Levenshtein similarity) → WhitespaceNormalized → IndentationFlexible → ContextAware...
- These caused silent wrong-location edits (#1261, #2433).
- v2: "The fuzzy BlockAnchorReplacer and its similarity scoring no longer exist... uses exact matching with limited punctuation and whitespace normalization" (#45199).

**Snapshots/undo.** For each model step, a git-based snapshot is taken before the model call and after the step. This **includes changes made by shell commands** inside the active dir: tracked + non-ignored untracked files ≤2 MiB.
- `/undo` restores files and **puts the removed prompt back in the composer for editing**; `/redo` cancels.
- Documented as "a convenience, not a transaction".

**Compaction.**
- `prune`: walk backwards, protect the last 40k tokens of tool output (`PRUNE_PROTECT`), erase older tool outputs if >20k is prunable, skip `skill` results. Then summarize.
- Complaints: thresholds are too aggressive for 1M models (#21208, #16285).
- **Data-loss bug #59321**: read results replaced with "[Old tool result content cleared]", so the agent edits from stale or partial content.

**Permissions.** Ordered rules: `{action, resource, effect: allow|ask|deny}` (e.g. allow `git status`, ask shell, deny `git push`).

**Architecture.** Client/server (`opencode serve` HTTP API + SDK), many providers via models.dev, share links, `opencode run` headless *(prior knowledge for some)*.

**What it does well.** Per-step worktree snapshots that cover bash changes. Undo that returns the prompt for editing. Resumable background subagent sessions. Ordered allow/ask/deny rules. Model-routed edit tool. The honesty of deleting fuzzy matching.

### 1.4 Aider

Sources: https://aider.chat/docs/more/edit-formats.html, /docs/repomap.html, /docs/usage/modes.html; *(prior knowledge for numbers)*.

- **No tool calling.** The model emits edit blocks in text, in one of these formats:
  - `whole`: full file.
  - `diff`: SEARCH/REPLACE blocks in fences.
  - `diff-fenced`: path inside the fence, for Gemini.
  - `udiff`: unified-diff-ish, no line numbers, applied flexibly. The 2023 study found it made GPT-4 Turbo "3x less lazy".
  - `editor-diff` / `editor-whole`: slimmed prompts for architect mode.
- **Format choice alone swung GPT-4 Turbo from 26% to 59%** on aider's benchmark (cited by stencil.so).
- **Architect/editor split.** A reasoning model proposes; an editor model emits edits.
- **Repo map.** tree-sitter extracts definitions and references, builds a graph, ranks it (PageRank-style), and fits it into a token budget (`--map-tokens`, ~1k default). Sent with every request; expands when no files are added.
- **Git integration.** Auto-commit every edit with a generated message; `/undo` reverts the last aider commit; dirty files are committed first.
- Lint+test loop (`--lint-cmd`, `--test-cmd`, auto-fix). `/add`/`/drop` explicit file context. Watch mode (`AI!` comments in the editor). Prompt caching.
- **What it does well.** Explicit user-curated context. Repo map. Git as the undo system. Rigorous public edit-format benchmarking (polyglot leaderboard).

### 1.5 Cline / Roo Code

Sources: https://docs.cline.bot/tools-reference/all-cline-tools, cline CLI README, Roo-Code repo README/CHANGELOG.

**Cline (now "ClineCore" SDK shared by VS Code, JetBrains, CLI and Kanban).**
- Built-ins: `read_files`, `search_codebase`, `run_commands`, `fetch_web_content`, `apply_patch` | `editor`, `skills`, `ask_question`, `submit_and_exit`.
- **"A session offers `editor` or `apply_patch`, never both"**: `apply_patch` for GPT/Codex/openai-native models, `editor` for others. Plan mode offers neither.
- Legacy names: `read_file`, `replace_in_file` (SEARCH/REPLACE blocks), `execute_command`.
- Historical design *(prior knowledge)*: XML tools in the system prompt, later native tool calling.
- **Plan/Act modes.** Human approval of each action with a diff view. Shadow-git checkpoints. `.clinerules`. Memory-bank convention.
- CLI: TUI on OpenTUI, `--json` NDJSON, yolo default for one-shot runs, `--zen` sends to a background daemon.
- Changelog: "Prevent infinite retry loops when replace_in_file fails repeatedly" (3.54). Edit-retry loops are a real failure mode.

**Roo Code** (Cline fork; custom modes, Orchestrator/"boomerang" subtasks, `apply_diff` with line hints).
- **Shut down May 15, 2026** to pivot to the cloud agent "Roomote". Community forks: ZooCode, Kilo.
- Before that it removed `diffEnabled`/`fuzzyMatchThreshold` because "native tool calling makes these controls unnecessary".

**What they do well.** Approve-with-diff UX for cautious users. Plan/Act separation. Mode-scoped tool sets and prompts (Roo). Shadow-git checkpoints.

### 1.6 goose (Block → AAIF / Linux Foundation)

Sources: https://github.com/aaif-goose/goose `crates/goose/src/agents/platform_extensions/developer/mod.rs`, goose-docs.ai subagents/subrecipes.

- **MCP-first**: every capability is an "extension".
- Developer extension tools: `write`, `edit` (before/after, "must match exactly and uniquely. Use empty after text to delete"), `shell`, `tree`, `read_image`. **There is no read tool**; reading is via shell (issue #10298 asks for one).
- `shell` returns **stdout and stderr as separate fields, each capped at 2,000 lines, overflow saved to a temp file**.
- `tree` = "List a directory tree with line counts. Traversal respects .gitignore" — a cheap orientation primitive.
- **`summon` platform extension → `delegate` tool** for subagents. A completed delegate can be resumed with follow-up instructions and keeps its context. Sequential or parallel. `GOOSE_SUBAGENT_MAX_TURNS`.
- Recipes / subrecipes: parameterized YAML workflows; each subrecipe becomes a tool running in an isolated session; no nesting.
- Permission modes: autonomous (default), manual, smart approval, chat-only. Subagents only in autonomous.
- oi-kit SDK; ACP backend for editors (Zed etc.).
- **What it does well.** Clean MCP-everything architecture. Recipes as shareable parameterized agents. Separate stdout/stderr with overflow to file. `tree` with line counts.

### 1.7 Amp (Amp Inc, ex-Sourcegraph)

Sources: https://ampcode.com/news/neo (May 6, 2026), /news/handoff (2025-10-23), /docs/models-and-subagents.

- **Handoff vs compaction flip-flop.**
  - Oct 2025: compaction removed in favor of **Handoff**. The agent extracts a goal-specific prompt + file list into a new thread, shown as an editable draft. Rationale: compaction "encourages long, meandering threads... stacking summary on top of summary".
  - May 2026 rebuild ("Neo"): "**So handoff is out. Compaction is in.**" Compaction runs at 90% usage. Referencing older threads by reading them still works.
- **Permissions removed by default.** The old `--dangerously-allow-all` is now the default. Reason: "It's near-impossible to determine statically whether a tool invocation will be destructive or not." Policy moved into the Plugin API.
- **Plugin API**: `amp.on(...)` events, `registerTool`, `registerCommand`, UI prompts, `amp.ai.ask()` classification with confidence.
- **Queuing by default.** Messages sent while the agent works are queued. Steering delivers a queued message "at the next tool result". Esc Esc interrupts.
- Removed: file rollback, user-invokable skills, themes, `$` bash.
- Philosophy: "Do not build for what once was... Amp should not make you work like it's still 2025."
- Subagents: `Task` (can receive follow-up tasks with full prior context; **can be steered while running**; compacts itself), `Read Thread`. Oracle / Librarian / Finder are now plugins that can run on another model (Oracle = second-opinion reviewer that never edits; Librarian clones external repos to /tmp).
- Remote control of threads from the web. Thread sharing. Agent-to-agent ("orbs" = cloud envs).
- **What it does well.** Ruthless pruning tied to model capability. Steering at tool-result boundaries. Steerable and re-taskable subagents. A second-model "oracle" tool. Server-side threads that can be referenced across sessions.

### 1.8 pi (Mario Zechner; now earendil-works/pi)

Sources: https://mariozechner.at/posts/2025-11-30-pi-coding-agent/, earendil-works/pi README and docs/compaction.md.

**Thesis.** System prompt + tool definitions **< 1,000 tokens**. Four tools only: `read` (path, offset, limit; 2,000 lines default; images), `write`, `edit` (`oldText`/`newText` exact), `bash` (command, optional timeout, **no default timeout**). Optional read-only `grep`/`find`/`ls`. AGENTS.md (global + project) appended.

**Deliberate omissions.**
- No todos ("generally confuse models more than they help"; use TODO.md).
- No plan mode (use PLAN.md; full observability).
- **No MCP** (Playwright MCP ≈13.7k tokens, Chrome DevTools MCP ≈18k; use CLI tools + READMEs read on demand).
- No background bash (use tmux; observable, user can attach).
- No subagents (spawn `pi --print` via bash; "black box within a black box").
- **YOLO by default** ("security measures in other coding agents... are mostly security theater").

**Engineering wins.**
- **Split tool results**: `output` for the LLM, `details` for the UI.
- Partial JSON parsing of streaming tool args.
- Abort everywhere with partial results.
- Cross-provider context handoff.
- **Message queuing** (one-at-a-time or all).
- Scrollback-native differential-rendering TUI with synchronized output (`CSI ?2026h/l`), so no flicker.
- JSONL sessions with id/parentId **tree branching** (`/tree`), HTML export, print/JSON/RPC modes, SDK.

**Since then.**
- Compaction added. Trigger `contextTokens > contextWindow - reserveTokens(16384)`. Keep the last 20k tokens. Never cut at a tool result.
- Structured summary: Goal / Constraints & Preferences / Progress (Done/In Progress/Blocked) / Key Decisions / Next Steps / Critical Context + cumulative `<read-files>`/`<modified-files>`.
- Tool results truncated to 2k chars when serialized for the summarizer. Serialized as `[User]:`/`[Assistant]:` text so the model doesn't continue the conversation.
- Branch summarization on `/tree` navigation.
- `context_edit` omissions to drop failed attempts.
- Overflow / `stopReason:"length"` triggers one compact-and-retry.
- Extensions (TS), skills, packages, per-model compaction overrides.
- Terminal-Bench 2.0 with Opus 4.5 placed competitively (Dec 2025).

**What it does well.** Proof that a tiny prompt + 4 tools is competitive. Total context observability. Tree sessions. Split LLM/UI tool results. Flicker-free scrollback TUI. Extension-first instead of feature-first.

### 1.9 oh-my-pi (omp) and hashline — edit-format research

Sources: https://stencil.so/blog/the-harness-problem (Can Bölük, 2026-02-12), https://cowboy.rs/guides/hashline-edit.html, anthropics/claude-code#25775.

**Hashline.**
- `read`/`grep` output tags each line as `LINE:HASH|content`, e.g. `2:f1|  return "world";`. The hash is a 2–3 char content hash; one implementation uses the FNV-1a low byte.
- Edits reference anchors: replace `start[..end]`, `insert_before`/`insert_after`, `delete`.
- **Every referenced hash is validated against a fresh read before anything is applied.** Any mismatch rejects the whole edit and tells the model to re-read.
- Ops are applied bottom-up. Trailing newline is preserved. An atomic cksum check is done at write time.

**Benchmark.** 16 models × 180 React-mutation tasks × 3 runs.
- "patch is the worst format for nearly every model, hashline matches or beats replace for most, and the weakest models gain the most".
- Δ vs str_replace: Claude Sonnet 4.5 +3.3pp, Haiku 4.5 +11.3pp, Gemini 3 Flash +11.3pp, GPT-5.2 Codex −0.4. Output tokens −20–60%.
- Grok Code Fast went from 6.7% to 68.3% (vs patch).
- v2 binds hunks to a whole-file hash (`[path#tag]` headers).

**Other points.** Notes that Claude Code "leaks raw JSONL from sub-agent outputs". Also a Claude Code feature request (#25775). The benchmark cites the JetBrains Diff-XYZ and EDIT-Bench papers: no single format dominates.

**Takeaway for us.** For Claude, str_replace is already near the top (trained in). Hashline-style **freshness anchors** add stale-read safety and token savings. The anchor/validation idea can be layered onto str_replace without changing the model-facing format much.

### 1.10 Gemini CLI (Google)

Sources: https://google-gemini.github.io/gemini-cli/docs/tools/file-system.html, geminicli.com changelogs, PR #20033.

- **Tools**: `list_directory`, `read_file` (absolute path, offset/limit, ~2,000 lines, truncation header `[File content truncated: showing lines 1-100 of 500 total lines...]`), `write_file` (diff confirmation), `glob` (newest first), `search_file_content` (git grep → grep → JS), `replace`, `read_many_files`, `run_shell_command`, `web_fetch`, `google_web_search`, `save_memory`, write_todos *(prior knowledge)*.
- **`replace`**: exact `old_string` with "at least 3 lines of context", empty `old_string` creates a file.
  - **When the match fails or is ambiguous, an LLM self-correction pass (`ensureCorrectEdit`) rewrites old/new_string.**
  - `expected_replacements` was replaced by `allow_multiple` boolean in v0.31 (Feb 2026).
  - Tool definitions vary by model ("default-legacy" vs "gemini-3").
- Checkpointing via a shadow git repo before file-modifying tools, `/restore` *(prior knowledge)*.
- Sandbox: macOS Seatbelt profiles or Docker/Podman (rootless `--userns=keep-id`).
- **Plan Mode on by default since v0.34** (Mar 2026), with built-in research subagents. Autonomous plan execution headless (v0.63).
- Bounded tool outputs and inline-data eviction (v0.63/v0.69).
- GEMINI.md, extensions (consent flow shows tools and hooks, v0.73), `--output-format json`.
- Replaced by **Antigravity CLI for free/Google One users on 2026-06-18**.
- **What it does well.** LLM-assisted edit repair (rescues near-misses at the cost of an extra call). Docker sandbox option. Plan mode with research subagents.

### 1.11 OpenHands (software-agent-sdk, "V1")

Sources: https://github.com/OpenHands/software-agent-sdk, `openhands-tools/openhands/tools/terminal/definition.py`, docs.openhands.dev/sdk/guides/context-condenser.

- **Tools**: `TerminalTool`, `FileEditorTool`, `TaskTrackerTool`, browser, delegate.
  - FileEditor *(prior knowledge)*: `view` (cat -n; dirs 2 levels), `create`, `str_replace`, `insert`, `undo_edit`. This is the lineage of Anthropic's SWE-bench editor.
- **TerminalTool** is a persistent tmux session.
  - `command` can be empty "to view additional logs when the previous exit code is `-1`".
  - `is_input: true` sends input/keys (`C-c`, `C-d`, arrows, `TAB`, ...) to the running process.
  - `timeout` (hard). Without one, the command "pause[s] and ask[s] for confirmation when it produces no new output for N seconds" (soft no-change timeout → `exit_code -1`).
  - `reset: true` recreates the session.
  - Recent bugs: tmux pool sending Ctrl-C to running commands (#6651); Windows hang (#19325). Persistent shells are fragile.
- **Condensers**: `LLMSummarizingCondenser(max_size, keep_first)` replaces dropped events with a summary. Pluggable.
- **Security**: `LLMSecurityAnalyzer` rates action risk + `ConfirmRisky()` confirmation policy. Docker runtime sandbox.
- Event-sourced conversation state, CodeAct heritage (actions as code), stuck detection *(prior knowledge)*.
- **What it does well.** Persistent interactive terminal semantics (soft timeout + input mode). Pluggable condensers. Risk-rated confirmations. SDK-first, container-native.

### 1.12 SWE-agent / mini-swe-agent (Princeton/Stanford)

Sources: https://raw.githubusercontent.com/SWE-agent/mini-swe-agent/main/README.md; SWE-agent paper arXiv 2405.15793 *(prior knowledge for ACI details)*.

**SWE-agent (2024) "Agent-Computer Interface".**
- Custom commands: file viewer windowed at ~100 lines with line numbers, `scroll_up`/`scroll_down`/`goto`.
- Search commands with capped, summarized results.
- `edit` with a **linter guardrail that rejects syntactically invalid edits**.
- Collapsed old observations.
- Thesis: interface design matters as much as the model.

**mini-swe-agent v2.**
- "**Does not have any tools other than bash** — it doesn't even need to use the tool-calling interface".
- "Executes actions with `subprocess.run` — every action is completely independent (as opposed to keeping a stateful shell session)" — "a big deal" for stability and sandboxing (swap in `docker exec`).
- "Completely linear history" (trajectory == messages).
- ~100-line agent class. >74% SWE-bench Verified. Used by Meta, NVIDIA, IBM...
- Claims to beat Claude Code and Codex on DeepSWE. Powers Ramp SWE-Bench.

**What it does well.** The baseline that keeps everyone honest. Stateless exec = trivially sandboxable and reproducible. Trajectory browser. A great RL/eval harness.

### 1.13 Cursor (agent, cloud agents, SDK)

Sources: https://cursor.com/blog/dynamic-context-discovery (2026-01-06), /blog/continually-improving-agent-harness (2026-04-30), /blog/instant-apply, /blog/semsearch.

**Edit.**
- Historically: a fine-tuned apply model (~70B) merging "lazy" `// ... existing code ...` drafts. Their own post says full rewrites beat aider-like diffs for files under 400 lines.
- Now: "**we provision each model with the tool format it had during training**" (patch for OpenAI, string replacement for Anthropic).

**Removed guardrails.** Lint/type errors after every edit, rewriting too-short reads, capping tool calls per turn. Also removed static context: folder layout, semantic snippets, compressed attachments. Kept: OS, git status, current and recently viewed files.

**Dynamic context discovery** ("files as the universal abstraction"):
1. Long shell/MCP outputs are written to files (the agent `tail`s / reads more).
2. **After summarization the agent gets a reference to the full history file** and can search it.
3. Skills discovered on demand.
4. **MCP tool descriptions synced to a folder per server**; only names are in static context. This cut total tokens **46.9%** in runs that used MCP (A/B).
5. Integrated terminal output synced to files so the agent can grep long-running server logs.

**Harness ops.**
- Tool errors classified (`InvalidArguments`, `UnexpectedEnvironment`, `ProviderError`, `UserAborted`, `Timeout`). Unknown errors are treated as harness bugs. Per-tool, per-model anomaly alerts. "2–3 nines" tool reliability.
- **Keep Rate** (share of agent code still present later). LLM-classified user sentiment.
- "context rot" from errors left in context; "context anxiety" quirk.
- Mid-chat model switching is out of distribution; advice: one model per conversation, use subagents for other models.

**Product.** Semantic code search (embeddings). Cloud/background agents on VMs (self-hosted option, computer use). Subagents, skills (2.4). Cursor SDK (TS).

**What it does well.** Data-driven harness tuning at scale. Files-as-context. Pass-by-reference outputs. Per-model tool provisioning. Semantic search.

### 1.14 Crush (Charm)

Sources: https://github.com/charmbracelet/crush `internal/agent/tools/*` (terminal.md, edit.md, recall.go, diagnostics.go, view.go), docs/configuration/03-permissions.md.

**Tools** (files in `internal/agent/tools`): `bash`, `terminal`, `view`, `ls`, `glob`, `grep`/`rg`, `search`, `sourcegraph`, `edit`, `multiedit`, `write`, `download`, `fetch`, `diagnostics`, `references`, `todos`, `question`, `recall`, plus LSP edit tools (`lsp_replace_symbol`, `lsp_rename`) and MCP.

**`view`/`edit`/`multiedit` append LSP diagnostics** to the result. They wait up to 300 ms after view and 5 s after edit. Some slowness was reported (v0.46.1).

**`edit`.** Exact find/replace. "If old_string differs from the file only in whitespace, the matching lines are still edited and new_string is re-indented to the file's style; the response says when this happened, so verify." It also points to `lsp_replace_symbol` for whole functions and `lsp_rename` for renames.

**`terminal` tool** — a shared real PTY with the user:
- start/read/write/paste/kill/handover/take.
- Keyboard ownership: user-held by default; with `wait:false` the agent drives and the user watches read-only.
- `wait_for` returns when exact text (e.g. `Password:`) appears.
- Named keys and mouse events.
- "**Hand the keyboard over instead of asking the user to type a secret into the chat**".
- Each write is permissioned, except navigation-only writes after the first approval.
- "Private terminals hidden from the agent" (Dec 10, 2026).

**Compaction ledger + `recall(id)`.**
- Checkpoint summaries list memory entries with IDs, kinds, relevance and **source message IDs**.
- `recall` returns the entry (active/dropped) and quotes its source messages (≤4k chars per part), because "The transcript is the only place an exact quote, path, or error string still exists".
- Only registered when memory exists, so there's no prompt cost otherwise.

**Permissions.**
- `allowed_tools`. Deny hides the tool entirely.
- **Bash read-only auto-allow only when the parsed command is "provably inert"**. Redirection, assignment, substitution, pipeline or a mutating argument falls back to a prompt.

**What it does well.** LSP-in-the-loop. Shared human/agent terminal with handover. Provenance-linked compaction. Parse-based inert-command detection.

### 1.15 Anthropic's own harness research (context for "how Claude wants to be run")

- **Effective harnesses for long-running agents** (2025-11-26). Initializer agent + coding agent, incremental progress, progress files, clean state at session end. https://www.anthropic.com/research/effective-harnesses-for-long-running-agents
- **Harness design for long-running apps** (2026-03-24). https://www.anthropic.com/research/harness-design-long-running-apps
  - Planner / generator / evaluator.
  - "Context anxiety" in Sonnet 4.5 needed resets; Opus 4.5 didn't.
  - Self-evaluation is too generous, so use a separate skeptical evaluator driven via Playwright with hard thresholds.
  - With Opus 4.6, sprints were removed and the evaluator moved to one end pass.
  - "every component in a harness encodes an assumption about what the model can't do on its own."
  - Retro game: solo 20 min / $9 broken vs harness 6 h / $200 working.
- **Managed Agents: decoupling brain from hands** (2026-04-08). https://www.anthropic.com/research/managed-agents
  - Stateless harness + durable session log (`emitEvent`, `wake(sessionId)`).
  - "The session is context storage, not the context window" — query with `getEvents()` positional slices.
  - Sandboxes as tools via `execute(name, input) → string`; a dead sandbox becomes a tool error.
  - **Credentials never in the sandbox** (git configured at init, MCP via vault proxy).
  - Lazy provisioning cut p50 TTFT ~60%.
- **API features relevant to a Messages-API harness** (https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-reference):
  - `text_editor_20250728` (`str_replace_based_edit_tool`: view/str_replace/create/insert, `max_characters`), `bash_20250124`, `memory_20250818`.
  - `tool_search_tool_{regex,bm25}_20251119` + `defer_loading` (cache-preserving).
  - `code_execution_20260120+` with **programmatic tool calling** (`allowed_callers`).
  - `input_examples`, `strict`, `eager_input_streaming`, `advisor_20260301`, web search/fetch `_20260318`.
  - **Async tools: return `tool_result` with `status:"running"`, later a final result; declare `wait_20261101`.** Supported on claude-opus-5-5 et al. https://platform.claude.com/docs/en/agents-and-tools/tool-use/async-tools

### 1.16 Others worth knowing (brief)

- **Terminus 2** (Terminal-Bench reference agent): the model only drives a tmux session via keystrokes. Competitive across models (cited in the pi post).
- **Factory Droid, Kimi CLI, Qwen Code, Antigravity CLI** exist. Not researched in depth here.
- **ACP (Agent Client Protocol)** is the de facto editor↔agent protocol (goose, Gemini, others). Codex can import Claude Code/Cursor sessions. AGENTS.md is the cross-tool instruction file (Codex docs cite >60k projects).

---

## 2. Cross-cutting comparison

### 2.1 File edit formats

| Harness | Format | Match policy | Notes |
|---|---|---|---|
| Claude Code | `Edit` old/new_string (+`replace_all`), `Write` | exact, unique | stale-file edit allowed if unique match; Bash `cat`/`rg` counts as a read |
| Codex | `apply_patch` (Lark grammar, freeform) | context lines, `@@` scope headers, no line numbers | trained-in for GPT; poor for others |
| OpenCode v2 | `edit` (exact, limited normalization), `patch` for GPT only | exact once | removed fuzzy replacers after wrong-location bugs |
| Aider | whole / SEARCH-REPLACE / udiff / editor-* (text, no tool calls) | flexible apply | format benchmarked per model |
| Cline | `editor` or `apply_patch` (never both), routed by model | — | legacy SEARCH/REPLACE `replace_in_file` |
| goose | `edit` before/after, `write` | exact + unique | empty `after` deletes |
| pi | `edit` oldText/newText, `write` | exact | hashline via extensions |
| omp | **hashline** `LINE:HASH` anchors | hash-validated, whole edit rejected on mismatch | +3–11pp vs replace on Claude models |
| Gemini CLI | `replace` old/new + `allow_multiple` | exact, then **LLM self-correction** | ≥3 lines context advised |
| OpenHands | `str_replace_editor` view/create/str_replace/insert/undo_edit | exact unique | origin of Anthropic text_editor shape |
| SWE-agent | line-range `edit` + **lint gate** | line numbers | rejects syntax-breaking edits |
| Cursor | per-model: string replace (Claude) / patch (GPT); legacy apply model | — | "provision each model with the tool format it had during training" |
| Crush | `edit`/`multiedit` + whitespace-tolerant re-indent (reported) + `lsp_replace_symbol`/`lsp_rename` | exact, whitespace-tolerant | LSP diagnostics appended |

### 2.2 How files are shown

| Harness | Line numbers | Default window | Big-file behavior |
|---|---|---|---|
| Claude Code | yes (`N→`) | 25k tokens/call, 256 KB whole-file cap | `PARTIAL view` notice + offset/limit; `allow_large` |
| pi | no *(prior knowledge)* | 2,000 lines | offset/limit |
| OpenCode | yes | 2,000 lines / 50 KiB; lines >2,000 chars cut | paging |
| Gemini CLI | header | ~2,000 lines | `[File content truncated: showing lines 1-100 of 500...]` |
| Crush | yes | offset/limit | "(File has more lines. Use 'offset'...)" + LSP diagnostics |
| SWE-agent | yes | 100-line window | scroll/goto |
| goose, Codex | — | via `cat`/`sed` in shell | shell output caps |
| hashline | `N:HH|` | — | anchors double as freshness tokens |

### 2.3 Shell

| Harness | Model | Timeout | Output handling | Long-running |
|---|---|---|---|---|
| Claude Code | new process per call; cwd carries (exit 0, in-project), env doesn't | 2 min default / 10 min max | ≤30k inline; else file + 2k preview; failures head+tail 10k | **auto-move to background at timeout**; `run_in_background`; `Monitor` |
| Codex | PTY sessions (`tty`), unified exec | `yield_time_ms` 10 s (250–30,000) | `max_output_tokens` 10k; `original_token_count` | returns `session_id`; poll/input via `write_stdin` |
| OpenHands | persistent tmux | soft no-output timeout → exit −1 | — | empty cmd = more logs; `is_input` keys; `reset` |
| mini-swe-agent | `subprocess.run`, stateless | per config | — | none; "a big deal" for stability |
| pi | sync bash | none by default | — | tmux by convention |
| goose | shell | — | stdout/stderr separate, 2,000 lines each, overflow → temp file | — |
| OpenCode | shell | 2 min | shortened; full kept in managed file | `background` + completion notify |
| Crush | bash + **shared `terminal`** | — | truncated like bash | handover/take keyboard; `wait_for` text |
| Cursor | terminal | — | **output synced to files** | grep server logs |

### 2.4 Context management

| Harness | Mechanism |
|---|---|
| Claude Code | auto-compact (per-model thresholds, `/autocompact`), focused `/compact`, partial summarize via `/rewind`, documented survival set, subagents, deferred MCP tools, outputs to file |
| Codex | auto-compact (`model_auto_compact_token_limit`), encrypted remote compaction, per-tool output token limits |
| OpenCode | prune old tool outputs (protect last 40k) then summarize; stale-read data-loss bug |
| pi | structured summary + cumulative file lists, keep last 20k, branch summaries, `context_edit` omissions, overflow compact-and-retry |
| Amp | handoff (2025) → compaction at 90% (2026); read other threads on demand |
| Cursor | outputs and history as files; agent searches history after summarization |
| Crush | ledger entries with source pointers + `recall` |
| OpenHands | pluggable condensers (LLMSummarizing, keep_first) |
| Aider | user-curated `/add` + ranked repo map + history summarization |
| Anthropic Managed Agents | full event log outside the window; harness selects slices (`getEvents`) |

### 2.5 Permissions / sandbox

| Harness | Default | Mechanism |
|---|---|---|
| Claude Code | **auto mode** (classifier) | modes, allow/ask/deny rules, Seatbelt/bwrap sandbox, hooks, never-auto-approve list |
| Codex | workspace-write + on-request | Seatbelt / bwrap+seccomp / MXC, profiles, network proxy with domain rules, escalation requests with justification, Guardian auto-review |
| Gemini CLI | confirm writes/shell | Seatbelt profiles or Docker/Podman |
| OpenHands | Docker | LLM risk analyzer + ConfirmRisky |
| goose | autonomous | manual / smart approval modes |
| Crush | prompt | allowlist; deny hides tool; parse-based inert bash auto-allow |
| OpenCode | rules | ordered allow/ask/deny on action+resource |
| Cline | approve each (IDE); yolo (CLI one-shot) | auto-approve toggles |
| pi, Amp | **YOLO** | containers/plugins if you want policy |

### 2.6 Checkpoints / undo

| Harness | Approach | Shell side effects covered? |
|---|---|---|
| Claude Code | per-prompt snapshots of file-tool edits (100 kept, ~30 days) | no (only on files Claude already edited) |
| OpenCode | per-step git snapshots of active dir, `/undo` returns the prompt | **yes, inside the dir** (tracked + untracked ≤2 MiB) |
| Cline, Gemini | shadow git repo | partially *(prior knowledge)* |
| Aider | real git commits per edit | yes (it's git) |
| Amp | **removed** file rollback (May 2026) | — |
| Codex | relies on git + sandbox | no first-class rewind found in sources reviewed |

### 2.7 Subagents, plans, sessions, headless, MCP

- **Subagents.**
  - Claude Code: background by default, forks, teams, Workflow.
  - Codex: multi-agent v2 on by default.
  - OpenCode: always background, resumable by `sessionID`.
  - Amp: Task is re-taskable and steerable; oracle/librarian plugins on another model.
  - goose: `delegate`, resumable.
  - Gemini: research subagents in plan mode.
  - Cursor: different model allowed.
  - Crush: agent tool.
  - pi: none (spawn itself via bash).
  - mini: none.
- **Todo/plan tools are fading.** Claude Code off for new models. Codex `update_plan` opt-in. OpenCode v2 has none. pi never had one. Still present: Crush `todos`, OpenHands `TaskTracker`. **Plan *modes* persist**: Claude Code, Gemini (default on), Cline Plan/Act. pi/Amp say "write a PLAN.md".
- **Sessions.** JSONL (Claude Code, Codex, pi tree), server DB (OpenCode, Amp threads). Resume + fork in Claude Code, Codex and pi. Codex imports other harnesses' sessions.
- **Headless.** Claude Code `-p --output-format stream-json` + Agent SDK. Codex `exec --json --output-schema` + app-server. pi print/JSON/RPC. OpenCode server + SDK. Gemini `--output-format json`. Cline `--json` NDJSON. goose ACP.
- **MCP.** Everyone except pi, Aider (no native MCP, *prior knowledge*) and mini-swe-agent. Lazy/deferred tool loading has converged: Claude Code ToolSearch, Codex lazy stdio startup, Cursor folder sync.
- **System prompt size.**
  - pi < 1k tokens incl. tools.
  - Claude Code ~4.2k system prompt (illustrative figure in docs) + tool definitions.
  - Codex prompt.md moderate *(prior knowledge)*.
  - OpenCode ships model-specific prompts. Its Claude prompt is "a cut-down version" of Claude Code's (pi post).

---

## 3. Synthesis

### 3.1 Best idea from each

| Harness | Best idea to steal |
|---|---|
| Claude Code | Graded output overflow (inline → file + preview; failures head+tail). **Auto-background at timeout instead of kill.** Documented compaction-survival set. Partial summarize via rewind. Classifier auto mode |
| Codex | **PTY exec that yields a `session_id`** + `write_stdin` polling. Named sandbox permission profiles + domain proxy. Escalation requests carrying a justification |
| OpenCode | **Per-step worktree snapshots incl. shell changes**; `/undo` restores the prompt for editing. Resumable subagent `sessionID`. Ordered allow/ask/deny rules |
| Aider | Ranked **repo map** under a token budget. Git-commit-per-edit as undo. Public edit-format benchmarks |
| Cline / Roo | Plan/Act separation. Diff-review approvals. Mode-scoped toolsets. Explicit retry-loop breaker on failed edits |
| goose | MCP-first extension model. Recipes as parameterized shareable agents. Separate stdout/stderr with overflow file. `tree` with line counts |
| Amp | **Steer at tool-result boundaries**, queue by default. Re-taskable, steerable subagents. Oracle second opinion. "Don't build for what once was" |
| pi | <1k-token prompt + 4 tools. **Split tool result (LLM vs UI)**. Tree sessions + branch summaries. Flicker-free scrollback TUI. Everything inspectable |
| omp / hashline | **Content-hash line anchors that reject stale edits** |
| Gemini CLI | LLM repair pass for near-miss edits. Plan mode with research subagents |
| OpenHands | Soft no-output timeout + `is_input` keys to an interactive process. Pluggable condensers. Risk-rated confirmation |
| mini-swe-agent | **Stateless `subprocess.run`** per action, linear history. Bash-only baseline |
| Cursor | **Files as the context abstraction** (outputs, history, terminals, MCP schemas). Tool-error taxonomy + per-tool, per-model alerting. Keep-rate metric |
| Crush | **Shared terminal with keyboard handover** (secrets never through chat). LSP diagnostics on view/edit. **Compaction ledger with `recall` to source messages**. Parse-based inert-command auto-allow |
| Anthropic research | Separate skeptical evaluator. Durable session log outside the window. Credentials never in the sandbox. Re-test each harness component per model |

### 3.2 Recurring failure modes users complain about

1. **Edit-match failures and retry loops.** Claude Code #3471 (whitespace/tab ambiguity in the Read display), Cline's replace_in_file infinite retries, Codex patch failures on non-OpenAI models (~50%). **Fuzzy matching causes silent wrong-location edits** (OpenCode #1261, #2433), which is worse than a loud failure.
2. **Compaction amnesia.** Instructions forgotten after compaction ("don't delete the file" → deletes again; HN 44911483). Summaries stacked on summaries (Amp's rationale). "Auto compact is the worst" (#13112).
3. **Compaction breaks app-layer state.** Background task handles orphaned (#29193). Subagent outputs lost (#23821, #32099). Agent loses track of running subagents (#32795). OpenCode prune swaps read results for placeholders and **the agent edits from stale content** (#59321).
4. **Opaque subagents.** Zero visibility into the "black box within a black box" (pi). Raw JSONL leaking into the parent (stencil). Can't steer them (Amp now can).
5. **Premature or false completion claims.** "tests now pass" when they don't (HN 44230838). Self-evaluation is too generous (Anthropic harness post). "says all okay if it builds" after edit failures (#3471).
6. **Permission fatigue vs. theater.** Too many prompts, or rules matching command text that are trivially bypassed (Claude Code docs admit Bash rules can be evaded; Amp: "near-impossible to determine statically"). YOLO becomes the norm.
7. **Context bloat from tools.** MCP schemas cost 13–18k tokens per server (pi). Todo-tool reminders. Static repo dumps. Errors left in context cause "context rot" (Cursor).
8. **Long-running processes.** Blocking shells. Forgotten background jobs. Yield/timeout bugs (Codex #17233, #22541). tmux Ctrl-C bugs (OpenHands #6651). Windows hangs.
9. **Instability of the harness itself.** System prompt and tools change every release (cchistory). Flicker in fullscreen/complex TUIs. Prune thresholds untuned for 1M windows (#21208).
10. **Rewind gaps.** Bash-made changes and subagent edits aren't restored (Claude Code docs). Amp removed rollback altogether.
11. **Model-switch weirdness.** History from another model is out of distribution, and you lose the prompt cache (Cursor).
12. **Sycophancy loops.** "You're absolutely right!" after corrections without real changes (HN threads).

### 3.3 What is clearly converging as best practice

1. **Small core toolset.** Shell + read + exact-replace edit + write. Search via shell (`rg`/`find`). Claude Code, Codex, goose, pi and mini all moved here.
2. **Per-model edit format.** str_replace for Claude, apply_patch for GPT (Cursor, Cline, OpenCode). Fuzzy matching is out; loud failure with a precise error is in.
3. **Pass-by-reference for big outputs.** Write to a file, return a path + preview / head+tail + original size (Claude Code, Cursor, goose, OpenCode, Codex `original_token_count`).
4. **Non-blocking long processes.** Background or yielded sessions with IDs. Notify on completion. Deadlines (Claude Code auto-background + Monitor, Codex yield/`write_stdin`, OpenCode `background`). The Anthropic API now supports this natively (async tools + `wait`).
5. **Structured compaction + recoverable history.** Structured summaries (goal/progress/decisions/next/files), keep the recent tail verbatim, never cut between tool_use and tool_result, plus some way to get back to raw history (Cursor, Crush, pi, Managed Agents).
6. **Deferred/lazy tool loading** (tool search, folder-synced schemas, lazy MCP start). Skills as name+description with the body loaded on demand.
7. **Sandbox + model-reviewed approvals instead of per-call prompts.** OS sandbox (Seatbelt/bwrap) with network proxy allowlists, classifier/guardian review for escapes, deny-lists that always win.
8. **Subagents for isolation, with resumable IDs and background-by-default.** Converging on "resume the same child with follow-ups" (OpenCode, goose, Amp, Claude Code SendMessage).
9. **Dropping todo tools for frontier models.** Plans go in files or plan mode instead.
10. **Queue + steer.** Messages queued while the agent works and injected at tool-result boundaries (Amp, pi, Claude Code).
11. **Session tree / fork / resume** as first-class features (pi, Claude Code `/branch`, Codex fork).
12. **AGENTS.md as the shared instruction file.** Untrusted repos don't get to inject config or instructions (Codex v0.150, Claude Code ignores Code Mode env in project settings).
13. **Re-validate harness components with each model.** Remove dead weight (Anthropic, Cursor, Amp all say this explicitly).

### 3.4 Gaps nobody does well (opportunities for a new harness)

1. **Freshness-checked edits on top of the trained format.** Keep Claude's str_replace shape, but have every read return a file version token (content hash). Edits carry it, or the harness tracks it. Reject stale edits with a precise diff of what changed since the read. Tie this to pruning: when a read result is cleared from context, mark that read invalid (prevents OpenCode #59321).
2. **A durable process/job registry that lives in the session log, not the context.** Every background command, monitor and subagent gets a stable ID persisted as events. Re-announce the live jobs after compaction. Use API async tools (`status:"running"` + `wait`) natively. Nobody has this end-to-end yet; Claude Code's orphaned-handle bugs prove it.
3. **Provenance-linked, queryable history as the default context strategy.** Combine Crush's ledger IDs with Managed Agents' `getEvents()`: the summary cites event IDs, and one `history` tool can grep/slice the full transcript, including truncated tool outputs saved to disk. Today it's fragmented (Cursor file reference, Crush recall, pi tree).
4. **Verification as a first-class phase, not a vibe.** A built-in skeptical evaluator pass (fresh context, possibly a different model via the advisor tool) that checks claimed completion against evidence: tests actually run, exit codes, diffs. Anthropic's research shows the value; no CLI ships it as a default "definition of done" gate.
5. **Undo that covers shell side effects.** A per-step worktree snapshot of everything, like OpenCode but repo-wide and including untracked + ignored-but-small files. Plus a timeline UI and "restore files / restore conversation / both". Plus explicit warnings for non-file effects (git push, db, network) that cannot be undone.
6. **Transparent subagents.** Live, inspectable child transcripts, structured returns (JSON schema, not prose blobs), steering mid-flight, and cost/context per child. pi and the stencil post both name this as a pain; Amp is only partway there.
7. **Effect-grounded permissions with honest explanations.** Sandbox-first (Seatbelt on macOS), with escalation requests that carry a justification (Codex) reviewed by a classifier (Claude Code). Credentials never exposed to model-written code (Managed Agents). The user sees *why* something was blocked and what it would touch. No local harness combines all three.
8. **Human/agent shared terminal for interactive and secret steps.** Crush's handover pattern (`wait_for "Password:"`, user types, agent resumes) is rare and directly fixes "agent asks for secrets in chat".
9. **Prompt and tool stability + full context inspection.** Version the system prompt and tool schemas. Show a diff on upgrade. Let the user see every token sent, including reminders and injected rules. pi does inspection; nobody does versioned, diffable prompts.
10. **Cache-aware context engineering with telemetry.** Append-only context mutations, deferred tools that don't break the cache, compaction timed to cache boundaries, and a visible cache-hit rate and $ per turn. Cursor tracks this internally; no CLI surfaces it well.
11. **Harness self-diagnostics.** Cursor-style tool-error taxonomy (InvalidArguments / UnexpectedEnvironment / Timeout / ...) and per-tool failure rates, kept locally, so the harness and the user can spot broken tools. A cheap moat.

---

## 4. Implications for an Anthropic-first harness

These are hypotheses for the design phase, not decisions.

- **Edit tool.** Use the trained `old_string`/`new_string` shape with `replace_all` (mirrors `str_replace_based_edit_tool`), exact match only. Add (a) read-version hashes / stale detection, (b) precise mismatch errors (closest-match hint with line numbers, whitespace visualized: tabs vs spaces), (c) a multi-edit batch per file applied atomically. Avoid fuzzy auto-apply. If whitespace is auto-tolerated, say so loudly (Crush style).
- **Read display.** Line numbers with an unambiguous separator, and make tabs visible if ambiguous (fixes the #3471 root cause). Paging with an explicit "showing X–Y of N lines; next offset=…" footer. Images/PDFs native.
- **Shell.** Stateless per-call process (mini/Claude Code stability) with cwd tracking. Yield after N seconds into a job ID (Codex) instead of blocking. Optional PTY sessions for interactive work. Outputs over budget go to a file + head/tail preview + byte/token counts. Separate stderr when useful. Use API async tools (`status:"running"`, `wait_20261101`) for jobs.
- **Context.** Full event log on disk. Structured compaction with event-ID provenance and a `history`/`recall` tool. Never orphan jobs. Re-inject live jobs and the plan file after compaction.
- **Tools to skip by default.** Todo tool (use a plan file), Glob/Grep (shell `rg`/`fd` are better known to models), huge MCP schemas (defer via tool search).
- **Permissions.** Seatbelt sandbox on macOS by default, network proxy allowlist, classifier-reviewed escalation with justification, deny-list always wins, credentials never in the sandbox env.
- **Verification.** An optional evaluator subagent / advisor pass before "done".

---

## 5. Sources

Primary (read this session):
- Claude Code docs: https://code.claude.com/docs/en/tools-reference · /code-mode · /context-window · /permission-modes · /checkpointing
- Claude Code issues: #3471, #29193, #23821, #32099, #32795, #25775 (github.com/anthropics/claude-code)
- Codex: https://openai.com/index/inside-the-codex-sandbox/ · https://github.com/openai/codex/blob/main/codex-rs/core/src/tools/handlers/shell_spec.rs · https://github.com/openai/codex/blob/main/codex-rs/core/assets/tools/apply_patch.lark · apply_patch_tool_instructions.md (commit b0025f5) · issues #17233, #22541, #15276, #23411 · https://blakecrosley.com/guides/codex (v0.173.0 digest) · https://learn.chatgpt.com/docs/llms-full.txt
- OpenCode: https://opencode.ai/docs/tools/ · /snapshots/ · /permissions/ · compaction.ts (anomalyco/opencode@907b3bc) · issues #1261, #2433, #45199, #59321, #21208, #16285
- pi: https://mariozechner.at/posts/2025-11-30-pi-coding-agent/ · https://github.com/earendil-works/pi (README, docs/compaction.md)
- Hashline: https://stencil.so/blog/the-harness-problem · https://cowboy.rs/guides/hashline-edit.html
- Amp: https://ampcode.com/news/neo · https://ampcode.com/news/handoff · https://ampcode.com/docs/models-and-subagents · https://ampcode.com/chronicle
- goose: https://github.com/aaif-goose/goose (developer/mod.rs, summon.rs) · https://goose-docs.ai/docs/guides/context-engineering/subagents/ · /recipes/subrecipes/ · issue #10298
- Gemini CLI: https://google-gemini.github.io/gemini-cli/docs/tools/file-system.html · https://geminicli.com/docs/changelogs/ · PR #20033
- OpenHands: https://github.com/OpenHands/software-agent-sdk (terminal/definition.py, examples) · https://docs.openhands.dev/sdk/guides/context-condenser · issues #6651, #19325, #7017
- mini-swe-agent: https://github.com/SWE-agent/mini-swe-agent (README v2) · SWE-agent paper https://arxiv.org/abs/2405.15793
- Cursor: https://cursor.com/blog/dynamic-context-discovery · https://cursor.com/blog/continually-improving-agent-harness · https://cursor.com/blog/instant-apply
- Crush: https://github.com/charmbracelet/crush/tree/main/internal/agent/tools (terminal.md, edit.md, recall.go, diagnostics.go, view.go) · docs/configuration/03-permissions.md
- Cline: https://docs.cline.bot/tools-reference/all-cline-tools · https://github.com/cline/cline/blob/main/apps/cli/README.md · CHANGELOG
- Roo Code: https://github.com/RooCodeInc/Roo-Code (README: shut down May 15, 2026)
- Aider: https://aider.chat/docs/more/edit-formats.html · /docs/repomap.html · /docs/usage/modes.html
- Anthropic: https://www.anthropic.com/research/effective-harnesses-for-long-running-agents · /harness-design-long-running-apps · /managed-agents · https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-reference · /async-tools
- Code Mode field study: https://huggingface.co/blog/yuhangzang/code-mode-empirical-study (2026-12-02)
- HN complaint threads: https://news.ycombinator.com/item?id=44911483 · item?id=44230838
