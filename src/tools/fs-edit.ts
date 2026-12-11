// `edit` and `write` (research/03 §5.4, §5.5): exact string replacement with a short,
// self-reporting normalization ladder, all-or-nothing multi-edits, staleness checks
// instead of read-before-edit gates, and a clobber guard on whole-file writes.
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, relative, sep } from 'node:path'
import type { Checkpointer, Classification, ToolContext, ToolResult, ToolSpec } from '../types.ts'
import { FileLedgerImpl } from './fs-ledger.ts'
import { displayPath, isInside } from './paths.ts'
import { unifiedDiff } from './fs-diff.ts'
import type { ChangedRegion } from './fs-diff.ts'
import {
  canonicalPath,
  clipLine,
  countLines,
  decodeText,
  encodeText,
  fail,
  humanSize,
  isCRLF,
  numbered,
  plural,
  shortInputPath,
  sniffKind,
  splitLines,
  suggestSimilar,
} from './fs-util.ts'

export interface EditItem {
  old_string: string
  new_string: string
  replace_all?: boolean
}

export interface EditInput {
  path: string
  edits?: EditItem[]
  old_string?: string
  new_string?: string
  replace_all?: boolean
}

export interface WriteInput {
  path: string
  content: string
}

const EDIT_SIZE_LIMIT = 20 * 1024 * 1024
const SNIPPET_CONTEXT = 4
const SNIPPET_TOTAL_CAP = 120
const SNIPPET_REGION_CAP = 60

/**
 * `local` means a checkpoint can undo it, so a write only counts as local when the snapshot
 * would actually hold the file: not outside the workspace, not in .git (hooks run on the next
 * commit), not in tack's own data, not gitignored (.env, node_modules/) or too big to snapshot
 */
async function classifyWrite(path: string, ctx: ToolContext): Promise<Classification> {
  const abs = canonicalPath(ctx.root, path)
  const shown = displayPath(ctx.root, abs)
  // the session scratch dir is the agent's own space (named in its environment block)
  const scratch = ctx.scratchDir ? canonicalPath(ctx.root, ctx.scratchDir) : null
  if (scratch && isInside(scratch, abs)) return { effect: 'local', paths: [abs] }
  if (!isInside(ctx.root, abs)) return { effect: 'process', reason: `writes ${shown}, outside the workspace (not covered by undo)`, paths: [abs] }
  if (relative(ctx.root, abs).split(sep).some((seg) => seg.toLowerCase() === '.git')) {
    return { effect: 'process', reason: `writes ${shown}, inside .git: hooks and config there run later and aren't covered by undo`, paths: [abs] }
  }
  const dataDir = ctx.config?.dataDir ? canonicalPath(ctx.root, ctx.config.dataDir) : null
  if (dataDir && isInside(dataDir, abs)) return { effect: 'process', reason: `writes ${shown}, inside tack's own data (sessions, checkpoints, memory)`, paths: [abs] }
  const cp = ctx.checkpoints as Checkpointer & { uncovered?: (paths: string[]) => Promise<Array<{ path: string; why: string }>> }
  if (cp?.available && typeof cp.uncovered === 'function') {
    const gaps = await cp.uncovered([abs]).catch(() => [])
    if (gaps.length) return { effect: 'process', reason: `writes ${shown}, which undo can't restore: ${gaps[0].why}`, paths: [abs] }
  }
  return { effect: 'local', paths: [abs] }
}

/**
 * what each call was classified as. every call in a round is classified before any of them runs,
 * so an earlier call (`ln -s ~/.ssh link`, a .gitignore edit) can change where a later write lands
 * after it was approved as `local`. run() checks again and refuses if the answer got worse
 */
const approvedAs = new WeakMap<object, Classification>()

async function classifyAndRemember(input: { path: string }, ctx: ToolContext): Promise<Classification> {
  const c = await classifyWrite(input.path, ctx)
  if (input && typeof input === 'object') approvedAs.set(input, c)
  return c
}

async function stillLocal(input: { path: string }, ctx: ToolContext): Promise<ToolResult | null> {
  const before = input && typeof input === 'object' ? approvedAs.get(input) : undefined
  if (before?.effect !== 'local') return null
  const now = await classifyWrite(input.path, ctx)
  if (now.effect === 'local') return null
  return fail(
    `${displayPath(ctx.root, canonicalPath(ctx.root, input.path))} changed after this call was checked: it ${now.reason?.replace(/^writes \S+, /, '') ?? 'is no longer covered by undo'}. nothing was written.`,
    null,
    'call it again on its own so it can be checked (and approved, if it needs to be).',
  )
}

const editItemSchema = {
  type: 'object' as const,
  properties: {
    old_string: { type: 'string' as const, description: 'Exact text to replace, copied from the file without the line-number prefix. Must match one place unless replace_all is true; include a few surrounding lines to make it unique.' },
    new_string: { type: 'string' as const, description: 'Replacement text. An empty string deletes old_string.' },
    replace_all: { type: 'boolean' as const, description: 'Replace every occurrence instead of requiring exactly one. Default false.' },
  },
  required: ['old_string', 'new_string'],
  additionalProperties: false,
}

