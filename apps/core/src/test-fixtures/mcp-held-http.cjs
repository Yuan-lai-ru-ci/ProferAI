const { createServer } = require('node:http')
const stage = process.argv[2]
let release
const gate = new Promise(resolve => { release = resolve })
let held = false
const server = createServer(async (req, res) => {
  if (stage === 'sse') {
    res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': pending\n\n');
    res.once('close', () => process.send('closed')); process.send('entered'); return
  }
  if (req.method !== 'POST') { res.writeHead(405).end(); return }
  let text = ''; for await (const chunk of req) text += chunk
  const body = JSON.parse(text); process.send({ method: body.method })
  if (body.method === stage && body.id === undefined && !held) {
    held = true
    res.once('close', () => process.send('closed'))
    process.send('entered'); await gate
    if (!res.destroyed) res.writeHead(202).end()
    return
  }
  if (body.id === undefined) { res.writeHead(202).end(); return }
  const result = body.method === 'initialize' ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'preparation-cancel', version: '1' } } : body.method === 'tools/call' ? { content: [{ type: 'text', text: 'EXECUTION_SIGNAL_OK' }] } : { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] }
  if (body.method === stage && !held) {
    held = true
    res.once('close', () => process.send('closed'))
    res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': pending\n\n')
    process.send('entered'); await gate
    if (!res.destroyed) res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result })}\n\n`)
  } else res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }))
})
server.listen(0, '127.0.0.1', () => process.send({ port: server.address().port }))
process.on('message', message => { if (message === 'release') release(); else if (message === 'flush') process.send('flushed') })
process.on('disconnect', () => { release(); server.closeAllConnections(); server.close() })
