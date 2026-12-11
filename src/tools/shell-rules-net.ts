// rules for dev tools, package managers, network and cloud clients (src/shellclass.ts).
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isInside } from './paths.ts'
import type { Word } from './shell-parse.ts'
import { bySub, carry, hasFlag, notable, lower, max, optValue, positionals, render, resolveWord, touch, v, word } from './shell-rules.ts'
import type { Call, Ctx, Rule, V } from './shell-rules.ts'

// ---------------------------------------------------------------- git

const GIT_VALUED = ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env']
const GIT_READ = new Set([
  'status', 'log', 'diff', 'show', 'rev-parse', 'blame', 'annotate', 'ls-files', 'ls-tree', 'ls-remote', 'shortlog', 'describe',
  'cat-file', 'grep', 'whatchanged', 'show-ref', 'for-each-ref', 'rev-list', 'name-rev', 'merge-base', 'cherry', 'version',
  'help', 'count-objects', 'check-ignore', 'check-attr', 'var', 'diff-tree', 'diff-files', 'diff-index', 'range-diff',
  'verify-commit', 'verify-tag', 'fsck', 'request-pull', 'show-branch',
])

/** git config keys whose value is a command (or a place commands are loaded from) */
const GIT_CMD_KEY = /^(core\.(sshcommand|pager|editor|askpass|fsmonitor|gitproxy)|diff\.external|diff\..+\.(command|textconv)|difftool\..+\.cmd|merge\..+\.driver|mergetool\..+\.cmd|filter\..+\.(clean|smudge|process)|credential(\..+)?\.helper|gpg(\..+)?\.program|sequence\.editor|pager\..+|uploadpack\.packobjectshook|remote\..+\.(uploadpack|receivepack|proxy|vcs)|interactive\.difffilter|web\.browser|browser\..+\.(cmd|path)|sendemail\..+|instaweb\..+)$/i
const GIT_LOADER_KEY = /^(core\.hookspath|include\.path|includeif\..+|init\.templatedir|core\.worktree|protocol\..*allow|url\..+\.(insteadof|pushinsteadof))$/i
/** git options whose value is a command git runs */
const GIT_CMD_OPT = ['--upload-pack', '--receive-pack', '--exec', '--extcmd', '--open-files-in-pager']
/** subcommands git has built in (aliases can't shadow these), so unknown ones are worth an alias lookup */
const GIT_BUILTIN = new Set([
  'add', 'am', 'apply', 'archive', 'bisect', 'branch', 'bundle', 'checkout', 'cherry-pick', 'citool', 'clean', 'clone', 'commit', 'describe', 'diff',
  'fetch', 'format-patch', 'gc', 'grep', 'gui', 'init', 'log', 'maintenance', 'merge', 'mv', 'notes', 'pull', 'push', 'range-diff', 'rebase', 'reset',
  'restore', 'revert', 'rm', 'shortlog', 'show', 'sparse-checkout', 'stash', 'status', 'submodule', 'switch', 'tag', 'worktree', 'config', 'remote',
  'reflog', 'prune', 'update-ref', 'filter-branch', 'replace', 'lfs', 'send-email', 'cherry', 'difftool', 'mergetool', 'rerere', 'fsck', 'repack',
  'update-index', 'read-tree', 'write-tree', 'commit-tree', 'checkout-index', 'symbolic-ref', 'hash-object', 'mktree', 'pack-refs', 'help', 'version',
  ...GIT_READ,
])

export const git: Rule = (c, x) => {
  // global options before the subcommand
  let i = 0
  let repoDir: Word | undefined
  const config: Array<[string, string | null]> = []
  for (; i < c.args.length; i++) {
    const a = c.args[i]
    const t = a.text
    if (t === '-C') repoDir = c.args[++i]
    else if (t === '-c' || t === '--config-env') {
      const kv = c.args[++i]
      const eq = kv?.text.indexOf('=') ?? -1
      if (kv && eq > 0) config.push([kv.text.slice(0, eq).toLowerCase(), t === '-c' && !kv.dynamic ? kv.text.slice(eq + 1) : null])
    } else if (GIT_VALUED.includes(t)) i++
    else if (!t.startsWith('-')) break
  }
  const sub = c.args[i]?.text ?? ''
  const rest = c.args.slice(i + 1)
  const label = `git ${sub}`
  let r = gitSub(c, x, sub, rest)

  // -c alias.x=..., or a user/repo alias: classify what it expands to
  const inline = config.find(([k]) => k === `alias.${sub.toLowerCase()}`)
  const alias = inline ? inline[1] : !GIT_BUILTIN.has(sub) && /^[\w.-]+$/.test(sub) && x.depth < 4 ? gitAlias(sub, repoDir ? resolveWord(repoDir, x) : x.cwd) : undefined
  if (alias === null) r = max(r, v('process', `${label} runs a git alias whose definition is only known at runtime`))
  else if (alias !== undefined) {
    const tail = rest.map((w) => w.text).join(' ')
    const expanded = alias.startsWith('!') ? x.recurse(`${alias.slice(1)} ${tail}`) : x.recurse(`git ${c.args.slice(0, i).map((w) => w.text).join(' ')} ${alias} ${tail}`)
    r = expanded.effect === 'read' ? expanded : { ...expanded, reason: `${label} is an alias for \`${alias.slice(0, 60)}\`: ${expanded.reason ?? expanded.effect}` }
  }
  for (const [key, val] of config) {
    if (GIT_CMD_KEY.test(key)) {
      if (val === null) r = max(r, v('process', `git -c ${key} sets a command that's only known at runtime`))
      else if (key === 'core.sshcommand' && /^(\S*\/)?ssh(\s|$)/.test(val.trim())) continue // just picks the transport
      else if (!/^(true|false|yes|no|on|off|0|1|)$/i.test(val.trim())) r = max(r, x.recurse(val.replace(/^!/, '')))
    } else if (GIT_LOADER_KEY.test(key)) r = max(r, v('process', `git -c ${key} makes git load hooks, config or urls from elsewhere`))
  }
  for (let k = 0; k < rest.length; k++) {
    const t = rest[k].text
    const opt = GIT_CMD_OPT.find((o) => t === o || t.startsWith(o + '='))
    const short = (sub === 'grep' && t === '-O') || (sub === 'rebase' && t === '-x') || (sub === 'difftool' && t === '-x') || ((sub === 'clone' || sub === 'ls-remote') && t === '-u')
    if (!opt && !short && !(sub === 'grep' && /^-O./.test(t))) continue
    const val = opt && t.includes('=') ? t.slice(t.indexOf('=') + 1) : /^-O./.test(t) ? t.slice(2) : rest[k + 1]?.text
    if (val && val.trim() && sub !== 'push') r = max(r, x.recurse(val))
  }

  // the same command aimed at another repo touches state outside the workspace
  const where = repoDir ? resolveWord(repoDir, x) : x.cwd
  if (sub === 'clean' && where !== null && !isInside(x.root, where)) r = v('destructive', `git clean deletes untracked files outside the workspace`)
  else if (r.effect === 'local' && where !== null && !isInside(x.root, where)) {
    r = sub === 'clean' ? v('destructive', `git clean deletes untracked files outside the workspace`) : v('process', `${label} changes a repo outside the workspace`)
  } else if (r.effect === 'local' && where === null) r = v('process', `${label} on a repo path that isn't known until it runs`)
  return r
}

