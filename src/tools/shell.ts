// bash + job (research/03 §5.7, §5.8): one-shot `/bin/bash -c` processes with a tracked
// cwd per agent, bounded output, and background jobs instead of killed long commands.
// job events (ready / notify / exit) reach the model through ProcessManager.remind.
import { closeSync, createReadStream, mkdirSync, openSync, readdirSync, readFileSync, statSync, writeSync } from 'node:fs'
import { basename, join } from 'node:path'
import { classifyCommand } from '../shellclass.ts'
import { parseShell } from './shell-parse.ts'
import type { ToolContext, ToolResult, ToolSpec } from '../types.ts'
import { displayPath, isInside, resolvePath } from './paths.ts'
import { Capture, fmtAgo, fmtDuration, LineSplitter, SPILL_CAP_BYTES } from './shell-output.ts'
import { captureLoginEnv, groupAlive, killGroup, shellEnv, spawnBash, terminateGroup, waitGroupGone } from './shell-proc.ts'
import type { Proc } from './shell-proc.ts'

const DEFAULT_TIMEOUT_S = 120
const MAX_LIVE_JOBS = 8
const TAIL_KEEP = 40

export interface BashInput {
  command: string
  description?: string
  cwd?: string
  timeout?: number
  background?: boolean
  ready_pattern?: string
  notify_pattern?: string
}

export interface JobInput {
  action: 'list' | 'output' | 'send' | 'kill' | 'wait'
  id?: number
  input?: string
  since_start?: boolean
  timeout?: number
  pattern?: string
}

interface Job {
  id: number
  /** the agent that started it; its events go to that agent */
  owner: string
  command: string
  cwd: string
  proc: Proc
  startedAt: number
  endedAt?: number
  exit?: { code: number | null; signal: NodeJS.Signals | null }
  state: 'running' | 'exited' | 'killed'
  /** why it ended early, if tack ended it */
  stoppedBy?: 'user' | 'shutdown'
  logPath: string
  fd: number | null
  /** bytes written to the log */
  bytes: number
  /** log offset the model has seen up to */
  lastLook: number
  lastLookAt: number
  tail: string[]
  stdin: boolean
  ready?: RegExp
  readyDone: boolean
  notify?: { re: RegExp; pending: string[]; timer: NodeJS.Timeout | null; lastFlush: number; batches: number; muted: boolean }
  lineListeners: Set<(line: string) => void>
  exitWaiters: Set<() => void>
  /** the model already learned about the exit (from wait/output), so no exit reminder */
  exitSeen: boolean
  done: Promise<void>
}

export class ProcessManager {
  readonly root: string
  readonly scratchDir: string
  readonly remind: (text: string, agentId: string) => void
  /** tunables (tests shorten these) */
  notifyIntervalMs = 15_000
  notifyMaxBatches = 20
  sendSettleMs = 1500
  killGraceMs = 5000

  #cwds = new Map<string, string>()
  #envOverride: Record<string, string> | undefined
  #env: Promise<Record<string, string>> | null = null
  #jobs = new Map<number, Job>()
  #nextJob = 1
  #spillSeq = 0
  #foreground = new Set<number>()
  #strays = new Set<number>()
  #shutdown: Promise<void> | null = null

  constructor(opts: { root: string; scratchDir: string; remind: (text: string, agentId: string) => void; env?: Record<string, string> }) {
    this.root = opts.root
    this.scratchDir = opts.scratchDir
    this.remind = opts.remind
    this.#envOverride = opts.env
    // a resumed session reuses its scratch dir: carry on numbering past what's there, so a new
    // job 1 doesn't read the old job 1's log as its own and old spill paths in history stay true
    this.#nextJob = highest(join(this.scratchDir, 'jobs'), /^(\d+)\.log$/) + 1
    this.#spillSeq = highest(this.scratchDir, /^bash-(\d+)\.log$/)
  }

  // ---------------------------------------------------------------- state

  /** the directory an agent's next command starts in (falls back to root if it vanished) */
  cwdFor(agentId: string): string {
    const c = this.#cwds.get(agentId)
    if (!c) return this.root
    try {
      if (statSync(c).isDirectory()) return c
    } catch {
      /* deleted */
    }
    this.#cwds.delete(agentId)
    return this.root
  }

  /** the session environment snapshot (login shell, once) plus tack's fixed overrides */
  env(): Promise<Record<string, string>> {
    this.#env ??= (this.#envOverride ? Promise.resolve(this.#envOverride) : captureLoginEnv(this.root)).then(shellEnv)
    return this.#env
  }

  get closed(): boolean {
    return this.#shutdown !== null
  }

