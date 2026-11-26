import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { CHAT_IPC_CHANNELS as C } from '@profer/shared'
import { createCoreAgentRuntime } from './runtime'
import { closeCoreServer, createCoreServer, listenCoreServer } from './server'

test('Core domain returns actual archived counts and paired callers cannot invoke owner operations', async () => {
  const root = mkdtempSync(join(tmpdir(), 'core-domain-http-'))
  const runtime = createCoreAgentRuntime({ configDir: root, workspaceRoot: join(root, 'workspaces'), host: '127.0.0.1', port: 0, mockAgent: true })
  const server = createCoreServer({ runtime, version: 'test', apiKey: 'owner-test', authorizeRequest: request => request.headers.authorization === 'Bearer paired-test' })
  await listenCoreServer(server, '127.0.0.1', 0)
  try {
    const session = runtime.sessions.create({ title: 'Archive', workspaceId: runtime.workspaces.createManaged('fixture').id })
    runtime.sessions.updateMeta(session.id, { archived: true })
    const chat = await runtime.chat.operation(C.CREATE_CONVERSATION, ['Archive']) as { id: string }
    await runtime.chat.operation(C.TOGGLE_ARCHIVE, [chat.id])
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const request = (operation: string, args: unknown[] = [], token = 'paired-test') => fetch(`${base}/domain/operations`, { method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ operation, args }) })
    expect((await request('archivedCounts', [], 'wrong')).status).toBe(401)
    const denied = await request('storageCompactionApply')
    expect(denied.status).toBe(403)
    expect(await denied.json()).toMatchObject({ code: 'FORBIDDEN_DOMAIN_OPERATION' })
    const counts = await request('archivedCounts')
    expect(counts.status).toBe(200)
    expect(await counts.json()).toEqual({ result: { agentSessions: 1, conversations: 1 } })
    const navigation = await request('sessionNavigation', [session.id])
    expect(navigation.status).toBe(200)
    expect(await navigation.json()).toMatchObject({ result: { total: 0 } })
  } finally {
    await closeCoreServer(server)
    await runtime.shutdown()
    rmSync(root, { recursive: true, force: true })
  }
})
