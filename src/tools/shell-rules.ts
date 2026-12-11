// shared helpers + filesystem/system rules for src/shellclass.ts.
import { lstatSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import type { Effect } from '../types.ts'
import { displayPath, isInside, resolvePath } from './paths.ts'
import type { SimpleCommand, Word } from './shell-parse.ts'

export interface V {
  effect: Effect
  reason?: string
  paths: string[]
  /** runs as root (sudo, su, doas, pkexec…) or can't be checked: only a human may approve it */
  privileged?: string
  /** on the hard-deny list (rm -rf /, dd to a disk, mkfs…): a human has to type the command back */
  catastrophic?: string
  /** the part to type back: the one simple command that's on the list, as written */
  confirm?: string
}

/** classification state for one command chain */
export interface Ctx {
  root: string
  /** cwd for resolving relative paths; `cd` earlier in the chain moves it */
  cwd: string
  depth: number
  /** a virtualenv was activated earlier in this chain */
  venv: boolean
  /** the whole command string, for raw-text checks (sql in heredocs etc) */
  src: string
  /** shell variables assigned literally earlier in this command (null = assigned, value unknown) */
  vars: Map<string, string | null>
  /** absolute paths that a downloader (curl -o, wget) wrote earlier in this command */
  downloaded: Set<string>
  /** the session's scratch dir: the agent's own space, writes there are free */
  scratch?: string
  /** aliases defined earlier in this command (`alias s=sudo; s …`) */
  aliases: Map<string, string>
  /** symlinks made earlier in this command (`ln -s ~ l && rm -rf l/`): link path → where it points */
  links: Map<string, string>
  /** classify a nested command string (bash -c, eval, $(..)) */
  recurse(src: string): V
  /** classify a word list as one simple command (find -exec, xargs, wrappers) */
  dispatch(words: Word[], cmd: SimpleCommand, prev: SimpleCommand[]): V
}

/** what a rule gets */
export interface Call {
  name: string
  /** words after the command name */
  args: Word[]
  words: Word[]
  cmd: SimpleCommand
  /** earlier commands in the same pipeline (`a | b | this`) */
  prev: SimpleCommand[]
}

export type Rule = (c: Call, x: Ctx) => V

const RANK: Record<Effect, number> = { read: 0, local: 1, process: 2, outward: 3, destructive: 4 }

export function v(effect: Effect, reason?: string, paths: string[] = []): V {
  return { effect, reason, paths }
}

/** a verdict only a human can approve: sudo and friends, or a command tack can't check */
export function privileged(effect: Effect, reason: string): V {
  return { effect, reason, paths: [], privileged: reason }
}

/** a nested verdict worth surfacing: it does more than read and write the workspace, or it carries a guard flag */
export function notable(r: V): boolean {
  return (r.effect !== 'read' && r.effect !== 'local') || !!r.privileged || !!r.catastrophic
}

/** a verdict on the hard-deny list: the human has to type the command back */
export function catastrophic(reason: string, confirm?: string): V {
  return { effect: 'destructive', reason, paths: [], catastrophic: reason, ...(confirm ? { confirm } : {}) }
}

/** copy the guard flags of `from` onto `to` (rules that rebuild a verdict from a nested one) */
export function carry(to: V, from: V | null | undefined): V {
  if (!from?.privileged && !from?.catastrophic) return to
  const out: V = { ...to, privileged: to.privileged ?? from.privileged, catastrophic: to.catastrophic ?? from.catastrophic }
  const confirm = to.catastrophic ? to.confirm : from.confirm
  if (confirm) out.confirm = confirm
  return out
}

/** the stronger of two verdicts (the first wins ties); paths are merged, and the guard flags are never lost */
export function max(a: V, b: V): V {
  const paths = b.paths.length ? [...a.paths, ...b.paths] : a.paths
  const out: V = RANK[b.effect] > RANK[a.effect] ? { effect: b.effect, reason: b.reason ?? a.reason, paths } : { effect: a.effect, reason: a.reason ?? (RANK[b.effect] === RANK[a.effect] ? b.reason : undefined), paths }
  const p = a.privileged ?? b.privileged
  const c = a.catastrophic ?? b.catastrophic
  if (p) out.privileged = p
  if (c) out.catastrophic = c
  const confirm = a.catastrophic ? a.confirm : b.confirm
  if (c && confirm) out.confirm = confirm
  return out
}

export function word(text: string): Word {
  return { text, dynamic: false, quoted: false, raw: text }
}

export function isFlag(w: Word): boolean {
  return w.text.startsWith('-') && w.text.length > 1 && !w.quoted
}

/** positional args: words that aren't options, honoring `--`. `valued` lists options that take a separate value */
export function positionals(args: Word[], valued: string[] = []): Word[] {
  const out: Word[] = []
  let opts = true
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (opts && a.text === '--' && !a.quoted) {
      opts = false
      continue
    }
    if (opts && isFlag(a)) {
      if (valued.includes(a.text)) i++
      continue
    }
    out.push(a)
  }
  return out
}

