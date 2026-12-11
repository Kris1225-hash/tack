// approval and ask_user prompts: what we show, and how we read the answer. pure, so the
// parsing can be tested without a terminal.
import type { ApprovalDecision, ApprovalRequest, Effect, Question } from '../types.ts'
import { homePath } from './format.ts'
import { truncate, type Theme } from './theme.ts'

// ---------------------------------------------------------------- approvals

export type ApprovalAnswer =
  /** `note`: words that came after a yes ("yes, and add a test"), for the model */
  | { kind: 'decision'; decision: ApprovalDecision; note?: string }
  /** show the full input json, then ask again */
  | { kind: 'details' }
  /** couldn't tell; ask again */
  | { kind: 'again' }

const YES = new Set(['y', 'yes', 'yep', 'yeah', 'ok', 'okay', 'sure', 'allow', 'go', 'do it'])
const SESSION = new Set(['a', 'always', 's', 'session', 'allow session', 'allow for this session', 'allow all'])
const NO = new Set(['n', 'no', 'nope', 'nah', 'deny', 'stop'])
const DETAILS = new Set(['d', 'details', 'detail', 'show', '?', 'more'])
const REVIEW = new Set(['r', 'review', 'reviewer', 'sonnet', 'you decide', 'let it decide', 'let sonnet decide'])
const REVIEW_SESSION = new Set(['rr', 'review all', 'review session', 'reviewer from now on', 'review mode'])

/**
 * y = allow, a = allow for this session, n = deny, d = details. "n <reason>" (or any other
 * text) denies and passes the words to the model as feedback. empty asks again.
 */
