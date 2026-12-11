// wires a session together: config, services, tools, transcript, the main agent and
// its subagents. the ui only ever talks to the RuntimeHandle this returns.
import Anthropic from '@anthropic-ai/sdk'
import { execFileSync } from 'node:child_process'
import { constants as osConstants } from 'node:os'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { Agent } from './agent.ts'
import { loadConfig } from './config.ts'
import { discoverModels, sortModels } from './models.ts'
import { CommandReviewer } from './reviewer.ts'
import { ShadowGitCheckpointer } from './checkpoints.ts'
import { connectMcp } from './mcp.ts'
import { PermissionPolicy } from './policy.ts'
import { buildPreamble, buildSubagentSystem, buildSystem } from './prompt.ts'
import { Transcript, fingerprint } from './transcript.ts'
import { askUserTool, delegateTool, memoryTool, todosTool } from './tools/agentic.ts'
import { reportProblemTool } from './tools/report.ts'
import { FileLedgerImpl, fsTools } from './tools/fs.ts'
import { ProcessManager, shellTools } from './tools/shell.ts'
import { TerminalManager, termTool } from './tools/term.ts'
import { codeTool, sourceFiles } from './tools/code.ts'
import { BrowserSession, browserTool } from './tools/browser.ts'
import { PageFilter } from './tools/page-filter.ts'
import { AppSession, appTool } from './tools/app.ts'
import { LspManager, SERVERS, findServer } from './tools/lsp.ts'
import type {
  AgentEvent,
  BetaToolUnion,
  CheckpointInfo,
  Effort,
  FileChange,
  PermissionMode,
  PlanItem,
  RestoreResult,
  RuntimeHandle,
  SessionStats,
  SubagentInfo,
  SubagentRunner,
  TackConfig,
  ToolSpec,
  UIBridge,
} from './types.ts'
import { caps } from './api.ts'

export interface RuntimeOptions {
  cwd: string
  ui: UIBridge
  overrides?: Partial<TackConfig>
  /** resume: a session id, or 'latest' for this workspace's most recent one */
  resume?: string
  /** skip mcp servers (tests, quick one-shots) */
  noMcp?: boolean
  /** injected for tests */
  client?: Anthropic
  /** nobody is watching (headless): nudge the model on when it stops with open todos */
  autonomous?: boolean
  /**
   * own the process's lifetime (the cli): SIGTERM/SIGHUP close the session cleanly, and any
   * other exit (crash, process.exit) still stops background jobs and terminals. without this,
   * jobs (own process groups) and the tmux server outlive tack
   */
  cleanupOnExit?: boolean
}

export function workspaceRoot(cwd: string): string {
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    if (top) return realpathSync(top)
  } catch {
    /* not a repo: the cwd is the workspace */
  }
  return realpathSync(cwd)
}

/** a filesystem-safe, readable, collision-resistant name for a workspace */
export function projectSlug(root: string): string {
  return `${basename(root).replace(/[^\w.-]+/g, '_')}-${fingerprint(root).slice(0, 8)}`
}

export function sessionsDir(config: TackConfig, root: string): string {
  return join(config.dataDir, 'sessions', projectSlug(root))
}

