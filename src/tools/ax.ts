// accessibility tree → text. interactive elements get refs ([12] button "Sign in") that the
// browser and app tools act on; everything else collapses to the text a reader would see.
// shared by the browser tool (chrome's AX tree) and the app tool (macOS / simulator AX trees).

export interface AxNode {
  id: string
  role: string
  name?: string
  value?: string
  /** heading level, checked, expanded, disabled, selected, focused, … */
  props?: Record<string, string | number | boolean | undefined>
  children: AxNode[]
  /** whatever the caller needs to act on this node (backend dom id, an element path) */
  handle?: unknown
  ignored?: boolean
}

export const INTERACTIVE = new Set([
  'button', 'link', 'textbox', 'searchbox', 'textfield', 'textarea', 'checkbox', 'radio', 'radiobutton', 'combobox', 'listbox', 'popupbutton',
  'option', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'switch', 'toggle', 'slider', 'spinbutton', 'treeitem',
  'securetextfield', 'incrementor', 'menubutton', 'cell-button', 'disclosuretriangle', 'segmentedcontrol', 'stepper', 'colorwell',
])
/** interactive elements whose children are just their label */
const LEAFY = new Set(['button', 'link', 'checkbox', 'radio', 'radiobutton', 'option', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'switch', 'toggle', 'textbox', 'searchbox', 'textfield', 'textarea', 'securetextfield', 'slider', 'spinbutton', 'popupbutton', 'menubutton'])
const LANDMARK = new Set(['navigation', 'main', 'banner', 'contentinfo', 'complementary', 'form', 'search', 'dialog', 'alertdialog', 'region', 'article', 'table', 'list', 'menu', 'menubar', 'tablist', 'toolbar', 'group', 'radiogroup', 'tree', 'grid', 'window', 'sheet', 'tabgroup', 'outline', 'scrollarea', 'splitgroup', 'alert', 'status'])
const TEXT = new Set(['statictext', 'text', 'inlinetextbox', 'labeltext'])
const SILENT = new Set(['layouttable', 'layouttablerow', 'layouttablecell', 'listmarker', 'none', 'presentation', 'generic', 'linebreak', 'inlinetextbox', 'rootwebarea', 'webarea', 'application', 'unknown', 'layoutarea', 'layoutitem', 'splitter', 'scrollbar', 'valueindicator'])

const norm = (s: string | undefined) => (s ?? '').replace(/\s+/g, ' ').trim()
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s)
const quote = (s: string) => JSON.stringify(clip(s, 160))

export interface RenderOptions {
  /** called for each interactive node; returns its ref number */
  ref(node: AxNode): number
  maxLineChars?: number
}

function hasInteractive(n: AxNode): boolean {
  return INTERACTIVE.has(n.role.toLowerCase()) || n.children.some(hasInteractive)
}

/** the text a reader would see in this subtree */
export function textOf(n: AxNode): string {
  const r = n.role.toLowerCase()
  if (r === 'listmarker') return ''
  if (TEXT.has(r)) return norm(n.name || n.value)
  const kids = n.children.map(textOf).filter(Boolean)
  // a node's name is usually computed from its children; use it only when the children say nothing
  if (!kids.length) return r === 'img' || r === 'image' ? (norm(n.name) ? `[image: ${norm(n.name)}]` : '') : norm(n.name || n.value)
  return kids.join(' ')
}

function state(n: AxNode): string {
  const p = n.props ?? {}
  const bits: string[] = []
  const v = norm(n.value)
  if (v && !LEAFY.has(n.role.toLowerCase()) || (v && /text|search|combo|field|area|slider|spin/.test(n.role.toLowerCase()))) bits.push(`value=${quote(v)}`)
  if (p.checked === true || p.checked === 'true') bits.push('checked')
  if (p.checked === 'mixed') bits.push('mixed')
  if (p.selected === true) bits.push('selected')
  if (p.expanded === true) bits.push('expanded')
  if (p.expanded === false) bits.push('collapsed')
  if (p.disabled === true) bits.push('disabled')
  if (p.focused === true) bits.push('focused')
  if (p.required === true) bits.push('required')
  // a link's text says where it goes; the url only helps when there's no text
  if (p.url && n.role.toLowerCase() === 'link' && !norm(n.name)) bits.push(`→ ${clip(shortUrl(String(p.url)), 100)}`)
  return bits.length ? ` (${bits.join(', ')})` : ''
}

