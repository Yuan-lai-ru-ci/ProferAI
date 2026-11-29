import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync, renameSync, mkdirSync, realpathSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SDKMessage } from '@profer/shared'
import { createSessionStorePaths, sessionMessagesPath } from '@profer/session-store'
import { createCoreAgentRuntime } from './runtime'
import { createCorePayloadReader } from './payload-read-service'
import { createCoreSessionDiscovery } from './session-discovery'
import { blobPath, writeBlobSync } from '../../../packages/session-store/src/blob-store'
import { createAgentPayloadCodec } from '../../../packages/session-store/src/payload-codec'
import { registerSessionStorageLayout } from '../../../packages/session-store/src/session-layout'

function fixture() {
  const configDir = mkdtempSync(join(tmpdir(), 'core-payload-read-'))
  const runtime = createCoreAgentRuntime({ configDir, workspaceRoot: join(configDir, 'workspaces'), host: '127.0.0.1', port: 0, mockAgent: true })
  const workspace = runtime.workspaces.createManaged('payload reader')
  const session = runtime.sessions.create({ workspaceId: workspace.id, title: 'reader', runtime: 'pi' })
  const path = sessionMessagesPath(createSessionStorePaths(configDir), session.id)
  const reader = createCorePayloadReader({ configDir, sessions: { getMeta: runtime.sessions.getMetaReadOnly }, workspaces: runtime.workspaces })
  return { configDir, runtime, session, reader, path, async dispose() { await runtime.shutdown(); rmSync(configDir, { recursive: true, force: true }) } }
}
const message = (uuid: string, content: string): SDKMessage => ({ type: 'user', uuid, message: { role: 'user', content } })

test('discovery searches full externalized text, and navigation uses all history', async () => {
  const f = fixture()
  try {
    const unique = '独立正文Ω查找'
    const visible = (id: string, text: string) => ({ ...message(id, text), message: { role: 'user', content: [{ type: 'text', text }] }, parent_tool_use_id: null }) as SDKMessage
    f.runtime.sessions.appendMessages(f.session.id, [visible('first', '甲'.repeat(95_000) + unique), visible('second', '次轮')])
    expect(readFileSync(f.path, 'utf8')).not.toContain(unique)
    const discovery = createCoreSessionDiscovery({ listSessions: () => f.runtime.sessions.list(true), listConversations: () => [], history: f.reader.history })
    const hits = await discovery.searchMessages(unique)
    expect(hits.map(hit => hit.messageId)).toEqual(['first'])
    expect(hits[0]?.snippet).toContain(unique)
    expect(discovery.navigation(f.session.id).total).toBe(2)
    const references = await discovery.searchReferences({ workspaceId: f.session.workspaceId!, query: unique })
    expect(references).toMatchObject([{ sessionId: f.session.id, matchSource: 'message' }])
  } finally { await f.dispose() }
})

test('新增分页合同：before排他，start包含/end排他，普通页保preview与单项损坏诊断', async () => {
  const f = fixture()
  try {
    f.runtime.sessions.appendMessages(f.session.id, [message('one', 'a'), message('two', '大原文😀'.repeat(70_000)), message('three', 'c')])
    const before = readFileSync(f.path)
    const page = f.reader.page(f.session.id, { tail: 2 })
    expect(page).toMatchObject({ total: 3, startIndex: 1, endIndex: 3, hasMore: true })
    expect(page.messages.map(item => (item as { uuid: string }).uuid)).toEqual(['two', 'three'])
    expect(JSON.stringify(page.messages[0]).length).toBeLessThan(256 * 1024)
    const previous = f.reader.page(f.session.id, { tail: 2, before: page.startIndex })
    expect(previous).toMatchObject({ total: 3, startIndex: 0, endIndex: 1, hasMore: false })
    expect(previous.messages.map(item => (item as { uuid: string }).uuid)).toEqual(['one'])
    expect(readFileSync(f.path).equals(before)).toBe(true)
    writeFileSync(f.path, `${before.toString('utf8')}NOT_JSON\n`)
    const broken = f.reader.page(f.session.id, { tail: 2 })
    expect(broken).toMatchObject({ total: 4, startIndex: 2, endIndex: 4 })
    expect(broken.messages.map(item => (item as { uuid: string }).uuid)).toEqual(['three'])
    expect(broken.issues).toContainEqual({ index: 3, path: '', code: 'INVALID_JSON' })
    for (const input of [{ tail: 0 }, { tail: 1001 }, { before: -1 }, { before: 0.5 }, { path: '/etc/passwd' }]) expect(() => f.reader.page(f.session.id, input)).toThrow()
  } finally { await f.dispose() }
})

