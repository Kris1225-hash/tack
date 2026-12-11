// a RuntimeHandle stand-in for ui tests. each send() plays the next scripted turn: either a
// list of AgentEvents (emitted one per tick, like a stream) or a function that drives the
// turn itself (to call ui.approve/ask, wait on the test, emit whatever it likes).
import type {
  AgentEvent,
  CheckpointInfo,
  Effort,
  FileChange,
  PermissionMode,
  PlanItem,
  RestoreResult,
  RuntimeHandle,
  SessionStats,
  SubagentInfo,
  TackConfig,
  ToolResult,
  TurnReceipt,
  UIBridge,
} from '../../src/types.ts'
import { DEFAULTS } from '../../src/config.ts'

export interface TurnContext {
  text: string
  images?: string[]
  rt: FakeRuntime
  emit(ev: AgentEvent): void
  signal: AbortSignal
}

export type TurnScript = AgentEvent[] | ((ctx: TurnContext) => Promise<void> | void)

export function receipt(over: Partial<TurnReceipt> = {}): TurnReceipt {
  return { files: [], commands: [], costUsd: 0.01, inputTokens: 100, outputTokens: 50, cacheReadTokens: 900, cacheWriteTokens: 0, ms: 1200, checkpoint: null, ...over }
}

/** turn_start, the text in a few deltas, block_end, turn_end */
export function textTurn(text: string, opts: { stopReason?: string; chunk?: number; agentId?: string } = {}): AgentEvent[] {
  const agentId = opts.agentId ?? 'main'
  const chunk = opts.chunk ?? 7
  const evs: AgentEvent[] = [{ type: 'turn_start', agentId }]
  for (let i = 0; i < text.length; i += chunk) evs.push({ type: 'text', agentId, delta: text.slice(i, i + chunk) })
  evs.push({ type: 'block_end', agentId })
  evs.push({ type: 'turn_end', agentId, stopReason: opts.stopReason ?? 'end_turn', receipt: receipt() })
  return evs
}

/** tool_start + tool_end for one call */
export function toolCall(id: string, name: string, summary: string, result: ToolResult, opts: { agentId?: string; ms?: number } = {}): AgentEvent[] {
  const agentId = opts.agentId ?? 'main'
  return [
    { type: 'tool_start', agentId, id, name, summary, input: {} },
    { type: 'tool_end', agentId, id, name, result, ms: opts.ms ?? 5 },
  ]
}

const tick = () => new Promise<void>((r) => setImmediate(r))

export class FakeRuntime implements RuntimeHandle {
  readonly config: TackConfig
  readonly sessionId = '20261211-1200-abc123'
  readonly root: string
  ui: UIBridge | null
  busy = false

  // what the ui did to us
  sent: Array<{ text: string; images?: string[] }> = []
  interjected: string[] = []
  interrupts = 0
  effort: Effort = 'high'
  model = 'claude-opus-5-5'
  mode: PermissionMode = 'auto'
  rewound: string[] = []
  closed = false

  // what we report back
  checkpointList: CheckpointInfo[] = []
  undoResult: RestoreResult | null = null
  changes: FileChange[] = []
  planItems: PlanItem[] = []
  statsOver: Partial<SessionStats> = {}
  /** emit a notice when the model changes, like the real agent does */
  announceModel = true

  readonly #listeners = new Set<(ev: AgentEvent) => void>()
  readonly #scripts: TurnScript[]
  #abort: AbortController | null = null

  constructor(opts: { scripts?: TurnScript[]; root?: string; dataDir?: string; ui?: UIBridge } = {}) {
    this.#scripts = [...(opts.scripts ?? [])]
    this.root = opts.root ?? '/tmp/tack-fake-root'
    this.ui = opts.ui ?? null
    // the real defaults, so the fake keeps up with new config fields
    this.config = { ...DEFAULTS, model: this.model, prefixMismatch: 'error', webTools: false, dataDir: opts.dataDir ?? '/tmp/tack-fake-data' }
  }

  addScript(s: TurnScript): void {
    this.#scripts.push(s)
  }