/** value of an option given as `-o v`, `-ov`, `--opt v` or `--opt=v` */
export function optValue(args: Word[], short: string[], long: string[] = []): Word | undefined {
  for (let i = 0; i < args.length; i++) {
    const t = args[i].text
    if (args[i].quoted) continue
    for (const l of long) {
      if (t === l) return args[i + 1]
      if (t.startsWith(l + '=')) return { ...args[i], text: t.slice(l.length + 1) }
    }
    for (const s of short) {
      if (t === s) return args[i + 1]
      if (s.length === 2 && t.startsWith(s) && !t.startsWith('--')) return { ...args[i], text: t.slice(2) }
    }
  }
  return undefined
}

/** true if any arg is one of the given flags (short flags also match inside clusters like -rf) */
export function hasFlag(args: Word[], short: string, long: string[] = []): boolean {
  for (const a of args) {
    if (a.quoted) continue
    const t = a.text
    if (t === '--') return false
    if (long.some((l) => t === l || t.startsWith(l + '='))) return true
    if (short && /^-[A-Za-z0-9]+$/.test(t) && [...short].some((ch) => t.slice(1).includes(ch))) return true
  }
  return false
}

export function lower(ws: Word[]): string[] {
  return ws.map((w) => w.text.toLowerCase())
}

/** short rendering of a command for reasons: name, a few flags, and the word in focus */
export function render(c: Call, focus?: Word, maxFlags = 3): string {
  const parts = [c.name]
  let flags = 0
  for (const a of c.args) {
    if (a === focus) break
    if (isFlag(a) && flags < maxFlags) {
      parts.push(a.raw)
      flags++
    } else if (!focus && !isFlag(a) && parts.length < 3) parts.push(a.raw)
  }
  if (focus) parts.push(focus.raw)
  const s = parts.join(' ')
  return s.length > 80 ? s.slice(0, 77) + '…' : s
}

// ---------------------------------------------------------------- paths

/** placeholder inside a directory for "some item the command finds there" (xargs, find -exec) */
export const ITEM = '\u0000item'

