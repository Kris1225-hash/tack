// process plumbing for the shell tools: spawning in own process groups, killing groups,
// and the session's environment snapshot.
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { LineSplitter } from './shell-output.ts'

export interface Proc {
  child: ChildProcess
  pid: number
  startedAt: number
  splitter: LineSplitter
  /** resolves when bash itself exits */
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  /** resolves when stdout/stderr are drained — or shortly after exit if a leftover child holds them open */
  drained: Promise<{ lingering: boolean }>
  /** the final $PWD reported on fd 3 (foreground only) */
  finalPwd(): string | null
}

const DRAIN_GRACE_MS = 250

/**
 * start `/bin/bash -c` in its own process group. stderr is folded into stdout inside bash
 * (`exec 2>&1`) so the two stay in order. foreground commands get stdin=/dev/null and report
 * their final directory on fd 3 from an EXIT trap; background ones get a stdin pipe.
 */
export async function spawnBash(command: string, opts: { cwd: string; env: Record<string, string>; mode: 'fg' | 'bg'; onLines: (lines: string[]) => void }): Promise<Proc> {
  const fg = opts.mode === 'fg'
  // own line, so a syntax error in the command never echoes this prefix back
  const prefix = fg ? `exec 2>&1; trap 'printf "%s" "$PWD" >&3 2>/dev/null' EXIT\n` : 'exec 2>&1\n'
  const child = spawn('/bin/bash', ['-c', prefix + command], {
    cwd: opts.cwd,
    env: opts.env,
    detached: true,
    stdio: fg ? ['ignore', 'pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'],
  })
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', () => resolve())
    child.once('error', reject)
  })
  child.on('error', () => {}) // later errors (e.g. kill races) are not fatal
  const splitter = new LineSplitter(opts.onLines)
  child.stdout!.on('data', (b: Buffer) => splitter.write(b))
  child.stderr!.on('data', (b: Buffer) => splitter.write(b))
  child.stdin?.on('error', () => {}) // EPIPE after the job exits
  let pwd = ''
  const fd3 = fg ? (child.stdio[3] as NodeJS.ReadableStream | null) : null
  fd3?.on('data', (b: Buffer | string) => {
    pwd += b.toString()
  })
  fd3?.on('error', () => {})

  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()))
  const drained = exited.then(async () => {
    let lingering = false
    await Promise.race([
      closed,
      new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          lingering = true
          resolve()
        }, DRAIN_GRACE_MS)
        t.unref?.()
      }),
    ])
    if (lingering) {
      // something it started still holds the pipes; stop waiting on them
      for (const s of [child.stdout, child.stderr, fd3 as unknown as { unref?: () => void } | null]) (s as { unref?: () => void } | null)?.unref?.()
    }
    splitter.end()
    return { lingering }
  })
  return {
    child,
    pid: child.pid!,
    startedAt: Date.now(),
    splitter,
    exited,
    drained,
    finalPwd: () => (pwd ? pwd : null),
  }
}

/** signal a whole process group (falls back to the single pid). false if nothing was there */
export function killGroup(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-pid, signal)
    return true
  } catch {
    try {
      process.kill(pid, signal)
      return true
    } catch {
      return false
    }
  }
}

export function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** poll until the group is gone or `ms` passes. true if it's gone */
export async function waitGroupGone(pid: number, ms: number): Promise<boolean> {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (!groupAlive(pid)) return true
    await new Promise((r) => setTimeout(r, 25))
  }
  return !groupAlive(pid)
}

/** SIGTERM the group, then SIGKILL whatever is left after `graceMs`. returns how it ended */
export async function terminateGroup(pid: number, graceMs: number): Promise<'term' | 'kill' | 'gone'> {
  if (!killGroup(pid, 'SIGTERM')) return 'gone'
  if (await waitGroupGone(pid, graceMs)) return 'term'
  killGroup(pid, 'SIGKILL')
  await waitGroupGone(pid, 1000)
  return 'kill'
}

const ENV_MARK = '__TACK_ENV__'

/**
 * the user's login-shell environment, captured once per session so PATH, nvm, pyenv etc.
 * are right without paying login cost on every call. falls back to process.env
 */
export function captureLoginEnv(cwd: string, timeoutMs = 5000): Promise<Record<string, string>> {
  return new Promise((resolve) => {
    const fallback = () => ({ ...(process.env as Record<string, string>) })
    const shell = process.env.SHELL || '/bin/sh'
    let out = ''
    let done = false
    const finish = (env: Record<string, string>) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(env)
    }
    let child: ChildProcess
    try {
      child = spawn(shell, ['-lc', `printf '\\0${ENV_MARK}\\0'; env -0`], { cwd, stdio: ['ignore', 'pipe', 'ignore'], detached: true, env: process.env })
    } catch {
      return resolve(fallback())
    }
    const timer = setTimeout(() => {
      if (child.pid) killGroup(child.pid, 'SIGKILL')
      finish(fallback())
    }, timeoutMs)
    child.on('error', () => finish(fallback()))
    child.stdout!.on('data', (b: Buffer) => {
      out += b.toString('utf8')
    })
    child.on('close', (code) => {
      const at = out.indexOf(`\0${ENV_MARK}\0`)
      if (code !== 0 || at < 0) return finish(fallback())
      const env: Record<string, string> = {}
      for (const entry of out.slice(at + ENV_MARK.length + 2).split('\0')) {
        const eq = entry.indexOf('=')
        if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1)
      }
      finish(Object.keys(env).length ? env : fallback())
    })
  })
}

/** the fixed overrides every command runs with (research/03 §4.8) */
export function shellEnv(base: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, val] of Object.entries(base)) if (val !== undefined) env[k] = val
  for (const k of ['PWD', 'OLDPWD', 'SHLVL', '_', 'FORCE_COLOR', 'CLICOLOR_FORCE']) delete env[k]
  // man renders bold/underline as backspace overstrikes; col -bx turns that into plain text
  return { ...env, NO_COLOR: '1', TERM: 'dumb', PAGER: 'cat', GIT_PAGER: 'cat', MANPAGER: 'col -bx', MANWIDTH: '100', GROFF_NO_SGR: '1', GIT_TERMINAL_PROMPT: '0', TACK: '1' }
}
