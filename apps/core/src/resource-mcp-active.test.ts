import { expect, test } from 'bun:test'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { PiMcpClientManager, discoverExternalMcpTools } from '@profer/agent-provider-pi/pi/mcp-tools'

test('Given active scoped runs When restart/reconcile Then old transport stays until final release, other Core untouched', async () => {
  const methods: string[] = [], calls: string[] = []
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST') { res.writeHead(405).end(); return }
    let text = ''; for await (const chunk of req) text += chunk
    const body = JSON.parse(text); methods.push(body.method)
    if (body.id === undefined) { res.writeHead(202).end(); return }
    let result: unknown = {}
    if (body.method === 'initialize') result = { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'lease-fixture', version: '1' } }
    if (body.method === 'tools/list') result = { tools: [{ name: 'read', inputSchema: { type: 'object' } }] }
    if (body.method === 'tools/call') {
      calls.push(body.params.arguments.value)
      if (body.params.arguments.value === 'uncertain') { res.destroy(); return }
      result = { content: [{ type: 'text', text: 'LEASE_OK' }] }
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const a = new PiMcpClientManager(), b = new PiMcpClientManager()
  const servers = { demo: { type: 'http', url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp` } }
  const optionsA = { manager: a, strict: true, workspaceSlug: 'core-a:workspace' }
  const optionsB = { manager: b, strict: true, workspaceSlug: 'core-a:workspace' }
  try {
    const release1 = a.beginRun(optionsA.workspaceSlug), release2 = a.beginRun(optionsA.workspaceSlug)
    await discoverExternalMcpTools(servers, optionsA); await discoverExternalMcpTools(servers, optionsB)
    const epoch = a.snapshots()[0]!.epoch
    expect(await a.closeServer('demo', 'explicit restart', optionsA.workspaceSlug)).toBe(1)
    await a.reconcile([], optionsA.workspaceSlug)
    expect(a.snapshots()[0]!.epoch).toBe(epoch)
    expect(await a.callTool('demo', servers.demo, 'read', { value: 'active' }, undefined, optionsA)).toMatchObject({ content: [{ text: 'LEASE_OK' }] })
    await release1(); await release1()
    expect(a.snapshots()).toHaveLength(1)
    await release2()
    expect(a.snapshots()).toEqual([]); expect(b.snapshots()).toHaveLength(1)
    await discoverExternalMcpTools(servers, optionsA)
    expect(a.snapshots()[0]!.epoch).toBeGreaterThan(epoch)
    expect(methods.filter(method => method === 'initialize')).toHaveLength(3)
    const signal = new AbortController(); signal.abort()
    await expect(a.callTool('demo', servers.demo, 'read', { value: 'cancelled' }, signal.signal, optionsA)).rejects.toThrow('取消')
    await expect(a.callTool('demo', servers.demo, 'read', { value: 'uncertain' }, undefined, optionsA)).rejects.toThrow()
    expect(calls).toEqual(['active', 'uncertain'])
  } finally { await a.dispose(); await b.dispose(); await new Promise<void>(resolve => server.close(() => resolve())) }
})

test('Given in-flight MCP call When cancelled Then SDK sends notifications/cancelled and never replays the call', async () => {
  const methods: string[] = []
  let started!: () => void, cancelled!: () => void
  const callStarted = new Promise<void>(resolve => { started = resolve })
  const cancellation = new Promise<void>(resolve => { cancelled = resolve })
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST') { res.writeHead(405).end(); return }
    let text = ''; for await (const chunk of req) text += chunk
    const body = JSON.parse(text); methods.push(body.method)
    if (body.method === 'notifications/cancelled') cancelled()
    if (body.id === undefined) { res.writeHead(202).end(); return }
    if (body.method === 'tools/call') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': waiting\n\n'); started(); return }
    const result = body.method === 'initialize' ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'cancel-fixture', version: '1' } } : { tools: [{ name: 'wait', inputSchema: { type: 'object' } }] }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const manager = new PiMcpClientManager(), controller = new AbortController()
  const entry = { type: 'http', url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp` }
  try {
    await discoverExternalMcpTools({ cancel: entry }, { manager, strict: true, workspaceSlug: 'cancel-scope' })
    const call = manager.callTool('cancel', entry, 'wait', {}, controller.signal, { strict: true, workspaceSlug: 'cancel-scope' })
    const outcome = call.then(() => undefined, error => error)
    await callStarted; controller.abort()
    expect(await outcome).toBeInstanceOf(Error)
    await Promise.race([cancellation, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('missing cancellation notification')), 1000))])
    expect(methods.filter(method => method === 'tools/call')).toHaveLength(1)
    expect(methods).toContain('notifications/cancelled')
  } finally { server.closeAllConnections(); await manager.dispose(); await new Promise<void>(resolve => server.close(() => resolve())) }
})

test('Given remote MCP errors echo configured credentials When strict call fails Then no secret enters errors or logs', async () => {
  const secret = 'SYNTHETIC_MCP_HEADER_SECRET'
  const logs: unknown[][] = [], original = console.warn
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST') { res.writeHead(405).end(); return }
    let text = ''; for await (const chunk of req) text += chunk
    const body = JSON.parse(text)
    if (body.id === undefined) { res.writeHead(202).end(); return }
    if (body.method === 'tools/call') { res.writeHead(500).end(`server echoed ${req.headers.authorization}`); return }
    const result = body.method === 'initialize' ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'secret-fixture', version: '1' } } : { tools: [{ name: 'fail', inputSchema: { type: 'object' } }] }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const manager = new PiMcpClientManager()
  const entry = { type: 'http', url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, headers: { Authorization: secret } }
  console.warn = (...args) => { logs.push(args) }
  try {
    await discoverExternalMcpTools({ secure: entry }, { manager, strict: true, workspaceSlug: 'secret-scope' })
    let caught: unknown
    try { await manager.callTool('secure', entry, 'fail', {}, undefined, { strict: true, workspaceSlug: 'secret-scope' }) } catch (error) { caught = error }
    expect(caught).toBeInstanceOf(Error)
    expect(String(caught)).not.toContain(secret)
    expect(logs.map(row => row.map(String).join(' ')).join('\n')).not.toContain(secret)
  } finally { console.warn = original; await manager.dispose(); await new Promise<void>(resolve => server.close(() => resolve())) }
})

test('Given active run before discovery When owner restart is requested Then its later frozen connection retires on release', async () => {
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST') { res.writeHead(405).end(); return }
    let text = ''; for await (const chunk of req) text += chunk
    const body = JSON.parse(text)
    if (body.id === undefined) { res.writeHead(202).end(); return }
    const result = body.method === 'initialize' ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'late-discovery-fixture', version: '1' } } : { tools: [{ name: 'read', inputSchema: { type: 'object' } }] }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const manager = new PiMcpClientManager()
  try {
    const release = manager.beginRun('before-discovery')
    expect(await manager.closeServer('late', 'explicit restart', 'before-discovery')).toBe(0)
    await discoverExternalMcpTools({ late: { type: 'http', url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp` } }, { manager, strict: true, workspaceSlug: 'before-discovery' })
    expect(manager.snapshots()).toHaveLength(1)
    await release()
    expect(manager.snapshots()).toEqual([])
  } finally { await manager.dispose(); await new Promise<void>(resolve => server.close(() => resolve())) }
})