test('新增正文合同：只按权威message/revision读取，全文不改变stored bytes或caller对象', async () => {
  const f = fixture()
  try {
    const content = '按需读取完整正文😀'.repeat(70_000)
    const input = message('fulltext', content)
    f.runtime.sessions.appendMessages(f.session.id, [input])
    const bytes = readFileSync(f.path)
    const page = f.reader.page(f.session.id)
    const result = await f.reader.resolve({ sessionId: f.session.id, messageUuid: 'fulltext', expectedRevision: page.revision })
    expect(result).toMatchObject({ revision: page.revision, issues: [], message: { message: { content } } })
    expect(readFileSync(f.path).equals(bytes)).toBe(true)
    expect(input).toEqual(message('fulltext', content))
    expect(f.reader.page(f.session.id).revision).toBe(page.revision)
    await expect(f.reader.resolve({ sessionId: f.session.id, messageUuid: 'foreign', expectedRevision: page.revision })).rejects.toThrow('MESSAGE_NOT_FOUND')
    for (const extra of [{ hash: 'sha256:' + '0'.repeat(64) }, { path: '/etc/passwd' }, { refs: [] }, { owner: { kind: 'chat', id: f.session.id } }]) {
      await expect(f.reader.resolve({ sessionId: f.session.id, messageUuid: 'fulltext', expectedRevision: page.revision, ...extra })).rejects.toThrow('INVALID_PAYLOAD_REQUEST')
    }
    f.runtime.sessions.appendMessages(f.session.id, [message('later', 'changed')])
    await expect(f.reader.resolve({ sessionId: f.session.id, messageUuid: 'fulltext', expectedRevision: page.revision })).rejects.toThrow('PAYLOAD_REVISION_CONFLICT')
  } finally { await f.dispose() }
})

test('新增正文合同：真实异步blob读取后revision或owner失效，迟到全文不能发布', async () => {
  const f = fixture()
  try {
    f.runtime.sessions.appendMessages(f.session.id, [message('old', '同步开始异步归还😀'.repeat(70_000))])
    const page = f.reader.page(f.session.id)
    const pending = f.reader.resolve({ sessionId: f.session.id, messageUuid: 'old', expectedRevision: page.revision })
    f.runtime.sessions.appendMessages(f.session.id, [message('now', 'new revision')])
    await expect(pending).rejects.toThrow('PAYLOAD_REVISION_CONFLICT')
    const current = f.reader.page(f.session.id)
    const removed = f.reader.resolve({ sessionId: f.session.id, messageUuid: 'old', expectedRevision: current.revision })
    f.runtime.sessions.remove(f.session.id)
    await expect(removed).rejects.toThrow('SESSION_NOT_FOUND')
  } finally { await f.dispose() }
})

test('两个真实Core同raw session/message ID：正文根由各自权威meta选择，不借进程级layout', async () => {
  const a = fixture(), b = fixture()
  try {
    const shared = a.session.id
    const left = 'Core A独有原文😀'.repeat(70_000), right = 'Core B独有原文😀'.repeat(70_000)
    a.runtime.sessions.appendMessages(shared, [message('same-message', left)])
    const paths = createSessionStorePaths(b.configDir)
    const index = JSON.parse(readFileSync(paths.sessionsIndex, 'utf8')) as { sessions: Array<{ id: string }> }
    index.sessions = index.sessions.map(meta => meta.id === b.session.id ? { ...meta, id: shared } : meta)
    writeFileSync(paths.sessionsIndex, JSON.stringify(index))
    const codec = createAgentPayloadCodec({ write: (_owner, content) => writeBlobSync(paths, content), read: async () => null })
    mkdirSync(paths.sessionsDir, { recursive: true })
    writeFileSync(join(paths.sessionsDir, `${shared}.jsonl`), codec.serialize({ kind: 'agent', id: shared }, message('same-message', right)) + '\n')
    // 模拟另一Core已在同进程注册同raw ID；reader不能读取该布局或global blob root。
    registerSessionStorageLayout(shared, { kind: 'project', dataDir: join(b.configDir, 'bogus-project') })
    const pageA = a.reader.page(shared), pageB = b.reader.page(shared)
    expect((await a.reader.resolve({ sessionId: shared, messageUuid: 'same-message', expectedRevision: pageA.revision })).message).toMatchObject({ message: { content: left } })
    expect((await b.reader.resolve({ sessionId: shared, messageUuid: 'same-message', expectedRevision: pageB.revision })).message).toMatchObject({ message: { content: right } })
    await expect(b.reader.resolve({ sessionId: shared, messageUuid: 'same-message', expectedRevision: pageA.revision })).rejects.toThrow('PAYLOAD_REVISION_CONFLICT')
  } finally { registerSessionStorageLayout(a.session.id, { kind: 'managed' }); await a.dispose(); await b.dispose() }
})

