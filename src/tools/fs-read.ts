// `read` (research/03 §5.1): text with cat -n line numbers and a continuation footer,
// two-level directory listings, images, pdfs and notebooks.
import { createReadStream } from 'node:fs'
import { mkdir, open, readdir, readFile, readlink, stat } from 'node:fs/promises'
import { platform } from 'node:os'
import { extname, join } from 'node:path'
import type { ToolContext, ToolResult, ToolSpec } from '../types.ts'
import { displayPath } from './paths.ts'
import {
  canonicalPath,
  clipLine,
  decodeText,
  fail,
  humanSize,
  isCRLF,
  numbered,
  plural,
  runProcess,
  shortInputPath,
  shortSize,
  sniffKind,
  stripAnsi,
  suggestSimilar, credentialRead
} from './fs-util.ts'
import type { FsToolOptions } from './fs-util.ts'
import { NOISE_DIRS, gitIgnored, gitignoreFallback } from './fs-walk.ts'

export interface ReadInput {
  path: string
  offset?: number
  limit?: number
}

const DEFAULT_LIMIT = 2000
const BYTE_BUDGET = 60_000
/** above this, text is streamed instead of loaded (and not recorded in the ledger) */
const STREAM_THRESHOLD = 32 * 1024 * 1024
/** the api rejects base64 images over 5 MB, i.e. raw files over 3.75 MB */
const IMAGE_B64_LIMIT = 5 * 1024 * 1024
const IMAGE_RAW_LIMIT = Math.floor((IMAGE_B64_LIMIT * 3) / 4)
const IMAGE_MAX_DIM = 8000
/** a result stays in context for the rest of the session; keep pdfs well under the 32 MB request cap */
const PDF_RAW_LIMIT = 20 * 1024 * 1024
const PDF_MAX_PAGES = 100
const DIR_LEVEL1_CAP = 400
const DIR_LEVEL2_CAP = 30

export function readTool(opts: FsToolOptions): ToolSpec<ReadInput> {
  return {
    name: 'read',
    aliases: { file_path: 'path' },
    description:
      'Read a file or directory. Text comes back with line numbers (cat -n style: number, tab, line); a file longer than 2000 lines or 60 KB stops with a footer giving the offset to continue from. ' +
      'A directory lists two levels of its contents. Images and PDFs are shown to you visually; Jupyter notebooks render as cells with their text outputs. Binary files are refused (inspect those with bash). ' +
      'Prefer this over cat/head/sed for files you may edit: reads run in parallel and tell edit/write what you have seen.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workspace-relative or absolute path (~/ works).' },
        offset: { type: 'integer', minimum: 1, description: 'First line to show, 1-based (for a notebook: first cell). Default 1.' },
        limit: { type: 'integer', minimum: 1, description: 'Max lines (notebook: cells) to show. Default 2000.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    classify: (input, ctx) => credentialRead(input.path, ctx),
    summarize(input) {
      const p = shortInputPath(input.path)
      if (input.offset === undefined && input.limit === undefined) return `read ${p}`
      const from = input.offset ?? 1
      return input.limit ? `read ${p}:${from}-${from + input.limit - 1}` : `read ${p}:${from}-`
    },
    run: (input, ctx) => runRead(input, ctx, opts),
  }
}

