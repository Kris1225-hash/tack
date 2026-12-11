// a tiny tui for testing `term`: a menu with a reverse-video selection, arrow keys move it,
// enter picks, q quits with status 7
const items = ['apples', 'bananas', 'cherries']
let sel = 0
const draw = () => {
  process.stdout.write('\x1b[2J\x1b[H')
  process.stdout.write('pick a fruit (q quits)\r\n')
  items.forEach((it, i) => process.stdout.write((i === sel ? `\x1b[7m> ${it}\x1b[0m` : `  ${it}`) + '\r\n'))
}
process.stdin.setRawMode(true)
process.stdin.resume()
draw()
process.stdin.on('data', (b) => {
  const k = b.toString()
  if (k === 'q') process.exit(7)
  if (k === '\x1b[B') sel = Math.min(items.length - 1, sel + 1)
  if (k === '\x1b[A') sel = Math.max(0, sel - 1)
  if (k === '\r') {
    process.stdout.write(`\r\nyou picked ${items[sel]}\r\n`)
    return
  }
  draw()
})
