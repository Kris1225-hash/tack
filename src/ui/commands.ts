// slash commands: the table, parsing, "did you mean", and argument helpers. pure.
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { extname, isAbsolute, resolve } from 'node:path'
import type { Effort, PermissionMode } from '../types.ts'
import type { Theme } from './theme.ts'

export interface SlashCommand {
  name: string
  aliases?: string[]
  args?: string
  help: string
  /** fine to run while a turn is in flight */
  whileBusy: boolean
}

export const EFFORT_LEVELS: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max']
export const PERMISSION_MODES: PermissionMode[] = ['plan', 'ask', 'auto', 'review', 'trusted', 'yolo']

export const MODE_HELP: Record<PermissionMode, string> = {
  plan: 'read-only; anything that would change something is blocked',
  ask: "asks before anything that isn't a read",
  auto: 'reads and workspace edits run free (checkpointed); everything else asks',
  review: 'like auto, but a reviewer model (sonnet 5.5) answers the prompts for you, with reasons',
  trusted: 'local processes run free too; outward or destructive steps ask',
  yolo: 'nothing asks. for throwaway vms and sandboxes',
}

export const COMMANDS: SlashCommand[] = [
  { name: 'help', help: 'this list', whileBusy: true },
  { name: 'effort', args: '<low|medium|high|xhigh|max>', help: 'how hard the model works. cache-safe; applies from your next message', whileBusy: true },
  { name: 'model', args: '[id]', help: 'pick from the models your key can use, or switch to one (the prompt cache starts over)', whileBusy: true },
  { name: 'fast', args: '[on|off]', help: 'fast mode: ~2.5x faster output at premium prices (opus 5.5, fable/mythos 5.2)', whileBusy: true },
  { name: 'mode', args: '<plan|ask|auto|review|trusted|yolo>', help: 'what runs without asking (review: a reviewer model answers for you)', whileBusy: true },
  { name: 'undo', help: 'put files back the way they were before the last turn that changed them', whileBusy: false },
  { name: 'rewind', help: 'pick an earlier checkpoint and restore the files to it', whileBusy: false },
  { name: 'diff', help: 'files changed this session', whileBusy: true },
  { name: 'cost', aliases: ['stats'], help: 'tokens, cost and context use', whileBusy: true },
  { name: 'plan', help: "show the agent's current plan", whileBusy: true },
  { name: 'image', args: '<path…>', help: 'attach images to your next message (or ctrl+v an image from the clipboard)', whileBusy: true },
  { name: 'copy', args: '[n]', help: 'copy the last answer to the clipboard; /copy n copies its nth code block', whileBusy: true },
  { name: 'btw', args: '<question>', help: "ask a side question without interrupting: answered from the conversation so far, and it doesn't become part of it", whileBusy: true },
  { name: 'subagents', aliases: ['agents', 'subagent'], args: '[id] [message]', help: 'what the subagents are doing; pick one to see its steps or tell it something', whileBusy: true },
  { name: 'new', aliases: ['clear'], help: 'start a fresh session here (same model, effort and mode); the old one stays resumable', whileBusy: false },
  { name: 'sessions', help: 'how to list and resume sessions', whileBusy: true },
  { name: 'exit', aliases: ['quit'], help: 'leave (ctrl-d works too)', whileBusy: true },
]

export interface ParsedSlash {
  /** the command as typed (lowercased), without the slash */
  name: string
  args: string
  /** the matching command, or null when unknown */
  command: SlashCommand | null
}

/**
 * "/effort high" -> {name: 'effort', args: 'high'}. returns null when the line isn't a
 * command: no leading slash, a doubled slash ("//literal"), or a path ("/Users/me/x.png …")
 */
export function parseSlash(line: string): ParsedSlash | null {
  const s = line.trim()
  if (!s.startsWith('/') || s.startsWith('//')) return null
  const m = /^\/(\S*)(?:\s+([\s\S]*))?$/.exec(s)
  if (!m) return null
  const word = m[1]
  if (word.includes('/') || word.includes('.')) return null
  const name = word.toLowerCase()
  return { name, args: (m[2] ?? '').trim(), command: findCommand(name) }
}

/** exact name, alias, or a unique prefix ("/eff" -> effort) */
export function findCommand(name: string): SlashCommand | null {
  if (!name) return null
  const exact = COMMANDS.find((c) => c.name === name || c.aliases?.includes(name))
  if (exact) return exact
  const pre = COMMANDS.filter((c) => c.name.startsWith(name) || c.aliases?.some((a) => a.startsWith(name)))
  return pre.length === 1 ? pre[0] : null
}