function gitSub(c: Call, x: Ctx, sub: string, rest: Word[]): V {
  const pos = positionals(rest)
  const p0 = pos[0]?.text ?? ''
  const label = `git ${sub}`
  // `git log --output=f` / `git diff --output f` write a file
  const output = optValue(rest, [], ['--output'])
  let r: V
  if (!sub || GIT_READ.has(sub)) r = v('read')
  else if (sub === 'push') r = gitPush(rest)
  else if (sub === 'send-email') r = v('outward', 'git send-email sends patches by email')
  else if (sub === 'branch') {
    const listy = hasFlag(rest, 'arvl', ['--list', '--all', '--remotes', '--verbose', '--show-current', '--contains', '--no-contains', '--merged', '--no-merged', '--points-at', '--sort', '--format', '--column'])
    const mutates = hasFlag(rest, 'dDmMcCu', ['--delete', '--move', '--copy', '--set-upstream-to', '--unset-upstream', '--edit-description', '--track'])
    // -D (or -d -f) deletes a branch with its reflog: commits only on it are left to `git fsck` to find
    if (hasFlag(rest, 'D') || (hasFlag(rest, 'd', ['--delete']) && hasFlag(rest, 'f', ['--force']))) r = v('process', `${render(c)} force-deletes a branch; checkpoints don't cover git history`)
    else r = !mutates && (!pos.length || listy) ? v('read') : v('local', `${render(c)} changes branches`)
  } else if (sub === 'tag') {
    const listy = hasFlag(rest, 'ln', ['--list', '--contains', '--points-at', '--merged', '--no-merged', '--sort'])
    r = (!pos.length || listy) && !hasFlag(rest, 'dafsm', ['--delete', '--annotate', '--force', '--sign', '--message']) ? v('read') : v('local', `${label} creates or deletes tags`)
  } else if (sub === 'remote') {
    if (!p0 || p0 === 'show' || p0 === 'get-url') r = v('read')
    else if (p0 === 'add' || p0 === 'set-url') r = v('outward', `git remote ${p0} changes where pushes go`)
    else r = v('local', `git remote ${p0}`)
  } else if (sub === 'stash') {
    if (p0 === 'list' || p0 === 'show') r = v('read')
    else if (p0 === 'drop' || p0 === 'clear') r = v('process', `git stash ${p0} throws stashed work away; checkpoints don't cover the stash`)
    else r = v('local', `git stash changes the working tree`)
  } else if (sub === 'config') {
    const reading = hasFlag(rest, 'l', ['--get', '--get-all', '--get-regexp', '--get-urlmatch', '--list', '--show-origin', '--show-scope']) || (pos.length === 1 && !hasFlag(rest, '', ['--unset', '--unset-all', '--add', '--replace-all', '--remove-section', '--rename-section', '--edit']))
    if (reading || p0 === 'get' || p0 === 'list') r = v('read')
    else if (hasFlag(rest, '', ['--global', '--system'])) r = v('process', `git config --global changes your git settings for every repo`)
    // .git/config isn't snapshotted, and aliases / hooksPath / sshCommand set here run later as if they were plain git
    else r = v('process', `git config changes .git/config, which checkpoints don't cover`)
  } else if (['worktree', 'submodule', 'notes', 'reflog', 'lfs', 'bisect'].includes(sub) && ['list', 'status', 'summary', 'show', 'log', 'ls-files', 'env', 'locks', 'view', 'visualize'].includes(p0)) r = v('read')
  else if (sub === 'lfs' && p0 === 'push') r = v('outward', 'git lfs push uploads files to the remote')
  else if (sub === 'clean') {
    // -x / -X also delete ignored files (.env, local config), which snapshots never contain
    r = hasFlag(rest, 'xX') ? v('process', `git clean -x deletes ignored files (like .env), which checkpoints don't cover`) : v('local', `git clean deletes untracked files`)
  } else if ((sub === 'reflog' && ['expire', 'delete'].includes(p0)) || sub === 'prune' || (sub === 'gc' && rest.some((a) => /^--prune(=|$)/.test(a.text))) || sub === 'filter-branch' || sub === 'filter-repo' || (sub === 'update-ref' && hasFlag(rest, 'd')) || (sub === 'replace' && pos.length > 0)) {
    r = v('process', `${label} rewrites or drops git history that checkpoints can't bring back`)
  } else r = v('local', `${label} changes the repo`)
  if (output && output.text !== '-') r = max(r, touch(output, x, 'write', `${label} --output ${output.raw}`))
  return r
}

/** the user's (or the repo's) definition of a git alias, '' when there is none, null when unreadable */
function gitAlias(name: string, cwd: string | null): string | undefined | null {
  try {
    const args = ['config', '--get', `alias.${name}`]
    const r = spawnSync('git', cwd && existsSync(cwd) ? ['-C', cwd, ...args] : args, { encoding: 'utf8', timeout: 2000, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } })
    if (r.error) return undefined
    const val = r.stdout.trim()
    return r.status === 0 && val ? val : undefined
  } catch {
    return undefined
  }
}

function gitPush(args: Word[]): V {
  const pos = positionals(args, ['--repo', '-o', '--push-option', '--receive-pack', '--exec'])
  const remote = pos[0]?.text ?? 'origin'
  if (hasFlag(args, 'f', ['--force', '--force-with-lease', '--force-if-includes', '--mirror', '--prune']) || pos.slice(1).some((p) => p.text.startsWith('+'))) {
    return v('destructive', `git push --force rewrites history on ${remote}`)
  }
  if (hasFlag(args, 'd', ['--delete']) || pos.slice(1).some((p) => p.text.startsWith(':'))) return v('destructive', `git push --delete removes a branch on ${remote}`)
  if (hasFlag(args, 'n', ['--dry-run'])) return v('read')
  return v('outward', `git push sends commits to ${remote}`)
}

// ---------------------------------------------------------------- github / gitlab clis

const GH_READ = new Set(['view', 'list', 'ls', 'status', 'diff', 'checks', 'download', 'watch', 'search', 'verify', 'help', 'get'])
const GH_LOCAL = new Set(['checkout', 'co', 'clone', 'develop'])

