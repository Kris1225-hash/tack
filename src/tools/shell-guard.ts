// the hard-deny list: commands that can wipe a machine. no reviewer and no permission mode
// can let these through; a human has to type the command back (agent.ts). every check here
// works on parsed words (quotes removed, $HOME / ~ / literal variables resolved), not on
// the raw string, so `rm -r -f "$HOME"` and `/bin/rm --recursive --force ~/` read the same.
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { DISK_DEV, HARMLESS_DEV, ITEM, catastrophic as hard, followLinks, isFlag, max, positionals, privileged, resolveWord, v } from './shell-rules.ts'
import type { Call, Ctx, V } from './shell-rules.ts'
import type { SimpleCommand, Word } from './shell-parse.ts'

/** directories whose loss is the machine's loss (exact paths; anything below them is ordinary) */
const CRITICAL = new Set([
  '/', '/home', '/root', '/etc', '/usr', '/var', '/boot', '/bin', '/sbin', '/lib', '/lib64', '/opt', '/srv', '/dev', '/proc', '/sys',
  // macOS
  '/System', '/Library', '/Applications', '/Users', '/private', '/private/etc', '/private/var', '/Volumes',
])

/** "~" or the critical directory a path is, or null. checks the path as written and where it really leads */
export function criticalDir(abs: string): string | null {
  const norm = (p: string) => p.replace(/\/+$/, '') || '/'
  const home = norm(homedir())
  const check = (p: string): string | null => {
    const n = norm(p)
    if (n === home) return '~'
    return CRITICAL.has(n) ? n : null
  }
  const lexical = check(abs)
  if (lexical) return lexical
  try {
    return check(realpathSync(abs))
  } catch {
    return null
  }
}

/** what a path argument is, for the checks below */
function target(w: Word, x: Ctx): { critical: string | null; pattern: boolean; unknown: boolean } {
  const pattern = /[*?]/.test(w.text.replace(ITEM, ''))
  if (w.text.includes(ITEM)) return { critical: null, pattern, unknown: true }
  const raw = resolveWord(w, x)
  if (raw === null) return { critical: null, pattern, unknown: true }
  // a symlink made earlier in this command: `rm -rf l/` deletes what it points to
  const abs = x.links.has(raw) && !/\/$/.test(w.text) ? raw : followLinks(raw, x)
  return { critical: criticalDir(abs), pattern, unknown: false }
}

/** rm's flags as rm reads them: -rf, -fr, -r -f, -Rf, --recursive --force, in any order */
export function rmFlags(args: Word[]): { recursive: boolean; force: boolean; targets: Word[] } {
  let recursive = false
  let force = false
  const targets: Word[] = []
  let opts = true
  for (const a of args) {
    if (opts && !a.quoted && a.text === '--') {
      opts = false
      continue
    }
    if (opts && isFlag(a)) {
      if (a.text.startsWith('--')) {
        if (a.text === '--recursive') recursive = true
        else if (a.text === '--force') force = true
      } else {
        if (/[rR]/.test(a.text)) recursive = true
        if (/f/.test(a.text)) force = true
      }
      continue
    }
    targets.push(a)
  }
  return { recursive, force, targets }
}

const DISK_FORMATTERS = /^(mkfs(\..+)?|newfs(_\w+)?|mke2fs|mkswap|mkdosfs|mkntfs|mkexfatfs)$/
const PARTITIONERS = new Set(['fdisk', 'sfdisk', 'gdisk', 'cfdisk', 'parted', 'sgdisk', 'gpart'])
/** writers: every operand is written (tee, shred), or the last one is (cp, mv) */
const WRITES_ALL = new Set(['tee', 'shred', 'blkdiscard'])
const WRITES_LAST = new Set(['cp', 'mv', 'install', 'ddrescue', 'rsync', 'ditto'])

