// pure formatting helpers: numbers, tool result hints, diffs, receipts, stats, plans.
// everything returns styled strings/lines and takes the theme + width explicitly, so it
// can be unit tested without a terminal.
import { homedir } from 'node:os'
import type { FileChange, PlanItem, RestoreResult, SessionStats, ToolResult, TurnReceipt } from '../types.ts'
import { GLYPH, stripAnsi, truncate, type Theme } from './theme.ts'

// ---------------------------------------------------------------- numbers

/** 850 · 18.2k · 245k · 1.2m */
export function fmtTokens(n: number): string {
  if (!Number.isFinite(n)) return '?'
  const a = Math.abs(n)
  if (a < 1000) return String(Math.round(n))
  if (a < 100_000) return `${trimZero((n / 1000).toFixed(1))}k`
  if (a < 1_000_000) return `${Math.round(n / 1000)}k`
  return `${trimZero((n / 1_000_000).toFixed(1))}m`
}

/** $0.042 · $1.25 · $120 */
export function fmtCost(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '$0.00'
  if (usd < 1) return `$${usd.toFixed(3)}`
  if (usd < 100) return `$${usd.toFixed(2)}`
  return `$${Math.round(usd)}`
}

/** 0.4s · 12.4s · 2m 05s · 1h 02m */
export function fmtMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '?'
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const s = Math.round(ms / 1000)
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`
  return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`
}

/** 512b · 4.2kb · 1.3mb */
export function fmtBytes(b: number): string {
  if (b < 1024) return `${b}b`
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)}kb`
  return `${(b / 1024 / 1024).toFixed(1)}mb`
}

/** just now · 4m ago · 3h ago · 2d ago */
export function fmtAgo(at: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - at) / 1000))
  if (s < 45) return 'just now'
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m ago`
  if (s < 86_400) return `${Math.round(s / 3600)}h ago`
  return `${Math.round(s / 86_400)}d ago`
}

function trimZero(s: string): string {
  return s.replace(/\.0$/, '')
}

/** a path for humans: ~/... under home, as-is otherwise */
export function homePath(abs: string): string {
  const home = homedir()
  if (abs === home) return '~'
  if (abs.startsWith(home + '/')) return '~/' + abs.slice(home.length + 1)
  return abs
}

// ---------------------------------------------------------------- tool results

/** the text parts of a tool result, joined */
export function resultText(r: ToolResult): string {
  if (typeof r.content === 'string') return r.content
  return r.content
    .filter((b) => b.type === 'text')
    .map((b) => (b as { text: string }).text)
    .join('\n')
}

function nonTextBlocks(r: ToolResult): { images: number; documents: number } {
  if (typeof r.content === 'string') return { images: 0, documents: 0 }
  return {
    images: r.content.filter((b) => b.type === 'image').length,
    documents: r.content.filter((b) => b.type === 'document').length,
  }
}

export interface ToolHint {
  /** ✓ / ✗, colored */
  glyph: string
  /** the compact result hint, styled */
  text: string
  /** extra lines under the tool line (diff, last lines of output), styled, already indented */
  body: string[]
}

const BODY_INDENT = '    '

/**
 * ✓ 120 lines · ✓ exit 0 · 1.8s · ✓ +3 -1 (+ a diff) · ✗ first line of the error.
 * `room` is how many cells the hint may take on its line (the error line is cut to fit)
 */