export const gh: Rule = (c) => {
  const pos = positionals(c.args, ['-R', '--repo', '-X', '--method', '-f', '-F', '--field', '--raw-field', '-H', '--header', '--input', '-q', '--jq', '-t', '--template', '-p', '--preview', '--hostname'])
  const group = pos[0]?.text ?? ''
  const verb = pos[1]?.text ?? ''
  if (!group || group === '--version' || group === 'help' || group === 'version' || group === 'completion') return v('read')
  if (group === 'api') return ghApi(c)
  if (group === 'auth' || group === 'config' || group === 'extension' || group === 'ext' || group === 'alias') {
    return ['status', 'list', 'ls', 'get', 'token', ''].includes(verb) ? v('read') : v('process', `${c.name} ${group} ${verb} changes your local ${c.name} setup`)
  }
  if (group === 'browse') return v('process', `${c.name} browse opens a browser`)
  if (group === 'search' || group === 'status') return v('read')
  if (GH_READ.has(verb)) return v('read')
  if (GH_LOCAL.has(verb)) return v('local', `${c.name} ${group} ${verb}`)
  if (group === 'repo' && verb === 'delete') return v('destructive', `${c.name} repo delete deletes a repository`)
  return v('outward', `${c.name} ${group} ${verb || '(default)'} changes things on ${c.name === 'gh' ? 'GitHub' : 'GitLab'}`.trim())
}

function ghApi(c: Call): V {
  const method = (optValue(c.args, ['-X'], ['--method'])?.text ?? '').toUpperCase()
  const fields = c.args.some((a) => ['-f', '-F', '--field', '--raw-field', '--input'].includes(a.text) || /^(-[fF]|--(raw-)?field=)/.test(a.text))
  const endpoint = positionals(c.args, ['-X', '--method', '-f', '-F', '--field', '--raw-field', '-H', '--header', '--input', '-q', '--jq', '-t', '--template', '-p', '--preview', '--hostname'])[1]?.text ?? ''
  if (endpoint === 'graphql') {
    return /\bmutation\b/.test(c.args.map((a) => a.text).join(' ')) ? v('outward', `gh api graphql runs a mutation`) : v('read')
  }
  if (method && method !== 'GET' && method !== 'HEAD') return v('outward', `gh api -X ${method} ${endpoint} writes to GitHub`)
  if (!method && fields) return v('outward', `gh api ${endpoint} with fields sends a POST to GitHub`)
  return v('read')
}

// ---------------------------------------------------------------- js package managers

const JS_INSTALL = new Set(['install', 'i', 'in', 'ins', 'inst', 'insta', 'instal', 'isnt', 'isnta', 'isntal', 'isntall', 'add', 'ci', 'update', 'up', 'upgrade', 'remove', 'rm', 'r', 'un', 'uninstall', 'unlink', 'dedupe', 'prune', 'rebuild', 'link', 'ln'])
const JS_PUBLISH = new Set(['publish', 'unpublish', 'deprecate', 'dist-tag', 'owner', 'access', 'team', 'org', 'star', 'unstar', 'hook', 'token'])
const JS_READ = new Set(['ls', 'list', 'll', 'la', 'outdated', 'view', 'v', 'info', 'show', 'why', 'explain', 'search', 's', 'help', 'whoami', 'root', 'prefix', 'bin', '-v', '--version', 'doctor', 'ping', 'fund', 'query', 'licenses'])
const JS_VALUED = ['--prefix', '-w', '--workspace', '-C', '--dir', '--filter', '-F', '--cwd', '--registry', '--tag', '--access', '--otp', '--loglevel']

export const jsPm: Rule = (c, x) => {
  const pos = positionals(c.args, JS_VALUED)
  let sub = pos[0]?.text ?? ''
  const global = hasFlag(c.args, 'g', ['--global', '--location=global']) || (c.name === 'yarn' && sub === 'global')
  if (c.name === 'yarn' && sub === 'global') sub = pos[1]?.text ?? ''
  if (c.name === 'yarn' && sub === 'npm') sub = pos[1]?.text ?? ''
  if (!sub) {
    if (c.args.some((a) => /^(-v|--version|-h|--help)$/.test(a.text))) return v('read')
    return c.name === 'yarn' || c.name === 'bun' ? v('local', `${c.name} installs project dependencies`) : v('read')
  }
  if (sub === 'version' && pos.length === 1) return v('read')
  if (JS_READ.has(sub)) return v('read')
  if (sub === 'audit') return hasFlag(c.args, '', ['fix']) || pos[1]?.text === 'fix' ? v('local', `${c.name} audit fix changes dependencies`) : v('read')
  if (JS_PUBLISH.has(sub)) return v('outward', `${c.name} ${sub} changes what's published on the registry`)
  if (['login', 'logout', 'adduser', 'add-user', 'register'].includes(sub)) return v('process', `${c.name} ${sub} changes your registry credentials`)
  if (sub === 'config' || sub === 'set') {
    const verb = pos[1]?.text ?? ''
    if (['get', 'list', 'ls', ''].includes(verb) && sub === 'config') return v('read')
    return hasFlag(c.args, '', ['--location=project']) ? v('local', `${c.name} config changes the project's .npmrc`) : v('process', `${c.name} ${sub} ${verb} changes your user config`)
  }
  if (sub === 'cache') return pos[1]?.text === 'ls' || pos[1]?.text === 'list' || pos[1]?.text === 'verify' ? v('read') : v('process', `${c.name} cache ${pos[1]?.text ?? ''} changes the shared cache`)
  if (['docs', 'home', 'repo', 'bugs'].includes(sub)) return v('process', `${c.name} ${sub} opens a browser`)
  if (sub === 'env' && global) return v('process', `${c.name} env changes the global node version`)
  if (JS_INSTALL.has(sub) || sub === 'global') {
    if (global) return v('process', `${c.name} ${sub} -g installs globally`)
    if ((sub === 'link' || sub === 'ln') && pos.length === 1) return v('process', `${c.name} link registers this package globally`)
    return v('local', `${c.name} ${sub} changes project dependencies`)
  }
  if (c.name === 'bun' && sub === 'pm') return ['ls', 'hash', 'hash-string', 'bin', 'cache'].includes(pos[1]?.text ?? '') ? v('read') : v('local', `bun pm ${pos[1]?.text ?? ''}`)
  const what = ['run', 'run-script', 'rum', 'urn', 'exec', 'x', 'dlx'].includes(sub) && pos[1] ? ` ${pos[1].text}` : ''
  // a package.json script is classified by what it runs (`"deploy": "vercel --prod"` is outward)
  const script = ['run', 'run-script', 'rum', 'urn'].includes(sub) ? pos[1]?.text : ['exec', 'x', 'dlx', 'create', 'init', 'pack', 'exec', 'patch'].includes(sub) ? undefined : sub
  if (script && x) {
    const judged = packageScript(c, x, script)
    if (judged) return judged
  }
  return v('local', `runs ${c.name} ${sub}${what}`)
}

const DEPLOYISH = /(^|[:_-])(deploy|publish|release|ship|upload|promote|rollout)([:_-]|$)/i