// ---------------------------------------------------------------- edit

export function editTool(): ToolSpec<EditInput> {
  /** consecutive failures per agent+file, to escalate the advice (research/03 O1 recovery data) */
  const failures = new Map<string, number>()
  return {
    name: 'edit',
    aliases: { file_path: 'path', old_str: 'old_string', new_str: 'new_string' },
    description:
      'Change an existing file by exact string replacement. Pass edits: [{old_string, new_string, replace_all?}]; they apply in order (each sees the result of the previous) and all-or-nothing, with one write at the end. ' +
      'old_string must match the file exactly, whitespace included, and in one place unless replace_all is set. Small slips (pasted line-number prefixes, trailing whitespace, different indentation) are forgiven when the loose match is unique, and the result says which fix was used; if the file changed since you last read it, only exact matches are accepted. ' +
      'You don\'t have to read a file before editing it. The result shows each changed region with line numbers, so there\'s no need to re-read to check. To create a file or rewrite one wholesale, use write.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File to change (workspace-relative or absolute). It must exist; use write to create files.' },
        edits: { type: 'array', minItems: 1, items: editItemSchema, description: 'Replacements, applied in order, all-or-nothing.' },
        old_string: { type: 'string', description: 'Shorthand for a single edit: same as edits[0].old_string.' },
        new_string: { type: 'string', description: 'Shorthand for a single edit: same as edits[0].new_string.' },
        replace_all: { type: 'boolean', description: 'Shorthand for a single edit: same as edits[0].replace_all.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    // no eager input streaming: with it the api stops validating tool json, and long code
    // bodies full of quotes are where malformed json happens. the ui shows "editing… 12s" instead
    eagerInput: false,
    classify: (input, ctx) => classifyAndRemember(input, ctx),
    summarize(input) {
      const n = input.edits?.length ?? 1
      return `edit ${shortInputPath(input.path)}${n > 1 ? ` (${n} changes)` : ''}`
    },
    async run(input, ctx) {
      const moved = await stillLocal(input, ctx)
      if (moved) return moved
      const key = `${ctx.agentId}\0${canonicalPath(ctx.root, input.path)}`
      const result = await runEdit(input, ctx, failures.get(key) ?? 0)
      if (result.isError) failures.set(key, (failures.get(key) ?? 0) + 1)
      else failures.delete(key)
      return result
    },
  }
}

type Outcome =
  | { kind: 'applied'; work: string; replacements: number; note?: string }
  | { kind: 'already'; line: number }
  | { kind: 'error'; what: string; evidence?: string; next: string }

interface EditCtx {
  /** fuzzy rungs are refused when the file changed since the model last read it */
  allowFuzzy: boolean
  shown: string
  /** prior consecutive failures on this file */
  failures: number
}

