// loop-sketch.ts - minimal manual streaming agent loop against @anthropic-ai/sdk 1.20.0 (API version 2026-10-21).
// Typechecked with `npx tsc --noEmit` (strict, nodenext, erasableSyntaxOnly so node 26 can run it with type stripping).
//
// Covers: parallel tool calls (parallel-safe vs serialized), eager_input_streaming + client-side validation,
// refusal (+ server-side fallbacks and the fallback echo rule), pause_turn (+ container id), max_tokens,
// model_context_window_exceeded, empty end_turn, threshold-compaction blocks echoed verbatim, on-demand
// compaction (beta compact-2026-09-04) run in the background and adopted append-only, turn-scoped reminders
// (clear_at), per-message effort, cache diagnostics, input_transformations logging, stream-error retry.

import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";

type MessageParam = Anthropic.Beta.Messages.BetaMessageParam;
type ContentBlock = Anthropic.Beta.Messages.BetaContentBlock;
type ContentBlockParam = Anthropic.Beta.Messages.BetaContentBlockParam;
type ToolUnion = Anthropic.Beta.Messages.BetaToolUnion;
type ToolUseBlock = Anthropic.Beta.Messages.BetaToolUseBlock;
type ToolResultBlockParam = Anthropic.Beta.Messages.BetaToolResultBlockParam;
type BetaMessage = Anthropic.Beta.Messages.BetaMessage;
// MessageCreateParamsBase is not re-exported on the namespace: derive the base shape from the non-streaming params.
type CreateParams = Omit<Anthropic.Beta.Messages.MessageCreateParamsNonStreaming, "stream">;
type Effort = "low" | "medium" | "high" | "xhigh" | "max";

const client = new Anthropic({ maxRetries: 4 }); // SDK retries 408/409/429/5xx/529 itself; never wrap create() in your own loop

const MODEL = "claude-opus-5-5";
const MAX_TOKENS = 64_000; // backstop, not a tuning knob; thinking counts toward it
const MAX_TOKENS_CEILING = 128_000; // Opus 5.5 max output
const COMPACT_AT_TOKENS = 300_000; // harness-chosen; never below the API's 150K threshold default

// One fixed, sorted beta set for the whole session (a thread would fingerprint it; keep it stable anyway).
const BETAS: Anthropic.Beta.AnthropicBeta[] = [
  "compact-2026-09-04", // on-demand compaction + carrying the signed block
  "mid-conversation-output-config-2026-07-01", // per-message effort via role:"system" + output_config
  "mid-conversation-system-clear-at-2026-08-21", // turn-scoped reminders
  "mid-conversation-tool-changes-2026-07-01", // tool_addition / tool_removal by reference
  "server-side-fallback-2026-07-01", // fallbacks: "default"
  "thinking-binding-controls-2026-08-01", // block_binding + input_transformations
  "thinking-display-updates-2026-08-18", // display: "updates" (progress notes between tool calls)
].sort() as Anthropic.Beta.AnthropicBeta[];

// ---------------------------------------------------------------- tools

type ToolOutcome = { content: string; isError?: boolean };

interface LocalTool<S extends z.ZodType> {
  def: Anthropic.Beta.Messages.BetaTool;
  schema: S;
  parallelSafe: boolean; // read-only tools may run concurrently; anything with side effects is serialized
  run(input: z.infer<S>, signal: AbortSignal): Promise<ToolOutcome>;
}

function defineTool<S extends z.ZodType>(t: LocalTool<S>): LocalTool<S> {
  return t;
}

const readFile = defineTool({
  def: {
    name: "read_file",
    description: "Read a UTF-8 text file. Call this before editing a file you have not seen this session.",
    eager_input_streaming: true,
    input_schema: {
      type: "object",
      properties: { path: { type: "string" }, offset: { type: "integer" }, limit: { type: "integer" } },
      required: ["path"],
      additionalProperties: false,
    },
  },
  schema: z.object({ path: z.string(), offset: z.number().int().optional(), limit: z.number().int().optional() }),
  parallelSafe: true,
  async run(input) {
    return { content: `(contents of ${input.path})` };
  },
});