async function runRead(input: ReadInput, ctx: ToolContext, opts: FsToolOptions): Promise<ToolResult> {
  if (!input.path.trim()) return fail('path is empty.', null, 'pass a file or directory path, e.g. path: "src/index.ts".')
  const abs = canonicalPath(ctx.root, input.path)
  const shown = displayPath(ctx.root, abs)
  let st
  try {
    st = await stat(abs)
  } catch (err) {
    return missingOrUnreadable(err as NodeJS.ErrnoException, abs, shown, ctx.root)
  }
  if (st.isDirectory()) return listDirectory(abs, shown, ctx, opts)
  if (!st.isFile()) return fail(`${shown} is not a regular file (it's a socket, fifo or device).`, null, 'read regular files only; use bash to inspect special files.')
  if (st.size === 0) {
    ctx.files.noteRead(abs, Buffer.alloc(0))
    return { content: `${shown}  (empty file, 0 bytes)` }
  }

  let head: Buffer
  try {
    const fh = await open(abs, 'r')
    try {
      const b = Buffer.alloc(Math.min(st.size, 8192))
      const { bytesRead } = await fh.read(b, 0, b.length, 0)
      head = b.subarray(0, bytesRead)
    } finally {
      await fh.close()
    }
  } catch (err) {
    return missingOrUnreadable(err as NodeJS.ErrnoException, abs, shown, ctx.root)
  }

  const image = sniffImage(head)
  if (image) return readImage(abs, shown, st.size, image, ctx, opts)
  if (head.subarray(0, 5).toString('latin1') === '%PDF-') return readPdf(abs, shown, st.size)

  if (st.size > STREAM_THRESHOLD) {
    if (decodeText(head) === null) return binaryError(shown, head, st.size)
    return readLargeText(abs, shown, st.size, input)
  }

  let buf: Buffer
  try {
    buf = await readFile(abs)
  } catch (err) {
    return missingOrUnreadable(err as NodeJS.ErrnoException, abs, shown, ctx.root)
  }
  const decoded = decodeText(buf)
  if (!decoded) return binaryError(shown, buf, st.size)

  if (extname(abs).toLowerCase() === '.ipynb') {
    const nb = renderNotebook(decoded.text, shown, input)
    if (nb) {
      if (!nb.isError) ctx.files.noteRead(abs, buf, { partial: nb.partial })
      return nb.result
    }
  }

  const lines = decoded.text.split('\n')
  if (decoded.text.endsWith('\n')) lines.pop()
  const total = lines.length
  const extras: string[] = []
  if (isCRLF(decoded.text)) extras.push('CRLF line endings')
  if (decoded.encoding !== 'utf8') extras.push(decoded.encoding === 'utf16le' ? 'UTF-16LE' : 'UTF-16BE')
  if (!decoded.valid) extras.push('not valid UTF-8; bad bytes shown as �')
  const page = renderLines(lines, total, input, shown, extras)
  if (page.isError) return page.result
  ctx.files.noteRead(abs, buf, { partial: page.partial })
  return page.result
}

/** cat -n page of `lines` with header and continuation footer */
function renderLines(
  lines: string[],
  total: number,
  input: ReadInput,
  shown: string,
  extras: string[],
  firstLineNo = 1,
): { result: ToolResult; partial: boolean; isError: boolean } {
  const offset = input.offset ?? 1
  const limit = input.limit ?? DEFAULT_LIMIT
  if (offset > total) {
    return {
      result: fail(`offset ${offset} is past the end of ${shown} (${plural(total, 'line')}).`, null, `use an offset from 1 to ${total}.`),
      partial: true,
      isError: true,
    }
  }
  const out: string[] = []
  let bytes = 0
  let clipped = false
  let last = offset - 1
  let budgetHit = false
  const want = Math.min(total, offset + limit - 1)
  for (let n = offset; n <= want; n++) {
    const raw = lines[n - firstLineNo] ?? ''
    const c = clipLine(raw.endsWith('\r') ? raw.slice(0, -1) : raw)
    const row = numbered(n, c.text)
    if (out.length > 0 && bytes + row.length + 1 > BYTE_BUDGET) {
      budgetHit = true
      break
    }
    out.push(row)
    bytes += row.length + 1
    clipped ||= c.clipped
    last = n
  }
  const header = `${shown}  (lines ${offset}-${last} of ${total}${extras.length ? ` · ${extras.join(' · ')}` : ''})`
  let text = `${header}\n${out.join('\n')}`
  if (last < total) {
    text += `\n[showing lines ${offset}-${last} of ${total}${budgetHit ? ' (60 KB output cap)' : ''} · continue: offset=${last + 1}]`
  }
  if (clipped) text += `\n[some lines were longer than 2,000 chars and are clipped; use bash (cut -c, jq, a formatter) to see them whole]`
  return { result: { content: text }, partial: offset > 1 || last < total || clipped, isError: false }
}

