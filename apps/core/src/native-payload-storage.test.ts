import { expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SDKMessage } from '@profer/shared'
import { readSessionBlobRefs } from '@profer/shared'
import { createSessionStorePaths, sessionMessagesPath } from '@profer/session-store'
import { registerSessionStorageLayout } from '../../../packages/session-store/src/session-layout'
import { blobPath, writeBlobSync } from '../../../packages/session-store/src/blob-store'
import { createCoreAgentRuntime } from './runtime'
import { createCoreNativeSessionPorts } from './native-session-store'
import { CoreNativeSessionService, nativeSessionRevision } from './native-session-service'

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'core-native-payload-'))
  const config = { configDir: root, workspaceRoot: join(root, 'workspaces'), host: '127.0.0.1', port: 0, mockAgent: true }
  const runtime = createCoreAgentRuntime(config)
  const workspace = runtime.workspaces.createManaged('native payload')
  const session = runtime.sessions.create({ workspaceId: workspace.id, title: 'native payload', runtime: 'pi' })
  const ports = createCoreNativeSessionPorts({ config, sessions: runtime.sessions, workspaces: runtime.workspaces, busy: () => false })
  const paths = createSessionStorePaths(root)
  return { root, runtime, session, ports, paths, dispose: async () => { await runtime.shutdown(); rmSync(root, { recursive: true, force: true }) } }
}
const fulltext = '原生存储不改写调用方😀'.repeat(50_000)
const message = (content: string): SDKMessage => ({ type: 'user', uuid: 'native-large-user', message: { role: 'user', content } })
function assertStored(f: ReturnType<typeof fixture>, id: string) {
  const raw = readFileSync(sessionMessagesPath(f.paths, id), 'utf8').trimEnd()
  expect(raw.length).toBeLessThanOrEqual(256 * 1024)
  const stored = JSON.parse(raw) as SDKMessage
  const refs = readSessionBlobRefs(stored)
  expect(refs).toHaveLength(1)
  expect(readFileSync(blobPath(f.paths, refs[0]!.hash), 'utf8')).toBe(fulltext)
  return stored
}

test('native fork使用同typed codec，原会话和传入全文不变', async () => {
  const f = fixture()
  try {
    const input = message(fulltext), source = f.ports.read(f.session.id)
    const fork = f.ports.createFork(source.meta, [input], {})
    assertStored(f, fork.id)
    expect(f.ports.read(f.session.id)).toEqual(source)
    expect(input).toEqual(message(fulltext))
  } finally { await f.dispose() }
})

test('legacy native WAL重放规范化after为stored projection，重复恢复不改revision或caller', async () => {
  const f = fixture()
  try {
    const before = f.ports.read(f.session.id)
    const after = { meta: { ...before.meta, revision: (before.meta.revision ?? 0) + 1 }, messages: [message(fulltext)] }
    const journal = join(f.root, 'native-session-transactions', `${f.session.id}.json`)
    mkdirSync(join(f.root, 'native-session-transactions'))
    writeFileSync(journal, JSON.stringify({ schema: 1, before, after }))
    f.ports.recover()
    const stored = assertStored(f, f.session.id)
    expect(f.ports.read(f.session.id).messages).toEqual([stored])
    const revision = nativeSessionRevision(f.ports.read(f.session.id))
    f.ports.recover()
    expect(nativeSessionRevision(f.ports.read(f.session.id))).toBe(revision)
    expect(existsSync(journal)).toBe(false)
    expect(after.messages).toEqual([message(fulltext)])
  } finally { await f.dispose() }
})

test('无法无损写入的native envelope在WAL与权威消息/索引修改前明确失败', async () => {
  const f = fixture()
  try {
    f.runtime.sessions.appendMessages(f.session.id, [message('existing bytes')])
    const before = f.ports.read(f.session.id)
    const historyFile = sessionMessagesPath(f.paths, f.session.id)
    const history = readFileSync(historyFile), index = readFileSync(f.paths.sessionsIndex)
    const invalid = { ...message('body'), unrecognizedEnvelope: Array.from({ length: 50_000 }, () => '不能截断') } as SDKMessage
    expect(() => f.ports.commit(f.session.id, nativeSessionRevision(before), [invalid], {})).toThrow('PAYLOAD_NOT_EXTERNALIZABLE')
    expect(readFileSync(historyFile).equals(history)).toBe(true)
    expect(readFileSync(f.paths.sessionsIndex).equals(index)).toBe(true)
    const journalDir = join(f.root, 'native-session-transactions')
    expect(existsSync(journalDir) ? readdirSync(journalDir) : []).toEqual([])
  } finally { await f.dispose() }
})


