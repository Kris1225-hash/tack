// a scripted stand-in for the anthropic client. each call to beta.messages.stream()
// pops the next scripted response (or calls a function that builds one from params),
// replays it through the same events the real BetaMessageStream emits, and records
// every request so tests can assert on exactly what tack sent.
import type Anthropic from '@anthropic-ai/sdk'

type Msg = Anthropic.Beta.Messages.BetaMessage
type Params = Anthropic.Beta.Messages.MessageCreateParamsStreaming
export type Scripted = Partial<Msg> & { content: Msg['content'] } | ((params: Params) => Partial<Msg> & { content: Msg['content'] }) | Error

export function msg(content: Msg['content'], stop_reason: Msg['stop_reason'] = 'end_turn', extra: Partial<Msg> = {}): Partial<Msg> & { content: Msg['content'] } {
  return { content, stop_reason, ...extra }
}
export const text = (t: string) => ({ type: 'text', text: t, citations: null }) as Msg['content'][number]
export const toolUse = (id: string, name: string, input: unknown) => ({ type: 'tool_use', id, name, input, caller: null }) as unknown as Msg['content'][number]

let counter = 0

class FakeStream {
  #listeners = new Map<string, Array<(...a: unknown[]) => void>>()
  #result: Promise<Msg>
  constructor(scripted: Scripted, params: Params, signal?: AbortSignal, delayMs = 0) {
    this.#result = new Promise<Msg>((resolve, reject) => {
      const go = () => {
        if (signal?.aborted) return reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        if (scripted instanceof Error) return reject(scripted)
        const partial = typeof scripted === 'function' ? scripted(params) : scripted
        const m: Msg = {
          id: `msg_${++counter}`,
          type: 'message',
          role: 'assistant',
          model: params.model,
          stop_reason: 'end_turn',
          stop_sequence: null,
          stop_details: null,
          container: null,
          context_management: null,
          diagnostics: null,
          usage: {
            input_tokens: 100,
            output_tokens: 20,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_creation: null,
            server_tool_use: null,
            service_tier: null,
            iterations: null,
            inference_geo: null,
            output_tokens_details: null,
            fallback_credit: null,
          } as unknown as Msg['usage'],
          ...partial,
        } as Msg
        for (const block of m.content) {
          if (block.type === 'text') this.#emit('text', block.text, block.text)
          this.#emit('contentBlock', block)
        }
        resolve(m)
      }
      if (delayMs) {
        const t = setTimeout(go, delayMs)
        signal?.addEventListener('abort', () => {
          clearTimeout(t)
          go()
        })
      } else queueMicrotask(go)
    })
    this.#result.catch(() => {})
  }
  on(event: string, cb: (...a: unknown[]) => void) {
    const arr = this.#listeners.get(event) ?? []
    arr.push(cb)
    this.#listeners.set(event, arr)
    return this
  }
  #emit(event: string, ...args: unknown[]) {
    for (const cb of this.#listeners.get(event) ?? []) cb(...args)
  }
  finalMessage() {
    return this.#result
  }
}

export class FakeClient {
  readonly requests: Params[] = []
  #script: Scripted[]
  delayMs = 0
  /** per-request delays by request index (0-based); wins over delayMs */
  delayAt = new Map<number, number>()
  /** called as request n (0-based) goes out: lets a test act while an agent is mid-turn */
  onRequest?: (n: number) => void
  constructor(script: Scripted[]) {
    this.#script = [...script]
  }
  push(...s: Scripted[]) {
    this.#script.push(...s)
  }
  get remaining() {
    return this.#script.length
  }
  beta = {
    messages: {
      stream: (params: Params, opts?: { signal?: AbortSignal }) => {
        // snapshot exactly what was sent (the transcript is frozen, but be safe)
        this.requests.push(JSON.parse(JSON.stringify(params)) as Params)
        this.onRequest?.(this.requests.length - 1)
        const next = this.#script.shift()
        if (!next) throw new Error('fake client: no scripted response left')
        return new FakeStream(next, params, opts?.signal, this.delayAt.get(this.requests.length - 1) ?? this.delayMs)
      },
    },
  }
  asClient(): Anthropic {
    return this as unknown as Anthropic
  }
}
