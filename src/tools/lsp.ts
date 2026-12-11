// a small language-server client: json-rpc over stdio, enough of LSP for diagnostics,
// definition, references and hover. servers start lazily (one per language per project root)
// and die with the session. tack never lets a server edit files: workspace/applyEdit is refused.
import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import type { Effect } from '../types.ts'

export interface ServerSpec {
  id: string
  /** what the user would call the language */
  language: string
  exts: string[]
  /** files that mark a project root, nearest wins */
  markers: string[]
  /** candidate command lines, first one found wins */
  commands: string[][]
  /** settings handed over in initialize and returned for workspace/configuration */
  settings?: Record<string, unknown>
  initOptions?: Record<string, unknown>
  /** starting it can run project code or write files (build scripts, `go list`, a project-local tsserver) */
  startEffect: Effect
  startWhy: string
  install: string
  /** what to run in bash instead when the server isn't there */
  fallback: string
}

const RUST_SETTINGS = {
  // no build scripts, proc macros or cargo check: rust-analyzer then only reads code
  cargo: { buildScripts: { enable: false } },
  procMacro: { enable: false },
  checkOnSave: false,
  diagnostics: { disabled: ['unresolved-proc-macro', 'proc-macro-disabled'] },
}

export const SERVERS: ServerSpec[] = [
  {
    id: 'gopls', language: 'go', exts: ['.go'], markers: ['go.work', 'go.mod'], commands: [['gopls']],
    startEffect: 'local', startWhy: 'gopls runs `go list` (like go vet) and may fetch modules',
    install: 'go install golang.org/x/tools/gopls@latest', fallback: 'go vet ./...',
  },
  {
    id: 'rust-analyzer', language: 'rust', exts: ['.rs'], markers: ['Cargo.toml'], commands: [['rust-analyzer']],
    settings: { 'rust-analyzer': RUST_SETTINGS }, initOptions: RUST_SETTINGS,
    startEffect: 'local', startWhy: 'rust-analyzer runs `cargo metadata`, which can write Cargo.lock',
    install: 'rustup component add rust-analyzer', fallback: 'cargo check',
  },
  {
    id: 'sourcekit-lsp', language: 'swift', exts: ['.swift'], markers: ['Package.swift'], commands: [['sourcekit-lsp'], ['xcrun', 'sourcekit-lsp']],
    startEffect: 'local', startWhy: 'sourcekit-lsp prepares the package for indexing (a swift build step)',
    install: 'it ships with Xcode or a swift toolchain', fallback: 'swift build',
  },
  {
    id: 'typescript-language-server', language: 'typescript/javascript', exts: ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'],
    markers: ['tsconfig.json', 'jsconfig.json', 'package.json'], commands: [['typescript-language-server', '--stdio']],
    startEffect: 'local', startWhy: "typescript-language-server runs the project's own typescript from node_modules",
    install: 'npm i -g typescript typescript-language-server', fallback: 'npx tsc --noEmit',
  },
  {
    id: 'pyright', language: 'python', exts: ['.py', '.pyi'], markers: ['pyrightconfig.json', 'pyproject.toml', 'setup.py', 'setup.cfg', 'requirements.txt'],
    commands: [['pyright-langserver', '--stdio'], ['basedpyright-langserver', '--stdio']],
    settings: { python: { analysis: { diagnosticMode: 'openFilesOnly' } } },
    startEffect: 'read', startWhy: 'pyright only reads code',
    install: 'npm i -g pyright (or pipx install pyright)', fallback: 'python3 -m py_compile <file>',
  },
]

const LANGUAGE_IDS: Record<string, string> = {
  '.go': 'go', '.rs': 'rust', '.swift': 'swift', '.py': 'python', '.pyi': 'python',
  '.ts': 'typescript', '.mts': 'typescript', '.cts': 'typescript', '.tsx': 'typescriptreact',
  '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'javascriptreact',
}

export function serverFor(file: string): ServerSpec | null {
  const ext = extname(file).toLowerCase()
  return SERVERS.find((s) => s.exts.includes(ext)) ?? null
}

/** nearest directory holding one of the spec's markers, not above root; root when there is none */
export function projectRoot(spec: ServerSpec, file: string, root: string): string {
  let dir = existsSync(file) && statSync(file).isDirectory() ? file : dirname(file)
  for (;;) {
    if (spec.markers.some((m) => existsSync(join(dir, m)))) return dir
    if (dir === root || dir === dirname(dir) || !dir.startsWith(root)) return root
    dir = dirname(dir)
  }
}

