// the anthropic-defined memory tool (memory_20250818), backed by two real directories.
// the model knows the schema already; we only implement the six commands against a
// virtual /memories root:
//   /memories/user/**    -> dirs.user     (about this user, every project)
//   /memories/project/** -> dirs.project  (about this workspace)
// output strings mirror the sdk's reference backend (@anthropic-ai/sdk tools/memory/node)
// so results stay in distribution; errors are `Error: <the sdk's message>` + a Next line.
import { randomUUID } from 'node:crypto'
import type { Stats } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import type { Classification, ToolResult, ToolSpec } from '../types.ts'

const ROOT = '/memories'
const STORES = ['user', 'project'] as const
type Store = (typeof STORES)[number]

/** per-file cap, matching the model's own truncation of views over ~16k chars */
export const MEMORY_FILE_CAP = 16 * 1024
const MAX_LINES = 999999
const NUM_WIDTH = String(MAX_LINES).length
const FILE_MODE = 0o600
const DIR_MODE = 0o700

type Command =
  | { command: 'view'; path: string; view_range?: number[] }
  | { command: 'create'; path: string; file_text: string }
  | { command: 'str_replace'; path: string; old_str: string; new_str: string }
  | { command: 'insert'; path: string; insert_line: number; insert_text: string }
  | { command: 'delete'; path: string }
  | { command: 'rename'; old_path: string; new_path: string }

/** a failure the model should see: `Error: <message>` then `Next: <next>` */
class MemoryError extends Error {
  next: string
  constructor(message: string, next: string) {
    super(message)
    this.next = next
  }
}

const NEXT_VIEW = 'call view on /memories to see what exists, then retry with an exact path.'

// ---------------------------------------------------------------- secrets

