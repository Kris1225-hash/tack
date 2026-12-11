// streaming markdown for the terminal. text arrives as deltas; we print it as it comes
// and style it on the fly, holding back only the few characters whose meaning isn't
// known yet (a `#` at the start of a line, a lone `*`, an unclosed `[link`). nothing is
// ever rewritten, so it works in scrollback, in pipes and under a live prompt.
//
// supported: # headings, **bold**, *italic*, ~~strike~~, `inline code`, fenced code
// blocks (dim gutter), - * + bullets (incl. [ ] / [x] tasks), 1. numbered lists,
// > quotes, --- rules, [text](url) and <https://autolinks>. everything else is text.
// prose is word-wrapped to the width (with a hanging indent under bullets and quotes);
// the last, still-growing word of a line is held until it's complete. code isn't wrapped.
import { visibleWidth, type Style, type Theme } from './theme.ts'

type LineKind = 'p' | 'h1' | 'h2' | 'h3' | 'quote'

// a line prefix that could still turn into a block marker once more characters arrive
const UNDECIDED = /^[ \t]{0,12}(?:#{1,6}|`{1,2}|~{1,2}|(?:[-*_][ \t]*)+(?:\[[ xX]?\]?)?|\+|\d{1,9}[.)]?|>)?$/
const FENCE = /^( {0,3})(`{3,}|~{3,})[ \t]*([^\s`]*)/
const ESCAPABLE = '\\`*_{}[]()#+-.!~>|<'
const AUTOLINK_PREFIX = /^<(?:h(?:t(?:t(?:p(?:s)?)?)?)?|m(?:a(?:i(?:l(?:t(?:o)?)?)?)?)?)?(?::[^\s>]*)?$/i
const MAX_HOLD = 400

export class StreamingMarkdown {
  readonly #t: Theme
  readonly #width: number
  readonly #raw: boolean
  #buf = ''
  #lineStart = true
  #fence: { char: string; len: number } | null = null
  #kind: LineKind = 'p'
  #bold = false
  #italic = false
  #strike = false
  /** length of the backtick run that opened the current code span (0 = not in code) */
  #code = 0
  /** previous source character on this line ('' at line start) */
  #prev = ''
  /** output column on the current line, and what a wrapped line starts with */
  #col = 0
  #hang = ''
  #hangWidth = 0
  /** spaces wait for the next word, so a wrapped line doesn't end in them */
  #space = ''
  #spaceWidth = 0

  constructor(theme: Theme, opts: { width?: number } = {}) {
    this.#t = theme
    this.#width = Math.max(8, opts.width ?? 80)
    // no color means no way to show emphasis: leave the markdown as written
    this.#raw = !theme.color
  }