/** stream a huge text file: show the requested window and count the rest */
async function readLargeText(abs: string, shown: string, size: number, input: ReadInput): Promise<ToolResult> {
  const offset = input.offset ?? 1
  const limit = input.limit ?? DEFAULT_LIMIT
  const end = offset + limit - 1
  const picked: string[] = []
  let lineNo = 1
  let pending: Buffer[] = []
  let pendingBytes = 0
  let dropped = 0
  let bytes = 0
  let full = false
  let endedWithNewline = false
  /** one line in the window; `extra` = bytes of it that were dropped while streaming */
  const take = (buf: Buffer, extra: number) => {
    if (lineNo < offset || lineNo > end || full) return
    let s = buf.toString('utf8')
    if (!extra && s.endsWith('\r')) s = s.slice(0, -1)
    const over = Math.max(0, s.length - 2000) + extra
    const row = numbered(lineNo, over ? `${s.slice(0, 2000)}…[+${over.toLocaleString('en-US')} chars]` : s)
    if (picked.length && bytes + row.length > BYTE_BUDGET) full = true
    else {
      picked.push(row)
      bytes += row.length + 1
    }
  }
  await new Promise<void>((resolveP, reject) => {
    const stream = createReadStream(abs, { highWaterMark: 1 << 20 })
    stream.on('data', (chunk: string | Buffer) => {
      const b = chunk as Buffer
      let start = 0
      for (;;) {
        const nl = b.indexOf(10, start)
        if (nl === -1) break
        const want = lineNo >= offset && lineNo <= end && !full
        if (want) {
          pending.push(b.subarray(start, nl))
          take(Buffer.concat(pending), dropped)
        }
        pending = []
        pendingBytes = 0
        dropped = 0
        lineNo++
        start = nl + 1
      }
      const rest = b.subarray(start)
      if (b.length) endedWithNewline = b[b.length - 1] === 10
      if (rest.length && lineNo >= offset && lineNo <= end && !full) {
        if (pendingBytes < 16_384) {
          pending.push(Buffer.from(rest))
          pendingBytes += rest.length
        } else dropped += rest.length
      }
    })
    stream.on('end', () => {
      if (endedWithNewline) lineNo-- // a trailing newline doesn't start another line
      else take(Buffer.concat(pending), dropped)
      resolveP()
    })
    stream.on('error', reject)
  })
  const total = Math.max(1, lineNo)
  if (offset > total) return fail(`offset ${offset} is past the end of ${shown} (${plural(total, 'line')}).`, null, `use an offset from 1 to ${total}.`)
  const last = offset + picked.length - 1
  let text = `${shown}  (lines ${offset}-${last} of ${total} · large file, ${humanSize(size)})\n${picked.join('\n')}`
  if (last < total) text += `\n[showing lines ${offset}-${last} of ${total} · continue: offset=${last + 1}]`
  text += `\n[this file is too large for edit; change it with bash (sed, a script) if needed]`
  return { content: text }
}

function binaryError(shown: string, buf: Buffer, size: number): ToolResult {
  return fail(`${shown} is a binary file (${sniffKind(buf)}, ${humanSize(size)}).`, null, 'inspect it with bash instead (file, xxd | head, strings | head).')
}

function missingOrUnreadable(err: NodeJS.ErrnoException, abs: string, shown: string, root: string): ToolResult {
  if (err.code === 'ENOENT' || err.code === 'ENOTDIR') {
    // /memories/... is the memory tool's virtual store, not a real directory
    if (abs === '/memories' || abs.startsWith('/memories/')) {
      return fail(`${shown} is a memory path; it only exists inside the memory tool.`, null, `use memory with command "view" and path "${abs}" (or "create" to start the file).`)
    }
    const near = suggestSimilar(abs).map((p) => displayPath(root, p))
    return fail(`${shown} does not exist.`, near.length ? `Did you mean: ${near.join(', ')}` : null, near.length ? 'read that path, or glob for the file.' : 'check the path, or find the file with glob (e.g. pattern: "**/name*").')
  }
  if (err.code === 'EACCES' || err.code === 'EPERM') return fail(`permission denied reading ${shown}.`, null, 'check its permissions with bash (ls -l); tack runs as your user.')
  return fail(`couldn't read ${shown}: ${err.message}`, null, 'check the path with bash (ls -l).')
}

