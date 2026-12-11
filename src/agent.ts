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
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildRequest, caps, contextTokens, costOf } from './api.ts'
import type { Transcript } from './transcript.ts'
import { validate } from './tools/validate.ts'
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
  #abort: AbortController | null = null
  #plan: PlanItem[] = []
  #reminders: string[] = []
  #interjections: string[] = []
  #pendingEffort: Effort | null = null
  #effort: Effort
  #previousMessageId: string | undefined
  #commands: TurnReceipt['commands'] = []
  #roundsSincePlan = 0
  #silentRounds = 0
  #rounds = 0
  #toolCalls = 0
  /** staged messages: sent with the next request, committed only with the reply to them */
  #pending: BetaMessageParam[] = []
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

  /** the user typed while the agent was working. delivered at the next tool round */
  interject(text: string): boolean {
    if (!this.#busy) return false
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

  setModel(model: string): void {
    if (model === this.model) return
    this.model = model
    this.#emit({ type: 'notice', agentId: this.id, level: 'info', text: `model → ${model}. the prompt cache restarts, and thinking from the previous model is dropped server-side.` })
  }

  /** run one user turn until the model stops. never throws; errors become notices */
  async runTurn(content: string | BetaContentBlockParam[]): Promise<{ stopReason: string; text: string }> {
    if (this.#busy) throw new Error('agent is busy')
    this.#busy = true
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
          break
        }

        // the reply answers what's pending, so they enter history together
        const content = echoable(msg.content)
        this.#commitPending()
        this.transcript.append({ role: 'assistant', content })
        const said = textOf(content)
        if (said.trim()) finalText = said
        this.#silentRounds = said.trim() ? 0 : this.#silentRounds + 1

        if (msg.stop_reason === 'pause_turn') continue // a server tool loop paused; resend to resume it

        const calls = content.filter((b): b is ToolUseBlock => b.type === 'tool_use')
        if (msg.stop_reason === 'max_tokens' && calls.length > 0) {
          // a cut-off tool input can still parse; never run it. answer it so history stays valid
          this.#stage({ role: 'user', content: calls.map((c) => truncatedResult(c, this.#d.config.maxTokens)) })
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
      // whatever never got a reply: keep the user's words and any tool results (they answer
      // committed tool_use blocks), drop turn-scoped reminders (nothing depends on them)
      this.#dropPending()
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
        this.#notice('warn', `${describeError(err)} — retrying in ${Math.round(wait / 1000)}s (attempt ${transient.attempts})`)
        await sleep(wait, signal).catch(() => {})
      }
    }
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

    // consecutive read-only calls run together; anything with effects runs alone, in order
    const groups: Prepared[][] = []
    for (const p of prepared) {
      const isRead = !p.early && p.cls?.effect === 'read' && p.verdict === 'allow'
      const last = groups[groups.length - 1]
      if (isRead && last && last.every((q) => !q.early && q.cls?.effect === 'read' && q.verdict === 'allow')) last.push(p)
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
            const cls = p.cls!
            this.#emit({ type: 'tool_start', agentId: this.id, id: p.block.id, name: spec.name, summary: this.#summary(p), input: p.input })
            const t0 = Date.now()
            let result: ToolResult
            if (p.verdict === 'ask') {
              const decision = await this.#d.ui.approve({ tool: spec.name, summary: this.#summary(p), classification: cls, input: p.input, agentId: this.id })
              if (decision.kind === 'deny') {
                result = { isError: true, content: `the user declined this ${spec.name} call.${decision.feedback ? ` their note: ${decision.feedback}` : ''} don't retry it another way; adjust the approach or ask.` }
                this.#emit({ type: 'tool_end', agentId: this.id, id: p.block.id, name: spec.name, result, ms: Date.now() - t0 })
                settle(p, result)
                return
              }
              if (decision.kind === 'allow_session') this.#d.policy.remember(spec.name, p.input, cls)
            }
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
    const input = block.input
    if (!spec) {
      return { block, input, early: { isError: true, content: `there is no tool named "${block.name}". available: ${[...this.#tools.keys()].join(', ')}` } }
    }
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
    const decision = this.#d.policy.evaluate?.(spec.name, input, cls, mode) ?? { verdict: this.#d.policy.decide(spec.name, input, cls, mode), reason: '' }
    const verdict = decision.verdict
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
          this.#roundsSincePlan = 0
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
    if (round !== null && this.#plan.some((i) => i.status !== 'completed')) {
      if (++this.#roundsSincePlan >= 15) {
        this.#roundsSincePlan = 0
        notes.push(`plan check-in. your todos as last saved:\n${renderPlan(this.#plan)}\nif they've drifted from what you're actually doing, update them.`)
      }
    }
    // with display "updates" the user already sees between-tool progress notes
    if (round !== null && !this.#d.isSubagent && this.#d.config.thinkingDisplay !== 'updates' && this.#silentRounds >= 8) {
      this.#silentRounds = 0
      notes.push("the user hasn't heard from you in a while. a one-line note on where things stand helps them follow along.")
    }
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

function toResultBlock(id: string, r: ToolResult): BetaToolResultBlockParam {
  const block: BetaToolResultBlockParam = { type: 'tool_result', tool_use_id: id, content: r.content }
  if (r.isError) block.is_error = true
  if (typeof r.content === 'string' && r.content.length === 0) block.content = '(no output)'
  return block
}

function truncatedResult(c: ToolUseBlock, maxTokens: number): BetaToolResultBlockParam {
  return {
    type: 'tool_result',
    tool_use_id: c.id,
    is_error: true,
    content: `not run: your response hit the ${maxTokens}-token output limit while writing this call, so its input is cut off. split it up — e.g. write a large file as a skeleton first, then fill it with several edit calls.`,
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

function retryDelay(err: unknown, attempts: number): number | null {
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

function describeError(err: unknown): string {
  if (err instanceof Anthropic.APIError) {
    const body = (err as { error?: { error?: { message?: string } } }).error?.error?.message
    return `api error ${err.status ?? ''}: ${body ?? err.message}`.trim()
  }
  return (err as Error)?.message ?? String(err)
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