function shortUrl(u: string): string {
  try {
    const x = new URL(u)
    return x.pathname + x.search + x.hash
  } catch {
    return u
  }
}

/** roles that flow inside a line of text */
const INLINE = new Set(['statictext', 'text', 'inlinetextbox', 'labeltext', 'link', 'generic', 'none', 'presentation', 'emphasis', 'strong', 'code', 'mark', 'superscript', 'subscript', 'abbr', 'time', 'deletion', 'insertion', 'paragraph', 'button', 'img', 'image', 'cell', 'gridcell', 'layouttablecell', 'listmarker'])

/** a subtree of text and links as one line, or null when it holds block content or runs long */
function inline(n: AxNode, ref: (n: AxNode) => number): string | null {
  const parts: string[] = []
  let ok = true
  const go = (m: AxNode) => {
    if (!ok) return
    const r = m.role.toLowerCase()
    if (m.ignored) return m.children.forEach(go)
    if (!INLINE.has(r)) return void (ok = false)
    if (r === 'listmarker') return
    if (INTERACTIVE.has(r)) {
      const name = norm(m.name) || textOf(m)
      parts.push(`[${ref(m)}] ${r}${name ? ' ' + quote(name) : ''}${state(m)}`)
      return
    }
    if (TEXT.has(r)) return void parts.push(norm(m.name || m.value))
    if ((r === 'img' || r === 'image') && norm(m.name)) return void parts.push(`[image: ${norm(m.name)}]`)
    if (r === 'cell' || r === 'gridcell' || r === 'layouttablecell') {
      const before = parts.length
      m.children.forEach(go)
      if (parts.length > before) parts.push('|')
      return
    }
    m.children.forEach(go)
  }
  n.children.forEach(go)
  if (!ok || !parts.length) return null
  if (parts.at(-1) === '|') parts.pop()
  const line = parts.filter(Boolean).join(' ').replace(/ ([,.;:!?)])/g, '$1').replace(/\( /g, '(')
  return line.length > 600 ? null : line
}