// ---------------------------------------------------------------- directories

interface DirEntry {
  name: string
  kind: 'dir' | 'file' | 'link' | 'other'
  size: number
  target?: string
}

async function entriesOf(abs: string): Promise<DirEntry[] | null> {
  let ents
  try {
    ents = await readdir(abs, { withFileTypes: true })
  } catch {
    return null
  }
  const out: DirEntry[] = []
  await Promise.all(
    ents.map(async (e) => {
      if (e.name === '.DS_Store') return
      const p = join(abs, e.name)
      if (e.isSymbolicLink()) {
        let target = ''
        try {
          target = await readlink(p)
        } catch {
          /* unreadable link */
        }
        out.push({ name: e.name, kind: 'link', size: 0, target })
      } else if (e.isDirectory()) out.push({ name: e.name, kind: 'dir', size: 0 })
      else if (e.isFile()) {
        let size = 0
        try {
          size = (await stat(p)).size
        } catch {
          /* raced */
        }
        out.push({ name: e.name, kind: 'file', size })
      } else out.push({ name: e.name, kind: 'other', size: 0 })
    }),
  )
  out.sort((a, b) => (a.kind === 'dir') !== (b.kind === 'dir') ? (a.kind === 'dir' ? -1 : 1) : a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
  return out
}

async function listDirectory(abs: string, shown: string, ctx: ToolContext, opts: FsToolOptions): Promise<ToolResult> {
  const top = await entriesOf(abs)
  if (!top) return fail(`couldn't list ${shown} (permission denied?).`, null, 'check it with bash (ls -la).')
  const visible = top.filter((e) => e.name !== '.git')
  if (!visible.length) return { content: `${shown}/  (empty directory)` }

  // second level, for directories that aren't noise
  const children = new Map<string, DirEntry[]>()
  await Promise.all(
    visible
      .filter((e) => e.kind === 'dir' && !NOISE_DIRS.has(e.name))
      .slice(0, DIR_LEVEL1_CAP)
      .map(async (e) => {
        const kids = await entriesOf(join(abs, e.name))
        if (kids) children.set(e.name, kids)
      }),
  )
  // what git ignores (inside a repo); noise dirs stay listed (collapsed) either way
  const rels: Array<{ rel: string; isDir: boolean }> = []
  for (const e of visible) {
    if (!NOISE_DIRS.has(e.name)) rels.push({ rel: e.name, isDir: e.kind === 'dir' })
    for (const k of children.get(e.name) ?? []) rels.push({ rel: `${e.name}/${k.name}`, isDir: k.kind === 'dir' })
  }
  const ignored =
    (await gitIgnored(abs, rels.map((r) => r.rel), opts, ctx.signal)) ?? gitignoreFallback(abs, rels)
  const isIgnored = (rel: string) => !!ignored?.has(rel)
  let hidden = 0

  const pathOf = (rel: string) => {
    const d = displayPath(ctx.root, join(abs, rel))
    return d
  }
  const row = (e: DirEntry, rel: string, note = '') => {
    const p = pathOf(rel)
    if (e.kind === 'dir') return `${'-'.padStart(6)}\t${p}/${note}`
    if (e.kind === 'link') return `${'->'.padStart(6)}\t${p} -> ${e.target || '?'}`
    if (e.kind === 'other') return `${'?'.padStart(6)}\t${p}`
    return `${shortSize(e.size).padStart(6)}\t${p}`
  }
  const lines: string[] = []
  let shownCount = 0
  for (const e of visible.slice(0, DIR_LEVEL1_CAP)) {
    if (!NOISE_DIRS.has(e.name) && isIgnored(e.name)) {
      hidden++
      continue
    }
    if (e.kind === 'dir' && NOISE_DIRS.has(e.name)) {
      let n = 0
      try {
        n = (await readdir(join(abs, e.name))).length
      } catch {
        /* unreadable */
      }
      lines.push(row(e, e.name, `  (${plural(n, 'entry', 'entries')}, not expanded)`))
      shownCount++
      continue
    }
    lines.push(row(e, e.name))
    shownCount++
    const kids = (children.get(e.name) ?? []).filter((k) => k.name !== '.git')
    let kidShown = 0
    let kidHidden = 0
    for (const k of kids) {
      if (isIgnored(`${e.name}/${k.name}`)) {
        kidHidden++
        continue
      }
      if (kidShown >= DIR_LEVEL2_CAP) continue
      lines.push(row(k, `${e.name}/${k.name}`))
      kidShown++
      shownCount++
    }
    hidden += kidHidden
    const more = kids.length - kidHidden - kidShown
    if (more > 0) lines.push(`${'…'.padStart(6)}\t${pathOf(e.name)}/ (+${plural(more, 'more entry', 'more entries')})`)
  }
  const bits = ['2 levels', plural(shownCount, 'entry', 'entries')]
  if (ignored && hidden) bits.push(`${hidden} .gitignored hidden`)
  let text = `${shown === '.' ? '.' : shown}/  (${bits.join(' · ')})\n${lines.join('\n')}`
  if (visible.length > DIR_LEVEL1_CAP) text += `\n[+${visible.length - DIR_LEVEL1_CAP} more top-level entries not shown · use glob or bash ls to page through them]`
  return { content: text }
}

// ---------------------------------------------------------------- images

type ImageMedia = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'

function sniffImage(b: Buffer): ImageMedia | null {
  if (b.length >= 8 && b.readUInt32BE(0) === 0x89504e47) return 'image/png'
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b.length >= 6 && (b.toString('latin1', 0, 6) === 'GIF87a' || b.toString('latin1', 0, 6) === 'GIF89a')) return 'image/gif'
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
  return null
}