  /** feed a delta, get back what can be printed now */
  push(delta: string): string {
    const clean = delta.replace(/\r/g, '')
    if (this.#raw) return clean
    this.#buf += clean
    return this.#drain(false)
  }

  /** something else was printed and the cursor is at the start of a fresh line */
  resetColumn(): void {
    this.#col = 0
    this.#space = ''
    this.#spaceWidth = 0
  }

  /** the message is over: print whatever was held back and reset */
  end(): string {
    if (this.#raw) return ''
    const out = this.#drain(true)
    this.#buf = ''
    this.#fence = null
    this.#resetLine()
    return out
  }

  // ---------------------------------------------------------------- driver

  #drain(final: boolean): string {
    let out = ''
    while (this.#buf) {
      if (this.#lineStart) {
        const r = this.#fence ? this.#startCodeLine(final) : this.#startLine(final)
        if (r === null) break
        out += r
        continue
      }
      if (this.#fence) {
        const nl = this.#buf.indexOf('\n')
        const chunk = nl === -1 ? this.#buf : this.#buf.slice(0, nl)
        out += this.#t.paint(chunk.replace(/\t/g, '    '), { fg: 'code' })
        if (nl === -1) {
          this.#buf = ''
          break
        }
        out += '\n'
        this.#buf = this.#buf.slice(nl + 1)
        this.#lineStart = true
        continue
      }
      const before = this.#buf.length
      out += this.#inline(final)
      if (this.#buf.startsWith('\n')) {
        out += '\n'
        this.#buf = this.#buf.slice(1)
        this.#resetLine()
        continue
      }
      if (this.#buf.length === before) break // holding back a marker
    }
    return out
  }

  #resetLine(): void {
    this.#lineStart = true
    this.#kind = 'p'
    this.#bold = false
    this.#italic = false
    this.#strike = false
    this.#code = 0
    this.#prev = ''
    this.#col = 0
    this.#hang = ''
    this.#hangWidth = 0
    this.#space = ''
    this.#spaceWidth = 0
  }

  // ---------------------------------------------------------------- block level

  /** decide what kind of line this is. null = not enough characters yet */
  #startLine(final: boolean): string | null {
    const t = this.#t
    const nl = this.#buf.indexOf('\n')
    const line = nl === -1 ? this.#buf : this.#buf.slice(0, nl)
    const complete = nl !== -1 || final
    if (!complete && UNDECIDED.test(line)) return null
    const consumeLine = () => {
      this.#buf = this.#buf.slice(line.length + (nl === -1 ? 0 : 1))
      return nl === -1 ? '' : '\n'
    }

    const fence = FENCE.exec(line)
    if (fence && (fence[2][0] === '~' || !line.slice(fence[1].length + fence[2].length).includes('`'))) {
      if (!complete) return null
      this.#fence = { char: fence[2][0], len: fence[2].length }
      const lang = fence[3] ?? ''
      return t.dim(`╭─${lang ? ' ' + lang : ''}`) + consumeLine()
    }
    if (complete && /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(line)) {
      return t.dim('─'.repeat(Math.min(this.#width, 48))) + consumeLine()
    }

    this.#lineStart = false
    let m = /^ {0,3}(#{1,6})[ \t]+/.exec(line)
    if (m) {
      this.#kind = m[1].length === 1 ? 'h1' : m[1].length === 2 ? 'h2' : 'h3'
      this.#buf = this.#buf.slice(m[0].length)
      return ''
    }
    m = /^([ \t]*)([-*+])[ \t]+/.exec(line)
    if (m) {
      const indent = m[1].replace(/\t/g, '  ')
      const rest = line.slice(m[0].length)
      const task = /^\[([ xX])\][ \t]+/.exec(rest)
      if (!task && !complete && /^\[[ xX]?\]?$/.test(rest)) {
        this.#lineStart = true
        return null
      }
      this.#buf = this.#buf.slice(m[0].length + (task ? task[0].length : 0))
      this.#indent(' '.repeat(indent.length + 2))
      if (task) {
        const done = task[1] !== ' '
        return indent + (done ? t.accent('☑') : t.dim('☐')) + ' '
      }
      return indent + t.accent(indent.length >= 2 ? '◦' : '•') + ' '
    }
    m = /^([ \t]*)(\d{1,9})([.)])[ \t]+/.exec(line)
    if (m) {
      this.#buf = this.#buf.slice(m[0].length)
      const indent = m[1].replace(/\t/g, '  ')
      this.#indent(' '.repeat(indent.length + m[2].length + 2))
      return indent + t.accent(m[2] + m[3]) + ' '
    }
    m = /^ {0,3}>[ \t]?/.exec(line)
    if (m) {
      this.#kind = 'quote'
      this.#buf = this.#buf.slice(m[0].length)
      this.#indent(t.dim('▎ '), 2)
      return t.dim('▎ ')
    }
    return ''
  }

  /** at the start of a line inside a code fence: is it the closing fence? */
  #startCodeLine(final: boolean): string | null {
    const t = this.#t
    const f = this.#fence!
    const nl = this.#buf.indexOf('\n')
    const line = nl === -1 ? this.#buf : this.#buf.slice(0, nl)
    const complete = nl !== -1 || final
    const ch = f.char === '`' ? '`' : '~'
    const closing = new RegExp(`^ {0,3}${ch}{${f.len},}[ \\t]*$`)
    if (!complete && new RegExp(`^ {0,3}${ch}*$`).test(line)) return null
    if (complete && closing.test(line)) {
      this.#fence = null
      this.#buf = this.#buf.slice(line.length + (nl === -1 ? 0 : 1))
      return t.dim('╰─') + (nl === -1 ? '' : '\n')
    }
    this.#lineStart = false
    return t.dim('│ ')
  }

  /** the prefix just printed sets the column, and wrapped lines repeat it (as spaces or a gutter) */
  #indent(hang: string, width = visibleWidth(hang)): void {
    this.#hang = hang
    this.#hangWidth = width
    this.#col = width
  }

  get #max(): number {
    return this.#width - 1
  }

