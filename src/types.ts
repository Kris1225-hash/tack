// shared contracts. every module codes against these; keep them boring and stable.
import type Anthropic from '@anthropic-ai/sdk'

export type BetaMessageParam = Anthropic.Beta.Messages.BetaMessageParam
export type BetaContentBlockParam = Anthropic.Beta.Messages.BetaContentBlockParam
export type BetaContentBlock = Anthropic.Beta.Messages.BetaContentBlock
export type BetaMessage = Anthropic.Beta.Messages.BetaMessage
export type BetaToolUnion = Anthropic.Beta.Messages.BetaToolUnion
export type BetaUsage = Anthropic.Beta.Messages.BetaUsage
export type BetaToolResultBlockParam = Anthropic.Beta.Messages.BetaToolResultBlockParam
export type BetaTextBlockParam = Anthropic.Beta.Messages.BetaTextBlockParam
export type BetaImageBlockParam = Anthropic.Beta.Messages.BetaImageBlockParam
export type BetaDocumentBlockParam = Anthropic.Beta.Messages.BetaRequestDocumentBlock

/** what a tool_result block may carry */
export type ToolResultBlock = BetaTextBlockParam | BetaImageBlockParam | BetaDocumentBlockParam

// ---------------------------------------------------------------- json schema

/** the subset of json schema tack's validator understands (src/tools/validate.ts) */
export interface JSONSchema {
  type?: 'object' | 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'null' | Array<'object' | 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'null'>
  description?: string
  properties?: Record<string, JSONSchema>
  required?: string[]
  items?: JSONSchema
  enum?: Array<string | number | boolean | null>
  additionalProperties?: boolean
  minimum?: number
  maximum?: number
  minLength?: number
  minItems?: number
  maxItems?: number
  default?: unknown
}

// ---------------------------------------------------------------- effects & permissions

/**
 * reversibility classes. this is the heart of tack's permission model:
 * autonomy is granted by how undoable an action is, not by which tool it uses.
 *
 * - read:        no side effects. runs in parallel, never asks.
 * - local:       changes files inside the workspace. reversible: tack checkpoints first.
 * - process:     starts/stops local processes or touches local state outside the
 *                workspace that a checkpoint can't restore (caches, package installs).
 * - outward:     reaches beyond this machine in a way someone else can see
 *                (git push, publishing, posting, sending, deploying, writing to remote apis).
 * - destructive: irreversible damage is plausible (rm outside the workspace, sudo,
 *                disk/system config, force-pushes, dropping databases).
 */
export type Effect = 'read' | 'local' | 'process' | 'outward' | 'destructive'

export interface Classification {
  effect: Effect
  /** short human reason, shown in approval prompts. e.g. "git push sends commits to origin" */
  reason?: string
  /** absolute paths the call will write (if known); used for checkpoint scoping + receipts */
  paths?: string[]
  /**
   * run alone and in order even when the effect is `read` (permission-wise free, but it changes
   * what a parallel call would observe: keystrokes vs a snapshot of the same terminal)
   */
  exclusive?: boolean
  /**
   * runs as root (sudo, su, doas, pkexec…) or couldn't be checked: whatever the mode, rules
   * or reviewer say, only a human at the keyboard can approve it
   */
  privileged?: string
  /** on the hard-deny list (rm -rf /, dd to a disk, mkfs, a fork bomb…): the human has to type `confirm` back */
  catastrophic?: string
  /** the exact text the human must type to approve a catastrophic call */
  confirm?: string
}

export type PermissionMode =
  /** read only: everything except `read` is denied */
  | 'plan'
  /** ask before anything that isn't `read` */
  | 'ask'
  /** default. read + local run free (checkpointed); process/outward/destructive ask */
  | 'auto'
  /** read + local + process run free; outward/destructive ask */
  | 'trusted'
  /** nothing asks. for throwaway vms and sandboxes */
  | 'yolo'
  /** like auto, but whatever would ask goes to a reviewer model (sonnet 5.5) instead of you */
  | 'review'

export type Verdict = 'allow' | 'ask' | 'deny'

export interface ApprovalRequest {
  tool: string
  summary: string
  classification: Classification
  /** raw tool input for "show details" */
  input: unknown
  agentId: string
  /** a reviewer model is configured, so the ui can offer "let it decide" */
  reviewerAvailable?: boolean
  /** set when the reviewer already looked and couldn't decide, or the human was brought back in */
  reviewerNote?: string
  /**
   * sudo-like or hard-deny calls: no session approvals, no reviewer. for 'catastrophic' the
   * answer has to be the command typed back (ApprovalDecision allow.typed)
   */
  guard?: { kind: 'privileged' | 'catastrophic'; reason: string; confirm?: string }
}