export function listSessions(config: TackConfig, root: string): Array<{ id: string; file: string; mtime: number }> {
  const dir = sessionsDir(config, root)
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl'))
    .map((f) => ({ id: f.replace(/\.jsonl$/, ''), file: join(dir, f), mtime: statSync(join(dir, f)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)
}

function newSessionId(): string {
  const d = new Date()
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`
  return `${stamp}-${randomBytes(3).toString('hex')}`
}

/** tool specs -> api definitions, in a fixed order so the cache prefix is stable */
export function toolDefinitions(specs: ToolSpec[], config: TackConfig): BetaToolUnion[] {
  const defs: BetaToolUnion[] = []
  for (const s of specs) {
    if (s.definition) {
      defs.push(s.deferLoading ? ({ ...s.definition, defer_loading: true } as BetaToolUnion) : s.definition)
      continue
    }
    const def: Anthropic.Beta.Messages.BetaTool = {
      name: s.name,
      description: s.description,
      input_schema: s.input_schema as Anthropic.Beta.Messages.BetaTool.InputSchema,
    }
    if (s.eagerInput) def.eager_input_streaming = true
    if (s.deferLoading) def.defer_loading = true
    defs.push(def)
  }
  if (config.webTools) {
    // measured with count_tokens: the dynamic-filtering pair (_20260318) costs ~6.7k tokens on
    // EVERY request (it provisions a code-execution sandbox, deferred or not); the basic pair,
    // deferred behind tool search, costs ~1.8k. most turns never touch the web, so basic wins.
    // fetched pages are capped so one big doc can't flood the context
    defs.push({ type: 'web_search_20250305', name: 'web_search', max_uses: 8, defer_loading: true } as BetaToolUnion)
    defs.push({ type: 'web_fetch_20250910', name: 'web_fetch', max_uses: 12, max_content_tokens: 10_000, defer_loading: true } as BetaToolUnion)
  }
  if (config.webTools || specs.some((s) => s.deferLoading)) {
    defs.push({ type: 'tool_search_tool_bm25_20251119', name: 'tool_search_tool_bm25' } as BetaToolUnion)
  }
  return defs
}

const EXPLORE_TOOLS = new Set(['read', 'glob', 'grep', 'bash', 'code'])
const WORK_EXCLUDED = new Set(['delegate', 'ask_user', 'send_to_user', 'memory'])

export async function createRuntime(opts: RuntimeOptions): Promise<RuntimeHandle> {
  const cwd = realpathSync(opts.cwd)
  const root = workspaceRoot(cwd)
  const configWarnings: string[] = []
  const config = loadConfig(root, opts.overrides, configWarnings)
  // generous retries: a short overload shouldn't end a long turn (or orphan its jobs)
  const client = opts.client ?? new Anthropic({ maxRetries: 8 })
  const reviewer = new CommandReviewer({ client, model: config.reviewerModel, effort: config.reviewerEffort })
  const listeners = new Set<(ev: AgentEvent) => void>()
  // events from before the first turn (startup notices) are held and replayed to every
  // subscriber, not only the first one (headless subscribes several: answer, chrome, json)
  let early: AgentEvent[] | null = []
  // what each subagent is doing, for /subagents (the screen shows one status line for all of them)
  const subInfo = new Map<string, SubagentInfo>()
  const openTools = new Map<string, string>()
  const track = (id: string, line: string) => {
    const i = subInfo.get(id)
    if (!i) return
    i.activity.push(line.length > 200 ? line.slice(0, 199) + '…' : line)
    if (i.activity.length > 80) i.activity.splice(0, i.activity.length - 80)
  }
  const emit = (ev: AgentEvent) => {
    early?.push(ev)
    if (ev.agentId !== 'main') {
      if (ev.type === 'tool_start') openTools.set(ev.id, ev.summary || ev.name)
      if (ev.type === 'tool_end') {
        const what = openTools.get(ev.id) ?? ev.name
        openTools.delete(ev.id)
        const i = subInfo.get(ev.agentId)
        if (i) i.tools++
        const why = ev.result.isError ? ': ' + String(typeof ev.result.content === 'string' ? ev.result.content : '').split('\n')[0].replace(/^Error: /, '').slice(0, 100) : ''
        track(ev.agentId, `${ev.result.isError ? '✗' : '✓'} ${what}${why}`)
      }
      if (ev.type === 'notice' && ev.level !== 'info') track(ev.agentId, `! ${ev.text}`)
      if (ev.type === 'review' && ev.decision !== 'allow') track(ev.agentId, `✗ reviewer ${ev.decision === 'deny' ? 'blocked' : "couldn't decide on"} ${ev.summary}`)
    }
    for (const l of listeners) l(ev)
  }

  // ---- session identity + storage
  let transcript: Transcript | null = null
  let sessionId: string
  if (opts.resume) {
    const sessions = listSessions(config, root)
    const hit = opts.resume === 'latest' ? sessions[0] : sessions.find((s) => s.id === opts.resume || s.id.startsWith(opts.resume!))
    if (!hit) throw new Error(opts.resume === 'latest' ? `no sessions to resume in ${root}` : `no session matching "${opts.resume}" in ${root}`)
    transcript = Transcript.load(hit.file)
    sessionId = transcript.header.sessionId
    answerDangling(transcript)
  } else {
    sessionId = newSessionId()
  }
  const scratchDir = join(config.dataDir, 'scratch', sessionId)
  const memoryDirs = {
    user: join(config.dataDir, 'memories', 'user'),
    project: join(config.dataDir, 'memories', 'projects', projectSlug(root)),
  }
  for (const d of [scratchDir, memoryDirs.user, memoryDirs.project]) mkdirSync(d, { recursive: true })

  // ---- services
  const files = new FileLedgerImpl(root)
  const checkpoints = new ShadowGitCheckpointer(root, join(config.dataDir, 'checkpoints', projectSlug(root)))
  await checkpoints.init().catch(() => {})
  if (!checkpoints.available) {
    emit({ type: 'notice', agentId: 'main', level: 'warn', text: `undo is off for this session: ${checkpoints.unavailableReason ?? 'checkpoints unavailable'}. file changes still go through permissions, but /undo can't roll them back.` })
  }
  const policy = new PermissionPolicy(root, config.shellRules)
  let mainAgent: Agent | null = null
  // job events go to the agent that started the job; if that subagent already finished, to main
  const routeReminder = (text: string, agentId: string) => {
    const child = agentId === 'main' ? undefined : children.get(agentId)?.agent
    if (child?.busy) child.remind(text)
    else mainAgent?.remind(child ? `(from ${agentId}'s background job) ${text}` : text)
  }
  const procs = new ProcessManager({ root, scratchDir, remind: routeReminder })
  // interactive terminals need tmux; the tool is declared only when it's there (the set is frozen per session)
  const terms = TerminalManager.available() ? new TerminalManager({ root, sessionId, scratchDir }) : null
  // language servers: the tool exists when one is installed, and is loaded up front only when
  // this workspace has files for it (otherwise tool search finds it)
  const servers = SERVERS.filter((s) => findServer(s))
  const lsp = servers.length ? new LspManager() : null
  const codeRelevant = servers.some((s) => sourceFiles(root, new Set(s.exts), 1).files.length > 0)
  // chrome starts on the browser tool's first use; until then this costs nothing
  const browser = new BrowserSession({
    dataDir: config.dataDir,
    root,
    scratchDir,
    chromePath: config.browserPath,
    headless: config.browserHeadless,
    trustedSites: config.trustedSites,
    filter: config.pageFilterModel ? new PageFilter({ client, model: config.pageFilterModel }) : null,
  })

  // ---- tools
  const mcp = opts.noMcp || Object.keys(config.mcpServers).length === 0 ? null : await connectMcp(config.mcpServers, { root })
  for (const e of mcp?.errors ?? []) emit({ type: 'notice', agentId: 'main', level: 'warn', text: e })
  for (const w of configWarnings) emit({ type: 'notice', agentId: 'main', level: 'warn', text: w })
  const specs: ToolSpec[] = [
    // glob/grep overlap bash (rg, fd); they're kept only for configs that ask for them
    ...fsTools().filter((t) => config.searchTools || (t.name !== 'glob' && t.name !== 'grep')),
    ...shellTools(procs),
    ...(terms ? [termTool(terms)] : []),
    ...(lsp ? [{ ...codeTool(lsp), deferLoading: !codeRelevant }] : []),
    { ...browserTool(browser), deferLoading: true },
    ...(process.platform === 'darwin' ? [{ ...appTool(new AppSession({ root, dataDir: config.dataDir, scratchDir }), procs), deferLoading: true }] : []),
    todosTool(),
    askUserTool(),
    delegateTool(),
    // ~1.4k tokens on every request if loaded; its contents are already inlined in the first
    // message, so it's only needed to save, which tool search covers
    { ...memoryTool(memoryDirs), deferLoading: true },
    ...(opts.autonomous ? [reportProblemTool()] : []),
    ...(mcp?.tools ?? []),
  ]

  // ---- subagents
  // a resumed session numbers on from its earlier subagents: their ids are in the history, and
  // their transcripts must not get a different agent's turns appended to them
  let subCount = 0
  try {
    for (const f of readdirSync(join(sessionsDir(config, root), sessionId))) subCount = Math.max(subCount, Number(/^sub-(\d+)\.jsonl$/.exec(f)?.[1] ?? 0))
  } catch {
    /* no subagents yet */
  }
  let subCost = 0
  const children = new Map<string, { agent: Agent; file: string; costSeen: number }>()
  const subagents: SubagentRunner = {
    async run({ task, kind, speed, continueId, signal, parentId }) {
      let entry = continueId ? children.get(continueId) : undefined
      if (continueId && !entry) {
        const known = [...children.keys()]
        throw new Error(`no finished subagent "${continueId}" to continue.${known.length ? ` known: ${known.join(', ')}` : ' none have run yet.'}`)
      }
      if (entry?.agent.busy) throw new Error(`${continueId} is still running; wait for its report first.`)
      if (!entry) {
        const n = ++subCount
        const id = `sub-${n}`
        const subSpecs = [...(kind === 'explore' ? specs.filter((s) => EXPLORE_TOOLS.has(s.name)) : specs.filter((s) => !WORK_EXCLUDED.has(s.name) && !s.name.startsWith('mcp__'))), messageTool]
        const subConfig: TackConfig = { ...config, permissionMode: kind === 'explore' ? 'plan' : config.permissionMode, thinkingDisplay: 'omitted', taskBudget: 0 }
        const subModel = speed === 'fast' ? config.exploreModel : kind === 'explore' ? config.exploreModel : config.subagentModel
        const file = join(sessionsDir(config, root), sessionId, `${id}.jsonl`)
        const header = {
          kind: 'header' as const,
          version: 1 as const,
          sessionId,
          agentId: id,
          createdAt: new Date().toISOString(),
          root,
          model: subModel,
          system: buildSubagentSystem(kind),
          tools: toolDefinitions(subSpecs, subConfig),
        }
        const child = new Agent({
          id,
          client,
          config: subConfig,
          model: subModel,
          baseEffort: 'medium',
          transcript: new Transcript(header, file),
          tools: subSpecs,
          files,
          checkpoints,
          ui: opts.ui,
          policy,
          subagents: undefined,
          root,
          cwd,
          sessionId,
          scratchDir,
          emit,
          reviewer,
          isSubagent: true,
          maxRounds: kind === 'explore' ? 40 : 80,
        })
        entry = { agent: child, file, costSeen: 0 }
        children.set(id, entry)
        subInfo.set(id, { id, kind, task, status: 'running', startedAt: Date.now(), tools: 0, costUsd: 0, activity: [] })
        void parentId
      }
      const child = entry.agent
      const info = subInfo.get(child.id)
      if (info && continueId) {
        info.status = 'running'
        info.endedAt = undefined
        track(child.id, `↻ continued: ${task.split('\n')[0].slice(0, 120)}`)
      }
      const onAbort = () => child.interrupt()
      signal.addEventListener('abort', onAbort, { once: true })
      try {
        const first = child.transcript.length === 0
        const cap = kind === 'explore' ? 40 : 80
        const limits = `limits: this task ends after ${cap} model turns (a hard stop); report what you have before then`
        const brief = first ? `${buildPreamble({ root, cwd, scratchDir, includeGlobal: false, limits })}\n\n<task>\n${task}\n</task>` : task
        const before = { rounds: child.rounds, tools: child.toolCalls }
        const { stopReason, text } = await child.runTurn(brief)
        // job events that landed during its final request would be stranded in a finished agent
        for (const note of child.takeReminders()) mainAgent?.remind(`(from ${child.id}'s background job) ${note}`)
        subCost += child.totals.costUsd - entry.costSeen
        const usageUsd = child.totals.costUsd - entry.costSeen
        entry.costSeen = child.totals.costUsd
        const ok = stopReason === 'end_turn' && text.trim().length > 0
        if (info) {
          info.status = ok ? 'done' : 'failed'
          info.endedAt = Date.now()
          info.costUsd += usageUsd
          info.report = text
        }
        return {
          id: child.id,
          text: ok ? text : `${text || '(no final report)'}\n\n[subagent stopped: ${stopReason}]`,
          isError: !ok,
          usageUsd,
          rounds: child.rounds - before.rounds,
          toolCalls: child.toolCalls - before.tools,
          transcriptPath: entry.file,
        }
      } catch (e) {
        if (info) {
          info.status = 'failed'
          info.endedAt = Date.now()
        }
        throw e
      } finally {
        signal.removeEventListener('abort', onAbort)
      }
    },
  }

  /** subagents talking to each other (and to main): a note that arrives at the recipient's next step */
  const clipOne = (s: string, n: number) => {
    const one = s.replace(/\s+/g, ' ').trim()
    return one.length > n ? one.slice(0, n - 1) + '…' : one
  }
  const messageTool: ToolSpec<{ to?: string; text?: string }> = {
    name: 'message',
    description: `Talk to the other agents on this task. {to, text}: a short note to a running subagent (e.g. "sub-2") or to "main"; it arrives at their next step. With neither: who is running and on what. Use it to pass on a finding another agent needs, or to avoid doing the same work twice.`,
    input_schema: { type: 'object', properties: { to: { type: 'string' }, text: { type: 'string' } }, additionalProperties: false },
    classify: () => ({ effect: 'read' }),
    summarize: (i) => (i.to ? `message → ${i.to}` : 'message: who is running'),
    async run(i, ctx) {
      const me = ctx.agentId
      const peers = [...subInfo.values()].filter((p) => p.status === 'running' && p.id !== me)
      const who = () => ['main: the agent that handed out this work', ...peers.map((p) => `${p.id}: ${clipOne(p.task, 110)}`)].join('\n')
      if (!i.to && !i.text) return { content: peers.length ? `running alongside you:\n${who()}` : 'no other subagents are running now. main gets notes at its next step.' }
      if (!i.to || !i.text?.trim()) return { isError: true, content: 'Error: message needs both to and text.\nNext: call it with neither to see who is running.' }
      if (i.to === me) return { isError: true, content: "Error: that's you.\nNext: pick another agent; call message with no args to see who is running." }
      const target = i.to === 'main' ? mainAgent : children.get(i.to)?.agent
      if (!target) return { isError: true, content: `Error: there's no agent "${i.to}".\nNext: ${peers.length ? `running now:\n${who()}` : 'only main is left.'}` }
      if (i.to !== 'main' && !target.busy) return { isError: true, content: `Error: ${i.to} has finished; its report went to main.\nNext: tell main instead (to: "main").` }
      target.remind(`message from ${me}${me === 'main' ? '' : ', another agent working on this task'}: ${i.text.trim()}`)
      track(me, `→ ${i.to}: ${clipOne(i.text, 120)}`)
      track(i.to, `← ${me}: ${clipOne(i.text, 120)}`)
      return { content: `sent to ${i.to}; it arrives at their next step.` }
    },
  }

  // ---- transcript (frozen system + tools)
  const toolDefs = toolDefinitions(specs, config)
  if (!transcript) {
    transcript = new Transcript(
      {
        kind: 'header',
        version: 1,
        sessionId,
        agentId: 'main',
        createdAt: new Date().toISOString(),
        root,
        model: config.model,
        system: buildSystem(),
        tools: toolDefs,
      },
      join(sessionsDir(config, root), `${sessionId}.jsonl`),
    )
  } else if (fingerprint(transcript.header.tools) !== fingerprint(toolDefs)) {
    emit({ type: 'notice', agentId: 'main', level: 'info', text: "tack's tool set changed since this session started; keeping the session's original tool definitions so the cache and thinking stay valid." })
  }

  const agent = new Agent({
    id: 'main',
    client,
    config,
    // a resumed session keeps its model unless one was asked for explicitly (-m)
    model: opts.resume && !opts.overrides?.model ? transcript.header.model : config.model,
    baseEffort: config.effort,
    transcript,
    tools: specs,
    files,
    checkpoints,
    ui: opts.ui,
    policy,
    subagents,
    root,
    cwd,
    sessionId,
    scratchDir,
    emit,
    autonomous: opts.autonomous,
    reviewer,
  })
  mainAgent = agent
  const restored = (what: string, r: RestoreResult) => {
    const files = [...r.restored, ...r.removed]
    agent.remind(`the user restored the workspace ${what}. ${files.length ? `files changed by the restore: ${files.slice(0, 40).join(', ')}${files.length > 40 ? ` (+${files.length - 40} more)` : ''}.` : 'no files changed.'} re-read anything you were relying on.`)
    return r
  }

  let current: Promise<unknown> | null = null
  let closing: Promise<void> | null = null
  const onSignal = (sig: NodeJS.Signals) => {
    void handle.close().finally(() => process.exit(128 + (osConstants.signals[sig] ?? 1)))
  }
  // last resort, synchronous: the process is going away right now
  const onExit = () => {
    procs.killAllSync()
    if (terms && terms.ids().length) {
      try {
        execFileSync('tmux', ['-L', terms.socket, 'kill-server'], { stdio: 'ignore', timeout: 2000 })
      } catch {
        /* not running */
      }
    }
  }

  let sessionStart: string | null = null
  const sessionStartReady = checkpoints.available ? checkpoints.snapshot('session start', 0).catch(() => null) : Promise.resolve(null)
  void sessionStartReady.then((id) => (sessionStart = id))

  const pendingContext: string[] = []
  let lastText = ''
  const handle: RuntimeHandle = {
    config,
    sessionId,
    root,
    get busy() {
      return agent.busy
    },
    on(listener) {
      listeners.add(listener)
      for (const ev of early ?? []) listener(ev)
      return () => listeners.delete(listener)
    },
    async send(text, images) {
      early = null
      const content: Anthropic.Beta.Messages.BetaContentBlockParam[] = []
      for (const img of images ?? []) {
        const { readFileSync } = await import('node:fs')
        const ext = img.toLowerCase().split('.').pop()
        const media = ext === 'png' ? 'image/png' : ext === 'gif' ? 'image/gif' : ext === 'webp' ? 'image/webp' : 'image/jpeg'
        content.push({ type: 'image', source: { type: 'base64', media_type: media, data: readFileSync(img).toString('base64') } })
      }
      if (agent.transcript.length === 0) {
        content.unshift({ type: 'text', text: buildPreamble({ root, cwd, scratchDir, includeGlobal: config.includeGlobalInstructions, memory: memoryDirs }) })
      }
      // things the user ran with `!` since their last message ride along with this one
      if (pendingContext.length) content.push({ type: 'text', text: pendingContext.splice(0).join('\n\n') })
      content.push({ type: 'text', text })
      const turn = agent.runTurn(content.length === 1 ? text : content)
      current = turn
      try {
        const res = await turn
        if (res.text.trim()) lastText = res.text
      } finally {
        if (current === turn) current = null
      }
    },
    interject: (text) => agent.interject(text),
    lastAnswer: () => lastText,
    btw: (question, signal) => agent.sideQuestion(question, signal),
    subagents: () => [...subInfo.values()].map((i) => ({ ...i, activity: [...i.activity] })),
    tellSubagent(id, text) {
      const e = children.get(id)
      if (!e) return `there's no subagent ${id}${children.size ? ` (there are: ${[...children.keys()].join(', ')})` : ''}`
      if (!e.agent.busy) return `${id} has finished; its report went to the main agent. tell the main agent instead, and it can continue ${id}.`
      const words = `(from the user, directly to you) ${text}`
      if (!e.agent.interject(words)) e.agent.remind(words)
      track(id, `← you: ${clipOne(text, 120)}`)
      return null
    },
    addContext(text: string) {
      if (agent.busy && agent.interject(text)) return 'next_step'
      pendingContext.push(text)
      return 'next_message'
    },
    interrupt: () => agent.interrupt(),
    setEffort: (e: Effort) => agent.setEffort(e),
    setModel: (m: string) => agent.setModel(m),
    setSpeed: (sp: 'standard' | 'fast') => agent.setSpeed(sp),
    async models(refresh?: boolean) {
      const cat = await discoverModels(client, { cacheFile: join(config.dataDir, 'models.json'), refresh })
      return sortModels(cat.models)
    },
    setPermissionMode(mode: PermissionMode) {
      config.permissionMode = mode
    },
    async undo(): Promise<RestoreResult | null> {
      const last = agent.turnCheckpoints.pop()
      if (!last) return null
      return restored(`to how it was before turn ${last.turn}`, await checkpoints.restore(last.id))
    },
    checkpoints: (): Promise<CheckpointInfo[]> => checkpoints.list(),
    rewind: async (id: string) => restored(`to checkpoint ${id}`, await checkpoints.restore(id)),
    async sessionChanges(): Promise<FileChange[]> {
      await sessionStartReady
      return sessionStart ? checkpoints.changesSince(sessionStart) : []
    },
    stats(): SessionStats {
      const t = agent.totals
      return {
        model: agent.model,
        effort: agent.effort,
        speed: config.speed,
        permissionMode: config.permissionMode,
        turns: t.turns,
        costUsd: t.costUsd + subCost,
        inputTokens: t.inputTokens,
        outputTokens: t.outputTokens,
        cacheReadTokens: t.cacheReadTokens,
        cacheWriteTokens: t.cacheWriteTokens,
        contextTokens: t.contextTokens,
        contextWindow: caps(agent.model).window,
      }
    },
    plan: (): PlanItem[] => agent.plan,
    close() {
      closing ??= (async () => {
        agent.interrupt()
        // let an interrupted turn answer its tool calls, so the transcript on disk stays valid
        if (current) await Promise.race([current.catch(() => {}), new Promise((r) => setTimeout(r, 3000).unref())])
        await procs.shutdown().catch(() => {})
        await terms?.shutdown().catch(() => {})
        await lsp?.shutdown().catch(() => {})
        await browser.close().catch(() => {})
        await mcp?.close().catch(() => {})
        process.off('SIGTERM', onSignal)
        process.off('SIGHUP', onSignal)
      })()
      return closing
    },
  }
  if (opts.cleanupOnExit) {
    process.once('SIGTERM', onSignal)
    process.once('SIGHUP', onSignal)
    process.on('exit', onExit)
  }
  return handle
}

/**
 * tack died mid tool round last time (killed, crashed, terminal closed): history ends with
 * tool_use blocks nobody answered, which the api rejects on every request from now on.
 * answer them (appending is all history allows) so the session can go on.
 */
function answerDangling(transcript: Transcript): void {
  const last = transcript.last()
  if (!last || last.role !== 'assistant' || !Array.isArray(last.content)) return
  const ids = last.content.filter((b) => b.type === 'tool_use').map((b) => (b as { id: string }).id)
  if (!ids.length) return
  transcript.append({
    role: 'user',
    content: ids.map((id) => ({
      type: 'tool_result' as const,
      tool_use_id: id,
      is_error: true,
      content: 'tack exited before this call finished (or before it started), so there is no result. it may or may not have taken effect: check before relying on it or running it again.',
    })),
  })
}
