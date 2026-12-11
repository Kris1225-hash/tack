// classifies a bash command string by how undoable it is (types.ts Effect):
// read < local < process < outward < destructive. the command is split into simple
// commands (src/tools/shell-parse.ts); each is classified by its own rule and the
// strongest effect wins. nested strings (bash -c, eval, $(..), find -exec, xargs) are
// classified recursively. unknown commands that stay on this machine count as `local`.
import { homedir } from 'node:os'
import { basename } from 'node:path'
import { parseShell } from './tools/shell-parse.ts'
import type { SimpleCommand, Word } from './tools/shell-parse.ts'
import * as N from './tools/shell-rules-net.ts'
import * as R from './tools/shell-rules.ts'
import { hasFlag, isFlag, itemUnder, max, positionals, render, resolveWord, touch, v, word } from './tools/shell-rules.ts'
import type { Call, Ctx, Rule, V } from './tools/shell-rules.ts'
import type { Classification } from './types.ts'

const READ = new Set([
  'ls', 'cat', 'head', 'tail', 'wc', 'rg', 'grep', 'egrep', 'fgrep', 'ag', 'ack', 'pwd', 'echo', 'printf', 'which', 'type', 'whereis',
  'file', 'stat', 'du', 'df', 'tree', 'date', 'uname', 'cut', 'tr', 'diff', 'cmp', 'comm', 'sha256sum', 'sha1sum', 'sha512sum', 'shasum',
  'md5', 'md5sum', 'cksum', 'b2sum', 'true', 'false', 'test', '[', '[[', 'basename', 'dirname', 'realpath', 'readlink', 'whoami', 'id',
  'groups', 'ps', 'pgrep', 'nl', 'tac', 'rev', 'column', 'fold', 'fmt', 'paste', 'join', 'seq', 'yes', 'sleep', 'wait', 'printenv',
  'locale', 'alias', 'export', 'unset', 'set', 'declare', 'typeset', 'local', 'readonly', 'read', 'shift', ':', 'xxd', 'od', 'hexdump',
  'strings', 'nm', 'otool', 'objdump', 'ldd', 'lsof', 'uptime', 'w', 'who', 'last', 'man', 'help', 'tldr', 'cal', 'bc', 'expr',
  'numfmt', 'less', 'more', 'bat', 'exit', 'return', 'history', 'getconf', 'arch', 'nproc', 'sw_vers', 'system_profiler', 'vm_stat',
  'iostat', 'free', 'top', 'htop', 'dig', 'nslookup', 'host', 'whois', 'tput', 'stty', 'clear', 'trap', 'umask', 'ulimit', 'jobs',
  'hash', 'getopts', 'jq', 'lsblk', 'blkid', 'journalctl', 'pbpaste', 'cd', 'pushd', 'popd', 'dirs', 'let', 'break', 'continue',
  'mdfind', 'mdls', 'shellcheck', 'dmesg', 'ioreg', 'networkquality', 'say', 'sha224sum', 'sha384sum', 'iconv', 'envsubst', 'gzcat',
  'zcat', 'bzcat', 'xzcat', 'zless', 'vmmap', 'sample', 'otool', 'dwarfdump', 'size', 'readelf', 'pstree', 'watchman-version',
])

/** commands that run the rest of their args as a command */
const WRAPPERS: Record<string, { valued: string[]; flagsOnly?: boolean }> = {
  nice: { valued: ['-n', '--adjustment'] },
  nohup: { valued: [] },
  time: { valued: ['-o', '-f'] },
  command: { valued: [] },
  builtin: { valued: [] },
  exec: { valued: ['-a'] },
  stdbuf: { valued: ['-i', '-o', '-e'] },
  caffeinate: { valued: ['-t', '-w'] },
  setsid: { valued: [] },
  unbuffer: { valued: [] },
  chronic: { valued: [] },
  ionice: { valued: ['-c', '-n', '-p'] },
  taskset: { valued: [] },
  doppler: { valued: [] },
  dotenv: { valued: ['-e', '-c'] },
  'with-contenv': { valued: [] },
}

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'ash', 'fish', 'mksh'])
const INTERPRETERS = new Set(['node', 'python', 'python2', 'python3', 'ruby', 'perl', 'deno', 'php', 'lua', 'Rscript', 'java', 'swift', 'bun', 'osascript'])
const DB = ['psql', 'mysql', 'mariadb', 'sqlite3', 'mongosh', 'mongo', 'redis-cli', 'clickhouse-client', 'cqlsh', 'dropdb', 'dropuser', 'cockroach', 'pgcli', 'mycli', 'litecli']
const DEPLOY = ['vercel', 'now', 'netlify', 'fly', 'flyctl', 'wrangler', 'firebase', 'heroku', 'railway', 'render', 'surge', 'gh-pages', 'cdk', 'serverless', 'sls', 'sam', 'eas', 'expo', 'supabase', 'amplify', 'doctl']