const writeFile = defineTool({
  def: {
    name: "write_file",
    description: "Create or overwrite a file with the full contents given.",
    eager_input_streaming: true, // large bodies stream as generated instead of a silent gap
    input_schema: {
      type: "object",
      properties: { path: { type: "string" }, contents: { type: "string" } },
      required: ["path", "contents"],
      additionalProperties: false,
    },
  },
  schema: z.object({ path: z.string(), contents: z.string() }),
  parallelSafe: false,
  async run(input) {
    return { content: `wrote ${input.contents.length} chars to ${input.path}` };
  },
});

const LOCAL_TOOLS: LocalTool<z.ZodType>[] = [readFile, writeFile] as unknown as LocalTool<z.ZodType>[];
const byName = new Map(LOCAL_TOOLS.map((t) => [t.def.name, t]));

// Frozen for the session: sorted by name, server tools last. Changing this array mid-session restarts the
// cache AND invalidates every earlier thinking block; use tool_addition / tool_removal system messages instead.
const TOOLS: ToolUnion[] = [
  ...LOCAL_TOOLS.map((t) => t.def).sort((a, b) => a.name.localeCompare(b.name)),
  { type: "web_search_20260318", name: "web_search", max_uses: 8 },
  { type: "web_fetch_20260318", name: "web_fetch", max_uses: 8 },
];

// Frozen system prompt; explicit 1h breakpoint on its last block (tools render before system, so this caches both).
const SYSTEM: Anthropic.Beta.Messages.BetaTextBlockParam[] = [
  { type: "text", text: "You are ... (stable instructions only: no dates, cwd, git status, or user name here).", cache_control: { type: "ephemeral", ttl: "1h" } },
];

// Same thinking config on every request of the conversation, compaction requests included.
const THINKING: Anthropic.Beta.Messages.BetaThinkingConfigParam = {
  type: "adaptive",
  display: "updates", // progress notes between tool calls come back as non-empty thinking text; reasoning stays hidden
  block_binding: { prefix_mismatch_behavior: "drop_block" }, // explicit; use "error" in tests/CI
};

// ---------------------------------------------------------------- session state

const history: MessageParam[] = []; // committed, append-only (except on-demand compaction adoption)
let lastResponseId: string | null = null; // for diagnostics.previous_message_id
let containerId: string | null = null; // from web tools' dynamic filtering / code execution
let lastRequestMessages: MessageParam[] = []; // the exact messages of the last request sent
let pendingCompaction: Promise<{ block: ContentBlock; summarizedCount: number } | null> | null = null;

function baseParams(messages: MessageParam[], maxTokens: number): CreateParams {
  return {
    model: MODEL,
    max_tokens: maxTokens,
    betas: BETAS,
    system: SYSTEM,
    tools: TOOLS,
    messages,
    cache_control: { type: "ephemeral" }, // automatic 5m breakpoint on the conversation tail (1h marker precedes it: allowed)
    thinking: THINKING,
    output_config: { effort: "medium" }, // pin explicitly; vary per turn with a system message, never top-level
    fallbacks: "default",
    diagnostics: { previous_message_id: lastResponseId },
    ...(containerId ? { container: containerId } : {}),
  };
}

// ---------------------------------------------------------------- helpers

/** After a mid-output server-side fallback, blocks before the LAST fallback block that are model-internal
 *  (thinking, redacted_thinking, tool_use, unpaired server_tool_use, unknown types) must not be echoed back.
 *  The fallback block itself stays exactly where it was. Without a fallback block, echo everything verbatim. */