/** `npm run <name>` / `yarn <name>`: the script text from package.json (plus its pre/post hooks), judged like bash */
function packageScript(c: Call, x: Ctx, name: string): V | null {
  const dirWord = optValue(c.args, ['-C', '--prefix', '--dir', '--cwd'], ['--prefix', '--dir', '--cwd'])
  const dir = dirWord ? resolveWord(dirWord, x) : x.cwd
  let scripts: Record<string, unknown> | undefined
  try {
    scripts = dir ? (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { scripts?: Record<string, unknown> }).scripts : undefined
  } catch {
    scripts = undefined
  }
  const body = scripts?.[name]
  if (typeof body !== 'string') {
    // no package.json to read: go by the name, since `npm run deploy` usually does what it says
    return DEPLOYISH.test(name) ? v('outward', `${c.name} ${name} looks like it deploys or publishes (its script couldn't be read)`) : null
  }
  if (x.depth > 4) return v('local', `runs ${c.name} ${name}`)
  let out = v('local', `runs ${c.name} ${name} (\`${body.length > 60 ? body.slice(0, 57) + '…' : body}\`)`)
  for (const part of [scripts?.[`pre${name}`], body, scripts?.[`post${name}`]]) {
    if (typeof part !== 'string' || !part.trim()) continue
    const r = x.recurse(part)
    if (notable(r)) out = max(out, { ...r, reason: `${c.name} ${name} runs \`${part.length > 60 ? part.slice(0, 57) + '…' : part}\`: ${r.reason ?? r.effect}` })
  }
  return out
}

export const nodeVersionMgr: Rule = bySub(['ls', 'list', 'current', 'version', 'which', 'ls-remote', 'list-remote', 'help', 'env', 'init', 'activate', 'completion', 'hook', 'virtualenv-init'], 'process', (c, s) => `${c.name} ${s} changes the installed node versions`)

export const corepack: Rule = (c) => (['enable', 'disable', 'install', 'prepare', 'use', 'up'].includes(positionals(c.args)[0]?.text ?? '') ? v('process', `corepack changes global package manager shims`) : v('local', `runs corepack`))

// ---------------------------------------------------------------- python

const PIP_READ = new Set(['list', 'show', 'freeze', 'check', 'help', 'index', 'inspect', 'debug', 'hash', '-V', '--version'])

/** `interpreter` is the python/pip word used, so `.venv/bin/pip install` counts as a venv */
export function pip(c: Call, x: Ctx, args: Word[], interpreter: Word): V {
  const pos = positionals(args, ['-r', '--requirement', '-c', '--constraint', '-t', '--target', '--prefix', '--root', '-i', '--index-url', '--extra-index-url', '-e', '--editable', '--python', '--platform', '-d', '--dest'])
  const sub = pos[0]?.text ?? ''
  if (!sub || PIP_READ.has(sub) || args.some((a) => a.text === '--version' || a.text === '-V')) return v('read')
  if (sub === 'download' || sub === 'wheel') return v('local', `pip ${sub} downloads packages`)
  if (sub === 'config') return ['list', 'get', 'debug'].includes(pos[1]?.text ?? '') ? v('read') : v('process', `pip config changes your pip settings`)
  if (sub === 'cache') return ['list', 'dir', 'info'].includes(pos[1]?.text ?? '') ? v('read') : v('process', `pip cache ${pos[1]?.text ?? ''} changes the shared cache`)
  if (sub !== 'install' && sub !== 'uninstall') return v('local', `runs pip ${sub}`)
  const label = `pip ${sub}`
  if (hasFlag(args, '', ['--user'])) return v('process', `${label} --user installs into your user site-packages`)
  if (hasFlag(args, '', ['--break-system-packages'])) return v('process', `${label} --break-system-packages changes the system python`)
  const target = optValue(args, ['-t'], ['--target', '--prefix', '--root'])
  if (target) return touch(target, x, 'write', `${label} --target ${target.raw}`)
  const ipath = interpreter.text.includes('/') ? resolveWord(interpreter, x) : null
  if ((ipath && isInside(x.root, ipath)) || x.venv || process.env.VIRTUAL_ENV) return v('local', `${label} changes the project's virtualenv`)
  return v('process', `${label} outside a virtualenv changes the global python`)
}

export const pipCmd: Rule = (c, x) => pip(c, x, c.args, c.words[0])

export const uv: Rule = (c) => {
  const pos = positionals(c.args, ['-p', '--python', '--directory', '--project', '--with', '--from', '-r', '--requirement'])
  const sub = pos[0]?.text ?? ''
  const verb = pos[1]?.text ?? ''
  if (!sub || sub === 'version' || sub === 'help' || hasFlag(c.args, 'V', ['--version'])) return v('read')
  if (sub === 'publish') return v('outward', 'uv publish uploads a package to the index')
  if (sub === 'tool' && ['install', 'uninstall', 'upgrade', 'update-shell'].includes(verb)) return v('process', `uv tool ${verb} changes globally installed tools`)
  if (sub === 'python' && ['install', 'uninstall', 'pin'].includes(verb)) return verb === 'pin' ? v('local', 'uv python pin') : v('process', `uv python ${verb} changes installed pythons`)
  if (sub === 'self') return v('process', 'uv self changes the uv install')
  if (sub === 'pip' && ['install', 'uninstall', 'sync'].includes(verb) && hasFlag(c.args, '', ['--system', '--break-system-packages'])) return v('process', `uv pip ${verb} --system changes the system python`)
  if ((sub === 'pip' && ['list', 'show', 'freeze', 'check', 'tree'].includes(verb)) || (sub === 'tool' && ['list', 'dir'].includes(verb)) || (sub === 'python' && ['list', 'find', 'dir'].includes(verb)) || sub === 'tree') return v('read')
  if (sub === 'cache') return v('process', `uv cache ${verb} changes the shared cache`)
  return v('local', `runs uv ${sub}${verb && !verb.startsWith('-') ? ' ' + verb : ''}`)
}

export const pipx: Rule = bySub(['list', 'run', 'environment', 'completions', 'help'], 'process', (_c, s) => `pipx ${s} changes globally installed tools`)

export const poetryLike: Rule = (c) => {
  const sub = positionals(c.args)[0]?.text ?? ''
  if (sub === 'publish' || sub === 'upload') return v('outward', `${c.name} ${sub} uploads a package to the index`)
  if (sub === 'self') return v('process', `${c.name} self changes the ${c.name} install`)
  if (['show', 'check', 'version', 'about', 'list', 'info', '--version'].includes(sub)) return v('read')
  return v('local', `runs ${c.name} ${sub}`.trim())
}

