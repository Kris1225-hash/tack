// the agent loop. one Agent = one append-only conversation with one model.
//
// invariants this file maintains (and the rest of tack relies on):
//  1. history is only ever appended to (Transcript enforces it; we never try otherwise)
//  2. system + tools are frozen for the session (checked before every request)
//  3. every tool_use gets exactly one tool_result, even on errors, denials and ctrl-c
//  4. per-turn state for the model travels as turn-scoped system messages
//     (`clear_at: "next_user_message"`) placed after the newest user message
//  5. effort changes travel as per-message effort system messages, never by
//     rewriting the top-level config, so the prompt cache survives them
import Anthropic from '@anthropic-ai/sdk'
import type { BetaMessageStream } from '@anthropic-ai/sdk/lib/BetaMessageStream'
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import type { Classification as GuardCls } from './types.ts'

/**
 * what to do after a refusal. it comes from anthropic's api, not tack, and the session
 * isn't broken: the history up to the refused reply is kept
 */
export function refusalHint(category?: string | null): string {
  const resume = 'the session is fine: send a message (like "keep going") to pick up from before that reply, or /new to start over.'
  if (category === 'reasoning_extraction') {
    return `that check is anthropic's (it guards against harvesting model outputs), and hundreds of near-identical turns, like playing a game one move per call, can trip it. ${resume} for long repetitive loops, having the agent write a script that does the loop is cheaper and doesn't look like that.`
  }
  return `that came from anthropic's api, not tack. ${resume}`
}

/** 'catastrophic' (hard-deny list), 'privileged' (root / unparseable) or null */
export function guardKind(cls: GuardCls): 'catastrophic' | 'privileged' | null {
  return cls.catastrophic ? 'catastrophic' : cls.privileged ? 'privileged' : null
}

/** the confirmation must be the command itself; runs of whitespace and the ends don't count */
export function sameCommand(a: string, b: string): boolean {
  const n = (s: string) => s.replace(/\s+/g, ' ').trim()
  return n(a) === n(b) && n(b) !== ''
}
import { join } from 'node:path'
import { buildRequest, caps, contextTokens, costOf } from './api.ts'
import type { Transcript } from './transcript.ts'
import { validate } from './tools/validate.ts'
import type { CommandReviewer } from './reviewer.ts'
import type {
  AgentEvent,
  BetaContentBlockParam,
  BetaMessage,
  BetaMessageParam,
  BetaToolResultBlockParam,
  Checkpointer,
  Classification,
  Effort,
  FileLedger,
  PlanItem,
  Policy,
  SubagentRunner,
  TackConfig,
  ToolContext,
  ToolResult,
  ToolSpec,
  TurnReceipt,
  UIBridge,
  Verdict,
} from './types.ts'

type ToolUseBlock = Anthropic.Beta.Messages.BetaToolUseBlock

/** hard ceiling on one tool result. tools should page/truncate smarter than this themselves */
const RESULT_CHAR_CAP = 60_000

const RANK: Record<string, number> = { read: 0, local: 1, process: 2, outward: 3, destructive: 4 }

export interface AgentDeps {
  id: string
  client: Anthropic
  config: TackConfig
  model: string
  baseEffort: Effort
  transcript: Transcript
  tools: ToolSpec[]
  files: FileLedger
  checkpoints: Checkpointer
  ui: UIBridge
  policy: Policy
  subagents?: SubagentRunner
  root: string
  cwd: string
  sessionId: string
  scratchDir: string
  emit: (ev: AgentEvent) => void
  isSubagent?: boolean
  /** stop a turn after this many model requests (subagents get a leash) */
  maxRounds?: number
  /** nobody is watching (headless): nudge the model on when it stops with open todos */
  autonomous?: boolean
  /** the reviewer model for review mode / "let it decide" approvals */
  reviewer?: CommandReviewer
}

interface Prepared {
  block: ToolUseBlock
  spec?: ToolSpec
  input: unknown
  cls?: Classification
  verdict?: Verdict
  /** set when the call is already settled (invalid input, unknown tool, denied) */
  early?: ToolResult
}

export interface AgentTotals {
  costUsd: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  turns: number
  contextTokens: number
}

class Interrupted extends Error {}

export class Agent {
  readonly id: string
  readonly transcript: Transcript
  model: string
  readonly totals: AgentTotals = { costUsd: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, turns: 0, contextTokens: 0 }
  /** checkpoint id taken right before each turn that went on to change files */
  readonly turnCheckpoints: Array<{ turn: number; id: string }> = []

  #d: AgentDeps
  #tools = new Map<string, ToolSpec>()
  #busy = false
  /** the turn is past its last model request: new interjections can't reach it anymore */
  #wrapping = false
  #abort: AbortController | null = null
  #plan: PlanItem[] = []
  #reminders: string[] = []
  #interjections: string[] = []
  #pendingEffort: Effort | null = null
  #effort: Effort
  #previousMessageId: string | undefined
  #commands: TurnReceipt['commands'] = []
  #rounds = 0
  #toolCalls = 0
  /** staged messages: sent with the next request, committed only with the reply to them */
  #pending: BetaMessageParam[] = []
  /** what got denied this session (fed to the reviewer so workarounds are recognizable) */
  #denials: string[] = []
  #trippedNoticed = false
  #container: string | undefined

  constructor(deps: AgentDeps) {
    this.#d = deps
    this.id = deps.id
    this.model = deps.model
    this.#effort = deps.baseEffort
    this.transcript = deps.transcript
    for (const t of deps.tools) this.#tools.set(t.name, t)
  }

  get busy(): boolean {
    return this.#busy
  }
  get effort(): Effort {
    return this.#pendingEffort ?? this.#effort
  }
  get plan(): PlanItem[] {
    return this.#plan
  }
  /** model requests made over this agent's life */
  get rounds(): number {
    return this.#rounds
  }
  /** tool calls answered over this agent's life */
  get toolCalls(): number {
    return this.#toolCalls
  }

  /** queue a note for the model's next round (shown as a turn-scoped system message) */
  remind(text: string): void {
    this.#reminders.push(text)
  }

  /** notes that arrived too late for this agent's last round (a subagent's job events) */
  takeReminders(): string[] {
    return this.#reminders.splice(0)
  }