const EXTRA_BIN = () => [join(homedir(), 'go', 'bin'), process.env.GOPATH ? join(process.env.GOPATH, 'bin') : '', join(homedir(), '.cargo', 'bin'), join(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'].filter(Boolean)

const found = new Map<string, string[] | null>()
/** the command line that starts this server, or null when none is installed (and working) */
export function findServer(spec: ServerSpec): string[] | null {
  if (found.has(spec.id)) return found.get(spec.id)!
  let hit: string[] | null = null
  for (const [cmd, ...args] of spec.commands) {
    if (cmd === 'xcrun') {
      if (process.platform !== 'darwin') continue
      try {
        const p = execFileSync('xcrun', ['--find', args[0]], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim()
        if (p) hit = [p, ...args.slice(1)]
      } catch {}
    } else {
      const dirs = [...(process.env.PATH ?? '').split(':'), ...EXTRA_BIN()]
      const bin = cmd.startsWith('/') ? (existsSync(cmd) ? cmd : undefined) : dirs.map((d) => join(d, cmd)).find((p) => existsSync(p))
      // rustup installs a rust-analyzer proxy even when the component is missing
      if (bin && cmd === 'rust-analyzer') {
        try {
          execFileSync(bin, ['--version'], { stdio: 'ignore', timeout: 5000 })
        } catch {
          continue
        }
      }
      if (bin) hit = [bin, ...args]
    }
    if (hit) break
  }
  found.set(spec.id, hit)
  return hit
}

export interface Position { line: number; character: number }
export interface Range { start: Position; end: Position }
export interface Location { uri: string; range: Range }
export interface Diagnostic { range: Range; severity?: number; message: string; source?: string; code?: string | number }

interface Pending { resolve(v: any): void; reject(e: Error): void; timer: NodeJS.Timeout }

export const fileUri = (p: string) => pathToFileURL(p).href
export const uriPath = (u: string) => (u.startsWith('file:') ? fileURLToPath(u) : u)

export class LspClient {
  readonly spec: ServerSpec
  readonly root: string
  #proc: ChildProcess
  #buf = Buffer.alloc(0)
  #next = 1
  #pending = new Map<number, Pending>()
  #ready: Promise<void>
  #dead: string | null = null
  #stderr = ''
  #progress = new Set<string | number>()
  #listeners = new Set<() => void>()
  #queue: Promise<unknown> = Promise.resolve()
  capabilities: Record<string, any> = {}
  /** uri → latest published diagnostics + when they came */
  diagnostics = new Map<string, { items: Diagnostic[]; at: number }>()
  /** uri → what we told the server the file is */
  opened = new Map<string, { version: number; mtimeMs: number; size: number }>()

  constructor(spec: ServerSpec, command: string[], root: string) {
    this.spec = spec
    this.root = root
    this.#proc = spawn(command[0], command.slice(1), { cwd: root, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, GOFLAGS: process.env.GOFLAGS ?? '-mod=readonly' } })
    this.#proc.stdout!.on('data', (d: Buffer) => this.#onData(d))
    this.#proc.stderr!.on('data', (d: Buffer) => (this.#stderr = (this.#stderr + d.toString()).slice(-4000)))
    this.#proc.on('error', (e) => this.#die(e.message))
    this.#proc.on('exit', (code, sig) => this.#die(`exited (${sig ?? code})`))
    this.#proc.stdin!.on('error', () => {})
    this.#ready = this.#initialize()
  }

  get dead(): string | null {
    return this.#dead ? `${this.spec.id} ${this.#dead}${this.#stderr.trim() ? `: ${this.#stderr.trim().split('\n').slice(-3).join(' | ')}` : ''}` : null
  }
  get busy(): boolean {
    return this.#progress.size > 0
  }
  ready(): Promise<void> {
    return this.#ready
  }

  async #initialize(): Promise<void> {
    const res = await this.request('initialize', {
      processId: process.pid,
      clientInfo: { name: 'tack' },
      rootUri: fileUri(this.root),
      rootPath: this.root,
      workspaceFolders: [{ uri: fileUri(this.root), name: this.root.split('/').pop() }],
      initializationOptions: this.spec.initOptions,
      capabilities: {
        general: { positionEncodings: ['utf-16'] },
        window: { workDoneProgress: true },
        workspace: { configuration: true, workspaceFolders: true, didChangeWatchedFiles: { dynamicRegistration: false } },
        textDocument: {
          synchronization: { didSave: false, dynamicRegistration: false },
          publishDiagnostics: { relatedInformation: false, versionSupport: false },
          hover: { contentFormat: ['plaintext', 'markdown'] },
          definition: { linkSupport: false },
          references: {},
        },
      },
    }, 60_000)
    this.capabilities = res?.capabilities ?? {}
    this.notify('initialized', {})
    if (this.spec.settings) this.notify('workspace/didChangeConfiguration', { settings: this.spec.settings })
  }

  #die(why: string): void {
    if (this.#dead) return
    this.#dead = why
    for (const p of this.#pending.values()) {
      clearTimeout(p.timer)
      p.reject(new Error(`${this.spec.id} ${why}`))
    }
    this.#pending.clear()
    this.#wake()
  }

  #send(msg: object): void {
    if (this.#dead) return
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...msg }))
    this.#proc.stdin!.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]))
  }

  request(method: string, params: unknown, timeoutMs = 30_000): Promise<any> {
    if (this.#dead) return Promise.reject(new Error(this.dead!))
    const id = this.#next++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id)
        this.notify('$/cancelRequest', { id })
        reject(new Error(`${this.spec.id} didn't answer ${method} within ${Math.round(timeoutMs / 1000)}s`))
      }, timeoutMs)
      this.#pending.set(id, { resolve, reject, timer })
      this.#send({ id, method, params })
    })
  }

  notify(method: string, params: unknown): void {
    this.#send({ method, params })
  }

  #onData(d: Buffer): void {
    this.#buf = Buffer.concat([this.#buf, d])
    for (;;) {
      const sep = this.#buf.indexOf('\r\n\r\n')
      if (sep < 0) return
      const m = /content-length:\s*(\d+)/i.exec(this.#buf.subarray(0, sep).toString())
      if (!m) {
        this.#buf = this.#buf.subarray(sep + 4)
        continue
      }
      const len = Number(m[1])
      if (this.#buf.length < sep + 4 + len) return
      const body = this.#buf.subarray(sep + 4, sep + 4 + len).toString()
      this.#buf = this.#buf.subarray(sep + 4 + len)
      try {
        this.#onMessage(JSON.parse(body))
      } catch {}
    }
  }

  #onMessage(msg: any): void {
    if (msg.id !== undefined && msg.method) return this.#serverRequest(msg)
    if (msg.id !== undefined) {
      const p = this.#pending.get(msg.id)
      if (!p) return
      this.#pending.delete(msg.id)
      clearTimeout(p.timer)
      if (msg.error) p.reject(new Error(`${this.spec.id}: ${msg.error.message ?? 'error'}`))
      else p.resolve(msg.result)
      return
    }
    if (msg.method === 'textDocument/publishDiagnostics') {
      this.diagnostics.set(msg.params.uri, { items: msg.params.diagnostics ?? [], at: Date.now() })
      this.#wake()
    } else if (msg.method === '$/progress') {
      const kind = msg.params?.value?.kind
      if (kind === 'begin') this.#progress.add(msg.params.token)
      else if (kind === 'end') this.#progress.delete(msg.params.token)
      this.#wake()
    }
  }

  #serverRequest(msg: any): void {
    const reply = (result: unknown) => this.#send({ id: msg.id, result })
    switch (msg.method) {
      case 'workspace/configuration':
        return reply((msg.params?.items ?? []).map((it: { section?: string }) => this.#setting(it.section)))
      case 'workspace/workspaceFolders':
        return reply([{ uri: fileUri(this.root), name: this.root.split('/').pop() }])
      case 'workspace/applyEdit':
        return reply({ applied: false, failureReason: 'tack does not let language servers edit files' })
      case 'window/workDoneProgress/create':
      case 'client/registerCapability':
      case 'client/unregisterCapability':
      case 'window/showMessageRequest':
      case 'window/showDocument':
        return reply(null)
      default:
        if (msg.method.endsWith('/refresh')) return reply(null)
        this.#send({ id: msg.id, error: { code: -32601, message: `tack doesn't handle ${msg.method}` } })
    }
  }

  #setting(section?: string): unknown {
    if (!section) return this.spec.settings ?? null
    let v: any = this.spec.settings
    for (const k of section.split('.')) v = v && typeof v === 'object' ? v[k] : undefined
    return v ?? null
  }

  #wake(): void {
    for (const f of [...this.#listeners]) f()
  }

  /** resolves on the next diagnostics/progress event, or after ms */
  #event(ms: number): Promise<void> {
    return new Promise((res) => {
      const done = () => {
        clearTimeout(t)
        this.#listeners.delete(done)
        res()
      }
      const t = setTimeout(done, ms)
      this.#listeners.add(done)
    })
  }

  /**
   * tell the server about a file: open it, or send the new text when it changed on disk since.
   * serialized, so parallel calls don't race on versions. 'gone' when the file no longer exists
   */
  sync(path: string): Promise<'opened' | 'changed' | 'same' | 'gone'> {
    const run = async () => {
      await this.#ready
      const uri = fileUri(path)
      let st
      try {
        st = statSync(path)
      } catch {
        if (this.opened.has(uri)) {
          this.notify('textDocument/didClose', { textDocument: { uri } })
          this.opened.delete(uri)
        }
        return 'gone' as const
      }
      const prev = this.opened.get(uri)
      if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) return 'same' as const
      const text = readFileSync(path, 'utf8')
      if (!prev) {
        this.notify('textDocument/didOpen', { textDocument: { uri, languageId: LANGUAGE_IDS[extname(path).toLowerCase()] ?? 'plaintext', version: 1, text } })
        this.opened.set(uri, { version: 1, mtimeMs: st.mtimeMs, size: st.size })
        return 'opened' as const
      } else {
        const version = prev.version + 1
        this.notify('textDocument/didChange', { textDocument: { uri, version }, contentChanges: [{ text }] })
        this.opened.set(uri, { version, mtimeMs: st.mtimeMs, size: st.size })
        return 'changed' as const
      }
    }
    const p = this.#queue.then(run, run)
    this.#queue = p.catch(() => {})
    return p
  }

  /** re-send every open file that changed on disk (an edit elsewhere can change this file's diagnostics) */
  async resync(): Promise<string[]> {
    const changed: string[] = []
    for (const uri of [...this.opened.keys()]) if ((await this.sync(uriPath(uri))) !== 'same') changed.push(uri)
    return changed
  }

  /**
   * wait for the server to have published fresh diagnostics for these uris (after `since`), the
   * server's progress to end, and things to go quiet. true when that happened before the deadline
   */
  async settle(uris: string[], since: number, timeoutMs: number, quietMs = 400, signal?: AbortSignal): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    let last = Date.now()
    let seen = new Map<string, number>([...this.diagnostics].map(([u, d]) => [u, d.at]))
    while (Date.now() < deadline && !this.#dead && !signal?.aborted) {
      const fresh = uris.every((u) => (this.diagnostics.get(u)?.at ?? 0) > since)
      if (fresh && !this.busy && Date.now() - last >= quietMs) return true
      await this.#event(Math.min(quietMs, deadline - Date.now()))
      const now = new Map<string, number>([...this.diagnostics].map(([u, d]) => [u, d.at]))
      if ([...now].some(([u, at]) => seen.get(u) !== at)) last = Date.now()
      seen = now
    }
    return uris.every((u) => (this.diagnostics.get(u)?.at ?? 0) > since) && !this.busy
  }

  async shutdown(): Promise<void> {
    if (this.#dead) return
    try {
      await this.request('shutdown', null, 1500)
      this.notify('exit', null)
    } catch {}
    await new Promise((r) => setTimeout(r, 200))
    if (!this.#dead) this.#proc.kill('SIGTERM')
    setTimeout(() => !this.#dead && this.#proc.kill('SIGKILL'), 1500).unref()
  }
}

/** one client per (server, project root), started on first use */
export class LspManager {
  #clients = new Map<string, Promise<LspClient>>()

  key(spec: ServerSpec, root: string): string {
    return `${spec.id}\0${resolve(root)}`
  }
  running(spec: ServerSpec, root: string): boolean {
    return this.#clients.has(this.key(spec, root))
  }

  async get(spec: ServerSpec, root: string): Promise<LspClient> {
    const k = this.key(spec, root)
    const have = this.#clients.get(k)
    if (have) {
      const c = await have.catch(() => null)
      if (c && !c.dead) return c
      this.#clients.delete(k)
    }
    const cmd = findServer(spec)
    if (!cmd) throw new Error(`no ${spec.language} language server installed`)
    const c = new LspClient(spec, cmd, root)
    const p = c.ready().then(() => c)
    this.#clients.set(k, p)
    p.catch(() => this.#clients.delete(k))
    return p
  }

  clients(): Promise<LspClient[]> {
    return Promise.all([...this.#clients.values()].map((p) => p.catch(() => null))).then((cs) => cs.filter((c): c is LspClient => !!c && !c.dead))
  }

  async shutdown(): Promise<void> {
    const cs = await this.clients()
    this.#clients.clear()
    await Promise.all(cs.map((c) => c.shutdown()))
  }
}
