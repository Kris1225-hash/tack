// entrypoint: parse flags, build a runtime, hand it to the repl or the headless runner.
import { parseArgs } from 'node:util'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { EFFORTS, MODES, loadConfig } from './config.ts'
import { createRuntime, listSessions, workspaceRoot } from './runtime.ts'
import type { Effort, PermissionMode, RuntimeHandle, TackConfig } from './types.ts'

let runtime: RuntimeHandle | null = null
let outputGone = false
/**
 * the reader went away (`tack -p … | head`) or the terminal did: stop the way SIGPIPE stops
 * other tools, but through close() so jobs and terminals don't outlive us. no stack trace
 */
function onOutputError(): void {
  if (outputGone) return
  outputGone = true
  void Promise.resolve(runtime?.close())
    .catch(() => {})
    .finally(() => process.exit(141))
}
process.stdout.on('error', onOutputError)
process.stderr.on('error', onOutputError)

/**
 * process.exit() drops whatever is still queued for a pipe (macOS pipes are async): a slow
 * reader of `--json` would lose the tail, final result line included. flush first
 */
function exitAfterFlush(code: number): void {
  const streams = [process.stdout, process.stderr].filter((s) => !s.destroyed && s.writableLength > 0)
  if (!streams.length || outputGone) process.exit(code)
  let left = streams.length
  for (const s of streams) s.write('', () => --left === 0 && process.exit(code))
}

const HELP = `tack — an anthropic-first agent harness

usage
  tack [prompt]                 interactive session (optionally starting with a prompt)
  tack -p <prompt>              headless: run one task, print the answer, exit
  tack -p --json <prompt>       headless with an ndjson event stream on stdout
  tack -r [id]                  resume the latest session here (or the one matching id)
  tack sessions                 list this workspace's sessions
  tack models [--refresh]       models your credential can use, and which run in fast mode
  tack update [--check]         pull the latest tack into this checkout (--check: only show what's new)
  tack install-browser          download chrome for testing for the browser tool (~150 MB, from google)

options
  -m, --model <id>              model (default claude-opus-5-5)
  -e, --effort <level>          low | medium | high | xhigh | max
      --mode <mode>             plan | ask | auto | review | trusted | yolo   (permission mode)
      --review                  shorthand for --mode review (a reviewer model answers permission prompts)
      --fast                    fast mode (opus 5.5, fable 5.2, mythos 5.2): faster output, premium price
      --plan                    shorthand for --mode plan (read-only)
      --yolo                    shorthand for --mode yolo (nothing asks; sandboxes only)
      --display <d>             updates | summarized | omitted   (what to show of thinking)
      --budget <tokens>         advisory per-turn token budget (task budgets beta)
      --no-web                  disable server-side web search/fetch
      --no-mcp                  don't start mcp servers
      --strict                  fail loudly if history ever gets edited (debugging)
  -h, --help

stdin is appended to the prompt when piped:  git diff | tack -p "review this"
`

/**
 * piped stdin. with a prompt it's optional extra input, so if nothing arrives within
 * `firstByteMs` we go on without it (some harnesses leave stdin open and silent forever).
 * once data starts flowing, it's read to eof. without a prompt it waits: stdin is the prompt
 */
