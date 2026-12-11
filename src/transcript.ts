// the append-only transcript.
//
// claude's thinking blocks are bound to the exact conversation prefix that produced
// them, and the prompt cache is a byte-prefix match. both reward the same discipline:
// never edit history, only append. this module makes that a property of the type, not
// a convention: messages are deep-frozen on append, persisted as jsonl immediately,
// and every request re-verifies that system + tools haven't drifted since the session
// started.
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { BetaMessageParam, BetaTextBlockParam, BetaToolUnion } from './types.ts'

export interface TranscriptHeader {
  kind: 'header'
  version: 1
  sessionId: string
  agentId: string
  createdAt: string
  root: string
  model: string
  /** frozen at session start; replayed verbatim on resume so the cache + thinking survive */
  system: BetaTextBlockParam[]
  tools: BetaToolUnion[]
}

interface MessageLine {
  kind: 'message'
  message: BetaMessageParam
}
interface EventLine {
  kind: 'event'
  at: string
  event: Record<string, unknown>
}
type Line = TranscriptHeader | MessageLine | EventLine

function deepFreeze<T>(o: T): T {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o)
    for (const v of Object.values(o as object)) deepFreeze(v)
  }
  return o
}

export function fingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16)
}

export class Transcript {
  readonly header: TranscriptHeader
  readonly #messages: BetaMessageParam[] = []
  readonly #file: string | null
  readonly #prefixPrint: string

  constructor(header: TranscriptHeader, file: string | null, messages: BetaMessageParam[] = []) {
    this.header = deepFreeze(structuredClone(header))
    this.#file = file
    this.#prefixPrint = fingerprint([header.system, header.tools])
    for (const m of messages) this.#messages.push(deepFreeze(structuredClone(m)))
    if (file && !existsSync(file)) {
      mkdirSync(dirname(file), { recursive: true })
      this.#write(this.header)
      for (const m of this.#messages) this.#write({ kind: 'message', message: m })
    }
  }

  static load(file: string): Transcript {
    const raw = readFileSync(file, 'utf8')
    // a crash mid-write leaves a torn last line with no newline. end it, so the next append
    // starts a line of its own instead of fusing with the fragment (and vanishing on reload)
    if (raw && !raw.endsWith('\n')) appendFileSync(file, '\n')
    const lines = raw.split('\n').filter(Boolean)
    let header: TranscriptHeader | null = null
    const messages: BetaMessageParam[] = []
    for (const raw of lines) {
      let line: Line
      try {
        line = JSON.parse(raw) as Line
      } catch {
        continue // a torn final line from a crash; everything before it is intact
      }
      if (line.kind === 'header') header = line
      else if (line.kind === 'message') messages.push(line.message)
    }
    if (!header) throw new Error(`${file} has no transcript header`)
    // the file exists, so the constructor attaches to it without rewriting anything
    return new Transcript(header, file, messages)
  }

  get messages(): readonly BetaMessageParam[] {
    return this.#messages
  }

  get length(): number {
    return this.#messages.length
  }

  last(): BetaMessageParam | undefined {
    return this.#messages[this.#messages.length - 1]
  }

  append(message: BetaMessageParam): void {
    const m = deepFreeze(structuredClone(message))
    this.#messages.push(m)
    this.#write({ kind: 'message', message: m })
  }

  /** side-channel log (usage, notices, receipts). never sent to the model */
  log(event: Record<string, unknown>): void {
    this.#write({ kind: 'event', at: new Date().toISOString(), event })
  }

  /** throws if system/tools changed since the session started. a bug guard, not a feature */
  assertPrefix(system: unknown, tools: unknown): void {
    const now = fingerprint([system, tools])
    if (now !== this.#prefixPrint) {
      throw new Error(
        'tack bug: the system prompt or tool set changed mid-session. that would invalidate the prompt cache and every thinking block; refusing to send.',
      )
    }
  }

  #write(line: Line): void {
    if (!this.#file) return
    appendFileSync(this.#file, JSON.stringify(line) + '\n')
  }
}
