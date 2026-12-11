// shadow-git checkpoints (research/03 §5.16 + P22). a separate git repo at `gitDir`
// is pointed at the workspace with `--git-dir/--work-tree` and its own index, so the
// user's real repo, index and refs are never touched. snapshots capture everything in
// the work tree (shell-made changes too), honoring the workspace's .gitignore files plus
// a default exclude list, and skipping very large files.
//
// nested repos / submodules: git refuses to `add -A` an empty nested repo and adds a
// populated one as a gitlink. we want their files as ordinary content (their `.git`
// dirs are skipped by git as always), so before staging we seed one placeholder index
// entry under each nested repo dir; git then recurses into it like any tracked
// directory, and `add -A` drops the placeholder again because it doesn't exist on disk.
import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { devNull, homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { randomBytes } from 'node:crypto'
import { isInside, resolvePath } from './tools/paths.ts'
import type { Checkpointer, CheckpointInfo, FileChange, RestoreResult } from './types.ts'

/** written to <gitDir>/info/exclude on every init (on top of the workspace's own .gitignore files) */
export const DEFAULT_EXCLUDES = [
  'node_modules/',
  '.venv/',
  'venv/',
  '__pycache__/',
  '.DS_Store',
  '.tox/',
  '.mypy_cache/',
  '.pytest_cache/',
  '.next/',
  '.turbo/',
  'target/',
  '*.pyc',
  '.tack-scratch/',
  // other version-control metadata: rolling it back would corrupt those repos
  '.hg/',
  '.svn/',
  '.jj/',
]

export interface CheckpointerOptions {
  /** refuse to checkpoint workspaces with more non-ignored files than this. default 50_000 */
  maxFiles?: number
  /** files larger than this are left out of snapshots. default 20 MB */
  maxFileBytes?: number
  /** git binary. default 'git' */
  git?: string
}

const REF = 'refs/tack/head'
const ID_RE = /^[0-9a-f]{4,64}$/i
const PLACEHOLDER = '.tack-placeholder'
const LIST_LIMIT = 1000

interface GitRun {
  stdout: string
  stderr: string
  code: number
}

interface GitOpts {
  input?: string
  /** use this index file instead of the shadow repo's own */
  index?: string
  /** core.excludesFile for this call (default: the generated large-file list) */
  excludesFile?: string
  /** exit codes that count as success besides 0 */
  ok?: number[]
  /** pathspec-style arguments are patterns here (check-ignore refuses literal pathspecs) */
  patterns?: boolean
}

class GitError extends Error {
  constructor(args: string[], r: GitRun) {
    super(`git ${args.slice(0, 2).join(' ')} failed (exit ${r.code}): ${r.stderr.trim().split('\n').slice(-3).join(' | ') || '(no stderr)'}`)
  }
}

export class ShadowGitCheckpointer implements Checkpointer {
  readonly gitDir: string
  /** why checkpoints are off, for the ui. null when available */
  unavailableReason: string | null = 'checkpoints are not initialized yet'

  #root: string
  #available = false
  #git: string
  #maxFiles: number
  #maxFileBytes: number
  #emptyBlob = ''
  #queue: Promise<unknown> = Promise.resolve()

  constructor(root: string, gitDir: string, opts: CheckpointerOptions = {}) {
    this.#root = root
    this.gitDir = gitDir
    this.#git = opts.git ?? 'git'
    this.#maxFiles = opts.maxFiles ?? 50_000
    this.#maxFileBytes = opts.maxFileBytes ?? 20 * 1024 * 1024
  }

  get available(): boolean {
    return this.#available
  }

  get root(): string {
    return this.#root
  }

  /** create the shadow repo if needed and decide whether checkpoints can run here. never throws */
  init(): Promise<void> {
    return this.#lock(async () => {
      this.#available = false
      try {
        const reason = await this.#init()
        this.unavailableReason = reason
        this.#available = reason === null
      } catch (err) {
        this.unavailableReason = `checkpoints are off: ${(err as Error).message}`
      }
    })
  }

  async #init(): Promise<string | null> {
    let root: string
    try {
      root = realpathSync(this.#root)
    } catch {
      return `checkpoints are off: the workspace ${this.#root} doesn't exist.`
    }
    this.#root = root
    if (root === sep || root === '/') return 'checkpoints are off: the workspace is the filesystem root (/). start tack inside a project directory to get undo.'
    let home = homedir()
    try {
      home = realpathSync(home)
    } catch {
      /* keep the lexical one */
    }
    if (root === home) return 'checkpoints are off: the workspace is your home directory. start tack inside a project directory to get undo.'

    try {
      await this.#run(['--version'], {}, false)
    } catch {
      return "checkpoints are off: git isn't installed (or isn't on PATH), and undo is built on it."
    }

    if (!existsSync(join(this.gitDir, 'HEAD'))) {
      mkdirSync(dirname(this.gitDir), { recursive: true })
      await this.#run(['-c', 'init.defaultBranch=tack', 'init', '--bare', '-q', this.gitDir], {}, false)
    }
    const marker = join(this.gitDir, 'tack-root')
    if (existsSync(marker)) {
      const owner = readFileSync(marker, 'utf8').trim()
      if (owner && owner !== root) return `checkpoints are off: the checkpoint store ${this.gitDir} belongs to another workspace (${owner}).`
    } else {
      writeFileSync(marker, root + '\n')
    }

    const excludes = [...DEFAULT_EXCLUDES]
    // never snapshot the checkpoint store itself
    if (isInside(root, this.gitDir)) excludes.push('/' + escapeIgnore(relative(root, this.gitDir).split(sep).join('/')) + '/')
    mkdirSync(join(this.gitDir, 'info'), { recursive: true })
    writeFileSync(join(this.gitDir, 'info', 'exclude'), `# written by tack on every start; edit .gitignore in the workspace instead\n${excludes.join('\n')}\n`)
    if (!existsSync(this.#largeList)) writeFileSync(this.#largeList, '')

    this.#emptyBlob = (await this.#gitRun(['hash-object', '-w', '--stdin'], { input: '' })).stdout.trim()

    const count = await this.#countFiles(this.#maxFiles)
    if (count > this.#maxFiles) {
      return `checkpoints are off: the workspace has more than ${this.#maxFiles.toLocaleString('en-US')} files that aren't gitignored, too many to snapshot quickly. add build output and data dirs to .gitignore, or start tack in a smaller directory.`
    }
    return null
  }

  // ---------------------------------------------------------------- checkpointer api

  snapshot(label: string, turn: number): Promise<string | null> {
    if (!this.#available) return Promise.resolve(null)
    return this.#lock(() => this.#snapshot(label, turn))
  }

  list(): Promise<CheckpointInfo[]> {
    if (!this.#available) return Promise.resolve([])
    return this.#lock(async () => {
      const head = await this.#head()
      if (!head) return []
      const out = (await this.#gitRun(['log', '--no-color', '--no-decorate', `-n${LIST_LIMIT}`, '--format=%H%x1f%ct%x1f%B%x1e', head.commit])).stdout
      const items: CheckpointInfo[] = []
      for (const rec of out.split('\x1e')) {
        const [sha, ct, body] = rec.replace(/^\n+/, '').split('\x1f')
        if (!sha || !body) continue
        const meta = parseMessage(body)
        items.push({ id: short(sha), label: meta.label, at: meta.at ?? Number(ct) * 1000, turn: meta.turn })
      }
      return items
    })
  }

  restore(id: string, paths?: string[]): Promise<RestoreResult> {
    if (!this.#available) return Promise.resolve({ restored: [], removed: [] })
    return this.#lock(() => this.#restore(id, paths))
  }

  changesSince(id: string): Promise<FileChange[]> {
    if (!this.#available) return Promise.resolve([])
    return this.#lock(async () => {
      const from = await this.#treeOf(id)
      const to = await this.#withTempIndex((index) => this.#stage(index))
      const z = (args: string[]) => this.#gitRun(['diff-tree', '-r', '-z', '--no-renames', ...args, from, to]).then((r) => r.stdout.split('\0'))
      const [status, numstat] = await Promise.all([z(['--name-status']), z(['--numstat'])])
      const counts = new Map<string, [number, number]>()
      for (const rec of numstat) {
        const m = /^(-|\d+)\t(-|\d+)\t([\s\S]+)$/.exec(rec)
        if (m) counts.set(m[3], [m[1] === '-' ? 0 : Number(m[1]), m[2] === '-' ? 0 : Number(m[2])])
      }
      const changes: FileChange[] = []
      for (let i = 0; i + 1 < status.length; i += 2) {
        const code = status[i]
        const path = status[i + 1]
        if (!code || !path) continue
        const [added, removed] = counts.get(path) ?? [0, 0]
        changes.push({ path, status: code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'modified', added, removed })
      }
      return changes.sort((a, b) => cmp(a.path, b.path))
    })
  }

  /**
   * which of these absolute paths a snapshot would leave out, so restoring can't bring back
   * what a write does to them: gitignored or default-excluded files (.env, node_modules/),
   * files over the size cap, files with other hard links (restore re-creates the file, so the
   * other names keep the new content), anything in .git or the checkpoint store, paths outside
   * the workspace. returns [{path, why}] for the uncovered ones only
   */
  uncovered(paths: string[]): Promise<Array<{ path: string; why: string }>> {
    if (!this.#available || !paths.length) return Promise.resolve([])
    return this.#lock(async () => {
      const out: Array<{ path: string; why: string }> = []
      const check: Array<{ path: string; rel: string }> = []
      for (const p of paths) {
        const rel = this.#rel(p)
        if (rel === null) {
          out.push({ path: p, why: 'it is outside the workspace' })
          continue
        }
        if (rel.split('/').some((seg) => seg.toLowerCase() === '.git')) {
          out.push({ path: p, why: "it is inside .git (the repo's own metadata is never snapshotted)" })
          continue
        }
        const abs = join(this.#root, rel)
        if (isInside(this.gitDir, abs) || isInside(abs, this.gitDir)) {
          out.push({ path: p, why: 'it is part of the checkpoint store' })
          continue
        }
        try {
          const st = lstatSync(abs)
          if (st.isFile() && st.size > this.#maxFileBytes) {
            out.push({ path: p, why: `it is over the ${Math.round(this.#maxFileBytes / 1048576)} MB snapshot limit` })
            continue
          }
          if (st.isFile() && st.nlink > 1) {
            out.push({ path: p, why: 'it has other hard links, which a restore would leave changed' })
            continue
          }
        } catch {
          /* doesn't exist yet: only ignore rules matter */
        }
        if (rel) check.push({ path: p, rel })
      }
      if (check.length) {
        // tracked (already-snapshotted) files stay covered even if they match an ignore rule now
        const r = await this.#gitRun(['check-ignore', '-z', '-v', '-n', '--stdin'], { input: check.map((c) => c.rel).join('\0') + '\0', ok: [1], patterns: true })
        const f = r.stdout.split('\0')
        for (let i = 0; i + 3 < f.length; i += 4) {
          const [source, , pattern, rel] = [f[i], f[i + 1], f[i + 2], f[i + 3]]
          if (!source) continue
          const hit = check.find((c) => c.rel === rel)
          if (!hit) continue
          const from = source === join(this.gitDir, 'info', 'exclude') ? "tack's default excludes" : source === this.#largeList ? 'the snapshot size limit' : isAbsolute(source) ? relative(this.#root, source) || source : source
          out.push({ path: hit.path, why: `it is ignored (${pattern} in ${from}), and snapshots skip ignored files` })
        }
      }
      return out
    })
  }

  diff(id: string, path?: string): Promise<string> {
    if (!this.#available) return Promise.resolve('')
    return this.#lock(async () => {
      const from = await this.#treeOf(id)
      const spec = path === undefined ? [] : this.#pathspecs([path])
      const to = await this.#withTempIndex((index) => this.#stage(index))
      const r = await this.#gitRun(['diff-tree', '-r', '-p', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', from, to, '--', ...spec])
      return r.stdout
    })
  }

  // ---------------------------------------------------------------- internals

  async #snapshot(label: string, turn: number): Promise<string> {
    const tree = await this.#stage()
    for (let attempt = 0; ; attempt++) {
      const head = await this.#head()
      if (head && head.tree === tree) return short(head.commit)
      const message = `${oneLine(label) || 'checkpoint'}\n\nTack-Turn: ${Math.trunc(turn) || 0}\nTack-At: ${Date.now()}\n`
      const commit = (await this.#gitRun(['commit-tree', tree, ...(head ? ['-p', head.commit] : []), '-F', '-'], { input: message })).stdout.trim()
      // compare-and-swap, in case another tack process on this workspace moved the ref
      const cas = await this.#gitRun(['update-ref', '-m', 'tack checkpoint', REF, commit, head ? head.commit : ''], { ok: [1, 128] })
      if (cas.code === 0) return short(commit)
      if (attempt >= 3) throw new GitError(['update-ref', REF], cas)
    }
  }

  async #restore(id: string, paths?: string[]): Promise<RestoreResult> {
    const target = await this.#resolve(id)
    const spec = paths === undefined ? [] : this.#pathspecs(paths)
    if (paths !== undefined && paths.length === 0) return { restored: [], removed: [] }
    // restore is itself undoable: everything we might overwrite or remove is in this snapshot
    const head = await this.#head()
    await this.#snapshot(`before restore to ${short(target)}`, head ? await this.#turnOf(head.commit) : 0)
    const current = (await this.#head())!.tree
    const targetTree = (await this.#gitRun(['rev-parse', `${target}^{tree}`])).stdout.trim()
    const out = (await this.#gitRun(['diff-tree', '-r', '-z', '--no-renames', '--name-status', current, targetTree, '--', ...spec])).stdout.split('\0')

    const toRemove: string[] = []
    const toWrite: string[] = []
    /** in the target but not in the current snapshot */
    const added = new Set<string>()
    for (let i = 0; i + 1 < out.length; i += 2) {
      const code = out[i]
      const path = out[i + 1]
      if (!code || !path) continue
      if (code === 'D') toRemove.push(path)
      else {
        toWrite.push(path) // A, M, T
        if (code === 'A') added.add(path)
      }
    }

    const removed: string[] = []
    for (const rel of toRemove) {
      const abs = join(this.#root, rel)
      try {
        rmSync(abs, { force: true })
        removed.push(rel)
        pruneEmptyDirs(this.#root, dirname(abs))
      } catch {
        /* left in place; it's still in the safety snapshot either way */
      }
    }

    // a path the target has but the current snapshot doesn't, yet exists on disk, is ignored or
    // too big to snapshot: it isn't ours to overwrite
    const write = toWrite.filter((rel) => !added.has(rel) || !exists(join(this.#root, rel)))
    if (write.length) {
      await this.#withTempIndex(async (index) => {
        await this.#gitRun(['read-tree', targetTree], { index })
        await this.#gitRun(['checkout-index', '-f', '-z', '--stdin'], { index, input: write.join('\0') + '\0' })
      }, false)
    }
    return { restored: write.sort(cmp), removed: removed.sort(cmp) }
  }

  /**
   * stage the whole work tree into `index` (default: the shadow repo's own, whose stat
   * cache makes this fast) and return the tree id. large files are excluded first
   */
  async #stage(index?: string): Promise<string> {
    const large = new Set<string>()
    const grownTracked = new Set<string>()
    for (let pass = 0; ; pass++) {
      const r = await this.#gitRun(['ls-files', '-z', '-t', '-o', '-m', '--exclude-standard'], { index, excludesFile: devNull })
      const nested: string[] = []
      for (const rec of r.stdout.split('\0')) {
        if (rec.length < 3) continue
        const tag = rec[0]
        const rel = rec.slice(2)
        if (tag === '?' && rel.endsWith('/')) {
          nested.push(rel)
          continue
        }
        const size = fileSize(join(this.#root, rel))
        if (size === null || size <= this.#maxFileBytes) continue
        large.add(rel)
        if (tag !== '?') grownTracked.add(rel)
      }
      if (!nested.length || pass >= 16) break
      // nested repos: seed a placeholder so git walks into them as plain directories
      const seed = nested.map((d) => `100644 ${this.#emptyBlob}\t${d}${PLACEHOLDER}`).join('\0') + '\0'
      await this.#gitRun(['update-index', '--add', '-z', '--index-info'], { index, input: seed })
    }
    writeFileSync(this.#largeList, [...large].map((p) => '/' + escapeIgnore(p)).join('\n') + (large.size ? '\n' : ''))
    if (grownTracked.size) {
      // a tracked file that grew past the cap: drop it from the snapshot rather than store it
      await this.#gitRun(['update-index', '--force-remove', '-z', '--stdin'], { index, input: [...grownTracked].join('\0') + '\0' })
    }
    // --ignore-errors: an unreadable or vanishing file shouldn't sink the whole snapshot
    await this.#gitRun(['add', '-A', '--ignore-errors', '--', '.'], { index, ok: [1] })
    return (await this.#gitRun(['write-tree'], { index })).stdout.trim()
  }

  /** run fn with a throwaway index (seeded from the shadow index so its stat cache applies) */
  async #withTempIndex<T>(fn: (index: string) => Promise<T>, seed = true): Promise<T> {
    const index = join(this.gitDir, `tmp-index-${process.pid}-${randomBytes(4).toString('hex')}`)
    const main = join(this.gitDir, 'index')
    try {
      if (seed && existsSync(main)) {
        copyFileSync(main, index)
        // keep the original mtime so git's racy-entry check still sees racily-clean entries
        const st = statSync(main)
        utimesSync(index, st.atime, st.mtime)
      }
      return await fn(index)
    } finally {
      rmSync(index, { force: true })
      rmSync(index + '.lock', { force: true })
    }
  }

  async #countFiles(cap: number): Promise<number> {
    // nested repos show up as one `dir/` entry; seed them and recount so their files count too
    for (let pass = 0; ; pass++) {
      const { count, nested } = await this.#streamCount(cap)
      if (count > cap || !nested.length || pass >= 16) return count
      const seed = nested.map((d) => `100644 ${this.#emptyBlob}\t${d}${PLACEHOLDER}`).join('\0') + '\0'
      await this.#gitRun(['update-index', '--add', '-z', '--index-info'], { input: seed })
    }
  }

  /** count non-ignored files, stopping git as soon as the count passes cap */
  #streamCount(cap: number): Promise<{ count: number; nested: string[] }> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.#git, [...this.#base(devNull), 'ls-files', '-z', '-c', '-o', '--exclude-standard'], { cwd: this.#root, env: this.#env(), stdio: ['ignore', 'pipe', 'ignore'] })
      let count = 0
      let partial = ''
      const nested: string[] = []
      let killed = false
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => {
        const parts = (partial + chunk).split('\0')
        partial = parts.pop() ?? ''
        for (const p of parts) {
          if (p.endsWith('/')) nested.push(p)
          else if (!p.endsWith(PLACEHOLDER)) count++
        }
        if (count > cap && !killed) {
          killed = true
          child.kill('SIGKILL')
        }
      })
      child.on('error', reject)
      child.on('close', (code) => {
        if (killed || code === 0) resolve({ count, nested })
        else reject(new Error(`git ls-files failed (exit ${code})`))
      })
    })
  }

  async #head(): Promise<{ commit: string; tree: string } | null> {
    const out = (await this.#gitRun(['for-each-ref', '--format=%(objectname) %(tree)', REF])).stdout.trim()
    if (!out) return null
    const [commit, tree] = out.split(' ')
    return commit && tree ? { commit, tree } : null
  }

  async #turnOf(commit: string): Promise<number> {
    const body = (await this.#gitRun(['log', '-1', '--format=%B', commit])).stdout
    return parseMessage(body).turn
  }

  /** full commit sha for a checkpoint id, or a model/user-readable error */
  async #resolve(id: string): Promise<string> {
    const trimmed = String(id ?? '').trim()
    if (!ID_RE.test(trimmed)) throw new Error(`"${id}" is not a checkpoint id (expected a hex id from the checkpoint list).`)
    const r = await this.#gitRun(['rev-parse', '-q', '--verify', `${trimmed}^{commit}`], { ok: [1, 128] })
    const sha = r.stdout.trim()
    if (r.code !== 0 || !sha) throw new Error(`no checkpoint with id ${trimmed} in this workspace (it may be from another workspace, or ambiguous).`)
    return sha
  }

  async #treeOf(id: string): Promise<string> {
    const sha = await this.#resolve(id)
    return (await this.#gitRun(['rev-parse', `${sha}^{tree}`])).stdout.trim()
  }

  /** workspace-relative pathspecs ('' = everything). throws for paths outside the workspace */
  #pathspecs(paths: string[]): string[] {
    const out: string[] = []
    for (const p of paths) {
      const rel = this.#rel(p)
      if (rel === null) throw new Error(`${p} is outside the workspace (${this.#root}); checkpoints only cover files inside it.`)
      out.push(rel === '' ? '.' : rel)
    }
    return out
  }

  #rel(p: string): string | null {
    const abs = resolvePath(this.#root, p)
    if (isInside(this.#root, abs)) return relative(this.#root, abs).split(sep).join('/')
    // the caller may have used a symlinked spelling of the workspace (/tmp vs /private/tmp)
    let probe = abs
    const tail: string[] = []
    while (probe !== dirname(probe)) {
      try {
        const real = join(realpathSync(probe), ...tail)
        return isInside(this.#root, real) ? relative(this.#root, real).split(sep).join('/') : null
      } catch {
        tail.unshift(probe.slice(dirname(probe).length + 1))
        probe = dirname(probe)
      }
    }
    return null
  }

  get #largeList(): string {
    return join(this.gitDir, 'info', 'tack-large-files')
  }

  #lock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(fn, fn)
    this.#queue = run.catch(() => {})
    return run
  }

  #base(excludesFile: string): string[] {
    return [
      '-c', 'core.autocrlf=false',
      '-c', 'core.safecrlf=false',
      '-c', 'gc.auto=0',
      '-c', 'maintenance.auto=false',
      '-c', 'core.quotepath=off',
      '-c', `core.hooksPath=${devNull}`,
      '-c', 'commit.gpgsign=false',
      '-c', 'core.fsmonitor=false',
      '-c', 'advice.addEmbeddedRepo=false',
      '-c', 'advice.addIgnoredFile=false',
      '-c', `core.excludesFile=${excludesFile}`,
      `--git-dir=${this.gitDir}`,
      `--work-tree=${this.#root}`,
    ]
  }

  #env(index?: string, patterns = false): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {}
    // drop inherited GIT_* (e.g. when tack runs inside a git hook) so nothing leaks in
    for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('GIT_')) env[k] = v
    Object.assign(env, {
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: devNull,
      GIT_AUTHOR_NAME: 'tack',
      GIT_AUTHOR_EMAIL: 'tack@localhost',
      GIT_COMMITTER_NAME: 'tack',
      GIT_COMMITTER_EMAIL: 'tack@localhost',
      GIT_TERMINAL_PROMPT: '0',
      GIT_LITERAL_PATHSPECS: '1',
      LC_ALL: 'C',
    })
    if (index) env.GIT_INDEX_FILE = index
    if (patterns) delete env.GIT_LITERAL_PATHSPECS
    return env
  }

  /** git against the shadow repo, retrying briefly on lock contention (another tack on this workspace) */
  async #gitRun(args: string[], o: GitOpts = {}): Promise<GitRun> {
    const full = [...this.#base(o.excludesFile ?? this.#largeList), ...args]
    for (let attempt = 0; ; attempt++) {
      const r = await this.#run(full, o)
      if (r.code === 0 || o.ok?.includes(r.code)) return r
      const lock = /Unable to create '([^']+\.lock)'/.exec(r.stderr)?.[1]
      if (lock && attempt < 6) {
        try {
          // a lock left behind by a killed process never clears on its own
          if (Date.now() - statSync(lock).mtimeMs > 30_000) rmSync(lock, { force: true })
        } catch {
          /* gone already */
        }
        await new Promise((res) => setTimeout(res, 40 * 2 ** attempt))
        continue
      }
      throw new GitError(args, r)
    }
  }

  #run(args: string[], o: GitOpts, inRepo = true): Promise<GitRun> {
    return new Promise<GitRun>((resolve, reject) => {
      const child = spawn(this.#git, args, { cwd: inRepo ? this.#root : undefined, env: this.#env(o.index, o.patterns), stdio: ['pipe', 'pipe', 'pipe'] })
      const out: Buffer[] = []
      const err: Buffer[] = []
      child.stdout.on('data', (b: Buffer) => out.push(b))
      child.stderr.on('data', (b: Buffer) => err.push(b))
      child.on('error', reject)
      child.on('close', (code) => resolve({ stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), code: code ?? -1 }))
      child.stdin.on('error', () => {})
      child.stdin.end(o.input ?? '')
    }).then((r) => {
      if (!inRepo && r.code !== 0) throw new GitError(args, r)
      return r
    })
  }
}