test('已commit的stored projection journal重放不借hydrate改revision，外部变化保留且保WAL', async () => {
  const f = fixture()
  try {
    const before = f.ports.read(f.session.id)
    f.ports.commit(f.session.id, nativeSessionRevision(before), [message(fulltext)], {})
    const after = f.ports.read(f.session.id)
    const file = sessionMessagesPath(f.paths, f.session.id), bytes = readFileSync(file)
    const journal = join(f.root, 'native-session-transactions', `${f.session.id}.json`)
    writeFileSync(journal, JSON.stringify({ schema: 1, before, after }))
    f.ports.recover()
    expect(readFileSync(file).equals(bytes)).toBe(true)
    expect(nativeSessionRevision(f.ports.read(f.session.id))).toBe(nativeSessionRevision(after))
    expect(existsSync(journal)).toBe(false)
    writeFileSync(journal, JSON.stringify({ schema: 1, before, after }))
    f.runtime.sessions.appendMessages(f.session.id, [{ ...message('external writer'), uuid: 'external' }])
    const external = readFileSync(file)
    expect(() => f.ports.recover()).toThrow('原生会话恢复冲突')
    expect(readFileSync(file).equals(external)).toBe(true)
    expect(existsSync(journal)).toBe(true)
  } finally { await f.dispose() }
})

test('project native commit只写权威项目blob根，raw-ID污染和中央根都不能替代', async () => {
  const f = fixture()
  try {
    const projectRoot = join(f.root, 'project')
    mkdirSync(projectRoot)
    const bound = f.runtime.workspaces.bindProject({ rootPath: projectRoot })
    const session = f.runtime.sessions.create({ workspaceId: bound.workspace.id, title: 'project native', runtime: 'pi' })
    const before = f.ports.read(session.id)
    registerSessionStorageLayout(session.id, { kind: 'project', dataDir: join(f.root, 'other-core', '.profer', 'sessions', session.id) })
    f.ports.commit(session.id, nativeSessionRevision(before), [message(fulltext)], {})
    const file = join(projectRoot, '.profer', 'sessions', session.id, 'messages.jsonl')
    const raw = readFileSync(file, 'utf8').trimEnd()
    expect(raw.length).toBeLessThanOrEqual(256 * 1024)
    const refs = readSessionBlobRefs(JSON.parse(raw))
    expect(refs).toHaveLength(1)
    expect(readFileSync(blobPath({ blobsDir: join(projectRoot, '.profer', 'blobs') }, refs[0]!.hash), 'utf8')).toBe(fulltext)
    expect(existsSync(blobPath(f.paths, refs[0]!.hash))).toBe(false)
    expect(existsSync(join(f.root, 'other-core'))).toBe(false)
  } finally { await f.dispose() }
})

for (const invalid of ['missing', 'corrupt', 'wrong-bytes', 'wrong-chars'] as const) {
  test(`新引入native ref的${invalid}对象在WAL/历史/索引发布前拒绝`, async () => {
    const f = fixture()
    try {
      f.runtime.sessions.appendMessages(f.session.id, [message('original')])
      const before = f.ports.read(f.session.id), file = sessionMessagesPath(f.paths, f.session.id)
      const bytes = readFileSync(file), index = readFileSync(f.paths.sessionsIndex)
      const original = 'fixture object 😀', blob = writeBlobSync(f.paths, original)
      if (invalid === 'missing') rmSync(blobPath(f.paths, blob.hash))
      if (invalid === 'corrupt') writeFileSync(blobPath(f.paths, blob.hash), 'corrupt')
      const ref = { path: 'message.content', hash: blob.hash, bytes: blob.bytes + (invalid === 'wrong-bytes' ? 1 : 0), chars: original.length + (invalid === 'wrong-chars' ? 1 : 0) }
      const input = { ...message('preview'), _proferBlobs: [ref] }
      expect(() => f.ports.commit(f.session.id, nativeSessionRevision(before), [input], {})).toThrow('INVALID_NATIVE_STORED_PAYLOAD')
      expect(readFileSync(file)).toEqual(bytes)
      expect(readFileSync(f.paths.sessionsIndex)).toEqual(index)
      expect(existsSync(join(f.root, 'native-session-transactions', `${f.session.id}.json`))).toBe(false)
    } finally { await f.dispose() }
  })
}