/** decides allow/ask/deny for one classified call (src/policy.ts) */
export interface Policy {
  decide(tool: string, input: unknown, cls: Classification, mode: PermissionMode): Verdict
  /** the user said "allow for this session": make similar calls pass without asking */
  remember(tool: string, input: unknown, cls: Classification): void
  /** decide + say which rule or mode setting decided it (used in denial messages) */
  evaluate?(tool: string, input: unknown, cls: Classification, mode: PermissionMode): { verdict: Verdict; reason: string }
}

export type ApprovalDecision =
  /** typed: what the human typed to confirm a hard-deny call */
  | { kind: 'allow'; typed?: string }
  /** allow and remember for this session (matching by tool + a rule key the policy picks) */
  | { kind: 'allow_session' }
  | { kind: 'deny'; feedback?: string }
  /** let the reviewer model decide this call */
  | { kind: 'review' }
  /** let the reviewer model decide this and every later call (switches to review mode) */
  | { kind: 'review_session' }

// ---------------------------------------------------------------- tools

export interface ToolResult {
  content: string | ToolResultBlock[]
  isError?: boolean
  /** ui-only extras. never sent to the model */
  display?: ToolDisplay
  /** structured facts for receipts/logs (e.g. shell sets {command, exitCode}). never sent to the model */
  meta?: { command?: string; exitCode?: number | null; costUsd?: number; [k: string]: unknown }
}

export type ToolDisplay =
  | { kind: 'diff'; path: string; diff: string; added: number; removed: number }
  | { kind: 'text'; text: string }
  | { kind: 'plan'; items: PlanItem[] }

export interface ToolSpec<I = any> {
  name: string
  /** written for the model. say what it's for, when to use it, what comes back, and the sharp edges */
  description: string
  input_schema: JSONSchema
  /** stream big inputs (file bodies, patches) as they're generated. input is validated client-side either way */
  eagerInput?: boolean
  /** classify one concrete call. drives permissions, checkpoints and parallel scheduling */
  classify(input: I, ctx: ToolContext): Classification | Promise<Classification>
  run(input: I, ctx: ToolContext): Promise<ToolResult>
  /** one line for the ui, e.g. `read src/agent.ts:1-120`. falls back to the tool name */
  summarize?(input: I, ctx?: ToolContext): string
  /**
   * send this definition instead of {name, description, input_schema}. used for
   * anthropic-defined client tools like `memory_20250818`, whose schema the model already knows
   */
  definition?: BetaToolUnion
  /** hide the schema until tool search surfaces it (mcp tools) */
  deferLoading?: boolean
  /**
   * parameter names the model may reach for out of habit, mapped to ours. claude is trained on
   * anthropic's own editor tool (`file_text`, `old_str`, …); accepting those beats bouncing a
   * whole file body over a name
   */
  aliases?: Record<string, string>
}

// ---------------------------------------------------------------- services

export interface StaleInfo {
  kind: 'never_read' | 'changed' | 'deleted'
  /** model-facing explanation incl. what to do next */
  message: string
}

/** tracks what the model has seen, so edits can't clobber changes it never read */
export interface FileLedger {
  noteRead(absPath: string, content: string | Buffer, opts?: { partial?: boolean }): void
  noteWrite(absPath: string, content: string | Buffer): void
  noteDelete(absPath: string): void
  /** null when the model's view of the file is current */
  check(absPath: string): Promise<StaleInfo | null>
  /** files read this session whose on-disk content changed behind the model's back (for reminders) */
  externallyChanged(): Promise<string[]>
}

export interface CheckpointInfo {
  id: string
  label: string
  /** ms epoch */
  at: number
  turn: number
}

export interface FileChange {
  path: string // workspace-relative
  status: 'added' | 'modified' | 'deleted'
  added: number
  removed: number
}

export interface RestoreResult {
  restored: string[] // workspace-relative
  removed: string[]
}

/** shadow-git snapshots of the workspace. makes `local` effects undoable */
export interface Checkpointer {
  readonly available: boolean
  /** why checkpoints are off, for the ui */
  readonly unavailableReason?: string | null
  /**
   * snapshot the whole workspace (respecting .gitignore). returns the checkpoint id;
   * when nothing changed since the previous snapshot it returns that snapshot's id
   * instead of making a new one. null only when checkpoints are unavailable.
   * concurrent calls must be safe (serialize internally)
   */
  snapshot(label: string, turn: number): Promise<string | null>
  list(): Promise<CheckpointInfo[]>
  /** restore the whole workspace (or only `paths`) to checkpoint `id` */
  restore(id: string, paths?: string[]): Promise<RestoreResult>
  /** what changed in the workspace since checkpoint `id` (working tree vs that snapshot) */
  changesSince(id: string): Promise<FileChange[]>
  /** unified diff of one file vs a checkpoint, for the ui */
  diff(id: string, path?: string): Promise<string>
}