const RULES: Record<string, Rule> = {
  rm: R.rm, rmdir: R.rm, unlink: R.rm, shred: R.rm, trash: R.rm, srm: R.rm,
  mv: R.mv,
  cp: R.copyLike(['-S', '--suffix']), ln: R.copyLike(['-S']), install: R.copyLike(['-m', '-o', '-g', '-S', '--mode', '--owner', '--group']), ditto: R.copyLike([]),
  mkdir: R.writesAll(['-m', '--mode']), touch: R.writesAll(['-t', '-d', '-r', '--date', '--reference']), tee: R.writesAll(),
  mkfifo: R.writesAll(['-m']), mktemp: (c, x) => (c.args.some((a) => !isFlag(a)) ? R.writesAll(['-p', '--tmpdir', '--suffix'])(c, x) : v('local', 'mktemp creates a temp file')),
  chmod: R.chmodLike, chown: R.chmodLike, chgrp: R.chmodLike, chflags: R.chmodLike, xattr: (c, x) => (hasFlag(c.args, 'wdc') ? R.writesAll(['-w'], 0)(c, x) : v('read')),
  truncate: R.truncate, dd: R.dd,
  tar: R.tar, gtar: R.tar, bsdtar: R.tar, unzip: R.unzip, zip: R.zip,
  gzip: R.compressor, gunzip: R.compressor, xz: R.compressor, unxz: R.compressor, bzip2: R.compressor, bunzip2: R.compressor, zstd: R.compressor, unzstd: R.compressor, lz4: R.compressor,
  find: R.find, gfind: R.find, fd: R.fd, fdfind: R.fd,
  sed: R.sed, gsed: R.sed, awk: R.awk, gawk: R.awk, mawk: R.awk, nawk: R.awk,
  sort: R.sort, uniq: R.uniq, yq: R.yq,
  diskutil: R.diskutil, shutdown: R.power, reboot: R.power, halt: R.power, poweroff: R.power, init: R.power,
  defaults: R.defaults, crontab: R.crontab, sysctl: R.sysctl, hostname: R.hostname, mount: R.mount,
  kill: (c) => v('process', `${render(c)} signals other processes`), pkill: (c) => v('process', `${render(c)} kills matching processes`),
  killall: (c) => v('process', `${render(c)} kills matching processes`),
  launchctl: R.bySub(['list', 'print', 'print-disabled', 'blame', 'version', 'help', 'getenv', 'managerpid', 'manageruid', 'managername'], 'process', (_c, s) => `launchctl ${s} changes background services`),
  systemctl: R.bySub(['status', 'list-units', 'list-unit-files', 'list-timers', 'list-sockets', 'list-dependencies', 'is-active', 'is-enabled', 'is-failed', 'show', 'cat', 'help'], 'process', (_c, s) => `systemctl ${s} changes system services`),
  service: (c) => (positionals(c.args)[1]?.text === 'status' ? v('read') : v('process', `${render(c)} changes system services`)),
  open: (c) => v('process', `open launches ${positionals(c.args, ['-a', '-b'])[0]?.raw ?? 'an app'}`), 'xdg-open': (c) => v('process', `xdg-open launches an app`),
  osascript: (c) => v('process', `osascript runs AppleScript that can control other apps`),
  pbcopy: () => v('process', 'pbcopy replaces the clipboard'),
  umount: () => v('process', 'umount unmounts a volume'), hdiutil: (c) => (['info', 'imageinfo', 'verify'].includes(c.args[0]?.text ?? '') ? v('read') : v('process', `hdiutil ${c.args[0]?.text ?? ''} changes disk images`)),
  networksetup: (c) => (c.args.some((a) => /^-(get|list|show)/.test(a.text)) ? v('read') : v('process', 'networksetup changes network settings')),
  nvram: (c) => (c.args.some((a) => a.text.includes('=') || a.text === '-d' || a.text === '-c') ? v('process', 'nvram changes firmware settings') : v('read')),
  csrutil: (c) => (c.args[0]?.text === 'status' ? v('read') : v('destructive', 'csrutil changes system integrity protection')),
  fdesetup: (c) => (['status', 'list', 'isactive'].includes(c.args[0]?.text ?? '') ? v('read') : v('process', 'fdesetup changes disk encryption')),
  tmutil: (c) => (/^(list|latest|destinationinfo|isexcluded|machinedirectory|compare|uniquesize|status)/.test(c.args[0]?.text ?? '') ? v('read') : v('process', `tmutil ${c.args[0]?.text ?? ''} changes time machine`)),
  passwd: () => v('process', 'passwd changes a password'), chsh: () => v('process', 'chsh changes your login shell'),
  useradd: () => v('process', 'useradd changes system users'), userdel: () => v('destructive', 'userdel deletes a user account'), usermod: () => v('process', 'usermod changes a user account'),
  dscl: (c) => (c.args.some((a) => /^-(create|delete|append|merge|passwd|change)/.test(a.text)) ? v('process', 'dscl changes directory records') : v('read')),
  iptables: (c) => (hasFlag(c.args, 'LS', ['--list']) ? v('read') : v('process', 'iptables changes the firewall')), pfctl: (c) => (hasFlag(c.args, 's') && !hasFlag(c.args, 'efdF') ? v('read') : v('process', 'pfctl changes the firewall')),
  ufw: (c) => (c.args[0]?.text === 'status' ? v('read') : v('process', 'ufw changes the firewall')),
  'ssh-keygen': (c) => (hasFlag(c.args, 'lFyB') ? v('read') : v('process', 'ssh-keygen writes keys under ~/.ssh')), 'ssh-add': (c) => (hasFlag(c.args, 'lL') ? v('read') : v('process', 'ssh-add changes the ssh agent')),
  'ssh-copy-id': () => v('outward', 'ssh-copy-id installs your key on a remote host'),
  pmset: (c) => (hasFlag(c.args, 'g') ? v('read') : v('process', 'pmset changes power settings')),
  scutil: (c) => (c.args.some((a) => a.text === '--set') ? v('process', 'scutil --set changes system names') : v('read')),
  spctl: (c) => (c.args.some((a) => /^--(status|assess|list)/.test(a.text) || /^-a/.test(a.text)) ? v('read') : v('process', 'spctl changes gatekeeper settings')),
  codesign: (c, x) => (hasFlag(c.args, 's', ['--sign', '--remove-signature']) ? R.writesAll(['-s', '--sign', '-i', '--identifier', '--entitlements', '-o', '--options', '-r', '--requirements', '--prefix', '--timestamp'])(c, x) : v('read')),
  lipo: (c, x) => { const o = R.optValue(c.args, ['-output'], ['-output']); return o ? touch(o, x, 'write', `lipo -output ${o.raw}`) : v('read') },
  plutil: (c, x) => (c.args.some((a) => /^-(convert|replace|insert|remove|create)$/.test(a.text)) && !c.args.some((a) => a.text === '-o') ? R.writesAll(['-convert', '-replace', '-insert', '-remove', '-r', '-e', '-type', '-o', '-s', '-n', '-u'])(c, x) : v('read')),
  base64: (c, x) => { const o = R.optValue(c.args, ['-o'], ['--output']); return o && o.text !== '-' ? touch(o, x, 'write', `base64 -o ${o.raw}`) : v('read') },
  security: (c) => (/^(find|dump|list|show|verify|cms)/.test(c.args[0]?.text ?? '') ? v('read') : v('process', `security ${c.args[0]?.text ?? ''} changes the keychain`)),
  git: N.git, gh: N.gh, glab: N.gh, hub: N.gh,
  npm: N.jsPm, pnpm: N.jsPm, yarn: N.jsPm, bun: N.jsPm, npx: (c) => v('local', `runs npx ${c.args.find((a) => !isFlag(a))?.text ?? ''}`.trim()),
  pnpx: (c) => v('local', `runs ${render(c)}`), bunx: (c) => v('local', `runs ${render(c)}`),
  nvm: N.nodeVersionMgr, fnm: N.nodeVersionMgr, volta: N.nodeVersionMgr, n: N.nodeVersionMgr, asdf: N.nodeVersionMgr, mise: N.nodeVersionMgr, pyenv: N.nodeVersionMgr, rbenv: N.nodeVersionMgr,
  corepack: N.corepack,
  pip: N.pipCmd, pip3: N.pipCmd, uv: N.uv, pipx: N.pipx, poetry: N.poetryLike, pdm: N.poetryLike, hatch: N.poetryLike, flit: N.poetryLike,
  conda: N.conda, mamba: N.conda, micromamba: N.conda, twine: N.twine,
  cargo: N.cargo, rustup: N.rustup, go: N.go, gem: N.gem, brew: N.brew,
  apt: N.sysPm, 'apt-get': N.sysPm, aptitude: N.sysPm, dnf: N.sysPm, yum: N.sysPm, pacman: N.sysPm, zypper: N.sysPm, apk: N.sysPm,
  port: N.sysPm, snap: N.sysPm, flatpak: N.sysPm, 'nix-env': N.sysPm, emerge: N.sysPm, mas: N.sysPm, softwareupdate: N.sysPm, winget: N.sysPm,
  'xcode-select': N.xcodeSelect, dotnet: N.dotnet, mvn: N.buildTool, gradle: N.buildTool, gradlew: N.buildTool, composer: N.composer,
  curl: N.curl, wget: N.wget, http: N.httpie, https: N.httpie, xh: N.httpie, xhs: N.httpie,
  ssh: N.ssh, mosh: N.ssh, autossh: N.ssh, sftp: N.ssh, ftp: N.ssh, telnet: N.ssh,
  scp: N.remoteCopy, rsync: N.remoteCopy, nc: N.netcat, ncat: N.netcat, netcat: N.netcat, socat: N.netcat,
  mail: N.mail, mailx: N.mail, sendmail: N.mail, mutt: N.mail, msmtp: N.mail,
  docker: N.docker, podman: N.docker, nerdctl: N.docker, 'docker-compose': (c, x) => N.docker({ ...c, args: [word('compose'), ...c.args] }, x),
  kubectl: N.kubectl, oc: N.kubectl, k: N.kubectl, helm: N.helm,
  terraform: N.terraform, tofu: N.terraform, terragrunt: N.terraform, pulumi: N.pulumi,
  aws: N.aws, gcloud: N.cloudCli, az: N.cloudCli, gsutil: N.cloudCli,
}
for (const d of DEPLOY) RULES[d] = N.deployCli
for (const d of DB) RULES[d] = N.dbClient

