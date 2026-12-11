// `tack -p`: one task, nobody at the keyboard.
//  text mode: the main agent's answer streams to stdout; tool lines, notices and the
//             final status line go to stderr (styled only when stderr is a tty). with stdout
//             piped, narration between tool calls is shown on stderr only when that's a tty
//  json mode: every AgentEvent as one json line on stdout, then a final
//             {"type":"result","text":…,"stopReason":…,"stats":…}
// exit code 0 when the turn ended normally (end_turn), 1 otherwise.
import { RETRY_NOTICE } from '../agent.ts'
import type { AgentEvent, ApprovalDecision, ApprovalRequest, Question, RuntimeHandle, UIBridge } from '../types.ts'
import { StreamingMarkdown } from './markdown.ts'
import { Renderer, type RenderSink } from './render.ts'
import { makeTheme, type ColorTarget } from './theme.ts'

export const HEADLESS_DENIAL = 'nobody is at the keyboard (headless run); this needs approval. say what you would have done instead.'

export class HeadlessUI implements UIBridge {
  readonly interactive = false
  readonly json: boolean

  constructor(opts: { json: boolean }) {
    this.json = opts.json
  }

  async approve(_req: ApprovalRequest): Promise<ApprovalDecision> {
    return { kind: 'deny', feedback: HEADLESS_DENIAL }
  }

  async ask(_q: Question, _agentId: string): Promise<null> {
    return null
  }
}

/** a writable we can print to (process.stdout, or a test double) */
export interface OutStream extends ColorTarget {
  write(s: string): unknown
  columns?: number
}

export interface HeadlessOptions {
  json: boolean
  /** injected for tests; default process.stdout / process.stderr */
  stdout?: OutStream
  stderr?: OutStream
  /** install a SIGINT handler (first ctrl-c interrupts, second exits). default true */
  handleSignals?: boolean
}

export async function runHeadless(rt: RuntimeHandle, prompt: string, opts: HeadlessOptions): Promise<number> {
  const stdout: OutStream = opts.stdout ?? process.stdout
  const stderr: OutStream = opts.stderr ?? process.stderr

  let lastStop: string | null = null
  let finalText = ''
  let resetText = false
  const track = (ev: AgentEvent) => {
    if (ev.agentId !== 'main') return
    if (ev.type === 'turn_start') {
      finalText = ''
      resetText = false
    } else if (ev.type === 'tool_start' || (ev.type === 'notice' && RETRY_NOTICE.test(ev.text))) {
      // text before a tool call is narration, and text from a response that dropped mid-stream
      // is resent in full by the retry: the answer is the text of the last round that completed
      resetText = true
    } else if (ev.type === 'text') {
      if (resetText) {
        finalText = ''
        resetText = false
      }
      finalText += ev.delta
    } else if (ev.type === 'turn_end') {
      lastStop = ev.stopReason
    }
  }

  const unsubs: Array<() => void> = [rt.on(track)]
  if (opts.json) {
    unsubs.push(rt.on((ev) => void stdout.write(JSON.stringify(ev) + '\n')))
  } else {
    unsubs.push(...wireText(rt, stdout, stderr))
  }

  let interrupts = 0
  const onSigint = () => {
    if (++interrupts > 1) process.exit(130)
    rt.interrupt()
  }
  const signals = opts.handleSignals ?? (opts.stdout === undefined && opts.stderr === undefined)
  if (signals) process.on('SIGINT', onSigint)

  let error: Error | null = null
  try {
    await rt.send(prompt)
  } catch (err) {
    error = err as Error
  } finally {
    if (signals) process.off('SIGINT', onSigint)
    for (const u of unsubs) u()
  }

  const stopReason: string = error ? 'error' : (lastStop ?? 'error')
  if (opts.json) {
    if (error) stdout.write(JSON.stringify({ type: 'error', message: error.message }) + '\n')
    stdout.write(JSON.stringify({ type: 'result', text: finalText, stopReason, stats: rt.stats() }) + '\n')
  } else {
    // piped stdout gets only the answer, so `tack -p … | other-tool` sees just that;
    // the narration between tool calls went to stderr as it happened
    if (!stdout.isTTY && finalText.trim()) stdout.write(finalText.replace(/\s+$/, '') + '\n')
    if (error) stderr.write(`tack: ${error.message}\n`)
  }
  return stopReason === 'end_turn' ? 0 : 1
}

/** text mode: answer -> stdout, chrome -> stderr */
function wireText(rt: RuntimeHandle, stdout: OutStream, stderr: OutStream): Array<() => void> {
  const outTheme = makeTheme(stdout)
  const errTheme = makeTheme(stderr)
  // when both are the same terminal, keep the two streams from sharing a line
  const shared = !!stdout.isTTY && !!stderr.isTTY
  let outMid = false
  let errMid = false

  const writeOut = (s: string) => {
    if (!s) return
    if (shared && errMid) {
      stderr.write('\n')
      errMid = false
    }
    stdout.write(s)
    outMid = !s.endsWith('\n')
  }
  const errSink: RenderSink = {
    isTTY: !!stderr.isTTY,
    columns: stderr.columns ?? 100,
    write(s: string) {
      if (!s) return
      if (shared && outMid) {
        stdout.write('\n')
        outMid = false
      }
      stderr.write(s)
      errMid = !s.endsWith('\n')
    },
  }
  const chrome = new Renderer(errSink, errTheme, { text: false, thinking: false, receipt: 'status', bodies: false, subdued: true })

  let md: StreamingMarkdown | null = null
  let wroteText = false
  const endBlock = () => {
    if (!md) return
    writeOut(md.end())
    md = null
    if (outMid) writeOut('\n')
  }

  // stdout is a pipe or file: don't stream there. the answer is written once at the end by
  // runHeadless. narration (text before a tool call) is for a person watching: it's shown on
  // stderr when the next tool starts, but only when stderr is a terminal. a program capturing
  // both streams gets tool lines and the status, not the model thinking out loud
  if (!stdout.isTTY) {
    const narrate = !!stderr.isTTY
    let narration = ''
    const flush = () => {
      const said = narration.trim()
      narration = ''
      if (said) errSink.write(errTheme.dim(said.split('\n').map((l) => `  ${l}`).join('\n')) + '\n')
    }
    const offPipe = rt.on((ev) => {
      if (ev.agentId === 'main' && ev.type === 'text') {
        if (narrate) narration += ev.delta
        return
      }
      if (ev.agentId === 'main' && (ev.type === 'tool_start' || ev.type === 'server_tool')) flush()
      if (ev.agentId === 'main' && (ev.type === 'turn_start' || (ev.type === 'notice' && RETRY_NOTICE.test(ev.text)))) narration = ''
      chrome.handle(ev)
    })
    return [offPipe, () => chrome.finish()]
  }

  const off = rt.on((ev) => {
    chrome.handle(ev)
    if (ev.agentId !== 'main') return
    if (ev.type === 'text') {
      if (!md) {
        // separate this block from the previous one by a blank line
        if (wroteText) writeOut(outMid ? '\n\n' : '\n')
        md = new StreamingMarkdown(outTheme, { width: stdout.columns ?? 100 })
        wroteText = true
      }
      writeOut(md.push(ev.delta))
    } else if (ev.type === 'block_end' || ev.type === 'turn_end') {
      endBlock()
    }
  })
  return [
    off,
    () => {
      endBlock()
      chrome.finish()
    },
  ]
}
