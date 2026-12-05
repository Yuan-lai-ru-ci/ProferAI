// Windows kill(SIGTERM) terminates without running handlers; drive the same handler via a private fixture pipe.
process.stdin.setEncoding('utf8')
let command = ''
process.stdin.on('data', chunk => { command += chunk })
process.stdin.once('end', () => { if (command === 'shutdown\n') process.emit('SIGTERM', 'SIGTERM') })
export {}
