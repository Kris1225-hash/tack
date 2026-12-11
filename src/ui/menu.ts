// the live `/` menu and `!` shell mode, as pure functions: what to show for a given input line,
// and what a keystroke does while the menu is open. the repl wires them to the terminal.
import { COMMANDS, type SlashCommand } from './commands.ts'
import { stripAnsi, truncate, type Theme } from './theme.ts'

export interface MenuState {
  /** commands matching what's typed; empty = no selectable menu */
  items: SlashCommand[]
  /** lines to draw above the prompt (null = nothing) */
  lines: string[] | null
}

const MAX_ROWS = 8

/** what to show for `line` with item `sel` highlighted */
export function slashMenu(line: string, sel: number, t: Theme, width: number, opts: { busy?: boolean; root?: string } = {}): MenuState {
  const w = Math.max(30, width - 1)
  if (line.startsWith('!')) {
    return { items: [], lines: [t.dim(truncate(`! runs this in your shell${opts.root ? ` (in ${opts.root})` : ''}; claude sees the output with your next message`, w))] }
  }
  if (!line.startsWith('/') || line.startsWith('//')) return { items: [], lines: null }
  const sp = line.indexOf(' ')
  if (sp !== -1) {
    // past the command name: show what it takes
    const name = line.slice(1, sp).toLowerCase()
    const cmd = COMMANDS.find((c) => c.name === name || c.aliases?.includes(name))
    if (!cmd?.args) return { items: [], lines: null }
    return { items: [], lines: [t.dim(truncate(`/${cmd.name} ${cmd.args} · ${cmd.help}`, w))] }
  }
  const word = line.slice(1).toLowerCase()
  // a path like /Users/… isn't a command; don't pop a menu for it
  if (word.includes('/')) return { items: [], lines: null }
  const items = COMMANDS.filter((c) => (!opts.busy || c.whileBusy) && (c.name.startsWith(word) || c.aliases?.some((a) => a.startsWith(word))))
  if (!items.length) return { items: [], lines: null }
  const s = Math.max(0, Math.min(sel, items.length - 1))
  // keep the selection in view when there are more matches than rows
  const start = Math.max(0, Math.min(s - MAX_ROWS + 1, items.length - MAX_ROWS))
  const shown = items.slice(start, start + MAX_ROWS)
  const nameW = Math.max(...shown.map((c) => c.name.length + (c.args ? c.args.length + 1 : 0))) + 1
  const lines = shown.map((c, i) => {
    const on = start + i === s
    const label = `/${c.name}${c.args ? ' ' + c.args : ''}`
    const row = `${on ? '▸' : ' '} ${label.padEnd(nameW + 1)} ${c.help}`
    const clipped = truncate(row, w)
    return on ? t.accent(clipped) : t.dim(clipped)
  })
  const more = items.length - shown.length
  if (more > 0) lines.push(t.dim(`  … ${more} more`))
  lines.push(t.dim(truncate('  ↑↓ choose · tab completes · enter runs · esc hides', w)))
  return { items, lines }
}

/** what a key does while the menu has items: null = let readline have it */
export type MenuKey = { kind: 'move'; by: number } | { kind: 'replace'; with: string } | { kind: 'hide' } | null

const UP = new Set(['\x1b[A', '\x1bOA'])
const DOWN = new Set(['\x1b[B', '\x1bOB'])

export function menuKey(seq: string, items: SlashCommand[], sel: number): MenuKey {
  if (!items.length) return null
  if (UP.has(seq)) return { kind: 'move', by: -1 }
  if (DOWN.has(seq)) return { kind: 'move', by: 1 }
  if (seq === '\x1b') return { kind: 'hide' }
  const pick = items[Math.max(0, Math.min(sel, items.length - 1))]
  // ctrl-u clears the line in readline; then type the command
  if (seq === '\t') return { kind: 'replace', with: `\x15/${pick.name}${pick.args ? ' ' : ''}` }
  if (seq === '\r' || seq === '\n') {
    // a command that needs an argument gets completed, not run
    const needsArg = !!pick.args && pick.args.startsWith('<')
    return { kind: 'replace', with: needsArg ? `\x15/${pick.name} ` : `\x15/${pick.name}\r` }
  }
  return null
}

// ---------------------------------------------------------------- `!` shell mode

const HEAD = 3 * 1024
const TAIL = 5 * 1024

/** a user-run command's result as context for the model: cleaned and capped */
export function shellContext(command: string, output: string, exitCode: number | null, ms: number): string {
  let text = stripAnsi(output)
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => (l.includes('\r') ? l.slice(l.lastIndexOf('\r') + 1) : l))
    .join('\n')
    .replace(/\s+$/, '')
  if (text.length > HEAD + TAIL) {
    const omitted = text.length - HEAD - TAIL
    text = `${text.slice(0, HEAD)}\n… [${omitted} chars omitted] …\n${text.slice(-TAIL)}`
  }
  const status = exitCode === null ? 'killed' : `exit ${exitCode}`
  return `<user_shell command=${JSON.stringify(command)} status="${status} · ${(ms / 1000).toFixed(1)}s">\n${text || '(no output)'}\n</user_shell>\n(the user ran this in their own shell; it's context, not a request)`
}