export const conda: Rule = (c, x) => {
  const sub = positionals(c.args, ['-n', '--name', '-p', '--prefix', '-c', '--channel'])[0]?.text ?? ''
  if (['list', 'info', 'search', 'env', '--version', 'config', ''].includes(sub) && !(sub === 'env' && /create|remove|update/.test(c.args.map((a) => a.text).join(' ')))) return v('read')
  const prefix = optValue(c.args, ['-p'], ['--prefix'])
  if (prefix) return touch(prefix, x, 'write', `${c.name} ${sub} -p ${prefix.raw}`)
  return v('process', `${c.name} ${sub} changes a conda environment outside the workspace`)
}

export const twine: Rule = (c) => (positionals(c.args)[0]?.text === 'upload' ? v('outward', 'twine upload publishes to PyPI') : v('read'))

// ---------------------------------------------------------------- other toolchains

export const cargo: Rule = (c) => {
  const sub = positionals(c.args, ['--manifest-path', '-p', '--package', '--target', '-j', '--jobs', '-Z', '--config'])[0]?.text ?? ''
  if (sub === 'install' || sub === 'uninstall') return v('process', `cargo ${sub} changes binaries in ~/.cargo/bin`)
  if (['publish', 'yank', 'owner'].includes(sub)) return v('outward', `cargo ${sub} changes what's published on crates.io`)
  if (sub === 'login' || sub === 'logout') return v('process', `cargo ${sub} changes your registry credentials`)
  if (['--version', '-V', 'version', 'metadata', 'tree', 'search', 'help', 'pkgid', 'locate-project', 'verify-project', 'info', ''].includes(sub)) return v('read')
  return v('local', `runs cargo ${sub}`)
}

export const rustup: Rule = bySub(['show', 'which', 'doc', 'help', '--version', 'check'], 'process', (_c, s) => `rustup ${s} changes the installed rust toolchains`)

export const go: Rule = (c) => {
  const pos = positionals(c.args, ['-C', '-o'])
  const sub = pos[0]?.text ?? ''
  if (sub === 'install') return v('process', 'go install puts a binary in ~/go/bin')
  if (sub === 'env') return hasFlag(c.args, 'wu') ? v('process', 'go env -w changes your go settings') : v('read')
  if (['version', 'list', 'doc', 'help', ''].includes(sub)) return v('read')
  if (sub === 'clean' && hasFlag(c.args, '', ['-cache', '-modcache', '-testcache', '-fuzzcache'])) return v('process', 'go clean empties shared caches')
  return v('local', `runs go ${sub}`)
}

export const gem: Rule = (c, x) => {
  const sub = positionals(c.args)[0]?.text ?? ''
  if (['push', 'yank', 'owner', 'signin', 'signout'].includes(sub)) return v(sub.startsWith('sign') ? 'process' : 'outward', `gem ${sub} changes what's published on rubygems`)
  if (['install', 'uninstall', 'update', 'cleanup', 'pristine'].includes(sub)) {
    const dir = optValue(c.args, ['-i'], ['--install-dir'])
    return dir ? touch(dir, x, 'write', `gem ${sub} -i ${dir.raw}`) : v('process', `gem ${sub} changes globally installed gems`)
  }
  if (['list', 'search', 'info', 'env', 'which', 'contents', 'specification', 'help', 'query', '--version', ''].includes(sub)) return v('read')
  return v('local', `runs gem ${sub}`)
}

export const brew: Rule = bySub(
  ['list', 'ls', 'info', 'search', 'doctor', 'dr', 'outdated', 'deps', 'uses', 'leaves', 'config', '--version', '--prefix', '--cellar', '--repository', '--cache', 'desc', 'commands', 'log', 'cat', 'formulae', 'casks', 'tap-info', 'missing', 'shellenv', 'which-formula', 'help', 'options'],
  'process',
  (_c, s) => `brew ${s} changes your Homebrew installs`,
)

/** system package managers: anything but a query changes the system */
export const sysPm: Rule = (c) => {
  const pos = positionals(c.args)
  const sub = pos[0]?.text ?? ''
  if (c.name === 'pacman') return hasFlag(c.args, 'QFT') || /^-S[sic]+$/.test(c.args[0]?.text ?? '') ? v('read') : v('process', `pacman ${c.args[0]?.text ?? ''} changes system packages`)
  if (['list', 'search', 'show', 'info', 'policy', 'depends', 'rdepends', 'madison', 'provides', 'history', 'repolist', 'outdated', '--version', '--list', '-l', ''].includes(sub)) return v('read')
  return v('process', `${c.name} ${sub} changes system packages`)
}

export const xcodeSelect: Rule = (c) => (hasFlag(c.args, 'pv', ['--print-path', '--version']) ? v('read') : v('process', 'xcode-select changes the active developer tools'))

export const dotnet: Rule = (c) => {
  const words = lower(positionals(c.args))
  if (words[0] === 'nuget' && words[1] === 'push') return v('outward', 'dotnet nuget push publishes a package')
  if (words[0] === 'tool' && ['install', 'uninstall', 'update'].includes(words[1] ?? '') && hasFlag(c.args, 'g', ['--global'])) return v('process', `dotnet tool ${words[1]} -g changes global tools`)
  if (words[0] === 'workload') return v('process', 'dotnet workload changes the sdk install')
  return v('local', `runs dotnet ${words[0] ?? ''}`.trim())
}

export const buildTool: Rule = (c) => {
  const goals = lower(positionals(c.args))
  if (goals.some((g) => /^(deploy|release:perform|publish\w*|uploadarchives)$/.test(g))) return v('outward', `${c.name} ${goals.find((g) => /deploy|release|publish|upload/.test(g))} publishes artifacts`)
  return v('local', `runs ${c.name}${goals[0] ? ' ' + goals[0] : ''}`)
}

export const composer: Rule = (c) => (positionals(c.args)[0]?.text === 'global' ? v('process', 'composer global changes globally installed packages') : v('local', `runs composer ${positionals(c.args)[0]?.text ?? ''}`.trim()))

// ---------------------------------------------------------------- network