/** pixel size from the header, without decoding */
export function imageSize(b: Buffer, type: ImageMedia): { w: number; h: number } | null {
  try {
    if (type === 'image/png') return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) }
    if (type === 'image/gif') return { w: b.readUInt16LE(6), h: b.readUInt16LE(8) }
    if (type === 'image/webp') {
      const chunk = b.toString('latin1', 12, 16)
      if (chunk === 'VP8 ') return { w: b.readUInt16LE(26) & 0x3fff, h: b.readUInt16LE(28) & 0x3fff }
      if (chunk === 'VP8L') {
        const bits = b.readUInt32LE(21)
        return { w: (bits & 0x3fff) + 1, h: ((bits >> 14) & 0x3fff) + 1 }
      }
      if (chunk === 'VP8X') return { w: b.readUIntLE(24, 3) + 1, h: b.readUIntLE(27, 3) + 1 }
      return null
    }
    // jpeg: walk markers to the first SOFn
    let i = 2
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) {
        i++
        continue
      }
      const marker = b[i + 1]
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        i += 2
        continue
      }
      const len = b.readUInt16BE(i + 2)
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { h: b.readUInt16BE(i + 5), w: b.readUInt16BE(i + 7) }
      }
      i += 2 + len
    }
  } catch {
    /* truncated header */
  }
  return null
}

const TYPE_NAME: Record<ImageMedia, string> = { 'image/png': 'PNG', 'image/jpeg': 'JPEG', 'image/gif': 'GIF', 'image/webp': 'WebP' }

