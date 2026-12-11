// line diffs for the edit/write ui display and for locating changed regions
// (myers over the part between the common prefix and suffix).
import { splitLines } from './fs-util.ts'

export type DiffOp = { op: ' ' | '-' | '+'; line: string; a: number; b: number }

/** a changed region in new-file coordinates (1-based, inclusive). count 0 = a pure deletion before line `start` */
export interface ChangedRegion {
  start: number
  count: number
  added: number
  removed: number
}

const MAX_D = 2000

function myers(a: string[], b: string[]): Array<{ op: ' ' | '-' | '+'; ai: number; bi: number }> | null {
  const n = a.length
  const m = b.length
  const max = n + m
  const off = max + 1
  const v = new Int32Array(2 * max + 3)
  const trace: Int32Array[] = []
  for (let d = 0; d <= Math.min(max, MAX_D); d++) {
    trace.push(v.slice())
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) {
        x++
        y++
      }
      v[off + k] = x
      if (x >= n && y >= m) {
        const ops: Array<{ op: ' ' | '-' | '+'; ai: number; bi: number }> = []
        let cx = n
        let cy = m
        for (let dd = trace.length - 1; dd >= 0; dd--) {
          const tv = trace[dd]
          const kk = cx - cy
          const prevK = kk === -dd || (kk !== dd && tv[off + kk - 1] < tv[off + kk + 1]) ? kk + 1 : kk - 1
          const px = tv[off + prevK]
          const py = px - prevK
          while (cx > px && cy > py) {
            ops.push({ op: ' ', ai: cx - 1, bi: cy - 1 })
            cx--
            cy--
          }
          if (dd > 0) {
            if (cx === px) ops.push({ op: '+', ai: cx, bi: cy - 1 })
            else ops.push({ op: '-', ai: cx - 1, bi: cy })
          }
          cx = px
          cy = py
        }
        return ops.reverse()
      }
    }
  }
  return null
}

/** full line-level edit script from a to b */
export function diffLines(a: string[], b: string[]): DiffOp[] {
  let pre = 0
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++
  let suf = 0
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++
  const am = a.slice(pre, a.length - suf)
  const bm = b.slice(pre, b.length - suf)
  const ops: DiffOp[] = []
  for (let i = 0; i < pre; i++) ops.push({ op: ' ', line: a[i], a: i, b: i })
  const mid = am.length * bm.length > 0 ? myers(am, bm) : null
  if (mid) {
    for (const o of mid) {
      if (o.op === ' ') ops.push({ op: ' ', line: am[o.ai], a: pre + o.ai, b: pre + o.bi })
      else if (o.op === '-') ops.push({ op: '-', line: am[o.ai], a: pre + o.ai, b: pre + o.bi })
      else ops.push({ op: '+', line: bm[o.bi], a: pre + o.ai, b: pre + o.bi })
    }
  } else {
    // one side empty, or too different to be worth aligning: replace the middle wholesale
    am.forEach((line, i) => ops.push({ op: '-', line, a: pre + i, b: pre }))
    bm.forEach((line, i) => ops.push({ op: '+', line, a: pre + am.length, b: pre + i }))
  }
  for (let i = 0; i < suf; i++) ops.push({ op: ' ', line: a[a.length - suf + i], a: a.length - suf + i, b: b.length - suf + i })
  return ops
}

export interface FileDiff {
  /** unified diff with a/ b/ headers ('' when nothing changed) */
  diff: string
  added: number
  removed: number
  regions: ChangedRegion[]
}

/** unified diff of two texts, plus the changed regions in new-file line numbers */
export function unifiedDiff(path: string, before: string | null, after: string, context = 3): FileDiff {
  const a = before === null ? [] : splitLines(before)
  const b = splitLines(after)
  const ops = diffLines(a, b)
  let added = 0
  let removed = 0
  const regions: ChangedRegion[] = []
  let cur: ChangedRegion | null = null
  for (const o of ops) {
    if (o.op === ' ') {
      cur = null
      continue
    }
    if (o.op === '+') added++
    else removed++
    if (!cur) {
      cur = { start: o.b + 1, count: 0, added: 0, removed: 0 }
      regions.push(cur)
    }
    if (o.op === '+') {
      cur.count++
      cur.added++
    } else cur.removed++
  }
  if (!added && !removed) return { diff: '', added, removed, regions }

  // hunks: runs of changes joined when their context windows touch
  const changeIdx = ops.map((o, i) => (o.op === ' ' ? -1 : i)).filter((i) => i >= 0)
  const hunks: Array<[number, number]> = []
  for (const i of changeIdx) {
    const lo = Math.max(0, i - context)
    const hi = Math.min(ops.length - 1, i + context)
    const last = hunks[hunks.length - 1]
    if (last && lo <= last[1] + 1) last[1] = Math.max(last[1], hi)
    else hunks.push([lo, hi])
  }
  const out = [before === null ? '--- /dev/null' : `--- a/${path}`, `+++ b/${path}`]
  for (const [lo, hi] of hunks) {
    const slice = ops.slice(lo, hi + 1)
    const aLines = slice.filter((o) => o.op !== '+').length
    const bLines = slice.filter((o) => o.op !== '-').length
    const aStart = aLines ? slice.find((o) => o.op !== '+')!.a + 1 : slice[0].a
    const bStart = bLines ? slice.find((o) => o.op !== '-')!.b + 1 : slice[0].b
    out.push(`@@ -${aStart},${aLines} +${bStart},${bLines} @@`)
    for (const o of slice) out.push(`${o.op}${o.line}`)
  }
  return { diff: out.join('\n') + '\n', added, removed, regions }
}
