// everything about talking to the messages api: which betas, how a request is shaped,
// what it costs. the agent loop calls buildRequest() and never assembles params itself.
import Anthropic from '@anthropic-ai/sdk'
import type { BetaMessageParam, BetaTextBlockParam, BetaToolUnion, BetaUsage, Effort, TackConfig } from './types.ts'

type StreamParams = Anthropic.Beta.Messages.MessageCreateParamsStreaming

export const BETAS = {
  compaction: 'compact-2026-01-12',
  contextEditing: 'context-management-2025-06-27',
  fallback: 'server-side-fallback-2026-07-01',
  thinkingBinding: 'thinking-binding-controls-2026-08-01',
  clearAt: 'mid-conversation-system-clear-at-2026-08-21',
  perMessageEffort: 'mid-conversation-output-config-2026-07-01',
  displayUpdates: 'thinking-display-updates-2026-08-18',
  taskBudget: 'task-budgets-2026-03-13',
} as const

/** what each model family supports. unknown models get the conservative row */
interface ModelCaps {
  window: number
  fallbacks: boolean // server-side `fallbacks: "default"`
  systemMessages: boolean // mid-conversation role:"system" + clear_at + per-message effort
  displayUpdates: boolean
  compaction: boolean
  taskBudget: boolean
  price: { in: number; out: number; cacheRead: number; cacheWrite: number } // $ per MTok
  /** fast mode (`speed: "fast"`), GA on these without a beta */
  fast?: boolean
  fastPrice?: { in: number; out: number }
}

const CAPS: Array<[RegExp, ModelCaps]> = [
  [/^claude-opus-5-5/, { window: 1_000_000, fallbacks: true, systemMessages: true, displayUpdates: true, compaction: true, taskBudget: true, price: { in: 4, out: 20, cacheRead: 0.2, cacheWrite: 5 }, fast: true, fastPrice: { in: 8, out: 40 } }],
  [/^claude-(fable|mythos)-5-2/, { window: 1_000_000, fallbacks: true, systemMessages: true, displayUpdates: true, compaction: true, taskBudget: true, price: { in: 8, out: 40, cacheRead: 0.2, cacheWrite: 10 }, fast: true, fastPrice: { in: 16, out: 80 } }],
  [/^claude-(fable|mythos)-5-1/, { window: 1_000_000, fallbacks: true, systemMessages: true, displayUpdates: true, compaction: true, taskBudget: true, price: { in: 10, out: 50, cacheRead: 0.25, cacheWrite: 12.5 } }],
  [/^claude-sonnet-5-5/, { window: 1_000_000, fallbacks: true, systemMessages: true, displayUpdates: true, compaction: true, taskBudget: true, price: { in: 2, out: 10, cacheRead: 0.1, cacheWrite: 2.5 } }],
  [/^claude-haiku-5-5/, { window: 1_000_000, fallbacks: false, systemMessages: true, displayUpdates: false, compaction: true, taskBudget: true, price: { in: 0.1, out: 0.5, cacheRead: 0.01, cacheWrite: 0.125 } }],
  [/^claude-opus-5$/, { window: 1_000_000, fallbacks: true, systemMessages: true, displayUpdates: false, compaction: true, taskBudget: true, price: { in: 5, out: 25, cacheRead: 0.5, cacheWrite: 6.25 } }],
  [/^claude-sonnet-5$/, { window: 1_000_000, fallbacks: false, systemMessages: false, displayUpdates: false, compaction: true, taskBudget: false, price: { in: 2, out: 10, cacheRead: 0.2, cacheWrite: 2.5 } }],
  [/^claude-opus-4-8/, { window: 1_000_000, fallbacks: false, systemMessages: true, displayUpdates: false, compaction: true, taskBudget: true, price: { in: 5, out: 25, cacheRead: 0.5, cacheWrite: 6.25 } }],
]
const DEFAULT_CAPS: ModelCaps = { window: 200_000, fallbacks: false, systemMessages: false, displayUpdates: false, compaction: false, taskBudget: false, price: { in: 5, out: 25, cacheRead: 0.5, cacheWrite: 6.25 } }

export function caps(model: string): ModelCaps {
  return CAPS.find(([re]) => re.test(model))?.[1] ?? DEFAULT_CAPS
}

const WEB_SEARCH_USD = 0.01

export function costOf(model: string, u: BetaUsage): number {
  const p = caps(model).price
  // with compaction/fallbacks the top-level numbers can describe only the last
  // iteration; when iterations are present they are the full bill
  type Part = { in: number; out: number; read: number; write: number; write1h: number; model?: string | null }
  type CacheCreation = { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number } | null | undefined
  // 1h-ttl cache writes bill at 2x base input, 5m writes at 1.25x
  const split = (total: number, cc: CacheCreation) => {
    const h = cc?.ephemeral_1h_input_tokens ?? 0
    return { write: Math.max(0, total - h), write1h: h }
  }
  const parts: Part[] = []
  if (u.iterations?.length) {
    for (const it of u.iterations) {
      const m = 'model' in it ? (it.model as string | null) : null
      const cc = 'cache_creation' in it ? (it.cache_creation as CacheCreation) : null
      parts.push({ in: it.input_tokens, out: it.output_tokens, read: it.cache_read_input_tokens ?? 0, ...split(it.cache_creation_input_tokens ?? 0, cc), model: m })
    }
  } else {
    parts.push({ in: u.input_tokens, out: u.output_tokens, read: u.cache_read_input_tokens ?? 0, ...split(u.cache_creation_input_tokens ?? 0, u.cache_creation as CacheCreation) })
  }
  // fast mode bills the same token classes at the fast rate (every class scales by the same factor)
  const fastScale = (m: string) => {
    const c = caps(m)
    return (u as { speed?: string }).speed === 'fast' && c.fastPrice ? c.fastPrice.in / c.price.in : 1
  }
  let usd = 0
  for (const part of parts) {
    const base = part.model ? caps(part.model).price : p
    const k = fastScale(part.model ?? model)
    const pp = { in: base.in * k, out: base.out * k, cacheRead: base.cacheRead * k, cacheWrite: base.cacheWrite * k }
    usd += (part.in * pp.in + part.out * pp.out + part.read * pp.cacheRead + part.write * pp.cacheWrite + part.write1h * pp.in * 2) / 1e6
  }
  usd += (u.server_tool_use?.web_search_requests ?? 0) * WEB_SEARCH_USD
  return usd
}

