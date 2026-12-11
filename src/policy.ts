// permission policy: mode × effect table, user rules, and session approvals.
//
// precedence (highest first):
//   1. deny rule            -> deny, in every mode (yolo included)
//   2. yolo                 -> allow
//   3. ask rule             -> at least ask (plan-mode denials stay denials)
//   4. allow rule           -> allow, unless the call is destructive (or looks it) or the mode is plan
//   5. the base table       -> plan/ask/auto/trusted below
//   6. session approvals    -> turn a remaining 'ask' into 'allow', never for destructive calls
//
// rules are glob-ish strings (`*` = any run of characters). plain rules target the shell
// tool's `command`; `tool:<name-glob>` or `tool:<name-glob>(<json-glob>)` target any tool by
// name, optionally matching JSON.stringify(input). rule matching on command text is a
// convenience, not a sandbox (research/01: bash rules are easy to evade), so it fails toward
// asking: deny/ask rules match loosely, allow rules match strictly.
import { homedir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'
import { commandUnits } from './shellclass.ts'
import { isInside } from './tools/paths.ts'
import type { Classification, Effect, PermissionMode, Policy, Verdict } from './types.ts'

export interface ShellRules {
  allow: string[]
  ask: string[]
  deny: string[]
}

export interface PolicyDecision {
  verdict: Verdict
  /** why, in words fit for an approval prompt or a denial message */
  reason: string
}

const BASE: Record<PermissionMode, Record<Effect, Verdict>> = {
  plan: { read: 'allow', local: 'deny', process: 'deny', outward: 'deny', destructive: 'deny' },
  ask: { read: 'allow', local: 'ask', process: 'ask', outward: 'ask', destructive: 'ask' },
  auto: { read: 'allow', local: 'allow', process: 'ask', outward: 'ask', destructive: 'ask' },
  // review mode: same table as auto; the agent hands each 'ask' to the reviewer model instead of the human
  review: { read: 'allow', local: 'allow', process: 'ask', outward: 'ask', destructive: 'ask' },
  trusted: { read: 'allow', local: 'allow', process: 'allow', outward: 'ask', destructive: 'ask' },
  yolo: { read: 'allow', local: 'allow', process: 'allow', outward: 'allow', destructive: 'allow' },
}

/** tools whose input.command plain rules apply to */
const SHELL_TOOLS = new Set(['bash'])
/** leading words that run another command; stripped when looking for deny/ask matches */
const WRAPPERS = new Set(['sudo', 'doas', 'env', 'command', 'builtin', 'exec', 'nohup', 'time', 'nice', 'ionice', 'xargs', 'timeout', 'caffeinate'])
/** commands that only move the shell around; harmless in a chain */
const NAVIGATION = new Set(['cd', 'pushd', 'popd'])

interface Rule {
  source: string
  /** shell rules: matched against command text */
  command?: RegExp
  /** literal shell rule (no `*`): may match a whole chain verbatim */
  literal?: boolean
  /** tool rules */
  tool?: RegExp
  args?: RegExp
}

interface ShellFacts {
  /** whole command, whitespace-normalized */
  whole: string
  /** every simple command, including those inside $(...) and backticks */
  units: string[]
  /** the same commands as bash will run them (quotes removed, paths/wrappers/git options peeled), for deny/ask rules */
  canonical: string[]
}

const RANK: Record<Effect, number> = { read: 0, local: 1, process: 2, outward: 3, destructive: 4 }

export class PermissionPolicy implements Policy {
  readonly root: string
  #rules: Record<'allow' | 'ask' | 'deny', Rule[]>
  /**
   * display key -> the strongest effect the user approved under it. keys look like `bash: git push`
   * or `mcp__github__create_issue (outward)`. approving a `process` call never covers an `outward` one
   */
  #remembered = new Map<string, Effect>()

  constructor(root: string, rules: ShellRules) {
    this.root = root
    this.#rules = {
      allow: parseRules(rules?.allow),
      ask: parseRules(rules?.ask),
      deny: parseRules(rules?.deny),
    }
  }

  decide(tool: string, input: unknown, cls: Classification, mode: PermissionMode): Verdict {
    return this.evaluate(tool, input, cls, mode).verdict
  }

  /** decide, plus the reason (which rule or mode setting decided it) */
  evaluate(tool: string, input: unknown, cls: Classification, mode: PermissionMode): PolicyDecision {
    const m: PermissionMode = mode in BASE ? mode : 'ask'
    const shell = this.#shellFacts(tool, input)
    const what = cls?.reason ?? (shell ? shell.whole : `this ${tool} call`)

    const deny = this.#loose('deny', tool, input, shell)
    if (deny) return { verdict: 'deny', reason: `${deny}, which blocks it in every mode` }
    if (m === 'yolo') return { verdict: 'allow', reason: 'yolo mode allows everything no deny rule blocks' }

    let effect: Effect = isEffect(cls?.effect) ? cls.effect : 'destructive'
    let reason = baseReason(m, effect, what, isEffect(cls?.effect))
    // second line of defense behind the shell classifier: sudo, rm -r outside the workspace, ...
    const flagged = effect === 'destructive' ? undefined : shell?.units.find((u) => looksDestructive(u, this.root))
    if (flagged !== undefined) {
      effect = 'destructive'
      reason = `${m} mode asks before destructive effects, and \`${clip(flagged)}\` looks destructive`
      if (m === 'plan') reason = `plan mode is read-only, and \`${clip(flagged)}\` looks destructive`
    }
    let verdict = BASE[m][effect]
    const risky = effect === 'destructive'

    if (m !== 'plan' && !risky) {
      const allow = this.#strictAllow(tool, input, shell)
      if (allow) {
        verdict = 'allow'
        reason = allow
      }
    }
    const ask = this.#loose('ask', tool, input, shell)
    if (ask && verdict !== 'deny') {
      verdict = 'ask'
      reason = ask
    }
    if (verdict === 'ask' && !risky) {
      const keys = this.#keys(tool, effect, shell)
      if (keys.length && keys.every((k) => this.#remembered.has(k) && RANK[this.#remembered.get(k)!] >= RANK[effect])) {
        verdict = 'allow'
        reason = `allowed for this session (${keys.join(', ')})`
      }
    }
    return { verdict, reason }
  }

  /** the user chose "allow for this session". destructive calls are never remembered */
  remember(tool: string, input: unknown, cls: Classification): void {
    if (!isEffect(cls?.effect) || cls.effect === 'destructive') return
    const shell = this.#shellFacts(tool, input)
    if (shell && shell.units.some((u) => looksDestructive(u, this.root))) return
    for (const k of this.#keys(tool, cls.effect, shell)) {
      const had = this.#remembered.get(k)
      if (!had || RANK[cls.effect] > RANK[had]) this.#remembered.set(k, cls.effect)
    }
  }

  /** what "allow for this session" has covered so far, for the ui */
  remembered(): string[] {
    return [...this.#remembered.keys()]
  }

  /** forget session approvals (e.g. /permissions reset) */
  forget(): void {
    this.#remembered.clear()
  }

  // ---------------------------------------------------------------- matching

  #shellFacts(tool: string, input: unknown): ShellFacts | null {
    if (!SHELL_TOOLS.has(tool)) return null
    const command = (input as { command?: unknown } | null)?.command
    if (typeof command !== 'string' || !command.trim()) return null
    let canonical: string[] = []
    try {
      canonical = commandUnits(command).map(normalizeSpace)
    } catch {
      /* the text forms still apply */
    }
    return { whole: normalizeSpace(command), units: shellUnits(command), canonical }
  }

  /** first deny/ask rule that matches anything in the call: the whole command or any unit, raw or unwrapped */
  #loose(kind: 'deny' | 'ask', tool: string, input: unknown, shell: ShellFacts | null): string | null {
    const rules = this.#rules[kind]
    if (!rules.length) return null
    let subjects: string[] | null = null
    for (const rule of rules) {
      if (rule.tool) {
        if (matchesTool(rule, tool, input)) return `${kind} rule \`${rule.source}\` matched ${tool}`
        continue
      }
      if (!shell) continue
      subjects ??= this.#looseSubjects(shell)
      const hit = subjects.find((s) => rule.command!.test(s))
      if (hit !== undefined) return `${kind} rule \`${rule.source}\` matched \`${clip(hit)}\``
    }
    return null
  }

  #looseSubjects(shell: ShellFacts): string[] {
    const out = new Set<string>([shell.whole, this.#rel(shell.whole)])
    for (const u of shell.units) {
      for (const v of [u, stripEnv(u), unwrap(u)]) {
        out.add(v)
        out.add(this.#rel(v))
      }
    }
    for (const u of shell.canonical) {
      out.add(u)
      out.add(this.#rel(u))
    }
    out.delete('')
    return [...out]
  }

  /** an allow rule applies only if it covers every simple command in the call */
  #strictAllow(tool: string, input: unknown, shell: ShellFacts | null): string | null {
    const rules = this.#rules.allow
    if (!rules.length) return null
    for (const rule of rules) {
      if (rule.tool && matchesTool(rule, tool, input)) return `allow rule \`${rule.source}\` matched ${tool}`
    }
    if (!shell) return null
    const shellRules = rules.filter((r) => r.command)
    // a literal rule (no wildcard) may spell out a whole chain
    for (const rule of shellRules) {
      if (rule.literal && (rule.command!.test(shell.whole) || rule.command!.test(this.#rel(shell.whole)))) {
        return `allow rule \`${rule.source}\` matched`
      }
    }
    const used = new Set<string>()
    let real = 0
    for (const unit of shell.units) {
      if (NAVIGATION.has(firstWord(unit))) continue
      real++
      const rule = shellRules.find((r) => r.command!.test(unit) || r.command!.test(this.#rel(unit)))
      if (!rule) return null
      used.add(rule.source)
    }
    return real ? `allow rule${used.size > 1 ? 's' : ''} ${[...used].map((s) => `\`${s}\``).join(', ')} matched` : null
  }

  /** session keys: the first two words of each simple command for the shell, tool + effect otherwise */
  #keys(tool: string, effect: Effect, shell: ShellFacts | null): string[] {
    if (!shell) return [`${tool} (${effect})`]
    const keys = new Set<string>()
    for (const unit of shell.units) {
      const w = words(unit)
      if (!w.length || NAVIGATION.has(w[0])) continue
      // `curl -X POST url`: a flag in second place says little, so the key runs on to the next two plain words
      let n = 2
      if (w[1]?.startsWith('-')) {
        let plain = 0
        for (n = 1; n < w.length && n < 5 && plain < 2; n++) if (!w[n].startsWith('-')) plain++
      }
      keys.add(`${tool}: ${w.slice(0, n).join(' ')}`)
    }
    if (!keys.size) keys.add(`${tool}: ${shell.whole}`)
    return [...keys]
  }

  /** the same text with in-workspace absolute paths made relative, so rules can be written relative */
  #rel(text: string): string {
    if (!this.root || this.root === '/' || !text.includes(this.root)) return text
    return text.split(this.root + '/').join('').replace(new RegExp(escapeRe(this.root) + `(?=$|[\\s'"/;|&)])`, 'g'), '.')
  }
}

// ---------------------------------------------------------------- rules

function parseRules(list: string[] | undefined): Rule[] {
  const out: Rule[] = []
  for (const raw of list ?? []) {
    if (typeof raw !== 'string') continue
    const source = raw.trim()
    if (!source) continue
    if (source.startsWith('tool:')) {
      const body = source.slice(5).trim()
      const m = /^([^(]+)\(([\s\S]*)\)$/.exec(body)
      const name = (m ? m[1] : body).trim()
      if (!name) continue
      out.push({ source, tool: glob(name), args: m ? glob(m[2], false) : undefined })
    } else {
      const pattern = normalizeSpace(source)
      out.push({ source, command: glob(pattern), literal: !pattern.includes('*') })
    }
  }
  return out
}

/** `*` = any run of characters; everything else literal. a trailing ` *` also matches nothing ("git push *" covers "git push") */
function glob(pattern: string, optionalTail = true): RegExp {
  let tail = ''
  let body = pattern
  if (optionalTail && body.endsWith(' *') && body.length > 2) {
    body = body.slice(0, -2)
    tail = '(?: [\\s\\S]*)?'
  }
  const re = body.split('*').map(escapeRe).join('[\\s\\S]*')
  return new RegExp(`^${re}${tail}$`)
}

function matchesTool(rule: Rule, tool: string, input: unknown): boolean {
  if (!rule.tool!.test(tool)) return false
  if (!rule.args) return true
  let json: string
  try {
    json = JSON.stringify(input) ?? ''
  } catch {
    return false
  }
  return rule.args.test(json)
}

// ---------------------------------------------------------------- shell text

/** split a command into simple commands: on && || | ; & and newlines outside quotes, recursing into $(...) and `...` */
export function shellUnits(command: string, depth = 0): string[] {
  const units: string[] = []
  const { segments, subs } = splitChain(command)
  for (const s of segments) {
    const u = trimGroup(s)
    if (u) units.push(u)
  }
  if (depth < 6) for (const sub of subs) units.push(...shellUnits(sub, depth + 1))
  return units
}

function splitChain(cmd: string): { segments: string[]; subs: string[] } {
  const segments: string[] = []
  const subs: string[] = []
  let cur = ''
  let quote: '"' | "'" | null = null
  const flush = () => {
    const t = cur.trim()
    if (t) segments.push(t)
    cur = ''
  }
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]
    if (quote === "'") {
      cur += c
      if (c === "'") quote = null
      continue
    }
    if (c === '\\') {
      cur += c + (cmd[i + 1] ?? '')
      i++
      continue
    }
    if (c === '$' && cmd[i + 1] === '(') {
      const end = closeParen(cmd, i + 1)
      subs.push(cmd.slice(i + 2, end))
      cur += cmd.slice(i, end + 1)
      i = end
      continue
    }
    if (c === '`') {
      let end = i + 1
      while (end < cmd.length && cmd[end] !== '`') end += cmd[end] === '\\' ? 2 : 1
      subs.push(cmd.slice(i + 1, end))
      cur += cmd.slice(i, end + 1)
      i = end
      continue
    }
    if (quote === '"') {
      cur += c
      if (c === '"') quote = null
      continue
    }
    if (c === '"' || c === "'") {
      quote = c
      cur += c
      continue
    }
    if (c === ';' || c === '\n') {
      flush()
      continue
    }
    if (c === '&') {
      if (cmd[i + 1] === '&') {
        flush()
        i++
      } else if (cmd[i - 1] === '>' || cmd[i - 1] === '<' || cmd[i + 1] === '>') {
        cur += c // 2>&1, &>file, <&3
      } else {
        flush() // backgrounding
      }
      continue
    }
    if (c === '|') {
      if (cmd[i - 1] === '>') {
        cur += c // >| clobber redirect
        continue
      }
      if (cmd[i + 1] === '|' || cmd[i + 1] === '&') i++
      flush()
      continue
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      if (cur && !cur.endsWith(' ')) cur += ' '
      continue
    }
    cur += c
  }
  flush()
  return { segments, subs }
}

/** index of the `)` closing the `(` at `open` (or the end of the string when unbalanced) */
function closeParen(s: string, open: number): number {
  let depth = 0
  let q: string | null = null
  for (let i = open; i < s.length; i++) {
    const c = s[i]
    if (q) {
      if (c === '\\' && q === '"') i++
      else if (c === q) q = null
      continue
    }
    if (c === '\\') {
      i++
      continue
    }
    if (c === "'" || c === '"') q = c
    else if (c === '(') depth++
    else if (c === ')' && --depth === 0) return i
  }
  return s.length
}

/** drop subshell/group punctuation around a segment: `(cd x` -> `cd x`, `npm test)` -> `npm test` */
function trimGroup(s: string): string {
  const opens = (t: string) => count(t, '(') + count(t, '{')
  const closes = (t: string) => count(t, ')') + count(t, '}')
  let t = s.trim()
  for (let guard = 0; guard < 8; guard++) {
    const before = t
    if (t.startsWith('! ')) t = t.slice(2).trim()
    if (/^[({]/.test(t) && opens(t) > closes(t)) t = t.slice(1).trim()
    if (/[)}]$/.test(t) && closes(t) > opens(t)) t = t.slice(0, -1).trim()
    if (t === before) break
  }
  return t
}

function count(s: string, ch: string): number {
  let n = 0
  for (const c of s) if (c === ch) n++
  return n
}

/** words, quote-aware (quotes kept in the word) */
function words(unit: string): string[] {
  const out: string[] = []
  let cur = ''
  let q: string | null = null
  for (let i = 0; i < unit.length; i++) {
    const c = unit[i]
    if (q) {
      cur += c
      if (c === q) q = null
      continue
    }
    if (c === '\\') {
      cur += c + (unit[i + 1] ?? '')
      i++
      continue
    }
    if (c === '"' || c === "'") q = c
    if (c === ' ') {
      if (cur) out.push(cur)
      cur = ''
      continue
    }
    cur += c
  }
  if (cur) out.push(cur)
  return out
}

function firstWord(unit: string): string {
  return words(stripEnv(unit))[0] ?? ''
}

const ENV_PREFIX = /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"(?:[^"\\]|\\.)*"|[^\s'"]*)\s+)+/