/** the hard-deny verdict for one simple command, or a plain read when it isn't on the list */
export function hardDeny(c: Call, x: Ctx): V {
  const { name, args } = c
  const written = c.words.map((w) => w.raw).join(' ')
  const catastrophic = (reason: string) => hard(reason, written)
  const label = (rest: Word[]) => `${name} ${rest.map((w) => w.raw).join(' ')}`.trim()

  if (name === 'rm' || name === 'srm') {
    const { recursive, force, targets } = rmFlags(args)
    if (!recursive) return v('read')
    let out = v('read')
    for (const t of targets) {
      const k = target(t, x)
      if (k.critical) return catastrophic(`${label(args)} deletes ${k.critical === '~' ? 'your home directory' : k.critical} recursively`)
      if (force && k.pattern) return catastrophic(`${label(args)} force-deletes whatever the pattern ${t.raw} matches`)
      if (force && k.unknown) out = max(out, privileged('destructive', `${label(args)} force-deletes a path that's only known when it runs`))
    }
    return out
  }

  if (name === 'chmod' || name === 'chown' || name === 'chgrp') {
    const recursive = args.some((a) => isFlag(a) && (a.text === '--recursive' || (!a.text.startsWith('--') && /R/.test(a.text))))
    if (!recursive) return v('read')
    for (const t of positionals(args, ['--reference'])) {
      const k = target(t, x)
      if (k.critical) return catastrophic(`${label(args)} changes ${k.critical === '~' ? 'your whole home directory' : k.critical} recursively`)
    }
    return v('read')
  }

  if (name === 'dd') {
    for (const a of args) {
      if (!a.text.startsWith('of=')) continue
      const out = resolveWord({ ...a, text: a.text.slice(3), raw: a.raw.slice(3) }, x)
      if (out === null) return privileged('destructive', `${label(args)} writes to a file that's only known when it runs`)
      if (out.startsWith('/dev/') && !HARMLESS_DEV.test(out)) return catastrophic(`${label(args)} writes straight to the device ${out}`)
    }
    return v('read')
  }

  if (DISK_FORMATTERS.test(name)) return catastrophic(`${label(args)} formats a disk`)
  if (name === 'wipefs') {
    // plain wipefs only lists signatures; -a / -o erase them
    const erases = args.some((a) => isFlag(a) && (a.text === '--all' || a.text.startsWith('--offset') || (!a.text.startsWith('--') && /[ao]/.test(a.text))))
    return erases ? catastrophic(`${label(args)} erases filesystem signatures`) : v('read')
  }
  if (PARTITIONERS.has(name)) {
    const flags = args.filter(isFlag).map((a) => a.text)
    const pos = positionals(args).map((w) => w.text)
    const listing =
      (flags.some((f) => f === '-l' || f === '--list' || f === '-s' || f === '--show-size') && name !== 'sgdisk') ||
      (name === 'parted' && pos.length > 0 && pos.slice(1).every((p) => p === 'print' || p === 'unit' || /^(s|b|kb|mb|gb|tb|%|cyl|chs|compact)$/i.test(p)) && pos.length > 1) ||
      (name === 'sgdisk' && flags.length > 0 && flags.every((f) => /^(-p|--print|-v|--verify|-i\d*|--info(=.*)?)$/.test(f)))
    return listing ? v('read') : catastrophic(`${label(args)} repartitions a disk`)
  }
  if (name === 'diskutil') {
    const verb = positionals(args)[0]?.text.toLowerCase() ?? ''
    if (/^(erase\w*|partitiondisk|zerodisk|randomdisk|secureerase|reformat|splitpartition|mergepartitions|resizevolume|deletevolume)$/.test(verb)) return catastrophic(`${label(args)} erases or repartitions a disk`)
    return v('read')
  }

  if (name === 'find') {
    // `find / -delete`, `find ~ -exec rm -rf {} +`
    const roots: Word[] = []
    for (const a of args) {
      if (/^[-!(]/.test(a.text) && !a.quoted) break
      roots.push(a)
    }
    const deletes = args.some((a) => a.text === '-delete') || args.some((a, i) => /^-(exec|execdir|ok|okdir)$/.test(a.text) && /^(\S*\/)?(rm|srm|shred)$/.test(args[i + 1]?.text ?? ''))
    if (!deletes) return v('read')
    for (const r of roots) {
      const k = target(r, x)
      if (k.critical) return catastrophic(`${label(args)} deletes everything it finds under ${k.critical === '~' ? 'your home directory' : k.critical}`)
    }
    return v('read')
  }

  if (WRITES_ALL.has(name) || WRITES_LAST.has(name)) {
    const pos = positionals(args)
    for (const t of WRITES_ALL.has(name) ? pos : pos.slice(-1)) {
      if (t.text.includes(ITEM)) continue
      const abs = resolveWord(t, x)
      if (abs && DISK_DEV.test(abs)) return catastrophic(`${label(args)} writes straight to the device ${abs}`)
    }
  }
  return v('read')
}

/**
 * a fork bomb, found in the parsed commands rather than the raw text (so one quoted in an
 * echo doesn't count): a function whose body pipes the function into itself.
 * `:(){ :|:& };:`, `bomb(){ bomb|bomb& };bomb`, `function f { f | f & }; f`
 */
export function forkBomb(cmds: SimpleCommand[]): boolean {
  /** the first real word of a command, past braces (and, for `function f {`, past the definition) */
  const head = (c: SimpleCommand | undefined, from = 0) => c?.words.slice(from).find((w) => w.quoted || (w.text !== '{' && w.text !== '}'))?.text
  for (let i = 0; i < cmds.length; i++) {
    const w = cmds[i].words
    let name: string | null = null
    let from = 0
    // `name(){ …`: the parser hands back [name] then [{ …]
    if (w.length === 1 && !w[0].quoted && cmds[i + 1]?.words[0]?.text === '{' && !cmds[i + 1].words[0].quoted) {
      name = w[0].text
      i++
    } else if (w[0] && !w[0].quoted && w[0].text === 'function' && w[1]) {
      name = w[1].text.replace(/\(\)$/, '')
      from = 2
    }
    if (!name) continue
    for (let j = i; j < cmds.length; j++) {
      if (head(cmds[j], j === i ? from : 0) === name && cmds[j + 1]?.sepBefore === '|' && head(cmds[j + 1]) === name) return true
      if (cmds[j].words.some((x) => !x.quoted && x.text === '}')) break
    }
  }
  return false
}

/** commands that run what follows them as root */
export const ROOT_RUNNERS = new Set(['sudo', 'sudoedit', 'doas', 'su', 'pkexec', 'run0', 'runuser', 'setpriv', 'chroot'])

/** the command a root runner runs, as words (empty for a bare shell: sudo -s, sudo -i, su -) */
export function rootTarget(name: string, args: Word[]): { words: Word[]; script?: string } {
  if (name === 'su' || (name === 'runuser' && args.some((a) => a.text === '-c' || a.text === '--command' || a.text.startsWith('--command=')))) {
    // su [-] [user] [-c 'cmd']
    const i = args.findIndex((a) => a.text === '-c' || a.text === '--command')
    if (i >= 0 && args[i + 1]) return { words: [], script: args[i + 1].text }
    const inline = args.find((a) => /^--command=/.test(a.text))
    return inline ? { words: [], script: inline.text.slice('--command='.length) } : { words: [] }
  }
  const valued: Record<string, string[]> = {
    sudo: ['-u', '-g', '-h', '-p', '-r', '-t', '-C', '-D', '-U', '-T', '-R', '--user', '--group', '--host', '--prompt', '--role', '--type', '--close-from', '--chdir', '--other-user', '--command-timeout', '--chroot'],
    sudoedit: ['-u', '-g', '-h', '-p', '-C', '-D', '-T', '--user', '--group'],
    doas: ['-u', '-C'],
    pkexec: ['--user'],
    run0: ['-u', '--user', '-g', '--group', '-D', '--chdir', '--setenv', '--property', '--slice', '--unit', '--description', '--nice', '--machine'],
    runuser: ['-u', '--user', '-g', '--group', '-G', '--supp-group', '-w', '--whitelist-environment'],
    setpriv: ['--reuid', '--regid', '--ruid', '--rgid', '--euid', '--egid', '--groups', '--inh-caps', '--ambient-caps', '--bounding-set', '--securebits', '--pdeathsig', '--selinux-label', '--apparmor-profile', '--landlock-access', '--landlock-rule', '--seccomp-filter', '--reset-env'],
    chroot: ['--userspec', '--groups'],
  }
  const takes = valued[name] ?? []
  let i = 0
  for (; i < args.length; i++) {
    const t = args[i].text
    if (args[i].quoted) break
    if (t === '--') {
      i++
      break
    }
    if (takes.includes(t)) {
      i++
      continue
    }
    if (t.startsWith('-')) continue
    break
  }
  // chroot NEWROOT [cmd]: the new root comes first
  return { words: args.slice(name === 'chroot' ? i + 1 : i) }
}