  on(listener: (ev: AgentEvent) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  emit(ev: AgentEvent): void {
    for (const l of [...this.#listeners]) l(ev)
  }

  async send(text: string, images?: string[]): Promise<void> {
    if (this.busy) throw new Error('agent is busy')
    this.sent.push(images ? { text, images } : { text })
    this.busy = true
    this.#abort = new AbortController()
    const signal = this.#abort.signal
    const script = this.#scripts.shift() ?? textTurn(`ok: ${text}`)
    try {
      if (typeof script === 'function') {
        await script({ text, images, rt: this, emit: (ev) => this.emit(ev), signal })
      } else {
        for (const ev of script) {
          if (signal.aborted) {
            this.emit({ type: 'turn_end', agentId: 'main', stopReason: 'interrupted', receipt: receipt() })
            break
          }
          this.emit(ev)
          await tick()
        }
      }
    } finally {
      this.busy = false
      this.#abort = null
    }
  }

  interject(text: string): boolean {
    if (!this.busy) return false
    this.interjected.push(text)
    return true
  }

  interrupt(): void {
    this.interrupts++
    this.#abort?.abort()
  }

  setEffort(e: Effort): void {
    this.effort = e
  }

  setModel(model: string): string | null {
    if (model === this.model) return null
    this.model = model
    if (this.announceModel) this.emit({ type: 'notice', agentId: 'main', level: 'info', text: `model → ${model}. the prompt cache restarts.` })
    return null
  }

  speed: 'standard' | 'fast' = 'standard'
  modelList = [
    { id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5', contextWindow: 1_000_000, lifecycle: 'active', fast: true as boolean | null },
    { id: 'claude-sonnet-5-5', displayName: 'Claude Sonnet 5.5', contextWindow: 1_000_000, lifecycle: 'active', fast: false as boolean | null },
  ]

  setSpeed(speed: 'standard' | 'fast'): string | null {
    const m = this.modelList.find((x) => x.id === this.model)
    if (speed === 'fast' && m && m.fast === false) return `${this.model} doesn't support fast mode`
    this.speed = speed
    return null
  }

  async models(): Promise<typeof this.modelList> {
    return this.modelList
  }

  answer = ''
  btwAnswers: string[] = []
  btwAsked: string[] = []
  subagentList: SubagentInfo[] = []
  told: Array<{ id: string; text: string }> = []
  async btw(question: string): Promise<{ text: string; costUsd: number; wantedTools: boolean }> {
    this.btwAsked.push(question)
    return { text: this.btwAnswers.shift() ?? 'side answer', costUsd: 0.002, wantedTools: false }
  }
  subagents(): SubagentInfo[] {
    return this.subagentList
  }
  tellSubagent(id: string, text: string): string | null {
    const s = this.subagentList.find((x) => x.id === id)
    if (!s) return `there's no subagent ${id}`
    if (s.status !== 'running') return `${id} has finished`
    this.told.push({ id, text })
    return null
  }

  lastAnswer(): string {
    return this.answer
  }

  contexts: string[] = []
  addContext(text: string): 'next_message' | 'next_step' {
    this.contexts.push(text)
    return this.busy ? 'next_step' : 'next_message'
  }

  setPermissionMode(mode: PermissionMode): void {
    this.mode = mode
  }

  async undo(): Promise<RestoreResult | null> {
    return this.undoResult
  }

  async checkpoints(): Promise<CheckpointInfo[]> {
    return this.checkpointList
  }

  async rewind(id: string): Promise<RestoreResult> {
    this.rewound.push(id)
    return { restored: ['src/a.ts'], removed: [] }
  }

  async sessionChanges(): Promise<FileChange[]> {
    return this.changes
  }

  stats(): SessionStats {
    return {
      model: this.model,
      effort: this.effort,
      speed: this.speed,
      permissionMode: this.mode,
      turns: this.sent.length,
      costUsd: 0.1234,
      inputTokens: 1000,
      outputTokens: 2000,
      cacheReadTokens: 9000,
      cacheWriteTokens: 500,
      contextTokens: 42_000,
      contextWindow: 1_000_000,
      ...this.statsOver,
    }
  }

  plan(): PlanItem[] {
    return this.planItems
  }

  async close(): Promise<void> {
    this.closed = true
  }
}