test('单条missing/corrupt正文保preview及issue；重复UUID与message symlink明确拒绝', async () => {
  const f = fixture()
  try {
    f.runtime.sessions.appendMessages(f.session.id, [message('broken', '不可悄悄删除的原文😀'.repeat(70_000))])
    const bytes = readFileSync(f.path)
    const stored = JSON.parse(bytes.toString()) as { _proferBlobs: Array<{ hash: string }>; message: { content: string } }
    const objectPath = blobPath(createSessionStorePaths(f.configDir), stored._proferBlobs[0]!.hash)
    writeFileSync(objectPath, 'corrupt bytes')
    const page = f.reader.page(f.session.id)
    const corrupted = await f.reader.resolve({ sessionId: f.session.id, messageUuid: 'broken', expectedRevision: page.revision })
    expect(corrupted.message).toMatchObject({ message: { content: stored.message.content } })
    expect(corrupted.issues).toHaveLength(1)
    expect(readFileSync(f.path).equals(bytes)).toBe(true)
    rmSync(objectPath)
    const missing = await f.reader.resolve({ sessionId: f.session.id, messageUuid: 'broken', expectedRevision: page.revision })
    expect(missing.issues).toContainEqual({ path: 'message.content', code: 'BLOB_MISSING' })
    writeFileSync(f.path, Buffer.concat([bytes, bytes]))
    const duplicate = f.reader.page(f.session.id)
    await expect(f.reader.resolve({ sessionId: f.session.id, messageUuid: 'broken', expectedRevision: duplicate.revision })).rejects.toThrow('PAYLOAD_MESSAGE_ID_CONFLICT')
    renameSync(f.path, `${f.path}.original`)
    symlinkSync(`${f.path}.original`, f.path)
    expect(() => f.reader.page(f.session.id)).toThrow('INVALID_PAYLOAD_PATH')
  } finally { await f.dispose() }
})

test('坏UTF8只损坏自己的行槽位；LF/CRLF/空行/末行和原始revision保持', async () => {
  const f = fixture()
  try {
    f.runtime.sessions.appendMessages(f.session.id, [message('first', '完好')])
    const raw = Buffer.concat([
      Buffer.from('\r\n' + JSON.stringify(message('first', '完好')) + '\r\n{ "bad":"'),
      Buffer.from([0xc0, 0xaf]),
      Buffer.from('"}\n  \n' + JSON.stringify(message('last', '末尾无换行'))),
    ])
    writeFileSync(f.path, raw)
    const all = f.runtime.payloads.page(f.session.id)
    expect(all).toMatchObject({ total: 3, startIndex: 0, endIndex: 3, messages: [message('first', '完好'), message('last', '末尾无换行')], issues: [{ index: 1, path: '', code: 'INVALID_UTF8' }] })
    expect(f.runtime.payloads.page(f.session.id, { tail: 1 })).toMatchObject({ startIndex: 2, endIndex: 3, issues: [], messages: [message('last', '末尾无换行')] })
    expect(f.runtime.payloads.page(f.session.id, { tail: 1, before: 2 })).toMatchObject({ startIndex: 1, endIndex: 2, messages: [], issues: [{ index: 1, code: 'INVALID_UTF8' }] })
    expect((await f.runtime.payloads.resolve({ sessionId: f.session.id, messageUuid: 'last', expectedRevision: all.revision })).message).toEqual(message('last', '末尾无换行'))
    expect(readFileSync(f.path)).toEqual(raw)
    expect(f.runtime.payloads.page(f.session.id).revision).toBe(all.revision)
    writeFileSync(f.path, Buffer.concat([raw, Buffer.from([0xff])]))
    expect(f.runtime.payloads.page(f.session.id).revision).not.toBe(all.revision)
  } finally { await f.dispose() }
})