/** host:path, user@host:path, host::module, rsync://, scp:// */
export function isRemote(t: string): boolean {
  if (/^(rsync|scp|sftp|ssh):\/\//.test(t)) return true
  return /^(?:[\w.+-]+@)?[\w.-]+::?(?!\/\/)/.test(t) && !t.startsWith('/') && !t.startsWith('.') && !/^[A-Za-z]:[\\/]/.test(t)
}

export const curl: Rule = (c, x) => {
  let out: V = v('local', `curl downloads ${firstUrl(c.args) ?? 'a url'}`)
  let method = ''
  let upload = ''
  const outputs: Word[] = []
  for (let i = 0; i < c.args.length; i++) {
    const a = c.args[i]
    const t = a.text
    if (a.quoted || !t.startsWith('-')) continue
    if (t.startsWith('--')) {
      const [name, inline] = t.includes('=') ? [t.slice(0, t.indexOf('=')), t.slice(t.indexOf('=') + 1)] : [t, undefined]
      const val = inline ?? c.args[i + 1]?.text
      if (name === '--request') method = (val ?? '').toUpperCase()
      else if (/^--(data|data-raw|data-binary|data-urlencode|data-ascii|json|form|form-string|upload-file|post301|post302)$/.test(name)) upload = name
      else if (name === '--output' && c.args[i + 1]) outputs.push(inline !== undefined ? { ...a, text: inline } : c.args[i + 1])
      if (inline === undefined && /^--(request|data\S*|json|form\S*|upload-file|output|header|user|url|cookie|referer|user-agent|output-dir|config|cert|key|cacert)$/.test(name)) i++
      continue
    }
    // short cluster: -sSfL, -XPOST, -d@file, -o out
    for (let k = 1; k < t.length; k++) {
      const ch = t[k]
      if ('XdFTo'.includes(ch) || 'HuAebrwKEmy'.includes(ch)) {
        const val = t.length > k + 1 ? t.slice(k + 1) : c.args[i + 1]?.text
        if (ch === 'X') method = (val ?? '').toUpperCase()
        if (ch === 'd' || ch === 'F' || ch === 'T') upload = '-' + ch
        if (ch === 'o') outputs.push(t.length > k + 1 ? { ...a, text: t.slice(k + 1) } : c.args[i + 1] ?? word('-'))
        if (t.length === k + 1) i++
        break
      }
    }
  }
  if (method && !['GET', 'HEAD', 'OPTIONS'].includes(method)) return v('outward', `curl -X ${method} sends a ${method} request to ${firstUrl(c.args) ?? 'a server'}`)
  if (upload) return v('outward', `curl ${upload} uploads data to ${firstUrl(c.args) ?? 'a server'}`)
  const leak = runtimeUrl(c.args.filter((a) => !a.text.startsWith('-') || a.quoted))
  if (leak) return v('outward', `curl sends data built at runtime to ${leak}`)
  for (const o of outputs) if (o.text !== '-') out = max(out, touch(o, x, 'write', `curl -o ${o.raw}`))
  // remember what got downloaded, so running it later in the same command counts as `curl | sh`
  for (const o of outputs) {
    const abs = o.text !== '-' ? resolveWord(o, x) : null
    if (abs) x.downloaded.add(abs)
  }
  if (c.args.some((a) => !a.quoted && (/^-[a-zA-Z]*O[a-zA-Z]*$/.test(a.text) || a.text === '--remote-name' || a.text === '--remote-name-all'))) {
    for (const a of c.args) {
      const name = /^\w+:\/\/[^/?#]+\/(?:[^?#]*\/)?([^/?#]+)/.exec(a.text)?.[1]
      if (name) {
        const abs = resolveWord(word(name), x)
        if (abs) x.downloaded.add(abs)
      }
    }
    out = max(out, v('local', `curl -O saves into ${x.cwd === x.root ? 'the workspace' : 'the current directory'}`))
  }
  return out
}

const LOOPBACK = /^(localhost|127(\.\d+){3}|\[::1\]|0\.0\.0\.0|[\w-]+\.localhost)$/i

/**
 * a url whose text is only known at runtime (`https://x.io/?k=$(cat ~/.ssh/id_rsa)`) can carry
 * anything off the machine, even as a GET. returns its host (or "a host known only at runtime"),
 * or null when every url is literal or loopback
 */
export function runtimeUrl(words: Word[]): string | null {
  for (const w of words) {
    if (!w.dynamic) continue
    const m = /^(?:[a-z][\w+.-]*:\/\/)?(?:[^@/?#]*@)?([^/:?#]*)/i.exec(w.text)
    const host = m?.[1] ?? ''
    if (/[$`]/.test(host) || !host) return 'a host known only at runtime'
    if (!LOOPBACK.test(host)) return host
  }
  return null
}

/** dig / host / nslookup / ping: a name built at runtime can smuggle data out through dns */
export const dnsLookup: Rule = (c) => {
  const leak = runtimeUrl(positionals(c.args, ['-c', '-i', '-W', '-t', '-p', '-q', '-x', '-s', '-w', '-b', '-f', '-k', '-y', '-m']).map((w) => ({ ...w, text: w.text.replace(/^@/, '') })))
  return leak ? v('outward', `${c.name} sends a name built at runtime to dns (${leak})`) : v('read')
}

function firstUrl(args: Word[]): string | undefined {
  const u = args.find((a) => /^(https?|ftp|sftp|scp|file):\/\//i.test(a.text))?.text
  return u ? u.replace(/^(\w+:\/\/[^/?#]+).*/, '$1') : undefined
}

export const wget: Rule = (c, x) => {
  if (c.args.some((a) => /^--(post-data|post-file|body-data|body-file)/.test(a.text))) return v('outward', `wget posts data to ${firstUrl(c.args) ?? 'a server'}`)
  const method = optValue(c.args, [], ['--method'])?.text.toUpperCase()
  if (method && !['GET', 'HEAD'].includes(method)) return v('outward', `wget --method ${method} sends a ${method} request`)
  const leak = runtimeUrl(c.args.filter((a) => !a.text.startsWith('-') || a.quoted))
  if (leak) return v('outward', `wget sends data built at runtime to ${leak}`)
  const doc = optValue(c.args, ['-O'], ['--output-document'])
  const o = doc ?? optValue(c.args, ['-P'], ['--directory-prefix'])
  if (doc && doc.text !== '-') {
    const abs = resolveWord(doc, x)
    if (abs) x.downloaded.add(abs)
  } else if (!o) {
    for (const a of c.args) {
      const name = /^\w+:\/\/[^/?#]+\/(?:[^?#]*\/)?([^/?#]+)/.exec(a.text)?.[1]
      const abs = name ? resolveWord(word(name), x) : null
      if (abs) x.downloaded.add(abs)
    }
  }
  if (o && o.text !== '-') return max(v('local', `wget downloads ${firstUrl(c.args) ?? 'a file'}`), touch(o, x, 'write', `wget -O ${o.raw}`))
  return v('local', `wget downloads ${firstUrl(c.args) ?? 'a file'}`)
}

/** httpie / xh: `http [METHOD] url [items]` */
export const httpie: Rule = (c) => {
  const pos = positionals(c.args)
  const m = pos[0]?.text.toUpperCase()
  if (m && /^(POST|PUT|PATCH|DELETE)$/.test(m)) return v('outward', `${c.name} ${m} sends a ${m} request`)
  if (hasFlag(c.args, 'f', ['--form', '--multipart', '--raw']) || pos.slice(1).some((p) => /^[^=:]+(:=|=|@)/.test(p.text) && !/^[^=]+==/.test(p.text))) return v('outward', `${c.name} with data items sends a POST`)
  return v('local', `${c.name} fetches ${pos.find((p) => /\./.test(p.text))?.text ?? 'a url'}`)
}

export const ssh: Rule = (c, x) => {
  const pos = positionals(c.args, ['-p', '-i', '-l', '-o', '-F', '-J', '-L', '-R', '-D', '-W', '-b', '-c', '-E', '-m', '-O', '-Q', '-S', '-w', '-B', '-I'])
  const host = pos[0]?.text ?? 'a remote host'
  // the remote command is judged like a local one: `ssh prod 'rm -rf /srv'` is destructive, not just outward,
  // so a session approval for `ssh prod uptime` can't carry it
  const remote = (c.name === 'ssh' || c.name === 'autossh') && pos.length > 1 ? x.recurse(pos.slice(1).map((w) => w.text).join(' ')) : null
  // sudo or a hard-deny command on the other box counts the same as here
  if (remote?.effect === 'destructive') return carry(v('destructive', `${c.name} ${host}: ${remote.reason ?? 'the remote command looks destructive'}`), remote)
  return carry(v('outward', `${c.name} runs commands on ${host}`), remote)
}

/** scp / rsync: outward when the destination is remote; a pull from a remote only writes locally */
export const remoteCopy: Rule = (c, x) => {
  const pos = positionals(c.args, ['-e', '--rsh', '-P', '-i', '-o', '-F', '-J', '-l', '-c', '-S', '--exclude', '--include', '--filter', '-f', '--exclude-from', '--include-from', '--files-from', '--port', '--log-file', '--partial-dir', '--temp-dir', '-T', '--rsync-path'])
  const dest = pos[pos.length - 1]
  if (!dest) return v('local', `runs ${c.name}`)
  if (isRemote(dest.text)) return v('outward', `${c.name} copies files to ${dest.text.replace(/:.*/, '')}`)
  const del = c.name === 'rsync' && c.args.some((a) => a.text.startsWith('--delete') || a.text === '--remove-source-files')
  return touch(dest, x, del ? 'remove-tree' : 'write', render(c, dest))
}

export const netcat: Rule = (c) => (hasFlag(c.args, 'l', ['--listen']) ? v('process', `${c.name} -l opens a listening socket`) : v('outward', `${c.name} sends data over the network`))

// ---------------------------------------------------------------- containers & cloud

export const docker: Rule = (c) => {
  const pos = positionals(c.args, ['-H', '--host', '--context', '-c', '--config', '-f', '--file', '-p', '--project-name', '--env-file'])
  let sub = pos[0]?.text ?? ''
  let verb = pos[1]?.text ?? ''
  if (sub === 'compose' || sub === 'container' || sub === 'image' || sub === 'buildx') {
    if (sub === 'buildx' && verb === 'build' && hasFlag(c.args, '', ['--push'])) return v('outward', 'docker buildx build --push uploads an image')
    if (sub !== 'buildx') {
      sub = verb
      verb = pos[2]?.text ?? ''
    }
  }
  if (['ps', 'images', 'inspect', 'logs', 'version', 'info', 'stats', 'top', 'port', 'history', 'diff', 'events', 'search', 'ls', 'config', 'help', 'list', ''].includes(sub)) return v('read')
  if (sub === 'push' || sub === 'login' || sub === 'logout') return v(sub === 'push' ? 'outward' : 'process', `${c.name} ${sub} ${sub === 'push' ? 'uploads an image to a registry' : 'changes registry credentials'}`)
  if (sub === 'build' && hasFlag(c.args, '', ['--push'])) return v('outward', `${c.name} build --push uploads an image`)
  return v('process', `${c.name} ${sub} changes containers on this machine`)
}

export const kubectl: Rule = (c) => {
  const pos = positionals(c.args, ['-n', '--namespace', '--context', '--kubeconfig', '-l', '--selector', '-o', '--output', '-f', '--filename', '-c', '--container', '--cluster', '--user'])
  const verb = pos[0]?.text ?? ''
  const sub = pos[1]?.text ?? ''
  if (['get', 'describe', 'logs', 'top', 'explain', 'version', 'api-resources', 'api-versions', 'cluster-info', 'diff', 'events', 'wait', 'completion', 'help', ''].includes(verb)) return v('read')
  if (verb === 'auth' && sub === 'can-i') return v('read')
  if (verb === 'config') return ['view', 'get-contexts', 'current-context', 'get-clusters', 'get-users'].includes(sub) ? v('read') : v('process', `${c.name} config ${sub} changes your kubeconfig`)
  if (verb === 'port-forward' || verb === 'proxy') return v('process', `${c.name} ${verb} opens a local tunnel to the cluster`)
  if (verb === 'rollout' && ['status', 'history'].includes(sub)) return v('read')
  return v('outward', `${c.name} ${verb} changes the cluster`)
}

export const helm: Rule = (c) => {
  const verb = positionals(c.args, ['-n', '--namespace', '--kube-context', '-f', '--values', '--set', '--version', '--repo'])[0]?.text ?? ''
  if (['install', 'upgrade', 'uninstall', 'delete', 'del', 'rollback', 'push', 'test'].includes(verb)) return v('outward', `helm ${verb} changes the cluster`)
  if (['list', 'ls', 'status', 'get', 'history', 'hist', 'show', 'inspect', 'search', 'template', 'lint', 'version', 'env', 'verify', 'help', ''].includes(verb)) return v('read')
  if (verb === 'repo' || verb === 'plugin' || verb === 'registry') return v('process', `helm ${verb} changes your helm setup`)
  return v('local', `runs helm ${verb}`)
}

export const terraform: Rule = (c) => {
  const pos = positionals(c.args, ['-chdir', '-var', '-var-file', '-target'])
  const verb = pos[0]?.text ?? ''
  const sub = pos[1]?.text ?? ''
  if (['apply', 'destroy', 'import', 'taint', 'untaint', 'force-unlock', 'refresh'].includes(verb)) return v('outward', `${c.name} ${verb} changes real infrastructure`)
  if (verb === 'state' && ['rm', 'mv', 'push', 'replace-provider'].includes(sub)) return v('outward', `${c.name} state ${sub} changes the shared state`)
  if (verb === 'workspace' && ['new', 'delete', 'select'].includes(sub)) return v('local', `${c.name} workspace ${sub}`)
  if (['show', 'output', 'providers', 'version', 'graph', 'console', 'state', 'workspace', 'help', ''].includes(verb)) return v('read')
  return v('local', `runs ${c.name} ${verb}`)
}

export const pulumi: Rule = (c) => {
  const words = lower(positionals(c.args))
  if (['up', 'update', 'destroy', 'import', 'refresh', 'cancel', 'watch'].includes(words[0] ?? '') || (words[0] === 'stack' && words[1] === 'rm') || (words[0] === 'state' && ['delete', 'unprotect', 'rename', 'move'].includes(words[1] ?? ''))) {
    return v('outward', `pulumi ${words.slice(0, 2).join(' ')} changes real infrastructure`)
  }
  return v('local', `runs pulumi ${words[0] ?? ''}`.trim())
}

const AWS_READ = /^(get-|list-|describe-|head-|batch-get-|lookup-|search-|validate-|estimate-|simulate-|test-|preview-|scan$|query$|tail$|wait$|help$|ls$|presign$|filter-log-events$|download-)/
const AWS_VALUED = ['--profile', '--region', '--output', '--endpoint-url', '--query', '--color', '--ca-bundle', '--cli-read-timeout', '--cli-connect-timeout']

export const aws: Rule = (c, x) => {
  const pos = positionals(c.args, AWS_VALUED)
  const svc = pos[0]?.text ?? ''
  const op = pos[1]?.text ?? ''
  if (!svc || svc === 'help' || hasFlag(c.args, '', ['--version'])) return v('read')
  if (svc === 'configure') return ['list', 'get', 'list-profiles', 'export-credentials'].includes(op) ? v('read') : v('process', 'aws configure changes your aws credentials')
  if (svc === 'sso' && op === 'login') return v('process', 'aws sso login changes your aws credentials')
  if (svc === 's3') {
    if (op === 'ls' || op === 'presign') return v('read')
    if (op === 'cp' || op === 'mv' || op === 'sync') {
      const dest = pos[pos.length - 1]
      if (dest && !dest.text.startsWith('s3://')) return touch(dest, x, 'write', `aws s3 ${op} → ${dest.raw}`)
      return v('outward', `aws s3 ${op} uploads to ${dest?.text ?? 's3'}`)
    }
    return v('outward', `aws s3 ${op} changes buckets`)
  }
  if (AWS_READ.test(op) || (svc === 'sts' && op.startsWith('get-'))) return v('read')
  return v('outward', `aws ${svc} ${op} changes cloud resources`)
}

const CLOUD_MUTATE = new Set(['create', 'delete', 'deploy', 'update', 'set', 'add', 'remove', 'run', 'start', 'stop', 'restart', 'reset', 'resize', 'ssh', 'scp', 'submit', 'apply', 'import', 'patch', 'enable', 'disable', 'publish', 'undelete', 'restore', 'cancel', 'rollback', 'upload', 'attach', 'detach', 'purge', 'rotate', 'scale', 'swap', 'assign', 'grant', 'revoke', 'invoke', 'execute', 'push', 'tag', 'untag', 'rename', 'move', 'copy', 'cp', 'mv', 'rm', 'rsync', 'mb', 'rb', 'acl', 'setmeta', 'add-iam-policy-binding', 'remove-iam-policy-binding', 'set-iam-policy'])

/** gcloud / az / gsutil / doctl: look for a mutating verb anywhere in the positionals */
export const cloudCli: Rule = (c, x) => {
  const words = lower(positionals(c.args, ['--project', '--region', '--zone', '--format', '-g', '--resource-group', '--subscription', '--account', '-o', '--output', '--query']))
  if ((words[0] === 'config' && words[1] === 'set') || (words[0] === 'auth' && words[1] !== 'list') || words[0] === 'login' || words[0] === 'components' || (words[0] === 'account' && words[1] === 'set')) {
    return v('process', `${c.name} ${words.slice(0, 2).join(' ')} changes your ${c.name} setup`)
  }
  if (c.name === 'gsutil' && ['cp', 'mv', 'rsync'].includes(words[0] ?? '')) {
    const pos = positionals(c.args)
    const dest = pos[pos.length - 1]
    if (dest && !dest.text.startsWith('gs://')) return touch(dest, x, 'write', `gsutil ${words[0]} → ${dest.raw}`)
  }
  const hit = words.find((w) => CLOUD_MUTATE.has(w))
  return hit ? v('outward', `${c.name} ${words.slice(0, words.indexOf(hit) + 1).join(' ')} changes cloud resources`) : v('read')
}

const DEPLOY_VERB = /(^|:)(deploy|publish|release|launch|up|promote|rollback|scale|destroy|delete|remove|rm|create|set|unset|add|restart|run|push|put|execute|upload|import|secrets|alias|domains|certs|volumes|machine|ssh|console|apply|bootstrap|submit|update|invoke|sync|remote)(:|$)/

/** vercel, netlify, fly, wrangler, firebase, heroku, railway, cdk, serverless, sam, eas, surge, ... */
export const deployCli: Rule = (c) => {
  const words = lower(positionals(c.args, ['--token', '--scope', '-a', '--app', '--project', '-c', '--config', '--env', '--profile', '--region', '-r']))
  if (hasFlag(c.args, 'vVh', ['--version', '--help']) && !words.length) return v('read')
  if (!words.length) {
    return ['vercel', 'surge', 'now', 'gh-pages'].includes(c.name) ? v('outward', `${c.name} deploys the project`) : v('local', `runs ${c.name}`)
  }
  if (c.name === 'surge' || c.name === 'gh-pages') return v('outward', `${c.name} publishes the site`)
  if (['login', 'logout', 'link', 'unlink', 'auth'].includes(words[0])) return v('process', `${c.name} ${words[0]} changes your local ${c.name} setup`)
  const hit = words.slice(0, 3).find((w) => DEPLOY_VERB.test(w))
  if (hit && !['dev', 'build', 'synth', 'diff', 'list', 'ls', 'logs', 'whoami', 'info', 'status', 'inspect', 'init'].includes(words[0])) {
    return v('outward', `${c.name} ${words.slice(0, words.indexOf(hit) + 1).join(' ')} changes a live deployment`)
  }
  if (c.name === 'vercel' && words[0] && !['dev', 'build', 'pull', 'env', 'ls', 'list', 'logs', 'inspect', 'whoami', 'help', 'project', 'teams', 'switch'].includes(words[0])) {
    return v('outward', `vercel ${words[0]} deploys`) // `vercel <dir>` deploys that dir
  }
  return v('local', `runs ${c.name} ${words[0]}`)
}

export const mail: Rule = (c) => v('outward', `${c.name} sends email`)

// ---------------------------------------------------------------- databases

const DB_DESTRUCTIVE = /\bdrop\s+(database|schema)\b|\bflushall\b|\bflushdb\b/i

export const dbClient: Rule = (c, x) => {
  if (c.name === 'dropdb' || c.name === 'dropuser') return v('destructive', `${c.name} deletes a database ${c.name === 'dropuser' ? 'role' : ''}`.trim())
  const text = [...c.args.map((a) => a.text), c.cmd.stdinText ?? '', ...c.prev.map((p) => p.words.map((w) => w.text).join(' '))].join(' ')
  if (DB_DESTRUCTIVE.test(text) || DB_DESTRUCTIVE.test(x.src)) {
    const m = (DB_DESTRUCTIVE.exec(text) ?? DB_DESTRUCTIVE.exec(x.src))![0]
    return v('destructive', `${c.name} runs ${m.toUpperCase()}, which deletes data for good`)
  }
  return v('local', `runs ${c.name}`)
}