  /** the user typed while the agent was working. delivered at the next tool round */
  interject(text: string): boolean {
    if (!this.#busy || this.#wrapping) return false
    this.#interjections.push(text)
    return true
  }

  interrupt(): void {
    this.#abort?.abort()
  }

  setEffort(e: Effort): void {
    if (e === this.effort) return
    // per-message effort keeps the cache; it lands right before the next user turn
    this.#pendingEffort = e
  }

  /** returns an error message instead of switching when the model can't continue this session */
  setModel(model: string): string | null {
    if (model === this.model) return null
    const hasSystemMessages = this.transcript.messages.some((m) => m.role === 'system')
    if (hasSystemMessages && !caps(model).systemMessages) {
      return `${model} can't read mid-conversation system messages, and this session already has some. start a new session (tack -m ${model}) to use it.`
    }
    this.model = model
    if (this.#d.config.speed === 'fast' && !caps(model).fast) {
      this.#d.config.speed = 'standard'
      this.#emit({ type: 'notice', agentId: this.id, level: 'info', text: `${model} has no fast mode, so speed is back to standard.` })
    }
    this.#emit({ type: 'notice', agentId: this.id, level: 'info', text: `model → ${model}. the prompt cache restarts, and thinking from the previous model is dropped server-side.` })
    return null
  }

  /** returns an error message when the current model can't run fast */
  setSpeed(speed: 'standard' | 'fast'): string | null {
    if (speed === this.#d.config.speed) return null
    if (speed === 'fast' && !caps(this.model).fast) return `${this.model} doesn't support fast mode. it's on claude-opus-5-5, claude-fable-5-2 and claude-mythos-5-2.`
    this.#d.config.speed = speed
    this.#emit({ type: 'notice', agentId: this.id, level: 'info', text: speed === 'fast' ? `fast mode on: ~2.5x faster output at premium prices (${caps(this.model).fastPrice ? `$${caps(this.model).fastPrice!.in}/$${caps(this.model).fastPrice!.out} per MTok` : 'premium rates'}). the prompt cache restarts.` : 'fast mode off. the prompt cache restarts.' })
    return null
  }

  /** run one user turn until the model stops. never throws; errors become notices */
  async runTurn(content: string | BetaContentBlockParam[]): Promise<{ stopReason: string; text: string }> {
    if (this.#busy) throw new Error('agent is busy')
    this.#busy = true
    this.#wrapping = false
    this.#abort = new AbortController()
    this.#commands = []
    const turn = ++this.totals.turns
    const started = Date.now()
    const before = { ...this.totals }
    let stopReason = 'end_turn'
    let finalText = ''
    this.#emit({ type: 'turn_start', agentId: this.id })

    let startCheckpoint: string | null = null
    if (!this.#d.isSubagent && this.#d.checkpoints.available) {
      try {
        startCheckpoint = await this.#d.checkpoints.snapshot(`before turn ${turn}`, turn)
      } catch (err) {
        this.#notice('warn', `checkpoint failed, undo won't cover this turn: ${(err as Error).message}`)
      }
    }

    try {
      if (this.#pendingEffort) {
        if (caps(this.model).systemMessages) {
          // effort-only system message: accepted anywhere; takes effect from this user turn on
          this.#stage({ role: 'system', content: [], output_config: { effort: this.#pendingEffort } } as BetaMessageParam)
        }
        this.#effort = this.#pendingEffort
        this.#pendingEffort = null
      }
      this.#stage({ role: 'user', content })
      await this.#stageReminders(null)

      let truncations = 0
      let nudges = 0
      for (let round = 0; ; round++) {
        if (this.#d.maxRounds !== undefined && round >= this.#d.maxRounds) {
          stopReason = 'max_rounds'
          this.#notice('warn', `stopped after ${round} rounds (this agent's limit).`)
          break
        }
        this.#rounds++
        const msg = await this.#request()
        if (!msg) {
          stopReason = 'interrupted'
          break
        }
        stopReason = msg.stop_reason ?? 'end_turn'

        if (msg.stop_reason === 'refusal') {
          const d = msg.stop_details
          this.#notice('error', `the model declined this request${d?.category ? ` (${d.category})` : ''}${d?.explanation ? `: ${d.explanation}` : ''}. nothing from that response was kept.`)
          this.#notice('info', refusalHint(d?.category))
          break
        }

        // the reply answers what's pending, so they enter history together
        const content = echoable(msg.content)
        const visible = content.some((b) => (b.type === 'text' && (b as { text: string }).text.trim()) || b.type === 'tool_use' || b.type === 'server_tool_use')
        if (!visible && msg.stop_reason === 'end_turn') {
          // an empty reply ("done" with nothing said): don't commit it; keep the user's words
          this.#notice('warn', 'claude ended the turn without saying anything. send a message to continue.')
          stopReason = 'empty'
          break
        }
        this.#commitPending()
        this.transcript.append({ role: 'assistant', content })
        const said = textOf(content)
        if (said.trim()) finalText = said

        if (msg.stop_reason === 'pause_turn') continue // a server tool loop paused; resend to resume it

        const calls = content.filter((b): b is ToolUseBlock => b.type === 'tool_use')
        const cutOff = msg.stop_reason === 'max_tokens' || msg.stop_reason === 'model_context_window_exceeded'
        if (cutOff && calls.length > 0) {
          // a cut-off tool input can still parse; never run it. answer it so history stays valid
          this.#stage({ role: 'user', content: calls.map((c) => truncatedResult(c, this.#d.config.maxTokens, msg.stop_reason === 'model_context_window_exceeded')) })
          if (++truncations > 2) {
            this.#notice('error', 'stopped: tool inputs kept getting truncated at max_tokens.')
            break
          }
          await this.#stageReminders(null)
          continue
        }
        if (msg.stop_reason === 'max_tokens') {
          this.#notice('warn', `response hit max_tokens (${this.#d.config.maxTokens}) and was cut off.`)
          break
        }

        if (calls.length === 0) {
          // the user typed while this final answer was being written: they were told it would
          // reach the model, so it does, now, instead of riding along with some later turn
          if (this.#interjections.length && (msg.stop_reason === 'end_turn' || msg.stop_reason === 'stop_sequence')) {
            this.#stage({ role: 'user', content: this.#interjections.splice(0).map((t) => ({ type: 'text' as const, text: `(the user sent this while you were working)\n${t}` })) })
            await this.#stageReminders(null)
            continue
          }
          // unattended runs: ending with open todos is a report, not proof the work is done
          const open = this.#plan.filter((i) => i.status !== 'completed')
          if (this.#d.autonomous && open.length && nudges < 2 && msg.stop_reason === 'end_turn') {
            nudges++
            this.#stage({
              role: 'user',
              content: `[automatic message from tack: nobody is watching this run] you ended your turn with ${open.length} unfinished todo(s):\n${renderPlan(this.#plan)}\nkeep going until they're done. if something is truly blocked, mark it and say exactly what's blocking it in your final message.`,
            })
            continue
          }
          break // end_turn, stop_sequence, or anything else terminal
        }

        let results: BetaToolResultBlockParam[]
        let interrupted = false
        try {
          results = await this.#runTools(calls, turn, round)
        } catch (err) {
          if (!(err instanceof Interrupted)) throw err
          results = (err as Interrupted & { results: BetaToolResultBlockParam[] }).results
          interrupted = true
        }
        const userContent: BetaContentBlockParam[] = [...results]
        for (const text of this.#interjections.splice(0)) {
          userContent.push({ type: 'text', text: `(the user sent this while you were working)\n${text}` })
        }
        this.#stage({ role: 'user', content: userContent })
        if (interrupted) {
          stopReason = 'interrupted'
          break
        }
        await this.#stageReminders(round)
      }
    } catch (err) {
      stopReason = 'error'
      this.#notice('error', describeError(err))
    } finally {
      this.#wrapping = true
      // whatever never got a reply: keep the user's words and any tool results (they answer
      // committed tool_use blocks), drop turn-scoped reminders (nothing depends on them)
      this.#dropPending()
      // typed mid-turn but the turn ended (ctrl-c, error, refusal, a limit) before a tool round
      // could carry it: say so, rather than slipping it into some later, unrelated turn
      const unsent = this.#interjections.splice(0)
      if (unsent.length) this.#notice('warn', `this didn't reach the model before the turn ended; send it again if it still applies: ${unsent.map((t) => JSON.stringify(t.length > 200 ? t.slice(0, 199) + '…' : t)).join(', ')}`)
      const receipt = await this.#receipt(startCheckpoint, before, started)
      if (startCheckpoint && receipt.files.length > 0) this.turnCheckpoints.push({ turn, id: startCheckpoint })
      this.transcript.log({ type: 'receipt', turn, stopReason, receipt })
      this.#busy = false
      this.#abort = null
      this.#emit({ type: 'turn_end', agentId: this.id, stopReason, receipt })
    }
    return { stopReason, text: finalText }
  }

  // ---------------------------------------------------------------- one request

  async #request(): Promise<BetaMessage | null> {
    const { params } = buildRequest({
      model: this.model,
      config: this.#d.config,
      system: this.transcript.header.system,
      tools: this.transcript.header.tools,
      messages: [...this.transcript.messages, ...this.#pending],
      container: this.#container,
      baseEffort: this.#initialEffort(),
      isSubagent: !!this.#d.isSubagent,
      previousMessageId: this.#previousMessageId,
    })
    this.transcript.assertPrefix(params.system, params.tools)

    const transient = { attempts: 0 }
    for (;;) {
      const signal = this.#abort!.signal
      if (signal.aborted) return null
      const stream = this.#d.client.beta.messages.stream(params, { signal })
      this.#wireStream(stream)
      try {
        const msg = await stream.finalMessage()
        this.#account(msg)
        return msg
      } catch (err) {
        if (err instanceof Anthropic.APIUserAbortError || signal.aborted) return null
        const wait = retryDelay(err, transient.attempts)
        if (wait === null) throw err
        transient.attempts++
        // whatever streamed before the drop is void: close the open block, and the notice tells
        // uis that the answer starts over (headless keeps only the final attempt's text)
        this.#emit({ type: 'block_end', agentId: this.id })
        this.#notice('warn', `${describeError(err)} — retrying in ${Math.round(wait / 1000)}s (attempt ${transient.attempts})`)
        await sleep(wait, signal).catch(() => {})
      }
    }
  }

  /**
   * /btw: one extra request on the side, built from the conversation as it stands (with
   * tools that are still running answered by a placeholder) plus the question. the same
   * system, tools and prefix as the main loop, so it reads from the prompt cache. nothing
   * is added to the transcript: the main task never sees the exchange
   */
  async sideQuestion(question: string, signal?: AbortSignal): Promise<{ text: string; costUsd: number; wantedTools: boolean }> {
    const msgs = [...this.transcript.messages, ...this.#pending] as Array<{ role: string; content: unknown }>
    const ask = `<side_question>\nThe user asks this on the side while you work. Answer briefly from what you already know, without tools. It's off the record: the main task won't see this exchange, so don't change plans because of it.\n\n${question}\n</side_question>`
    const blocks = (c: unknown) => (typeof c === 'string' ? [{ type: 'text', text: c }] : [...(c as unknown[])])
    const last = msgs.at(-1)
    let messages: unknown[]
    if (last?.role === 'assistant') {
      const uses = blocks(last.content).filter((b) => (b as { type: string }).type === 'tool_use') as Array<{ id: string }>
      const results = uses.map((u) => ({ type: 'tool_result', tool_use_id: u.id, content: '[still running when the user asked a side question]' }))
      messages = [...msgs, { role: 'user', content: [...results, { type: 'text', text: ask }] }]
    } else if (last?.role === 'user') {
      messages = [...msgs.slice(0, -1), { ...last, content: [...blocks(last.content), { type: 'text', text: ask }] }]
    } else {
      messages = [...msgs, { role: 'user', content: ask }]
    }
    const { params } = buildRequest({
      model: this.model,
      config: this.#d.config,
      system: this.transcript.header.system,
      tools: this.transcript.header.tools,
      messages: messages as never,
      container: this.#container,
      baseEffort: this.#initialEffort(),
      isSubagent: !!this.#d.isSubagent,
    })
    params.max_tokens = Math.min(params.max_tokens, 8000)
    const msg = await this.#d.client.beta.messages.stream(params, { signal }).finalMessage()
    const usd = costOf(msg.model ?? this.model, msg.usage)
    this.totals.costUsd += usd
    const text = msg.content
      .filter((b) => b.type === 'text')
      .map((b) => (b as { text: string }).text)
      .join('')
      .trim()
    return { text, costUsd: usd, wantedTools: msg.content.some((b) => b.type === 'tool_use') }
  }

  /** the session's top-level effort never changes after the first request (cache) */
  #initialEffort(): Effort {
    return this.#d.baseEffort
  }

  #wireStream(stream: BetaMessageStream): void {
    const toolBlocks = new Map<number, { id: string; name: string; bytes: number; lastEmit: number }>()
    stream.on('text', (delta) => this.#emit({ type: 'text', agentId: this.id, delta }))
    stream.on('thinking', (delta) => {
      if (delta) this.#emit({ type: 'thinking', agentId: this.id, delta })
    })
    stream.on('compaction', () => this.#emit({ type: 'compacted', agentId: this.id }))
    stream.on('streamEvent', (ev) => {
      if (ev.type === 'content_block_start' && ev.content_block.type === 'tool_use') {
        toolBlocks.set(ev.index, { id: ev.content_block.id, name: ev.content_block.name, bytes: 0, lastEmit: 0 })
        // without eager streaming the input arrives in one burst at the end; say what's being written now
        this.#emit({ type: 'tool_input', agentId: this.id, id: ev.content_block.id, name: ev.content_block.name, bytes: 0 })
      } else if (ev.type === 'content_block_delta' && ev.delta.type === 'input_json_delta') {
        const b = toolBlocks.get(ev.index)
        if (b) {
          b.bytes += ev.delta.partial_json.length
          const now = Date.now()
          if (now - b.lastEmit > 120) {
            b.lastEmit = now
            this.#emit({ type: 'tool_input', agentId: this.id, id: b.id, name: b.name, bytes: b.bytes })
          }
        }
      } else if (ev.type === 'content_block_stop') {
        this.#emit({ type: 'block_end', agentId: this.id })
      }
    })
    stream.on('contentBlock', (block) => {
      if (block.type === 'server_tool_use') {
        const input = block.input as Record<string, unknown>
        const arg = (input.query ?? input.url ?? '') as string
        this.#emit({ type: 'server_tool', agentId: this.id, name: block.name, summary: arg ? `${block.name} ${JSON.stringify(arg)}` : block.name })
      }
    })
  }

  #account(msg: BetaMessage): void {
    const u = msg.usage
    const usd = costOf(msg.model ?? this.model, u)
    this.totals.costUsd += usd
    this.totals.inputTokens += u.input_tokens
    this.totals.outputTokens += u.output_tokens
    this.totals.cacheReadTokens += u.cache_read_input_tokens ?? 0
    this.totals.cacheWriteTokens += u.cache_creation_input_tokens ?? 0
    this.totals.contextTokens = contextTokens(u)
    const window = caps(this.model).window
    this.#emit({ type: 'usage', agentId: this.id, usage: u, costUsd: usd, contextTokens: this.totals.contextTokens, contextWindow: window })
    this.transcript.log({ type: 'usage', id: msg.id, model: msg.model, stop: msg.stop_reason, usage: u, usd })
    if (this.#previousMessageId && msg.diagnostics?.cache_miss_reason && process.env.TACK_DEBUG) {
      this.#notice('warn', `cache miss: ${JSON.stringify(msg.diagnostics.cache_miss_reason)}`)
    }
    for (const t of msg.input_transformations ?? []) {
      if (t.type === 'thinking_dropped' && t.reason === 'prefix_binding_mismatch') {
        this.#notice('warn', `tack bug: a thinking block was dropped because history changed (${t.path}). please report this.`)
      }
    }
    this.#previousMessageId = msg.id
    if (msg.container?.id) this.#container = msg.container.id
  }

  #stage(m: BetaMessageParam): void {
    this.#pending.push(m)
  }