test('首次项目alias允许并canonical化；登记的根或祖先后来换symlink必须拒绝，不读decoy', async () => {
  const f = fixture()
  try {
    const base = realpathSync(f.configDir), parent = join(base, 'project-parent'), project = join(parent, 'project')
    mkdirSync(project, { recursive: true })
    const alias = join(base, 'initial-alias'); symlinkSync(project, alias, 'dir')
    const { workspace } = f.runtime.workspaces.bindProject({ rootPath: alias })
    expect(workspace.rootPath).toBe(project)
    const session = f.runtime.sessions.create({ workspaceId: workspace.id, title: 'project', runtime: 'pi' })
    f.runtime.sessions.appendMessages(session.id, [message('inside', 'original')])
    expect(f.runtime.payloads.page(session.id).messages).toEqual([message('inside', 'original')])
    const moved = join(base, 'moved-parent'), decoy = join(base, 'decoy-parent')
    renameSync(parent, moved)
    const decoyDir = join(decoy, 'project', '.profer', 'sessions', session.id)
    mkdirSync(decoyDir, { recursive: true })
    writeFileSync(join(decoyDir, 'messages.jsonl'), JSON.stringify(message('outside', 'decoy')) + '\n')
    symlinkSync(decoy, parent, 'dir')
    expect(() => f.runtime.payloads.page(session.id)).toThrow('INVALID_PAYLOAD_ROOT')
    expect(readFileSync(join(moved, 'project', '.profer', 'sessions', session.id, 'messages.jsonl'), 'utf8')).toContain('original')
  } finally { await f.dispose() }
})

test('运行时payload读取不触发新绑定无关项目的恢复或镜像', async () => {
  const f = fixture()
  try {
    f.runtime.sessions.appendMessages(f.session.id, [message('owned', 'read-only')])
    const project = join(f.configDir, 'unrelated-project'); mkdirSync(project)
    f.runtime.workspaces.bindProject({ rootPath: project })
    const mirror = join(project, '.profer', 'sessions', 'index.json')
    const before = existsSync(mirror) ? readFileSync(mirror) : null
    const page = f.runtime.payloads.page(f.session.id)
    expect((await f.runtime.payloads.resolve({ sessionId: f.session.id, messageUuid: 'owned', expectedRevision: page.revision })).message).toEqual(message('owned', 'read-only'))
    expect(existsSync(mirror) ? readFileSync(mirror) : null).toEqual(before)
  } finally { await f.dispose() }
})

test('显式raw-slot索引对齐返回消息，不把同槽多个ref issues当作消息缺失', async () => {
  const f = fixture()
  try {
    const withIssues = { ...message('with-issues', 'preview'), _proferBlobs: [null, {}] }
    const raw = Buffer.concat([
      Buffer.from('\n' + JSON.stringify(message('first', 'good')) + '\r\n'), Buffer.from([0xff]),
      Buffer.from('\n' + JSON.stringify(withIssues) + '\n{not-json\n\n' + JSON.stringify(message('last', 'good'))),
    ])
    mkdirSync(join(f.configDir, 'agent-sessions'), { recursive: true })
    writeFileSync(f.path, raw)
    const page = f.reader.page(f.session.id)
    expect(page).toMatchObject({ total: 5, startIndex: 0, endIndex: 5, messageIndexes: [0, 2, 4] })
    expect(page.messages).toEqual([message('first', 'good'), withIssues, message('last', 'good')])
    expect(page.issues.filter(issue => issue.index === 2)).toHaveLength(2)
    expect(page.issues.filter(issue => issue.index !== 2).map(issue => issue.index)).toEqual([1, 3])
    expect(f.reader.page(f.session.id, { tail: 3, before: 4 })).toMatchObject({ messageIndexes: [2], messages: [withIssues], startIndex: 1, endIndex: 4 })
    expect(f.reader.page(f.session.id, { tail: 1, before: 2 })).toMatchObject({ messageIndexes: [], messages: [] })
    expect(f.reader.page(f.session.id, { before: 0 })).toMatchObject({ messageIndexes: [], messages: [], startIndex: 0, endIndex: 0 })
    expect(f.reader.page(f.session.id).revision).toBe(page.revision)
    expect(readFileSync(f.path)).toEqual(raw)
  } finally { await f.dispose() }
})
