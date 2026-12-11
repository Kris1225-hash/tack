// hand-written ansi, zero deps. a dark-friendly palette (it nods to catppuccin mocha:
// soft violet accent, muted grays for chrome, green/red only for diffs and status).
// truecolor when the terminal says so, 256 colors otherwise, plain text for NO_COLOR,
// TERM=dumb and anything that isn't a tty.

export interface Style {
  fg?: Color
  bold?: boolean
  italic?: boolean
  underline?: boolean
  strike?: boolean
  faint?: boolean
}

export type Color = 'accent' | 'dim' | 'muted' | 'text' | 'green' | 'red' | 'yellow' | 'code' | 'link'

const PALETTE: Record<Color, { rgb: [number, number, number]; c256: number }> = {
  accent: { rgb: [203, 166, 247], c256: 183 }, // mauve, the soft violet
  dim: { rgb: [108, 112, 134], c256: 243 }, // overlay0: chrome, gutters, hints
  muted: { rgb: [147, 153, 178], c256: 246 }, // overlay2-ish: secondary text
  text: { rgb: [205, 214, 244], c256: 189 },
  green: { rgb: [166, 227, 161], c256: 151 },
  red: { rgb: [243, 139, 168], c256: 211 },
  yellow: { rgb: [249, 226, 175], c256: 223 },
  code: { rgb: [250, 179, 135], c256: 216 }, // peach
  link: { rgb: [137, 180, 250], c256: 111 },
}

export interface Theme {
  /** false = emit plain text only */
  readonly color: boolean
  readonly truecolor: boolean
  /** wrap text in a self-contained style (open codes + text + reset). identity when color is off */
  paint(text: string, style: Style): string
  accent(s: string): string
  dim(s: string): string
  muted(s: string): string
  bold(s: string): string
  italic(s: string): string
  green(s: string): string
  red(s: string): string
  yellow(s: string): string
  code(s: string): string
}

export interface ColorTarget {
  isTTY?: boolean
  getColorDepth?: (env?: Record<string, string | undefined>) => number
}

/** decide whether (and how richly) to color output going to `stream` */
export function detectColor(stream: ColorTarget, env: Record<string, string | undefined> = process.env): { color: boolean; truecolor: boolean } {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return { color: false, truecolor: false }
  const forced = env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== '0' && env.FORCE_COLOR !== 'false'
  if (!forced && (!stream.isTTY || env.TERM === 'dumb')) return { color: false, truecolor: false }
  const ct = (env.COLORTERM ?? '').toLowerCase()
  let depth = 8
  try {
    depth = stream.getColorDepth?.(env) ?? 8
  } catch {
    /* not a tty stream */
  }
  const truecolor = ct === 'truecolor' || ct === '24bit' || depth >= 24 || env.TERM_PROGRAM === 'iTerm.app' || /kitty|ghostty|wezterm/.test(env.TERM ?? '')
  return { color: true, truecolor }
}

export function makeTheme(stream: ColorTarget, env: Record<string, string | undefined> = process.env): Theme {
  const { color, truecolor } = detectColor(stream, env)
  return createTheme(color, truecolor)
}

export function createTheme(color: boolean, truecolor = true): Theme {
  const fg = (c: Color): string => {
    const p = PALETTE[c]
    return truecolor ? `38;2;${p.rgb[0]};${p.rgb[1]};${p.rgb[2]}` : `38;5;${p.c256}`
  }
  const paint = (text: string, style: Style): string => {
    if (!color || text === '') return text
    const codes: string[] = []
    if (style.bold) codes.push('1')
    if (style.faint) codes.push('2')
    if (style.italic) codes.push('3')
    if (style.underline) codes.push('4')
    if (style.strike) codes.push('9')
    if (style.fg) codes.push(fg(style.fg))
    if (!codes.length) return text
    return `\x1b[${codes.join(';')}m${text}\x1b[0m`
  }
  return {
    color,
    truecolor,
    paint,
    accent: (s) => paint(s, { fg: 'accent' }),
    dim: (s) => paint(s, { fg: 'dim' }),
    muted: (s) => paint(s, { fg: 'muted' }),
    bold: (s) => paint(s, { bold: true }),
    italic: (s) => paint(s, { italic: true }),
    green: (s) => paint(s, { fg: 'green' }),
    red: (s) => paint(s, { fg: 'red' }),
    yellow: (s) => paint(s, { fg: 'yellow' }),
    code: (s) => paint(s, { fg: 'code' }),
  }
}

/** a theme that never colors. handy for tests and pipes */
export const plainTheme: Theme = createTheme(false)

// ---------------------------------------------------------------- text measuring

// csi (incl. private modes), osc (bel or st terminated), and lone two-char escapes
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g

export function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, '')
}

/** terminal cell width of one code point (a small wcwidth: wide east asian + emoji = 2, combining = 0) */
export function charWidth(cp: number): number {
  if (cp === 0) return 0
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0
  if (
    (cp >= 0x300 && cp <= 0x36f) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  )
    return 0
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa000 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f680 && cp <= 0x1f6ff) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x1fa70 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  )
    return 2
  return 1
}

/** visible width of a string (ansi stripped, tabs counted as 4) */
export function visibleWidth(s: string): number {
  let w = 0
  for (const ch of stripAnsi(s)) {
    if (ch === '\t') w += 4
    else w += charWidth(ch.codePointAt(0)!)
  }
  return w
}

/** clip plain text to `width` cells, adding … when it had to cut */
export function truncate(s: string, width: number): string {
  if (width <= 0) return ''
  if (visibleWidth(s) <= width) return s
  let out = ''
  let w = 0
  for (const ch of s) {
    const cw = ch === '\t' ? 4 : charWidth(ch.codePointAt(0)!)
    if (w + cw > width - 1) break
    out += ch
    w += cw
  }
  return out + '…'
}

// ---------------------------------------------------------------- glyphs

export const GLYPH = {
  prompt: '›',
  tool: '●',
  ok: '✓',
  fail: '✗',
  think: '∴',
  server: '◌',
  pending: '○',
  active: '◐',
  done: '●',
  sent: '↳',
  bullet: '•',
  subBullet: '◦',
} as const