/** tokens the model saw on this request (what fills the context window) */
export function contextTokens(u: BetaUsage): number {
  const last = u.iterations?.length ? u.iterations[u.iterations.length - 1] : null
  if (last) return last.input_tokens + (last.cache_read_input_tokens ?? 0) + (last.cache_creation_input_tokens ?? 0) + last.output_tokens
  return u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + u.output_tokens
}

export interface RequestInput {
  model: string
  config: TackConfig
  /** frozen at session start */
  system: BetaTextBlockParam[]
  /** frozen at session start */
  tools: BetaToolUnion[]
  messages: readonly BetaMessageParam[]
  /** session-start effort. later changes travel as per-message effort system messages */
  baseEffort: Effort
  isSubagent: boolean
  previousMessageId?: string
  /** web tools with dynamic filtering run in a server container; resend its id once one exists */
  container?: string
}

export function buildRequest(r: RequestInput): { params: StreamParams; betas: string[] } {
  const c = caps(r.model)
  const betas: string[] = []
  const params: StreamParams = {
    model: r.model,
    max_tokens: r.config.maxTokens,
    stream: true,
    system: r.system,
    tools: r.tools,
    messages: r.messages as BetaMessageParam[],
    // top-level automatic caching moves a breakpoint to the tail of the conversation
    // every turn; the explicit breakpoints on the tools + system prefix stay put.
    cache_control: { type: 'ephemeral' },
  }

  const display = r.isSubagent ? 'omitted' : r.config.thinkingDisplay
  const thinking: Anthropic.Beta.Messages.BetaThinkingConfigAdaptive = { type: 'adaptive' }
  if (display === 'updates' && c.displayUpdates) {
    thinking.display = 'updates'
    betas.push(BETAS.displayUpdates)
  } else if (display === 'summarized' || display === 'updates') {
    thinking.display = 'summarized'
  } else {
    thinking.display = 'omitted'
  }
  if (c.systemMessages) {
    thinking.block_binding = { prefix_mismatch_behavior: r.config.prefixMismatch }
    betas.push(BETAS.thinkingBinding)
  }
  params.thinking = thinking

  const output: Anthropic.Beta.Messages.BetaOutputConfig = { effort: r.baseEffort }
  if (r.config.taskBudget > 0 && c.taskBudget && !r.isSubagent) {
    output.task_budget = { type: 'tokens', total: Math.max(20_000, r.config.taskBudget) }
    betas.push(BETAS.taskBudget)
  }
  params.output_config = output

  if (c.systemMessages) betas.push(BETAS.clearAt, BETAS.perMessageEffort)

  if (c.fallbacks) {
    params.fallbacks = 'default'
    betas.push(BETAS.fallback)
  }

  if (c.compaction) {
    const edits: NonNullable<Anthropic.Beta.Messages.BetaContextManagementConfig['edits']> = []
    // off by default: clearing rewrites the cached conversation (a cache miss every time it
    // fires) and leaves the model editing from reads it can no longer see. opt in via config.
    if (r.config.clearToolResultsAt > 0) {
      edits.push({
        type: 'clear_tool_uses_20250919',
        trigger: { type: 'input_tokens', value: r.config.clearToolResultsAt },
        keep: { type: 'tool_uses', value: 8 },
        clear_at_least: { type: 'input_tokens', value: 40_000 },
        exclude_tools: ['todos', 'ask_user', 'memory', 'delegate'],
      })
      betas.push(BETAS.contextEditing)
    }
    edits.push({
      type: 'compact_20260112',
      // the api's floor is 50k and its default 150k; never compact below that
      trigger: { type: 'input_tokens', value: Math.max(150_000, r.config.compactAt) },
      instructions: COMPACTION_INSTRUCTIONS,
    })
    betas.push(BETAS.compaction)
    params.context_management = { edits }
  }

  if (r.container) params.container = r.container
  if (r.config.speed === 'fast' && c.fast && !r.isSubagent) params.speed = 'fast'

  if (r.previousMessageId) params.diagnostics = { previous_message_id: r.previousMessageId }

  return { params: { ...params, betas }, betas }
}

const COMPACTION_INSTRUCTIONS = `Summarize this session so the work can continue without the earlier transcript. Keep, verbatim where it matters:
- the user's goals, constraints and preferences, including anything they corrected or rejected
- the current plan and the status of every item
- files created or changed and why; exact paths, function names, commands, ports, ids, error messages still relevant
- what was tried and failed, and why, so it isn't retried
- open questions, assumptions made, and anything promised to the user but not yet done
- the next concrete step
Drop: raw tool output that was only read for orientation, superseded drafts, chit-chat.`