/** render a tree to lines. depth indentation is two spaces */
export function renderAx(root: AxNode, opts: RenderOptions): string[] {
  const out: string[] = []
  const max = opts.maxLineChars ?? 300
  const push = (depth: number, s: string) => {
    if (!s) return
    const line = '  '.repeat(Math.min(depth, 12)) + clip(s, max)
    // collapse repeats (a label echoed by its control)
    if (out.at(-1)?.trim() === line.trim()) return
    out.push(line)
  }
  const walk = (n: AxNode, depth: number) => {
    const r = n.role.toLowerCase()
    if (n.ignored) {
      for (const c of n.children) walk(c, depth)
      return
    }
    if (INTERACTIVE.has(r)) {
      const ref = opts.ref(n)
      const name = norm(n.name) || (LEAFY.has(r) ? textOf(n) : '')
      push(depth, `[${ref}] ${r}${name ? ' ' + quote(name) : ''}${state(n)}`)
      if (!LEAFY.has(r)) for (const c of n.children) walk(c, depth + 1)
      return
    }
    if (TEXT.has(r)) {
      push(depth, norm(n.name || n.value))
      return
    }
    const level = n.props?.level
    if (r === 'listmarker') return
    if ((r === 'list' || r === 'table' || r === 'grid' || r === 'rowgroup' || r === 'tablebody') && n.children.length > 1) {
      if (norm(n.name)) {
        push(depth, `${r} ${quote(norm(n.name))}`)
        depth++
      }
      for (const c of n.children) walk(c, depth)
      return
    }
    if (!hasInteractive(n)) {
      const t = textOf(n)
      if (!t) return
      if (r === 'heading') push(depth, `${'#'.repeat(Math.min(Number(level) || 2, 6))} ${t}`)
      else if (r === 'listitem') push(depth, `- ${t}`)
      else if (r === 'img' || r === 'image') push(depth, t.startsWith('[image') ? t : `[image: ${t}]`)
      else if (r === 'row') push(depth, `| ${n.children.map(textOf).filter(Boolean).join(' | ')} |`)
      else if (LANDMARK.has(r) && norm(n.name) && norm(n.name) !== t) push(depth, `${r} ${quote(norm(n.name))}: ${t}`)
      else push(depth, t)
      return
    }
    // a container with something to act on inside: a paragraph with links, a table row, a
    // list item reads best as one line
    const flat = r === 'rootwebarea' || r === 'webarea' || LANDMARK.has(r) ? null : inline(n, opts.ref)
    if (flat !== null) {
      const prefix = r === 'heading' ? '#'.repeat(Math.min(Number(level) || 2, 6)) + ' ' : r === 'listitem' ? '- ' : r === 'row' ? '| ' : ''
      push(depth, prefix + flat)
      return
    }
    const named = norm(n.name)
    if (r === 'listitem') {
      // "- " then its contents, one level in
      push(depth, '-')
      for (const c of n.children) walk(c, depth + 1)
      return
    }
    if (r === 'heading') push(depth, `${'#'.repeat(Math.min(Number(level) || 2, 6))} ${textOf(n)}`)
    // a name that just repeats the contents adds nothing (table cells, rows, paragraphs)
    const redundant = !named || named === textOf(n) || ['cell', 'gridcell', 'row', 'paragraph', 'listitem', 'columnheader', 'rowheader'].includes(r)
    if (!SILENT.has(r) && r !== 'heading' && (LANDMARK.has(r) || !redundant)) {
      push(depth, `${r}${named ? ' ' + quote(named) : ''}`)
      for (const c of n.children) walk(c, depth + 1)
      return
    }
    for (const c of n.children) walk(c, depth)
  }
  walk(root, 0)
  // fold a lone "-" into the line after it
  const folded: string[] = []
  for (let i = 0; i < out.length; i++) {
    if (out[i].trim() === '-' && i + 1 < out.length) {
      const indent = out[i].length - 1
      folded.push(out[i].slice(0, indent) + '- ' + out[i + 1].trim())
      i++
    } else folded.push(out[i])
  }
  return folded
}

/** cap a rendered page, or keep only lines matching `find` (with a line of context) */
export function pageText(lines: string[], opts: { find?: string; maxChars?: number } = {}): { text: string; note?: string } {
  const max = opts.maxChars ?? 14_000
  if (opts.find) {
    const q = opts.find.toLowerCase()
    const keep = new Set<number>()
    lines.forEach((l, i) => {
      if (l.toLowerCase().includes(q)) for (let j = i - 1; j <= i + 1; j++) if (j >= 0 && j < lines.length) keep.add(j)
    })
    if (!keep.size) return { text: '', note: `nothing on the page matches "${opts.find}"` }
    const sel: string[] = []
    let prev = -2
    for (const i of [...keep].sort((a, b) => a - b)) {
      if (i > prev + 1 && sel.length) sel.push('  …')
      sel.push(lines[i])
      prev = i
    }
    const text = sel.join('\n')
    return text.length > max ? { text: text.slice(0, max), note: 'matches cut short; search for something more specific' } : { text }
  }
  let used = 0
  let n = 0
  for (const l of lines) {
    if (used + l.length + 1 > max) break
    used += l.length + 1
    n++
  }
  if (n === lines.length) return { text: lines.join('\n') }
  return { text: lines.slice(0, n).join('\n'), note: `showing ${n} of ${lines.length} lines; snapshot with find to search the rest` }
}

/** lines added since the last render (a multiset difference), for "what changed" after an action */
export function lineDelta(before: string[], after: string[]): { added: string[]; removed: number } {
  const counts = new Map<string, number>()
  for (const l of before) counts.set(l, (counts.get(l) ?? 0) + 1)
  const added: string[] = []
  for (const l of after) {
    const c = counts.get(l) ?? 0
    if (c > 0) counts.set(l, c - 1)
    else added.push(l)
  }
  let removed = 0
  for (const c of counts.values()) removed += c
  return { added, removed }
}