  #commitPending(): void {
    for (const m of this.#pending.splice(0)) this.transcript.append(m)
  }

  #dropPending(): void {
    const carry: string[] = []
    for (const m of this.#pending.splice(0)) {
      const turnScoped = m.role === 'system' && (m as { clear_at?: string }).clear_at === 'next_user_message'
      const reminderText = m.role === 'user' && Array.isArray(m.content) && m.content.length === 1 && m.content[0].type === 'text' && m.content[0].text.startsWith('<system-reminder>')
      if (turnScoped) carry.push(String(m.content))
      else if (reminderText) carry.push((m.content as Array<{ text: string }>)[0].text.replace(/^<system-reminder>\n|\n<\/system-reminder>$/g, ''))
      else this.transcript.append(m)
    }
    // the model never saw these (no reply came back), so they're still news next turn
    if (carry.length) this.#reminders.unshift(...carry)
  }

  // ---------------------------------------------------------------- tools

  async #runTools(calls: ToolUseBlock[], turn: number, round: number): Promise<BetaToolResultBlockParam[]> {
    this.#toolCalls += calls.length
    const prepared = await Promise.all(calls.map((c) => this.#prepare(c)))
    const results = new Map<string, ToolResult>()
    let checkpointed = false
    let effectRan = false

    // consecutive read-only calls run together; anything with effects runs alone, in order
    const groups: Prepared[][] = []
    for (const p of prepared) {
      const parallel = (q: Prepared) => !q.early && q.cls?.effect === 'read' && !q.cls.exclusive && q.verdict === 'allow'
      const last = groups[groups.length - 1]
      if (parallel(p) && last && last.every(parallel)) last.push(p)
      else groups.push([p])
    }

    const settle = (p: Prepared, r: ToolResult) => results.set(p.block.id, r)
    try {
      for (const group of groups) {
        if (this.#abort?.signal.aborted) throw new Interrupted()
        await Promise.all(
          group.map(async (p) => {
            if (p.early) {
              this.#emit({ type: 'tool_start', agentId: this.id, id: p.block.id, name: p.block.name, summary: this.#summary(p), input: p.input })
              this.#emit({ type: 'tool_end', agentId: this.id, id: p.block.id, name: p.block.name, result: p.early, ms: 0 })
              settle(p, p.early)
              return
            }
            const spec = p.spec!
            let cls = p.cls!
            let verdict = p.verdict!
            this.#emit({ type: 'tool_start', agentId: this.id, id: p.block.id, name: spec.name, summary: this.#summary(p), input: p.input })
            const t0 = Date.now()
            let result: ToolResult
            // every call in a round was classified before any ran. once something with effects
            // has run (`ln -s ~ link`), a later call (`echo >> link/.zshrc`) may land somewhere
            // worse than it was judged for, so effectful calls are judged again right before running
            if (cls.effect !== 'read' && effectRan) {
              const again = await Promise.resolve(spec.classify(p.input, this.#ctx(p.block.id))).catch(() => cls)
              if (RANK[again.effect] > RANK[cls.effect] || (guardKind(again) && !guardKind(cls)) || (again.catastrophic && !cls.catastrophic)) {
                cls = again
                const d = this.#decide(spec.name, p.input, cls)
                if (guardKind(cls) && d.verdict !== 'deny') d.verdict = 'ask'
                if (d.verdict === 'deny') {
                  result = { isError: true, content: `blocked: ${d.reason || cls.reason || spec.name}. (an earlier call in this batch changed what this one would do.) don't work around it.` }
                  this.#emit({ type: 'tool_end', agentId: this.id, id: p.block.id, name: spec.name, result, ms: Date.now() - t0 })
                  settle(p, result)
                  return
                }
                if (d.verdict === 'ask') verdict = 'ask'
              }
            }
            if (verdict === 'ask') {
              const blocked = await this.#authorize(p, spec, cls)
              if (blocked) {
                result = blocked
                this.#emit({ type: 'tool_end', agentId: this.id, id: p.block.id, name: spec.name, result, ms: Date.now() - t0 })
                settle(p, result)
                return
              }
            }
            if (cls.effect !== 'read') effectRan = true
            if (cls.effect !== 'read' && !checkpointed && this.#d.checkpoints.available) {
              checkpointed = true
              await this.#d.checkpoints.snapshot(`${this.id} turn ${turn} round ${round}: before ${spec.name}`, turn).catch(() => null)
            }
            try {
              result = await spec.run(p.input, this.#ctx(p.block.id))
            } catch (err) {
              if (this.#abort?.signal.aborted) throw new Interrupted()
              result = { isError: true, content: `${spec.name} crashed: ${(err as Error).message ?? String(err)}` }
            }
            result = this.#cap(result, spec.name, p.block.id)
            // tools that call a model themselves (the browser's page filter) report what it cost
            if (typeof result.meta?.costUsd === 'number') this.totals.costUsd += result.meta.costUsd
            if (result.meta?.command !== undefined) {
              this.#commands.push({ command: String(result.meta.command), exitCode: result.meta.exitCode ?? null, ms: Date.now() - t0 })
            }
            this.#emit({ type: 'tool_end', agentId: this.id, id: p.block.id, name: spec.name, result, ms: Date.now() - t0 })
            settle(p, result)
          }),
        )
      }
    } catch (err) {
      if (!(err instanceof Interrupted) && !this.#abort?.signal.aborted) throw err
      // ctrl-c: answer every call so the transcript stays valid
      const out = calls.map((c) => toResultBlock(c.id, results.get(c.id) ?? { isError: true, content: 'interrupted by the user before this ran (or finished). nothing after this point happened.' }))
      throw Object.assign(new Interrupted(), { results: out })
    }
    return calls.map((c) => toResultBlock(c.id, results.get(c.id)!))
  }

  async #prepare(block: ToolUseBlock): Promise<Prepared> {
    const spec = this.#tools.get(block.name)
    let input = block.input
    if (!spec) {
      return { block, input, early: { isError: true, content: `there is no tool named "${block.name}". available: ${[...this.#tools.keys()].join(', ')}` } }
    }
    if (spec.aliases) block = { ...block, input: applyAliases(input, spec.aliases) }
    input = block.input
    const problems = validate(spec.input_schema, input)
    if (problems.length) {
      return {
        block,
        spec,
        input,
        early: { isError: true, content: `invalid input for ${spec.name}, nothing ran:\n- ${problems.join('\n- ')}\nfix the input and call it again.` },
      }
    }
    let cls: Classification
    try {
      cls = await spec.classify(input, this.#ctx(block.id))
    } catch (err) {
      return { block, spec, input, early: { isError: true, content: `${spec.name}: ${(err as Error).message}` } }
    }
    const mode = this.#d.config.permissionMode
    const decision = this.#decide(spec.name, input, cls)
    let verdict = decision.verdict
    // root and hard-deny calls: no mode, allow rule, session approval or reviewer gets them
    // through. a deny (plan mode, a deny rule) still wins
    if (guardKind(cls) && verdict !== 'deny') verdict = 'ask'
    if (guardKind(cls) && verdict === 'deny') this.#audit(spec, input, cls, { human: null, reviewer: null, outcome: 'blocked', by: mode === 'plan' ? 'plan mode' : `a deny rule${decision.reason ? ` (${decision.reason})` : ''}` })
    if (verdict === 'deny') {
      return {
        block,
        spec,
        input,
        cls,
        verdict,
        early: {
          isError: true,
          content:
            mode === 'plan'
              ? `blocked: tack is in plan mode (read-only). ${cls.reason ?? ''} describe the change instead, or ask the user to leave plan mode.`
              : `blocked: ${decision.reason || cls.reason || spec.name}. nobody can approve this from here; don't work around it. tell the user what you needed and why.`,
        },
      }
    }
    return { block, spec, input, cls, verdict }
  }

  /** policy verdict + reason. review mode uses auto's table; its asks go to the reviewer */
  #decide(tool: string, input: unknown, cls: Classification): { verdict: Verdict; reason: string } {
    const mode = this.#d.config.permissionMode === 'review' ? 'auto' : this.#d.config.permissionMode
    return this.#d.policy.evaluate?.(tool, input, cls, mode) ?? { verdict: this.#d.policy.decide(tool, input, cls, mode), reason: '' }
  }

  /**
   * a call that needs a yes. in review mode (or when the user hands it over) the reviewer
   * model decides; otherwise the human. returns null to proceed, or the result to send back
   */
  async #authorize(p: Prepared, spec: ToolSpec, cls: Classification): Promise<ToolResult | null> {
    if (guardKind(cls)) return this.#authorizeGuarded(p, spec, cls)
    const ui = this.#d.ui
    const reviewer = this.#d.reviewer
    const summary = this.#summary(p)
    let note: string | undefined
    const reviewed = async (): Promise<ToolResult | null | 'undecided'> => {
      const v = await this.#review(p, spec, cls, summary)
      if (v === 'allow') return null
      if (typeof v === 'object') return v
      note = `the reviewer couldn't decide this one`
      return 'undecided'
    }

    if (reviewer && this.#d.config.permissionMode === 'review') {
      // after 3 denials in a row (or 20 in all) the loop is probably fighting the reviewer:
      // bring the human back in rather than letting it grind on
      if (reviewer.tripped && ui.interactive) {
        if (!this.#trippedNoticed) {
          this.#trippedNoticed = true
          this.#notice('warn', `the reviewer has denied ${reviewer.consecutiveDenials >= 3 ? '3 calls in a row' : '20 calls this session'}; asking you directly for now.`)
        }
        note = 'the reviewer has been denying a lot, so you decide'
      } else {
        const r = await reviewed()
        if (r !== 'undecided') return r
        if (!ui.interactive) return { isError: true, content: `not run: the reviewer couldn't decide on this ${spec.name} call and nobody is here to approve it. take a different approach or explain what you needed.` }
      }
    }

    for (let asked = 0; ; asked++) {
      const decision = await ui.approve({ tool: spec.name, summary, classification: cls, input: p.input, agentId: this.id, reviewerAvailable: !!reviewer && asked === 0, reviewerNote: note })
      if (decision.kind === 'allow') return null
      if (decision.kind === 'allow_session') {
        this.#d.policy.remember(spec.name, p.input, cls)
        return null
      }
      if (decision.kind === 'deny') {
        this.#denials.push(`${summary} (declined by the user${decision.feedback ? `: ${decision.feedback}` : ''})`)
        return { isError: true, content: `the user declined this ${spec.name} call.${decision.feedback ? ` their note: ${decision.feedback}` : ''} don't retry it another way; adjust the approach or ask.` }
      }
      // review / review_session
      if (!reviewer || asked > 0) return { isError: true, content: `not run: no decision was made on this ${spec.name} call.` }
      if (decision.kind === 'review_session') {
        this.#d.config.permissionMode = 'review'
        this.#notice('info', `review mode on: ${reviewer.model} answers permission prompts from now on (/mode auto to take them back).`)
      }
      const r = await reviewed()
      if (r !== 'undecided') return r
    }
  }

  /**
   * root (sudo & co, or a command tack couldn't check) and hard-deny calls. only the human
   * decides: in review mode the reviewer still looks, but its verdict is a note on the prompt,
   * never the answer. a hard-deny call runs only when the human types the command back.
   * headless, nobody can approve them. every attempt goes to the audit log
   */
  async #authorizeGuarded(p: Prepared, spec: ToolSpec, cls: Classification): Promise<ToolResult | null> {
    const ui = this.#d.ui
    const reviewer = this.#d.reviewer
    const summary = this.#summary(p)
    const kind = guardKind(cls)!
    const reason = (kind === 'catastrophic' ? cls.catastrophic : cls.privileged) ?? cls.reason ?? spec.name
    const what = kind === 'catastrophic' ? "is on tack's hard-deny list" : 'runs as root (or couldn\'t be checked)'
    let said: { decision: string; risk: string; reason: string; model: string } | null = null
    let note: string | undefined
    if (reviewer && this.#d.config.permissionMode === 'review') {
      const v = await reviewer.review(
        { tool: spec.name, input: p.input, summary, classification: cls, userIntent: this.#recentUserIntent(), agentNote: this.#recentAgentNote(), root: this.#d.root, priorDenials: this.#denials },
        this.#abort?.signal,
      )
      this.totals.costUsd += v.costUsd
      said = { decision: v.decision, risk: v.risk, reason: v.reason, model: v.model }
      this.transcript.log({ type: 'review', tool: spec.name, summary, advisory: true, ...v })
      const would = v.decision === 'allow' ? 'would allow it' : v.decision === 'deny' ? 'would deny it' : "couldn't decide"
      note = `reviewer (${v.model}, advisory only) ${would}: ${v.reason}`
      this.#notice('info', `this one ${what}, so you decide; the reviewer's view is only a note.`)
    }
    if (!ui.interactive) {
      this.#audit(spec, p.input, cls, { human: null, reviewer: said, outcome: 'denied', by: 'nobody at the keyboard (headless)' })
      return { isError: true, content: `not run: this ${spec.name} call ${what} (${reason}), and only a person at the keyboard can approve that. nobody is here, so say what you needed and why instead.` }
    }
    const decision = await ui.approve({ tool: spec.name, summary, classification: cls, input: p.input, agentId: this.id, reviewerAvailable: false, reviewerNote: note, guard: { kind, reason, ...(cls.confirm ? { confirm: cls.confirm } : {}) } })
    if (decision.kind === 'allow' || decision.kind === 'allow_session') {
      if (kind === 'catastrophic') {
        const typed = decision.kind === 'allow' ? decision.typed : undefined
        const whole = (p.input as { command?: unknown })?.command
        if (typed === undefined || !(sameCommand(typed, cls.confirm ?? '') || (typeof whole === 'string' && sameCommand(typed, whole)))) {
          this.#audit(spec, p.input, cls, { human: typed === undefined ? 'approved without typing the command' : 'typed something else', reviewer: said, outcome: 'denied', by: 'confirmation' })
          this.#denials.push(`${summary} (hard-deny list; not confirmed by the user)`)
          return { isError: true, content: `not run: this ${spec.name} call is on tack's hard-deny list (${reason}) and the user didn't confirm it by typing it back. don't retry it another way.` }
        }
        this.#audit(spec, p.input, cls, { human: 'typed the command back', reviewer: said, outcome: 'ran' })
        return null
      }
      this.#audit(spec, p.input, cls, { human: 'approved', reviewer: said, outcome: 'ran' })
      return null
    }
    if (decision.kind === 'deny') {
      this.#audit(spec, p.input, cls, { human: `denied${decision.feedback ? `: ${decision.feedback}` : ''}`, reviewer: said, outcome: 'denied' })
      this.#denials.push(`${summary} (declined by the user${decision.feedback ? `: ${decision.feedback}` : ''})`)
      return { isError: true, content: `the user declined this ${spec.name} call.${decision.feedback ? ` their note: ${decision.feedback}` : ''} don't retry it another way; adjust the approach or ask.` }
    }
    this.#audit(spec, p.input, cls, { human: 'no decision', reviewer: said, outcome: 'denied' })
    return { isError: true, content: `not run: no decision was made on this ${spec.name} call.` }
  }

  /** one line per root / hard-deny attempt: in the session transcript, and in dataDir/audit.jsonl across sessions */
  #audit(spec: ToolSpec, input: unknown, cls: Classification, r: { human: string | null; reviewer: { decision: string; risk: string; reason: string; model: string } | null; outcome: 'ran' | 'denied' | 'blocked'; by?: string }): void {
    const kind = guardKind(cls)
    const cmd = (input as { command?: unknown })?.command
    const rec = {
      type: 'guard' as const,
      kind,
      tool: spec.name,
      command: typeof cmd === 'string' ? cmd : cls.confirm ?? this.#summaryOf(spec, input),
      reason: kind === 'catastrophic' ? cls.catastrophic : cls.privileged,
      mode: this.#d.config.permissionMode,
      reviewer: r.reviewer,
      human: r.human,
      outcome: r.outcome,
      ...(r.by ? { by: r.by } : {}),
    }
    this.transcript.log(rec)
    try {
      const dir = this.#d.config.dataDir
      mkdirSync(dir, { recursive: true })
      appendFileSync(join(dir, 'audit.jsonl'), JSON.stringify({ at: new Date().toISOString(), session: this.#d.sessionId, agent: this.id, root: this.#d.root, ...rec }) + '\n')
    } catch (e) {
      this.#notice('warn', `couldn't write the audit log: ${(e as Error).message}`)
    }
  }

  #summaryOf(spec: ToolSpec, input: unknown): string {
    try {
      return spec.summarize?.(input) ?? spec.name
    } catch {
      return spec.name
    }
  }

  /** 'allow', a blocked ToolResult, or 'undecided' */
  async #review(p: Prepared, spec: ToolSpec, cls: Classification, summary: string): Promise<'allow' | ToolResult | 'undecided'> {
    const reviewer = this.#d.reviewer!
    const v = await reviewer.review(
      {
        tool: spec.name,
        input: p.input,
        summary,
        classification: cls,
        userIntent: this.#recentUserIntent(),
        agentNote: this.#recentAgentNote(),
        root: this.#d.root,
        priorDenials: this.#denials,
      },
      this.#abort?.signal,
    )
    this.totals.costUsd += v.costUsd
    this.#emit({ type: 'review', agentId: this.id, id: p.block.id, tool: spec.name, summary, decision: v.decision, risk: v.risk, reason: v.reason, model: v.model, ms: v.ms })
    this.transcript.log({ type: 'review', tool: spec.name, summary, ...v })
    if (v.decision === 'allow') return 'allow'
    if (v.decision === 'deny') {
      this.#denials.push(`${summary} (denied by the reviewer: ${v.reason})`)
      return { isError: true, content: `the reviewer (${v.model}) blocked this ${spec.name} call: ${v.reason} don't work around it. take a different approach, or ask the user if it's truly needed.` }
    }
    return 'undecided'
  }

  /** the user's own words from the last couple of turns (no preamble, no tool results) */
  #recentUserIntent(): string {
    const texts: string[] = []
    const all = [...this.transcript.messages, ...this.#pending]
    for (let i = all.length - 1; i >= 0 && texts.length < 3; i--) {
      const m = all[i]
      if (m.role !== 'user') continue
      const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : (m.content as Array<{ type: string; text?: string }>)
      for (const b of blocks) {
        if (b.type !== 'text' || !b.text) continue
        if (b.text.startsWith('<environment>') || b.text.startsWith('<system-reminder>') || b.text.startsWith('[automatic message from tack')) continue
        texts.unshift(b.text)
      }
    }
    return texts.join('\n---\n')
  }

  /** what the agent said (text or progress notes) in the response that made this call */
  #recentAgentNote(): string | undefined {
    const last = this.transcript.last()
    if (!last || last.role !== 'assistant' || !Array.isArray(last.content)) return undefined
    const said = (last.content as Array<{ type: string; text?: string; thinking?: string }>)
      .map((b) => (b.type === 'text' ? b.text : b.type === 'thinking' ? b.thinking : ''))
      .filter((t): t is string => !!t && !!t.trim())
      .join('\n')
    return said || undefined
  }

  #ctx(toolUseId: string): ToolContext {
    const d = this.#d
    return {
      root: d.root,
      cwd: d.cwd,
      signal: this.#abort?.signal ?? new AbortController().signal,
      toolUseId,
      agentId: this.id,
      sessionId: d.sessionId,
      scratchDir: d.scratchDir,
      files: d.files,
      checkpoints: d.checkpoints,
      ui: d.ui,
      subagents: d.subagents,
      plan: {
        get: () => this.#plan,
        set: (items) => {
          this.#plan = items
          this.#emit({ type: 'plan', agentId: this.id, items })
        },
      },
      remind: (text) => this.remind(text),
      emit: (ev) => this.#emit(ev),
      config: d.config,
    }
  }

  #summary(p: Prepared): string {
    try {
      return p.spec?.summarize?.(p.input as never, this.#ctx(p.block.id)) ?? p.block.name
    } catch {
      return p.block.name
    }
  }

  /** last-resort size cap: spill the full text to a file and show head + tail */
  #cap(result: ToolResult, name: string, id: string): ToolResult {
    if (typeof result.content !== 'string' || result.content.length <= RESULT_CHAR_CAP) return result
    const full = result.content
    mkdirSync(this.#d.scratchDir, { recursive: true })
    const file = join(this.#d.scratchDir, `${name}-${id.slice(-8)}.txt`)
    writeFileSync(file, full)
    const head = full.slice(0, RESULT_CHAR_CAP * 0.6)
    const tail = full.slice(-RESULT_CHAR_CAP * 0.3)
    const lines = full.split('\n').length
    return {
      ...result,
      content: `${head}\n\n[… ${full.length - head.length - tail.length} chars omitted. the full ${lines}-line result is saved at ${file}; read it with offset/limit or grep it instead of re-running …]\n\n${tail}`,
    }
  }

  // ---------------------------------------------------------------- reminders

  /** stage this round's notes for the model as one turn-scoped system message */
  async #stageReminders(round: number | null): Promise<void> {
    const notes = this.#reminders.splice(0)
    try {
      const changed = await this.#d.files.externallyChanged()
      if (changed.length) {
        notes.push(`these files changed on disk since you last read them (the user or another process edited them): ${changed.join(', ')}. re-read before relying on or editing them.`)
      }
    } catch {
      /* the ledger is best-effort here */
    }
    // no plan check-ins or "say something" nudges: current models keep their own plan and
    // narrate unprompted; harness reminders here only carry facts the model can't see
    void round
    if (!notes.length) return
    const text = notes.join('\n\n')
    if (caps(this.model).systemMessages) {
      this.#stage({ role: 'system', clear_at: 'next_user_message', content: text } as BetaMessageParam)
    } else {
      // older models: a text block in a user turn is the closest thing
      this.#stage({ role: 'user', content: [{ type: 'text', text: `<system-reminder>\n${text}\n</system-reminder>` }] })
    }
  }

  // ---------------------------------------------------------------- receipts

  async #receipt(startCheckpoint: string | null, before: AgentTotals, started: number): Promise<TurnReceipt> {
    let files: TurnReceipt['files'] = []
    if (startCheckpoint) {
      try {
        files = await this.#d.checkpoints.changesSince(startCheckpoint)
      } catch {
        /* receipts are best-effort */
      }
    }
    return {
      files,
      commands: this.#commands,
      costUsd: this.totals.costUsd - before.costUsd,
      inputTokens: this.totals.inputTokens - before.inputTokens,
      outputTokens: this.totals.outputTokens - before.outputTokens,
      cacheReadTokens: this.totals.cacheReadTokens - before.cacheReadTokens,
      cacheWriteTokens: this.totals.cacheWriteTokens - before.cacheWriteTokens,
      ms: Date.now() - started,
      checkpoint: startCheckpoint,
    }
  }

  #notice(level: 'info' | 'warn' | 'error', text: string): void {
    this.#emit({ type: 'notice', agentId: this.id, level, text })
    this.transcript.log({ type: 'notice', level, text })
  }

  #emit(ev: AgentEvent): void {
    try {
      this.#d.emit(ev)
    } catch {
      /* a broken renderer must never kill the loop */
    }
  }
}