export function toolHint(ev: { name: string; result: ToolResult; ms: number }, t: Theme, width: number, room = width - 30): ToolHint {
  const r = ev.result
  const text = stripAnsi(resultText(r))
  const slow = ev.ms >= 1000 ? t.dim(` · ${fmtMs(ev.ms)}`) : ''

  if (r.isError) {
    const first = firstLine(text).replace(/^error:\s*/i, '') || 'failed'
    return { glyph: t.red(GLYPH.fail), text: t.red(truncate(first, Math.max(24, room - 2))), body: [] }
  }

  if (r.display?.kind === 'diff') {
    const d = r.display
    return {
      glyph: t.green(GLYPH.ok),
      text: `${t.green(`+${d.added}`)} ${t.red(`-${d.removed}`)}${slow}`,
      body: formatDiff(d.diff, t, { width, max: 40 }),
    }
  }

  if (r.meta && r.meta.command !== undefined) {
    const code = r.meta.exitCode
    const status = code === 0 ? t.dim('exit 0') : code === null || code === undefined ? t.yellow('no exit code') : t.yellow(`exit ${code}`)
    return {
      glyph: code === 0 ? t.green(GLYPH.ok) : t.yellow(GLYPH.ok),
      text: `${status}${t.dim(` · ${fmtMs(ev.ms)}`)}`,
      body: tailLines(text, 3, width).map((l) => BODY_INDENT + t.dim('│ ' + l)),
    }
  }

  if (r.display?.kind === 'plan') return { glyph: t.green(GLYPH.ok), text: t.dim('plan updated'), body: [] }

  // term: the header line says what matters (state, why a wait ended), not the row count
  if (ev.name === 'term') {
    const head = /^\[term (t\d+) · .*? · \d+x\d+ · (running|exited -?\d+|exited \?)(?: · cursor row \d+ col \d+)?(?: · (.+?))?\]/.exec(text)
    if (head) {
      const state = head[2].startsWith('exited') ? t.yellow(head[2]) : t.dim(head[2])
      // the header note is written for the model; the ui only needs the gist
      const note = head[3]?.replace(/still changing after [\d.]+s \(animated\?\)[^·]*/, 'animated').replace(/\s*·\s*$/, '')
      const extra = note ? t.dim(` · ${truncate(note, Math.max(12, room - 30))}`) : ''
      return { glyph: t.green(GLYPH.ok), text: `${t.dim(head[1])} ${state}${extra}${slow}`, body: [] }
    }
  }

  // a ui-only note from the tool: a few dim lines under the call
  const body =
    r.display?.kind === 'text'
      ? r.display.text
          .replace(/\n+$/, '')
          .split('\n')
          .slice(0, 8)
          .map((l) => BODY_INDENT + t.dim(truncate(stripAnsi(l).replace(/\t/g, '    '), Math.max(20, width - BODY_INDENT.length - 1))))
      : []
  return { glyph: t.green(GLYPH.ok), text: t.dim(genericHint(text, nonTextBlocks(r))) + slow, body }
}

/** derive "120 lines" / "3 matches" / "14 files" from the house-style result shapes (research/03 §5) */
export function genericHint(text: string, extra: { images: number; documents: number } = { images: 0, documents: 0 }): string {
  const first = firstLine(text)
  let m = /\(lines (\d+)-(\d+) of (\d+)\)/.exec(first)
  if (m) {
    const [a, b, n] = [Number(m[1]), Number(m[2]), Number(m[3])]
    return a === 1 && b === n ? `${n} line${n === 1 ? '' : 's'}` : `lines ${a}-${b} of ${n}`
  }
  if (/\(empty file/.test(first)) return 'empty file'
  m = /^([\d,]+ match(?:es)? in [\d,]+ files?)/.exec(first) ?? /^([\d,]+ match(?:es)?)\b/.exec(first)
  if (m) return m[1]
  m = /^([\d,]+ files?) match/.exec(first)
  if (m) return m[1]
  m = /^([\d,]+ (?:entries|entry|files?|results?|items?))\b/.exec(first)
  if (m) return m[1]
  if (/^no matches/i.test(first)) return 'no matches'
  if (/^no files/i.test(first)) return 'no files'
  if (extra.images) return extra.images === 1 ? 'image' : `${extra.images} images`
  if (extra.documents) return extra.documents === 1 ? 'document' : `${extra.documents} documents`
  const lines = text.replace(/\n+$/, '').split('\n')
  if (!text.trim()) return 'done'
  if (lines.length === 1 && first.length <= 60) return first
  return `${lines.length} lines`
}

function firstLine(s: string): string {
  return (s.split('\n').find((l) => l.trim() !== '') ?? '').trim()
}

/** the last `n` meaningful lines of command output (harness footers like `[exit 1 · 2.3s]` dropped) */
export function tailLines(text: string, n: number, width: number): string[] {
  const lines = text
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.replace(/\t/g, '    ').trimEnd())
    .filter((l) => l.trim() !== '')
  while (lines.length && /^\[.*\]$/.test(lines[lines.length - 1].trim())) lines.pop()
  return lines.slice(-n).map((l) => truncate(l, Math.max(20, width - BODY_INDENT.length - 4)))
}