const KEYWORDS = new Set(['{', '}', '!', 'if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', 'esac', 'time'])
const HEADS = new Set(['for', 'case', 'select', 'function', 'coproc'])
const FORK_BOMB = /(\S+)\s*\(\)\s*\{[^}]*\1\s*\|\s*\1/
const MAX_DEPTH = 6

export function classifyCommand(command: string, opts: { root: string; cwd: string }): Classification {
  const r = classifyString(command, { root: opts.root, cwd: opts.cwd, depth: 0, src: command })
  const paths = [...new Set(r.paths)]
  return { effect: r.effect, reason: r.reason ?? (r.effect === 'read' ? 'read-only command' : undefined), ...(paths.length ? { paths } : {}) }
}

function classifyString(src: string, base: { root: string; cwd: string; depth: number; src: string }): V {
  if (base.depth > MAX_DEPTH) return v('local', 'commands nested too deeply to check')
  if (FORK_BOMB.test(src)) return v('destructive', 'looks like a fork bomb')
  const parsed = parseShell(src)
  const x: Ctx = {
    root: base.root,
    cwd: base.cwd,
    depth: base.depth,
    venv: false,
    src: base.src,
    recurse: (inner) => classifyString(inner, { root: base.root, cwd: x.cwd, depth: base.depth + 1, src: base.src }),
    dispatch: (words, cmd, prev) => dispatch(words, cmd, prev, x),
  }
  let out = v('read')
  const cmds = parsed.commands
  for (let k = 0; k < cmds.length; k++) {
    const prev: SimpleCommand[] = []
    for (let j = k; j > 0 && cmds[j].sepBefore === '|'; j--) prev.unshift(cmds[j - 1])
    out = max(out, simple(cmds[k], prev, x))
  }
  for (const sub of parsed.substitutions) out = max(out, x.recurse(sub))
  if (parsed.error) out = max(out, v('local', `couldn't fully parse the command (${parsed.error})`))
  return out
}