/** one todos entry (research/03 §5.10): the full list is replaced on every update */
export interface PlanItem {
  content: string
  status: 'pending' | 'in_progress' | 'completed'
}

export interface Question {
  question: string
  /** 2-4 concrete choices */
  options?: Array<{ label: string; description?: string }>
  multiSelect?: boolean
  /** allow free text in addition to options (default true) */
  allowOther?: boolean
}

export interface UIBridge {
  readonly interactive: boolean
  approve(req: ApprovalRequest): Promise<ApprovalDecision>
  /**
   * null when nobody is there to answer (headless) or the user dismissed it.
   * otherwise the chosen option label(s) or the user's free text
   */
  ask(q: Question, agentId: string): Promise<{ kind: 'chose'; labels: string[] } | { kind: 'wrote'; text: string } | null>
}

/** handle the delegate tool uses to run a child agent */
export interface SubagentRunner {
  run(opts: {
    task: string
    /** 'explore' = read-only tools; 'work' = may edit (still checkpointed + permissioned) */
    kind: 'explore' | 'work'
    /** 'fast' = the cheap model (haiku), otherwise the configured one for that kind */
    speed?: 'fast' | 'default'
    /** follow up with a subagent that already finished (its id, e.g. "sub-2"); task is the follow-up */
    continueId?: string
    signal: AbortSignal
    parentId: string
  }): Promise<{ id: string; text: string; isError: boolean; usageUsd: number; rounds: number; toolCalls: number; transcriptPath: string }>
}

export interface ToolContext {
  /** workspace root, absolute + realpath'd */
  root: string
  /** directory tack was started in (inside root) */
  cwd: string
  signal: AbortSignal
  toolUseId: string
  agentId: string
  sessionId: string
  /** per-session scratch dir (spilled outputs, etc). absolute */
  scratchDir: string
  files: FileLedger
  checkpoints: Checkpointer
  ui: UIBridge
  subagents?: SubagentRunner
  /** current plan (todo tool reads/writes it) */
  plan: { get(): PlanItem[]; set(items: PlanItem[]): void }
  /** queue a one-shot reminder for the model's next round (rendered as a turn-scoped system message) */
  remind(text: string): void
  emit(ev: AgentEvent): void
  config: TackConfig
}

// ---------------------------------------------------------------- config

export interface McpServerConfig {
  command: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  /** load this server's tool schemas up front instead of via tool search */
  eager?: boolean
}

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export interface TackConfig {
  model: string
  effort: Effort
  subagentModel: string
  /** cheap model for explore subagents */
  exploreModel: string
  permissionMode: PermissionMode
  /** 'updates' shows between-tool progress notes, 'summarized' shows reasoning summaries, 'omitted' shows nothing */
  thinkingDisplay: 'updates' | 'summarized' | 'omitted'
  maxTokens: number
  /** server-side compaction trigger (input tokens) */
  compactAt: number
  /** clear old tool results once input passes this many tokens (server-side context editing). 0 = off */
  clearToolResultsAt: number
  /** 'error' surfaces history-editing bugs loudly (tests, --strict). 'drop_block' degrades */
  prefixMismatch: 'error' | 'drop_block'
  webTools: boolean
  /** optional advisory token budget per user turn (task-budgets beta). 0 = off */
  taskBudget: number
  mcpServers: Record<string, McpServerConfig>
  /** extra shell allow/ask rules: glob-ish patterns matched against the command string */
  shellRules: { allow: string[]; ask: string[]; deny: string[] }
  /** also load ~/.claude/CLAUDE.md as user instructions (it's where many people keep theirs) */
  includeGlobalInstructions: boolean
  /** the model that reviews calls in review mode (or when you hand one to it) */
  reviewerModel: string
  reviewerEffort: Effort
  /** sites whose pages reach the model unfiltered (still wrapped as untrusted content). user config only */
  trustedSites: string[]
  /** model that screens pages from untrusted sites for prompt injection */
  pageFilterModel: string
  /** chrome for testing binary; default: the one `tack install-browser` put in dataDir */
  browserPath?: string
  browserHeadless: boolean
  /** 'fast' = fast mode (opus 5.5, fable/mythos 5.2): ~2.5x output speed at premium prices */
  speed: 'standard' | 'fast'
  /** workspaces whose .tack/config.json may start mcp servers and add allow rules */
  trustedProjects: string[]
  /** also offer the glob/grep tools (off: bash with rg/fd covers them, and every tool costs tokens on every request) */
  searchTools: boolean
  /** where sessions, memories and checkpoints live */
  dataDir: string
}

// ---------------------------------------------------------------- events (agent -> ui)

