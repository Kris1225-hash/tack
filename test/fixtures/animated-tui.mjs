// an always-animating tui for testing `term`: a spinner redraws every 50ms (it never
// settles), space adds a flick, the count is drawn in red, q quits with status 3
const frames = ['|', '/', '-', '\\']
let i = 0
let flicks = 0
const draw = () => {
  process.stdout.write('\x1b[H\x1b[2J')
  process.stdout.write(`spinner ${frames[i++ % 4]}\r\n`)
  process.stdout.write(`flicks \x1b[31m${flicks}\x1b[0m\r\n`)
}
process.stdin.setRawMode(true)
process.stdin.resume()
setInterval(draw, 50)
process.stdin.on('data', (b) => {
  for (const ch of b.toString()) {
    if (ch === 'q') process.exit(3)
    if (ch === ' ') flicks++
  }
})