  /** emit styled text at the current column, breaking the line between words when it won't fit */
  #emit(text: string): string {
    let out = ''
    for (const tok of text.split(/(\s+)/)) {
      if (!tok) continue
      const w = visibleWidth(tok)
      if (/^\s/.test(tok)) {
        this.#space += this.#paint(tok)
        this.#spaceWidth += w
        continue
      }
      out += this.#place(this.#paint(tok), w)
    }
    return out
  }

  /**
   * put one word (or an already styled unit, like a link) at the current column, after the
   * spaces waiting before it. if it won't fit, it starts the next line instead (a word longer
   * than a whole line just runs on)
   */
  #place(styled: string, w = visibleWidth(styled)): string {
    let out = ''
    if (this.#col + this.#spaceWidth + w > this.#max && this.#col > this.#hangWidth) {
      out += '\n' + this.#hang
      this.#col = this.#hangWidth
    } else {
      out += this.#space
      this.#col += this.#spaceWidth
    }
    this.#space = ''
    this.#spaceWidth = 0
    this.#col += w
    return out + styled
  }

  // ---------------------------------------------------------------- inline

  #paint(text: string): string {
    const style: Style = {}
    if (this.#kind === 'h1' || this.#kind === 'h2') {
      style.fg = 'accent'
      style.bold = true
    } else if (this.#kind === 'h3') {
      style.bold = true
    } else if (this.#kind === 'quote') {
      style.fg = 'muted'
      style.italic = true
    }
    if (this.#bold) style.bold = true
    if (this.#italic) style.italic = true
    if (this.#strike) style.strike = true
    if (this.#code) style.fg = 'code'
    return this.#t.paint(text, style)
  }

  #link(text: string, url: string): string {
    const t = this.#t
    if (!url || text === url || text === url.replace(/^mailto:/, '')) return t.paint(text || url, { fg: 'link', underline: true })
    return this.#t.paint(text, { fg: 'link', underline: true, bold: this.#bold || undefined }) + t.dim(` (${url})`)
  }

  /** style the rest of the current line as far as we can. stops at '\n' or a held marker */
  #inline(final: boolean): string {
    const b = this.#buf
    let out = ''
    let run = ''
    let i = 0
    // where the run's trailing word began (buffer index + run index), so an unfinished
    // word at the end of the buffer can be handed back and wrapped whole later
    let wordAt = -1
    let wordRun = 0
    let runPrev = this.#prev
    const flush = () => {
      if (run) out += this.#emit(run)
      run = ''
      wordAt = -1
      runPrev = this.#prev
    }
    const take = (s: string) => {
      if (/\s/.test(s)) wordAt = -1
      else if (wordAt === -1) {
        wordAt = i
        wordRun = run.length
      }
      run += s
      this.#prev = s[s.length - 1]
    }
    const isSpace = (c: string) => c === '' || /\s/.test(c)

    while (i < b.length) {
      const c = b[i]
      if (c === '\n') break
      const left = b.length - i

      if (this.#code) {
        if (c === '`') {
          let j = i
          while (j < b.length && b[j] === '`') j++
          if (j === b.length && !final) break
          if (j - i === this.#code) {
            flush()
            this.#code = 0
            this.#prev = '`'
          } else take(b.slice(i, j))
          i = j
          continue
        }
        take(c)
        i++
        continue
      }

      if (c === '\\') {
        if (left < 2 && !final) break
        const n = b[i + 1] ?? ''
        if (n && n !== '\n' && ESCAPABLE.includes(n)) {
          take(n)
          i += 2
        } else {
          take(c)
          i++
        }
        continue
      }

      if (c === '`') {
        let j = i
        while (j < b.length && b[j] === '`') j++
        if (j === b.length && !final) break
        // only open a span if it closes on this line (or more text may still arrive)
        const runLen = j - i
        const restOfLine = b.slice(j).split('\n')[0]
        const closes = restOfLine.includes('`'.repeat(runLen))
        const mayClose = !final && !b.slice(j).includes('\n')
        if (closes || mayClose) {
          flush()
          this.#code = runLen
          this.#prev = '`'
        } else take(b.slice(i, j))
        i = j
        continue
      }

      // a trailing * or ~ might be the first half of ** / ~~
      if ((c === '*' || c === '~') && left < 2 && !final) break
      if ((c === '*' || c === '~') && b[i + 1] === c) {
        if (left < 3 && !final) break
        const after = b[i + 2] ?? ''
        const open = c === '*' ? this.#bold : this.#strike
        if (open && !isSpace(this.#prev)) {
          flush()
          if (c === '*') this.#bold = false
          else this.#strike = false
          this.#prev = c
          i += 2
          continue
        }
        if (!open && !isSpace(after)) {
          flush()
          if (c === '*') this.#bold = true
          else this.#strike = true
          this.#prev = c
          i += 2
          continue
        }
        take(c + c)
        i += 2
        continue
      }

      if (c === '*') {
        if (left < 2 && !final) break
        const next = b[i + 1] ?? ''
        if (this.#italic && !isSpace(this.#prev)) {
          flush()
          this.#italic = false
          this.#prev = '*'
          i++
          continue
        }
        if (!this.#italic && (this.#prev === '' || /[\s([{"'*_~-]/.test(this.#prev)) && /[\p{L}\p{N}`("'[]/u.test(next)) {
          flush()
          this.#italic = true
          this.#prev = '*'
          i++
          continue
        }
        take(c)
        i++
        continue
      }

      if (c === '[') {
        const s = b.slice(i)
        const m = /^\[([^\]\n]+)\]\(([^)\s]*)\)/.exec(s)
        if (m) {
          flush()
          out += this.#place(this.#link(m[1], m[2]))
          this.#prev = ')'
          i += m[0].length
          continue
        }
        if (!final && s.length < MAX_HOLD && /^\[[^\]\n]*(?:\](?:\([^)\s\n]*)?)?$/.test(s)) break
        take(c)
        i++
        continue
      }

      if (c === '<') {
        const s = b.slice(i)
        const m = /^<((?:https?|mailto):[^\s>]+)>/.exec(s)
        if (m) {
          flush()
          out += this.#place(this.#link(m[1], m[1]))
          this.#prev = '>'
          i += m[0].length
          continue
        }
        // could still become <https://...>; anything else (a tag, a comparison) prints right away
        if (!final && s.length < MAX_HOLD && AUTOLINK_PREFIX.test(s)) break
        take(c)
        i++
        continue
      }

      take(c)
      i++
    }
    if (!final && i === b.length && wordAt !== -1 && run.length - wordRun < this.#max) {
      // the buffer ends mid-word: keep that word for the next delta
      i = wordAt
      run = run.slice(0, wordRun)
      this.#prev = run ? run[run.length - 1] : runPrev
      const last = run
      run = ''
      if (last) out += this.#emit(last)
    } else flush()
    this.#buf = b.slice(i)
    return out
  }
}

/** render a complete markdown string in one go */
export function renderMarkdown(text: string, theme: Theme, opts: { width?: number } = {}): string {
  const md = new StreamingMarkdown(theme, opts)
  return md.push(text) + md.end()
}
