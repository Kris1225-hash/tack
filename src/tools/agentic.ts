// tools about the work itself rather than the workspace: the task list, talking to the
// user, delegating to subagents, and long-term memory (src/tools/memory.ts).
// specs: research/03 §5.10-§5.14.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { displayPath } from './paths.ts'
import type { Classification, PlanItem, Question, ToolResult, ToolSpec } from '../types.ts'

export { memoryTool } from './memory.ts'

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s)
const firstLine = (s: string) => s.trim().split('\n')[0] ?? ''

// ---------------------------------------------------------------- todos

const STATUSES = ['pending', 'in_progress', 'completed'] as const

export function todosTool(): ToolSpec<{ todos: PlanItem[] }> {
  return {
    name: 'todos',
    description:
      'Create or update your task list for this session (shown to the user live). Send the whole list every time; it replaces the previous one. Keep exactly one item in_progress while working.',
    input_schema: {
      type: 'object',
      properties: {
        todos: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              content: { type: 'string', minLength: 1 },
              status: { type: 'string', enum: [...STATUSES] },
            },
            required: ['content', 'status'],
            additionalProperties: false,
          },
        },
      },
      required: ['todos'],
      additionalProperties: false,
    },
    classify: () => ({ effect: 'read' }),
    summarize(input) {
      const items = Array.isArray(input?.todos) ? input.todos : []
      return `todos ${items.filter((i) => i.status === 'completed').length}/${items.length} done`
    },
    async run(input, ctx): Promise<ToolResult> {
      const items: PlanItem[] = input.todos.map((t) => ({ content: t.content.trim(), status: t.status }))
      const blank = items.map((t, i) => (t.content ? -1 : i + 1)).filter((n) => n > 0)
      if (blank.length) {
        return {
          isError: true,
          content: `Error: ${plural(blank.length, 'item')} ${blank.length === 1 ? 'has' : 'have'} empty content (${blank.map((n) => `#${n}`).join(', ')}).\nNext: give every item a short description, then send the full list again.`,
        }
      }
      const active = items.map((t, i) => (t.status === 'in_progress' ? i + 1 : -1)).filter((n) => n > 0)
      if (active.length > 1) {
        return {
          isError: true,
          content: `Error: ${active.length} items are in_progress (${active.map((n) => `#${n}`).join(', ')}).\nNext: mark all but one pending or completed, then send the full list again. Nothing was saved.`,
        }
      }
      ctx.plan.set(items)
      if (items.length === 0) return { content: 'Cleared the task list (0 items).', display: { kind: 'plan', items } }
      const n = (s: PlanItem['status']) => items.filter((t) => t.status === s).length
      return {
        content: `Saved ${plural(items.length, 'item')}: ${n('completed')} completed, ${n('in_progress')} in progress, ${n('pending')} pending.`,
        display: { kind: 'plan', items },
      }
    },
  }
}

// ---------------------------------------------------------------- ask_user

interface AskInput {
  question: string
  options?: Array<{ label: string; description?: string }>
  multi_select?: boolean
  allow_other?: boolean
}

const DISMISSED = 'User dismissed the question without answering. Proceed with your best judgment and say what you assumed.'
const HEADLESS = 'No user is available to answer (this session is not interactive). Use your judgment, proceed, and state the assumption you made in your final message.'

function quote(s: string): string {
  return s.includes('\n') ? `\n${s}` : `"${s}"`
}

