import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { SDKMessage } from '@profer/shared'
import { readSessionBlobRefs } from '@profer/shared'
import { createSessionStorePaths, sessionMessagesPath } from '@profer/session-store'
import { blobPath } from '../../../packages/session-store/src/blob-store'
import { createCoreAgentRuntime } from './runtime'
import { createCoreNativeSessionPorts } from './native-session-store'
import { nativeSessionRevision } from './native-session-service'
import { createCoreAgentPayloadHost } from './core-agent-payload-host'
import { registerSessionStorageLayout, unregisterSessionStorageLayout } from '../../../packages/session-store/src/session-layout'

test('托管会话的权威消息路径独立于同 ID 的进程级项目布局', async () => {
  const root = await mkdtemp(join(tmpdir(), 'core-payload-owner-'))
  const id = randomUUID()
  try {
    const host = createCoreAgentPayloadHost({
      configDir: root,
      sessions: { getMetaReadOnly: () => ({ id, title: 'fixture', createdAt: 1, updatedAt: 1, storageLayout: 'managed' }) },
      workspaces: { list: () => [] },
    })
    registerSessionStorageLayout(id, { kind: 'project', dataDir: join(root, 'other-project') })
    expect(host.messagePath(id)).toBe(join(createSessionStorePaths(root).sessionsDir, `${id}.jsonl`))
  } finally {
    unregisterSessionStorageLayout(id)
    await rm(root, { recursive: true, force: true })
  }
})

// 此处验证真实 Core writer，不以 codec helper 通过代替宿主接入。
for (const writer of ['append', 'native-commit'] as const) {
  test(`Core ${writer}: 大消息必须无损外部化而非超预算直接落盘`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'core-payload-writer-'))
    const config = { configDir: root, workspaceRoot: join(root, 'workspaces'), host: '127.0.0.1', port: 0, mockAgent: true }
    const runtime = createCoreAgentRuntime(config)
    const original = `${'完整原文😀'.repeat(70_000)}__CORE_WRITER_FINAL_MARKER__`
    const message: SDKMessage = { type: 'user', uuid: 'payload-user', message: { role: 'user', content: original } }
    try {
      const workspace = runtime.workspaces.createManaged('payload writer')
      const session = runtime.sessions.create({ workspaceId: workspace.id, title: 'payload writer', runtime: 'pi' })
      if (writer === 'append') runtime.sessions.appendMessages(session.id, [message])
      else {
        const ports = createCoreNativeSessionPorts({ config, sessions: runtime.sessions, workspaces: runtime.workspaces, busy: () => false })
        ports.commit(session.id, nativeSessionRevision(ports.read(session.id)), [message], {})
      }
      const file = sessionMessagesPath(createSessionStorePaths(root), session.id)
      const lines = (await readFile(file, 'utf8')).trimEnd().split('\n')
      expect(lines).toHaveLength(1)
      expect(lines.every(line => Buffer.byteLength(line, 'utf8') <= 256 * 1024)).toBe(true)
      const stored: unknown = JSON.parse(lines[0]!)
      expect(stored).toMatchObject({ type: 'user', uuid: 'payload-user' })
      const refs = readSessionBlobRefs(stored)
      expect(refs).toHaveLength(1)
      expect(refs[0]).toMatchObject({ path: 'message.content', chars: original.length, bytes: Buffer.byteLength(original, 'utf8') })
      expect(refs[0]!.hash).toBe(`sha256:${createHash('sha256').update(original, 'utf8').digest('hex')}`)
      const object = await readFile(blobPath(createSessionStorePaths(root), refs[0]!.hash))
      expect(object.equals(Buffer.from(original, 'utf8'))).toBe(true)
      // 外部化不能原地改写 provider/调用方仍持有的对象。
      expect(message).toMatchObject({ message: { content: original } })
    } finally { await runtime.shutdown(); await rm(root, { recursive: true, force: true }) }
  })
}