async function readImage(abs: string, shown: string, size: number, type: ImageMedia, ctx: ToolContext, opts: FsToolOptions): Promise<ToolResult> {
  let buf: Buffer
  try {
    buf = await readFile(abs)
  } catch (err) {
    return missingOrUnreadable(err as NodeJS.ErrnoException, abs, shown, ctx.root)
  }
  const dims = imageSize(buf, type)
  const dimText = dims ? `${dims.w}×${dims.h} ` : ''
  const tooBig = buf.length > IMAGE_RAW_LIMIT || (dims !== null && (dims.w > IMAGE_MAX_DIM || dims.h > IMAGE_MAX_DIM))
  let header = `${shown} · ${dimText}${TYPE_NAME[type]} · ${humanSize(size)}`
  let media: ImageMedia = type
  if (tooBig) {
    const small = opts.imageTools === false ? null : await shrinkImage(abs, type, ctx)
    if (!small) {
      return fail(
        `${shown} is too large to view (${humanSize(size)}${dims ? `, ${dims.w}×${dims.h}` : ''}; the limit is ${humanSize(IMAGE_RAW_LIMIT)} and ${IMAGE_MAX_DIM} px per side).`,
        null,
        `make a smaller copy with bash (e.g. sips -Z 1568 "${abs}" --out /tmp/small.${type === 'image/png' ? 'png' : 'jpg'}, or magick "${abs}" -resize 1568x1568 /tmp/small.png) and read that.`,
      )
    }
    buf = small.buf
    media = small.media
    const sd = imageSize(buf, media)
    header += ` · downscaled to ${sd ? `${sd.w}×${sd.h}` : 'fit'} for viewing`
  }
  return {
    content: [
      { type: 'text', text: header },
      { type: 'image', source: { type: 'base64', media_type: media, data: buf.toString('base64') } },
    ],
  }
}

/** shrink with sips (macOS) or imagemagick into the scratch dir. null when neither works */
async function shrinkImage(abs: string, type: ImageMedia, ctx: ToolContext): Promise<{ buf: Buffer; media: ImageMedia } | null> {
  const ext = type === 'image/png' || type === 'image/gif' ? 'png' : 'jpg'
  const media: ImageMedia = ext === 'png' ? 'image/png' : 'image/jpeg'
  try {
    await mkdir(ctx.scratchDir, { recursive: true })
  } catch {
    return null
  }
  const out = join(ctx.scratchDir, `read-${ctx.toolUseId.slice(-8) || 'img'}.${ext}`)
  const attempts: Array<[string, string[]]> = []
  if (platform() === 'darwin') attempts.push(['sips', ['-Z', '1568', '-s', 'format', ext === 'png' ? 'png' : 'jpeg', abs, '--out', out]])
  attempts.push(['magick', [`${abs}[0]`, '-resize', '1568x1568>', out]], ['convert', [`${abs}[0]`, '-resize', '1568x1568>', out]])
  for (const [cmd, args] of attempts) {
    const r = await runProcess(cmd, args, { signal: ctx.signal, timeoutMs: 30_000 })
    if (r.missing || r.code !== 0) continue
    try {
      const buf = await readFile(out)
      if (buf.length <= IMAGE_RAW_LIMIT && sniffImage(buf) === media) return { buf, media }
    } catch {
      /* try the next tool */
    }
  }
  return null
}

// ---------------------------------------------------------------- pdf

async function readPdf(abs: string, shown: string, size: number): Promise<ToolResult> {
  if (size > PDF_RAW_LIMIT) {
    return fail(`${shown} is too large to attach (${humanSize(size)}; the limit is ${humanSize(PDF_RAW_LIMIT)}).`, null, `extract what you need with bash, e.g. pdftotext -f 1 -l 20 "${abs}" - | head -400.`)
  }
  const buf = await readFile(abs)
  const pages = (buf.toString('latin1').match(/\/Type\s*\/Page(?![a-zA-Z])/g) ?? []).length
  if (pages > PDF_MAX_PAGES) {
    return fail(`${shown} has about ${pages} pages; at most ${PDF_MAX_PAGES} can be attached at once.`, null, `extract the pages you need with bash, e.g. pdftotext -f 1 -l 20 "${abs}" - , or split it (qpdf --pages "${abs}" 1-20 -- /tmp/part.pdf) and read the part.`)
  }
  return {
    content: [
      { type: 'text', text: `${shown} · PDF · ${pages ? plural(pages, 'page') : 'page count unknown'} · ${humanSize(size)}` },
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: buf.toString('base64') } },
    ],
  }
}

// ---------------------------------------------------------------- notebooks

interface NbCell {
  cell_type?: string
  source?: string | string[]
  outputs?: Array<{ output_type?: string; text?: string | string[]; data?: Record<string, unknown>; ename?: string; evalue?: string; traceback?: string[] }>
}