test('完全相同的既存权威ref可保留旧missing；新消息不能借同hash免验证', async () => {
  const f = fixture()
  try {
    const before = f.ports.read(f.session.id)
    f.ports.commit(f.session.id, nativeSessionRevision(before), [message(fulltext)], {})
    const state = f.ports.read(f.session.id), refs = readSessionBlobRefs(state.messages[0])
    rmSync(blobPath(f.paths, refs[0]!.hash))
    f.ports.commit(f.session.id, nativeSessionRevision(state), state.messages, {})
    const after = f.ports.read(f.session.id)
    expect(after.messages).toEqual(state.messages)
    expect(() => f.ports.commit(f.session.id, nativeSessionRevision(after), [{ ...state.messages[0], uuid: 'new-message' } as SDKMessage], {})).toThrow('INVALID_NATIVE_STORED_PAYLOAD')
  } finally { await f.dispose() }
})

test('legacy WAL已存preview但尚未unlink的崩溃镜像可恢复；比较不补造缺失对象', async () => {
  const f = fixture()
  try {
    const before = f.ports.read(f.session.id)
    f.ports.commit(f.session.id, nativeSessionRevision(before), [message(fulltext)], {})
    const stored = f.ports.read(f.session.id), file = sessionMessagesPath(f.paths, f.session.id), bytes = readFileSync(file)
    const journal = join(f.root, 'native-session-transactions', `${f.session.id}.json`)
    writeFileSync(journal, JSON.stringify({ schema: 1, before, after: { meta: stored.meta, messages: [message(fulltext)] } }))
    const ref = readSessionBlobRefs(stored.messages[0])[0]!, objectPath = blobPath(f.paths, ref.hash)
    rmSync(objectPath)
    const walBytes = readFileSync(journal)
    expect(() => f.ports.recover()).toThrow('INVALID_NATIVE_STORED_PAYLOAD')
    expect(existsSync(objectPath)).toBe(false)
    expect(readFileSync(journal)).toEqual(walBytes)
    expect(readFileSync(file)).toEqual(bytes)
    writeBlobSync(f.paths, fulltext)
    f.ports.recover()
    expect(readFileSync(file)).toEqual(bytes)
    expect(existsSync(journal)).toBe(false)
  } finally { await f.dispose() }
})

test('legacy WAL先记录最终projection，index失败后可重复redo，非把before规范化', async () => {
  const f = fixture()
  try {
    f.runtime.sessions.appendMessages(f.session.id, [message('raw before')])
    const before = f.ports.read(f.session.id), file = sessionMessagesPath(f.paths, f.session.id)
    const journal = join(f.root, 'native-session-transactions', `${f.session.id}.json`)
    mkdirSync(join(f.root, 'native-session-transactions'))
    writeFileSync(journal, JSON.stringify({ schema: 1, before, after: { meta: { ...before.meta, revision: 1 }, messages: [message(fulltext)] } }))
    mkdirSync(f.paths.sessionsIndex + '.tmp')
    expect(() => f.ports.recover()).toThrow()
    const persisted = JSON.parse(readFileSync(journal, 'utf8'))
    expect(persisted.before).toEqual(before)
    expect(readSessionBlobRefs(persisted.after.messages[0])).toHaveLength(1)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(persisted.after.messages[0])
    rmSync(f.paths.sessionsIndex + '.tmp', { recursive: true })
    f.ports.recover()
    expect(existsSync(journal)).toBe(false)
    expect(f.ports.read(f.session.id).messages).toEqual(persisted.after.messages)
  } finally { await f.dispose() }
})

test('legacy Pi journal与host stored投影严格比较，SDK bytes不hydrate且外部改动拒绝', async () => {
  const f = fixture()
  try {
    f.runtime.sessions.updateMeta(f.session.id, { sdkSessionId: 'projection-native' })
    const before = f.ports.read(f.session.id), nativeDir = join(f.root, 'sdk-config', 'sessions', 'pi')
    mkdirSync(nativeDir, { recursive: true })
    const file = join(nativeDir, 'fixture.jsonl'), original = JSON.stringify({ type: 'session', id: 'projection-native' }) + '\n'
    const replacement = original + JSON.stringify({ type: 'message', content: fulltext }) + '\n'
    writeFileSync(file, replacement)
    const after = { meta: { ...before.meta, revision: 1 }, messages: [message(fulltext)] }
    const hostWal = join(f.root, 'native-session-transactions', `${f.session.id}.json`)
    mkdirSync(join(f.root, 'native-session-transactions'))
    writeFileSync(hostWal, JSON.stringify({ schema: 1, before, after }))
    const piWal = file + '.profer-rewind.json', journal = JSON.stringify({ schema: 1, sessionId: f.session.id, expected: nativeSessionRevision(before), original, replacement, messages: after.messages, patch: {} })
    writeFileSync(piWal, journal)
    f.ports.recover()
    const service = new CoreNativeSessionService(f.ports), revision = nativeSessionRevision(f.ports.read(f.session.id))
    writeFileSync(file, replacement + 'external')
    expect(() => service.recoverPi(f.session.id, f.root)).toThrow('原生回退文件被外部修改')
    expect(readFileSync(piWal, 'utf8')).toBe(journal)
    writeFileSync(file, replacement)
    service.recoverPi(f.session.id, f.root)
    expect(readFileSync(file, 'utf8')).toBe(replacement)
    expect(existsSync(piWal)).toBe(false)
    expect(nativeSessionRevision(f.ports.read(f.session.id))).toBe(revision)
  } finally { await f.dispose() }
})