async function runEdit(input: EditInput, ctx: ToolContext, priorFailures: number): Promise<ToolResult> {
  // accept both shapes, but only one at a time
  const hasTop = input.old_string !== undefined || input.new_string !== undefined
  if (input.edits && hasTop) return fail('pass either edits or a top-level old_string/new_string, not both.', null, 'move the single change into edits, e.g. edits: [{old_string, new_string}].')
  let edits: EditItem[]
  if (input.edits) edits = input.edits
  else if (input.old_string !== undefined && input.new_string !== undefined) edits = [{ old_string: input.old_string, new_string: input.new_string, replace_all: input.replace_all }]
  else return fail('no edits given.', null, 'pass edits: [{old_string, new_string}] (or old_string and new_string for a single change).')
  if (!input.path.trim()) return fail('path is empty.', null, 'pass the file to change as path.')

  const abs = canonicalPath(ctx.root, input.path)
  const shown = displayPath(ctx.root, abs)
  let st
  try {
    st = await stat(abs)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      const near = suggestSimilar(abs).map((p) => displayPath(ctx.root, p))
      return fail(`${shown} does not exist.`, near.length ? `Did you mean: ${near.join(', ')}` : null, near.length ? `edit that path, or use write to create ${shown}.` : `use write to create it.`)
    }
    return fail(`couldn't open ${shown}: ${(err as Error).message}`, null, 'check the path and its permissions with bash (ls -l).')
  }
  if (st.isDirectory()) return fail(`${shown} is a directory.`, null, 'pass a file path.')
  if (st.size > EDIT_SIZE_LIMIT) return fail(`${shown} is too large to edit here (${humanSize(st.size)}).`, null, 'change it with bash (sed -i, a small script) instead.')

  let buf: Buffer
  try {
    buf = await readFile(abs)
  } catch (err) {
    return fail(`couldn't read ${shown}: ${(err as Error).message}`, null, 'check its permissions with bash (ls -l).')
  }
  const decoded = decodeText(buf)
  if (!decoded) return fail(`${shown} is a binary file (${sniffKind(buf)}, ${humanSize(buf.length)}).`, null, 'binary files can\'t be edited as text; use bash with a tool made for the format.')
  if (!decoded.valid) return fail(`${shown} isn't valid UTF-8, so editing it as text could corrupt it.`, null, 'change it with bash (sed, iconv) or tell the user.')

  const stale = await ctx.files.check(abs)
  const changedOnDisk = stale?.kind === 'changed'
  const crlf = isCRLF(decoded.text)
  const original = crlf ? decoded.text.replace(/\r\n/g, '\n') : decoded.text
  // the model never sees \r (read hides it), so line endings in its strings are normalized to the file's
  const hasCR = original.includes('\r')
  const norm = (s: string) => (hasCR ? s : s.replace(/\r\n/g, '\n'))

  const ec: EditCtx = { allowFuzzy: !changedOnDisk, shown, failures: priorFailures }
  let work = original
  let replacements = 0
  let changed = 0
  const notes: string[] = []
  const already: string[] = []
  const many = edits.length > 1
  for (let i = 0; i < edits.length; i++) {
    const e = edits[i]
    const label = many ? `edit ${i + 1} of ${edits.length}: ` : ''
    const nothing = `No changes were made${many ? ' (edits are all-or-nothing)' : ''}.`
    const oldS = norm(e.old_string)
    const newS = norm(e.new_string)
    if (oldS === '') return fail(`${label}old_string is empty. ${nothing}`, null, 'to create a file use write; to insert text, include an existing neighbouring line in both old_string and new_string.')
    if (oldS === newS) return fail(`${label}old_string and new_string are identical; nothing to change. ${nothing}`, null, 'put the replacement text in new_string.')
    const r = applyOne(work, oldS, newS, !!e.replace_all, ec)
    if (r.kind === 'error') return fail(`${label}${r.what} ${nothing}`, r.evidence, r.next)
    if (r.kind === 'already') {
      already.push(`${many ? `edit ${i + 1}` : 'the edit'} already appears applied (new_string found at line ${r.line})`)
      continue
    }
    work = r.work
    replacements += r.replacements
    changed++
    if (r.note) notes.push(`${many ? `edit ${i + 1} ` : ''}${r.note}`)
  }

  if (changed === 0) {
    return { content: `No change: ${already.join('; ')}. ${shown} was left as it is.` }
  }

  const finalText = crlf ? work.replace(/\n/g, '\r\n') : work
  const out = encodeText(finalText, decoded.encoding, decoded.bom)
  try {
    await writeFile(abs, out)
  } catch (err) {
    return fail(`couldn't write ${shown}: ${(err as Error).message}`, null, 'check the file\'s permissions with bash (ls -l).')
  }
  ctx.files.noteWrite(abs, out)

  const d = unifiedDiff(shown, original, work)
  const parts = [`Edited ${shown} (${plural(changed, 'edit')}${replacements > changed ? `, ${plural(replacements, 'replacement')}` : ''}${already.length ? `; ${already.length} already applied` : ''})`]
  parts.push(snippets(work, d.regions))
  for (const n of notes) parts.push(`[note: ${n}]`)
  for (const a of already) parts.push(`[note: ${a}; skipped]`)
  if (changedOnDisk) parts.push(`[note: ${shown} changed on disk since you last read it; your old_string still matched exactly, so the edit was applied. read it again if you need the rest of the new content]`)
  const json = jsonNote(abs, original, work)
  if (json) parts.push(json)
  return {
    content: parts.filter(Boolean).join('\n'),
    display: { kind: 'diff', path: shown, diff: d.diff, added: d.added, removed: d.removed },
  }
}

// ---------------------------------------------------------------- matching

function findAll(hay: string, needle: string): number[] {
  const out: number[] = []
  if (!needle) return out
  for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + needle.length)) out.push(i)
  return out
}

function lineOf(text: string, pos: number): number {
  let n = 1
  for (let i = text.indexOf('\n'); i !== -1 && i < pos; i = text.indexOf('\n', i + 1)) n++
  return n
}

function listLines(lines: number[]): string {
  const shown = lines.slice(0, 20).join(', ')
  return lines.length > 20 ? `${shown}, +${lines.length - 20} more` : shown
}

const LINE_PREFIX = /^\s*\d+(?:\t|→|[:-] )/

function hasLinePrefixes(s: string): boolean {
  const lines = s.replace(/\n$/, '').split('\n')
  return lines.length > 0 && lines.every((l) => LINE_PREFIX.test(l))
}

function stripLinePrefixes(s: string): string {
  return s
    .split('\n')
    .map((l) => l.replace(LINE_PREFIX, ''))
    .join('\n')
}

interface Line {
  text: string
  start: number
  /** index of the line's '\n' (or text length) */
  end: number
}

function linesOf(text: string): Line[] {
  const out: Line[] = []
  let start = 0
  for (;;) {
    const nl = text.indexOf('\n', start)
    if (nl === -1) {
      out.push({ text: text.slice(start), start, end: text.length })
      return out
    }
    out.push({ text: text.slice(start, nl), start, end: nl })
    start = nl + 1
  }
}