  /**
   * the process is exiting this instant (crash, process.exit): no time to wait, so just
   * SIGTERM every group we know of. jobs run in their own sessions and would outlive us otherwise
   */
  killAllSync(): void {
    const groups = new Set<number>([...this.#foreground, ...this.#strays])
    for (const j of this.#jobs.values()) groups.add(j.proc.pid)
    for (const pid of groups) killGroup(pid, 'SIGTERM')
  }

  /** kill every job's process group (and anything foreground commands left behind). idempotent */
  shutdown(): Promise<void> {
    this.#shutdown ??= (async () => {
      const groups = new Set<number>([...this.#foreground, ...this.#strays])
      for (const j of this.#jobs.values()) {
        if (j.state === 'running') j.stoppedBy = 'shutdown'
        groups.add(j.proc.pid)
        if (j.notify?.timer) clearTimeout(j.notify.timer)
      }
      for (const pid of groups) killGroup(pid, 'SIGTERM')
      await Promise.all([...groups].map(async (pid) => {
        if (!(await waitGroupGone(pid, 2000))) {
          killGroup(pid, 'SIGKILL')
          await waitGroupGone(pid, 1000)
        }
      }))
      await Promise.all([...this.#jobs.values()].map((j) => Promise.race([j.done, new Promise((r) => setTimeout(r, 500))])))
    })()
    return this.#shutdown
  }

  // ---------------------------------------------------------------- bash

  async bash(input: BashInput, ctx: ToolContext): Promise<ToolResult> {
    const meta = { command: input.command, exitCode: null as number | null }
    if (this.closed) return err('the shell is shut down (tack is exiting).', 'nothing to do; this session is ending.', meta)
    let ready: RegExp | undefined
    let notify: RegExp | undefined
    try {
      if (input.ready_pattern) ready = new RegExp(input.ready_pattern)
    } catch (e) {
      return err(`ready_pattern is not a valid regex: ${(e as Error).message}`, 'fix the pattern (a JavaScript regex without slashes) and call again.', meta)
    }
    try {
      if (input.notify_pattern) notify = new RegExp(input.notify_pattern)
    } catch (e) {
      return err(`notify_pattern is not a valid regex: ${(e as Error).message}`, 'fix the pattern (a JavaScript regex without slashes) and call again.', meta)
    }
    const startDir = input.cwd ? resolvePath(this.root, input.cwd) : this.cwdFor(ctx.agentId)
    try {
      if (!statSync(startDir).isDirectory()) return err(`cwd ${displayPath(this.root, startDir)} is not a directory.`, 'pass a directory (workspace-relative or absolute), or leave cwd out.', meta)
    } catch {
      return err(`cwd ${displayPath(this.root, startDir)} doesn't exist.`, 'create it first or pass an existing directory (relative paths resolve against the workspace root).', meta)
    }
    const env = await this.env()
    if (ctx.signal.aborted) return { content: '[interrupted by the user before it started]', meta }
    if (input.background) return this.#startBackground(input, ctx, startDir, env, ready, notify)
    const result = await this.#runForeground(input, ctx, startDir, env, ready, notify)
    if (result.meta?.exitCode === 0) noteShellReads(input.command, startDir, ctx)
    return result
  }

  async #runForeground(input: BashInput, ctx: ToolContext, startDir: string, env: Record<string, string>, ready?: RegExp, notify?: RegExp): Promise<ToolResult> {
    const meta = { command: input.command, exitCode: null as number | null }
    const t0 = Date.now()
    const cap = new Capture({ spill: { kind: 'write', path: () => join(ctx.scratchDir, `bash-${++this.#spillSeq}.log`) }, display: (p) => displayPath(this.root, p) })
    let proc: Proc
    try {
      proc = await spawnBash(input.command, { cwd: startDir, env, mode: 'fg', onLines: (lines) => cap.push(lines) })
    } catch (e) {
      return err(`could not start bash: ${(e as Error).message}`, 'check that /bin/bash exists and the cwd is readable, then retry.', meta)
    }
    this.#foreground.add(proc.pid)
    const timeoutMs = (input.timeout ?? DEFAULT_TIMEOUT_S) * 1000

    type Outcome = 'done' | 'timeout' | 'abort'
    let onAbort: () => void = () => {}
    let timer: NodeJS.Timeout | undefined
    const outcome = await Promise.race<Outcome>([
      proc.drained.then(() => 'done' as const),
      new Promise<Outcome>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs)
      }),
      new Promise<Outcome>((resolve) => {
        onAbort = () => resolve('abort')
        if (ctx.signal.aborted) resolve('abort')
        else ctx.signal.addEventListener('abort', onAbort, { once: true })
      }),
    ])
    clearTimeout(timer)
    ctx.signal.removeEventListener('abort', onAbort)

    if (outcome === 'abort') {
      await terminateGroup(proc.pid, 500)
      await Promise.race([proc.drained, new Promise((r) => setTimeout(r, 300))])
      this.#foreground.delete(proc.pid)
      proc.splitter.onLines = () => {}
      const body = cap.finish()
      return { content: `${body ? body + '\n' : ''}[interrupted by the user after ${fmtDuration(Date.now() - t0)}]`, meta }
    }

    if (outcome === 'timeout') {
      const job = this.#adopt(proc, input.command, startDir, cap, ctx, ready, notify)
      this.#foreground.delete(proc.pid)
      const last = cap.lastLines(20)
      const partial = proc.splitter.partial
      if (partial) last.push(partial)
      const so = last.length ? `Output so far (last ${Math.min(20, last.length)} lines):\n${last.slice(-20).join('\n')}` : 'No output so far.'
      return {
        content: `Still running after ${fmtDuration(timeoutMs)} — moved to background as job ${job.id} (pid ${proc.pid}). ${so}\nYou'll be told when it exits; \`job\` lets you check, wait for, or kill it.`,
        meta,
      }
    }

    // finished
    const { code, signal } = await proc.exited
    const { lingering } = await proc.drained
    this.#foreground.delete(proc.pid)
    if (lingering) this.#strays.add(proc.pid)
    proc.splitter.onLines = () => {}
    meta.exitCode = code
    const ms = Date.now() - t0
    const trailer: string[] = [code !== null ? `exit ${code}` : `killed by ${signal}`, fmtDuration(ms)]

    // cwd carry-over: only a successful command that ends inside the workspace moves it
    const final = proc.finalPwd()
    let cwdNote = startDir !== this.root ? `cwd ${displayPath(this.root, startDir)}` : ''
    if (final && final !== startDir) {
      if (code === 0 && isInside(this.root, final)) {
        this.#cwds.set(ctx.agentId, final)
        cwdNote = `cwd is now ${displayPath(this.root, final)}`
      } else if (code === 0) {
        cwdNote = `${cwdNote ? cwdNote + ' · ' : ''}cd to ${displayPath(this.root, final)} not kept (outside the workspace)`
      }
    }
    if (cwdNote) trailer.push(cwdNote)
    if (lingering) trailer.push(`left background processes running (pgid ${proc.pid}; stopped when tack exits)`)
    const body = cap.finish()
    if (!body) return { content: `[no output · ${trailer.join(' · ')}]`, meta }
    const hint = shellHint(input.command, body, code, cap.spillPath ? displayPath(this.root, cap.spillPath) : null)
    return { content: `${body}\n[${trailer.join(' · ')}]${hint ? `\n${hint}` : ''}`, meta }
  }

  async #startBackground(input: BashInput, ctx: ToolContext, startDir: string, env: Record<string, string>, ready?: RegExp, notify?: RegExp): Promise<ToolResult> {
    const meta = { command: input.command, exitCode: null as number | null }
    const dup = [...this.#jobs.values()].find((j) => j.state === 'running' && j.command === input.command && j.cwd === startDir)
    if (dup) {
      return {
        content: `Job ${dup.id} is already running this exact command (started ${fmtAgo(Date.now() - dup.startedAt)}, pid ${dup.proc.pid}). Not starting a second copy. \`job output ${dup.id}\` shows what it printed; kill it first if you want a fresh start.`,
        meta,
      }
    }
    const live = [...this.#jobs.values()].filter((j) => j.state === 'running')
    if (live.length >= MAX_LIVE_JOBS) {
      return err(`${live.length} jobs are already running (${live.map((j) => j.id).join(', ')}); the limit is ${MAX_LIVE_JOBS}.`, 'kill one you no longer need with `job kill`, then start this again.', meta)
    }
    const id = this.#nextJob++
    const logPath = join(ctx.scratchDir, 'jobs', `${id}.log`)
    let fd: number
    try {
      mkdirSync(join(ctx.scratchDir, 'jobs'), { recursive: true })
      fd = openSync(logPath, 'a')
    } catch (e) {
      this.#nextJob--
      return err(`could not create the job log: ${(e as Error).message}`, 'check that the session scratch directory is writable.', meta)
    }
    let job: Job | null = null
    const early: string[][] = []
    let proc: Proc
    try {
      proc = await spawnBash(input.command, { cwd: startDir, env, mode: 'bg', onLines: (lines) => (job ? this.#onLines(job, lines) : early.push(lines)) })
    } catch (e) {
      closeSync(fd)
      this.#nextJob--
      return err(`could not start bash: ${(e as Error).message}`, 'check that /bin/bash exists and the cwd is readable, then retry.', meta)
    }
    job = this.#makeJob(id, proc, input.command, startDir, logPath, fd, 0, true, ready, notify)
    job.owner = ctx.agentId
    for (const lines of early) this.#onLines(job, lines)
    const told = ready ? `You'll be told when output matches ready_pattern and when it exits` : `You'll be told when it exits`
    return {
      content: `Started job ${id} (pid ${proc.pid}): ${oneLine(input.command, 100)}\nOutput goes to ${displayPath(this.root, logPath)}. ${told}; \`job\` lets you check, wait for, send input to, or kill it.`,
      meta,
    }
  }

  /** a foreground command outlived its timeout: keep it running as a job */
  #adopt(proc: Proc, command: string, cwd: string, cap: Capture, ctx: ToolContext, ready?: RegExp, notify?: RegExp): Job {
    const id = this.#nextJob++
    const logPath = join(ctx.scratchDir, 'jobs', `${id}.log`)
    let fd: number | null = null
    let bytes = 0
    try {
      bytes = cap.moveTo(logPath)
      fd = openSync(logPath, 'a')
    } catch {
      /* output from here on is only kept in memory (tail) */
    }
    const tail = cap.lastLines(TAIL_KEEP)
    const job = this.#makeJob(id, proc, command, cwd, logPath, fd, bytes, false, ready, notify)
    job.owner = ctx.agentId
    job.tail = tail
    // the "output so far" the model is about to see already shows a ready line
    if (ready && tail.some((l) => ready.test(l))) job.readyDone = true
    proc.splitter.onLines = (lines) => this.#onLines(job, lines)
    return job
  }

  #makeJob(id: number, proc: Proc, command: string, cwd: string, logPath: string, fd: number | null, bytes: number, stdin: boolean, ready?: RegExp, notify?: RegExp): Job {
    const job: Job = {
      id,
      owner: 'main',
      command,
      cwd,
      proc,
      startedAt: proc.startedAt,
      state: 'running',
      logPath,
      fd,
      bytes,
      lastLook: bytes,
      lastLookAt: Date.now(),
      tail: [],
      stdin,
      ready,
      readyDone: false,
      notify: notify ? { re: notify, pending: [], timer: null, lastFlush: 0, batches: 0, muted: false } : undefined,
      lineListeners: new Set(),
      exitWaiters: new Set(),
      exitSeen: false,
      done: Promise.resolve(),
    }
    job.done = (async () => {
      const exit = await proc.exited
      await proc.drained
      this.#finishJob(job, exit)
    })()
    this.#jobs.set(id, job)
    return job
  }

  #onLines(job: Job, lines: string[]): void {
    if (!lines.length) return
    if (job.fd !== null) {
      const text = lines.join('\n') + '\n'
      try {
        if (job.bytes + Buffer.byteLength(text) > SPILL_CAP_BYTES) {
          writeSync(job.fd, `[tack: job log capped at ${SPILL_CAP_BYTES / 1024 / 1024} MB; newer output is only in the in-memory tail]\n`)
          closeSync(job.fd)
          job.fd = null
        } else {
          writeSync(job.fd, text)
          job.bytes += Buffer.byteLength(text)
        }
      } catch {
        /* disk full etc: the in-memory tail still works */
      }
    }
    for (const line of lines) {
      job.tail.push(line)
      if (job.tail.length > TAIL_KEEP) job.tail.shift()
      if (job.ready && !job.readyDone && job.ready.test(line)) {
        job.readyDone = true
        const ctxLines = job.tail.slice(-6).map((l) => clip(l, 300)).join('\n')
        if (job.state === 'running' && !job.stoppedBy) {
          this.remind(`job ${job.id} (${oneLine(job.command, 60)}) is ready: ready_pattern /${job.ready.source}/ matched after ${fmtDuration(Date.now() - job.startedAt)}:\n${ctxLines}`, job.owner)
        }
      }
      if (job.notify && !job.notify.muted && job.notify.re.test(line)) this.#queueNotify(job, line)
      for (const l of job.lineListeners) l(line)
    }
  }

  #queueNotify(job: Job, line: string): void {
    const n = job.notify!
    n.pending.push(clip(line, 300))
    if (n.timer) return
    const wait = Math.max(Math.min(500, this.notifyIntervalMs), n.lastFlush + this.notifyIntervalMs - Date.now())
    n.timer = setTimeout(() => this.#flushNotify(job), wait)
    n.timer.unref?.()
  }

  #flushNotify(job: Job): void {
    const n = job.notify!
    n.timer = null
    if (!n.pending.length || job.stoppedBy) return
    const lines = n.pending.splice(0)
    n.lastFlush = Date.now()
    n.batches++
    const shown = lines.slice(0, 20)
    let text = `job ${job.id} (${oneLine(job.command, 60)}): ${lines.length} new line${lines.length === 1 ? '' : 's'} matched notify_pattern /${n.re.source}/:\n${shown.join('\n')}`
    if (lines.length > shown.length) text += `\n[… ${lines.length - shown.length} more; \`job output ${job.id}\` has them]`
    if (n.batches >= this.notifyMaxBatches) {
      n.muted = true
      text += `\n[notify_pattern muted after ${n.batches} batches; use \`job output ${job.id}\` or \`job wait\` to check on it]`
    }
    this.remind(text, job.owner)
  }

  #finishJob(job: Job, exit: { code: number | null; signal: NodeJS.Signals | null }): void {
    job.exit = exit
    job.endedAt = Date.now()
    job.state = job.stoppedBy ? 'killed' : 'exited'
    if (job.notify?.timer) {
      clearTimeout(job.notify.timer)
      job.notify.timer = null
      if (!job.stoppedBy) this.#flushNotify(job)
    }
    if (job.fd !== null) {
      try {
        closeSync(job.fd)
      } catch {
        /* ignore */
      }
      job.fd = null
    }
    if (job.exitWaiters.size) job.exitSeen = true
    for (const w of [...job.exitWaiters]) w()
    if (!job.stoppedBy && !job.exitSeen) {
      job.exitSeen = true
      const tail = job.tail.map((l) => clip(l, 500))
      const body = tail.length ? tail.join('\n') : '[no output]'
      const more = job.bytes > 0 && job.tail.length >= TAIL_KEEP ? `\n[full log: ${displayPath(this.root, job.logPath)}]` : ''
      this.remind(`job ${job.id} (${oneLine(job.command, 60)}) finished:\n${body}${more}\n[${exitLabel(job)} · job ${job.id} · ran ${fmtDuration(job.endedAt - job.startedAt)}]`, job.owner)
    }
  }

