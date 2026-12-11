# tack

an anthropic-first agent harness for the terminal. it's built the way claude would want to be run: a small set of carefully shaped tools, a transcript that is only ever appended to, and autonomy that scales with how *undoable* an action is.

> tack (n.): the gear a horse is harnessed with. also, in sailing, a change of course.

```
$ tack
tack · claude-opus-5-5 · effort high · mode auto · ~/Projects/thing · 20261211-1932-a1b2c3
/help for commands · ctrl-c interrupts

› make the retry logic in src/client.ts use exponential backoff and add a test
```

## why another harness

tack started from what current harnesses do well (see [`research/01-harness-landscape.md`](research/01-harness-landscape.md)) and what makes tools easy for a model to use correctly ([`research/03-agent-tool-ergonomics.md`](research/03-agent-tool-ergonomics.md)). then it uses the Claude API's newest features ([`research/02-anthropic-api-surface.md`](research/02-anthropic-api-surface.md)) instead of building around them.

### 1. the transcript is append-only, and that's enforced, not just a convention

claude's thinking blocks are tied to the exact conversation prefix that produced them, and the prompt cache is a byte-prefix match. both reward one discipline: never edit history. in tack:

- every message is deep-frozen on append, so trying to mutate history throws
- the system prompt and tool set are fingerprinted at session start and re-checked before every request
- per-turn notes for the model (job finished, file changed on disk, plan check-in, workspace restored) go in as **turn-scoped system messages** (`clear_at: "next_user_message"`). they're never injected into earlier turns and then deleted
- effort changes go in as **per-message effort** system messages, so `/effort low` doesn't reset the cache
- messages that haven't been answered yet stay *pending* and are committed together with the reply. if a reply is dropped (ctrl-c, refusal), tack keeps your words and the tool results and discards the reminders. nothing ends up in a state the API would reject
- the base system prompt is byte-identical across every session and project (1h cache). environment and AGENTS.md go into the first user message
- thinking binding runs with `prefix_mismatch_behavior` set explicitly (`drop_block`, or `error` with `--strict`), and any `input_transformations` drop is reported as a tack bug

### 2. autonomy follows reversibility

every tool call is classified by what it can do, not by which tool it is:

| effect | examples | default (`auto` mode) |
|---|---|---|
| `read` | read, grep, `git log`, `ls` | runs, in parallel |
| `local` | edits, builds, tests, `git commit`, `rm` inside the workspace | runs, after a snapshot |
| `process` | global installs, `kill`, `launchctl`, writing outside the workspace | asks |
| `outward` | `git push`, `gh pr create`, `npm publish`, `curl -X POST`, ssh, deploys | asks |
| `destructive` | `sudo`, `rm -rf ~/x`, force-push, `dd`, `mkfs` | always asks (except `yolo`) |

`local` can run freely because tack snapshots the **whole working tree** into a shadow git repo before anything with effects runs. that includes changes made through the shell, which many harnesses miss. your real repo, index and refs are never touched. `/undo` rolls back the last turn, `/rewind` jumps to any checkpoint, and every restore is itself undoable.

modes: `plan` (read-only) · `ask` · `auto` (default) · `review` · `trusted` (+process) · `yolo` (nothing asks, for sandboxes). deny rules from config apply in every mode, yolo included, and a broad allow rule never auto-approves something destructive.

### the reviewer: don't want to answer prompts? let sonnet do it

`--review` / `/mode review` hands every permission prompt to a separate reviewer model (claude sonnet 5.5 by default). it sees your recent messages, what the agent said it was doing, the exact call, tack's classification, and anything denied earlier in the session. it answers in a schema-enforced format: `{decision: allow|deny, risk, reason}`.

- an **allow** runs the call. a **deny** blocks it, and the reviewer's reason goes back to the agent ("force-pushing rewrites published history and wasn't part of the request; fix the test locally and leave pushing to the user")
- you can also hand over a single prompt: answer **`r`** to let the reviewer decide this one, or **`R`** to let it decide from now on
- every verdict shows up inline (`✓ sonnet-5-5 approved …` / `✗ … blocked` + reason) and is logged in the session file
- safety valves: a reviewer that can't decide (refusal, bad output, api error) never approves; it falls back to asking you, or denies when headless. after 3 denials in a row or 20 in total, tack stops letting the agent grind against the reviewer and asks you directly. your deny rules still beat everything
- each review costs about $0.001 to $0.005 and takes 1 to 3 seconds. the reviewer prompt is cached for an hour