interface Window {
  /** 0-based index of the first file line */
  first: number
  count: number
  start: number
  end: number
}

/** whole-line windows of `text` whose normalized lines equal old's normalized lines */
function lineWindows(text: string, fileLines: Line[], old: string, normLine: (s: string) => string): Window[] {
  const trailingNL = old.endsWith('\n')
  const oldLines = (trailingNL ? old.slice(0, -1) : old).split('\n').map(normLine)
  if (oldLines.every((l) => l === '')) return []
  const normFile = fileLines.map((l) => normLine(l.text))
  const k = oldLines.length
  const out: Window[] = []
  for (let s = 0; s + k <= fileLines.length; s++) {
    let ok = true
    for (let i = 0; i < k; i++) {
      if (normFile[s + i] !== oldLines[i]) {
        ok = false
        break
      }
    }
    if (!ok) continue
    const lastLine = fileLines[s + k - 1]
    const end = trailingNL && lastLine.end < text.length ? lastLine.end + 1 : lastLine.end
    out.push({ first: s, count: k, start: fileLines[s].start, end })
    s += k - 1
  }
  return out
}

const lead = (s: string) => /^[ \t]*/.exec(s)![0]

function describeIndent(ind: string): string {
  if (!ind) return 'no indentation'
  const tabs = (ind.match(/\t/g) ?? []).length
  const spaces = ind.length - tabs
  if (tabs && spaces) return `${plural(tabs, 'tab')} + ${plural(spaces, 'space')}`
  return tabs ? plural(tabs, 'tab') : plural(spaces, 'space')
}

function gcdOf(nums: number[]): number {
  const g = (a: number, b: number): number => (b ? g(b, a % b) : a)
  return nums.filter((n) => n > 0).reduce((a, b) => g(a, b), 0)
}

/** re-indent new_string from old_string's indentation style to the file's */
function reindent(newS: string, oldS: string, fileLines: string[]): { text: string; from: string; to: string } {
  const oldLines = oldS.replace(/\n$/, '').split('\n')
  const map = new Map<string, string>()
  let baseOld: string | null = null
  let baseFile = ''
  for (let i = 0; i < oldLines.length; i++) {
    if (!oldLines[i].trim()) continue
    const o = lead(oldLines[i])
    const f = lead(fileLines[i] ?? '')
    if (!map.has(o)) map.set(o, f)
    if (baseOld === null) {
      baseOld = o
      baseFile = f
    }
  }
  const oldIndents = [...map.keys()]
  const fileIndents = [...map.values()]
  const oldTabs = oldIndents.some((i) => i.includes('\t'))
  const fileTabs = fileIndents.some((i) => i.includes('\t'))
  const oldUnit = oldTabs ? 1 : gcdOf(oldIndents.map((i) => i.length)) || 4
  const fileUnit = fileTabs ? 1 : gcdOf(fileIndents.map((i) => i.length)) || 4
  const convert = (ind: string) => {
    if (oldTabs === fileTabs) return oldTabs ? ind : ' '.repeat(Math.round((ind.length / oldUnit) * fileUnit))
    const levels = oldTabs ? (ind.match(/\t/g) ?? []).length : Math.round(ind.length / oldUnit)
    return fileTabs ? '\t'.repeat(levels) : ' '.repeat(levels * fileUnit)
  }
  const text = newS
    .split('\n')
    .map((line) => {
      if (!line.trim()) return line
      const ind = lead(line)
      const exact = map.get(ind)
      if (exact !== undefined) return exact + line.slice(ind.length)
      let best: string | null = null
      for (const k of map.keys()) if (k && ind.startsWith(k) && (best === null || k.length > best.length)) best = k
      if (best !== null) return map.get(best)! + convert(ind.slice(best.length)) + line.slice(ind.length)
      return convert(ind) + line.slice(ind.length)
    })
    .join('\n')
  return { text, from: baseOld ?? '', to: baseFile }
}

/** some occurrence (at positions, of length len) covers the window's non-whitespace text */
function coveredBy(text: string, w: { start: number; end: number }, positions: number[], len: number): boolean {
  let a = w.start
  let b = w.end
  while (a < b && /\s/.test(text[a])) a++
  while (b > a && /\s/.test(text[b - 1])) b--
  return positions.some((p) => p <= a && p + len >= b)
}

/** an occurrence that isn't glued to neighbouring word characters (so "x" doesn't count inside "export") */
function bounded(text: string, pos: number, needle: string): boolean {
  const w = /[\p{L}\p{N}_$]/u
  if (w.test(needle[0]) && pos > 0 && w.test(text[pos - 1])) return false
  const end = pos + needle.length
  if (w.test(needle[needle.length - 1]) && end < text.length && w.test(text[end])) return false
  return true
}

