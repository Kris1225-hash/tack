// local mcp servers (stdio) bridged in as ordinary client tools. every server starts in
// parallel with a startup deadline; failures become notices, never exceptions. tools are
// deferred (tool search surfaces them) unless the server is marked eager, and their names
// and order are deterministic so the tools array stays byte-stable for the prompt cache.
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { resolvePath } from './tools/paths.ts'
import type { Classification, JSONSchema, McpServerConfig, ToolResult, ToolResultBlock, ToolSpec } from './types.ts'

const CALL_TIMEOUT_MS = 120_000
const DESCRIPTION_CAP = 1024
const NAME_CAP = 64
/** per text block when a result mixes text with images (all-text results are capped by the loop) */
const MIXED_TEXT_CAP = 30_000
const STDERR_TAIL = 2000
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

interface McpTool {
  name: string
  title?: string
  description?: string
  inputSchema: Record<string, unknown>
  annotations?: { title?: string; readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean }
}

interface Connected {
  name: string
  client: Client
  transport: StdioClientTransport
  tools: McpTool[]
}

export interface McpConnection {
  tools: ToolSpec[]
  errors: string[]
  close(): Promise<void>
}

// ---------------------------------------------------------------- helpers

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g
export const stripAnsi = (s: string) => s.replace(ANSI, '')

/** `mcp__<server>__<tool>`, limited to [a-zA-Z0-9_-] and 64 chars, unique within `taken` */
export function mcpToolName(server: string, tool: string, taken: Set<string>): string {
  const clean = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, '_')
  const base = `mcp__${clean(server)}__${clean(tool)}`.slice(0, NAME_CAP)
  let name = base
  for (let n = 2; taken.has(name); n++) {
    const suffix = `_${n}`
    name = base.slice(0, NAME_CAP - suffix.length) + suffix
  }
  taken.add(name)
  return name
}

/** deep copy of a json schema without `$schema` keywords (property *names* are left alone) */
export function cleanSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(cleanSchema)
  if (!node || typeof node !== 'object') return node
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === '$schema') continue
    if ((k === 'properties' || k === 'patternProperties' || k === '$defs' || k === 'definitions') && v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([pk, pv]) => [pk, cleanSchema(pv)]))
    } else {
      out[k] = cleanSchema(v)
    }
  }
  return out
}

function describe(server: string, tool: McpTool): string {
  const body = (tool.description ?? '').trim() || tool.title || tool.annotations?.title || '(this server gave no description)'
  const full = `[mcp: ${server}] ${body}`
  return full.length > DESCRIPTION_CAP ? full.slice(0, DESCRIPTION_CAP - 1) + '…' : full
}

export function classifyMcp(server: string, tool: Pick<McpTool, 'name' | 'annotations'>): Classification {
  const a = tool.annotations ?? {}
  const id = `${server}/${tool.name}`
  // an explicit destructive hint wins even over a (contradictory) read-only one
  if (a.destructiveHint === true) return { effect: 'destructive', reason: `mcp tool ${id} may make irreversible changes` }
  if (a.readOnlyHint === true) return { effect: 'read', reason: `mcp tool ${id} (read-only)` }
  if (a.openWorldHint === true) return { effect: 'outward', reason: `mcp tool ${id} reaches external systems` }
  return { effect: 'outward', reason: `mcp tool ${id} (external effects unknown)` }
}

function withTimeout<T>(p: Promise<T>, ms: number, onTimeout: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => {
      onTimeout()
      reject(new Error(`timed out after ${ms >= 1000 ? `${Math.round(ms / 100) / 10}s` : `${ms}ms`}`))
    }, ms)
    p.then(
      (v) => {
        clearTimeout(t)
        resolve(v)
      },
      (e) => {
        clearTimeout(t)
        reject(e)
      },
    )
  })
}

async function listAllTools(client: Client, signal: AbortSignal, timeout: number): Promise<McpTool[]> {
  const tools: McpTool[] = []
  const seen = new Set<string>()
  let cursor: string | undefined
  for (let page = 0; page < 1000; page++) {
    const res = await client.listTools(cursor ? { cursor } : undefined, { signal, timeout })
    tools.push(...(res.tools as McpTool[]))
    cursor = res.nextCursor
    if (!cursor || seen.has(cursor)) break
    seen.add(cursor)
  }
  return tools
}

