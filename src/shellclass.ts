// classifies a bash command string by how undoable it is (types.ts Effect):
// read < local < process < outward < destructive. the command is split into simple
// commands (src/tools/shell-parse.ts); each is classified by its own rule and the
// strongest effect wins. nested strings (bash -c, eval, $(..), find -exec, xargs) are
// classified recursively. unknown commands that stay on this machine count as `local`.
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { credentialPath, isInside } from './tools/paths.ts'
import { parseShell } from './tools/shell-parse.ts'
import type { SimpleCommand, Word } from './tools/shell-parse.ts'
import * as N from './tools/shell-rules-net.ts'
import * as R from './tools/shell-rules.ts'
import { RULES_HOST } from './tools/shell-rules-host.ts'
import { carry, hasFlag, isFlag, notable, itemUnder, max, positionals, privileged, realOf, render, resolveWord, touch, v, word, catastrophic } from './tools/shell-rules.ts'
import { ROOT_RUNNERS, forkBomb, hardDeny, rootTarget } from './tools/shell-guard.ts'
import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import type { Call, Ctx, Rule, V } from './tools/shell-rules.ts'
import type { Classification, Effect } from './types.ts'

const READ = new Set([
  'ls', 'cat', 'head', 'tail', 'wc', 'rg', 'grep', 'egrep', 'fgrep', 'ag', 'ack', 'pwd', 'echo', 'printf', 'which', 'type', 'whereis',
  'file', 'stat', 'du', 'df', 'tree', 'date', 'uname', 'cut', 'tr', 'diff', 'cmp', 'comm', 'sha256sum', 'sha1sum', 'sha512sum', 'shasum',
  'md5', 'md5sum', 'cksum', 'b2sum', 'true', 'false', 'test', '[', '[[', 'basename', 'dirname', 'realpath', 'readlink', 'whoami', 'id',
  'groups', 'ps', 'pgrep', 'nl', 'tac', 'rev', 'column', 'fold', 'fmt', 'paste', 'join', 'seq', 'yes', 'sleep', 'wait', 'printenv',
  'locale', 'export', 'unset', 'set', 'declare', 'typeset', 'local', 'readonly', 'read', 'shift', ':', 'od', 'hexdump',
  'strings', 'nm', 'otool', 'objdump', 'ldd', 'lsof', 'uptime', 'w', 'who', 'last', 'man', 'help', 'tldr', 'cal', 'bc', 'expr',
  'numfmt', 'less', 'more', 'bat', 'exit', 'return', 'history', 'getconf', 'arch', 'nproc', 'sw_vers', 'system_profiler', 'vm_stat',
  'iostat', 'free', 'top', 'htop', 'tput', 'stty', 'clear', 'umask', 'ulimit', 'jobs',
  'getopts', 'jq', 'lsblk', 'blkid', 'journalctl', 'pbpaste', 'cd', 'pushd', 'popd', 'dirs', 'let', 'break', 'continue',
  'mdfind', 'mdls', 'shellcheck', 'dmesg', 'ioreg', 'networkquality', 'say', 'sha224sum', 'sha384sum', 'iconv', 'envsubst', 'gzcat',
  'zcat', 'bzcat', 'xzcat', 'zless', 'vmmap', 'sample', 'otool', 'dwarfdump', 'size', 'readelf', 'pstree', 'watchman-version',
])

/** commands that run the rest of their args as a command */
/**
 * commands that run the rest of their args as a command. `skip`: positionals before the
 * command (taskset MASK cmd, chrt PRIO cmd, flock FILE cmd); `floor`: the least it counts as
 */