function simple(cmd: SimpleCommand, prev: SimpleCommand[], x: Ctx): V {
  let out = v('read')
  for (const r of cmd.redirects) {
    if (!r.target || !/^(>|>>|>\||&>|&>>|<>|>&)$/.test(r.op)) continue
    out = max(out, touch(r.target, x, 'write', `${r.op} ${r.target.raw}`))
  }
  let words = cmd.words
  // leading assignments and shell keywords
  while (words.length) {
    const w = words[0]
    if (!w.quoted && /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/.test(w.text)) words = words.slice(1)
    else if (!w.quoted && KEYWORDS.has(w.text)) words = words.slice(1)
    else break
  }
  if (!words.length) return out
  if (!words[0].quoted && HEADS.has(words[0].text)) return out
  return max(out, dispatch(words, cmd, prev, x))
}

function dispatch(words: Word[], cmd: SimpleCommand, prev: SimpleCommand[], x: Ctx): V {
  const head = words[0]
  if (!head) return v('read')
  if (head.dynamic) return v('local', `runs a dynamic command (${head.raw})`)
  const name = basename(head.text)
  const args = words.slice(1)
  const c: Call = { name, args, words, cmd, prev }

  if (['sudo', 'doas', 'su', 'pkexec', 'run0'].includes(name)) return v('destructive', `${name} runs as root`)
  if (name === 'env') return envCmd(c, x)
  if (WRAPPERS[name]) return wrapped(c, x)
  if (name === 'timeout' || name === 'gtimeout') {
    const pos = positionals(args, ['-s', '--signal', '-k', '--kill-after'])
    return pos.length > 1 ? x.dispatch(args.slice(args.indexOf(pos[1])), cmd, prev) : v('read')
  }
  if (name === 'xargs') return xargs(c, x)
  if (name === 'watch') {
    const pos = positionals(args, ['-n', '--interval', '-d'])
    return pos.length ? x.recurse(args.slice(args.indexOf(pos[0])).map((w) => w.text).join(' ')) : v('read')
  }
  if (name === 'eval') {
    if (args.some((a) => a.dynamic)) return v('local', 'eval runs a dynamic command')
    return x.recurse(args.map((a) => a.text).join(' '))
  }
  if (name === 'cd' || name === 'pushd') {
    const target = positionals(args)[0]
    if (!target) x.cwd = homedir()
    else if (target.text !== '-') {
      const abs = resolveWord(target, x)
      if (abs) x.cwd = abs
    }
    return v('read')
  }
  if (name === 'source' || name === '.') {
    const f = args[0]?.text ?? ''
    if (/\/activate(\.\w+)?$/.test(f)) {
      x.venv = true
      return v('read')
    }
    return v('local', `${name} ${f} runs a script in the shell`)
  }
  if (SHELLS.has(name)) return shell(c, x)
  if (INTERPRETERS.has(name) || /^python3\.\d+$/.test(name)) return interpreter(c, x)
  if (/^pip3\.\d+$/.test(name)) return N.pip(c, x, args, head)
  if (name.startsWith('mkfs') || name.startsWith('newfs') || R.DISK_TOOLS.has(name)) {
    if (R.DISK_TOOLS.has(name) && hasFlag(args, 'l', ['--list']) && name !== 'wipefs') return v('read')
    return v('destructive', `${name} erases or repartitions a disk`)
  }
  if (READ.has(name)) return v('read')
  const rule = RULES[name]
  if (rule) return rule(c, x)
  return v('local', `runs ${render(c)}`)
}