/** the closest known command name, for "did you mean" */
export function suggestCommand(name: string): string | null {
  if (!name) return 'help'
  let best: { name: string; d: number } | null = null
  for (const c of COMMANDS) {
    for (const n of [c.name, ...(c.aliases ?? [])]) {
      const d = levenshtein(name, n)
      if (!best || d < best.d) best = { name: c.name, d }
    }
  }
  if (!best) return null
  return best.d <= Math.max(1, Math.floor(name.length / 2)) ? best.name : null
}

export function levenshtein(a: string, b: string): number {
  if (a === b) return 0
  if (!a.length) return b.length
  if (!b.length) return a.length
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    }
    prev = cur
  }
  return prev[b.length]
}

/** the `/help` block */
export function helpLines(t: Theme): string[] {
  const rows = COMMANDS.map((c) => {
    const head = `/${c.name}${c.args ? ' ' + c.args : ''}`
    return { head, help: c.help + (c.aliases?.length ? ` (also /${c.aliases.join(', /')})` : '') }
  })
  const w = Math.max(...rows.map((r) => r.head.length))
  return [
    ...rows.map((r) => `  ${t.accent(r.head.padEnd(w))}  ${t.dim(r.help)}`),
    `  ${t.accent('!<command>'.padEnd(w))}  ${t.dim('run it in your shell; claude sees the output with your next message')}`,
    '',
    t.dim('  type / for a live list of commands (↑↓ choose · tab completes · enter runs · esc hides)'),
    t.dim('  end a line with \\ to keep typing on the next one · multi-line pastes stay one message'),
    t.dim('  while the agent works, what you type reaches it at its next step · ctrl-c interrupts'),
  ]
}

/** tab completion for the readline prompt */
export function completeSlash(line: string): [string[], string] {
  if (!line.startsWith('/')) return [[], line]
  const sp = line.indexOf(' ')
  if (sp === -1) {
    const word = line.slice(1).toLowerCase()
    const hits = COMMANDS.flatMap((c) => [c.name, ...(c.aliases ?? [])])
      .filter((n) => n.startsWith(word))
      .map((n) => `/${n} `)
    return [hits, line]
  }
  const cmd = findCommand(line.slice(1, sp).toLowerCase())
  const arg = line.slice(sp + 1)
  const pool = cmd?.name === 'effort' ? EFFORT_LEVELS : cmd?.name === 'mode' ? PERMISSION_MODES : []
  const hits = pool.filter((p) => p.startsWith(arg.toLowerCase())).map((p) => `${line.slice(0, sp + 1)}${p}`)
  return [hits, line]
}

// ---------------------------------------------------------------- /image

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp'])

/**
 * split an argument string into paths, shell-style: quotes group, backslash escapes
 * (so a path dragged into the terminal, like /my\ shot.png, comes through whole)
 */
export function parsePathArgs(args: string): string[] {
  const out: string[] = []
  let cur = ''
  let quote: '"' | "'" | null = null
  let has = false
  for (let i = 0; i < args.length; i++) {
    const c = args[i]
    if (quote) {
      if (c === quote) quote = null
      else if (c === '\\' && quote === '"' && i + 1 < args.length) cur += args[++i]
      else cur += c
      continue
    }
    if (c === '"' || c === "'") {
      quote = c
      has = true
    } else if (c === '\\' && i + 1 < args.length) {
      cur += args[++i]
      has = true
    } else if (/\s/.test(c)) {
      if (has) out.push(cur)
      cur = ''
      has = false
    } else {
      cur += c
      has = true
    }
  }
  if (has) out.push(cur)
  return out
}

/** resolve one /image argument. relative paths are relative to where tack was started */
export function resolveImagePath(p: string, cwd: string): { ok: true; path: string } | { ok: false; error: string } {
  const expanded = p === '~' ? homedir() : p.startsWith('~/') ? resolve(homedir(), p.slice(2)) : p
  const abs = isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded)
  if (!existsSync(abs)) return { ok: false, error: `no file at ${p}` }
  try {
    if (!statSync(abs).isFile()) return { ok: false, error: `${p} is a directory, not an image` }
  } catch (err) {
    return { ok: false, error: `can't read ${p}: ${(err as Error).message}` }
  }
  if (!IMAGE_EXT.has(extname(abs).toLowerCase())) return { ok: false, error: `${p} isn't a png, jpeg, gif or webp image` }
  return { ok: true, path: abs }
}