/** absolute path for a word, or null when it depends on a runtime value */
export function resolveWord(w: Word, x: Ctx): string | null {
  let t = w.text
  // variables assigned a literal earlier in this command (S=/tmp/x; … > $S/out) are known
  if (w.dynamic && /\$/.test(t) && !/[`]|\$\(/.test(t)) {
    let unknown = false
    const subst = t.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, a: string | undefined, b: string | undefined) => {
      const name = (a ?? b)!
      if (name === 'HOME' || name === 'PWD') return m
      const val = x.vars.get(name)
      if (val === undefined || val === null || /[$`]/.test(val)) {
        unknown = true
        return m
      }
      return val
    })
    if (!unknown && subst !== t) {
      t = subst
      if (!/\$/.test(t)) w = { ...w, text: t, dynamic: false }
    }
  }
  if (w.dynamic) {
    const m = /^(\$HOME|\$\{HOME\}|\$PWD|\$\{PWD\})(\/.*)?$/.exec(t)
    if (!m) return null
    const base = m[1].includes('HOME') ? homedir() : x.cwd
    if (/[$`]/.test(m[2] ?? '')) return null
    t = base + (m[2] ?? '')
  }
  if (t === '') return null
  if (t === '~' || t.startsWith('~/')) return resolvePath(x.root, t)
  if (t.startsWith('~')) return null // ~user
  return resolve(x.cwd, t)
}

export const HARMLESS_DEV = /^\/dev\/(null|zero|stdout|stderr|stdin|tty|fd\/\d+|random|urandom)$/
export const DISK_DEV = /^\/dev\/r?(sd|hd|vd|xvd|nvme|disk|mmcblk|md|dm-|loop)/

export type Touch = 'write' | 'remove' | 'remove-tree' | 'chmod-tree' | 'truncate'

/**
 * the effect of one command touching one path. `label` names the command and path,
 * e.g. "rm -rf ~/foo", and starts every reason
 */
/** a path through a symlink this same command made earlier: they don't exist yet, so the disk can't say */
export function followLinks(abs: string, x: Ctx): string {
  for (const [link, target] of x.links) if (abs === link || abs.startsWith(link + '/')) return target + abs.slice(link.length)
  return abs
}

export function touch(w: Word, x: Ctx, kind: Touch, label: string): V {
  const raw = resolveWord(w, x)
  // removing `l` removes the link itself; `l/` and `l/x` go through it
  const lexical = raw === null ? null : kind === 'remove' || kind === 'remove-tree' ? (x.links.has(raw) && !/\/$/.test(w.text) ? raw : followLinks(raw, x)) : followLinks(raw, x)
  if (lexical === null) {
    if (kind === 'remove-tree') return v('destructive', `${label} deletes a path that isn't known until it runs`)
    return v('process', `${label} touches a path that isn't known until it runs`)
  }
  // judge where the write really lands: a symlink inside the workspace can point anywhere.
  // removing a path removes the link itself, so its last component isn't followed
  const follow = !(kind === 'remove' || kind === 'remove-tree') || /\/$/.test(w.text)
  const abs = lexical.endsWith(ITEM) ? join(realOf(dirname(lexical), true), ITEM) : realOf(lexical, follow)
  const clean = abs.endsWith(ITEM) ? dirname(abs) : abs
  const root = realOf(x.root)
  if (HARMLESS_DEV.test(clean)) return v('read')
  if (DISK_DEV.test(clean)) return catastrophic(`${label} writes straight to a disk device (${clean})`)
  const home = homedir()
  if (x.scratch && isInside(realOf(x.scratch), clean)) return v('local', undefined, [clean])
  if (!isInside(root, clean)) {
    switch (kind) {
      case 'remove-tree':
        return v('destructive', `${label} deletes outside the workspace`, [clean])
      case 'truncate':
        return v('destructive', `${label} truncates a file outside the workspace`, [clean])
      case 'chmod-tree':
        if (clean === '/' || clean === home || clean === dirname(home)) return v('destructive', `${label} changes permissions across ${displayPath(root, clean)}`, [clean])
        return v('process', `${label} changes permissions outside the workspace`, [clean])
      case 'remove':
        return v('process', `${label} deletes outside the workspace`, [clean])
      default:
        return v('process', `${label} writes outside the workspace`, [clean])
    }
  }
  if (kind === 'remove-tree' && !abs.endsWith(ITEM)) {
    if (clean === root) return v('destructive', `${label} deletes the whole workspace`, [clean])
    if (basename(clean).toLowerCase() === '.git') return v('destructive', `${label} deletes git history, which checkpoints don't cover`, [clean])
  }
  // the repo's own metadata (hooks, config, refs) isn't in any snapshot; a hook written here runs on the next commit
  if (kind === 'write' || kind === 'truncate') {
    // a hard link to a file elsewhere: writing it changes that file too, and restoring re-creates only this name
    try {
      const st = lstatSync(clean)
      if (st.isFile() && st.nlink > 1) return v('process', `${label} writes a file with other hard links (possibly outside the workspace)`, [clean])
    } catch {
      /* new file */
    }
  }
  const inGit = relative(root, clean).split(sep).some((seg) => seg.toLowerCase() === '.git')
  if (inGit && !((kind === 'remove' || kind === 'remove-tree') && /\.lock$/.test(clean))) {
    return v('process', `${label} changes .git internals (hooks, config, refs), which checkpoints don't cover`, [clean])
  }
  return v('local', `${label} changes files in the workspace`, [clean])
}

/** abs with symlinks resolved as far as the path exists (the rest appended as is) */
export function realOf(abs: string, followLast = true): string {
  if (!followLast) {
    const parent = dirname(abs)
    return parent === abs ? abs : join(realOf(parent, true), basename(abs))
  }
  const tail: string[] = []
  let cur = abs
  for (;;) {
    try {
      return join(realpathSync(cur), ...tail)
    } catch {
      const parent = dirname(cur)
      if (parent === cur) return abs
      tail.unshift(basename(cur))
      cur = parent
    }
  }
}

/** an item somewhere under `dir` (what xargs / find -exec hand to a command) */
export function itemUnder(dir: string): Word {
  return { text: join(dir, ITEM), dynamic: false, quoted: false, raw: '{}' }
}

// ---------------------------------------------------------------- filesystem rules

export const rm: Rule = (c, x) => {
  const tree = c.name !== 'rmdir' && c.name !== 'unlink' && hasFlag(c.args, 'rR', ['--recursive'])
  let out = v('local', `${render(c)} deletes files in the workspace`)
  const targets = positionals(c.args)
  if (!targets.length) return out
  out = v('read')
  for (const t of targets) out = max(out, touch(t, x, tree ? 'remove-tree' : 'remove', render(c, t)))
  return out
}

/** cp-like: only the destination is written (-t dir, or the last positional) */
export function copyLike(valued: string[]): Rule {
  return (c, x) => {
    const t = optValue(c.args, ['-t'], ['--target-directory'])
    const pos = positionals(c.args, valued)
    const dest = t ?? (pos.length >= 2 ? pos[pos.length - 1] : undefined)
    if (!dest) return v('local', `runs ${render(c)}`)
    return touch(dest, x, 'write', render(c, dest))
  }
}

export const mv: Rule = (c, x) => {
  const pos = positionals(c.args, ['-S', '--suffix'])
  const t = optValue(c.args, ['-t'], ['--target-directory'])
  let out = v('read')
  for (const p of t ? [...pos, t] : pos) out = max(out, touch(p, x, p === pos[pos.length - 1] || p === t ? 'write' : 'remove', render(c, p)))
  return out.effect === 'read' ? v('local', `runs ${render(c)}`) : out
}

/** every positional is a written path (mkdir, touch, tee, ...). `skip` positionals come first (chmod's mode) */
export function writesAll(valued: string[] = [], skip = 0, kind: Touch = 'write'): Rule {
  return (c, x) => {
    const pos = positionals(c.args, valued).slice(c.args.some((a) => a.text.startsWith('--reference')) ? 0 : skip)
    let out = v('read')
    for (const p of pos) out = max(out, touch(p, x, kind, render(c, p)))
    return out.effect === 'read' && !pos.length ? v('local', `runs ${render(c)}`) : out
  }
}

export const chmodLike: Rule = (c, x) => {
  const tree = hasFlag(c.args, 'R', ['--recursive'])
  return writesAll(['--reference'], 1, tree ? 'chmod-tree' : 'write')(c, x)
}

export const truncate: Rule = (c, x) => writesAll(['-s', '--size', '-r', '--reference'], 0, 'truncate')(c, x)

export const dd: Rule = (c, x) => {
  const of = c.args.find((a) => a.text.startsWith('of='))
  if (!of) return v('local', `dd copies raw bytes`)
  const target = { ...of, text: of.text.slice(3) }
  const r = touch(target, x, 'write', `dd ${of.raw}`)
  if (r.effect === 'local' || r.effect === 'read') return r
  return v('destructive', `dd writes raw bytes to ${target.text}`, r.paths)
}

export const tar: Rule = (c, x) => {
  const first = c.args[0]?.text ?? ''
  const cluster = first.startsWith('-') ? '' : first // `tar xzf a.tgz`
  const has = (ch: string, long: string) => cluster.includes(ch) || hasFlag(c.args, ch, [long])
  if (has('x', '--extract') || has('x', '--get')) {
    const dir = optValue(c.args, ['-C'], ['--directory']) ?? word('.')
    return touch(dir, x, 'write', render(c, dir))
  }
  if (has('c', '--create') || has('r', '--append') || has('u', '--update')) {
    const f = optValue(c.args, ['-f'], ['--file']) ?? (cluster.includes('f') ? positionals(c.args.slice(1))[0] : undefined)
    if (f && f.text !== '-') return touch(f, x, 'write', render(c, f))
    return v('local', `runs ${render(c)}`)
  }
  if (has('t', '--list')) return v('read')
  return v('local', `runs ${render(c)}`)
}

export const unzip: Rule = (c, x) => {
  if (hasFlag(c.args, 'lvZ')) return v('read')
  const dir = optValue(c.args, ['-d']) ?? word('.')
  return touch(dir, x, 'write', render(c, dir))
}

export const find: Rule = (c, x) => {
  const roots: Word[] = []
  let i = 0
  for (; i < c.args.length; i++) {
    const t = c.args[i].text
    if ((t.startsWith('-') || t === '(' || t === '!') && !c.args[i].quoted) break
    roots.push(c.args[i])
  }
  if (!roots.length) roots.push(word('.'))
  let out = v('read')
  const label = (extra: string) => `find ${roots.map((r) => r.raw).join(' ')} ${extra}`.trim()
  for (; i < c.args.length; i++) {
    const t = c.args[i].text
    if (t === '-delete') {
      for (const r of roots) {
        const abs = resolveWord(r, x)
        out = max(out, touch(abs ? itemUnder(abs) : r, x, 'remove-tree', label('-delete')))
      }
    } else if (t === '-exec' || t === '-execdir' || t === '-ok' || t === '-okdir') {
      const inner: Word[] = []
      let j = i + 1
      for (; j < c.args.length && c.args[j].text !== ';' && c.args[j].text !== '+'; j++) inner.push(c.args[j])
      i = j
      for (const r of roots) {
        const abs = resolveWord(r, x)
        const item = abs ? itemUnder(abs).text : r.text
        const words = inner.map((w) => (w.text.includes('{}') ? { ...w, text: w.text.split('{}').join(item), dynamic: abs ? w.dynamic : true } : w))
        if (words.length) out = max(out, x.dispatch(words, c.cmd, []))
      }
    } else if (/^-f(print0?|printf|ls)$/.test(t) && c.args[i + 1]) {
      out = max(out, touch(c.args[i + 1], x, 'write', label(`${t} ${c.args[i + 1].raw}`)))
      i++
    }
  }
  return out
}

export const fd: Rule = (c, x) => {
  const idx = c.args.findIndex((a) => ['-x', '--exec', '-X', '--exec-batch'].includes(a.text))
  if (idx < 0) return v('read')
  const inner = c.args.slice(idx + 1).filter((w) => w.text !== ';')
  const item = itemUnder(x.cwd).text
  const words = inner.map((w) => (/\{[/.]*\}/.test(w.text) ? { ...w, text: w.text.replace(/\{[/.]*\}/g, item) } : w))
  return words.length ? x.dispatch(words, c.cmd, []) : v('read')
}

export const sed: Rule = (c, x) => {
  const inPlace = c.args.some((a) => !a.quoted && (/^-[a-zA-Z]*i/.test(a.text) && !a.text.startsWith('--') || a.text.startsWith('--in-place') || a.text === '-I'))
  const hasE = c.args.some((a) => a.text === '-e' || a.text === '-f' || a.text.startsWith('--expression') || a.text.startsWith('--file'))
  const pos = positionals(c.args, ['-e', '-f', '--expression', '--file', '-l'])
  // every -e script counts, not just the first
  const scripts: string[] = []
  if (hasE) {
    for (let i = 0; i < c.args.length; i++) {
      const t = c.args[i].text
      if (t === '-e' || t === '--expression') scripts.push(c.args[++i]?.text ?? '')
      else if (t.startsWith('--expression=')) scripts.push(t.slice(13))
      else if (/^-e./.test(t) && !c.args[i].quoted) scripts.push(t.slice(2))
    }
  }
  const script = hasE ? scripts.join('\n') : (pos[0]?.text ?? '')
  const files = hasE ? pos : pos.slice(1)
  let out = v('read')
  // commands may follow an address (`1,5w out`, `$w f`, `/re/w f`); `s///w f` writes, `s///e` and `e cmd` run commands (gnu sed)
  const addr = String.raw`(?:(?:\d+|\$|/(?:\\.|[^/\\])*/[IM]*)(?:\s*,\s*(?:\d+|\$|/(?:\\.|[^/\\])*/[IM]*|[+~]\d+))?|\d+~\d+)?\s*!?\s*`
  const writeCmd = new RegExp(String.raw`(?:^|[;\n{}])\s*${addr}[wW]\s*(\S[^\n;}]*)`, 'g')
  const execCmd = new RegExp(String.raw`(?:^|[;\n{}])\s*${addr}e(?:\s+([^\n;}]*)|(?=[;\n}]|$))`, 'g')
  const sCmd = /(?:^|[;\n{}]|\s)s(.)((?:\\.|(?!\1)[^\\])*)\1((?:\\.|(?!\1)[^\\])*)\1([gpIiMme0-9]*)(?:([wW])\s*(\S[^\n;}]*))?/g
  const targets: string[] = []
  const commands: string[] = []
  let runs = false
  for (const m of script.matchAll(writeCmd)) targets.push(m[1].trim())
  for (const m of script.matchAll(execCmd)) {
    runs = true
    if (m[1]?.trim()) commands.push(m[1].trim())
  }
  for (const m of script.matchAll(sCmd)) {
    // s///e runs the pattern space after the substitution: the replacement is the best guess at the command
    if (m[4].includes('e')) {
      runs = true
      if (m[3].trim()) commands.push(m[3].replace(/\\(.)/g, '$1'))
    }
    if (m[5] && m[6]) targets.push(m[6].trim())
  }
  if (runs) out = max(out, v('local', `the sed script runs commands (gnu sed e)`))
  for (const cmd of commands) out = max(out, x.recurse(cmd))
  for (const t of targets) {
    if (t === '/dev/stdout' || t === '/dev/stderr') continue
    out = max(out, touch({ text: t, dynamic: /[$`]/.test(t), quoted: false, raw: t }, x, 'write', `sed w ${t}`))
  }
  if (inPlace) {
    if (!files.length) return max(out, v('local', `${render(c)} edits files in place`))
    for (const f of files) out = max(out, touch(f, x, 'write', render(c, f)))
  }
  return out
}

export const awk: Rule = (c, x) => {
  if (c.args.some((a) => a.text === '-f' || a.text.startsWith('--file'))) return v('local', `${render(c)} runs an awk program file`)
  const pos = positionals(c.args, ['-v', '-F', '--assign', '--field-separator', '-i', '--include'])
  const prog = pos[0]?.text ?? ''
  if (/\bsystem\s*\(|\b(print|printf)\b[^;}]*?(>|\|)|\|\s*getline|"\s*\|&/.test(prog)) {
    let out = v('local', `the awk program writes files or runs commands`)
    // literal output files: print > "/path"
    for (const m of prog.matchAll(/\b(?:print|printf)\b[^;}]*?>>?\s*"([^"]+)"/g)) out = max(out, touch(word(m[1]), x, 'write', `awk print > "${m[1]}"`))
    // commands it runs: system("cmd"), print | "cmd", "cmd" | getline
    for (const m of prog.matchAll(/\bsystem\s*\(\s*"((?:[^"\\]|\\.)*)"|\|\s*"((?:[^"\\]|\\.)*)"|"((?:[^"\\]|\\.)*)"\s*\|/g)) {
      const cmd = m[1] ?? m[2] ?? m[3] ?? ''
      if (cmd.trim()) out = max(out, x.recurse(cmd))
    }
    return out
  }
  if (c.args.some((a, i) => (a.text === '-i' && c.args[i + 1]?.text === 'inplace') || a.text === '-iinplace')) {
    let out = v('read')
    for (const f of pos.slice(1)) out = max(out, touch(f, x, 'write', render(c, f)))
    return out
  }
  return v('read')
}

export const sort: Rule = (c, x) => {
  const o = optValue(c.args, ['-o'], ['--output'])
  return o ? touch(o, x, 'write', render(c, o)) : v('read')
}

export const uniq: Rule = (c, x) => {
  const pos = positionals(c.args, ['-f', '-s', '-w', '--skip-fields', '--skip-chars', '--check-chars'])
  return pos[1] ? touch(pos[1], x, 'write', render(c, pos[1])) : v('read')
}

export const yq: Rule = (c, x) => {
  if (!hasFlag(c.args, 'i', ['--inplace'])) return v('read')
  let out = v('read')
  for (const f of positionals(c.args).slice(1)) out = max(out, touch(f, x, 'write', render(c, f)))
  return out.effect === 'read' ? v('local', `${render(c)} edits files in place`) : out
}

/** gzip & co: compress/decompress files in place unless writing to stdout */
export const compressor: Rule = (c, x) => {
  if (hasFlag(c.args, 'clt', ['--stdout', '--to-stdout', '--list', '--test'])) return v('read')
  let out = v('read')
  for (const f of positionals(c.args, ['-S', '--suffix'])) out = max(out, touch(f, x, 'write', render(c, f)))
  return out
}

export const zip: Rule = (c, x) => {
  const pos = positionals(c.args, ['-x', '-i', '-b', '-n', '-t', '-tt', '-P'])
  return pos[0] ? touch(pos[0], x, 'write', render(c, pos[0])) : v('local', `runs ${render(c)}`)
}

// ---------------------------------------------------------------- system rules

/** rules keyed by a subcommand: read verbs, else `otherwise` */
export function bySub(readVerbs: string[], otherwise: Effect, why: (c: Call, sub: string) => string, valued: string[] = []): Rule {
  return (c) => {
    const sub = positionals(c.args, valued)[0]?.text ?? ''
    if (!sub && c.args.every((a) => /^(-h|--help|-v|-V|--version)$/.test(a.text))) return v('read')
    if (readVerbs.includes(sub)) return v('read')
    return v(otherwise, why(c, sub))
  }
}

export const DISK_TOOLS = new Set(['fdisk', 'sfdisk', 'gdisk', 'sgdisk', 'cfdisk', 'parted', 'wipefs', 'mkswap', 'gpart', 'format'])

export const diskutil: Rule = (c) => {
  const sub = (positionals(c.args)[0]?.text ?? '').toLowerCase()
  const rest = lower(positionals(c.args)).join(' ')
  if (/^(erase|partition|zero|secureerase|randomdisk|reformat|resize|split|merge|addpartition)/.test(sub) || (sub === 'apfs' && /delete|erase|resize|decrypt|encrypt/.test(rest))) {
    return v('destructive', `diskutil ${sub} erases or repartitions a disk`)
  }
  if (['list', 'info', 'activity', 'listfilesystems', ''].includes(sub) || (sub === 'apfs' && /\blist/.test(rest))) return v('read')
  return v('process', `diskutil ${sub} changes disk/volume state`)
}

export const power: Rule = (c) => {
  if (c.name === 'init' && !/^[06]$/.test(c.args[0]?.text ?? '')) return v('local', `runs init`)
  return v('destructive', `${c.name} turns off or restarts the machine`)
}

export const defaults: Rule = (c) => {
  const sub = positionals(c.args, ['-host'])[0]?.text ?? ''
  if (['read', 'read-type', 'domains', 'find', 'export', 'help'].includes(sub)) return v('read')
  return v('process', `defaults ${sub} changes macOS preferences`)
}

export const crontab: Rule = (c) => (hasFlag(c.args, 'l') && !hasFlag(c.args, 'er') ? v('read') : v('process', `${render(c)} changes your scheduled jobs`))

export const sysctl: Rule = (c) => (hasFlag(c.args, 'w') || c.args.some((a) => !isFlag(a) && a.text.includes('=')) ? v('process', `${render(c)} changes kernel settings`) : v('read'))

export const hostname: Rule = (c) => (positionals(c.args).length ? v('process', `hostname ${c.args[0].raw} renames this machine`) : v('read'))

export const mount: Rule = (c) => (c.args.length ? v('process', `${render(c)} changes mounted volumes`) : v('read'))