export function askUserTool(): ToolSpec<AskInput> {
  return {
    name: 'ask_user',
    description:
      "Ask the user a question and wait for the answer. Use it when a decision is theirs to make or you are blocked; offer 2-4 concrete options when you can (they can still type their own answer unless allow_other is false). Don't use it to ask permission for routine steps in the task you were given. Returns the option label(s) they chose or what they wrote. If nobody is there to answer, you'll be told to decide yourself.",
    input_schema: {
      type: 'object',
      properties: {
        question: { type: 'string', minLength: 1, description: 'one clear question, with any context needed to answer it' },
        options: {
          type: 'array',
          minItems: 2,
          maxItems: 4,
          items: {
            type: 'object',
            properties: {
              label: { type: 'string', minLength: 1, description: 'short choice text; put "(Recommended)" on the one you favor' },
              description: { type: 'string', description: 'what this choice means or costs' },
            },
            required: ['label'],
            additionalProperties: false,
          },
        },
        multi_select: { type: 'boolean', description: 'let the user pick more than one option (default false)' },
        allow_other: { type: 'boolean', description: 'let the user type their own answer (default true)' },
      },
      required: ['question'],
      additionalProperties: false,
    },
    classify: () => ({ effect: 'read' }),
    summarize: (input) => `ask ${JSON.stringify(clip(firstLine(input?.question ?? ''), 80))}`,
    async run(input, ctx): Promise<ToolResult> {
      if (!ctx.ui.interactive) return { content: HEADLESS }
      const labels = (input.options ?? []).map((o) => o.label.trim())
      const dupes = labels.filter((l, i) => labels.indexOf(l) !== i)
      if (dupes.length) {
        return { isError: true, content: `Error: option labels must be unique; "${dupes[0]}" appears more than once.\nNext: give each option a distinct label and ask again.` }
      }
      const q: Question = {
        question: input.question.trim(),
        options: input.options?.map((o) => ({ label: o.label.trim(), ...(o.description ? { description: o.description } : {}) })),
        multiSelect: input.multi_select ?? false,
        allowOther: input.allow_other ?? true,
      }
      let answer: Awaited<ReturnType<typeof ctx.ui.ask>>
      try {
        answer = await raceAbort(ctx.ui.ask(q, ctx.agentId), ctx.signal)
      } catch (err) {
        if (ctx.signal.aborted) return { isError: true, content: 'Error: the question was cancelled because the turn was interrupted.\nNext: wait for the user to say how to continue.' }
        return { isError: true, content: `Error: could not show the question: ${(err as Error).message}\nNext: proceed with your best judgment and say what you assumed.` }
      }
      if (!answer) return { content: DISMISSED }
      if (answer.kind === 'wrote') {
        const text = answer.text.trim()
        return text ? { content: `User wrote: ${quote(text)}` } : { content: DISMISSED }
      }
      if (answer.labels.length === 0) return { content: 'User chose none of the options. Proceed with your best judgment and say what you assumed.' }
      return { content: `User chose: ${answer.labels.map((l) => `"${l}"`).join(', ')}` }
    },
  }
}

function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('aborted'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort)
        resolve(v)
      },
      (e) => {
        signal.removeEventListener('abort', onAbort)
        reject(e)
      },
    )
  })
}

// ---------------------------------------------------------------- send_to_user

export function sendToUserTool(): ToolSpec<{ message: string }> {
  return {
    name: 'send_to_user',
    description:
      'Show the user a message right now, exactly as written, while you keep working: for things they need verbatim mid-task (a snippet, a URL, numbers, a heads-up that needs their attention). Not for your final answer or routine progress notes. Returns once it is on screen.',
    input_schema: {
      type: 'object',
      properties: { message: { type: 'string', minLength: 1, description: 'markdown, shown as-is' } },
      required: ['message'],
      additionalProperties: false,
    },
    classify: () => ({ effect: 'read' }),
    summarize: (input) => `send_to_user ${JSON.stringify(clip(firstLine(input?.message ?? ''), 60))}`,
    async run(input, ctx): Promise<ToolResult> {
      ctx.emit({ type: 'message_to_user', agentId: ctx.agentId, text: input.message })
      return { content: 'Shown to the user.' }
    },
  }
}

// ---------------------------------------------------------------- delegate

interface DelegateInput {
  task: string
  kind?: 'explore' | 'work'
  speed?: 'fast' | 'default'
  continue_id?: string
}

/** hard cap on a report returned inline (research/03 §4.7); the rest spills to a file */
export const REPORT_CAP = 8000

function usd(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '$0.00'
  return n < 0.01 ? `$${n.toFixed(3)}` : `$${n.toFixed(2)}`
}