function envCmd(c: Call, x: Ctx): V {
  let i = 0
  for (; i < c.args.length; i++) {
    const t = c.args[i].text
    if (t === '-u' || t === '--unset' || t === '-C' || t === '--chdir' || t === '-S') i++
    else if (t.startsWith('-')) continue
    else if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) continue
    else break
  }
  const rest = c.args.slice(i)
  return rest.length ? x.dispatch(rest, c.cmd, c.prev) : v('read')
}

function wrapped(c: Call, x: Ctx): V {
  const { valued } = WRAPPERS[c.name]
  if (c.name === 'command' && hasFlag(c.args, 'vV')) return v('read')
  let i = 0
  for (; i < c.args.length; i++) {
    const t = c.args[i].text
    if (valued.includes(t)) i++
    else if (t.startsWith('-') && !c.args[i].quoted) continue
    else break
  }
  // `nice -n 5 cmd` / `caffeinate -i cmd`; `nice 10 cmd` style numeric priorities are rare
  const rest = c.args.slice(i)
  return rest.length ? x.dispatch(rest, c.cmd, c.prev) : v('read')
}

function xargs(c: Call, x: Ctx): V {
  const valued = ['-I', '-i', '-n', '-P', '-L', '-l', '-d', '-E', '-e', '-s', '-a', '--arg-file', '--delimiter', '--max-args', '--max-procs', '--replace']
  let i = 0
  let replace: string | undefined
  for (; i < c.args.length; i++) {
    const t = c.args[i].text
    if (t === '-I' || t === '--replace') replace = c.args[i + 1]?.text
    else if (/^-I./.test(t)) replace = t.slice(2)
    if (valued.includes(t)) i++
    else if (t.startsWith('-')) continue
    else break
  }
  const item = itemUnder(x.cwd)
  let inner = c.args.slice(i)
  if (!inner.length) return v('read') // defaults to echo
  if (replace) inner = inner.map((w) => (w.text.includes(replace!) ? { ...w, text: w.text.split(replace!).join(item.text) } : w))
  else inner = [...inner, item]
  return x.dispatch(inner, c.cmd, c.prev)
}