// ---------------------------------------------------------------- helpers

export function renderPlan(items: PlanItem[]): string {
  const mark = { pending: '[ ]', in_progress: '[>]', completed: '[x]' } as const
  return items.map((i) => `${mark[i.status] ?? '[ ]'} ${i.content}`).join('\n')
}

/** rename habitual parameter names (top level, and inside an `edits` array) to ours */
export function applyAliases(input: unknown, aliases: Record<string, string>): unknown {
  const rename = (o: unknown): unknown => {
    if (!o || typeof o !== 'object' || Array.isArray(o)) return o
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
      const to = aliases[k]
      if (to && !(to in (o as Record<string, unknown>))) out[to] = v
      else out[k] = v
    }
    if (Array.isArray(out.edits)) out.edits = out.edits.map(rename)
    return out
  }
  return rename(input)
}

function toResultBlock(id: string, r: ToolResult): BetaToolResultBlockParam {
  const block: BetaToolResultBlockParam = { type: 'tool_result', tool_use_id: id, content: r.content }
  if (r.isError) block.is_error = true
  if (typeof r.content === 'string' && r.content.length === 0) block.content = '(no output)'
  return block
}

function truncatedResult(c: ToolUseBlock, maxTokens: number, contextFull = false): BetaToolResultBlockParam {
  const why = contextFull ? 'the context window filled up' : `your response hit the ${maxTokens}-token output limit`
  return {
    type: 'tool_result',
    tool_use_id: c.id,
    is_error: true,
    content: `not run: ${why} while writing this call, so its input is cut off. split it up — e.g. write a large file as a skeleton first, then fill it with several edit calls.`,
  }
}