  // ---------------------------------------------------------------- job

  async job(input: JobInput, ctx: ToolContext): Promise<ToolResult> {
    if (input.action === 'list') return { content: this.#list() }
    if (input.id === undefined) {
      return err(`job ${input.action} needs an id.`, `call job with action "list" to see the ids, then pass id.`)
    }
    const job = this.#jobs.get(input.id)
    if (!job) {
      const ids = [...this.#jobs.keys()]
      return err(`no job ${input.id}.${ids.length ? ` Current jobs: ${ids.join(', ')}.` : ' There are no jobs yet.'}`, ids.length ? 'job list.' : 'start one with bash (background: true).')
    }
    switch (input.action) {
      case 'output':
        return this.#output(job, !!input.since_start)
      case 'kill':
        return this.#kill(job)
      case 'send':
        return this.#send(job, input.input, ctx)
      case 'wait':
        return this.#wait(job, input.timeout ?? 60, input.pattern, ctx)
    }
    return err(`unknown job action "${input.action}".`, 'use list, output, send, kill or wait.')
  }

  #list(): string {
    const jobs = [...this.#jobs.values()]
    if (!jobs.length) return 'No jobs. Start one with bash (background: true), or let a slow command run past its timeout.'
    const now = Date.now()
    const rows = jobs.map((j) => {
      const status = j.state === 'running' ? `running  ${fmtDuration(now - j.startedAt)}` : `${exitShort(j)} ${fmtAgo(now - (j.endedAt ?? now))}`
      const last = [...j.tail].reverse().find((l) => l.trim()) ?? ''
      return `  job ${j.id}  ${status.padEnd(18)} ${oneLine(j.command, 40).padEnd(40)}${last ? `  last: ${clip(last.trim(), 80)}` : ''}`
    })
    const running = jobs.filter((j) => j.state === 'running').length
    return `${jobs.length} job${jobs.length === 1 ? '' : 's'} (${running} running)\n${rows.join('\n')}`
  }

  /** everything the job printed since the model last looked (or since start), rendered like bash */
  async #readNew(job: Job, sinceStart: boolean): Promise<{ body: string; lines: number }> {
    const from = sinceStart ? 0 : job.lastLook
    const to = job.bytes
    const cap = new Capture({ spill: { kind: 'existing', path: job.logPath }, display: (p) => displayPath(this.root, p) })
    if (to > from) {
      await new Promise<void>((resolve) => {
        const split = new LineSplitter((lines) => cap.push(lines))
        const rs = createReadStream(job.logPath, { start: from, end: to - 1 })
        rs.on('data', (b) => split.write(b as Buffer))
        rs.on('end', () => {
          split.end()
          resolve()
        })
        rs.on('error', () => {
          // log unreadable: fall back to the in-memory tail
          cap.push(job.tail)
          resolve()
        })
      })
    }
    const partial = job.state === 'running' ? job.proc.splitter.partial : ''
    if (partial) cap.push([partial])
    job.lastLook = to
    job.lastLookAt = Date.now()
    return { body: cap.finish(), lines: cap.lines }
  }

  async #output(job: Job, sinceStart: boolean): Promise<ToolResult> {
    const since = job.lastLookAt
    const { body, lines } = await this.#readNew(job, sinceStart)
    if (job.state !== 'running') job.exitSeen = true
    const scope = sinceStart ? 'output since it started' : 'new output since last look'
    if (!body) return { content: `job ${job.id} (${this.#status(job)}) · no ${sinceStart ? 'output yet' : `new output since last look (${fmtAgo(Date.now() - since)})`}${this.#footer(job)}` }
    return { content: `job ${job.id} (${this.#status(job)}) · ${scope}: ${lines} line${lines === 1 ? '' : 's'}\n${body}${this.#footer(job)}` }
  }