function echoable(content: ContentBlock[]): ContentBlockParam[] {
  const lastFallback = content.map((b) => b.type).lastIndexOf("fallback");
  const asParams: ContentBlockParam[] = content; // response blocks are assignable to request blocks (verified on 1.20.0)
  if (lastFallback < 0) return asParams;
  const resultIds = new Set(
    content.flatMap((b) => ("tool_use_id" in b && typeof b.tool_use_id === "string" ? [b.tool_use_id] : [])),
  );
  return asParams.filter((b, i) => {
    if (i >= lastFallback) return true;
    if (b.type === "thinking" || b.type === "redacted_thinking" || b.type === "tool_use") return false;
    if (b.type === "server_tool_use") return resultIds.has(b.id);
    return true;
  });
}

function totalPromptTokens(m: BetaMessage): number {
  const u = m.usage;
  return u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + u.output_tokens;
}

function isRetryableStreamFailure(err: unknown): boolean {
  // API errors raised mid-stream are NOT retried by the SDK and carry status 200/undefined: branch on .type.
  if (err instanceof Anthropic.APIError) {
    if (err.status === undefined || err.status === 200) {
      return err.type === "overloaded_error" || err.type === "api_error" || err.type === "timeout_error";
    }
    return false; // a real HTTP error the SDK already retried (or a 4xx): surface it
  }
  return true; // dropped connection, or eager-input JSON the SDK could not parse at all: re-issue the turn
}

// ---------------------------------------------------------------- one streamed model call

interface UiSink {
  text(delta: string): void;
  progress(delta: string): void; // non-empty thinking text under display:"updates" = progress note
  toolInput(name: string, partialJson: string): void;
}

async function callModel(messages: MessageParam[], maxTokens: number, ui: UiSink): Promise<BetaMessage> {
  for (let attempt = 0; ; attempt++) {
    const params = baseParams(messages, maxTokens);
    const stream = client.beta.messages.stream(params);
    let currentTool = "";
    stream.on("text", (d) => ui.text(d));
    stream.on("thinking", (d) => { if (d) ui.progress(d); });
    stream.on("streamEvent", (ev) => {
      if (ev.type === "content_block_start" && ev.content_block.type === "tool_use") currentTool = ev.content_block.name;
    });
    stream.on("inputJson", (partial) => ui.toolInput(currentTool, partial));
    try {
      const msg = await stream.finalMessage();
      lastRequestMessages = messages;
      return msg;
    } catch (err) {
      if (!isRetryableStreamFailure(err) || attempt >= 2) throw err;
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
    }
  }
}

// ---------------------------------------------------------------- tool execution