for (const mode of ['managed', 'project'] as const) {
  test(`Core startup reconciles a failed append pin after native WAL replay (${mode})`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'core-wal-pin-'))
    const config = { configDir: root, workspaceRoot: join(root, 'workspaces'), host: '127.0.0.1', port: 0, mockAgent: true }
    let runtime = createCoreAgentRuntime(config)
    try {
      const project = join(root, 'project')
      await mkdir(project)
      const workspace = mode === 'managed' ? runtime.workspaces.createManaged('fixture') : runtime.workspaces.bindProject({ rootPath: project }).workspace
      const meta = runtime.sessions.create({ workspaceId: workspace.id, title: 'fixture', runtime: 'pi' })
      const text = '待恢复的数据'.repeat(70_000)
      const message: SDKMessage = { type: 'user', uuid: 'original', message: { role: 'user', content: text } }
      const hash = `sha256:${createHash('sha256').update(text).digest('hex')}`
      const paths = createSessionStorePaths(root)
      const object = blobPath(mode === 'managed' ? paths : { blobsDir: join(workspace.rootPath!, '.profer', 'blobs') }, hash)
      const ledger = join(root, 'retention', 'retention-pins.json')
      await mkdir(dirname(object), { recursive: true })
      await writeFile(object, 'incomplete object')
      expect(() => runtime.sessions.appendMessages(meta.id, [message])).toThrow('BLOB_CORRUPT')
      expect(JSON.parse(await readFile(ledger, 'utf8')).pins).toMatchObject([{ owner: { id: meta.id }, state: 'pending', objects: [{ path: object }] }])
      expect(runtime.sessions.readMessages(meta.id)).toEqual([])
      await runtime.shutdown()
      const file = mode === 'managed' ? join(paths.sessionsDir, `${meta.id}.jsonl`) : join(project, '.profer', 'sessions', meta.id, 'messages.jsonl')
      // A matching hash with inconsistent lengths cannot authorize retirement.
      await writeFile(object, text)
      await writeFile(file, JSON.stringify({ ...message, message: { role: 'user', content: 'preview' }, _proferBlobs: [
        { path: 'message.content', hash, bytes: Buffer.byteLength(text), chars: text.length - 1 },
      ] }) + '\n')
      runtime = createCoreAgentRuntime(config)
      expect(JSON.parse(await readFile(ledger, 'utf8')).pins).toHaveLength(1)
      await runtime.shutdown()
      await rm(file)
      await rm(object)
      runtime = createCoreAgentRuntime(config)
      expect(JSON.parse(await readFile(ledger, 'utf8')).pins).toHaveLength(1)
      const before = { meta: runtime.sessions.getMeta(meta.id), messages: [] }
      await runtime.shutdown()
      const journal = join(root, 'native-session-transactions', `${meta.id}.json`)
      await mkdir(dirname(journal), { recursive: true })
      await writeFile(journal, JSON.stringify({ schema: 1, before, after: { meta: { ...before.meta, revision: (before.meta?.revision ?? 0) + 1 }, messages: [message] } }))
      runtime = createCoreAgentRuntime(config)
      const raw = await readFile(file, 'utf8')
      expect(readSessionBlobRefs(JSON.parse(raw))).toMatchObject([{ hash, bytes: Buffer.byteLength(text) }])
      expect(await readFile(object, 'utf8')).toBe(text)
      expect(JSON.parse(await readFile(ledger, 'utf8')).pins).toEqual([])
      expect(await Bun.file(journal).exists()).toBe(false)
      if (mode === 'project') expect(await Bun.file(blobPath(paths, hash)).exists()).toBe(false)
    } finally { await runtime.shutdown(); await rm(root, { recursive: true, force: true }) }
  })
}