/** where new_string already sits, for already-applied detection */
function newPositions(work: string, newS: string): number[] {
  if (newS.trim().length < 2) return []
  return findAll(work, newS).filter((p) => bounded(work, p, newS))
}

function applyOne(work: string, oldS: string, newS: string, replaceAll: boolean, ec: EditCtx): Outcome {
  const exact = findAll(work, oldS)
  const newPos = newPositions(work, newS)

  // 1. exact
  if (exact.length) {
    // a re-sent edit whose new_string contains old_string matches inside its own earlier result
    const insideNew = (p: number) => newPos.some((q) => p >= q && p + oldS.length <= q + newS.length && newS.indexOf(oldS, p - q) === p - q)
    const live = newS.includes(oldS) ? exact.filter((p) => !insideNew(p)) : exact
    if (!live.length) return { kind: 'already', line: lineOf(work, newPos[0]) }
    if (replaceAll) {
      let next = ''
      let at = 0
      for (const p of live) {
        next += work.slice(at, p) + newS
        at = p + oldS.length
      }
      return { kind: 'applied', work: next + work.slice(at), replacements: live.length }
    }
    if (exact.length === 1) return { kind: 'applied', work: work.slice(0, exact[0]) + newS + work.slice(exact[0] + oldS.length), replacements: 1 }
    const lines = exact.map((p) => lineOf(work, p))
    return {
      kind: 'error',
      what: `old_string matches ${exact.length} places in ${ec.shown} (lines ${listLines(lines)}).`,
      next: `include more surrounding lines in old_string to pick one, or set replace_all: true to change all ${exact.length}.`,
    }
  }

  // the ladder: each rung only applies when its loose match is unique (or replace_all)
  let cand = oldS
  let candNew = newS
  const fileLines = linesOf(work)
  type Rung = { name: string; find: () => Window[] | number[]; note: (count: number) => string; build: (w: Window) => string }
  const rungs: Rung[] = []
  if (hasLinePrefixes(oldS)) {
    cand = stripLinePrefixes(oldS)
    if (hasLinePrefixes(newS)) candNew = stripLinePrefixes(newS)
    rungs.push({
      name: 'after stripping line-number prefixes',
      find: () => findAll(work, cand),
      note: () => `old_string had line-number prefixes copied from read output; they were stripped${candNew !== newS ? ' (from new_string too)' : ''}. leave them out next time`,
      build: () => candNew,
    })
  }
  const trimEnd = (s: string) => s.replace(/[ \t\r]+$/, '')
  rungs.push({
    name: 'after ignoring trailing whitespace',
    find: () => lineWindows(work, fileLines, cand, trimEnd),
    note: () => 'matched after ignoring trailing whitespace / line endings',
    build: () => candNew,
  })
  let indentInfo: { from: string; to: string } | null = null
  rungs.push({
    name: 'after ignoring indentation',
    find: () => lineWindows(work, fileLines, cand, (s) => s.trim()),
    note: () => `matched after ignoring indentation (old_string had ${describeIndent(indentInfo?.from ?? '')} where the file has ${describeIndent(indentInfo?.to ?? '')}); new_string was re-indented to match`,
    build: (w) => {
      const r = reindent(candNew, cand, fileLines.slice(w.first, w.first + w.count).map((l) => l.text))
      indentInfo = { from: r.from, to: r.to }
      return r.text
    },
  })

  const candNewPos = candNew !== newS ? newPositions(work, candNew) : newPos
  for (const rung of rungs) {
    const found = rung.find()
    if (!found.length) continue
    const windows: Window[] = typeof found[0] === 'number' ? (found as number[]).map((p) => ({ first: lineOf(work, p) - 1, count: 0, start: p, end: p + cand.length })) : (found as Window[])
    if (windows.length > 1 && !replaceAll) {
      return {
        kind: 'error',
        what: `old_string isn't an exact match, and ${rung.name} it matches ${windows.length} places in ${ec.shown} (lines ${listLines(windows.map((w) => w.first + 1))}).`,
        next: 'copy old_string exactly from the file (read those lines), including enough surrounding lines to pick one place.',
      }
    }
    // the loose match is exactly where new_string already sits: a re-sent edit
    if (candNewPos.length && windows.every((w) => coveredBy(work, w, candNewPos, candNew.length))) return { kind: 'already', line: lineOf(work, candNewPos[0]) }
    if (!ec.allowFuzzy) {
      return {
        kind: 'error',
        what: `old_string isn't an exact match (it only matches ${rung.name}), and ${ec.shown} changed on disk since you last read it, so a loose match isn't safe.`,
        next: `read ${ec.shown} again, then copy old_string exactly from it.`,
      }
    }
    let next = ''
    let at = 0
    for (const w of windows) {
      next += work.slice(at, w.start) + rung.build(w)
      at = w.end
    }
    next += work.slice(at)
    return { kind: 'applied', work: next, replacements: windows.length, note: rung.note(windows.length) }
  }

  // not found anywhere: maybe it was applied already (exactly, or re-indented by an earlier rung)
  if (newPos.length === 1) return { kind: 'already', line: lineOf(work, newPos[0]) }
  if (candNewPos.length === 1) return { kind: 'already', line: lineOf(work, candNewPos[0]) }
  if (candNew.trim().length >= 2) {
    const loose = lineWindows(work, fileLines, candNew, (s) => s.trim())
    if (loose.length === 1) return { kind: 'already', line: loose[0].first + 1 }
  }

  return notFound(work, fileLines, cand, ec, newPos.length)
}