async function readStdin(firstByteMs: number | null): Promise<string> {
  if (process.stdin.isTTY) return ''
  const stdin = process.stdin
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let timer: NodeJS.Timeout | null = null
    const done = () => {
      if (timer) clearTimeout(timer)
      stdin.off('data', onData)
      stdin.off('end', done)
      stdin.off('error', done)
      stdin.pause()
      resolve(Buffer.concat(chunks).toString('utf8'))
    }
    const onData = (c: Buffer) => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      chunks.push(c)
    }
    stdin.on('data', onData)
    stdin.once('end', done)
    stdin.once('error', done)
    if (firstByteMs !== null) {
      timer = setTimeout(() => {
        if (!chunks.length) {
          process.stderr.write('tack: stdin stayed silent, going on without it (pipe something in, or use < /dev/null)\n')
          done()
        }
      }, firstByteMs)
    }
  })
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      print: { type: 'boolean', short: 'p' },
      check: { type: 'boolean' },
      json: { type: 'boolean' },
      resume: { type: 'boolean', short: 'r' },
      model: { type: 'string', short: 'm' },
      effort: { type: 'string', short: 'e' },
      mode: { type: 'string' },
      plan: { type: 'boolean' },
      yolo: { type: 'boolean' },
      review: { type: 'boolean' },
      fast: { type: 'boolean' },
      refresh: { type: 'boolean' },
      display: { type: 'string' },
      budget: { type: 'string' },
      'no-web': { type: 'boolean' },
      'no-mcp': { type: 'boolean' },
      strict: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  })
  if (values.help) {
    process.stdout.write(HELP)
    return 0
  }
  if (values.version) {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
    process.stdout.write(`tack ${pkg.version}\n`)
    return 0
  }

  const overrides: Partial<TackConfig> = {}
  if (values.model) overrides.model = values.model
  if (values.effort) {
    if (!EFFORTS.includes(values.effort as Effort)) throw new Error(`--effort must be one of ${EFFORTS.join(', ')}`)
    overrides.effort = values.effort as Effort
  }
  const mode = values.plan ? 'plan' : values.yolo ? 'yolo' : values.review ? 'review' : values.mode
  if (mode) {
    if (!MODES.includes(mode as PermissionMode)) throw new Error(`--mode must be one of ${MODES.join(', ')}`)
    overrides.permissionMode = mode as PermissionMode
  }
  if (values.display) overrides.thinkingDisplay = values.display as TackConfig['thinkingDisplay']
  if (values.budget) overrides.taskBudget = Number(values.budget)
  if (values['no-web']) overrides.webTools = false
  if (values.strict) overrides.prefixMismatch = 'error'
  if (values.fast) overrides.speed = 'fast'

  if (positionals[0] === 'sessions') {
    const root = workspaceRoot(process.cwd())
    const sessions = listSessions(loadConfig(root, overrides), root)
    if (!sessions.length) process.stdout.write(`no sessions yet in ${root}\n`)
    for (const s of sessions) process.stdout.write(`${s.id}  ${new Date(s.mtime).toLocaleString()}\n`)
    return 0
  }

  if (positionals[0] === 'models' && positionals.length === 1) {
    const root = workspaceRoot(process.cwd())
    const config = loadConfig(root, overrides)
    const { default: Anthropic } = await import('@anthropic-ai/sdk')
    const { discoverModels, sortModels, credentialKind } = await import('./models.ts')
    const client = new Anthropic({ maxRetries: 2 })
    const cat = await discoverModels(client, { cacheFile: join(config.dataDir, 'models.json'), refresh: !!values.refresh })
    const kind = credentialKind(client)
    process.stdout.write(`${cat.models.length} models for this ${kind === 'api_key' ? 'api key' : kind === 'oauth' ? 'login' : 'credential'} (checked ${new Date(cat.at).toLocaleString()}${values.refresh ? '' : '; --refresh re-checks'})\n`)
    const w = Math.max(...cat.models.map((m) => m.id.length))
    for (const m of sortModels(cat.models)) {
      const ctx = m.contextWindow ? `${m.contextWindow >= 1_000_000 ? `${m.contextWindow / 1_000_000}M` : `${Math.round(m.contextWindow / 1000)}k`}` : '?'
      const fast = m.fast === true ? 'fast ⚡' : m.fast === null ? 'fast ?' : ''
      process.stdout.write(`  ${m.id.padEnd(w)}  ${ctx.padStart(4)} ctx  ${fast}${m.lifecycle === 'deprecated' ? '  (deprecated)' : ''}${m.id === config.model ? '  ← default' : ''}\n`)
    }
    return 0
  }

  if (positionals[0] === 'update' && positionals.length === 1) {
    const { TACK_ROOT, formatUpdate, update } = await import('./update.ts')
    const r = await update(TACK_ROOT, { check: !!values.check, log: (s) => process.stderr.write(s + '\n') })
    process.stdout.write(formatUpdate(r) + '\n')
    return r.status === 'refused' ? 1 : 0
  }

  if (positionals[0] === 'install-browser' && positionals.length === 1) {
    const config = loadConfig(workspaceRoot(process.cwd()), overrides)
    const { installChrome } = await import('./tools/chrome.ts')
    await installChrome(config.dataDir, (s) => process.stderr.write(s + '\n'))
    return 0
  }

  let prompt = positionals.join(' ')
  const resume = values.resume ? (positionals.length === 1 && /^\d{8}-\d{4}/.test(positionals[0]) ? positionals[0] : 'latest') : undefined
  if (resume && resume !== 'latest') prompt = ''

  if (values.print) {
    const piped = await readStdin(prompt.trim() ? 2000 : null)
    if (piped) prompt = prompt ? `${prompt}\n\n<stdin>\n${piped}\n</stdin>` : piped
    if (!prompt.trim()) throw new Error('-p needs a prompt (as an argument or on stdin)')
    const { HeadlessUI, runHeadless } = await import('./ui/headless.ts')
    const ui = new HeadlessUI({ json: !!values.json })
    const rt = await createRuntime({ cwd: process.cwd(), ui, overrides, resume, noMcp: values['no-mcp'], cleanupOnExit: true })
    runtime = rt
    try {
      return await runHeadless(rt, prompt, { json: !!values.json })
    } finally {
      await rt.close()
    }
  }

  const { TerminalUI, runRepl } = await import('./ui/terminal.ts')
  const ui = new TerminalUI()
  const rt = await createRuntime({ cwd: process.cwd(), ui, overrides, resume, noMcp: values['no-mcp'], cleanupOnExit: true })
  runtime = rt
  try {
    await runRepl(rt, ui, {
      initialPrompt: prompt || undefined,
      resumed: !!resume,
      // /new: same flags, minus the resume, plus whatever was switched in-session
      newSession: async (carry) => (runtime = await createRuntime({ cwd: process.cwd(), ui, overrides: { ...overrides, ...carry }, noMcp: values['no-mcp'], cleanupOnExit: true })),
    })
  } finally {
    // the session /new switched to (if any), and the first one (close is idempotent)
    await Promise.all([runtime?.close(), rt.close()])
  }
  return 0
}

main().then(
  (code) => exitAfterFlush(code),
  (err) => {
    process.stderr.write(`tack: ${(err as Error).message}\n`)
    if (process.env.TACK_DEBUG) process.stderr.write(`${(err as Error).stack}\n`)
    exitAfterFlush(1)
  },
)