function textOf(content: BetaContentBlockParam[] | BetaMessage['content']): string {
  return (content as Array<{ type: string; text?: string }>)
    .filter((b) => b.type === 'text')
    .map((b) => b.text ?? '')
    .join('')
}

/**
 * what of a response goes back into history. after a mid-output server-side fallback,
 * the declined model's thinking / tool_use / unpaired server_tool_use blocks before the
 * last `fallback` block must not be echoed (the fallback block itself stays in place).
 */
export function echoable(content: BetaMessage['content']): BetaContentBlockParam[] {
  const blocks = content as unknown as Array<{ type: string; id?: string; tool_use_id?: string }>
  const last = blocks.map((b) => b.type).lastIndexOf('fallback')
  if (last < 0) return content as BetaContentBlockParam[]
  const answered = new Set(blocks.slice(0, last).map((b) => b.tool_use_id).filter(Boolean))
  return blocks.filter((b, i) => {
    if (i >= last) return true
    if (b.type === 'thinking' || b.type === 'redacted_thinking' || b.type === 'tool_use') return false
    if (b.type === 'server_tool_use') return answered.has(b.id)
    return true
  }) as unknown as BetaContentBlockParam[]
}

/** the notice the loop emits before re-sending a request whose response was lost */
export const RETRY_NOTICE = / — retrying in \d+s \(attempt \d+\)$/