export function delegateTool(): ToolSpec<DelegateInput> {
  // kinds of subagents this session started, so a follow-up keeps its original powers
  const kinds = new Map<string, 'explore' | 'work'>()
  const kindOf = (input: DelegateInput) => (input.continue_id ? kinds.get(input.continue_id.trim()) : undefined) ?? input.kind ?? 'explore'

  return {
    name: 'delegate',
    description: [
      'Hand a self-contained task to a subagent with a fresh context; its final report comes back as the result.',
      'kind "explore" (default) is read-only: it can read files and run read-only commands. Several explore calls in the same response run in parallel, so fan out independent questions at once.',
      'kind "work" can also edit files; its changes are checkpointed like yours, and work subagents run one at a time.',
      'The subagent sees only `task`, none of this conversation: put in the goal, the relevant context and paths, constraints and what not to touch, and what its report should contain.',
      'speed "fast" uses a cheaper, quicker model, good for reading-heavy lookups.',
      'To ask a finished subagent a follow-up, pass its id (from the result footer) as continue_id with the follow-up as task; it keeps its context.',
      'Not worth it for something you can do in a few tool calls yourself.',
    ].join(' '),
    input_schema: {
      type: 'object',
      properties: {
        task: { type: 'string', minLength: 1, description: 'the full brief: goal, context, constraints, what to report' },
        kind: { type: 'string', enum: ['explore', 'work'], description: 'explore = read-only, parallel (default); work = may edit, one at a time' },
        speed: { type: 'string', enum: ['fast', 'default'], description: 'fast = cheaper model for simple reading-heavy work (default "default")' },
        continue_id: { type: 'string', description: 'id of a finished subagent to follow up with, e.g. "sub-3"' },
      },
      required: ['task'],
      additionalProperties: false,
    },
    classify(input): Classification {
      return kindOf(input) === 'work' ? { effect: 'local', reason: 'a subagent will edit files in the workspace' } : { effect: 'read' }
    },
    summarize(input) {
      const head = input?.continue_id ? `delegate → ${input.continue_id}` : `delegate ${input?.kind ?? 'explore'}`
      return `${head}: ${clip(firstLine(input?.task ?? ''), 70)}`
    },
    async run(input, ctx): Promise<ToolResult> {
      if (!ctx.subagents) {
        return {
          isError: true,
          content: "Error: delegation isn't available at this depth (you are already a subagent).\nNext: do the work yourself with your own tools, or say in your report what should be delegated.",
        }
      }
      const kind = kindOf(input)
      const continueId = input.continue_id?.trim() || undefined
      let r: Awaited<ReturnType<NonNullable<typeof ctx.subagents>['run']>>
      try {
        r = await ctx.subagents.run({ task: input.task, kind, speed: input.speed, continueId, signal: ctx.signal, parentId: ctx.agentId })
      } catch (err) {
        const msg = (err as Error)?.message ?? String(err)
        if (ctx.signal.aborted) return { isError: true, content: `Error: the subagent was stopped because the turn was interrupted.\nNext: wait for the user to say how to continue.` }
        return {
          isError: true,
          content: continueId
            ? `Error: could not continue subagent "${continueId}": ${msg}\nNext: check the id in an earlier delegate footer, or start a new subagent without continue_id.`
            : `Error: the subagent failed to run: ${msg}\nNext: retry once if this looks transient, otherwise do the task yourself.`,
        }
      }
      kinds.set(r.id, kind)

      let report = r.text.trim() || '(the subagent finished without writing a report)'
      let spill: string | null = null
      if (report.length > REPORT_CAP) {
        try {
          mkdirSync(ctx.scratchDir, { recursive: true })
          const file = join(ctx.scratchDir, `delegate-${r.id.replace(/[^A-Za-z0-9_-]/g, '_')}-${ctx.toolUseId.slice(-8)}.md`)
          writeFileSync(file, r.text)
          spill = displayPath(ctx.root, file)
        } catch {
          spill = null
        }
        const total = report.length
        report = `${report.slice(0, REPORT_CAP)}\n[report truncated at ${REPORT_CAP.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} chars${spill ? ` · full report: ${spill}` : ''}]`
      }
      const footer = `[${r.id} · ${plural(r.toolCalls, 'tool call')} · ${plural(r.rounds, 'round')} · ${usd(r.usageUsd)} · transcript: ${displayPath(ctx.root, r.transcriptPath)} · follow up with continue_id: "${r.id}"]`
      return {
        content: `${report}\n\n${footer}`,
        isError: r.isError || undefined,
        meta: { subagentId: r.id, kind, usageUsd: r.usageUsd, ...(spill ? { spill } : {}) },
      }
    },
  }
}