/** a colored unified diff, capped at `max` lines */
export function formatDiff(diff: string, t: Theme, opts: { width?: number; max?: number; indent?: string } = {}): string[] {
  const width = opts.width ?? 100
  const max = opts.max ?? 40
  const indent = opts.indent ?? BODY_INDENT
  const all = diff.replace(/\r/g, '').replace(/\n$/, '').split('\n')
  // drop file headers before the first hunk; the tool line already names the file
  const firstHunk = all.findIndex((l) => l.startsWith('@@'))
  const lines = firstHunk > 0 ? all.slice(firstHunk) : all.filter((l) => !/^(diff --git|index |--- |\+\+\+ )/.test(l))
  if (lines.length === 1 && lines[0] === '') return []
  const out: string[] = []
  for (const raw of lines.slice(0, max)) {
    const l = truncate(raw.replace(/\t/g, '    '), Math.max(20, width - indent.length - 1))
    if (l.startsWith('@@')) out.push(indent + t.dim(l))
    else if (l.startsWith('+')) out.push(indent + t.green(l))
    else if (l.startsWith('-')) out.push(indent + t.red(l))
    else if (l.startsWith('\\')) out.push(indent + t.dim(l))
    else out.push(indent + t.muted(l))
  }
  if (lines.length > max) out.push(indent + t.dim(`… ${lines.length - max} more lines`))
  return out
}

// ---------------------------------------------------------------- receipts + stats

const STATUS_LETTER = { added: 'A', modified: 'M', deleted: 'D' } as const

/** `M src/a.ts +12 -3` */
export function formatFileChange(f: FileChange, t: Theme): string {
  const letter = STATUS_LETTER[f.status]
  const l = f.status === 'added' ? t.green(letter) : f.status === 'deleted' ? t.red(letter) : t.accent(letter)
  const counts: string[] = []
  if (f.added) counts.push(t.green(`+${f.added}`))
  if (f.removed) counts.push(t.red(`-${f.removed}`))
  return `${l} ${f.path}${counts.length ? ' ' + counts.join(' ') : ''}`
}

export function formatFileChanges(files: FileChange[], t: Theme, opts: { max?: number; indent?: string } = {}): string[] {
  const max = opts.max ?? 12
  const indent = opts.indent ?? '  '
  const shown = files.length > max ? files.slice(0, max - 1) : files
  const out = shown.map((f) => indent + formatFileChange(f, t))
  if (files.length > shown.length) out.push(indent + t.dim(`… and ${files.length - shown.length} more files`))
  return out
}

const STOP_TEXT: Record<string, string> = {
  interrupted: 'interrupted',
  max_tokens: 'cut off at max_tokens',
  max_rounds: 'hit the round limit',
  refusal: 'declined',
  error: 'stopped on an error',
  model_context_window_exceeded: 'context window full',
}

/** `$0.042 · 18.2k in (93% cached) · 1.1k out · 12.4s` (+ context use, + why it stopped) */
export function formatStatusLine(
  r: Pick<TurnReceipt, 'costUsd' | 'inputTokens' | 'cacheReadTokens' | 'outputTokens' | 'ms'> & { cacheWriteTokens?: number },
  t: Theme,
  opts: { context?: { tokens: number; window: number } | null; stopReason?: string } = {},
): string {
  const totalIn = r.inputTokens + r.cacheReadTokens + (r.cacheWriteTokens ?? 0)
  const parts = [fmtCost(r.costUsd)]
  const cached = totalIn > 0 && r.cacheReadTokens > 0 ? ` (${Math.round((r.cacheReadTokens / totalIn) * 100)}% cached)` : ''
  parts.push(`${fmtTokens(totalIn)} in${cached}`)
  parts.push(`${fmtTokens(r.outputTokens)} out`)
  parts.push(fmtMs(r.ms))
  const ctx = opts.context
  if (ctx && ctx.window > 0 && ctx.tokens > 0) parts.push(`ctx ${Math.max(1, Math.round((ctx.tokens / ctx.window) * 100))}%`)
  let line = t.dim(parts.join(' · '))
  const stop = opts.stopReason
  if (stop && stop !== 'end_turn' && stop !== 'tool_use') {
    const label = STOP_TEXT[stop] ?? `stopped: ${stop}`
    const bad = stop === 'error' || stop === 'refusal'
    line += t.dim(' · ') + (bad ? t.red(label) : t.yellow(label))
  }
  return line
}

