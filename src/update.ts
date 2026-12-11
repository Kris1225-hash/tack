// `tack update`: fast-forward the git checkout tack runs from, and reinstall dependencies
// when the lockfile changed. it never merges, rebases or discards anything: local edits or
// a diverged branch stop it with a note on what to do by hand.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** the checkout this tack is running from (src/.. ) */
export const TACK_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

function git(cwd: string, args: string[], timeout = 120_000): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, timeout, maxBuffer: 16 << 20, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (e, stdout, stderr) =>
      resolve({ code: e ? ((e as { code?: number }).code ?? 1) : 0, out: String(stdout).trim(), err: String(stderr).trim() }),
    )
  })
}

/** npm next to the node that runs tack (so /opt/node26's npm, not an older system one) */
export function installDeps(root: string, log: (s: string) => void): Promise<void> {
  const bin = dirname(process.execPath)
  const npm = existsSync(join(bin, 'npm')) ? join(bin, 'npm') : 'npm'
  // a development checkout (typescript installed) keeps its dev dependencies
  const dev = existsSync(join(root, 'node_modules', 'typescript'))
  const args = ['ci', '--no-audit', '--no-fund', ...(dev ? [] : ['--omit=dev'])]
  log(`dependencies changed: npm ${args.join(' ')}`)
  return new Promise((resolve, reject) => {
    execFile(npm, args, { cwd: root, timeout: 600_000, maxBuffer: 64 << 20, env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` } }, (e, _o, stderr) =>
      e ? reject(new Error(`npm ci failed: ${String(stderr).trim().split('\n').slice(-3).join(' | ')}`)) : resolve(),
    )
  })
}

export interface UpdateResult {
  status: 'updated' | 'current' | 'available' | 'refused'
  from?: string
  to?: string
  /** one line per new commit, newest first */
  commits?: string[]
  /** why nothing happened, and what to do instead */
  message?: string
  depsChanged?: boolean
}

/** fetch, then (unless check) fast-forward. deps go through `deps` so tests don't run npm */
export async function update(root: string, opts: { check?: boolean; log?: (s: string) => void; deps?: (root: string, log: (s: string) => void) => Promise<void> } = {}): Promise<UpdateResult> {
  const log = opts.log ?? (() => {})
  const refused = (message: string): UpdateResult => ({ status: 'refused', message })
  if ((await git(root, ['rev-parse', '--is-inside-work-tree'])).out !== 'true') {
    return refused(`${root} isn't a git checkout, so tack can't update itself. reinstall it with git clone (see the readme).`)
  }
  const branch = (await git(root, ['symbolic-ref', '--short', '-q', 'HEAD'])).out
  if (!branch) return refused('the checkout is on a detached HEAD. check out a branch (git switch main) and run tack update again.')
  const upstream = await git(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])
  if (upstream.code !== 0) return refused(`the branch ${branch} has no upstream to pull from. set one: git branch -u origin/${branch}`)
  log(`fetching ${upstream.out}…`)
  const fetched = await git(root, ['fetch', '--quiet'])
  if (fetched.code !== 0) return refused(`git fetch failed: ${fetched.err.split('\n').slice(-2).join(' ')}`)
  const from = (await git(root, ['rev-parse', '--short', 'HEAD'])).out
  const to = (await git(root, ['rev-parse', '--short', '@{u}'])).out
  const behind = (await git(root, ['log', '--format=%h %s', 'HEAD..@{u}'])).out.split('\n').filter(Boolean)
  const ahead = (await git(root, ['rev-list', '--count', '@{u}..HEAD'])).out
  if (!behind.length) return { status: 'current', from, to: from, commits: [], ...(ahead !== '0' ? { message: `${ahead} local commit(s) not on ${upstream.out}` } : {}) }
  const lockChanged = (await git(root, ['diff', '--name-only', 'HEAD', '@{u}', '--', 'package-lock.json', 'package.json'])).out !== ''
  if (opts.check) return { status: 'available', from, to, commits: behind, depsChanged: lockChanged }
  if (ahead !== '0') return refused(`this checkout has ${ahead} commit(s) that ${upstream.out} doesn't, so it can't fast-forward. merge or rebase by hand in ${root}.`)
  const dirty = (await git(root, ['status', '--porcelain', '--untracked-files=no'])).out
  if (dirty) return refused(`there are uncommitted changes in ${root} (${dirty.split('\n').length} file(s)). commit or stash them, then run tack update again.`)
  const merged = await git(root, ['merge', '--ff-only', '--quiet', '@{u}'])
  if (merged.code !== 0) return refused(`git couldn't fast-forward: ${merged.err.split('\n').slice(-2).join(' ')}`)
  if (lockChanged) await (opts.deps ?? installDeps)(root, log)
  return { status: 'updated', from, to, commits: behind, depsChanged: lockChanged }
}

export function formatUpdate(r: UpdateResult): string {
  const list = (r.commits ?? []).slice(0, 15).map((c) => `  ${c}`)
  const more = (r.commits?.length ?? 0) > 15 ? [`  … ${r.commits!.length - 15} more`] : []
  const n = r.commits?.length ?? 0
  switch (r.status) {
    case 'refused':
      return `tack update: ${r.message}`
    case 'current':
      return `tack is up to date (${r.from})${r.message ? `; ${r.message}` : ''}`
    case 'available':
      return [`${n} new commit${n === 1 ? '' : 's'} (${r.from} → ${r.to})${r.depsChanged ? ', dependencies changed' : ''}. tack update pulls them:`, ...list, ...more].join('\n')
    case 'updated':
      return [`updated ${r.from} → ${r.to} (${n} commit${n === 1 ? '' : 's'}):`, ...list, ...more, 'running sessions keep the old code until you restart them.'].join('\n')
  }
}
