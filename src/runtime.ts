// wires a session together: config, services, tools, transcript, the main agent and
// its subagents. the ui only ever talks to the RuntimeHandle this returns.
import Anthropic from '@anthropic-ai/sdk'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { Agent } from './agent.ts'
import { loadConfig } from './config.ts'
import { ShadowGitCheckpointer } from './checkpoints.ts'
import { connectMcp } from './mcp.ts'
import { PermissionPolicy } from './policy.ts'
import { buildPreamble, buildSubagentSystem, buildSystem } from './prompt.ts'
import { Transcript, fingerprint } from './transcript.ts'
import { askUserTool, delegateTool, memoryTool, sendToUserTool, todosTool } from './tools/agentic.ts'
import { FileLedgerImpl, fsTools } from './tools/fs.ts'
import { ProcessManager, shellTools } from './tools/shell.ts'
import { TerminalManager, termTool } from './tools/term.ts'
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
      defs.push(s.definition)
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
    defs.push({ type: 'web_search_20260318', name: 'web_search', max_uses: 8 } as BetaToolUnion)
    defs.push({ type: 'web_fetch_20260318', name: 'web_fetch', max_uses: 12 } as BetaToolUnion)
  }
  if (specs.some((s) => s.deferLoading)) {
    defs.push({ type: 'tool_search_tool_bm25_20251119', name: 'tool_search_tool_bm25' } as BetaToolUnion)
  }
  return defs
}

const EXPLORE_TOOLS = new Set(['read', 'glob', 'grep', 'bash'])
const WORK_EXCLUDED = new Set(['delegate', 'ask_user', 'send_to_user', 'memory'])

export async function createRuntime(opts: RuntimeOptions): Promise<RuntimeHandle> {
  const cwd = realpathSync(opts.cwd)
  const root = workspaceRoot(cwd)
  const config = loadConfig(root, opts.overrides)
  // generous retries: a short overload shouldn't end a long turn (or orphan its jobs)
  const client = opts.client ?? new Anthropic({ maxRetries: 8 })
  const listeners = new Set<(ev: AgentEvent) => void>()
  // events emitted before the ui subscribes (startup notices) are held, not lost
  let early: AgentEvent[] | null = []
  const emit = (ev: AgentEvent) => {
    if (early) early.push(ev)
    else for (const l of listeners) l(ev)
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

  // ---- tools
  const mcp = opts.noMcp || Object.keys(config.mcpServers).length === 0 ? null : await connectMcp(config.mcpServers, { root })
  for (const e of mcp?.errors ?? []) emit({ type: 'notice', agentId: 'main', level: 'warn', text: e })
  const specs: ToolSpec[] = [
    ...fsTools(),
    ...shellTools(procs),
    ...(terms ? [termTool(terms)] : []),
    todosTool(),
    askUserTool(),
    sendToUserTool(),
    delegateTool(),
    memoryTool(memoryDirs),
    ...(mcp?.tools ?? []),
  ]

  // ---- subagents
  let subCount = 0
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
        const subSpecs = kind === 'explore' ? specs.filter((s) => EXPLORE_TOOLS.has(s.name)) : specs.filter((s) => !WORK_EXCLUDED.has(s.name) && !s.name.startsWith('mcp__'))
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
          isSubagent: true,
          maxRounds: kind === 'explore' ? 40 : 80,
        })
        entry = { agent: child, file, costSeen: 0 }
        children.set(id, entry)
        void parentId
      }
      const child = entry.agent
      const onAbort = () => child.interrupt()
      signal.addEventListener('abort', onAbort, { once: true })
      try {
        const first = child.transcript.length === 0
        const brief = first ? `${buildPreamble({ root, cwd, scratchDir, includeGlobal: false })}\n\n<task>\n${task}\n</task>` : task
        const before = { rounds: child.rounds, tools: child.toolCalls }
        const { stopReason, text } = await child.runTurn(brief)
        subCost += child.totals.costUsd - entry.costSeen
        const usageUsd = child.totals.costUsd - entry.costSeen
        entry.costSeen = child.totals.costUsd
        const ok = stopReason === 'end_turn' && text.trim().length > 0
        return {
          id: child.id,
          text: ok ? text : `${text || '(no final report)'}\n\n[subagent stopped: ${stopReason}]`,
          isError: !ok,
          usageUsd,
          rounds: child.rounds - before.rounds,
          toolCalls: child.toolCalls - before.tools,
          transcriptPath: entry.file,
        }
      } finally {
        signal.removeEventListener('abort', onAbort)
      }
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
    model: transcript.header.model === config.model || !opts.resume ? config.model : transcript.header.model,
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
  })
  mainAgent = agent
  const restored = (what: string, r: RestoreResult) => {
    const files = [...r.restored, ...r.removed]
    agent.remind(`the user restored the workspace ${what}. ${files.length ? `files changed by the restore: ${files.slice(0, 40).join(', ')}${files.length > 40 ? ` (+${files.length - 40} more)` : ''}.` : 'no files changed.'} re-read anything you were relying on.`)
    return r
  }

  let sessionStart: string | null = null
  const sessionStartReady = checkpoints.available ? checkpoints.snapshot('session start', 0).catch(() => null) : Promise.resolve(null)
  void sessionStartReady.then((id) => (sessionStart = id))

  const handle: RuntimeHandle = {
    config,
    sessionId,
    root,
    get busy() {
      return agent.busy
    },
    on(listener) {
      listeners.add(listener)
      if (early) {
        const held = early
        early = null
        for (const ev of held) listener(ev)
      }
      return () => listeners.delete(listener)
    },
    async send(text, images) {
      const content: Anthropic.Beta.Messages.BetaContentBlockParam[] = []
      for (const img of images ?? []) {
        const { readFileSync } = await import('node:fs')
        const ext = img.toLowerCase().split('.').pop()
        const media = ext === 'png' ? 'image/png' : ext === 'gif' ? 'image/gif' : ext === 'webp' ? 'image/webp' : 'image/jpeg'
        content.push({ type: 'image', source: { type: 'base64', media_type: media, data: readFileSync(img).toString('base64') } })
      }
      if (agent.transcript.length === 0) {
        content.unshift({ type: 'text', text: buildPreamble({ root, cwd, scratchDir, includeGlobal: config.includeGlobalInstructions }) })
      }
      content.push({ type: 'text', text })
      await agent.runTurn(content.length === 1 ? text : content)
    },
    interject: (text) => agent.interject(text),
    interrupt: () => agent.interrupt(),
    setEffort: (e: Effort) => agent.setEffort(e),
    setModel: (m: string) => agent.setModel(m),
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
    async close() {
      agent.interrupt()
      await procs.shutdown().catch(() => {})
      await terms?.shutdown().catch(() => {})
      await mcp?.close().catch(() => {})
    },
  }
  return handle
}