async function runOne(block: ToolUseBlock, signal: AbortSignal): Promise<ToolResultBlockParam> {
  const base = { type: "tool_result" as const, tool_use_id: block.id, ...(block.toolset_name ? { toolset_name: block.toolset_name } : {}) };
  const tool = byName.get(block.name);
  if (!tool) return { ...base, is_error: true, content: `Unknown tool: ${block.name}` };
  // eager_input_streaming means the server did not validate; the SDK's tolerant parser can return a silently
  // truncated object, so validate before running and hand the raw input back as an error the model can fix.
  const parsed = tool.schema.safeParse(block.input);
  if (!parsed.success) {
    return { ...base, is_error: true, content: JSON.stringify({ INVALID_JSON: JSON.stringify(block.input), issues: parsed.error.issues.map((i) => i.message) }) };
  }
  try {
    const out = await tool.run(parsed.data, signal);
    return { ...base, content: out.content, ...(out.isError ? { is_error: true } : {}) };
  } catch (e) {
    return { ...base, is_error: true, content: `${block.name} failed: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** Runs all tool_use blocks of one response; read-only ones concurrently, the rest in order. Results keep call order. */
async function runTools(calls: ToolUseBlock[], signal: AbortSignal): Promise<ToolResultBlockParam[]> {
  const results = new Array<ToolResultBlockParam>(calls.length);
  const parallel = calls.map((c, i) => ({ c, i })).filter(({ c }) => byName.get(c.name)?.parallelSafe);
  const serial = calls.map((c, i) => ({ c, i })).filter(({ c }) => !byName.get(c.name)?.parallelSafe);
  await Promise.all(parallel.map(async ({ c, i }) => { results[i] = await runOne(c, signal); }));
  for (const { c, i } of serial) results[i] = await runOne(c, signal);
  return results;
}

// ---------------------------------------------------------------- on-demand compaction (background, append-only)

/** Summarize exactly the messages of the last request we sent (so the kept turns' thinking stays valid),
 *  using the same model/system/tools/thinking. Runs while the loop keeps going. */
function startCompaction(): void {
  if (pendingCompaction) return;
  // Invariant of this loop: every committed assistant message at index k was produced by a request whose
  // messages were exactly history[0..k) (pending tail + reply are committed together). So the prefix before
  // the newest assistant turn is "the messages of a request already sent", and that turn (plus whatever
  // follows) stays verbatim after the swap - with its thinking still valid. It also never ends on an
  // unanswered tool_use, which a compaction request rejects.
  let k = history.length - 1;
  while (k >= 0 && history[k]?.role !== "assistant") k--;
  const snapshot = history.slice(0, k);
  if (k <= 0 || !snapshot.some((m) => m.role === "user")) return; // nothing worth summarizing yet
  pendingCompaction = (async () => {
    const res = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 8_000,
      betas: BETAS,
      system: SYSTEM,
      tools: TOOLS,
      thinking: THINKING,
      messages: snapshot,
      compaction: {
        type: "summarize",
        instructions:
          "Summarize this working session for your future self. Keep: the user's goal and constraints, decisions and why, files touched and their state, open problems, exact identifiers/paths/commands still needed, and the next step. Text only; do not call tools.",
      },
    });
    if (res.stop_reason !== "compaction") return null; // no summary (max_tokens/refusal/tool_use/...): try again later
    const block = res.content.find((b) => b.type === "compaction");
    return block ? { block, summarizedCount: snapshot.length } : null;
  })().catch(() => null);
}

/** Adopt a finished compaction: drop exactly the summarized messages from the front, put the block first. */
async function adoptCompactionIfReady(): Promise<boolean> {
  if (!pendingCompaction) return false;
  const done = await Promise.race([pendingCompaction, Promise.resolve("pending" as const)]);
  if (done === "pending") return false;
  pendingCompaction = null;
  if (!done) return false;
  const kept = history.slice(done.summarizedCount);
  history.length = 0;
  history.push({ role: "assistant", content: [done.block] }, ...kept);
  // role:"system" text and per-message effort inside the summarized range no longer apply: re-declare them
  // in a system message after the NEXT user turn (never between the block and the kept turns).
  return true;
}

// ---------------------------------------------------------------- the loop

export type TurnEnd =
  | { kind: "done"; message: BetaMessage }
  | { kind: "refused"; category: string | null }
  | { kind: "truncated" }
  | { kind: "empty" };

export async function runUserTurn(userText: string, ui: UiSink, opts: { effort?: Effort; signal: AbortSignal }): Promise<TurnEnd> {
  await adoptCompactionIfReady();
  // The pending tail is committed only when a response that answers it is kept (threads-style "record on success").
  let pending: MessageParam[] = [{ role: "user", content: userText }];
  if (opts.effort) pending.push({ role: "system", content: [], output_config: { effort: opts.effort } }); // no cache reset
  let maxTokens = MAX_TOKENS;
  let pauses = 0;

  for (;;) {
    const msg = await callModel([...history, ...pending], maxTokens, ui);
    lastResponseId = msg.id;
    if (msg.container) containerId = msg.container.id;
    for (const t of msg.input_transformations ?? []) console.warn("[thinking-binding]", t.type, t.path, "reason" in t ? t.reason : "");
    const miss = msg.diagnostics?.cache_miss_reason;
    if (miss) console.warn("[cache-miss]", miss.type);

    const calls = msg.content.filter((b): b is ToolUseBlock => b.type === "tool_use");

    switch (msg.stop_reason) {
      case "refusal":
        // Whole fallback chain declined (fallbacks:"default" already retried where a fallback exists).
        // Never run this turn's tools; don't commit it; the user rephrases. Pending stays uncommitted.
        commitDanglingToolResults(pending);
        return { kind: "refused", category: msg.stop_details?.category ?? null };

      case "pause_turn":
        // Server-tool loop hit its iteration cap: echo unchanged, no extra user text; the server resumes.
        history.push(...pending, { role: "assistant", content: echoable(msg.content) });
        pending = [];
        if (++pauses > 5) return { kind: "truncated" };
        continue;

      case "max_tokens":
      case "model_context_window_exceeded":
        if (calls.length > 0 || msg.content.length === 0) {
          // A truncated tool input can still parse; never run it. Retry the same tail with more room / after compaction.
          if (msg.stop_reason === "model_context_window_exceeded") {
            startCompaction();
            if (!pendingCompaction) return { kind: "truncated" }; // nothing to summarize: surface it
            await pendingCompaction;
            if (!(await adoptCompactionIfReady())) return { kind: "truncated" }; // no summary came back
          }
          else if (maxTokens < MAX_TOKENS_CEILING) maxTokens = MAX_TOKENS_CEILING;
          else return { kind: "truncated" };
          continue;
        }
        history.push(...pending, { role: "assistant", content: echoable(msg.content) });
        return { kind: "truncated" }; // text was cut off; the UI offers "continue" (a new user turn)

      case "tool_use": {
        history.push(...pending, { role: "assistant", content: echoable(msg.content) });
        if (totalPromptTokens(msg) > COMPACT_AT_TOKENS) startCompaction(); // summarizes history before this turn, in parallel with the tools
        const results = await runTools(calls, opts.signal);
        pending = [{ role: "user", content: results }]; // all results of one round in ONE user message, tool_results first
        const reminder = harnessReminder();
        if (reminder) pending.push({ role: "system", clear_at: "next_user_message", content: reminder }); // never deleted later
        await adoptCompactionIfReady();
        maxTokens = MAX_TOKENS;
        continue;
      }

      case "end_turn":
      case "stop_sequence":
      default: {
        const hasText = msg.content.some((b) => b.type === "text" && b.text.trim() !== "");
        if (!hasText && calls.length === 0 && !msg.content.some((b) => b.type === "compaction")) {
          commitDanglingToolResults(pending);
          return { kind: "empty" }; // keep empty replies out of history
        }
        history.push(...pending, { role: "assistant", content: echoable(msg.content) });
        if (totalPromptTokens(msg) > COMPACT_AT_TOKENS) startCompaction();
        return { kind: "done", message: msg };
      }
    }
  }
}

/** A turn that ends without a kept reply (refusal, empty) mid tool-round must still leave every tool_use answered:
 *  commit the tool_result message, minus uncommitted turn-scoped reminders (one directly followed by a user
 *  message is a 400, and nothing produced depends on them yet). The user's next text merges after the results. */
function commitDanglingToolResults(pending: MessageParam[]): void {
  const hasResults = pending.some((m) => m.role === "user" && Array.isArray(m.content) && m.content.some((b) => b.type === "tool_result"));
  if (!hasResults) return;
  history.push(...pending.filter((m) => !(m.role === "system" && m.clear_at === "next_user_message")));
}

/** Harness-authored, one-turn notes (e.g. "file X changed on disk since you read it", "5 tool steps with no
 *  user-facing update"). Return null on most turns: reminders after every result read as injection. */
function harnessReminder(): string | null {
  return null;
}

// ---------------------------------------------------------------- keep-alive (idle 5-60 min; Opus 5.5 reads at 0.05x)

export async function keepCacheWarm(): Promise<void> {
  if (lastRequestMessages.length === 0) return;
  // max_tokens:0 = prefill only (writes/refreshes the cache, no output). Must be non-streaming; same thinking/effort.
  await client.beta.messages.create({ ...baseParams(lastRequestMessages, 0), stream: false });
}