const SECRET_PATTERNS: RegExp[] = [
  /sk-ant-[A-Za-z0-9_-]{16,}/,
  /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/,
  /\bgithub_pat_[A-Za-z0-9_]{30,}/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/, // stripe secret / restricted keys
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/, // jwt
  /\bnpm_[A-Za-z0-9]{36}\b/,
  /\bpypi-[A-Za-z0-9_-]{50,}/,
  /\bhf_[A-Za-z]{30,}\b/,
  /\bglpat-[A-Za-z0-9_-]{20,}/,
  /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/, // sendgrid
  /\bdop_v1_[a-f0-9]{64}\b/,
  /\bxapp-\d-[A-Za-z0-9-]{10,}/,
  /hooks\.slack\.com\/services\/T[A-Za-z0-9]+\/B[A-Za-z0-9]+\/[A-Za-z0-9]{16,}/,
  /discord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]{30,}/,
  /\b\d{8,10}:AA[A-Za-z0-9_-]{33}\b/, // telegram bot token
  /\b[MN][A-Za-z0-9_-]{23,25}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}\b/, // discord bot token
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:(?![^\s/@]*\$\{)[^\s/@]{6,}@[^\s/]+/i, // credentials inside a url
]
const ASSIGNMENT = /(?:token|key|secret|passw(?:or)?d|pwd|credential)s?["']?\s*[:=]\s*["'`]?([^\s"'`,;]{16,})/gi

function entropy(s: string): number {
  const counts = new Map<string, number>()
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1)
  let h = 0
  for (const n of counts.values()) {
    const p = n / s.length
    h -= p * Math.log2(p)
  }
  return h
}

/** true when text looks like it carries a credential. tuned to miss prose like "key = use the keychain" */
export function looksLikeSecret(text: string): boolean {
  if (SECRET_PATTERNS.some((re) => re.test(text))) return true
  for (const m of text.matchAll(ASSIGNMENT)) {
    const v = m[1]
    if (v.includes('://') || /^[/~.$]/.test(v)) continue // urls, paths, env references
    const classes = [/[a-z]/, /[A-Z]/, /[0-9]/].filter((re) => re.test(v)).length
    if (classes >= 2 && /[0-9]/.test(v) && entropy(v) >= 3.5) return true
  }
  return false
}

// ---------------------------------------------------------------- paths

interface Resolved {
  /** normalized virtual path, e.g. /memories/user/prefs.md (no trailing slash) */
  vpath: string
  /** null for the virtual root itself */
  store: Store | null
  /** absolute on-disk path (null for the virtual root) */
  abs: string | null
  /** the store's directory (null for the virtual root) */
  storeDir: string | null
}

async function realpathOrSelf(p: string): Promise<string> {
  try {
    return await fs.realpath(p)
  } catch {
    return path.resolve(p)
  }
}

/** walk up to the deepest existing ancestor and make sure symlinks don't lead out of the store */
async function checkSymlinks(abs: string, storeDir: string, vpath: string): Promise<void> {
  const realRoot = await realpathOrSelf(storeDir)
  let current = abs
  for (;;) {
    try {
      const real = await fs.realpath(current)
      if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
        throw new MemoryError('Path would escape /memories directory via symlink', `${vpath} points outside memory; use a different path.`)
      }
      return
    } catch (err) {
      if (err instanceof MemoryError) throw err
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      const parent = path.dirname(current)
      if (parent === current || current === storeDir) return
      current = parent
    }
  }
}

async function resolveMemoryPath(raw: unknown, dirs: { user: string; project: string }): Promise<Resolved> {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new MemoryError('a path is required', 'pass a path under /memories/user/ or /memories/project/.')
  }
  const p = raw.trim()
  if (p.includes('\0')) throw new MemoryError(`Path ${JSON.stringify(p)} contains a NUL byte`, 'use a plain path under /memories.')
  if (p !== ROOT && !p.startsWith(ROOT + '/')) {
    throw new MemoryError(`Path must start with /memories, got: ${p}`, 'use /memories/user/<file> for things about this user, /memories/project/<file> for this workspace.')
  }
  const segments = p.split('/').filter((s) => s !== '' && s !== '.')
  if (segments.includes('..')) {
    throw new MemoryError(`Path ${p} would escape /memories directory`, 'use a direct path without ".." segments.')
  }
  // segments[0] === 'memories'
  const vpath = '/' + segments.join('/')
  if (segments.length === 1) return { vpath, store: null, abs: null, storeDir: null }
  const store = segments[1] as Store
  if (!STORES.includes(store)) {
    throw new MemoryError(
      `Path ${vpath} is outside the memory stores (/memories/user and /memories/project)`,
      `use /memories/user/${segments.slice(1).join('/')} (about this user, every project) or /memories/project/${segments.slice(1).join('/')} (about this workspace).`,
    )
  }
  const storeDir = path.resolve(dirs[store])
  const abs = path.resolve(storeDir, ...segments.slice(2))
  if (abs !== storeDir && !abs.startsWith(storeDir + path.sep)) {
    throw new MemoryError(`Path ${p} would escape /memories directory`, 'use a direct path under /memories/user/ or /memories/project/.')
  }
  await checkSymlinks(abs, storeDir, vpath)
  return { vpath, store, abs, storeDir }
}

// ---------------------------------------------------------------- fs helpers

function formatFileSize(bytes: number): string {
  if (bytes === 0) return '0B'
  const k = 1024
  const sizes = ['B', 'K', 'M', 'G']
  const i = Math.min(sizes.length - 1, Math.floor(Math.log(bytes) / Math.log(k)))
  const size = bytes / Math.pow(k, i)
  return (size % 1 === 0 ? size.toString() : size.toFixed(1)) + sizes[i]
}

const numbered = (line: string, n: number) => `${String(n).padStart(NUM_WIDTH, ' ')}\t${line}`

async function statOrNull(p: string): Promise<Stats | null> {
  try {
    return await fs.stat(p)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

async function atomicWrite(target: string, content: string): Promise<void> {
  const tmp = path.join(path.dirname(target), `.tmp-${process.pid}-${randomUUID()}`)
  let handle: fs.FileHandle | undefined
  try {
    handle = await fs.open(tmp, 'wx', FILE_MODE)
    await handle.writeFile(content, 'utf8')
    await handle.sync()
    await handle.close()
    handle = undefined
    await fs.rename(tmp, target)
  } catch (err) {
    await handle?.close().catch(() => {})
    await fs.unlink(tmp).catch(() => {})
    throw err
  }
}

async function readExistingFile(r: Resolved): Promise<string> {
  const st = await statOrNull(r.abs!)
  if (!st) throw new MemoryError(`The path ${r.vpath} does not exist. Please provide a valid path.`, NEXT_VIEW)
  if (!st.isFile()) throw new MemoryError(`The path ${r.vpath} is not a file.`, `view ${r.vpath} to see its contents, then target a file inside it.`)
  return fs.readFile(r.abs!, 'utf8')
}

function guardContent(vpath: string, text: string, finalContent: string): void {
  if (looksLikeSecret(text)) {
    throw new MemoryError(
      'this looks like a secret (an API key, token, password or private key); memory must not hold secrets.',
      'leave the value out (note where it lives instead, e.g. "the key is in the keychain under X") and call memory again.',
    )
  }
  const bytes = Buffer.byteLength(finalContent, 'utf8')
  if (bytes > MEMORY_FILE_CAP) {
    throw new MemoryError(
      `${vpath} would be ${bytes.toLocaleString('en-US')} bytes; memory files are capped at 16 KB (${MEMORY_FILE_CAP.toLocaleString('en-US')} bytes).`,
      'keep memory short: trim what is there, or split it by topic into separate files.',
    )
  }
}

/** every occurrence of needle in hay, as character offsets */
function occurrences(hay: string, needle: string): number[] {
  const out: number[] = []
  for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + needle.length)) out.push(i)
  return out
}

const lineOf = (text: string, offset: number) => text.slice(0, offset).split('\n').length

// ---------------------------------------------------------------- commands

async function listDir(dir: string, vbase: string, depth: number, out: string[], realRoot: string): Promise<void> {
  if (depth > 2) return
  let entries: string[]
  try {
    entries = await fs.readdir(dir)
  } catch {
    return
  }
  for (const name of entries.sort()) {
    if (name.startsWith('.') || name === 'node_modules') continue
    const full = path.join(dir, name)
    let st: Stats
    try {
      const real = await fs.realpath(full)
      if (real !== realRoot && !real.startsWith(realRoot + path.sep)) continue // symlink out of the store
      st = await fs.stat(full)
    } catch {
      continue
    }
    const vp = `${vbase}/${name}`
    if (st.isDirectory()) {
      out.push(`${formatFileSize(st.size)}\t${vp}/`)
      if (depth < 2) await listDir(full, vp, depth + 1, out, realRoot)
    } else if (st.isFile()) {
      out.push(`${formatFileSize(st.size)}\t${vp}`)
    }
  }
}

const viewHeader = (vpath: string) => `Here're the files and directories up to 2 levels deep in ${vpath}, excluding hidden items and node_modules:`

async function view(c: Extract<Command, { command: 'view' }>, dirs: { user: string; project: string }): Promise<string> {
  const r = await resolveMemoryPath(c.path, dirs)
  if (r.store === null) {
    // the virtual root: both stores, two levels deep (stores at level 1, their contents at level 2)
    const lines: string[] = []
    let total = 0
    for (const store of STORES) {
      await fs.mkdir(dirs[store], { recursive: true, mode: DIR_MODE })
      const st = await fs.stat(dirs[store])
      total += st.size
      lines.push(`${formatFileSize(st.size)}\t${ROOT}/${store}/`)
      const inner: string[] = []
      await listDir(dirs[store], `${ROOT}/${store}`, 2, inner, await realpathOrSelf(dirs[store]))
      lines.push(...inner)
    }
    return `${viewHeader(ROOT)}\n${[`${formatFileSize(total)}\t${ROOT}`, ...lines].join('\n')}`
  }
  if (r.abs === r.storeDir) await fs.mkdir(r.abs!, { recursive: true, mode: DIR_MODE })
  const st = await statOrNull(r.abs!)
  if (!st) throw new MemoryError(`The path ${r.vpath} does not exist. Please provide a valid path.`, NEXT_VIEW)
  if (st.isDirectory()) {
    const items: string[] = []
    await listDir(r.abs!, r.vpath, 1, items, await realpathOrSelf(r.storeDir!))
    return `${viewHeader(r.vpath)}\n${[`${formatFileSize(st.size)}\t${r.vpath}`, ...items].join('\n')}`
  }
  if (!st.isFile()) throw new MemoryError(`Unsupported file type for ${r.vpath}`, NEXT_VIEW)
  const content = await fs.readFile(r.abs!, 'utf8')
  const lines = content.split('\n')
  if (lines.length > MAX_LINES) {
    throw new MemoryError(`File ${r.vpath} has too many lines (${lines.length}). Maximum is ${MAX_LINES.toLocaleString('en-US')} lines.`, 'view a smaller range with view_range.')
  }
  let shown = lines
  let start = 1
  if (c.view_range !== undefined) {
    const vr = c.view_range
    if (!Array.isArray(vr) || vr.length !== 2 || !vr.every((n) => Number.isInteger(n))) {
      throw new MemoryError(`Invalid \`view_range\` parameter: ${JSON.stringify(vr)}. It should be [start_line, end_line], with end_line -1 for the end of the file`, 'pass two integers, e.g. [1, 40].')
    }
    const s = Math.max(1, vr[0]) - 1
    const e = vr[1] === -1 ? lines.length : vr[1]
    shown = lines.slice(s, e)
    start = s + 1
  }
  return `Here's the content of ${r.vpath} with line numbers:\n${shown.map((l, i) => numbered(l, i + start)).join('\n')}`
}

async function create(c: Extract<Command, { command: 'create' }>, dirs: { user: string; project: string }): Promise<string> {
  const r = await resolveMemoryPath(c.path, dirs)
  if (r.store === null || r.abs === r.storeDir) {
    throw new MemoryError(`The path ${r.vpath} is a directory, not a file`, 'create a file inside it, e.g. /memories/project/notes.md.')
  }
  if (typeof c.file_text !== 'string') throw new MemoryError('create needs file_text', 'pass the full file contents as file_text.')
  const existing = await statOrNull(r.abs!)
  if (existing) {
    // idempotent: re-creating with identical content is a no-op, not an error
    if (existing.isFile() && (await fs.readFile(r.abs!, 'utf8')) === c.file_text) {
      return `File ${r.vpath} already exists with exactly this content; nothing changed.`
    }
    throw new MemoryError(`File ${r.vpath} already exists`, `edit it with str_replace or insert, or delete ${r.vpath} first if you mean to replace it.`)
  }
  guardContent(r.vpath, c.file_text, c.file_text)
  await fs.mkdir(path.dirname(r.abs!), { recursive: true, mode: DIR_MODE })
  let handle: fs.FileHandle | undefined
  try {
    handle = await fs.open(r.abs!, 'wx', FILE_MODE)
    await handle.writeFile(c.file_text, 'utf8')
    await handle.sync()
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new MemoryError(`File ${r.vpath} already exists`, `edit it with str_replace or insert instead.`)
    throw err
  } finally {
    await handle?.close().catch(() => {})
  }
  return `File created successfully at: ${r.vpath}`
}

async function strReplace(c: Extract<Command, { command: 'str_replace' }>, dirs: { user: string; project: string }): Promise<string> {
  const r = await resolveMemoryPath(c.path, dirs)
  if (r.store === null) throw new MemoryError(`The path ${r.vpath} is not a file.`, NEXT_VIEW)
  if (typeof c.old_str !== 'string' || c.old_str === '') throw new MemoryError('str_replace needs a non-empty old_str', `view ${r.vpath} and copy the exact text to replace.`)
  const newStr = typeof c.new_str === 'string' ? c.new_str : ''
  const content = await readExistingFile(r)
  const hits = occurrences(content, c.old_str)
  if (hits.length === 0) {
    throw new MemoryError(`No replacement was performed, old_str \`${c.old_str}\` did not appear verbatim in ${r.vpath}.`, `view ${r.vpath} and copy the text exactly, including whitespace.`)
  }
  if (hits.length > 1) {
    const lines = [...new Set(hits.map((h) => lineOf(content, h)))]
    throw new MemoryError(
      `No replacement was performed. Multiple occurrences of old_str \`${c.old_str}\` in lines: ${lines.join(', ')}. Please ensure it is unique`,
      'include more surrounding text in old_str so it matches exactly once.',
    )
  }
  const at = hits[0]
  const updated = content.slice(0, at) + newStr + content.slice(at + c.old_str.length)
  guardContent(r.vpath, newStr, updated)
  await atomicWrite(r.abs!, updated)
  const newLines = updated.split('\n')
  const first = lineOf(updated, at) - 1
  const last = first + newStr.split('\n').length - 1
  const from = Math.max(0, first - 2)
  const to = Math.min(newLines.length, last + 3)
  const snippet = newLines.slice(from, to).map((l, i) => numbered(l, from + i + 1))
  return `The memory file has been edited. Here is the snippet showing the change (with line numbers):\n${snippet.join('\n')}`
}

async function insert(c: Extract<Command, { command: 'insert' }>, dirs: { user: string; project: string }): Promise<string> {
  const r = await resolveMemoryPath(c.path, dirs)
  if (r.store === null) throw new MemoryError(`The path ${r.vpath} is not a file.`, NEXT_VIEW)
  if (typeof c.insert_text !== 'string') throw new MemoryError('insert needs insert_text', 'pass the text to insert as insert_text.')
  const content = await readExistingFile(r)
  const lines = content.split('\n')
  const n = c.insert_line
  if (!Number.isInteger(n) || n < 0 || n > lines.length) {
    throw new MemoryError(
      `Invalid \`insert_line\` parameter: ${n}. It should be within the range of lines of the file: [0, ${lines.length}]`,
      `use 0 to insert at the top or ${lines.length} to append.`,
    )
  }
  lines.splice(n, 0, c.insert_text.replace(/\n$/, ''))
  const updated = lines.join('\n')
  guardContent(r.vpath, c.insert_text, updated)
  await atomicWrite(r.abs!, updated)
  return `The file ${r.vpath} has been edited.`
}

async function remove(c: Extract<Command, { command: 'delete' }>, dirs: { user: string; project: string }): Promise<string> {
  const r = await resolveMemoryPath(c.path, dirs)
  if (r.store === null) throw new MemoryError('Cannot delete the /memories directory itself', 'delete individual files or folders inside /memories/user/ or /memories/project/.')
  if (r.abs === r.storeDir) throw new MemoryError(`Cannot delete the ${r.vpath} directory itself`, `delete individual files or folders inside ${r.vpath}/.`)
  try {
    await fs.lstat(r.abs!)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new MemoryError(`The path ${r.vpath} does not exist`, `nothing to delete. ${NEXT_VIEW}`)
    throw err
  }
  await fs.rm(r.abs!, { recursive: true, force: false })
  return `Successfully deleted ${r.vpath}`
}

async function rename(c: Extract<Command, { command: 'rename' }>, dirs: { user: string; project: string }): Promise<string> {
  const from = await resolveMemoryPath(c.old_path, dirs)
  const to = await resolveMemoryPath(c.new_path, dirs)
  if (from.store === null) throw new MemoryError('Cannot rename the /memories directory itself', 'rename individual files or folders instead.')
  if (from.abs === from.storeDir) throw new MemoryError(`Cannot rename the ${from.vpath} directory itself`, `rename individual files or folders inside ${from.vpath}/.`)
  if (to.store === null || to.abs === to.storeDir) throw new MemoryError(`The destination ${to.vpath} already exists`, 'pick a new file or folder name inside /memories/user/ or /memories/project/.')
  if (!(await statOrNull(from.abs!))) throw new MemoryError(`The path ${from.vpath} does not exist`, NEXT_VIEW)
  if (await statOrNull(to.abs!)) throw new MemoryError(`The destination ${to.vpath} already exists`, `pick another name, or delete ${to.vpath} first if it's stale.`)
  await fs.mkdir(path.dirname(to.abs!), { recursive: true, mode: DIR_MODE })
  try {
    await fs.rename(from.abs!, to.abs!)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT') throw new MemoryError(`The path ${from.vpath} does not exist`, NEXT_VIEW)
    if (code !== 'EXDEV') throw err
    // the two stores can live on different filesystems
    await fs.cp(from.abs!, to.abs!, { recursive: true, errorOnExist: true, force: false })
    await fs.rm(from.abs!, { recursive: true, force: true })
  }
  return `Successfully renamed ${from.vpath} to ${to.vpath}`
}

// ---------------------------------------------------------------- the tool

const COMMANDS = ['view', 'create', 'str_replace', 'insert', 'delete', 'rename'] as const

export function memoryTool(dirs: { user: string; project: string }): ToolSpec<Command> {
  return {
    name: 'memory',
    description:
      'Long-term memory that outlives this session: a small file store under /memories. /memories/user/ holds what you know about this user across every project; /memories/project/ holds what you know about this workspace. Commands: view, create, str_replace, insert, delete, rename. Files are capped at 16 KB and must never contain secrets.',
    // the wire definition is anthropic's; this schema only gates local validation
    definition: { type: 'memory_20250818', name: 'memory' },
    input_schema: {
      type: 'object',
      properties: {
        command: { type: 'string', enum: [...COMMANDS] },
        path: { type: 'string' },
        view_range: { type: 'array', items: { type: 'integer' } },
        file_text: { type: 'string' },
        old_str: { type: 'string' },
        new_str: { type: 'string' },
        insert_line: { type: 'integer' },
        insert_text: { type: 'string' },
        old_path: { type: 'string' },
        new_path: { type: 'string' },
      },
      required: ['command'],
    },
    classify(input): Classification {
      if (input.command === 'view') return { effect: 'read' }
      return { effect: 'local', reason: 'updates long-term memory' }
    },
    summarize(input) {
      if (input.command === 'rename') return `memory rename ${input.old_path} → ${input.new_path}`
      return `memory ${input.command} ${(input as { path?: string }).path ?? ''}`.trim()
    },
    async run(input): Promise<ToolResult> {
      try {
        let out: string
        switch (input.command) {
          case 'view':
            out = await view(input, dirs)
            break
          case 'create':
            out = await create(input, dirs)
            break
          case 'str_replace':
            out = await strReplace(input, dirs)
            break
          case 'insert':
            out = await insert(input, dirs)
            break
          case 'delete':
            out = await remove(input, dirs)
            break
          case 'rename':
            out = await rename(input, dirs)
            break
          default:
            throw new MemoryError(`Unknown command ${JSON.stringify((input as { command: unknown }).command)}`, `use one of: ${COMMANDS.join(', ')}.`)
        }
        return { content: out }
      } catch (err) {
        if (err instanceof MemoryError) return { isError: true, content: `Error: ${err.message}\nNext: ${err.next}` }
        const e = err as NodeJS.ErrnoException
        return { isError: true, content: `Error: memory ${input.command} failed: ${e.code ? `${e.code}: ` : ''}${e.message}\nNext: ${NEXT_VIEW}` }
      }
    },
  }
}
