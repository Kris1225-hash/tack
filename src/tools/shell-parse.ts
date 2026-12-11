// a small, lenient bash tokenizer for permission classification (src/shellclass.ts).
// it does not try to be a full shell grammar: it splits a command string into simple
// commands (on ; && || | |& & newlines and parens), removes quotes, notes which words
// contain expansions, collects redirections, heredoc bodies and the bodies of command /
// process substitutions so the classifier can look inside them.

export interface Word {
  /** text after quote removal. expansions ($X, ${X}, $(..)) are kept as written */
  text: string
  /** contains a parameter expansion or substitution whose value isn't known statically */
  dynamic: boolean
  /** any part of the word was quoted (so `{`, `if` etc. are not keywords) */
  quoted: boolean
  /** the source slice, for showing in reasons */
  raw: string
  /** has an unquoted glob pattern (`*`, `?`, `[..]`), so bash may replace it with matching file names */
  glob?: boolean
}

export interface Redirect {
  /** '>', '>>', '>|', '&>', '&>>', '<', '<<', '<<<', ... */
  op: string
  /** the file operand for file redirections; undefined for fd dups like 2>&1 */
  target?: Word
}

export interface SimpleCommand {
  words: Word[]
  redirects: Redirect[]
  /** the operator that came before this command ('' for the first) */
  sepBefore: string
  /** text fed on stdin by a heredoc or here-string, when literal */
  stdinText?: string
}

export interface ParseResult {
  commands: SimpleCommand[]
  /** bodies of $(..), `..`, <(..), >(..) found anywhere, to classify recursively */
  substitutions: string[]
  /** set when the string isn't well-formed (unterminated quote, unbalanced paren); parsing still returns its best effort */
  error?: string
}

const NAME_START = /[A-Za-z_]/
const NAME_CHAR = /[A-Za-z0-9_]/
const SPECIAL_PARAM = /[?#@*!$\-0-9]/

/** index just past the `)` matching the `(` at s[open], skipping quotes; -1 if unbalanced */
export function matchParen(s: string, open: number): number {
  let depth = 0
  for (let i = open; i < s.length; i++) {
    const c = s[i]
    if (c === '\\') {
      i++
      continue
    }
    if (c === "'") {
      const j = s.indexOf("'", i + 1)
      if (j < 0) return -1
      i = j
      continue
    }
    if (c === '"') {
      const j = skipDouble(s, i + 1)
      if (j < 0) return -1
      i = j
      continue
    }
    if (c === '`') {
      const j = skipBacktick(s, i + 1)
      if (j < 0) return -1
      i = j
      continue
    }
    if (c === '(') depth++
    else if (c === ')') {
      depth--
      if (depth === 0) return i + 1
    }
  }
  return -1
}

/** index of the closing `"` for a double-quoted string starting at i (just after the opening quote) */
function skipDouble(s: string, i: number): number {
  for (; i < s.length; i++) {
    const c = s[i]
    if (c === '\\') i++
    else if (c === '"') return i
    else if (c === '$' && s[i + 1] === '(') {
      const j = matchParen(s, i + 1)
      if (j < 0) return -1
      i = j - 1
    } else if (c === '`') {
      const j = skipBacktick(s, i + 1)
      if (j < 0) return -1
      i = j
    }
  }
  return -1
}

function skipBacktick(s: string, i: number): number {
  for (; i < s.length; i++) {
    if (s[i] === '\\') i++
    else if (s[i] === '`') return i
  }
  return -1
}

function matchBrace(s: string, open: number): number {
  let depth = 0
  for (let i = open; i < s.length; i++) {
    const c = s[i]
    if (c === '\\') i++
    else if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth === 0) return i + 1
    }
  }
  return -1
}