/** the footer printed when a turn ends: files changed, commands run, the status line */
export function formatReceipt(
  r: TurnReceipt,
  t: Theme,
  opts: { width?: number; stopReason?: string; context?: { tokens: number; window: number } | null; maxFiles?: number; maxCommands?: number } = {},
): string[] {
  const width = opts.width ?? 100
  const out: string[] = []
  out.push(...formatFileChanges(r.files, t, { max: opts.maxFiles ?? 12 }))
  const maxCmds = opts.maxCommands ?? 8
  const cmds = r.commands.length > maxCmds ? r.commands.slice(-maxCmds) : r.commands
  if (r.commands.length > cmds.length) out.push('  ' + t.dim(`… ${r.commands.length - cmds.length} earlier commands`))
  for (const c of cmds) {
    const cmd = truncate(c.command.split('\n')[0] + (c.command.includes('\n') ? ' …' : ''), Math.max(20, width - 16))
    const code = c.exitCode === 0 ? t.dim('exit 0') : c.exitCode === null ? t.dim('no exit code') : t.red(`exit ${c.exitCode}`)
    out.push(`  ${t.dim('$')} ${t.muted(cmd)} ${t.dim('·')} ${code}`)
  }
  if (r.files.length && r.checkpoint) out.push('  ' + t.dim('/undo puts these files back'))
  out.push('  ' + formatStatusLine(r, t, { context: opts.context, stopReason: opts.stopReason }))
  return out
}

export function formatStats(s: SessionStats, t: Theme): string[] {
  const totalIn = s.inputTokens + s.cacheReadTokens + s.cacheWriteTokens
  const cached = totalIn ? Math.round((s.cacheReadTokens / totalIn) * 100) : 0
  const ctxPct = s.contextWindow ? Math.min(100, Math.round((s.contextTokens / s.contextWindow) * 100)) : 0
  const bar = meter(ctxPct, 20)
  const k = (x: string) => t.dim(x.padEnd(8))
  return [
    `${k('model')}${s.model} ${t.dim('·')} effort ${s.effort} ${t.dim('·')} mode ${s.permissionMode}`,
    `${k('spent')}${fmtCost(s.costUsd)} ${t.dim(`over ${s.turns} turn${s.turns === 1 ? '' : 's'}`)}`,
    `${k('tokens')}${fmtTokens(totalIn)} in ${t.dim(`(${cached}% cached, ${fmtTokens(s.cacheWriteTokens)} written to cache)`)} ${t.dim('·')} ${fmtTokens(s.outputTokens)} out`,
    `${k('context')}${t.accent(bar)} ${fmtTokens(s.contextTokens)} ${t.dim(`of ${fmtTokens(s.contextWindow)} (${ctxPct}%)`)}`,
  ]
}

function meter(pct: number, width: number): string {
  const full = Math.round((pct / 100) * width)
  return '▰'.repeat(full) + '▱'.repeat(Math.max(0, width - full))
}

export function formatPlan(items: PlanItem[], t: Theme, opts: { width?: number } = {}): string[] {
  const width = opts.width ?? 100
  if (!items.length) return [t.dim('no plan yet')]
  const done = items.filter((i) => i.status === 'completed').length
  const out = [t.dim(`plan · ${done} of ${items.length} done`)]
  for (const i of items) {
    const text = truncate(i.content.replace(/\s+/g, ' '), Math.max(20, width - 6))
    if (i.status === 'completed') out.push(`  ${t.dim(GLYPH.done)} ${t.paint(text, { fg: 'dim', strike: true })}`)
    else if (i.status === 'in_progress') out.push(`  ${t.accent(GLYPH.active)} ${t.accent(text)}`)
    else out.push(`  ${t.dim(GLYPH.pending)} ${text}`)
  }
  return out
}

export function formatRestore(r: RestoreResult, t: Theme, opts: { max?: number } = {}): string[] {
  const max = opts.max ?? 12
  if (!r.restored.length && !r.removed.length) return [t.dim('nothing needed restoring; the files already matched')]
  const out: string[] = []
  const list = (paths: string[]) => (paths.length > max ? [...paths.slice(0, max - 1), `… ${paths.length - max + 1} more`] : paths)
  if (r.restored.length) {
    out.push(`restored ${r.restored.length} file${r.restored.length === 1 ? '' : 's'}`)
    for (const p of list(r.restored)) out.push('  ' + t.dim(p))
  }
  if (r.removed.length) {
    out.push(`removed ${r.removed.length} file${r.removed.length === 1 ? '' : 's'} that didn't exist then`)
    for (const p of list(r.removed)) out.push('  ' + t.dim(p))
  }
  return out
}