async function connectOne(name: string, cfg: McpServerConfig, root: string, timeoutMs: number): Promise<Connected> {
  if (!cfg || typeof cfg.command !== 'string' || !cfg.command.trim()) throw new Error('no command configured')
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v
  Object.assign(env, cfg.env ?? {})
  const transport = new StdioClientTransport({
    command: cfg.command,
    args: cfg.args ?? [],
    env,
    cwd: cfg.cwd ? resolvePath(root, cfg.cwd) : root,
    stderr: 'pipe',
  })
  // keep a tail of stderr for error messages (and keep the pipe drained so the server never blocks on it)
  let stderr = ''
  transport.stderr?.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-STDERR_TAIL)
  })
  const client = new Client({ name: 'tack', version: '0.1.0' }, { capabilities: {} })
  const abort = new AbortController()
  try {
    const tools = await withTimeout(
      (async () => {
        await client.connect(transport, { signal: abort.signal, timeout: timeoutMs })
        if (!client.getServerCapabilities()?.tools) return []
        return listAllTools(client, abort.signal, timeoutMs)
      })(),
      timeoutMs,
      () => abort.abort(),
    )
    return { name, client, transport, tools }
  } catch (err) {
    // don't hold up startup: closing a stubborn server can take seconds (stdin EOF, SIGTERM, SIGKILL)
    void client.close().catch(() => {})
    const tail = stripAnsi(stderr).trim().split('\n').slice(-3).join(' | ')
    const e = err as NodeJS.ErrnoException
    const why = e.code === 'ENOENT' ? `command not found: ${cfg.command}` : (e.message ?? String(err))
    throw new Error(tail ? `${why} (stderr: ${clip(tail, 300)})` : why)
  }
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s)

// ---------------------------------------------------------------- results

type McpContent = { type: string; [k: string]: unknown }

function toBlocks(content: McpContent[]): ToolResultBlock[] {
  const out: ToolResultBlock[] = []
  for (const c of content) {
    switch (c.type) {
      case 'text':
        out.push({ type: 'text', text: stripAnsi(String(c.text ?? '')) })
        break
      case 'image': {
        const mime = String(c.mimeType ?? '')
        const data = String(c.data ?? '')
        if (IMAGE_TYPES.has(mime)) {
          out.push({ type: 'image', source: { type: 'base64', media_type: mime as 'image/png', data } })
        } else {
          out.push({ type: 'text', text: `[image (${mime || 'unknown type'}, ~${Math.round((data.length * 3) / 4).toLocaleString('en-US')} bytes) not shown: unsupported type]` })
        }
        break
      }
      case 'audio':
        out.push({ type: 'text', text: `[audio (${String(c.mimeType ?? 'unknown type')}) not shown: audio isn't supported]` })
        break
      case 'resource': {
        const r = (c.resource ?? {}) as { uri?: string; mimeType?: string; text?: string; blob?: string }
        const label = `[resource ${r.uri ?? '(no uri)'}${r.mimeType ? ` · ${r.mimeType}` : ''}]`
        if (typeof r.text === 'string') out.push({ type: 'text', text: `${label}\n${stripAnsi(r.text)}` })
        else if (typeof r.blob === 'string' && r.mimeType === 'application/pdf') {
          out.push({ type: 'text', text: label })
          out.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: r.blob } })
        } else if (typeof r.blob === 'string' && r.mimeType && IMAGE_TYPES.has(r.mimeType)) {
          out.push({ type: 'text', text: label })
          out.push({ type: 'image', source: { type: 'base64', media_type: r.mimeType as 'image/png', data: r.blob } })
        } else {
          out.push({ type: 'text', text: `${label} (binary, ~${Math.round(((r.blob?.length ?? 0) * 3) / 4).toLocaleString('en-US')} bytes, not shown)` })
        }
        break
      }
      case 'resource_link': {
        const name = (c.title ?? c.name ?? '') as string
        const desc = c.description ? ` - ${String(c.description)}` : ''
        out.push({ type: 'text', text: `[resource link${name ? ` "${name}"` : ''}: ${String(c.uri ?? '(no uri)')}${c.mimeType ? ` · ${String(c.mimeType)}` : ''}${desc}]` })
        break
      }
      default:
        out.push({ type: 'text', text: JSON.stringify(c) })
    }
  }
  return out
}