for (const metadata of ['before', 'after'] as const) for (const state of ['exact', 'external', 'missing-object'] as const) {
  test(`WAL migration第二次崩溃：raw-after + stored-WAL meta=${metadata} ${state}`, async () => {
    const f = fixture()
    try {
      const before = f.ports.read(f.session.id)
      f.ports.commit(f.session.id, nativeSessionRevision(before), [message(fulltext)], {})
      const after = f.ports.read(f.session.id), file = sessionMessagesPath(f.paths, f.session.id)
      const ref = readSessionBlobRefs(after.messages[0])[0]!, objectPath = blobPath(f.paths, ref.hash)
      writeFileSync(file, JSON.stringify(message(fulltext + (state === 'external' ? 'external' : ''))) + '\n')
      if (metadata === 'before') {
        const index = JSON.parse(readFileSync(f.paths.sessionsIndex, 'utf8'))
        index.sessions = index.sessions.map((meta: { id: string }) => meta.id === f.session.id ? before.meta : meta)
        writeFileSync(f.paths.sessionsIndex, JSON.stringify(index))
      }
      const journal = join(f.root, 'native-session-transactions', `${f.session.id}.json`)
      writeFileSync(journal, JSON.stringify({ schema: 1, before, after }))
      if (state === 'missing-object') rmSync(objectPath)
      if (state === 'exact') {
        expect(() => f.ports.recover()).not.toThrow()
        expect(f.ports.read(f.session.id)).toEqual(after)
        expect(existsSync(journal)).toBe(false)
      } else {
        const bytes = readFileSync(file), index = readFileSync(f.paths.sessionsIndex), walBytes = readFileSync(journal)
        expect(() => f.ports.recover()).toThrow()
        expect(readFileSync(file)).toEqual(bytes)
        expect(readFileSync(f.paths.sessionsIndex)).toEqual(index)
        expect(readFileSync(journal)).toEqual(walBytes)
        if (state === 'missing-object') expect(existsSync(objectPath)).toBe(false)
      }
    } finally { await f.dispose() }
  })
}

for (const retainedRef of ['original-fulltext', 'external-tail'] as const) test(`ref-bearing current再投影不丢失内容身份：${retainedRef}`, async () => {
  const f = fixture()
  try {
    const before = f.ports.read(f.session.id)
    f.ports.commit(f.session.id, nativeSessionRevision(before), [message(fulltext)], {})
    const after = f.ports.read(f.session.id), changed = structuredClone(after.messages[0]) as SDKMessage & { message: { content: string } }
    changed.message.content = fulltext + (retainedRef === 'external-tail' ? 'EXTERNAL CHANGE' : '')
    const file = sessionMessagesPath(f.paths, f.session.id), journal = join(f.root, 'native-session-transactions', `${f.session.id}.json`)
    writeFileSync(file, JSON.stringify(changed) + '\n')
    writeFileSync(journal, JSON.stringify({ schema: 1, before, after }))
    const history = readFileSync(file), wal = readFileSync(journal), index = readFileSync(f.paths.sessionsIndex)
    if (retainedRef === 'original-fulltext') {
      expect(() => f.ports.recover()).not.toThrow()
      expect(f.ports.read(f.session.id)).toEqual(after)
      expect(existsSync(journal)).toBe(false)
    } else {
      expect(() => f.ports.recover()).toThrow()
      expect(readFileSync(file)).toEqual(history)
      expect(readFileSync(journal)).toEqual(wal)
      expect(readFileSync(f.paths.sessionsIndex)).toEqual(index)
    }
  } finally { await f.dispose() }
})