// ---------------------------------------------------------------- helpers

function short(sha: string): string {
  return sha.slice(0, 10)
}

function oneLine(s: string): string {
  return String(s ?? '')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function parseMessage(body: string): { label: string; turn: number; at: number | null } {
  const label = body.split('\n')[0]?.trim() ?? ''
  const turn = /^Tack-Turn: (-?\d+)$/m.exec(body)?.[1]
  const at = /^Tack-At: (\d+)$/m.exec(body)?.[1]
  return { label, turn: turn ? Number(turn) : 0, at: at ? Number(at) : null }
}

/** gitignore-escape one literal path */
function escapeIgnore(p: string): string {
  return p.replace(/[\\*?[\]!#]/g, (c) => '\\' + c).replace(/ $/, '\\ ')
}

function fileSize(abs: string): number | null {
  try {
    const st = lstatSync(abs)
    return st.isFile() ? st.size : null
  } catch {
    return null
  }
}

function exists(abs: string): boolean {
  try {
    lstatSync(abs)
    return true
  } catch {
    return false
  }
}

/** remove now-empty directories from `dir` up to (not including) root */
function pruneEmptyDirs(root: string, dir: string): void {
  while (dir !== root && isInside(root, dir)) {
    try {
      rmdirSync(dir)
    } catch {
      return
    }
    dir = dirname(dir)
  }
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}