// ---------------------------------------------------------------- diagnostics

function bigrams(s: string): Map<string, number> {
  const m = new Map<string, number>()
  for (let i = 0; i < s.length - 1; i++) {
    const g = s.slice(i, i + 2)
    m.set(g, (m.get(g) ?? 0) + 1)
  }
  return m
}

function overlapCount(a: Map<string, number>, b: Map<string, number>): number {
  let n = 0
  for (const [g, c] of a) n += Math.min(c, b.get(g) ?? 0)
  return n
}

/** dice similarity of two (trimmed) lines, 0..1 */
function similarity(a: string, b: string, aG?: Map<string, number>, bG?: Map<string, number>): number {
  if (a === b) return 1
  if (a.length < 2 || b.length < 2) return a.trim() === b.trim() ? 1 : 0
  const A = aG ?? bigrams(a)
  const B = bG ?? bigrams(b)
  return (2 * overlapCount(A, B)) / (a.length - 1 + b.length - 1)
}

function describeDifference(mine: string, theirs: string): string {
  let p = 0
  while (p < mine.length && p < theirs.length && mine[p] === theirs[p]) p++
  let q = 0
  while (q < mine.length - p && q < theirs.length - p && mine[mine.length - 1 - q] === theirs[theirs.length - 1 - q]) q++
  const pad = 12
  const from = Math.max(0, p - pad)
  const a = mine.slice(from, Math.min(mine.length, mine.length - q + pad))
  const b = theirs.slice(from, Math.min(theirs.length, theirs.length - q + pad))
  const ws = mine.replace(/\s+/g, '') === theirs.replace(/\s+/g, '')
  const clip = (s: string) => JSON.stringify(s.length > 120 ? s.slice(0, 120) + '…' : s)
  return `your old_string has ${clip(a)}; the file has ${clip(b)}${ws ? ' (they differ only in whitespace)' : ''}.`
}

function notFound(work: string, fileLines: Line[], cand: string, ec: EditCtx, newCount: number): Outcome {
  const oldLines = cand.replace(/\n$/, '').split('\n')
  const k = Math.min(oldLines.length, fileLines.length)
  const oldT = oldLines.map((l) => l.trim())
  const oldG = oldT.map((l) => bigrams(l))
  const fileT = fileLines.map((l) => l.text.trim())
  const gramCache = new Map<number, Map<string, number>>()
  const fileG = (i: number) => {
    let g = gramCache.get(i)
    if (!g) {
      g = bigrams(fileT[i])
      gramCache.set(i, g)
    }
    return g
  }
  const scoreAt = (s: number) => {
    let sum = 0
    for (let i = 0; i < k; i++) {
      const a = oldT[i]
      const b = fileT[s + i]
      if (k === 1 && a.length >= 2 && b.length >= 2 && b.includes(a)) return 1
      sum += k === 1 && a.length >= 2 && b.length > 2 * a.length ? overlapCount(oldG[i], fileG(s + i)) / Math.max(1, a.length - 1) : similarity(a, b, oldG[i], fileG(s + i))
    }
    return sum / k
  }
  // candidate starts: everything for modest files, anchored lines otherwise
  let starts: number[]
  const n = fileLines.length - k + 1
  if (n * k <= 400_000) starts = Array.from({ length: Math.max(0, n) }, (_, i) => i)
  else {
    const set = new Set<number>()
    const index = new Map<string, number[]>()
    fileT.forEach((t, i) => {
      if (t.length >= 4) index.set(t, [...(index.get(t) ?? []), i])
    })
    oldT.forEach((t, i) => {
      for (const j of index.get(t) ?? []) if (j - i >= 0 && j - i < n) set.add(j - i)
    })
    const firstIdx = oldT.findIndex((t) => t.length >= 2)
    if (firstIdx >= 0) {
      const scored = fileT.map((t, j) => [similarity(oldT[firstIdx], t, oldG[firstIdx], fileG(j)), j] as const).sort((a, b) => b[0] - a[0])
      for (const [, j] of scored.slice(0, 40)) if (j - firstIdx >= 0 && j - firstIdx < n) set.add(j - firstIdx)
    }
    starts = [...set]
  }
  let best = -1
  let bestScore = 0
  for (const s of starts) {
    const sc = scoreAt(s)
    if (sc > bestScore) {
      bestScore = sc
      best = s
    }
  }
  const retry =
    ec.failures >= 2
      ? 'read that region again and copy old_string from the output; use a smaller, distinctive anchor (2-3 lines).'
      : null
  const newHint = newCount > 1 ? ` (new_string appears ${newCount} times, so this may already be applied)` : ''
  if (best < 0 || bestScore < 0.45) {
    return {
      kind: 'error',
      what: `old_string was not found in ${ec.shown}${newHint}.`,
      evidence: 'Nothing in the file is close to it.',
      next: retry ?? `read ${ec.shown} (or grep it for a distinctive word from old_string) and copy the exact text.`,
    }
  }
  const from = best + 1
  const to = best + k
  const shownLines: string[] = []
  const windowLines = fileLines.slice(best, best + k)
  const capped = windowLines.length > 16 ? [...windowLines.slice(0, 10).map((l, i) => numbered(from + i, clipLine(l.text, 300).text)), `[… ${windowLines.length - 15} lines …]`, ...windowLines.slice(-5).map((l, i) => numbered(to - 4 + i, clipLine(l.text, 300).text))] : windowLines.map((l, i) => numbered(from + i, clipLine(l.text, 300).text))
  shownLines.push(...capped)
  let diffLine = ''
  for (let i = 0; i < k; i++) {
    if (oldLines[i] !== fileLines[best + i].text) {
      diffLine = `Difference (line ${best + i + 1}): ${describeDifference(oldLines[i], fileLines[best + i].text)}`
      break
    }
  }
  if (!diffLine && oldLines.length > k) diffLine = `Difference: your old_string has ${oldLines.length} lines but the file ends after line ${fileLines.length}.`
  const pct = Math.round(bestScore * 100)
  return {
    kind: 'error',
    what: `old_string was not found in ${ec.shown}${newHint}.`,
    evidence: `Closest match, ${from === to ? `line ${from}` : `lines ${from}-${to}`} (${pct}% similar):\n${shownLines.join('\n')}${diffLine ? `\n${diffLine}` : ''}`,
    next: retry ?? `copy the exact text above into old_string, or read lines ${Math.max(1, from - 5)}-${to + 5} first.`,
  }
}