export function parseApprovalAnswer(input: string, opts: { review?: boolean; session?: boolean } = {}): ApprovalAnswer {
  const s = input.trim()
  if (!s) return { kind: 'again' }
  // root commands get no "for this session": each one is its own yes
  if (opts.session === false && SESSION.has(s.toLowerCase())) return { kind: 'again' }
  // R (capital) = the reviewer decides from now on; r = just this one
  if (opts.review && (s === 'R' || REVIEW_SESSION.has(s.toLowerCase()))) return { kind: 'decision', decision: { kind: 'review_session' } }
  const lower = s.toLowerCase().replace(/[.!]+$/, '')
  if (REVIEW.has(lower)) return opts.review ? { kind: 'decision', decision: { kind: 'review' } } : { kind: 'again' }
  if (YES.has(lower)) return { kind: 'decision', decision: { kind: 'allow' } }
  if (SESSION.has(lower)) return { kind: 'decision', decision: { kind: 'allow_session' } }
  if (DETAILS.has(lower)) return { kind: 'details' }
  if (NO.has(lower)) return { kind: 'decision', decision: { kind: 'deny' } }
  // "yes, go ahead" is a yes. one that takes itself back ("yes but use pnpm") stays a no with
  // the words as feedback, like any other free text
  const yes = /^(?:y|yes|yep|yeah|ok|okay|sure|allow|go ahead|do it)\b[\s,:;.!-]*([\s\S]*)$/i.exec(s)
  if (yes && !/\b(?:no|not|nope|don'?t|do not|wait|stop|instead|but|except|never)\b/i.test(yes[1])) {
    const note = yes[1].trim()
    return { kind: 'decision', decision: { kind: 'allow' }, ...(note ? { note } : {}) }
  }
  const m = /^(?:n|no|nope|nah|deny)\b[\s,:;.!-]*([\s\S]+)$/i.exec(s)
  const feedback = (m ? m[1] : s).trim()
  return { kind: 'decision', decision: feedback ? { kind: 'deny', feedback } : { kind: 'deny' } }
}

const EFFECT_STYLE: Record<Effect, 'muted' | 'yellow' | 'red'> = {
  read: 'muted',
  local: 'muted',
  process: 'yellow',
  outward: 'yellow',
  destructive: 'red',
}

/** the block printed above an approval prompt */
export function formatApproval(req: ApprovalRequest, t: Theme, width = 100): string[] {
  const who = req.agentId === 'main' ? '' : t.dim(`${req.agentId} › `)
  const cls = req.classification
  const out = [`${who}${t.accent('?')} ${t.bold(truncate(req.summary.replace(/\s*\n\s*/g, ' ⏎ '), width - 4))}`]
  const effect = EFFECT_STYLE[cls.effect] === 'red' ? t.red(cls.effect) : EFFECT_STYLE[cls.effect] === 'yellow' ? t.yellow(cls.effect) : t.muted(cls.effect)
  out.push(`  ${effect}${cls.reason ? t.dim(' · ') + cls.reason : ''}`)
  if (cls.paths?.length) {
    const shown = cls.paths.slice(0, 3).map(homePath).join(', ')
    out.push('  ' + t.dim(`touches ${shown}${cls.paths.length > 3 ? ` +${cls.paths.length - 3} more` : ''}`))
  }
  if (req.guard) {
    out.push('  ' + t.red(req.guard.kind === 'catastrophic' ? `on the hard-deny list: ${req.guard.reason}` : `runs as root, or couldn't be checked: ${req.guard.reason}`))
    out.push('  ' + t.dim(req.guard.kind === 'catastrophic' ? 'no mode, rule or reviewer can approve this.' : 'only you can approve this, every time; no mode, rule or reviewer can.'))
  }
  if (req.reviewerNote) out.push('  ' + t.yellow(req.reviewerNote))
  if (req.guard?.kind === 'catastrophic') {
    // the dangerous part only, never cut short: it has to be readable to be typed
    out.push('  to run it anyway, type this part exactly:')
    for (const l of (req.guard.confirm ?? '').split('\n')) out.push('    ' + t.bold(l))
    out.push(`  ${t.accent('[n]')} deny ${t.dim('(you can type a reason)')}  ${t.accent('[d]')} details`)
    return out
  }
  if (req.guard) {
    out.push(`  ${t.accent('[y]')} allow once  ${t.accent('[n]')} deny ${t.dim('(you can type a reason)')}  ${t.accent('[d]')} details`)
    return out
  }
  out.push(`  ${t.accent('[y]')} allow  ${t.accent('[a]')} allow for this session  ${t.accent('[n]')} deny ${t.dim('(you can type a reason)')}  ${t.accent('[d]')} details`)
  if (req.reviewerAvailable) out.push(`  ${t.accent('[r]')} let the reviewer decide  ${t.accent('[R]')} let it decide from now on`)
  return out
}

/**
 * the answer to a hard-deny prompt: the command typed back runs it; n (with or without a
 * reason) denies; a bare yes isn't enough, so it asks again; anything else is a mismatch, a no
 */
export type ConfirmAnswer = { kind: 'decision'; decision: ApprovalDecision } | { kind: 'details' } | { kind: 'again'; message: string }
export function parseConfirmAnswer(input: string, confirm: string, whole?: string): ConfirmAnswer {
  const s = input.trim()
  const norm = (x: string) => x.replace(/\s+/g, ' ').trim()
  if (!s) return { kind: 'again', message: 'type the part shown to run it, or n to deny' }
  // the dangerous part, or (if someone pastes it) the whole command
  if (norm(s) === norm(confirm) || (whole !== undefined && norm(s) === norm(whole))) return { kind: 'decision', decision: { kind: 'allow', typed: s } }
  const lower = s.toLowerCase().replace(/[.!]+$/, '')
  if (DETAILS.has(lower)) return { kind: 'details' }
  if (YES.has(lower) || SESSION.has(lower)) return { kind: 'again', message: "a yes isn't enough for this one: type the part shown to run it, or n to deny" }
  const m = /^(?:n|no|nope|nah|deny)\b[\s,:;.!-]*([\s\S]*)$/i.exec(s)
  if (m) return { kind: 'decision', decision: m[1].trim() ? { kind: 'deny', feedback: m[1].trim() } : { kind: 'deny' } }
  return { kind: 'decision', decision: { kind: 'deny', feedback: "the user's confirmation didn't match the command" } }
}

/** the full input, for [d] */
export function formatDetails(input: unknown, t: Theme): string[] {
  let json: string
  try {
    json = JSON.stringify(input, null, 2) ?? String(input)
  } catch {
    json = String(input)
  }
  return json.split('\n').map((l) => '  ' + t.muted(l))
}

// ---------------------------------------------------------------- ask_user

export type AskAnswer =
  | { kind: 'chose'; labels: string[] }
  | { kind: 'wrote'; text: string }
  | { kind: 'dismissed' }
  | { kind: 'invalid'; message: string }

/**
 * a number picks an option; "1, 3" picks several when multiSelect; typing an option's label
 * picks it; anything else is free text (unless allowOther is false). empty dismisses
 */
export function parseAskAnswer(input: string, q: Question): AskAnswer {
  const s = input.trim()
  if (!s) return { kind: 'dismissed' }
  const opts = q.options ?? []
  const allowOther = q.allowOther !== false || opts.length === 0
  if (opts.length) {
    if (/^\d+(?:\s*[,\s]\s*\d+)*$/.test(s)) {
      const nums = s.split(/[\s,]+/).filter(Boolean).map(Number)
      const bad = nums.filter((n) => !Number.isInteger(n) || n < 1 || n > opts.length)
      if (bad.length) return { kind: 'invalid', message: `there ${opts.length === 1 ? 'is 1 option' : `are ${opts.length} options`}; pick ${opts.length === 1 ? '1' : `1-${opts.length}`}` }
      const unique = [...new Set(nums)]
      if (unique.length > 1 && !q.multiSelect) return { kind: 'invalid', message: 'pick just one number for this one' }
      return { kind: 'chose', labels: unique.map((n) => opts[n - 1].label) }
    }
    const hit = opts.find((o) => o.label.trim().toLowerCase() === s.toLowerCase())
    if (hit) return { kind: 'chose', labels: [hit.label] }
    if (q.multiSelect) {
      const parts = s.split(',').map((p) => p.trim().toLowerCase()).filter(Boolean)
      const hits = parts.map((p) => opts.find((o) => o.label.trim().toLowerCase() === p))
      if (parts.length > 1 && hits.every(Boolean)) return { kind: 'chose', labels: [...new Set(hits.map((h) => h!.label))] }
    }
  }
  if (allowOther) return { kind: 'wrote', text: s }
  return { kind: 'invalid', message: `pick ${opts.length === 1 ? '1' : `a number from 1 to ${opts.length}`}` }
}

/** the block printed above an ask_user prompt */
export function formatQuestion(q: Question, agentId: string, t: Theme, width = 100): string[] {
  const who = agentId === 'main' ? '' : t.dim(`${agentId} › `)
  const [first, ...rest] = q.question.trim().split('\n')
  const out = [`${who}${t.accent('?')} ${t.bold(first)}`]
  for (const l of rest) out.push('  ' + l)
  const opts = q.options ?? []
  opts.forEach((o, i) => {
    const desc = o.description ? t.dim(' · ' + o.description.replace(/\s+/g, ' ')) : ''
    // descriptions may wrap; cutting them would lose meaning
    out.push(`  ${t.accent(`${i + 1}.`)} ${truncate(o.label, width - 6)}${desc}`)
  })
  const allowOther = q.allowOther !== false || opts.length === 0
  const how = opts.length ? (q.multiSelect ? 'numbers, comma separated' : 'a number') : 'type your answer'
  out.push('  ' + t.dim(`${how}${opts.length && allowOther ? ', or type your own answer' : ''} · enter to skip`))
  return out
}