function stripEnv(unit: string): string {
  return unit.replace(ENV_PREFIX, '')
}

/** strip env assignments and wrapper commands (sudo, env, nohup, ...) with their flags */
function unwrap(unit: string): string {
  let cur = stripEnv(unit)
  for (let guard = 0; guard < 6; guard++) {
    const next = unwrapOnce(cur)
    if (next === cur) break
    cur = next
  }
  return cur
}

/** strip one wrapper command (and its flags) from the front, if there is one */
function unwrapOnce(unit: string): string {
  let w = words(stripEnv(unit))
  if (!w.length || !WRAPPERS.has(w[0])) return unit
  w = w.slice(1)
  while (w.length && (w[0].startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0]) || /^\d+[smhd]?$/.test(w[0]))) w = w.slice(1)
  return w.join(' ')
}

/**
 * a second line of defense behind the shell tool's classifier: calls an allow rule or a
 * session approval must never wave through, even if they arrive classified as milder
 */
function looksDestructive(unit: string, root: string): boolean {
  const w = words(stripEnv(unit))
  const cmd = w[0] ?? ''
  if (['sudo', 'doas', 'su', 'pkexec', 'run0'].includes(cmd)) return true
  if (/^mkfs(\.|$)/.test(cmd) || cmd === 'diskutil' || cmd === 'fdisk' || cmd === 'parted') return true
  if (cmd === 'dd' && w.some((a) => /^of=\/dev\//.test(a))) return true
  const inner = unwrapOnce(unit)
  if (inner !== unit && inner && looksDestructive(inner, root)) return true
  if (cmd === 'rm' || cmd === 'chmod' || cmd === 'chown') {
    const flags = w.slice(1).filter((a) => a.startsWith('-')).join('')
    const recursive = cmd === 'rm' ? /r|R|-recursive/.test(flags) : /R|-recursive/.test(flags)
    if (!recursive) return false
    return w.slice(1).some((a) => !a.startsWith('-') && outsideRoot(a, root))
  }
  return false
}

function outsideRoot(arg: string, root: string): boolean {
  const a = arg.replace(/^['"]|['"]$/g, '')
  if (!a) return false
  let abs: string
  if (a === '~' || a.startsWith('~/')) abs = resolve(homedir(), a.slice(2))
  else if (a.startsWith('$HOME') || a.startsWith('${HOME}')) abs = resolve(homedir(), a.replace(/^\$\{?HOME\}?\/?/, ''))
  else if (a.startsWith('$') || a.startsWith('~')) return true // unknown expansion: assume the worst
  else abs = isAbsolute(a) ? resolve(a) : resolve(root || '/', a)
  return !root || !isInside(root, abs) || abs === resolve(root)
}

/** collapse whitespace outside quotes, so `git  push` and `git push` read the same */
function normalizeSpace(s: string): string {
  let out = ''
  let q: string | null = null
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (q) {
      out += c
      if (c === '\\' && q === '"') {
        out += s[i + 1] ?? ''
        i++
      } else if (c === q) q = null
      continue
    }
    if (c === '\\') {
      out += c + (s[i + 1] ?? '')
      i++
      continue
    }
    if (c === '"' || c === "'") q = c
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n') {
      if (out && !out.endsWith(' ')) out += ' '
      continue
    }
    out += c
  }
  return out.trim()
}

function baseReason(mode: PermissionMode, effect: Effect, what: string, known: boolean): string {
  const kind = known ? `${effect} effects` : 'calls with an unknown effect (treated as destructive)'
  const verdict = BASE[mode][effect]
  if (mode === 'plan' && verdict === 'deny') return `plan mode is read-only, and ${clip(what)} has ${effect} effects`
  if (verdict === 'allow') return `${mode} mode allows ${kind}`
  return `${mode} mode asks before ${kind}`
}

function isEffect(e: unknown): e is Effect {
  return e === 'read' || e === 'local' || e === 'process' || e === 'outward' || e === 'destructive'
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
}

function clip(s: string, n = 120): string {
  return s.length > n ? s.slice(0, n - 1) + '…' : s
}