function retryDelay(err: unknown, attempts: number): number | null {
  // no credentials at all: waiting won't produce some
  if (err instanceof Anthropic.CredentialsError) return null
  if (err instanceof Anthropic.APIError) {
    const status = err.status ?? 0
    const overloaded = status === 529 || /overloaded/i.test(String((err as { error?: unknown }).error ? JSON.stringify((err as { error?: unknown }).error) : err.message))
    if ((status === 429 || status >= 500 || overloaded || status === 0) && attempts < 5) {
      const ra = Number((err.headers as Headers | undefined)?.get?.('retry-after'))
      return Number.isFinite(ra) && ra > 0 ? ra * 1000 : [2000, 5000, 10_000, 20_000, 40_000][attempts]
    }
    return null
  }
  // connection dropped mid-stream, or a tool input the tolerant parser couldn't read
  return attempts < 2 ? 1500 * (attempts + 1) : null
}

const AUTH_HINT = 'sign in with `ant auth login`, or export ANTHROPIC_API_KEY, then try again.'

function describeError(err: unknown): string {
  if (err instanceof Anthropic.CredentialsError) return `no anthropic credentials found. ${AUTH_HINT}`
  if (err instanceof Anthropic.APIError) {
    const body = (err as { error?: { error?: { message?: string } } }).error?.error?.message
    const line = `api error ${err.status ?? ''}: ${body ?? err.message}`.trim()
    return err.status === 401 ? `${line}. ${AUTH_HINT}` : line
  }
  const msg = (err as Error)?.message ?? String(err)
  // the sdk's json parse failure for a tool input embeds the whole broken input; summarize it
  const tool = /Unable to parse tool parameter JSON/i.test(msg)
  if (tool) return "claude's tool call came back as malformed json (it happens with big code bodies); asking it again"
  return msg
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => {
      clearTimeout(t)
      reject(new Error('aborted'))
    }, { once: true })
  })
}