/** bash -c '...', bash script.sh, `... | bash`, bash <<EOF */
function shell(c: Call, x: Ctx): V {
  for (let i = 0; i < c.args.length; i++) {
    const a = c.args[i]
    if (!a.quoted && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a.text)) {
      const script = c.args[i + 1]
      if (!script) return v('local', `${c.name} -c with no command`)
      if (script.dynamic && !script.quoted) return v('local', `${c.name} -c runs a dynamic command`)
      if (script.dynamic) return max(v('local', `${c.name} -c runs a command built at runtime`), x.recurse(script.text))
      return x.recurse(script.text)
    }
    if (!a.text.startsWith('-') || a.quoted) return v('local', `${c.name} runs the script ${a.raw}`)
  }
  if (c.cmd.stdinText !== undefined) return x.recurse(c.cmd.stdinText)
  if (c.prev.length) {
    const feeder = c.prev[c.prev.length - 1]
    const fname = basename(feeder.words[0]?.text ?? '')
    if (c.prev.some((p) => ['curl', 'wget', 'http', 'https', 'xh'].includes(basename(p.words[0]?.text ?? '')))) {
      return v('process', `pipes a downloaded script into ${c.name}`)
    }
    if ((fname === 'echo' || fname === 'printf') && feeder.words.slice(1).every((w) => !w.dynamic)) {
      return x.recurse(feeder.words.slice(1).filter((w) => !isFlag(w)).map((w) => w.text).join(' '))
    }
    return v('local', `${c.name} runs a script from its input`)
  }
  return v('local', `starts an interactive ${c.name}`)
}

function interpreter(c: Call, x: Ctx): V {
  const args = c.args
  if (args.length === 1 && /^(-v|-V|--version|version)$/.test(args[0].text)) return v('read')
  if (args.length === 0 && c.name !== 'osascript') return v('local', `starts ${c.name}`)
  if (/^python/.test(c.name)) {
    const m = args.findIndex((a) => a.text === '-m')
    const mod = m >= 0 ? args[m + 1]?.text : undefined
    if (mod === 'pip') return N.pip(c, x, args.slice(m + 2), c.words[0])
    if (mod === 'venv' || mod === 'virtualenv') {
      const dir = positionals(args.slice(m + 2))[0]
      return dir ? touch(dir, x, 'write', `${c.name} -m venv ${dir.raw}`) : v('local', `${c.name} -m venv`)
    }
    if (mod === 'http.server') return v('process', `${c.name} -m http.server serves files over the network`)
    if (mod === 'twine') return N.twine({ ...c, args: args.slice(m + 2) }, x)
  }
  if (c.name === 'bun') return N.jsPm(c, x)
  if (c.name === 'osascript') return v('process', 'osascript runs AppleScript that can control other apps')
  return v('local', `runs ${render(c, undefined, 1)}`)
}

export { parseShell } from './tools/shell-parse.ts'