// ---------------------------------------------------------------- result helpers

/** line-numbered snippets of the final text around each changed region (±4 lines) */
function snippets(finalText: string, regions: ChangedRegion[]): string {
  const lines = splitLines(finalText)
  if (!lines.length) return '(the file is now empty)'
  const groups: Array<[number, number]> = []
  for (const r of regions) {
    const lo = Math.max(1, (r.count ? r.start : r.start - 1) - SNIPPET_CONTEXT)
    const hi = Math.min(lines.length, (r.count ? r.start + r.count - 1 : r.start) + SNIPPET_CONTEXT)
    const last = groups[groups.length - 1]
    if (last && lo <= last[1] + 1) last[1] = Math.max(last[1], hi)
    else groups.push([lo, hi])
  }
  const out: string[] = []
  let used = 0
  for (let g = 0; g < groups.length; g++) {
    const [lo, hi] = groups[g]
    if (used >= SNIPPET_TOTAL_CAP) {
      out.push(`[+${plural(groups.length - g, 'more changed region')} not shown · read the file to see them]`)
      break
    }
    const span = hi - lo + 1
    out.push(lo === hi ? `@@ line ${lo}` : `@@ lines ${lo}-${hi}`)
    const row = (n: number) => numbered(n, clipLine(lines[n - 1], 500).text)
    if (span > SNIPPET_REGION_CAP) {
      for (let n = lo; n < lo + 5; n++) out.push(row(n))
      out.push(`[… ${span - 10} lines …]`)
      for (let n = hi - 4; n <= hi; n++) out.push(row(n))
      used += 11
    } else {
      for (let n = lo; n <= hi; n++) out.push(row(n))
      used += span
    }
  }
  return out.join('\n')
}

/** files that are plain json (not tsconfig-style jsonc) */
function isStrictJson(abs: string): boolean {
  const name = basename(abs).toLowerCase()
  if (!name.endsWith('.json')) return false
  if (/^(tsconfig|jsconfig)(\..*)?\.json$/.test(name) || name === 'devcontainer.json' || name.endsWith('.jsonc')) return false
  return !/[/\\]\.vscode[/\\]/.test(abs)
}

/** report json the change broke (only newly broken: never nag about pre-existing problems) */
function jsonNote(abs: string, before: string | null, after: string): string | null {
  if (!isStrictJson(abs) || !after.trim()) return null
  const parses = (s: string) => {
    try {
      JSON.parse(s)
      return null
    } catch (err) {
      return (err as Error).message
    }
  }
  if (before !== null && before.trim() && parses(before) !== null) return null
  const err = parses(after)
  return err ? `[note: the file is no longer valid JSON (${err}). the change was made; fix it with another edit]` : null
}

// ---------------------------------------------------------------- write