for (const mode of ['project', 'managed'] as const) {
  test(`interrupted ${mode} fork retains its pin while startup admits another writer`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'core-fork-pin-'))
    const config = { configDir: root, workspaceRoot: join(root, 'workspaces'), host: '127.0.0.1', port: 0, mockAgent: true }
    let runtime = createCoreAgentRuntime(config)
    try {
      const project = join(root, 'project')
      await mkdir(project)
      const workspace = mode === 'managed' ? runtime.workspaces.createManaged('source') : runtime.workspaces.bindProject({ rootPath: project }).workspace
      const source = runtime.sessions.create({ workspaceId: workspace.id, title: 'source', runtime: 'pi' })
      const payloadHost = createCoreAgentPayloadHost({ configDir: root, sessions: runtime.sessions, workspaces: runtime.workspaces })
      const ports = createCoreNativeSessionPorts({ config, sessions: runtime.sessions, workspaces: runtime.workspaces, busy: () => false, payloadHost })
      const text = 'fork'.repeat(70_000)
      const input: SDKMessage = { type: 'user', message: { role: 'user', content: text } }
      const hash = `sha256:${createHash('sha256').update(text).digest('hex')}`
      const object = blobPath(mode === 'managed' ? createSessionStorePaths(root) : { blobsDir: join(workspace.rootPath!, '.profer', 'blobs') }, hash)
      await mkdir(dirname(object), { recursive: true })
      await writeFile(object, 'damaged')
      expect(() => ports.createFork(source, [input], {})).toThrow('BLOB_CORRUPT')
      const ledger = join(root, 'retention', 'retention-pins.json')
      const failed = JSON.parse(await readFile(ledger, 'utf8')).pins
      expect(failed).toHaveLength(1)
      expect(runtime.sessions.getMetaReadOnly(failed[0].owner.id)).toBeUndefined()
      await runtime.shutdown()
      runtime = createCoreAgentRuntime(config)
      runtime.sessions.appendMessages(source.id, [{ type: 'user', message: { role: 'user', content: 'other'.repeat(70_000) } }])
      expect(JSON.parse(await readFile(ledger, 'utf8')).pins).toEqual(failed)
      expect(runtime.sessions.readMessages(source.id)).toHaveLength(1)
    } finally { await runtime.shutdown(); await rm(root, { recursive: true, force: true }) }
  })
}

test('runtime rewind externalizes retained legacy history through the lazy native writer', async () => {
  const root = await mkdtemp(join(tmpdir(), 'core-rewind-writer-'))
  const config = { configDir: root, workspaceRoot: join(root, 'workspaces'), host: '127.0.0.1', port: 0, mockAgent: true }
  const runtime = createCoreAgentRuntime(config)
  try {
    const workspace = runtime.workspaces.createManaged('rewind fixture')
    const session = runtime.sessions.create({ workspaceId: workspace.id, title: 'rewind fixture', runtime: 'pi' })
    const paths = createSessionStorePaths(root)
    const file = join(paths.sessionsDir, `${session.id}.jsonl`)
    const original = '原文'.repeat(60_000)
    const messages = [
      { type: 'user', uuid: 'first', message: { role: 'user', content: original } },
      { type: 'assistant', uuid: 'boundary', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } },
      { type: 'user', uuid: 'later', message: { role: 'user', content: 'later' } },
    ]
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, messages.map(message => JSON.stringify(message)).join('\n') + '\n')
    const result = await runtime.nativeOperations.operation(session.id, 'rewind', { assistantMessageUuid: 'boundary' })
    expect(result).toMatchObject({ remainingMessages: 2 })
    const raw = await readFile(file, 'utf8')
    const stored = raw.trimEnd().split('\n').map(line => JSON.parse(line))
    expect(stored.map(row => row.uuid)).toEqual(['first', 'boundary'])
    const ref = readSessionBlobRefs(stored[0])[0]!
    expect(await readFile(blobPath(paths, ref.hash), 'utf8')).toBe(original)
    expect(JSON.parse(await readFile(join(root, 'retention', 'retention-pins.json'), 'utf8')).pins).toEqual([])
  } finally { await runtime.shutdown(); await rm(root, { recursive: true, force: true }) }
})
