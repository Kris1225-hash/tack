// the system clipboard: text out (/copy) and images in (ctrl+v). macOS first, wayland/x11 after.
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, statSync, unlinkSync, existsSync } from 'node:fs'
import { join } from 'node:path'

function has(cmd: string): boolean {
  return spawnSync('which', [cmd], { stdio: 'ignore' }).status === 0
}

/** copy text to the clipboard; returns an error message, or null on success */
export function copyText(text: string): string | null {
  const tries: Array<[string, string[]]> =
    process.platform === 'darwin' ? [['pbcopy', []]] : [['wl-copy', []], ['xclip', ['-selection', 'clipboard']], ['xsel', ['--clipboard', '--input']]]
  for (const [cmd, args] of tries) {
    if (!has(cmd)) continue
    const r = spawnSync(cmd, args, { input: text, stdio: ['pipe', 'ignore', 'pipe'], timeout: 5000 })
    if (r.status === 0) return null
  }
  return process.platform === 'darwin' ? "pbcopy didn't work" : 'no clipboard tool found (install wl-clipboard or xclip)'
}

/** the fenced code blocks of a markdown answer, in order */
export function codeBlocks(text: string): string[] {
  const out: string[] = []
  const re = /^ {0,3}(```+|~~~+)[^\n]*\n([\s\S]*?)^ {0,3}\1[ \t]*$/gm
  for (let m = re.exec(text); m; m = re.exec(text)) out.push(m[2].replace(/\n$/, ''))
  return out
}

const API_IMAGE_LIMIT = 3.75 * 1024 * 1024 // raw bytes that stay under the api's 5MB base64 cap

/**
 * save the clipboard's image to `dir`; returns the file path, or an error message prefixed
 * with "!" when there's no image (or no way to read one)
 */
export function clipboardImage(dir: string): string {
  mkdirSync(dir, { recursive: true })
  const png = join(dir, `paste-${Date.now()}.png`)
  try {
    if (process.platform === 'darwin') {
      // «class PNGf» is what screenshots (cmd-ctrl-shift-4) and copied images put on the clipboard
      execFileSync('osascript', [
        '-e', `set f to open for access (POSIX file "${png}") with write permission`,
        '-e', 'try',
        '-e', 'write (the clipboard as «class PNGf») to f',
        '-e', 'on error e',
        '-e', 'close access f',
        '-e', 'error e',
        '-e', 'end try',
        '-e', 'close access f',
      ], { stdio: ['ignore', 'ignore', 'pipe'], timeout: 5000 })
    } else if (has('wl-paste')) {
      execFileSync('sh', ['-c', `wl-paste --type image/png > "${png}"`], { timeout: 5000 })
    } else if (has('xclip')) {
      execFileSync('sh', ['-c', `xclip -selection clipboard -t image/png -o > "${png}"`], { timeout: 5000 })
    } else return '!no clipboard tool found (install wl-clipboard or xclip)'
  } catch {
    if (existsSync(png)) unlinkSync(png)
    return '!no image on the clipboard'
  }
  if (!existsSync(png) || statSync(png).size === 0) {
    if (existsSync(png)) unlinkSync(png)
    return '!no image on the clipboard'
  }
  // retina screenshots are often too big for the api: shrink to a jpeg on macOS
  if (statSync(png).size > API_IMAGE_LIMIT && process.platform === 'darwin') {
    const jpg = png.replace(/\.png$/, '.jpg')
    try {
      execFileSync('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '80', '-Z', '2400', png, '--out', jpg], { stdio: 'ignore', timeout: 15000 })
      unlinkSync(png)
      return jpg
    } catch {
      /* fall through with the png; the send will say if it's too big */
    }
  }
  return png
}