export function writeTool(): ToolSpec<WriteInput> {
  return {
    name: 'write',
    aliases: { file_text: 'content', contents: 'content', file_path: 'path' },
    description:
      'Create a file, or replace a whole file\'s contents. Parent directories are created. To change part of an existing file, use edit. ' +
      'Overwriting a non-empty file requires that you have seen its current contents (read or wrote it in this session, and it hasn\'t changed since); otherwise the call is refused so you can\'t discard work you haven\'t seen.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File to create or replace (workspace-relative or absolute).' },
        content: { type: 'string', description: 'The complete new contents of the file.' },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
    // no eager input streaming: with it the api stops validating tool json, and long code
    // bodies full of quotes are where malformed json happens. the ui shows "editing… 12s" instead
    eagerInput: false,
    classify: (input, ctx) => classifyAndRemember(input, ctx),
    summarize: (input) => `write ${shortInputPath(input.path)}`,
    run: async (input, ctx) => (await stillLocal(input, ctx)) ?? runWrite(input, ctx),
  }
}

async function runWrite(input: WriteInput, ctx: ToolContext): Promise<ToolResult> {
  if (!input.path.trim()) return fail('path is empty.', null, 'pass the file to write as path.')
  const abs = canonicalPath(ctx.root, input.path)
  const shown = displayPath(ctx.root, abs)
  let existing: Buffer | null = null
  try {
    const st = await stat(abs)
    if (st.isDirectory()) return fail(`${shown} is a directory.`, null, 'pass a file path (e.g. a file inside that directory).')
    if (!st.isFile()) return fail(`${shown} is not a regular file.`, null, 'write to a regular file path.')
    existing = await readFile(abs)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'EACCES' || code === 'EPERM') return fail(`permission denied reading ${shown}.`, null, 'check its permissions with bash (ls -l).')
    if (code !== 'ENOENT') return fail(`couldn't open ${shown}: ${(err as Error).message}`, null, 'check the path with bash (ls -l).')
  }

  const notes: string[] = []
  let bytes: Buffer
  let before: string | null = null
  if (existing) {
    const decoded = decodeText(existing)
    // keep the file's conventions: CRLF, BOM, UTF-16
    let content = input.content
    let keptCRLF = false
    if (decoded && isCRLF(decoded.text) && !content.includes('\r')) {
      content = content.replace(/\n/g, '\r\n')
      keptCRLF = true
    }
    bytes = decoded ? encodeText(content, decoded.encoding, decoded.bom && !content.startsWith('\uFEFF')) : Buffer.from(content, 'utf8')
    if (existing.equals(bytes)) {
      ctx.files.noteWrite(abs, bytes)
      return { content: `No change: ${shown} already has exactly this content.` }
    }
    if (existing.length > 0) {
      // read refuses binary files, so the model can't have seen this one
      if (!decoded) return fail(`${shown} is an existing binary file (${sniffKind(existing)}, ${humanSize(existing.length)}); overwriting it would destroy it.`, null, 'if replacing it is really intended, delete it with bash (rm) first, then write.')
      const stale = await ctx.files.check(abs)
      if (stale) {
        const why = stale.kind === 'changed' ? 'it changed on disk since you last read it' : `you haven't read it in this session`
        return fail(`${shown} already exists and ${why}, so overwriting it would discard content you haven't seen.`, stale.kind === 'changed' ? stale.message : null, `read ${shown} first, then write it (or change part of it with edit).`)
      }
    }
    if (keptCRLF) notes.push("kept the file's CRLF line endings")
    if (decoded) before = isCRLF(decoded.text) ? decoded.text.replace(/\r\n/g, '\n') : decoded.text
    if (ctx.files instanceof FileLedgerImpl && ctx.files.wasPartial(abs)) notes.push('you had only seen part of this file before replacing it')
  } else {
    bytes = Buffer.from(input.content, 'utf8')
    try {
      await mkdir(dirname(abs), { recursive: true })
    } catch (err) {
      return fail(`couldn't create the directory for ${shown}: ${(err as Error).message}`, null, 'check the path: a parent may be a file, or not writable.')
    }
  }

  try {
    await writeFile(abs, bytes)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'EACCES' || code === 'EPERM') return fail(`permission denied writing ${shown}.`, null, 'check the permissions with bash (ls -l), or write somewhere else.')
    return fail(`couldn't write ${shown}: ${(err as Error).message}`, null, 'check the path with bash (ls -l).')
  }
  ctx.files.noteWrite(abs, bytes)

  const after = input.content.replace(/\r\n/g, '\n')
  const d = unifiedDiff(shown, before, after)
  const n = countLines(after)
  let head: string
  if (existing === null) head = `Created ${shown} (${plural(n, 'line')})`
  else head = `Overwrote ${shown} (${plural(n, 'line')}, was ${before === null ? humanSize(existing.length) : countLines(before)}; +${d.added} −${d.removed})`
  const parts = [head, ...notes.map((x) => `[note: ${x}]`)]
  const json = jsonNote(abs, before, after)
  if (json) parts.push(json)
  return { content: parts.join('\n'), display: { kind: 'diff', path: shown, diff: d.diff, added: d.added, removed: d.removed } }
}