const OUTPUT_LINE_CAP = 40
const OUTPUT_CHAR_CAP = 4000

function joinSrc(s: unknown): string {
  return Array.isArray(s) ? s.join('') : typeof s === 'string' ? s : ''
}

function clipOutput(text: string): string {
  let t = stripAnsi(text).replace(/\s+$/, '')
  const lines = t.split('\n')
  let note = ''
  if (lines.length > OUTPUT_LINE_CAP) {
    t = lines.slice(0, OUTPUT_LINE_CAP).join('\n')
    note = `\n[… ${lines.length - OUTPUT_LINE_CAP} more output lines omitted]`
  }
  if (t.length > OUTPUT_CHAR_CAP) {
    note = `\n[… ${(t.length - OUTPUT_CHAR_CAP).toLocaleString('en-US')} more output chars omitted]`
    t = t.slice(0, OUTPUT_CHAR_CAP)
  }
  return t + note
}

function renderNotebook(text: string, shown: string, input: ReadInput): { result: ToolResult; partial: boolean; isError: boolean } | null {
  let nb: { cells?: NbCell[]; metadata?: { kernelspec?: { language?: string }; language_info?: { name?: string } } }
  try {
    nb = JSON.parse(text)
  } catch {
    return null // not json: show it as text
  }
  if (!nb || !Array.isArray(nb.cells)) return null
  const cells = nb.cells
  const total = cells.length
  const lang = nb.metadata?.language_info?.name ?? nb.metadata?.kernelspec?.language
  const head = `${shown}  (jupyter notebook · ${plural(total, 'cell')}${lang ? ` · ${lang}` : ''})`
  if (total === 0) return { result: { content: `${head}\n(no cells)` }, partial: false, isError: false }
  const offset = input.offset ?? 1
  const limit = input.limit ?? DEFAULT_LIMIT
  if (offset > total) {
    return { result: fail(`offset ${offset} is past the last cell of ${shown} (${plural(total, 'cell')}).`, null, `use an offset from 1 to ${total} (for notebooks offset counts cells).`), partial: true, isError: true }
  }
  const parts: string[] = []
  let bytes = 0
  let last = offset - 1
  for (let i = offset; i <= Math.min(total, offset + limit - 1); i++) {
    const cell = cells[i - 1]
    const kind = cell.cell_type ?? 'unknown'
    const block: string[] = [`── cell ${i} [${kind}] ──`]
    const src = joinSrc(cell.source)
    const srcLines = src === '' ? [] : src.replace(/\n$/, '').split('\n')
    srcLines.forEach((l, j) => block.push(numbered(j + 1, clipLine(l).text)))
    if (!srcLines.length) block.push('(empty)')
    for (const o of cell.outputs ?? []) {
      let body = ''
      if (o.output_type === 'stream') body = joinSrc(o.text)
      else if (o.output_type === 'error') body = `${o.ename ?? 'Error'}: ${o.evalue ?? ''}\n${(o.traceback ?? []).join('\n')}`
      else if (o.data) {
        const plain = o.data['text/plain']
        const others = Object.keys(o.data).filter((k) => k !== 'text/plain')
        if (plain !== undefined) body = joinSrc(plain)
        const binary = others.filter((k) => k.startsWith('image/') || k === 'application/pdf')
        if (binary.length) body += `${body ? '\n' : ''}[${binary.join(', ')} output not shown]`
        else if (!body && others.length) body = `[${others.join(', ')} output not shown]`
      }
      if (body.trim()) block.push('── output ──', clipOutput(body))
    }
    const chunk = block.join('\n')
    if (parts.length && bytes + chunk.length > BYTE_BUDGET) break
    parts.push(chunk)
    bytes += chunk.length + 1
    last = i
  }
  let out = `${head}\n${parts.join('\n')}`
  if (last < total) out += `\n[showing cells ${offset}-${last} of ${total} · continue: offset=${last + 1}]`
  out += `\n[line numbers restart in each cell; to change the notebook, edit its .ipynb json]`
  return { result: { content: out }, partial: offset > 1 || last < total, isError: false }
}