configure with `reviewerModel` / `reviewerEffort`.

### models and fast mode

`tack models` (or `/model` with no arguments) lists what your credential can actually use, from the models api. fast-mode support isn't in that api, so tack probes it once per key with a 1-token request: unsupported models answer with a free 400, and no-access shows up as a zero rate limit. the result is cached for a day and stored against a hash of the key, never the key itself. `/model` opens a numbered picker (⚡ = fast-capable, ● = current); `/model <id>` switches directly.

`--fast` / `/fast` turns on fast mode on opus 5.5, fable 5.2 and mythos 5.2: about 2.5x faster output at premium prices ($8/$40 per MTok on opus 5.5, $16/$80 on fable/mythos 5.2). receipts bill by what the api reports actually ran. switching speed or model restarts the prompt cache, and tack refuses a switch that would break the session (e.g. to a model that can't read the system messages already in its history).

### 3. tools designed from the model's side

- **`read`**: `cat -n` line numbers, ranges, and a footer that names the exact `offset` to continue from. also handles images, PDFs, notebooks and directories
- **`edit`**: exact string replacement (the shape claude is trained on), a list of edits applied all-or-nothing, and a short, *reported* normalization ladder for near-misses. if a match isn't unique it lists every matching line; if nothing matches it shows the closest region. if the edit is already in place it says so instead of failing. and it refuses to silently clobber changes you haven't seen
- **`bash`**: a fresh process per call. `cd` carries over only when the command succeeds inside the workspace, stdin is closed, and ANSI codes and progress bars are stripped. long output keeps both head and tail, with the full log saved to a file. **commands that outlive their timeout move to the background instead of being killed**
- **`job`**: background jobs with `ready_pattern` / `notify_pattern`. exits and matches reach the model as system messages, so it never has to poll
- **`term`**: real terminals the agent can see and type into: tuis, repls, debuggers, installers that prompt. they run on a private tmux server, and snapshots are a numbered text grid with highlighted text wrapped in `⟦ ⟧`, since "which item is selected" usually lives only in color. `send` returns the screen once it settles, and `wait` blocks on a pattern, the screen going quiet, or exit. input typed into a shell pane is classified like a bash command when you press enter. **you can attach and watch, or take over**: `tmux -L tack-<session> attach -t t1`
- **`grep` / `glob`**: ripgrep-shaped output, bounded, with a by-directory summary when there are too many matches
- **`delegate`**: subagents with a clean context, a cheap model for exploring, and resumable with `continue_id`. read-only explorers fan out in parallel
- **`todos`, `ask_user`, `send_to_user`**: a live checklist, structured questions, and verbatim mid-task messages to you
- **`memory`**: anthropic's `memory_20250818` (claude is trained on its protocol), mapped to `/memories/user/` (about you, across projects) and `/memories/project/` (this workspace)
- **`web_search` / `web_fetch`**: anthropic server tools; no client code involved
- **mcp**: local stdio servers. their tools are `defer_loading`'d behind tool search, so 50 MCP tools don't flood the context or bust the cache

every result follows one house style: workspace-relative paths, bracketed footers, explicit empty results, and errors written as `Error: … / Next: …`.

### 4. anthropic-first, all the way down

`claude-opus-5-5` with adaptive thinking and `display: "updates"`, so you see claude's between-tool progress notes, not silence. also:

- server-side refusal `fallbacks: "default"` + the fallback echo rule
- server-side compaction with custom summarization instructions
- cache diagnostics
- container tracking for web tools
- eager input streaming, with client-side validation of every tool input
- per-model pricing, so the receipt shows real dollars

### 5. receipts, not vibes

at the end of every turn tack prints what *actually* happened: files changed (from the checkpoint diff, so shell edits count), commands run with their exit codes, cost, tokens and cache hit rate. the model is told the receipt exists so it doesn't recite diffs at you.

## install

```sh
cd ~/Projects/ai-ml/harness
npm install
npm link            # puts `tack` on your PATH (node 24+; runs .ts directly)
ant auth login      # or export ANTHROPIC_API_KEY
```

## use

```sh
tack                          # interactive
tack "fix the flaky test"     # interactive, starting with a prompt
tack -p "summarize this repo" # headless: answer on stdout, exit code = success
git diff | tack -p "review"   # stdin is appended to the prompt
tack -p --json "…"            # ndjson event stream
tack -r                       # resume the latest session here (cache + thinking survive)
tack sessions
tack models [--refresh]       # what your key can use; ⚡ = fast mode
```

flags: `-m/--model`, `-e/--effort low|medium|high|xhigh|max`, `--mode plan|ask|auto|review|trusted|yolo`, `--plan`, `--review`, `--yolo`, `--fast`, `--display updates|summarized|omitted`, `--budget <tokens>` (task budgets beta), `--no-web`, `--no-mcp`, `--strict`.

in the repl: type while claude works and your message reaches it at its next step. `/model` (picker), `/fast`, `/effort`, `/mode`, `/undo`, `/rewind`, `/diff`, `/cost`, `/plan`, `/image <path>`, `/help`.

`tack -p` writes only the final answer to stdout when stdout is piped (`tack -p "…" | pbcopy`). narration and tool lines go to stderr.

## config

`~/.config/tack/config.json`, overridden per project by `<root>/.tack/config.json` (a project file can tighten permissions, never loosen them):

```json
{
  "model": "claude-opus-5-5",
  "effort": "high",
  "speed": "standard",
  "reviewerModel": "claude-sonnet-5-5",
  "exploreModel": "claude-haiku-5-5",
  "subagentModel": "claude-sonnet-5-5",
  "permissionMode": "auto",
  "compactAt": 250000,
  "shellRules": { "allow": ["make *"], "ask": ["docker *"], "deny": ["git push --force*"] },
  "mcpServers": {
    "kagi": { "command": "uv", "args": ["run", "--directory", "/opt/kagi-mcp", "server.py"] }
  }
}
```

a repo's `.tack/config.json` can only set safe keys: model, effort, `permissionMode` (tighten only), and deny/ask rules. its allow rules and `mcpServers` are ignored until you add the workspace to `trustedProjects` in your own config, so a cloned repo can't pre-approve commands or start processes.

instructions are read from `AGENTS.md`, `TACK.md` and `CLAUDE.md`, from the workspace up to `$HOME`, plus `~/.config/tack/AGENTS.md` and `~/.claude/CLAUDE.md` (`includeGlobalInstructions`).

data lives in `~/.local/share/tack/`: `sessions/` (append-only jsonl transcripts), `checkpoints/` (shadow git repos), `memories/`, and `scratch/`.

## layout

```
src/
  types.ts        shared contracts
  agent.ts        the loop: streaming, pending-tail commits, tool scheduling, reminders, receipts
  api.ts          request recipe, betas, model caps, pricing
  transcript.ts   append-only, frozen, jsonl-persisted history
  prompt.ts       the system prompt + first-message preamble
  runtime.ts      wires a session: services, tools, subagents, resume
  checkpoints.ts  shadow-git workspace snapshots
  policy.ts       effect × mode × rules -> allow / ask / deny
  reviewer.ts     the reviewer model (sonnet 5.5): schema-enforced allow/deny + reason
  models.ts       model discovery + fast-mode probing, cached per credential
  shellclass.ts   classifies shell commands by effect
  mcp.ts          stdio mcp client -> deferred tools
  tools/          fs (read/glob/grep/edit/write), shell (bash/job), term (tmux ptys), agentic (todos/ask/delegate/memory)
  ui/             scrollback-native terminal repl, renderer, headless runner
research/         what this design is based on
test/             node:test suites (npm test), incl. a fake streaming client for the loop
```

## tests

```sh
npm test          # everything, offline
npm run typecheck
```

the agent-loop suite runs against a scripted fake of the streaming client and checks the invariants directly: every request's history is a byte-prefix of the next, every `tool_use` gets exactly one result even across ctrl-c, refusals never reach history, and a reminder is never left at the tail.