  async #kill(job: Job): Promise<ToolResult> {
    if (job.state !== 'running' && groupAlive(job.proc.pid)) {
      const how = await terminateGroup(job.proc.pid, this.killGraceMs)
      return { content: `Job ${job.id} had already exited (${exitLabel(job)}), but processes it started were still running; stopped them (${how === 'kill' ? 'SIGKILL' : 'SIGTERM'}).` }
    }
    if (job.state !== 'running') {
      job.exitSeen = true
      return { content: `Job ${job.id} already ${job.state === 'killed' ? 'stopped' : 'exited'} (${exitLabel(job)}, ${fmtAgo(Date.now() - (job.endedAt ?? Date.now()))}). Nothing to kill.` }
    }
    job.stoppedBy = 'user'
    const t0 = Date.now()
    const how = await terminateGroup(job.proc.pid, this.killGraceMs)
    await Promise.race([job.done, new Promise((r) => setTimeout(r, 1000))])
    const took = fmtDuration(Date.now() - t0)
    if (how === 'kill') return { content: `Job ${job.id} did not exit within ${fmtDuration(this.killGraceMs)} of SIGTERM; sent SIGKILL. It's gone.` }
    if (how === 'gone') return { content: `Job ${job.id} had already exited.` }
    return { content: `Killed job ${job.id} (SIGTERM; exited after ${took}).` }
  }

  async #send(job: Job, text: string | undefined, ctx: ToolContext): Promise<ToolResult> {
    if (text === undefined) return err('job send needs input (the text to write to its stdin).', `pass input, e.g. "yes\\n" — no newline is added for you.`)
    if (job.state !== 'running') return err(`job ${job.id} has already ${job.state === 'killed' ? 'been stopped' : 'exited'} (${exitLabel(job)}).`, `start it again with bash (background: true) if you still need it.`)
    if (!job.stdin || !job.proc.child.stdin || job.proc.child.stdin.destroyed) {
      return err(`job ${job.id} can't take input: it started as a foreground command (stdin closed) and only moved to the background when it timed out.`, 'restart it with bash background: true to get a stdin you can write to.')
    }
    job.proc.child.stdin.write(text)
    await sleep(this.sendSettleMs, ctx.signal)
    const { body } = await this.#readNew(job, false)
    const chars = [...text].length
    return { content: `Sent ${chars} char${chars === 1 ? '' : 's'} to job ${job.id}.\n${body || `[no output within ${fmtDuration(this.sendSettleMs)}]`}${this.#footer(job)}` }
  }

  async #wait(job: Job, timeoutS: number, pattern: string | undefined, ctx: ToolContext): Promise<ToolResult> {
    let re: RegExp | undefined
    try {
      if (pattern) re = new RegExp(pattern)
    } catch (e) {
      return err(`pattern is not a valid regex: ${(e as Error).message}`, 'fix the pattern (a JavaScript regex without slashes) and call again.')
    }
    const t0 = Date.now()
    let why = 'exit' as 'exit' | 'match' | 'timeout' | 'abort'
    let matched = ''
    if (job.state === 'running') {
      await new Promise<void>((resolve) => {
        const cleanup = () => {
          clearTimeout(timer)
          job.exitWaiters.delete(onExit)
          if (onLine) job.lineListeners.delete(onLine)
          ctx.signal.removeEventListener('abort', onAbort)
          resolve()
        }
        const onExit = () => {
          why = 'exit'
          cleanup()
        }
        const onAbort = () => {
          why = 'abort'
          cleanup()
        }
        const timer = setTimeout(() => {
          why = 'timeout'
          cleanup()
        }, timeoutS * 1000)
        const onLine = re
          ? (line: string) => {
              if (re!.test(line)) {
                why = 'match'
                matched = line
                cleanup()
              }
            }
          : undefined
        job.exitWaiters.add(onExit)
        if (onLine) job.lineListeners.add(onLine)
        if (ctx.signal.aborted) onAbort()
        else ctx.signal.addEventListener('abort', onAbort, { once: true })
      })
    }
    // let the log catch up with whatever arrived alongside the event
    if (why === 'exit') await Promise.race([job.done, new Promise((r) => setTimeout(r, 500))])
    const waited = fmtDuration(Date.now() - t0)
    const { body } = await this.#readNew(job, false)
    const out = body || '[no new output]'
    switch (why) {
      case 'abort':
        return { content: `${out}\n[interrupted by the user after ${waited} of waiting; job ${job.id} is still running]` }
      case 'timeout':
        return { content: `job ${job.id} is still running after waiting ${waited} (${this.#status(job)} total).\n${out}${this.#footer(job)}` }
      case 'match':
        return { content: `job ${job.id}: /${re!.source}/ matched after ${waited} of waiting: ${clip(matched, 200)}\n${out}${this.#footer(job)}` }
      default:
        job.exitSeen = true
        return { content: `job ${job.id} has finished.\n${out}${this.#footer(job)}` }
    }
  }

  #status(job: Job): string {
    if (job.state === 'running') return `running ${fmtDuration(Date.now() - job.startedAt)}`
    return `${exitShort(job)} · ran ${fmtDuration((job.endedAt ?? Date.now()) - job.startedAt)}`
  }

  #footer(job: Job): string {
    if (job.state === 'running') return ''
    return `\n[${exitLabel(job)} · job ${job.id} · ran ${fmtDuration((job.endedAt ?? Date.now()) - job.startedAt)}]`
  }
}

