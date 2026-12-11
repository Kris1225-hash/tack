// what the model has seen of each file, so edit/write can tell when a file changed
// behind its back (research/03 P9: staleness checks yes, read-before-edit gates no).
import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import type { FileLedger, StaleInfo } from '../types.ts'
import { displayPath } from './paths.ts'
import { humanSize } from './fs-util.ts'

interface Entry {
  sha: string
  size: number
  /** NaN forces a hash compare next time (the file moved under us while we noted it) */
  mtimeMs: number
  /** the model saw only part of the content (a line range, clipped lines) */
  partial: boolean
  /** recency, for the externallyChanged window */
  seq: number
  /** on-disk sha (or 'deleted') of the last change already reported by externallyChanged */
  reported: string | null
  /** size:mtime of the on-disk file when that change was reported, to skip re-hashing */
  reportedStat: string | null
}

/** externallyChanged looks at this many of the most recently seen files */
const RECENT_WINDOW = 200
/** entries kept at all (oldest are forgotten, which reads as "never read") */
const MAX_ENTRIES = 5000
/** files bigger than this are compared by size + mtime only */
const HASH_LIMIT = 64 * 1024 * 1024

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

function ago(ms: number): string {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000))
  if (s < 60) return `${s}s ago`
  if (s < 3600) return `${Math.round(s / 60)} min ago`
  if (s < 86_400) return `${Math.round(s / 3600)}h ago`
  return `${Math.round(s / 86_400)}d ago`
}

export class FileLedgerImpl implements FileLedger {
  readonly root: string
  #entries = new Map<string, Entry>()
  #seq = 0

  constructor(root: string) {
    this.root = root
  }

  noteRead(absPath: string, content: string | Buffer, opts?: { partial?: boolean }): void {
    this.#note(absPath, content, !!opts?.partial)
  }

  noteWrite(absPath: string, content: string | Buffer): void {
    this.#note(absPath, content, false)
  }

  noteDelete(absPath: string): void {
    this.#entries.delete(absPath)
  }

  /** true/false when the file is known, undefined when it was never seen */
  wasPartial(absPath: string): boolean | undefined {
    return this.#entries.get(absPath)?.partial
  }

  async check(absPath: string): Promise<StaleInfo | null> {
    const shown = displayPath(this.root, absPath)
    const e = this.#entries.get(absPath)
    if (!e) {
      return { kind: 'never_read', message: `you haven't read ${shown} in this session, so you haven't seen its current contents. read it first.` }
    }
    let st
    try {
      st = await stat(absPath)
    } catch {
      return { kind: 'deleted', message: `${shown} was deleted or moved since you last saw it.` }
    }
    if (st.size === e.size && st.mtimeMs === e.mtimeMs) return null
    if (st.size === e.size && st.isFile() && st.size <= HASH_LIMIT) {
      try {
        if (sha256(await readFile(absPath)) === e.sha) {
          e.mtimeMs = st.mtimeMs // touched, not changed
          return null
        }
      } catch {
        /* unreadable: report as changed below */
      }
    }
    return {
      kind: 'changed',
      message: `${shown} changed on disk since you last read it (now ${humanSize(st.size)}, modified ${ago(st.mtimeMs)}; the user, a formatter or a command edited it). read it again before changing it.`,
    }
  }

  async externallyChanged(): Promise<string[]> {
    const recent = [...this.#entries.entries()].sort((a, b) => b[1].seq - a[1].seq).slice(0, RECENT_WINDOW)
    const found = await Promise.all(recent.map(([abs, e]) => this.#changedSinceSeen(abs, e)))
    return found.filter((x): x is string => x !== null)
  }

  async #changedSinceSeen(abs: string, e: Entry): Promise<string | null> {
    const shown = displayPath(this.root, abs)
    let st
    try {
      st = await stat(abs)
    } catch {
      if (e.reported === 'deleted') return null
      e.reported = 'deleted'
      e.reportedStat = null
      return `${shown} (deleted)`
    }
    if (st.size === e.size && st.mtimeMs === e.mtimeMs) return null
    const statKey = `${st.size}:${st.mtimeMs}`
    if (e.reportedStat === statKey) return null
    if (!st.isFile()) return null
    let sha: string
    if (st.size > HASH_LIMIT) sha = `stat:${statKey}`
    else {
      try {
        sha = sha256(await readFile(abs))
      } catch {
        return null
      }
    }
    if (sha === e.sha) {
      e.mtimeMs = st.mtimeMs
      return null
    }
    e.reportedStat = statKey
    if (e.reported === sha) return null
    e.reported = sha
    return shown
  }

  #note(absPath: string, content: string | Buffer, partial: boolean): void {
    const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content
    const sha = sha256(buf)
    let mtimeMs = NaN
    try {
      const st = statSync(absPath)
      // only trust the mtime if the file on disk is (probably) the content we were handed
      if (st.size === buf.length) mtimeMs = st.mtimeMs
    } catch {
      /* not on disk (yet) */
    }
    const prev = this.#entries.get(absPath)
    // a partial look at content already seen in full doesn't make it partial again
    const stillFull = partial && prev !== undefined && !prev.partial && prev.sha === sha
    this.#entries.delete(absPath) // re-insert so map order tracks recency too
    this.#entries.set(absPath, { sha, size: buf.length, mtimeMs, partial: stillFull ? false : partial, seq: ++this.#seq, reported: null, reportedStat: null })
    if (this.#entries.size > MAX_ENTRIES) {
      const oldest = this.#entries.keys().next().value
      if (oldest !== undefined) this.#entries.delete(oldest)
    }
  }
}