const WRAPPERS: Record<string, { valued: string[]; flagsOnly?: boolean; skip?: number; floor?: Effect }> = {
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
  taskset: { valued: [], skip: 1 },
  chrt: { valued: ['-T', '--sched-runtime', '-P', '--sched-period', '-D', '--sched-deadline'], skip: 1 },
  'ssh-agent': { valued: ['-a', '-E', '-P', '-t', '-O'] },
  'dbus-run-session': { valued: ['--config-file', '--dbus-daemon'] },
  unshare: { valued: ['--map-user', '--map-group', '--setgroups', '-S', '--setuid', '-G', '--setgid', '--propagation', '-w', '--wd', '-R', '--root', '--map-users', '--map-groups'], floor: 'process' },
  nsenter: { valued: ['-t', '--target', '-S', '--setuid', '-G', '--setgid', '-w', '--wd', '-r', '--root', '-W', '--wdns'], floor: 'process' },
  strace: { valued: ['-o', '-e', '-s', '-u', '-E', '-O', '-a', '-b', '-P', '-X', '-I', '-S'] },
  ltrace: { valued: ['-o', '-e', '-s', '-u', '-a', '-n', '-A', '-D', '-L', '-x'] },
  'xvfb-run': { valued: ['-n', '-s', '-f', '-e', '-p', '-w', '--server-num', '--server-args', '--auth-file', '--error-file', '--xauth-protocol', '--wait'] },
  prlimit: { valued: [] },
  numactl: { valued: ['-C', '-N', '-m', '-p', '-i', '--cpunodebind', '--membind', '--physcpubind', '--preferred', '--interleave'] },
  cgexec: { valued: ['-g'] },
  firejail: { valued: [] },
  eatmydata: { valued: [] },
  fakeroot: { valued: ['-l', '-s', '-i', '--lib', '--faked'] },
  nocache: { valued: [] },
  catchsegv: { valued: [] },
  torsocks: { valued: ['-u', '-p', '-a', '-P'] },
  tsocks: { valued: [] },
  proxychains: { valued: ['-f'] },
  proxychains4: { valued: ['-f'] },
  valgrind: { valued: [] },
  'systemd-inhibit': { valued: ['--what', '--who', '--why', '--mode'] },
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
  // tmux without its own socket drives the user's sessions; only looking is free. (the term tool
  // runs a private tmux server, so the agent never needs this)
  tmux: (c) => {
    const sub = c.args.map((a) => a.text).find((t) => !t.startsWith('-') && !/^\d+$/.test(t)) ?? ''
    if (/^(ls|list-sessions|list-windows|list-panes|has-session|has|capture-pane|capturep|display-message|display|show-options|show|list-keys|lsk|-V)$/.test(sub) || c.args.some((a) => a.text === '-V')) return v('read')
    return v('process', `${render(c)} controls tmux sessions (yours included); the term tool has its own private one`)
  },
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
  security: (c) => {
    const sub = c.args[0]?.text ?? ''
    // -w / -g print the password itself, dump-keychain -d decrypts everything, export writes keys out
    if ((/^find-(generic|internet)-password$/.test(sub) && hasFlag(c.args, 'wg')) || (sub === 'dump-keychain' && hasFlag(c.args, 'dr')) || /^(export|find-identity.*-p)/.test(sub)) {
      return v('process', `security ${sub} reads secrets out of the keychain`)
    }
    return /^(find|dump|list|show|verify|cms)/.test(sub) ? v('read') : v('process', `security ${sub} changes the keychain`)
  },
  xxd: (c, x) => {
    // `xxd in out` and `xxd -r hex out` write their second operand
    const out = positionals(c.args, ['-c', '-g', '-l', '-s', '-o', '-n', '-cols', '-len', '-seek', '-groupsize', '-name'])[1]
    return out && out.text !== '-' ? touch(out, x, 'write', `xxd → ${out.raw}`) : v('read')
  },
  dig: N.dnsLookup, nslookup: N.dnsLookup, host: N.dnsLookup, whois: N.dnsLookup, ping: N.dnsLookup, ping6: N.dnsLookup, traceroute: N.dnsLookup,
  parallel: (c, x) => parallel(c, x),
  make: (c) => taskRunner(c), gmake: (c) => taskRunner(c), just: (c) => taskRunner(c), task: (c) => taskRunner(c), mage: (c) => taskRunner(c),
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
for (const [k, r] of Object.entries(RULES_HOST)) RULES[k] ??= r
for (const d of DB) RULES[d] = N.dbClient

const KEYWORDS = new Set(['{', '}', '!', 'if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', 'esac', 'time'])
const HEADS = new Set(['for', 'case', 'select', 'function', 'coproc'])
const MAX_DEPTH = 6

export function classifyCommand(command: string, opts: { root: string; cwd: string; scratch?: string }): Classification {
  const r = classifyString(command, { root: opts.root, cwd: opts.cwd, depth: 0, src: command, scratch: opts.scratch })
  const paths = [...new Set(r.paths)]
  return {
    effect: r.effect,
    reason: r.catastrophic ?? r.reason ?? (r.effect === 'read' ? 'read-only command' : undefined),
    ...(paths.length ? { paths } : {}),
    // only a human can approve these; the hard-deny ones have to be typed back
    ...(r.privileged ? { privileged: r.privileged } : {}),
    ...(r.catastrophic ? { catastrophic: r.catastrophic, confirm: r.confirm ?? command.trim() } : {}),
  }
}

interface Base {
  root: string
  cwd: string
  depth: number
  src: string
  vars?: Map<string, string | null>
  downloaded?: Set<string>
  aliases?: Map<string, string>
  links?: Map<string, string>
  scratch?: string
}

function classifyString(src: string, base: Base): V {
  if (base.depth > MAX_DEPTH) return privileged('process', 'commands nested too deeply to check')
  const parsed = parseShell(src)
  if (forkBomb(parsed.commands)) return catastrophic('a fork bomb: it starts copies of itself until the machine stops responding', src.trim())
  const vars = base.vars ?? new Map<string, string | null>()
  const downloaded = base.downloaded ?? new Set<string>()
  const aliases = base.aliases ?? new Map<string, string>()
  const links = base.links ?? new Map<string, string>()
  const x: Ctx = {
    root: base.root,
    cwd: base.cwd,
    depth: base.depth,
    venv: false,
    src: base.src,
    scratch: base.scratch,
    vars,
    downloaded,
    aliases,
    links,
    recurse: (inner) => classifyString(inner, { root: base.root, cwd: x.cwd, depth: base.depth + 1, src: base.src, vars, downloaded, aliases, links, scratch: base.scratch }),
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
  // a command tack can't read is treated like sudo: a human decides
  if (parsed.error) out = max(out, privileged('local', `couldn't fully parse the command (${parsed.error})`))
  return out
}

function simple(cmd: SimpleCommand, prev: SimpleCommand[], x: Ctx): V {
  let out = v('read')
  for (const r of cmd.redirects) {
    if (r.target && (r.op === '<' || r.op === '<>')) out = max(out, readsCredentials(r.target, x))
    if (!r.target || !/^(>|>>|>\||&>|&>>|<>|>&)$/.test(r.op)) continue
    const w = touch(r.target, x, 'write', `${r.op} ${r.target.raw}`)
    // `echo x > /dev/sda`: what to type back is this command, redirect included
    if (w.catastrophic && !w.confirm) w.confirm = [...cmd.words.map((x) => x.raw), r.op, r.target.raw].join(' ')
    out = max(out, w)
  }
  let words = cmd.words
  const assigned: Word[] = []
  // leading assignments and shell keywords
  while (words.length) {
    const w = words[0]
    // `X="" git push` is still an assignment: only the name has to be unquoted
    if (ASSIGN.test(w.raw) && ASSIGN.test(w.text)) {
      assigned.push(w)
      words = words.slice(1)
    } else if (!w.quoted && KEYWORDS.has(w.text)) words = words.slice(1)
    else break
  }
  for (const a of assigned) out = max(out, assignment(a, x, !words.length))
  if (!words.length) return out
  // `IFS=_; X=rm_-rf_~; $X`: once IFS changes, an unquoted expansion splits in ways tack can't follow
  if (x.vars.has('IFS') && words.some((w) => w.dynamic && !w.quoted)) out = max(out, privileged('local', "IFS was changed, so how this line splits into words can't be checked"))
  const head = words[0]
  if (!head.quoted && head.text === 'function') {
    // `function f { git push; }`: the body is a command too
    let rest = words.slice(2)
    if (rest[0] && !rest[0].quoted && rest[0].text === '{') rest = rest.slice(1)
    return rest.length ? max(out, dispatch(rest, cmd, prev, x)) : out
  }
  if (!head.quoted && head.text === 'coproc') {
    let rest = words.slice(1)
    if (rest.length > 1 && !rest[1].quoted && rest[1].text === '{') rest = rest.slice(2)
    return rest.length ? max(out, dispatch(rest, cmd, prev, x)) : out
  }
  if (!head.quoted && HEADS.has(head.text)) return out
  return max(out, dispatch(words, cmd, prev, x))
}

const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/

/** environment variables whose value is a command some program will run */
const COMMAND_VARS = new Set([
  'GIT_EXTERNAL_DIFF', 'GIT_SSH_COMMAND', 'GIT_SSH', 'GIT_ASKPASS', 'SSH_ASKPASS', 'SUDO_ASKPASS', 'GIT_EDITOR', 'GIT_SEQUENCE_EDITOR', 'EDITOR', 'VISUAL',
  'PAGER', 'GIT_PAGER', 'MANPAGER', 'LESSOPEN', 'LESSCLOSE', 'GIT_PROXY_COMMAND', 'BROWSER', 'PROMPT_COMMAND', 'FCEDIT',
])
/** variables that make other programs load code or config from somewhere else */
const LOADER_VARS = new Set([
  'BASH_ENV', 'ENV', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH', 'DYLD_FRAMEWORK_PATH', 'NODE_OPTIONS', 'PERL5OPT', 'PERL5LIB',
  'RUBYOPT', 'PYTHONSTARTUP', 'PYTHONPATH', 'PYTHONHOME', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT', 'GIT_CONFIG', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM',
  'GIT_EXEC_PATH', 'GIT_TEMPLATE_DIR', 'GIT_DIR', 'GIT_WORK_TREE', 'ZDOTDIR', 'NPM_CONFIG_SCRIPT_SHELL', 'npm_config_script_shell', 'SHELLOPTS', 'BASHOPTS',
])

/** `NAME=value` (leading assignment, env, export, declare): remember literal values, and judge variables that carry code */
function assignment(w: Word, x: Ctx, standalone: boolean): V {
  const eq = w.text.indexOf('=')
  const name = w.text.slice(0, eq).replace(/\[.*$|\+$/g, '')
  const value = w.text.slice(eq + 1)
  if (standalone) x.vars.set(name, w.dynamic ? null : value)
  if (COMMAND_VARS.has(name)) {
    if (w.dynamic) return v('process', `${name} is set to a command built at runtime`)
    const cmd = name.startsWith('LESS') ? value.replace(/^\|+/, '').replace(/%s/g, 'file') : value
    // GIT_SSH_COMMAND='ssh -i key' only picks the transport; the remote end is git's own
    if (/^GIT_SSH/.test(name) && /^(\S*\/)?ssh$/.test(cmd.trim().split(/\s+/)[0] ?? '')) return v('read')
    return cmd.trim() ? x.recurse(cmd) : v('read')
  }
  if (LOADER_VARS.has(name) || /^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(name)) return v('process', `${name}=… changes what code other programs load`)
  if (name === 'PATH') return v('local', 'PATH=… changes which programs run')
  return v('read')
}

/** credential files read by a command (ssh keys, cloud tokens): a plain read would put them in the transcript */
function readsCredentials(w: Word, x: Ctx, dirs = false): V {
  if (w.dynamic && !/^\$\{?HOME\}?\//.test(w.text)) return v('read')
  const abs = resolveWord(w, x)
  if (!abs) return v('read')
  const label = credentialPath(realOf(abs), { dirs }) ?? credentialPath(abs, { dirs })
  return label ? v('process', `reads credentials (${label})`) : v('read')
}

/** commands that only look at names and metadata, so pointing them at ~/.ssh reads no secrets */
const METADATA_ONLY = new Set(['ls', 'stat', 'file', 'du', 'test', '[', '[[', 'tree', 'mkdir', 'cd', 'pushd', 'realpath', 'readlink', 'basename', 'dirname', 'touch', 'chmod', 'chown', 'echo', 'printf', 'which', 'type', 'mdls', 'xattr'])

function dispatch(words: Word[], cmd: SimpleCommand, prev: SimpleCommand[], x: Ctx): V {
  const head = words[0]
  if (!head) return v('read')
  if (head.dynamic) return dynamicHead(words, cmd, prev, x)
  if (head.glob) return v('process', `runs whatever file matches the pattern ${head.raw}`)
  // an alias defined earlier in this command (`alias s=sudo; s rm -rf /`) runs its definition
  if (!head.quoted && x.aliases.has(head.text) && x.depth < MAX_DEPTH) {
    const def = parseShell(x.aliases.get(head.text)!).commands[0]?.words ?? []
    if (def.length && def[0].text !== head.text) return x.dispatch([...def, ...words.slice(1)], cmd, prev)
  }
  const name = basename(head.text)
  const args = words.slice(1)
  const c: Call = { name, args, words, cmd, prev }
  return max(max(command(c, x), credentialArgs(c, x)), hardDeny(c, x))
}

/** pointing any command at a credential file reads it (cat, cp, base64, scp, tar, ...) */
function credentialArgs(c: Call, x: Ctx): V {
  let out = v('read')
  for (const a of c.args) {
    if (isFlag(a) && !a.text.includes('=')) continue
    const w = isFlag(a) ? { ...a, text: a.text.slice(a.text.indexOf('=') + 1) } : a
    if (!/[~/]|^\.|HOME/.test(w.text)) continue
    out = max(out, readsCredentials(w, x, !METADATA_ONLY.has(c.name)))
  }
  return out
}

function command(c: Call, x: Ctx): V {
  const { name, args, words, cmd, prev } = c
  const head = words[0]
  if (ROOT_RUNNERS.has(name)) return rootRunner(c, x)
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
  // eval / trap / alias all take a command string; a runtime-built one is judged by what builds it (dynamicHead)
  if (name === 'eval') return args.length ? x.recurse(args.map((a) => a.text).join(' ')) : v('read')
  if (name === 'trap') {
    const pos = positionals(args)
    if (!pos.length || hasFlag(args, 'lp')) return v('read')
    // `trap 'cmd' EXIT` runs cmd later; `trap - INT` / `trap '' INT` reset or ignore
    return pos.length > 1 && pos[0].text !== '-' && pos[0].text.trim() ? x.recurse(pos[0].text) : v('read')
  }
  if (name === 'alias') {
    let out = v('read')
    for (const a of positionals(args)) {
      const eq = a.text.indexOf('=')
      if (eq <= 0) continue
      x.aliases.set(a.text.slice(0, eq), a.text.slice(eq + 1))
      out = max(out, x.recurse(a.text.slice(eq + 1)))
    }
    return out
  }
  if (name === 'hash') return hasFlag(args, 'p') ? v('process', 'hash -p points a command name at another program') : v('read')
  if (['export', 'declare', 'typeset', 'readonly', 'local'].includes(name)) {
    let out = v('read')
    for (const a of positionals(args)) if (ASSIGN.test(a.text)) out = max(out, assignment(a, x, true))
    return out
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
    const f = args[0]
    if (f && /\/activate(\.\w+)?$/.test(f.text)) {
      x.venv = true
      return v('read')
    }
    if (!f) return v('read')
    return max(v('local', `${name} ${f.raw} runs a script in the shell`), shellScriptFile(f, name, x, c))
  }
  const runner = commandRunner(c, x)
  if (runner) return runner
  // ln -s is judged like cp below; remember the link so later words that go through it land where it points
  if (name === 'ln' && args.some((a) => !a.quoted && (a.text === '--symbolic' || /^-[a-zA-Z]*s/.test(a.text)))) {
    const made = RULES.ln(c, x) // the link itself is judged before it exists
    noteLink(c, x)
    return made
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
  // running a file this same command just downloaded is `curl | sh` with extra steps
  if (head.text.includes('/')) {
    const abs = resolveWord(head, x)
    if (abs && x.downloaded.has(abs)) return privileged('process', `runs ${head.raw}, which this command downloads first`)
    if (abs && isShellScript(abs)) return shellScriptFile(head, `./${basename(abs)}`, x)
  }
  // a command tack doesn't know, pointed at a path outside the workspace: a snapshot can't undo what it does there
  const outside = outsideArg(c, x)
  if (outside) return v('process', `runs ${render(c)} on ${outside}, outside the workspace`)
  return v('local', `runs ${render(c)}`)
}

/** `ln -s TARGET LINK`: later words in this command that go through LINK really go to TARGET */
function noteLink(c: Call, x: Ctx): void {
  const pos = positionals(c.args, ['-t', '--target-directory', '-S', '--suffix'])
  if (pos.length < 2) return
  const target = pos[0]
  let link = resolveWord(pos[pos.length - 1], x)
  if (!link) return
  try {
    if (statSync(link).isDirectory()) link = join(link, basename(target.text))
  } catch {}
  const t = /^[/~$]/.test(target.text) ? resolveWord(target, x) : target.dynamic ? null : resolve(dirname(link), target.text)
  if (t) x.links.set(link, t)
}

const TEMP_DIRS = [tmpdir(), '/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp', '/var/folders', '/private/var/folders', '/dev/null', '/dev/stdout', '/dev/stderr']
/** the first argument that names a path outside the workspace, scratch and temp dirs (shown short), or null */
function outsideArg(c: Call, x: Ctx): string | null {
  for (const a of c.args) {
    const text = isFlag(a) ? (a.text.includes('=') ? a.text.slice(a.text.indexOf('=') + 1) : '') : a.text
    if (!/^(~|\/|\$HOME\b|\$\{HOME\})/.test(text)) continue
    const abs = resolveWord({ ...a, text }, x)
    if (!abs) continue
    if (isInside(x.root, abs) || (x.scratch && isInside(x.scratch, abs)) || TEMP_DIRS.some((d) => abs === d || abs.startsWith(d + '/'))) continue
    const home = homedir()
    return abs === home ? '~' : abs.startsWith(home + '/') ? '~' + abs.slice(home.length) : abs
  }
  return null
}

const DOWNLOADER = /(^|[\s;|&(`!{])(\S*\/)?(curl|wget|http|https|xh|xhs|aria2c|fetch|lwp-download|lwp-request|GET|POST)(\s|$)/
/** commands whose only output is shell setup (`eval "$(brew shellenv)"`), so running their output is routine */
const ENV_PRINTER = /^\s*(\S*\/)?(brew\s+shellenv|fnm\s+env|pyenv\s+(init|virtualenv-init)|rbenv\s+init|nodenv\s+init|goenv\s+init|jenv\s+init|plenv\s+init|direnv\s+(export|hook)|ssh-agent|gpg-agent|opam\s+env|conda\s+shell\.\w+|mise\s+(activate|env)|rtx\s+(activate|env)|zoxide\s+init|starship\s+init|luarocks\s+path|minikube\s+docker-env|docker-machine\s+env|\S+\s+completion(\s+\w+)?|(\S*\/)?(\w+-)?config\s+--(cflags|libs)\b)/

/** the command name is only known at runtime: `$X push`, `$(echo git) push`, `"$(which node)" x.js` */
function dynamicHead(words: Word[], cmd: SimpleCommand, prev: SimpleCommand[], x: Ctx): V {
  const head = words[0]
  const t = head.text
  // a variable assigned literally earlier in this command
  const m = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(t)
  if (m && x.vars.has(m[1])) {
    const val = x.vars.get(m[1])
    if (val === null || val === undefined) return privileged('process', `runs a command whose name is only known at runtime (${head.raw})`)
    const parsed = parseShell(val).commands[0]?.words ?? []
    return parsed.length ? x.dispatch([...parsed, ...words.slice(1)], cmd, prev) : v('read')
  }
  const sub = /^(?:\$\(([\s\S]*)\)|`([\s\S]*)`)$/.exec(t)
  if (sub) {
    const inner = (sub[1] ?? sub[2]).trim()
    const which = /^(?:which|command\s+-v|type\s+-[pP])\s+([\w.+-]+)$/.exec(inner)
    if (which) return x.dispatch([word(which[1]), ...words.slice(1)], cmd, prev)
    if (DOWNLOADER.test(inner)) return privileged('process', `runs a script downloaded at runtime (${clipText(inner)})`)
    if (ENV_PRINTER.test(inner) && words.length === 1) return v('local', `runs the shell setup that ${clipText(inner)} prints`)
  }
  return privileged('process', `runs a command whose name is only known at runtime (${clipText(head.raw)})`)
}

/** sudo, su, doas, pkexec, run0: always a human's call, and what they run is checked too (`sudo rm -rf /`) */
function rootRunner(c: Call, x: Ctx): V {
  const base = privileged('destructive', `${c.name} runs as root`)
  if (c.name === 'sudoedit') return base
  const t = rootTarget(c.name, c.args)
  if (t.script !== undefined) return max(base, x.recurse(t.script))
  return t.words.length ? max(base, x.dispatch(t.words, c.cmd, c.prev)) : max(base, privileged('destructive', `${c.name} opens a root shell`))
}

/** a shell script file some shell (or ./x.sh) runs: judged by what's in it, or a human's call when it can't be read */
function shellScriptFile(w: Word, label: string, x: Ctx, c?: Call): V {
  // `bash <(curl …)`, `source <(kubectl completion bash)`: the script is another command's output
  const ps = /^[<>]\(([\s\S]*)\)$/.exec(w.text)
  if (ps) {
    if (DOWNLOADER.test(ps[1])) return privileged('process', `${label} runs a script downloaded at runtime`)
    if (ENV_PRINTER.test(ps[1])) return v('read')
    return privileged('local', `${label} runs what \`${clipText(ps[1])}\` prints, which can't be checked first`)
  }
  if (w.dynamic && /\$\(|`/.test(w.text) && DOWNLOADER.test(w.text)) return privileged('process', `${label} runs a script downloaded at runtime`)
  // `sh /dev/stdin <<< '…'`, `source /dev/stdin`, `bash -`: the script is what comes in on stdin
  if (w.text === '-' || /^\/(dev\/stdin|dev\/fd\/0|proc\/self\/fd\/0)$/.test(w.text)) {
    const fed = c ? stdinScript(c) : null
    return fed !== null ? x.recurse(fed) : privileged('local', `${label} runs a script from its input, which can't be checked first`)
  }
  const abs = resolveWord(w, x)
  if (abs === null) return privileged('local', `${label} runs a script whose path is only known when it runs`)
  if (x.downloaded.has(abs)) return privileged('process', `${label} runs ${w.raw}, which this command downloads first`)
  const text = readSmall(abs, 512 * 1024)
  if (typeof text !== 'string') return privileged('local', `${label} runs ${w.raw}, which tack can't read (${text.why})`)
  const r = x.recurse(text)
  return r.effect === 'read' ? v('local', `${label} runs ${w.raw}`) : { ...r, reason: `${label} runs ${w.raw}: ${r.reason ?? r.effect}` }
}

/** a file that runs as a shell script when executed: a sh/bash/zsh shebang, or a .sh name without one */
function isShellScript(abs: string): boolean {
  const head = readHead(abs, 200)
  if (head === null) return false
  if (head.startsWith('#!')) return /^#!\s*(\S*\/)?(env\s+)?(ba|z|da|k|mk)?sh\b/.test(head)
  return /\.(sh|bash|zsh)$/.test(abs)
}

/** a regular file's text, up to max bytes. never opens devices, fifos or sockets (they can block forever) */
function readSmall(abs: string, max: number): string | { why: string } {
  try {
    const st = statSync(abs)
    if (!st.isFile()) return { why: 'it is not a regular file' }
    if (st.size > max) return { why: 'it is too big to check' }
    return readFileSync(abs, 'utf8')
  } catch {
    return { why: 'it may not exist yet' }
  }
}

/** the first n bytes of a regular file, or null */
function readHead(abs: string, n: number): string | null {
  try {
    if (!statSync(abs).isFile()) return null
    const fd = openSync(abs, 'r')
    try {
      const buf = Buffer.alloc(n)
      const got = readSync(fd, buf, 0, n, 0)
      return buf.subarray(0, got).toString('utf8')
    } finally {
      closeSync(fd)
    }
  } catch {
    return null
  }
}

/** literal text fed to a command on stdin: a heredoc / here-string, or `echo …` / `printf …` piped in */
function stdinScript(c: Call): string | null {
  if (c.cmd.stdinText !== undefined) return c.cmd.stdinText
  const feeder = c.prev[c.prev.length - 1]
  const fname = basename(feeder?.words[0]?.text ?? '')
  if (feeder && (fname === 'echo' || fname === 'printf') && feeder.words.slice(1).every((w) => !w.dynamic)) return feeder.words.slice(1).filter((w) => !isFlag(w)).map((w) => w.text).join(' ')
  return null
}

/** the value of an option that takes one: `-c X`, `-cX`, `--command X`, `--command=X` */
function optArg(args: Word[], short: string[], long: string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const t = args[i].text
    if (short.includes(t) || long.includes(t)) return args[i + 1]?.text ?? null
    // combined short flags ending in the option: `script -qc 'cmd'`
    if (!args[i].quoted && /^-[a-zA-Z]{2,}$/.test(t) && short.some((s) => /^-[a-zA-Z]$/.test(s) && t.endsWith(s[1]))) return args[i + 1]?.text ?? null
    for (const l of long) if (t.startsWith(l + '=')) return t.slice(l.length + 1)
    for (const s of short) if (t.startsWith(s) && t.length > s.length && !args[i].quoted && /^-[a-zA-Z]$/.test(s)) return t.slice(s.length)
  }
  return null
}

/**
 * commands whose options or input make them run other commands: busybox applets, flock,
 * script -c, screen, systemd-run, at/batch, less +!, man -P, editors with -c/--eval, tcl.
 * null when the command isn't one of these
 */
function commandRunner(c: Call, x: Ctx): V | null {
  const { name, args } = c
  switch (name) {
    case 'busybox': {
      // `busybox rm -rf ~`, `busybox su`: the applet is the command
      if (!args.length || args[0].text.startsWith('-')) return v('read')
      return x.dispatch(args, c.cmd, c.prev)
    }
    case 'flock': {
      const cmd = optArg(args, ['-c'], ['--command'])
      if (cmd !== null) return x.recurse(cmd)
      let i = 0
      for (; i < args.length && args[i].text.startsWith('-') && !args[i].quoted; i++) if (['-w', '--timeout', '-E', '--conflict-exit-code'].includes(args[i].text)) i++
      const rest = args.slice(i + 1)
      return rest.length ? x.dispatch(rest, c.cmd, c.prev) : v('local', 'flock takes a lock')
    }
    case 'script': {
      const cmd = optArg(args, ['-c'], ['--command'])
      return cmd !== null ? x.recurse(cmd) : v('local', 'script records a shell session')
    }
    case 'screen': {
      if (args.some((a) => a.text === '-X' || /^-[a-zA-Z]*X/.test(a.text))) return privileged('process', 'screen -X types commands into a screen session, which can\'t be checked first')
      if (args.some((a) => /^-(ls|list|wipe)$/.test(a.text))) return v('read')
      let i = 0
      for (; i < args.length && args[i].text.startsWith('-') && !args[i].quoted; i++) if (/^-[a-zA-Z]*[Scehpt]$/.test(args[i].text) && !/^-(dm|d|m|D|r|R|x)$/.test(args[i].text)) i++
      const rest = args.slice(i)
      return rest.length ? x.dispatch(rest, c.cmd, c.prev) : v('local', 'starts a screen session')
    }
    case 'systemd-run': {
      const valued = ['-u', '--unit', '-p', '--property', '-E', '--setenv', '--description', '--slice', '--uid', '--gid', '-M', '--machine', '-H', '--host', '--on-active', '--on-boot', '--on-startup', '--on-unit-active', '--on-unit-inactive', '--on-calendar', '--timer-property', '--path-property', '--socket-property', '--service-type', '--nice', '--working-directory', '-C', '--capsule']
      let i = 0
      for (; i < args.length && args[i].text.startsWith('-') && !args[i].quoted; i++) if (valued.includes(args[i].text)) i++
      const rest = args.slice(i)
      const user = args.some((a) => a.text === '--user')
      const base = user ? v('process', 'systemd-run starts the command as a background service') : privileged('destructive', 'systemd-run starts the command as a system service (as root)')
      return rest.length ? max(base, x.dispatch(rest, c.cmd, c.prev)) : base
    }
    case 'sg': {
      const cmd = optArg(args, ['-c'], [])
      const rest = cmd ?? args.slice(1).map((w) => w.text).join(' ')
      return rest.trim() ? max(v('process', 'sg runs a command with another group'), x.recurse(rest)) : v('local', 'sg opens a shell with another group')
    }
    case 'bwrap': {
      const two = new Set(['--bind', '--ro-bind', '--dev-bind', '--bind-try', '--ro-bind-try', '--dev-bind-try', '--symlink', '--setenv', '--chmod', '--file', '--bind-data', '--ro-bind-data', '--overlay-src'])
      let i = 0
      for (; i < args.length && args[i].text.startsWith('--'); i++) {
        if (args[i].text === '--') {
          i++
          break
        }
        if (two.has(args[i].text)) i += 2
        else if (!/^--(unshare-\w+|share-net|die-with-parent|new-session|as-pid-1|clearenv|disable-userns|assert-userns-disabled)$/.test(args[i].text)) i++
      }
      const rest = args.slice(i)
      return rest.length ? x.dispatch(rest, c.cmd, c.prev) : v('read')
    }
    case 'at':
    case 'batch': {
      if (args.some((a) => /^-(l|c)$/.test(a.text))) return v('read')
      if (args.some((a) => /^-(r|d)$/.test(a.text))) return v('process', `${name} removes scheduled jobs`)
      const file = optArg(args, ['-f'], [])
      const job = file !== null ? shellScriptFile(word(file), name, x) : stdinScript(c) !== null ? x.recurse(stdinScript(c)!) : privileged('process', `${name} schedules commands from its input, which can't be checked first`)
      return max(v('process', `${name} schedules a job to run later, outside any snapshot`), job)
    }
    case 'less':
    case 'more':
    case 'most': {
      // `less +'!rm -rf ~'`: a + command runs at startup, and ! / | in it are shell commands
      let out = v('read')
      for (const a of args) {
        if (!a.text.startsWith('+')) continue
        const bang = a.text.search(/[!|]/)
        if (bang >= 0) out = max(out, max(v('process', `${name} ${a.raw} runs a shell command`), x.recurse(a.text.slice(bang + 1))))
      }
      return out
    }
    case 'man': {
      const pager = optArg(args, ['-P'], ['--pager']) ?? optArg(args, ['-H'], ['--html'])
      return pager !== null ? x.recurse(`${pager} manpage`) : v('read')
    }
    case 'vim':
    case 'vi':
    case 'nvim':
    case 'vimdiff':
    case 'view':
    case 'ex':
    case 'gvim':
    case 'mvim': {
      // ex commands from -c / + / --cmd; `!cmd` in them is a shell command, anything else can't be checked
      const cmds: string[] = []
      for (let i = 0; i < args.length; i++) {
        const t = args[i].text
        if ((t === '-c' || t === '--cmd') && args[i + 1]) cmds.push(args[++i].text)
        else if (t.startsWith('+') && t.length > 1) cmds.push(t.slice(1))
        else if ((t === '-S' || t === '-s' || t === '-u') && args[i + 1]) return privileged('local', `${name} ${t} ${args[i + 1].raw} runs a vim script tack can't check`)
      }
      if (!cmds.length) return v('local', `opens ${name}`)
      let out = v('local', `${name} runs editor commands`)
      for (const cmd of cmds) {
        const bang = /^\s*:?\s*(?:silent!?\s+|exe(?:cute)?\s+['"])?!(.*)$/.exec(cmd)
        if (bang) out = max(out, max(v('process', `${name} runs the shell command ${bang[1]}`), x.recurse(bang[1].replace(/['"]$/, ''))))
        else if (!/^\s*:?\s*(w|wq|x|q|qa|qa!|wqa|q!|set\s+[\w=]+|\d+|\/.+)\s*$/.test(cmd)) out = max(out, privileged('local', `${name} -c ${clipText(cmd)} runs editor commands tack can't check`))
      }
      return out
    }
    case 'emacs':
    case 'emacsclient': {
      const code = args.some((a) => /^-{1,2}(eval|execute|load|l|funcall|f|script|x)$|^--(eval|load|funcall|script)=/.test(a.text))
      return code ? privileged('local', `${name} runs emacs lisp tack can't check`) : v('local', `opens ${name}`)
    }
    case 'tclsh':
    case 'wish':
    case 'expect':
    case 'guile':
    case 'racket':
    case 'sbcl':
    case 'clisp':
      return args.length === 1 && /^(-v|--version)$/.test(args[0].text) ? v('read') : privileged('local', `${name} runs code tack can't check`)
  }
  return null
}

/** a word whose only expansions are variables assigned literally earlier in the command */
function resolvable(w: Word, x: Ctx): boolean {
  return !/`|\$\(/.test(w.text) && [...w.text.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g)].every((m) => typeof x.vars.get(m[1]) === 'string')
}

function clipText(s: string): string {
  const one = s.replace(/\s+/g, ' ').trim()
  return one.length > 60 ? one.slice(0, 57) + '…' : one
}

/** where a script some shell or interpreter runs comes from: `<(curl …)`, a file downloaded earlier in the chain */
function scriptSource(w: Word | undefined, c: Call, x: Ctx): V {
  if (!w) {
    // the script arrives on stdin
    if (c.prev.some((p) => DOWNLOADER.test(' ' + (p.words[0]?.text ?? '') + ' '))) return privileged('process', `pipes a downloaded script into ${c.name}`)
    return v('read')
  }
  if (w.dynamic) {
    const ps = /^[<>]\(([\s\S]*)\)$/.exec(w.text)
    if (ps && DOWNLOADER.test(ps[1])) return privileged('process', `${c.name} runs a script downloaded at runtime`)
    if (ps && ENV_PRINTER.test(ps[1])) return v('read')
    if (!ps && /\$\(|`/.test(w.text) && DOWNLOADER.test(w.text)) return privileged('process', `${c.name} runs a script downloaded at runtime`)
    return v('read') // `bash "$f"` in a loop is just a script like any other
  }
  const abs = resolveWord(w, x)
  if (abs && x.downloaded.has(abs)) return privileged('process', `${c.name} runs ${w.raw}, which this command downloads first`)
  return v('read')
}

/**
 * make / just / task targets are opaque (their recipes aren't bash), so they run as `local`
 * like any project script, except targets whose name says they deploy or publish
 */
function taskRunner(c: Call): V {
  const targets = positionals(c.args, ['-C', '-f', '--file', '-j', '--jobs', '-l', '-o', '-W', '-d', '--justfile', '--working-directory', '-t', '--taskfile']).filter((w) => !w.text.includes('='))
  const hit = targets.find((t) => /(^|[:_-])(deploy|publish|release|ship|upload|promote|rollout)([:_-]|$)/i.test(t.text))
  return hit ? v('outward', `${c.name} ${hit.raw} looks like it deploys or publishes`) : v('local', `runs ${render(c)}`)
}

function parallel(c: Call, x: Ctx): V {
  if (hasFlag(c.args, 'S', ['--sshlogin', '--sshloginfile', '--slf'])) return v('outward', 'parallel -S runs commands on remote hosts')
  const valued = ['-j', '--jobs', '-N', '-n', '-L', '-d', '--delimiter', '-a', '--arg-file', '-I', '--colsep', '-C', '--joblog', '--results', '--tmpdir', '--timeout', '--retries', '-E', '--workdir', '--wd']
  let i = 0
  for (; i < c.args.length; i++) {
    const t = c.args[i].text
    if (valued.includes(t)) i++
    else if (!(t.startsWith('-') && !c.args[i].quoted)) break
  }
  const inner = c.args.slice(i)
  const end = inner.findIndex((w) => /^:::+$/.test(w.text))
  const words = end < 0 ? inner : inner.slice(0, end)
  if (!words.length) return max(v('local', 'parallel runs the commands on its input'), scriptSource(undefined, c, x))
  return x.recurse(words.map((w) => w.text).join(' ') + ' item')
}

function envCmd(c: Call, x: Ctx): V {
  // `env -S 'rm -rf ~'` splits one string into the command and its args
  for (let k = 0; k < c.args.length; k++) {
    const t = c.args[k].text
    const split = t === '-S' || t === '--split-string' ? c.args[k + 1]?.text : /^--split-string=/.test(t) ? t.slice(15) : /^-S./.test(t) && c.args[k].raw.startsWith('-S') ? t.slice(2) : null
    if (split !== null && split !== undefined) {
      const after = c.args.slice(k + (t === '-S' || t === '--split-string' ? 2 : 1)).map((w) => w.raw)
      return x.recurse([split, ...after].join(' '))
    }
  }
  let i = 0
  for (; i < c.args.length; i++) {
    const t = c.args[i].text
    if (t === '-u' || t === '--unset' || t === '-C' || t === '--chdir') i++
    else if (t.startsWith('-')) continue
    else if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) continue
    else break
  }
  const rest = c.args.slice(i)
  return rest.length ? x.dispatch(rest, c.cmd, c.prev) : v('read')
}

function wrapped(c: Call, x: Ctx): V {
  const { valued, skip = 0, floor } = WRAPPERS[c.name]
  if (c.name === 'command' && hasFlag(c.args, 'vV')) return v('read')
  // `taskset -p MASK PID`, `chrt -p PRIO PID`, `strace -p PID`, `prlimit --pid PID`: they act on another process
  if (['taskset', 'chrt', 'strace', 'ltrace', 'prlimit'].includes(c.name) && c.args.some((a) => a.text === '-p' || a.text === '--pid' || a.text.startsWith('--pid='))) return v('process', `${c.name} -p changes or attaches to another process`)
  let i = 0
  for (; i < c.args.length; i++) {
    const t = c.args[i].text
    if (t === '--' && !c.args[i].quoted) {
      i++
      break
    }
    if (valued.includes(t)) i++
    else if (t.startsWith('-') && !c.args[i].quoted) continue
    else break
  }
  // `nice -n 5 cmd` / `caffeinate -i cmd`; `nice 10 cmd` style numeric priorities are rare
  const rest = c.args.slice(i + skip)
  const base = floor ? v(floor, `${c.name} runs a command in another context`) : v('read')
  return rest.length ? max(base, x.dispatch(rest, c.cmd, c.prev)) : base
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
  // `echo / | xargs rm -rf`: when the input is literal, judge the command with it
  const feeder = c.prev[c.prev.length - 1]
  const fname = basename(feeder?.words[0]?.text ?? '')
  const literal = feeder && (fname === 'echo' || fname === 'printf') && feeder.words.slice(1).every((w) => !w.dynamic) ? feeder.words.slice(1).filter((w) => !isFlag(w)).flatMap((w) => w.text.split(/\s+/)).filter(Boolean).map(word) : null
  if (literal?.length) {
    if (replace) return literal.reduce((acc, it) => max(acc, x.dispatch(inner.map((w) => (w.text.includes(replace!) ? { ...w, text: w.text.split(replace!).join(it.text) } : w)), c.cmd, c.prev)), v('read'))
    return x.dispatch([...inner, ...literal], c.cmd, c.prev)
  }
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
      // the recursion's reason first: "downloaded at runtime" says more than "built at runtime"
      if (script.dynamic && !resolvable(script, x)) return max(x.recurse(script.text), privileged('local', `${c.name} -c runs a command built at runtime`))
      return x.recurse(script.text)
    }
    if (!a.text.startsWith('-') || a.quoted) return max(v('local', `${c.name} runs the script ${a.raw}`), shellScriptFile(a, c.name, x, c))
  }
  if (c.cmd.stdinText !== undefined) return x.recurse(c.cmd.stdinText)
  if (c.prev.length) {
    const feeder = c.prev[c.prev.length - 1]
    const fname = basename(feeder.words[0]?.text ?? '')
    const fetched = scriptSource(undefined, c, x)
    if (fetched.effect !== 'read') return fetched
    if ((fname === 'echo' || fname === 'printf') && feeder.words.slice(1).every((w) => !w.dynamic)) {
      return x.recurse(feeder.words.slice(1).filter((w) => !isFlag(w)).map((w) => w.text).join(' '))
    }
    // text tack can't see, run as a script: treated like sudo
    return privileged('local', `${c.name} runs whatever ${fname || 'the previous command'} prints, which can't be checked first`)
  }
  return v('local', `starts an interactive ${c.name}`)
}

function interpreter(c: Call, x: Ctx): V {
  const args = c.args
  if (args.length === 1 && /^(-v|-V|--version|version)$/.test(args[0].text)) return v('read')
  const code = inlineCode(c)
  if (code !== null) {
    const base = c.name === 'osascript' ? v('process', 'osascript runs AppleScript that can control other apps') : v('local', `runs inline ${c.name} code`)
    // `do shell script … with administrator privileges` is sudo with a password dialog
    const admin = c.name === 'osascript' && /with\s+administrator\s+privileges/i.test(code) ? privileged('destructive', 'osascript runs a shell command as root (with administrator privileges)') : v('read')
    return max(max(base, admin), judgeCode(code, x))
  }
  if (args.length === 0 && c.name !== 'osascript') {
    if (c.cmd.stdinText !== undefined) return max(v('local', `runs ${c.name} code from a heredoc`), judgeCode(c.cmd.stdinText, x))
    const fetched = scriptSource(undefined, c, x)
    return fetched.effect !== 'read' ? fetched : v('local', `starts ${c.name}`)
  }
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
  const script = positionals(args, ['-W', '-X', '-r', '--require', '--import', '--loader', '-I', '-M', '-m'])[0]
  let out = v('local', `runs ${render(c, undefined, 1)}`)
  if (script && script.text !== '-') out = max(out, scriptSource(script, c, x))
  else if (c.cmd.stdinText !== undefined) out = max(out, judgeCode(c.cmd.stdinText, x))
  else out = max(out, scriptSource(undefined, c, x))
  return out
}

/** the code passed inline (`python3 -c`, `node -e`, `perl -e`, `osascript -e`, `deno eval`), or null */
function inlineCode(c: Call): string | null {
  const args = c.args
  if (c.name === 'deno' && args[0]?.text === 'eval') return args.slice(1).filter((a) => !isFlag(a)).map((a) => a.text).join('\n') || null
  const parts: string[] = []
  for (let i = 0; i < args.length; i++) {
    const t = args[i].text
    if (args[i].quoted || !t.startsWith('-')) {
      if (/^python/.test(c.name) || c.name === 'node' || c.name === 'bun') break // script name: the rest are its args
      continue
    }
    const takes =
      /^python/.test(c.name) ? /^-[a-zA-Z]*c$/.test(t) :
      c.name === 'node' || c.name === 'bun' ? /^(-e|--eval|-p|--print|-pe|-ep)$/.test(t) :
      c.name === 'php' ? t === '-r' :
      /^-[a-zA-Z]*[eE]$/.test(t)
    if (takes && args[i + 1]) {
      parts.push(args[i + 1].text)
      i++
      if (/^python/.test(c.name)) break
    } else if (/^python/.test(c.name) && /^-[a-zA-Z]*c./.test(t)) {
      parts.push(t.slice(t.indexOf('c') + 1))
      break
    }
  }
  return parts.length ? parts.join('\n') : null
}

/** apis that run a shell command or another program */
const SPAWN_API = /\b(os\.(system|popen|exec\w*|spawn\w*|posix_spawn\w*)|subprocess|pty\.spawn|commands\.getoutput|child_process|exec(File)?Sync|spawnSync|execa|shelljs|Bun\.spawn(Sync)?|Bun\.\$|Deno\.(run|Command)|IO\.popen|Open3|Kernel\.(system|exec|spawn)|shell_exec|passthru|proc_open|popen|do shell script)\b|\b(system|exec|spawn|execFile)\s*\(|`[^`]+`|%x[({[]|\bqx[({[/]/
/** apis that send a request with a body, or open raw connections */
const NET_SEND = /\b(requests|httpx|aiohttp|axios|session)\.(post|put|patch|delete)\b|\burlopen\([^)]*\bdata\s*=|\bRequest\([^)]*\bdata\s*=|\bmethod\s*[:=]\s*['"](POST|PUT|PATCH|DELETE)['"]|\bfetch\s*\([^)]*\bbody\s*:|\b(smtplib|ftplib|paramiko|telnetlib)\b|\bnet\.(connect|createConnection)\b|\bsocket\.(socket|create_connection)\b|Net::HTTP(::(Post|Put|Patch|Delete)|\.post)|LWP::UserAgent|\bcurl_exec\b/i

/**
 * inline interpreter code can do anything, so it is judged by what it visibly reaches for:
 * shell commands it spawns (its string literals, and argv-style lists of them, are
 * classified like bash) and requests it sends. anything else stays `local`
 */
const DELETE_API = /\b(shutil\.rmtree|rmtree|os\.(remove|unlink|rmdir|removedirs)|send2trash|rmSync|rmdirSync|unlinkSync|rimraf|FileUtils\.(rm\w*|remove\w*)|File\.delete|Dir\.(delete|rmdir|unlink)|Deno\.remove(Sync)?|remove_tree|unlink)\s*[(\s]|\.(unlink|rmdir|rmtree)\(|\bfs(Promises)?\.(rm|rmdir|unlink)\b|\bfs\.promises\.(rm|rmdir|unlink)\b/

function judgeCode(code: string, x: Ctx): V {
  let out = v('read')
  // which paths inline code deletes can't be told from here (expanduser("~"), Path.home())
  if (DELETE_API.test(code)) out = max(out, privileged('local', `the inline code deletes files (${clipText(DELETE_API.exec(code)![0])}), and tack can't tell which`))
  if (NET_SEND.test(code)) out = max(out, v('outward', `the inline code sends data over the network (${clipText(NET_SEND.exec(code)![0])})`))
  if (!SPAWN_API.test(code)) return out
  const lits = (src: string) => [...src.matchAll(/'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g)].map((m) => unescapeLit(m[1] ?? m[2] ?? m[3] ?? ''))
  const candidates = new Set<string>(lits(code))
  // argv lists: subprocess.run(['git', 'push']), system("git", "push")
  for (const m of code.matchAll(/[[(]([^[\]()]*)[\])]/g)) {
    const inner = lits(m[1])
    if (inner.length > 1) candidates.add(inner.join(' '))
  }
  for (const cand of candidates) {
    if (!cand.trim() || cand.length > 2000) continue
    const r = x.recurse(cand)
    if (notable(r)) out = max(out, { ...r, reason: `the inline code runs \`${clipText(cand)}\`: ${r.reason ?? r.effect}` })
  }
  return max(v('local', 'the inline code runs other programs'), out)
}

function unescapeLit(s: string): string {
  return s.replace(/\\(.)/g, (_m, ch: string) => (ch === 'n' ? '\n' : ch === 't' ? '\t' : ch))
}

/** classify code typed into a language repl (python, node, irb, ...) the way inline -c/-e code is */
export function classifyCode(code: string, opts: { root: string; cwd: string }): Classification {
  const vars = new Map<string, string | null>()
  const downloaded = new Set<string>()
  const aliases = new Map<string, string>()
  const links = new Map<string, string>()
  const x = { root: opts.root, cwd: opts.cwd, depth: 1, venv: false, src: code, vars, downloaded, aliases, links } as Ctx
  x.recurse = (inner) => classifyString(inner, { root: opts.root, cwd: opts.cwd, depth: 2, src: inner, vars, downloaded, aliases, links })
  x.dispatch = (words, cmd, prev) => dispatch(words, cmd, prev, x)
  const r = max(v('local', 'runs code in a repl'), judgeCode(code, x))
  return {
    effect: r.effect,
    reason: r.catastrophic ?? r.reason,
    ...(r.paths.length ? { paths: [...new Set(r.paths)] } : {}),
    ...(r.privileged ? { privileged: r.privileged } : {}),
    ...(r.catastrophic ? { catastrophic: r.catastrophic, confirm: r.confirm ?? code.trim() } : {}),
  }
}

export { parseShell } from './tools/shell-parse.ts'

/** wrapper commands whose arguments (after their own flags) are another command */
const UNWRAP = new Set(['sudo', 'doas', 'env', 'command', 'builtin', 'exec', 'nohup', 'time', 'nice', 'ionice', 'xargs', 'timeout', 'gtimeout', 'caffeinate', 'stdbuf', 'setsid', 'unbuffer', 'chronic', 'watch', 'coproc', 'parallel'])
const GIT_GLOBAL_VALUED = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env', '--super-prefix'])

/**
 * every simple command in a string the way bash will run it, for matching deny/ask rules: quotes
 * removed, `\git` / `/usr/bin/git` / `"git"` as `git`, wrappers (env, sudo, timeout, xargs, ...)
 * peeled off, git's global options (-C, -c) dropped, and the bodies of bash -c / eval /
 * $(...) included. text matching stays a convenience, not a sandbox; this only closes the
 * cheap spellings
 */
export function commandUnits(command: string, depth = 0): string[] {
  const out = new Set<string>()
  if (depth > MAX_DEPTH) return []
  const parsed = parseShell(command)
  const add = (ws: string[], d: number) => {
    if (!ws.length || d > MAX_DEPTH) return
    const head = basename(ws[0])
    const words = [head, ...ws.slice(1)]
    out.add(words.join(' '))
    if (head === 'git') {
      const rest: string[] = []
      for (let i = 1; i < words.length; i++) {
        if (GIT_GLOBAL_VALUED.has(words[i])) i++
        else if (rest.length === 0 && words[i].startsWith('-')) continue
        else rest.push(words[i])
      }
      out.add(['git', ...rest].join(' '))
    }
    if (UNWRAP.has(head)) {
      let i = 1
      while (i < words.length && (words[i].startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]) || /^\d+(\.\d+)?[smhd]?$/.test(words[i]))) {
        if (/^-(n|u|C|s|k|I|P|L|d|g|p|S)$/.test(words[i]) && head !== 'nohup') i++
        i++
      }
      add(words.slice(i), d + 1)
    }
    if ((SHELLS.has(head) || head === 'eval') && words.length > 1) {
      const c = words.findIndex((w, k) => k > 0 && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(w))
      const script = head === 'eval' ? words.slice(1).join(' ') : c > 0 ? words[c + 1] : undefined
      if (script) for (const u of commandUnits(script, d + 1)) out.add(u)
    }
  }
  for (const cmd of parsed.commands) {
    let ws = cmd.words
    while (ws.length && ((ASSIGN.test(ws[0].raw) && ASSIGN.test(ws[0].text)) || (!ws[0].quoted && KEYWORDS.has(ws[0].text)))) ws = ws.slice(1)
    add(ws.map((w) => w.text), depth)
    if (cmd.stdinText && ws[0] && SHELLS.has(basename(ws[0].text))) for (const u of commandUnits(cmd.stdinText, depth + 1)) out.add(u)
  }
  for (const sub of parsed.substitutions) for (const u of commandUnits(sub, depth + 1)) out.add(u)
  return [...out]
}
