// entrypoint: parse flags, build a runtime, hand it to the repl or the headless runner.
import { parseArgs } from 'node:util'
import { readFileSync } from 'node:fs'
import { EFFORTS, MODES, loadConfig } from './config.ts'
import { createRuntime, listSessions, workspaceRoot } from './runtime.ts'
import type { Effort, PermissionMode, TackConfig } from './types.ts'

const HELP = `tack — an anthropic-first agent harness

usage
  tack [prompt]                 interactive session (optionally starting with a prompt)
  tack -p <prompt>              headless: run one task, print the answer, exit
  tack -p --json <prompt>       headless with an ndjson event stream on stdout
  tack -r [id]                  resume the latest session here (or the one matching id)
  tack sessions                 list this workspace's sessions

options
  -m, --model <id>              model (default claude-opus-5-5)
  -e, --effort <level>          low | medium | high | xhigh | max
      --mode <mode>             plan | ask | auto | trusted | yolo   (permission mode)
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

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return ''
  const chunks: Buffer[] = []
  for await (const c of process.stdin) chunks.push(c as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      print: { type: 'boolean', short: 'p' },
      json: { type: 'boolean' },
      resume: { type: 'boolean', short: 'r' },
      model: { type: 'string', short: 'm' },
      effort: { type: 'string', short: 'e' },
      mode: { type: 'string' },
      plan: { type: 'boolean' },
      yolo: { type: 'boolean' },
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
  const mode = values.plan ? 'plan' : values.yolo ? 'yolo' : values.mode
  if (mode) {
    if (!MODES.includes(mode as PermissionMode)) throw new Error(`--mode must be one of ${MODES.join(', ')}`)
    overrides.permissionMode = mode as PermissionMode
  }
  if (values.display) overrides.thinkingDisplay = values.display as TackConfig['thinkingDisplay']
  if (values.budget) overrides.taskBudget = Number(values.budget)
  if (values['no-web']) overrides.webTools = false
  if (values.strict) overrides.prefixMismatch = 'error'

  if (positionals[0] === 'sessions') {
    const root = workspaceRoot(process.cwd())
    const sessions = listSessions(loadConfig(root, overrides), root)
    if (!sessions.length) process.stdout.write(`no sessions yet in ${root}\n`)
    for (const s of sessions) process.stdout.write(`${s.id}  ${new Date(s.mtime).toLocaleString()}\n`)
    return 0
  }

  let prompt = positionals.join(' ')
  const resume = values.resume ? (positionals.length === 1 && /^\d{8}-\d{4}/.test(positionals[0]) ? positionals[0] : 'latest') : undefined
  if (resume && resume !== 'latest') prompt = ''

  if (values.print) {
    const piped = await readStdin()
    if (piped) prompt = prompt ? `${prompt}\n\n<stdin>\n${piped}\n</stdin>` : piped
    if (!prompt.trim()) throw new Error('-p needs a prompt (as an argument or on stdin)')
    const { HeadlessUI, runHeadless } = await import('./ui/headless.ts')
    const ui = new HeadlessUI({ json: !!values.json })
    const rt = await createRuntime({ cwd: process.cwd(), ui, overrides, resume, noMcp: values['no-mcp'] })
    try {
      return await runHeadless(rt, prompt, { json: !!values.json })
    } finally {
      await rt.close()
    }
  }

  const { TerminalUI, runRepl } = await import('./ui/terminal.ts')
  const ui = new TerminalUI()
  const rt = await createRuntime({ cwd: process.cwd(), ui, overrides, resume, noMcp: values['no-mcp'] })
  try {
    await runRepl(rt, ui, { initialPrompt: prompt || undefined, resumed: !!resume })
  } finally {
    await rt.close()
  }
  return 0
}

main().then(
  (code) => process.exit(code),
  (err) => {
    process.stderr.write(`tack: ${(err as Error).message}\n`)
    if (process.env.TACK_DEBUG) process.stderr.write(`${(err as Error).stack}\n`)
    process.exit(1)
  },
)