export interface TurnReceipt {
  files: FileChange[]
  commands: Array<{ command: string; exitCode: number | null; ms: number }>
  costUsd: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  ms: number
  checkpoint: string | null
}

export type AgentEvent =
  | { type: 'turn_start'; agentId: string }
  | { type: 'text'; agentId: string; delta: string }
  | { type: 'thinking'; agentId: string; delta: string }
  | { type: 'block_end'; agentId: string }
  | { type: 'tool_input'; agentId: string; id: string; name: string; bytes: number }
  | { type: 'tool_start'; agentId: string; id: string; name: string; summary: string; input: unknown }
  | { type: 'tool_end'; agentId: string; id: string; name: string; result: ToolResult; ms: number }
  | { type: 'server_tool'; agentId: string; name: string; summary: string }
  | { type: 'usage'; agentId: string; usage: BetaUsage; costUsd: number; contextTokens: number; contextWindow: number }
  | { type: 'notice'; agentId: string; level: 'info' | 'warn' | 'error'; text: string }
  | { type: 'plan'; agentId: string; items: PlanItem[] }
  /** the reviewer model ruled on a call */
  | { type: 'review'; agentId: string; id: string; tool: string; summary: string; decision: 'allow' | 'deny' | 'undecided'; risk: string; reason: string; model: string; ms: number }
  /** send_to_user: show this verbatim, right now */
  | { type: 'message_to_user'; agentId: string; text: string }
  | { type: 'compacted'; agentId: string }
  | { type: 'turn_end'; agentId: string; stopReason: string; receipt: TurnReceipt }

// ---------------------------------------------------------------- runtime (what the ui drives)

export interface SubagentInfo {
  id: string
  kind: 'explore' | 'work'
  task: string
  status: 'running' | 'done' | 'failed'
  startedAt: number
  endedAt?: number
  tools: number
  costUsd: number
  /** recent tool calls and messages, oldest first: "✓ $ rg foo", "✗ read x: not found", "→ sub-2: …" */
  activity: string[]
  /** the last final report, when it has finished */
  report?: string
}

export interface SessionStats {
  model: string
  effort: Effort
  speed: 'standard' | 'fast'
  permissionMode: PermissionMode
  turns: number
  costUsd: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /** tokens in the context as of the last request */
  contextTokens: number
  contextWindow: number
}

export interface RuntimeHandle {
  readonly config: TackConfig
  readonly sessionId: string
  readonly root: string
  readonly busy: boolean
  /** subscribe to agent events (main agent + subagents). returns an unsubscribe fn */
  on(listener: (ev: AgentEvent) => void): () => void
  /** run one user turn to completion. `images` are absolute paths attached to the message */
  send(text: string, images?: string[]): Promise<void>
  /** steer a running turn: the text reaches the model at its next tool round. false if idle */
  interject(text: string): boolean
  /** the text of the last finished answer ('' before the first) */
  lastAnswer(): string
  /**
   * /btw: answer a side question from the current conversation without adding it to the
   * conversation or interrupting the agent. the answer is off the record
   */
  btw(question: string, signal?: AbortSignal): Promise<{ text: string; costUsd: number; wantedTools: boolean }>
  /** subagents of this session, newest last */
  subagents(): SubagentInfo[]
  /** the user's words to a running subagent (arrive at its next step). an error message when it can't take them */
  tellSubagent(id: string, text: string): string | null
  /**
   * context the user produced themselves (a `!` shell command's output): it reaches the model
   * with the next message, or at the next step when a turn is running. no request of its own
   */
  addContext(text: string): 'next_message' | 'next_step'
  /** abort the running turn (keeps the transcript valid) */
  interrupt(): void
  /** cache-safe: appended as a per-message effort change, not a top-level edit */
  setEffort(e: Effort): void
  /** resets the prompt cache; thinking from the old model is dropped server-side. returns an error string if refused */
  setModel(model: string): string | null
  /** fast mode on/off (resets the prompt cache). returns an error string if the model can't do it */
  setSpeed(speed: 'standard' | 'fast'): string | null
  /** models this credential can use, with fast-mode support (cached ~24h; refresh re-probes) */
  models(refresh?: boolean): Promise<Array<{ id: string; displayName: string; contextWindow: number | null; lifecycle: string; fast: boolean | null }>>
  setPermissionMode(mode: PermissionMode): void
  /** restore the workspace to how it was before the last turn that changed files */
  undo(): Promise<RestoreResult | null>
  checkpoints(): Promise<CheckpointInfo[]>
  rewind(checkpointId: string): Promise<RestoreResult>
  /** files changed this session vs the session-start checkpoint */
  sessionChanges(): Promise<FileChange[]>
  stats(): SessionStats
  plan(): PlanItem[]
  close(): Promise<void>
}