// ---------------------------------------------------------------- tools

export function shellTools(pm: ProcessManager): ToolSpec[] {
  const bash: ToolSpec<BashInput> = {
    name: 'bash',
    description:
      'Run a command with /bin/bash -c in a fresh process. Returns stdout+stderr with a trailer like `[exit 1 · 2.3s]` (a non-zero exit is data, not a tool error). ' +
      'A `cd` carries over to later calls only if the command exits 0 inside the workspace; variables never do. ' +
      'No tty and stdin is closed (TERM=dumb), so pass non-interactive flags; use term for TUIs, editors and REPLs. ' +
      'Output is cleaned and capped, keeping head and tail; when cut, the marker names a file with all of it. ' +
      'A command still running at `timeout` is moved to the background, not killed, and you are told when it exits. Start servers and watchers with `background: true`; manage jobs with `job`.',
    input_schema: {
      type: 'object',
      properties: {
        command: { type: 'string', minLength: 1 },
        description: { type: 'string', description: '5-10 words for the user' },
        cwd: { type: 'string', description: 'default: your current directory (the root unless a cd moved it)' },
        timeout: { type: 'integer', minimum: 1, maximum: 600, description: 'seconds before it moves to the background (default 120)' },
        background: { type: 'boolean', description: 'start as a job and return at once; stdin stays open for job send' },
        ready_pattern: { type: 'string', description: 'regex; you are told once when output matches' },
        notify_pattern: { type: 'string', description: 'regex; matching lines are forwarded as they appear (batched, at most every 15s)' },
      },
      required: ['command'],
      additionalProperties: false,
    },
    async classify(input, ctx) {
      const cwd = input.cwd ? resolvePath(ctx.root, input.cwd) : pm.cwdFor(ctx.agentId)
      const cls = classifyCommand(input.command, { root: ctx.root, cwd, scratch: ctx.scratchDir })
      // `local` is only free because a checkpoint can undo it. writes/deletes of files the
      // snapshot doesn't hold (gitignored .env, files over the size cap) can't be undone
      if (cls.effect === 'local' && cls.paths?.length) {
        const cp = ctx.checkpoints as typeof ctx.checkpoints & { uncovered?: (paths: string[]) => Promise<Array<{ path: string; why: string }>> }
        if (cp?.available && typeof cp.uncovered === 'function') {
          const gaps = await cp.uncovered(cls.paths).catch(() => [])
          // node_modules & build output are regenerable; deleting them is fine to do freely
          const real = gaps.filter((g) => !/(^|\/)(node_modules|dist|build|target|\.next|\.turbo|__pycache__|\.venv|venv|\.pytest_cache|\.mypy_cache)(\/|$)/.test(g.path))
          if (real.length) {
            return { ...cls, effect: 'process', reason: `changes ${displayPath(ctx.root, real[0].path)}${real.length > 1 ? ` (+${real.length - 1} more)` : ''}, which undo can't restore: ${real[0].why}` }
          }
        }
      }
      return cls
    },
    run: (input, ctx) => pm.bash(input, ctx),
    summarize(input) {
      const cmd = oneLine(input.command, 100)
      return input.background ? `$ ${cmd} (background)` : `$ ${cmd}`
    },
  }

  const job: ToolSpec<JobInput> = {
    name: 'job',
    description:
      "Control background jobs. You're told when one exits, so there's no need to poll. " +
      'list · output (new since your last look; since_start for all) · wait (until exit, `pattern` in new output, or `timeout` seconds, default 60) · send (`input` to stdin; background jobs only; no newline added) · kill (the job and its children).',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'output', 'send', 'kill', 'wait'] },
        id: { type: 'integer', minimum: 1 },
        input: { type: 'string' },
        since_start: { type: 'boolean' },
        timeout: { type: 'integer', minimum: 1, maximum: 600 },
        pattern: { type: 'string' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    classify(input) {
      if (input.action === 'send') return { effect: 'process', reason: `sends input to job ${input.id ?? '?'}` }
      if (input.action === 'kill') return { effect: 'process', reason: `stops job ${input.id ?? '?'} and its child processes` }
      return { effect: 'read' }
    },
    run: (input, ctx) => pm.job(input, ctx),
    summarize(input) {
      return input.action === 'list' ? 'job list' : `job ${input.action} ${input.id ?? ''}`.trim()
    },
  }

  return [bash, job]
}

