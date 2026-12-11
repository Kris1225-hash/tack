// report_problem: unattended runs only. when the task or its environment is broken, the agent
// says so here instead of guessing, looping or quietly working around it. the reply is always
// the same, because nobody can answer mid-run.
import type { ToolSpec } from '../types.ts'

export function reportProblemTool(): ToolSpec<{ problem: string }> {
  return {
    name: 'report_problem',
    description:
      "Report that the task or its environment looks broken: a missing file or dependency, a credential that doesn't work, a tool that fails silently, instructions that contradict each other. Say what is broken and how you noticed. Never include secret values or file contents. Nobody is watching this run, so there's no answer; the report is shown to the user afterwards.",
    input_schema: { type: 'object', properties: { problem: { type: 'string', minLength: 1 } }, required: ['problem'], additionalProperties: false },
    classify: () => ({ effect: 'read' }),
    summarize: (i) => `report_problem: ${i.problem.length > 60 ? i.problem.slice(0, 57) + '…' : i.problem}`,
    async run(i, ctx) {
      ctx.emit({ type: 'notice', agentId: ctx.agentId, level: 'warn', text: `problem reported: ${i.problem}` })
      return { content: 'Recorded; the user sees it after the run. Nobody will reply now. Carry on with what you can, or finish and say what blocked you.' }
    },
  }
}