export function parseShell(src: string): ParseResult {
  const commands: SimpleCommand[] = []
  const substitutions: string[] = []
  let error: string | undefined
  const fail = (msg: string) => {
    error ??= msg
  }

  let cur: SimpleCommand = { words: [], redirects: [], sepBefore: '' }
  let buf = ''
  let inWord = false
  let dynamic = false
  let quoted = false
  /** an unquoted `{` / glob character went into the current word */
  let braceCand = false
  let globCand = false
  let wordStart = 0
  let pendingRedirect: string | null = null
  const heredocs: Array<{ delim: string; strip: boolean; cmd: SimpleCommand }> = []

  const startWord = (i: number) => {
    if (!inWord) {
      inWord = true
      wordStart = i
    }
  }
  const endWord = (i: number) => {
    if (!inWord) return
    const word: Word = { text: buf, dynamic, quoted, raw: src.slice(wordStart, i) }
    if (globCand && /[*?]|\[[^\]]+\]/.test(buf)) word.glob = true
    const expanded = braceCand && pendingRedirect === null ? braceExpand(word) : [word]
    buf = ''
    inWord = false
    dynamic = false
    quoted = false
    braceCand = false
    globCand = false
    if (pendingRedirect !== null) {
      const op = pendingRedirect
      pendingRedirect = null
      if (op === '<<' || op === '<<-') {
        heredocs.push({ delim: word.text, strip: op === '<<-', cmd: cur })
        cur.redirects.push({ op })
      } else if (op === '<<<') {
        cur.redirects.push({ op })
        if (!word.dynamic) cur.stdinText = word.text
      } else if ((op === '>&' || op === '<&') && /^(\d+|-)$/.test(word.text)) {
        cur.redirects.push({ op }) // fd dup / close: no file
      } else {
        cur.redirects.push({ op, target: word })
      }
      return
    }
    cur.words.push(...expanded)
  }
  const endCommand = (sep: string) => {
    if (pendingRedirect !== null) {
      fail(`a redirection (${pendingRedirect}) has no target`)
      pendingRedirect = null
    }
    if (cur.words.length || cur.redirects.length) commands.push(cur)
    cur = { words: [], redirects: [], sepBefore: sep }
  }
  /** consume heredoc bodies after a newline at index i (s[i] === '\n'); returns the new index */
  const readHeredocs = (i: number): number => {
    let pos = i + 1
    for (const h of heredocs.splice(0)) {
      const lines: string[] = []
      let found = false
      while (pos <= src.length) {
        const nl = src.indexOf('\n', pos)
        const end = nl < 0 ? src.length : nl
        const line = src.slice(pos, end)
        pos = end + 1
        const cmp = h.strip ? line.replace(/^\t+/, '') : line
        if (cmp === h.delim) {
          found = true
          break
        }
        lines.push(line)
        if (nl < 0) break
      }
      if (!found) fail(`heredoc ${h.delim} is never closed`)
      h.cmd.stdinText = lines.join('\n')
    }
    return pos - 1 // the loop's i++ lands on the char after the body
  }

  for (let i = 0; i < src.length; i++) {
    const c = src[i]
    if (c === '\\') {
      if (src[i + 1] === '\n') {
        i++
        continue
      }
      startWord(i)
      if (i + 1 < src.length) buf += src[++i]
      continue
    }
    if (c === ' ' || c === '\t') {
      endWord(i)
      continue
    }
    if (c === '\n') {
      endWord(i)
      endCommand(';')
      if (heredocs.length) i = readHeredocs(i)
      continue
    }
    if (c === '#' && !inWord) {
      const nl = src.indexOf('\n', i)
      if (nl < 0) break
      i = nl - 1
      continue
    }
    if (c === "'") {
      startWord(i)
      quoted = true
      const j = src.indexOf("'", i + 1)
      if (j < 0) {
        fail('unterminated single quote')
        buf += src.slice(i + 1)
        i = src.length
        continue
      }
      buf += src.slice(i + 1, j)
      i = j
      continue
    }
    if (c === '"') {
      startWord(i)
      quoted = true
      let j = i + 1
      for (; j < src.length && src[j] !== '"'; j++) {
        const d = src[j]
        if (d === '\\' && j + 1 < src.length) {
          const n = src[j + 1]
          if (n === '\n') {
            j++
            continue
          }
          buf += '$`"\\'.includes(n) ? n : d + n
          j++
        } else if (d === '$') {
          j = readDollar(j) - 1
        } else if (d === '`') {
          j = readBacktick(j) - 1
        } else buf += d
      }
      if (j >= src.length) fail('unterminated double quote')
      i = j
      continue
    }
    if (c === '$') {
      startWord(i)
      i = readDollar(i) - 1
      continue
    }
    if (c === '`') {
      startWord(i)
      i = readBacktick(i) - 1
      continue
    }
    if ((c === '<' || c === '>') && src[i + 1] === '(') {
      // process substitution
      startWord(i)
      const end = matchParen(src, i + 1)
      if (end < 0) {
        fail('unbalanced parenthesis')
        substitutions.push(src.slice(i + 2))
        i = src.length
        continue
      }
      substitutions.push(src.slice(i + 2, end - 1))
      buf += src.slice(i, end)
      dynamic = true
      i = end - 1
      continue
    }
    if (c === '>' || c === '<') {
      // an all-digit word right before the operator is an fd number, not an argument
      if (inWord && /^\d+$/.test(buf) && !quoted && !dynamic) {
        buf = ''
        inWord = false
      } else endWord(i)
      let op = c
      const rest = src.slice(i + 1, i + 3)
      if (c === '>') {
        if (rest[0] === '>') op = '>>'
        else if (rest[0] === '|') op = '>|'
        else if (rest[0] === '&') op = '>&'
      } else {
        if (rest === '<-') op = '<<-'
        else if (rest[0] === '<' && rest[1] === '<') op = '<<<'
        else if (rest[0] === '<') op = '<<'
        else if (rest[0] === '&') op = '<&'
        else if (rest[0] === '>') op = '<>'
      }
      i += op.length - 1
      pendingRedirect = op
      continue
    }
    if (c === '&') {
      endWord(i)
      if (src[i + 1] === '&') {
        endCommand('&&')
        i++
      } else if (src[i + 1] === '>') {
        const op = src[i + 2] === '>' ? '&>>' : '&>'
        i += op.length - 1
        pendingRedirect = op
      } else endCommand('&')
      continue
    }
    if (c === '|') {
      endWord(i)
      if (src[i + 1] === '|') {
        endCommand('||')
        i++
      } else if (src[i + 1] === '&') {
        endCommand('|')
        i++
      } else endCommand('|')
      continue
    }
    if (c === ';') {
      endWord(i)
      endCommand(';')
      if (src[i + 1] === ';') i++
      continue
    }
    if (c === '(' || c === ')') {
      endWord(i)
      endCommand(';')
      continue
    }
    startWord(i)
    if (c === '{') braceCand = true
    else if (c === '*' || c === '?' || c === '[') globCand = true
    buf += c
  }
  endWord(src.length)
  endCommand(';')
  if (heredocs.length) {
    for (const h of heredocs) h.cmd.stdinText = ''
    fail('heredoc is never closed')
  }
  return { commands, substitutions, error }

  // ---- expansions (closures over the state above)

  /** handles `$...` at src[i] (top level or inside double quotes); returns the index after it */
  function readDollar(i: number): number {
    const n = src[i + 1]
    if (n === '(' && src[i + 2] === '(') {
      const end = matchParen(src, i + 1)
      if (end < 0) {
        fail('unbalanced parenthesis')
        return src.length
      }
      buf += src.slice(i, end)
      dynamic = true
      return end
    }
    if (n === '(') {
      const end = matchParen(src, i + 1)
      if (end < 0) {
        fail('unbalanced parenthesis')
        substitutions.push(src.slice(i + 2))
        return src.length
      }
      substitutions.push(src.slice(i + 2, end - 1))
      buf += src.slice(i, end)
      dynamic = true
      return end
    }
    if (n === '{') {
      const end = matchBrace(src, i + 1)
      if (end < 0) {
        fail('unbalanced ${')
        return src.length
      }
      buf += src.slice(i, end)
      dynamic = true
      return end
    }
    if (n === "'") {
      // ANSI-C quoting: $'...'. decode every escape bash does, so `$'\x67it' push` reads as `git push`
      quoted = true
      let j = i + 2
      for (; j < src.length && src[j] !== "'"; j++) {
        if (src[j] === '\\' && j + 1 < src.length) {
          const [text, used] = ansiEscape(src, j + 1)
          buf += text
          j += used
        } else buf += src[j]
      }
      if (j >= src.length) fail("unterminated $'")
      return j + 1
    }
    if (n !== undefined && NAME_START.test(n)) {
      let j = i + 1
      while (j < src.length && NAME_CHAR.test(src[j])) j++
      buf += src.slice(i, j)
      dynamic = true
      return j
    }
    if (n !== undefined && SPECIAL_PARAM.test(n)) {
      buf += src.slice(i, i + 2)
      dynamic = true
      return i + 2
    }
    buf += '$'
    return i + 1
  }

  function readBacktick(i: number): number {
    const end = skipBacktick(src, i + 1)
    if (end < 0) {
      fail('unterminated backtick')
      substitutions.push(src.slice(i + 1))
      return src.length
    }
    substitutions.push(src.slice(i + 1, end).replace(/\\([`$\\])/g, '$1'))
    buf += src.slice(i, end + 1)
    dynamic = true
    return end + 1
  }
}

/** decode one backslash escape inside $'...' (src[at] is the char after the backslash); returns [text, extra chars consumed] */
function ansiEscape(src: string, at: number): [string, number] {
  const e = src[at]
  const simple: Record<string, string> = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', v: '\v' }
  if (simple[e] !== undefined) return [simple[e], 1]
  const hex = (max: number) => {
    const m = new RegExp(`^[0-9a-fA-F]{1,${max}}`).exec(src.slice(at + 1, at + 1 + max))
    return m ? m[0] : ''
  }
  if (e === 'x') {
    const h = hex(2)
    return h ? [String.fromCharCode(parseInt(h, 16)), 1 + h.length] : ['\\x', 1]
  }
  if (e === 'u' || e === 'U') {
    const h = hex(e === 'u' ? 4 : 8)
    const cp = h ? parseInt(h, 16) : NaN
    return h && cp <= 0x10ffff ? [String.fromCodePoint(cp), 1 + h.length] : ['\\' + e, 1]
  }
  if (/[0-7]/.test(e)) {
    const m = /^[0-7]{1,3}/.exec(src.slice(at, at + 3))![0]
    return [String.fromCharCode(parseInt(m, 8) & 0xff), m.length]
  }
  if (e === 'c' && at + 1 < src.length) return [String.fromCharCode(src.charCodeAt(at + 1) & 0x1f), 2]
  return [e, 1]
}

/** index of the `}` closing the `{` at s[open], or -1 */
function closeBrace(s: string, open: number): number {
  let depth = 0
  for (let i = open; i < s.length; i++) {
    if (s[i] === '\\') i++
    else if (s[i] === '{') depth++
    else if (s[i] === '}' && --depth === 0) return i
  }
  return -1
}

/** split a brace body on its top-level commas */
function braceParts(body: string): string[] {
  const parts: string[] = []
  let depth = 0
  let cur = ''
  for (let i = 0; i < body.length; i++) {
    const c = body[i]
    if (c === '\\') {
      cur += c + (body[i + 1] ?? '')
      i++
      continue
    }
    if (c === '{') depth++
    else if (c === '}') depth--
    if (c === ',' && depth === 0) {
      parts.push(cur)
      cur = ''
    } else cur += c
  }
  parts.push(cur)
  return parts
}

/** bash brace expansion of one string: `{git,push}` -> [git, push], `a{1..3}` -> [a1, a2, a3]. null when there is none */
function braceStrings(text: string, budget: { left: number }): string[] | null {
  for (let i = text.indexOf('{'); i >= 0; i = text.indexOf('{', i + 1)) {
    if (i > 0 && text[i - 1] === '$') continue // ${var}
    const end = closeBrace(text, i)
    if (end < 0) return null
    const body = text.slice(i + 1, end)
    let alts: string[] | null = null
    const parts = braceParts(body)
    if (parts.length > 1) alts = parts
    else {
      const m = /^(-?\d+|[A-Za-z])\.\.(-?\d+|[A-Za-z])(?:\.\.(-?\d+))?$/.exec(body)
      if (m) {
        const num = /\d/.test(m[1])
        const a = num ? Number(m[1]) : m[1].charCodeAt(0)
        const b = num ? Number(m[2]) : m[2].charCodeAt(0)
        const step = Math.max(1, Math.abs(Number(m[3] ?? 1)))
        alts = []
        for (let k = a; a <= b ? k <= b : k >= b; k += a <= b ? step : -step) {
          alts.push(num ? String(k) : String.fromCharCode(k))
          if (alts.length > budget.left) return null
        }
      }
    }
    if (!alts) continue
    const pre = text.slice(0, i)
    const post = text.slice(end + 1)
    const out: string[] = []
    for (const alt of alts) {
      for (const s of braceStrings(pre + alt + post, budget) ?? [pre + alt + post]) {
        if (--budget.left < 0) return null
        out.push(s)
      }
    }
    return out
  }
  return null
}

/** expand an unquoted brace pattern in a word into the words bash would see */
function braceExpand(w: Word): Word[] {
  const budget = { left: 256 }
  const texts = braceStrings(w.text, budget)
  if (texts === null) return budget.left < 0 ? [{ ...w, dynamic: true }] : [w]
  return texts.map((text) => ({ ...w, text }))
}