// ---------------------------------------------------------------- helpers

function err(what: string, next: string, meta?: ToolResult['meta']): ToolResult {
  return { isError: true, content: `Error: ${what}\nNext: ${next}`, ...(meta ? { meta } : {}) }
}

function oneLine(s: string, max: number): string {
  const first = s.trim().split('\n')[0]
  const t = s.trim().includes('\n') ? first + ' …' : first
  return t.length > max ? t.slice(0, max - 1) + '…' : t
}

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…[+${s.length - max} chars]` : s
}

/** the largest number captured by `re` among the names in `dir` (0 if none, or no dir) */
function highest(dir: string, re: RegExp): number {
  let max = 0
  try {
    for (const name of readdirSync(dir)) {
      const n = Number(re.exec(name)?.[1])
      if (n > max) max = n
    }
  } catch {
    /* no such dir yet */
  }
  return max
}

function exitLabel(job: Job): string {
  if (job.state === 'killed') return job.stoppedBy === 'user' ? 'killed by you' : 'stopped by tack'
  const e = job.exit
  if (!e) return 'running'
  return e.code !== null ? `exit ${e.code}` : `killed by ${e.signal}`
}

function exitShort(job: Job): string {
  if (job.state === 'killed') return 'killed'
  const e = job.exit
  return e && e.code !== null ? `exited ${e.code}` : `died (${e?.signal ?? '?'})`
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const t = setTimeout(done, ms)
    function done() {
      clearTimeout(t)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
  })
}

/** printing a file shows it to the model as surely as `read` does; tell the ledger, so a later
 * write of that file isn't refused as "never seen" (bash is the main way to look at files) */
const FULL_VIEW = new Set(['cat', 'bat'])
const PART_VIEW = new Set(['head', 'tail', 'nl', 'sed'])
function noteShellReads(command: string, cwd: string, ctx: ToolContext): void {
  let parsed
  try {
    parsed = parseShell(command)
  } catch {
    return
  }
  if (parsed.error) return
  for (const c of parsed.commands) {
    const words = c.words.map((w) => w)
    const prog = words[0] ? basename(words[0].text) : ''
    const full = FULL_VIEW.has(prog)
    if (!full && !PART_VIEW.has(prog)) continue
    if (prog === 'sed' && !words.some((w) => w.text === '-n')) continue
    // `cat a > b` copies rather than shows; `cat a 2>&1` still shows
    if (c.redirects.some((r) => r.target !== undefined && /^(>|&>)/.test(r.op))) continue
    for (const w of words.slice(1)) {
      if (w.dynamic || w.text.startsWith('-') || (prog === 'sed' && /^\d|^\/|p$/.test(w.text) && !/[./]/.test(w.text.slice(0, 1)))) continue
      const abs = resolvePath(cwd, w.text)
      try {
        const st = statSync(abs)
        if (!st.isFile() || st.size > 4 * 1024 * 1024) continue
        ctx.files.noteRead(abs, readFileSync(abs), { partial: !full })
      } catch {
        /* not a file we can see; nothing to note */
      }
    }
  }
}

/** a usage error means the flags were guessed wrong; say where the truth is instead of letting
 * the model guess again. and a cut-off man page says how to get at the rest */
export function shellHint(command: string, body: string, code: number | null, spill: string | null): string | null {
  const manPage = /(^|[;&|(]\s*)man\s+(-\S+\s+)*([\w.+-]+)/.exec(command)
  if (manPage && spill) {
    return `[man page cut short: grep the saved copy for what you need (grep -n -- '-x' ${spill}) or read it at an offset, rather than re-running man]`
  }
  if (code === 0 || code === null) return null
  const tail = body.slice(-4000)
  const m =
    /^(?:usage|Usage|USAGE):\s+([\w.+/-]+)/m.exec(tail) ??
    /^([\w.+-]+): (?:illegal|invalid|unknown|unrecognized|unrecognised) (?:option|flag|argument)/m.exec(tail) ??
    /^([\w.+-]+): (?:option|flag) .*(?:requires an argument|not recognized|is unknown)/m.exec(tail) ??
    /^error: (?:unexpected|unknown|unrecognized) (?:argument|option|flag)[\s\S]{0,200}?Usage: ([\w.+-]+)/m.exec(tail)
  if (!m) return null
  const prog = m[1].split('/').pop()!
  const bsd = process.platform === 'darwin' && /^(sed|stat|date|find|xargs|grep|cp|ls|readlink|du|tar|base64|split|head|tail|sort|uniq|wc|cut|tr|touch|mktemp|seq)$/.test(prog)
  if (bsd) return `[Next: check \`man ${prog}\` before retrying (BSD ${prog} has no --help). this is macOS: its ${prog} is the BSD version, whose flags differ from GNU (e.g. sed -i '', stat -f, date -v)]`
  return `[Next: check the real flags with \`${prog} --help\` or \`man ${prog}\` before retrying]`
}