export function convertResult(server: string, tool: string, res: { content?: unknown; structuredContent?: unknown; isError?: unknown; toolResult?: unknown }): ToolResult {
  const isError = res.isError === true
  let blocks = toBlocks(Array.isArray(res.content) ? (res.content as McpContent[]) : [])
  if (!Array.isArray(res.content) && res.toolResult !== undefined) {
    // pre-2025 servers (CompatibilityCallToolResult)
    blocks.push({ type: 'text', text: typeof res.toolResult === 'string' ? res.toolResult : JSON.stringify(res.toolResult, null, 2) })
  }
  const hasText = blocks.some((b) => b.type === 'text' && b.text.trim() !== '')
  if (!hasText && res.structuredContent !== undefined && res.structuredContent !== null) {
    blocks.push({ type: 'text', text: JSON.stringify(res.structuredContent, null, 2) })
  }
  blocks = blocks.filter((b) => b.type !== 'text' || b.text !== '')
  if (blocks.length === 0) blocks.push({ type: 'text', text: isError ? `[mcp ${server}/${tool} reported an error but gave no details]` : `[mcp ${server}/${tool} returned no content]` })
  else if (isError) blocks.unshift({ type: 'text', text: `[mcp ${server}/${tool} reported an error]` })

  const meta = { mcpServer: server, mcpTool: tool }
  if (blocks.every((b) => b.type === 'text')) {
    return { content: blocks.map((b) => (b as { text: string }).text).join('\n'), isError: isError || undefined, meta }
  }
  const capped = blocks.map((b) =>
    b.type === 'text' && b.text.length > MIXED_TEXT_CAP ? { ...b, text: `${b.text.slice(0, MIXED_TEXT_CAP)}\n[… ${(b.text.length - MIXED_TEXT_CAP).toLocaleString('en-US')} more chars omitted]` } : b,
  )
  return { content: capped, isError: isError || undefined, meta }
}

// ---------------------------------------------------------------- tool specs

function toSpec(server: string, cfg: McpServerConfig, tool: McpTool, client: Client, name: string): ToolSpec {
  const schema = cleanSchema(tool.inputSchema ?? { type: 'object' }) as JSONSchema
  if (!schema.type) schema.type = 'object'
  return {
    name,
    description: describe(server, tool),
    input_schema: schema,
    deferLoading: !cfg.eager,
    classify: () => classifyMcp(server, tool),
    summarize: (input) => {
      const arg = input && typeof input === 'object' ? JSON.stringify(input) : ''
      return `${server}/${tool.name}${arg && arg !== '{}' ? ` ${clip(arg, 80)}` : ''}`
    },
    async run(input, ctx): Promise<ToolResult> {
      try {
        const res = await client.callTool({ name: tool.name, arguments: (input ?? {}) as Record<string, unknown> }, undefined, {
          signal: ctx.signal,
          timeout: CALL_TIMEOUT_MS,
        })
        return convertResult(server, tool.name, res as Parameters<typeof convertResult>[2])
      } catch (err) {
        const msg = (err as Error)?.message ?? String(err)
        if (ctx.signal.aborted) return { isError: true, content: `Error: the mcp call ${server}/${tool.name} was cancelled because the turn was interrupted.\nNext: wait for the user to say how to continue.` }
        if (/timed? ?out/i.test(msg)) {
          return {
            isError: true,
            content: `Error: mcp tool ${server}/${tool.name} didn't answer within ${CALL_TIMEOUT_MS / 1000}s.\nNext: retry once with a smaller request if it supports one; otherwise tell the user the "${server}" server seems stuck.`,
          }
        }
        if (/not connected|connection closed/i.test(msg)) {
          return {
            isError: true,
            content: `Error: the mcp server "${server}" is no longer running (${msg}).\nNext: don't retry its tools this session; tell the user the server stopped (restarting tack restarts it).`,
          }
        }
        return { isError: true, content: `Error: mcp tool ${server}/${tool.name} failed: ${msg}\nNext: check the arguments against its schema and retry, or work without this tool.` }
      }
    },
  }
}

/** start every configured stdio server and expose their tools. never throws */
export async function connectMcp(servers: Record<string, McpServerConfig>, opts: { root: string; startupTimeoutMs?: number }): Promise<McpConnection> {
  const timeoutMs = opts.startupTimeoutMs ?? 15_000
  const entries = Object.entries(servers ?? {})
  const settled = await Promise.allSettled(entries.map(([name, cfg]) => connectOne(name, cfg, opts.root, timeoutMs)))

  const tools: ToolSpec[] = []
  const errors: string[] = []
  const live: Connected[] = []
  const taken = new Set<string>()
  // config order, not completion order: the tools array must come out identical every start
  settled.forEach((s, i) => {
    const [name, cfg] = entries[i]
    if (s.status === 'rejected') {
      errors.push(`mcp server "${name}" failed to start: ${(s.reason as Error)?.message ?? String(s.reason)}`)
      return
    }
    live.push(s.value)
    for (const t of s.value.tools) {
      if (!t || typeof t.name !== 'string' || !t.name) continue
      tools.push(toSpec(name, cfg, t, s.value.client, mcpToolName(name, t.name, taken)))
    }
  })

  let closing: Promise<void> | null = null
  return {
    tools,
    errors,
    close() {
      closing ??= Promise.allSettled(
        live.map(async (c) => {
          await c.client.close().catch(() => {})
          await c.transport.close().catch(() => {})
        }),
      ).then(() => {})
      return closing
    },
  }
}
