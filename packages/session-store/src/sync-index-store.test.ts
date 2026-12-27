import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import * as nodeFs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSyncSessionIndexStore, SessionIndexCorruptedError } from './sync-index-store'
import type { AgentSessionsIndex } from './contracts'
import type { SessionStoreWriteSample } from './write-observer'

let root = ''

afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true })
  root = ''
})

async function setup(): Promise<{ indexPath: string; piStatePath: string }> {
  root = await mkdtemp(join(tmpdir(), 'profer-sync-index-'))
  const indexPath = join(root, 'agent-sessions.json')
  return { indexPath, piStatePath: join(root, 'agent-sessions-pi-state.json') }
}

function meta(id: string, overrides: Record<string, unknown> = {}) {
  return { id, title: id, createdAt: 1, updatedAt: 1, ...overrides } as AgentSessionsIndex['sessions'][number]
}

const piFields = {
  piEntryBindings: { 'msg-1': 'entry-1' },
  piFileCheckpoints: { 'entry-1': '/checkpoints/s1/entry-1' },
}

async function readJson(filePath: string): Promise<unknown> {
  return JSON.parse(await readFile(filePath, 'utf8'))
}

describe('sync session index store: 索引恢复保护', () => {
  test('只读宿主读取旧Pi字段和备份不迁移、不恢复写盘，禁止显式写入', async () => {
    const { indexPath, piStatePath } = await setup()
    const legacy = JSON.stringify({ version: 1, sessions: [meta('old', piFields)] })
    await writeFile(indexPath, legacy)
    const reader = createSyncSessionIndexStore(() => indexPath, { readOnly: () => true })
    expect(reader.get('old')).toMatchObject(piFields)
    expect(await readFile(indexPath, 'utf8')).toBe(legacy)
    expect(await stat(piStatePath).then(() => true, () => false)).toBe(false)
    expect(() => reader.write({ version: 1, sessions: [] })).toThrow('Core管理')
    await writeFile(`${indexPath}.bak`, legacy)
    await writeFile(indexPath, '{broken')
    expect(createSyncSessionIndexStore(() => indexPath, { readOnly: () => true }).get('old')?.id).toBe('old')
    expect(await readFile(indexPath, 'utf8')).toBe('{broken')
  })

  test('真正空的首次安装仍可创建索引', async () => {
    const { indexPath } = await setup()
    const store = createSyncSessionIndexStore(() => indexPath)
    expect(store.list(true)).toEqual([])
    store.write({ version: 1, sessions: [meta('new')] })
    expect(store.get('new')?.id).toBe('new')
  })

  test.each(['{invalid', '', JSON.stringify({ version: 1, sessions: 'invalid' }), JSON.stringify({ sessions: [null] })])(
    '主索引无效时恢复有效备份而不是返回空列表: %s', async (invalid) => {
      const { indexPath } = await setup()
      await writeFile(indexPath, invalid, 'utf8')
      const backup = JSON.stringify({ version: 1, sessions: [meta('old')] })
      await writeFile(`${indexPath}.bak`, backup, 'utf8')
      const store = createSyncSessionIndexStore(() => indexPath)
      expect(store.list(true).map(session => session.id)).toEqual(['old'])
      expect(await readFile(`${indexPath}.bak`, 'utf8')).toBe(backup)
      expect((await readJson(indexPath) as AgentSessionsIndex).sessions[0]?.id).toBe('old')
    },
  )

  test('UTF-8 BOM 的旧索引仍可读取', async () => {
    const { indexPath } = await setup()
    await writeFile(indexPath, '\uFEFF' + JSON.stringify({ version: 1, sessions: [meta('old')] }), 'utf8')
    expect(createSyncSessionIndexStore(() => indexPath).get('old')?.id).toBe('old')
  })

  test('重复会话 ID 的主索引不遮住有效备份', async () => {
    const { indexPath } = await setup()
    await writeFile(indexPath, JSON.stringify({ version: 1, sessions: [meta('same'), meta('same')] }))
    await writeFile(`${indexPath}.bak`, JSON.stringify({ version: 1, sessions: [meta('old')] }))
    expect(createSyncSessionIndexStore(() => indexPath).list(true).map(session => session.id)).toEqual(['old'])
  })

  test('只剩 Pi 状态时同样阻止按首次安装覆盖', async () => {
    const { indexPath, piStatePath } = await setup()
    const pi = JSON.stringify({ version: 1, states: { old: piFields } })
    await writeFile(piStatePath, pi)
    expect(() => createSyncSessionIndexStore(() => indexPath).write({ version: 1, sessions: [] })).toThrow('会话索引')
    expect(await readFile(piStatePath, 'utf8')).toBe(pi)
  })

  test('有效 tmp 可以恢复且不会被自身恢复过程截断', async () => {
    const { indexPath } = await setup()
    await writeFile(indexPath, '{invalid', 'utf8')
    await writeFile(`${indexPath}.tmp`, JSON.stringify({ version: 1, sessions: [meta('pending')] }))
    expect(createSyncSessionIndexStore(() => indexPath).get('pending')?.id).toBe('pending')
  })

  test('无法恢复时明确报错，直接写入也不能覆盖原始索引和 Pi 状态', async () => {
    const { indexPath, piStatePath } = await setup()
    await writeFile(indexPath, '{invalid', 'utf8')
    const pi = JSON.stringify({ version: 1, states: { old: piFields } })
    await writeFile(piStatePath, pi, 'utf8')
    const store = createSyncSessionIndexStore(() => indexPath)
    // 损坏时读降级为空索引，状态标记为 corrupted；写入仍被拒绝，避免覆盖原始数据。
    expect(store.read().sessions).toEqual([])
    expect(store.getStatus().status).toBe('corrupted')
    expect(() => store.write({ version: 1, sessions: [meta('new')] })).toThrow(SessionIndexCorruptedError)
    expect(await readFile(indexPath, 'utf8')).toBe('{invalid')
    expect(await readFile(piStatePath, 'utf8')).toBe(pi)
  })

  test('损坏且无默认备份时给出状态与可恢复的历史备份', async () => {
    const { indexPath } = await setup()
    await writeFile(indexPath, '{invalid', 'utf8')
    const legacy = JSON.stringify({ version: 1, sessions: [meta('legacy')] })
    await writeFile(`${indexPath}.pre-snow-migration-20261117.bak`, legacy, 'utf8')
    const store = createSyncSessionIndexStore(() => indexPath)
    const status = store.getStatus()
    expect(status.status).toBe('corrupted')
    expect(status.backups.some(backup => backup.path.endsWith('.pre-snow-migration-20261117.bak') && backup.sessions === 1)).toBe(true)
  })

  test('从历史备份恢复后状态回到 ok，写入恢复', async () => {
    const { indexPath } = await setup()
    await writeFile(indexPath, '{invalid', 'utf8')
    const backupPath = `${indexPath}.pre-snow-migration-20261117.bak`
    await writeFile(backupPath, JSON.stringify({ version: 1, sessions: [meta('legacy')] }), 'utf8')
    const store = createSyncSessionIndexStore(() => indexPath)
    expect(store.getStatus().status).toBe('corrupted')
    const result = store.repair({ strategy: 'restore-backup', backupPath })
    expect(result.sessions).toBe(1)
    expect(store.getStatus().status).toBe('ok')
    expect(store.get('legacy')?.id).toBe('legacy')
    store.write({ version: 1, sessions: [meta('next')] })
    expect(store.get('next')?.id).toBe('next')
  })

  test('从 jsonl 重建索引：标题取首条用户消息，归属校验通过的 Pi 账本才判 Pi', async () => {
    const { indexPath } = await setup()
    await writeFile(indexPath, '{invalid', 'utf8')
    const dir = join(root, 'agent-sessions')
    await mkdir(dir, { recursive: true })
    // 真实 Pi harness 事件结构（packages/agent-provider-pi/src/harness/types.ts）
    const harness = (sessionId: string, overrides: Record<string, unknown> = {}) => JSON.stringify({ version: 1, eventId: 'e1', timestamp: 1, sessionId, goalId: 'g1', type: 'goal_created', payload: { policy: { governorMode: 'shadow', permissionMode: 'auto', maxFocusChars: 2000 } }, ...overrides })
    await writeFile(join(dir, 'claude-1.jsonl'), JSON.stringify({ type: 'user', message: { content: '修复 Windows 索引' }, _createdAt: 1700000000000 }) + '\n')
    await writeFile(join(dir, 'pi-1.jsonl'), JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: 'Pi 会话标题' }] } }) + '\n')
    await writeFile(join(dir, 'pi-1-pi-harness.jsonl'), harness('pi-1') + '\n')
    await writeFile(join(dir, 'graph-1-graph.jsonl'), '{}\n')
    const store = createSyncSessionIndexStore(() => indexPath)
    const result = store.repair({ strategy: 'rebuild-from-jsonl' })
    expect(result.sessions).toBe(2)
    const sessions = store.list(true)
    const claude = sessions.find(session => session.id === 'claude-1')
    const pi = sessions.find(session => session.id === 'pi-1')
    expect(claude?.title).toBe('修复 Windows 索引')
    // 无任何 Pi 证据的旧条目不再被重建判成 claude，也不判成 pi：保留缺省待辨认。
    expect(claude?.agentRuntime).toBeUndefined()
    expect(Object.prototype.hasOwnProperty.call(claude!, 'agentRuntime')).toBe(false)
    expect(pi?.title).toBe('Pi 会话标题')
    expect(pi?.agentRuntime).toBe('pi')
    expect(sessions.some(session => session.id === 'graph-1')).toBe(false)
  })

  test('重建反例：空账本、损坏账本、别的会话的账本都不足以判 Pi', async () => {
    const { indexPath } = await setup()
    await writeFile(indexPath, '{invalid', 'utf8')
    const dir = join(root, 'agent-sessions')
    await mkdir(dir, { recursive: true })
    // 真实 Pi harness 事件结构（packages/agent-provider-pi/src/harness/types.ts）
    const harness = (sessionId: string, overrides: Record<string, unknown> = {}) => JSON.stringify({ version: 1, eventId: 'e1', timestamp: 1, sessionId, goalId: 'g1', type: 'goal_created', payload: { policy: { governorMode: 'shadow', permissionMode: 'auto', maxFocusChars: 2000 } }, ...overrides })
    for (const id of ['empty', 'broken', 'foreign', 'badver', 'badtype']) {
      await writeFile(join(dir, `${id}.jsonl`), JSON.stringify({ type: 'user', message: { content: id } }) + '\n')
    }
    // 空文件
    await writeFile(join(dir, 'empty-pi-harness.jsonl'), '')
    // 损坏行
    await writeFile(join(dir, 'broken-pi-harness.jsonl'), '{not json\n')
    // 非法 version / 非法 type
    await writeFile(join(dir, 'badver.jsonl'), JSON.stringify({ type: 'user', message: { content: 'badver' } }) + '\n')
    await writeFile(join(dir, 'badver-pi-harness.jsonl'), harness('badver', { version: 2 }) + '\n')
    await writeFile(join(dir, 'badtype.jsonl'), JSON.stringify({ type: 'user', message: { content: 'badtype' } }) + '\n')
    await writeFile(join(dir, 'badtype-pi-harness.jsonl'), harness('badtype', { type: 'run_started' }) + '\n')
    // 归属另一个会话的事件
    await writeFile(join(dir, 'foreign-pi-harness.jsonl'), harness('other') + '\n')
    const store = createSyncSessionIndexStore(() => indexPath)
    store.repair({ strategy: 'rebuild-from-jsonl' })
    const sessions = store.list(true)
    for (const id of ['empty', 'broken', 'foreign']) {
      const rebuilt = sessions.find(session => session.id === id)
      expect(rebuilt).toBeDefined()
      expect(rebuilt?.agentRuntime).toBeUndefined()
    }
  })

  test('重建后修复不可把来源不明的条目归给 Claude 或 Pi（无 harness 不等于 Claude）', async () => {
    const { indexPath } = await setup()
    await writeFile(indexPath, '{invalid', 'utf8')
    const dir = join(root, 'agent-sessions')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'legacy.jsonl'), JSON.stringify({ type: 'user', message: { content: 'old' } }) + '\n', 'utf8')
    const store = createSyncSessionIndexStore(() => indexPath)
    store.repair({ strategy: 'rebuild-from-jsonl' })
    // 重读取盘面：没有把缺省持久化成 'pi' 或 'claude'
    const disk = JSON.parse(await readFile(indexPath, 'utf8')) as { sessions: Array<Record<string, unknown>> }
    const record = disk.sessions.find(item => item.id === 'legacy')
    expect(record).toBeDefined()
    expect(Object.prototype.hasOwnProperty.call(record!, 'agentRuntime')).toBe(false)
  })

  test('索引缺失但消息存在时不能当新安装写入空索引', async () => {
    const { indexPath } = await setup()
    await mkdir(join(root, 'agent-sessions'))
    await writeFile(join(root, 'agent-sessions', 'old.jsonl'), '{"type":"user"}\n')
    const store = createSyncSessionIndexStore(() => indexPath)
    expect(store.read().sessions).toEqual([])
    expect(store.getStatus().status).toBe('corrupted')
    expect(() => store.write({ version: 1, sessions: [meta('new')] })).toThrow(SessionIndexCorruptedError)
    expect(await readFile(join(root, 'agent-sessions', 'old.jsonl'), 'utf8')).toBe('{"type":"user"}\n')
  })

  test('缓存后的外部损坏同样阻止写入，后续补回有效索引可以重新读取', async () => {
    const { indexPath } = await setup()
    const store = createSyncSessionIndexStore(() => indexPath)
    store.write({ version: 1, sessions: [meta('old')] })
    const next = { version: 1, sessions: [meta('new')] }
    await writeFile(indexPath, '{broken-after-cache', 'utf8')
    expect(() => store.write(next)).toThrow('会话索引')
    expect(await readFile(indexPath, 'utf8')).toBe('{broken-after-cache')
    await writeFile(indexPath, JSON.stringify({ version: 1, sessions: [meta('restored')] }))
    expect(store.get('restored')?.id).toBe('restored')
  })

  test('有效索引允许显式清空，拒绝无效写入入参', async () => {
    const { indexPath } = await setup()
    const store = createSyncSessionIndexStore(() => indexPath)
    store.write({ version: 1, sessions: [meta('old')] })
    expect(() => store.write({ version: 1, sessions: [meta('')] })).toThrow('会话索引')
    expect(store.get('old')?.id).toBe('old')
    store.write({ version: 1, sessions: [] })
    expect(store.list(true)).toEqual([])
  })
})

describe('sync session index store: Pi 状态拆分', () => {
  test('写入时把 Pi 大字段拆到独立文件，索引只保留轻量字段', async () => {
    const { indexPath, piStatePath } = await setup()
    const store = createSyncSessionIndexStore(() => indexPath)

    store.write({ version: 1, sessions: [meta('s1', piFields), meta('s2')] })

    const index = await readJson(indexPath) as { sessions: Array<Record<string, unknown>> }
    expect(index.sessions[0]?.piEntryBindings).toBeUndefined()
    expect(index.sessions[0]?.piFileCheckpoints).toBeUndefined()
    expect(index.sessions[0]?.title).toBe('s1')

    const piState = await readJson(piStatePath) as { states: Record<string, Record<string, unknown>> }
    expect(piState.states.s1?.piEntryBindings).toEqual({ 'msg-1': 'entry-1' })
    expect(piState.states.s1?.piFileCheckpoints).toEqual({ 'entry-1': '/checkpoints/s1/entry-1' })
    expect(piState.states.s2).toBeUndefined()
  })

  test('重新打开后读回完整对象，调用方看到的形状不变', async () => {
    const { indexPath } = await setup()
    const first = createSyncSessionIndexStore(() => indexPath)
    first.write({ version: 1, sessions: [meta('s1', piFields)] })

    const second = createSyncSessionIndexStore(() => indexPath)
    const session = second.get('s1')
    expect(session?.piEntryBindings).toEqual({ 'msg-1': 'entry-1' })
    expect(session?.piFileCheckpoints).toEqual({ 'entry-1': '/checkpoints/s1/entry-1' })
  })

  test('旧格式索引在首次读取时迁移到独立文件，并保留完整备份', async () => {
    const { indexPath, piStatePath } = await setup()
    await writeFile(indexPath, JSON.stringify({
      version: 1,
      sessions: [meta('legacy', piFields)],
    }, null, 2), 'utf8')

    const store = createSyncSessionIndexStore(() => indexPath)
    const session = store.get('legacy')
    expect(session?.piFileCheckpoints).toEqual({ 'entry-1': '/checkpoints/s1/entry-1' })

    const index = await readJson(indexPath) as { sessions: Array<Record<string, unknown>> }
    expect(index.sessions[0]?.piFileCheckpoints).toBeUndefined()

    const piState = await readJson(piStatePath) as { states: Record<string, Record<string, unknown>> }
    expect(piState.states.legacy?.piFileCheckpoints).toEqual({ 'entry-1': '/checkpoints/s1/entry-1' })

    // 迁移前的完整索引落到了 .bak，可人工回溯。
    const backup = await readJson(`${indexPath}.bak`) as { sessions: Array<Record<string, unknown>> }
    expect(backup.sessions[0]?.piFileCheckpoints).toEqual({ 'entry-1': '/checkpoints/s1/entry-1' })
  })

  test('未触碰 Pi 字段的更新不重写独立文件', async () => {
    const { indexPath, piStatePath } = await setup()
    const store = createSyncSessionIndexStore(() => indexPath)
    store.write({ version: 1, sessions: [meta('s1', piFields)] })

    const before = await stat(piStatePath)
    await Bun.sleep(10)

    const index = store.read()
    index.sessions[0] = { ...index.sessions[0]!, title: 'renamed' }
    store.write(index)

    const after = await stat(piStatePath)
    expect(after.mtimeMs).toBe(before.mtimeMs)

    const persisted = await readJson(indexPath) as { sessions: Array<Record<string, unknown>> }
    expect(persisted.sessions[0]?.title).toBe('renamed')
  })

  test('修改 Pi 字段会重写独立文件；单纯删除会话只做惰性压缩', async () => {
    const { indexPath, piStatePath } = await setup()
    const store = createSyncSessionIndexStore(() => indexPath)
    store.write({ version: 1, sessions: [meta('s1', piFields), meta('s2', piFields)] })

    const index = store.read()
    index.sessions[0] = { ...index.sessions[0]!, piFileCheckpoints: { 'entry-2': '/checkpoints/s1/entry-2' } }
    store.write(index)

    let piState = await readJson(piStatePath) as { states: Record<string, Record<string, unknown>> }
    expect(piState.states.s1?.piFileCheckpoints).toEqual({ 'entry-2': '/checkpoints/s1/entry-2' })

    // 删除会话不立刻重写 17MB 状态文件：孤儿条目对 mergeSessionIndex 无影响，
    // 留到下一次真实 Pi 变更时一起压缩，避免每次删除都同步写一次大文件。
    store.write({ version: 1, sessions: [index.sessions[0]!] })
    piState = await readJson(piStatePath) as { states: Record<string, Record<string, unknown>> }
    expect(piState.states.s2).toBeDefined()

    // 下一次真实变更：写入时顺手压缩掉孤儿条目。
    const compacted = store.read()
    compacted.sessions[0] = { ...compacted.sessions[0]!, piFileCheckpoints: { 'entry-3': '/checkpoints/s1/entry-3' } }
    store.write(compacted)
    piState = await readJson(piStatePath) as { states: Record<string, Record<string, unknown>> }
    expect(piState.states.s2).toBeUndefined()
    expect(piState.states.s1?.piFileCheckpoints).toEqual({ 'entry-3': '/checkpoints/s1/entry-3' })
  })

  test('独立文件缺失时索引仍可读取（降级为空 Pi 状态）', async () => {
    const { indexPath, piStatePath } = await setup()
    const store = createSyncSessionIndexStore(() => indexPath)
    store.write({ version: 1, sessions: [meta('s1', piFields)] })
    await rm(piStatePath)

    const reopened = createSyncSessionIndexStore(() => indexPath)
    const session = reopened.get('s1')
    expect(session?.title).toBe('s1')
    expect(session?.piFileCheckpoints).toBeUndefined()
  })

  test('写索引与 Pi 状态回报字节数，第二次写计入 .bak 备份', async () => {
    const { indexPath } = await setup()
    const samples: SessionStoreWriteSample[] = []
    const store = createSyncSessionIndexStore(() => indexPath, { onWrite: sample => samples.push(sample) })
    store.write({ version: 1, sessions: [meta('s1', piFields)] })
    expect(samples.map(sample => sample.kind).sort()).toEqual(['pi-state', 'session-index'])
    expect(samples.every(sample => sample.bytes > 0 && sample.files === 1)).toBe(true)

    const firstCount = samples.length
    store.write({ version: 1, sessions: [meta('s1', { piEntryBindings: { 'msg-2': 'entry-2' } })] })
    const later = samples.slice(firstCount)
    expect(later.map(sample => sample.kind).sort()).toEqual(['pi-state', 'session-index'])
    // 已有文件时各写一次 .bak：一次写盘涉及 2 个文件。
    expect(later.every(sample => sample.files === 2)).toBe(true)
  })

  test('coalesced 模式合并多次写，flushSync 前读内存可见、落盘只发生一次', async () => {
    const { indexPath } = await setup()
    const samples: SessionStoreWriteSample[] = []
    const store = createSyncSessionIndexStore(() => indexPath, {
      writeMode: 'coalesced', flushDelayMs: 10_000, onWrite: sample => samples.push(sample),
    })
    store.write({ version: 1, sessions: [meta('a')] })
    store.write({ version: 1, sessions: [meta('a', { title: 'a2' })] })
    store.write({ version: 1, sessions: [meta('a', { title: 'a3' })] })
    expect(store.get('a')?.title).toBe('a3')
    expect(await stat(indexPath).then(() => true, () => false)).toBe(false)
    expect(samples).toHaveLength(0)

    store.flushSync()
    expect((await readJson(indexPath) as { sessions: Array<{ title: string }> }).sessions[0]?.title).toBe('a3')
    expect(samples.filter(sample => sample.kind === 'session-index')).toHaveLength(1)
  })

  test('coalesced 合并窗口到点自动落盘', async () => {
    const { indexPath } = await setup()
    const store = createSyncSessionIndexStore(() => indexPath, { writeMode: 'coalesced', flushDelayMs: 10 })
    store.write({ version: 1, sessions: [meta('timer')] })
    await new Promise(resolve => setTimeout(resolve, 80))
    expect((await readJson(indexPath) as { sessions: Array<{ id: string }> }).sessions[0]?.id).toBe('timer')
  })

  test('coalesced 只改非 Pi 字段时 flush 不重写 pi-state', async () => {
    const { indexPath } = await setup()
    const samples: SessionStoreWriteSample[] = []
    const store = createSyncSessionIndexStore(() => indexPath, {
      writeMode: 'coalesced', flushDelayMs: 10_000, onWrite: sample => samples.push(sample),
    })
    store.write({ version: 1, sessions: [meta('p', piFields)] })
    store.flushSync()
    expect(samples.filter(sample => sample.kind === 'pi-state')).toHaveLength(1)

    // Pi 字段引用未变（同一对象），仅标题变化：只重写轻量索引。
    store.write({ version: 1, sessions: [meta('p', { ...piFields, title: 'renamed' })] })
    store.flushSync()
    expect(samples.filter(sample => sample.kind === 'pi-state')).toHaveLength(1)
    expect((await readJson(indexPath) as { sessions: Array<{ title: string }> }).sessions[0]?.title).toBe('renamed')
  })

  test('coalesced 有待落盘更新时 read 以内存为准，不受外部磁盘变化影响', async () => {
    const { indexPath } = await setup()
    await writeFile(indexPath, JSON.stringify({ version: 1, sessions: [meta('old')] }))
    const store = createSyncSessionIndexStore(() => indexPath, { writeMode: 'coalesced', flushDelayMs: 10_000 })
    expect(store.get('old')?.title).toBe('old')
    store.write({ version: 1, sessions: [meta('old', { title: 'dirty' })] })
    await writeFile(indexPath, JSON.stringify({ version: 1, sessions: [meta('old', { title: 'external' })] }))
    expect(store.get('old')?.title).toBe('dirty')
    store.flushSync()
    expect((await readJson(indexPath) as { sessions: Array<{ title: string }> }).sessions[0]?.title).toBe('dirty')
  })

  test('Pi 状态超过最小间隔时不随索引重写，窗口到期后补写', async () => {
    const { indexPath } = await setup()
    const samples: SessionStoreWriteSample[] = []
    const store = createSyncSessionIndexStore(() => indexPath, {
      writeMode: 'coalesced',
      flushDelayMs: 5,
      piStateMinIntervalMs: 60,
      onWrite: sample => samples.push(sample),
    })
    const piWrites = () => samples.filter(sample => sample.kind === 'pi-state').length

    store.write({ version: 1, sessions: [meta('p', piFields)] })
    store.flushSync()
    expect(piWrites()).toBe(1)

    // 间隔内的合并写只更新轻量索引，不重写 Pi 旁路文件。
    store.write({ version: 1, sessions: [meta('p', { ...piFields, piEntryBindings: { a: 'b' } })] })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(piWrites()).toBe(1)

    // 没有后续写入时，节流窗口到期也会把最新 Pi 状态补上。
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(piWrites()).toBe(2)
  })

  test('Pi 状态节流待写时主索引已干净，flushSync 仍须写最新 Pi 绑定（重启不回退）', async () => {
    const { indexPath, piStatePath } = await setup()
    const samples: SessionStoreWriteSample[] = []
    const store = createSyncSessionIndexStore(() => indexPath, {
      writeMode: 'coalesced',
      flushDelayMs: 5,
      piStateMinIntervalMs: 600_000,
      onWrite: sample => samples.push(sample),
    })
    const piWrites = () => samples.filter(sample => sample.kind === 'pi-state').length

    store.write({ version: 1, sessions: [meta('p', piFields)] })
    store.flushSync()
    expect(piWrites()).toBe(1)

    // 节流窗口内改 Pi 绑定：合并窗口到点只刷轻量索引，Pi 绑定留在内存。
    store.write({ version: 1, sessions: [meta('p', { piEntryBindings: { 'msg-2': 'entry-2' } })] })
    await new Promise(resolve => setTimeout(resolve, 80))
    expect(piWrites()).toBe(1)
    expect((await readJson(piStatePath) as { states: Record<string, { piEntryBindings: unknown }> }).states.p?.piEntryBindings)
      .toEqual(piFields.piEntryBindings)

    // 退出前的强制刷盘必须把待写 Pi 绑定写下去，哪怕主索引早已 dirty=false。
    store.flushSync()
    expect(piWrites()).toBe(2)
    expect((await readJson(piStatePath) as { states: Record<string, { piEntryBindings: unknown }> }).states.p?.piEntryBindings)
      .toEqual({ 'msg-2': 'entry-2' })
    // 重开（重启）后读回的仍是最新绑定。
    expect(createSyncSessionIndexStore(() => indexPath, { writeMode: 'coalesced' }).get('p')?.piEntryBindings)
      .toEqual({ 'msg-2': 'entry-2' })
  })

  test('Pi 状态没有待写时 flushSync 不重复写全量 Pi 旁路文件', async () => {
    const { indexPath } = await setup()
    const samples: SessionStoreWriteSample[] = []
    const store = createSyncSessionIndexStore(() => indexPath, {
      writeMode: 'coalesced', flushDelayMs: 5, piStateMinIntervalMs: 600_000, onWrite: sample => samples.push(sample),
    })
    const piWrites = () => samples.filter(sample => sample.kind === 'pi-state').length
    store.write({ version: 1, sessions: [meta('p', piFields)] })
    store.flushSync()
    expect(piWrites()).toBe(1)

    // 只改标题（Pi 引用未变）：flushSync 不得把 Pi 旁路文件再写一遍。
    store.write({ version: 1, sessions: [meta('p', { ...piFields, title: 'renamed' })] })
    store.flushSync()
    store.flushSync()
    expect(piWrites()).toBe(1)
  })

  test('强制补写 Pi 后不重复通知项目镜像，也不留下会重写旧状态的计时器', async () => {
    const { indexPath } = await setup()
    const samples: SessionStoreWriteSample[] = []
    let mirrored = 0
    const store = createSyncSessionIndexStore(() => indexPath, {
      piStateMinIntervalMs: 160, onWrite: sample => samples.push(sample), onFlushed: () => mirrored++,
    })
    store.write({ version: 1, sessions: [meta('p', piFields)] })
    store.write({ version: 1, sessions: [meta('p', { piEntryBindings: { latest: 'entry' } })] })
    store.flushSync()
    store.flushSync()
    await Bun.sleep(210)
    expect(mirrored).toBe(2)
    expect(samples.filter(sample => sample.kind === 'pi-state')).toHaveLength(2)
  })

  test('immediate 写入成功后通知 onFlushed，失败不通知', async () => {
    const { indexPath } = await setup()
    const flushed: AgentSessionsIndex[] = []
    const store = createSyncSessionIndexStore(() => indexPath, { onFlushed: index => flushed.push(index) })
    const written = { version: 1, sessions: [meta('s1', piFields)] }
    store.write(written)
    expect(flushed).toEqual([written])

    // 写入失败（损坏索引）不得触发物化回调。
    await writeFile(indexPath, '{broken', 'utf8')
    const failing = createSyncSessionIndexStore(() => indexPath, { onFlushed: index => flushed.push(index) })
    expect(() => failing.write({ version: 1, sessions: [meta('s2')] })).toThrow(SessionIndexCorruptedError)
    expect(flushed).toHaveLength(1)
  })

  test('immediate 写入失败时不调用 onFlushed（磁盘故障）', async () => {
    await setup()
    const flushed: AgentSessionsIndex[] = []
    const blockedDir = join(root, 'blocked')
    await writeFile(blockedDir, 'x')
    const indexPath = join(blockedDir, 'agent-sessions.json')
    const store = createSyncSessionIndexStore(() => indexPath, { onFlushed: index => flushed.push(index) })
    expect(() => store.write({ version: 1, sessions: [meta('s1')] })).toThrow('写入 Agent 会话索引失败')
    expect(flushed).toEqual([])
  })

  test('合并写失败保留脏数据并可在故障恢复后重试落盘', async () => {
    await setup()
    // 把索引的父目录位置先占成一个普通文件：readSafe 视作空索引，persist 的写临时文件报 ENOTDIR。
    const blockedDir = join(root, 'blocked')
    await writeFile(blockedDir, 'x')
    const indexPath = join(blockedDir, 'agent-sessions.json')
    const store = createSyncSessionIndexStore(() => indexPath, { writeMode: 'coalesced', flushDelayMs: 5 })
    store.write({ version: 1, sessions: [meta('dirty')] })
    expect(() => store.flushSync()).toThrow('写入 Agent 会话索引失败')
    // 失败不清内存：读取仍以脏缓存为准。
    expect(store.get('dirty')?.id).toBe('dirty')
    await rm(blockedDir, { force: true })
    await mkdir(blockedDir)
    store.flushSync()
    expect((await readJson(indexPath) as AgentSessionsIndex).sessions[0]?.id).toBe('dirty')
  })
})

describe('sync session index store: 写盘备份与文件格式', () => {
  test('写入后 .bak 是上一版内容；连续两次写入后 .bak 是第一次写入的内容', async () => {
    const { indexPath, piStatePath } = await setup()
    const store = createSyncSessionIndexStore(() => indexPath)

    // 首次写（无旧文件）：不生成 .bak。
    store.write({ version: 1, sessions: [meta('first', piFields)] })
    expect(await stat(`${indexPath}.bak`).then(() => true, () => false)).toBe(false)
    expect(await stat(`${piStatePath}.bak`).then(() => true, () => false)).toBe(false)

    // 第二次写：索引 .bak 是第一次写入的索引；pi-state 未变，不重写也不产生 .bak。
    store.write({ version: 1, sessions: [meta('first', piFields), meta('second')] })
    const firstBackup = JSON.parse(await readFile(`${indexPath}.bak`, 'utf8')) as AgentSessionsIndex
    expect(firstBackup.sessions.map(session => session.id)).toEqual(['first'])
    expect(await stat(`${piStatePath}.bak`).then(() => true, () => false)).toBe(false)

    // 第三次写仅改 Pi：pi-state 的 .bak 是上一版 Pi 内容，索引 .bak 仍是第二次写入的索引。
    store.write({ version: 1, sessions: [meta('first', { piEntryBindings: { 'msg-2': 'entry-2' } }), meta('second')] })
    const piBackup = JSON.parse(await readFile(`${piStatePath}.bak`, 'utf8')) as { states: Record<string, Record<string, unknown>> }
    expect(piBackup.states.first?.piEntryBindings).toEqual({ 'msg-1': 'entry-1' })
    const indexBackup = JSON.parse(await readFile(`${indexPath}.bak`, 'utf8')) as AgentSessionsIndex
    expect(indexBackup.sessions.map(session => session.id)).toEqual(['first', 'second'])
  })

  test('首次写入（无旧文件）不报错且不产生 .bak', async () => {
    const { indexPath, piStatePath } = await setup()
    const store = createSyncSessionIndexStore(() => indexPath)
    expect(() => store.write({ version: 1, sessions: [meta('new', piFields)] })).not.toThrow()
    expect((await readJson(indexPath) as AgentSessionsIndex).sessions[0]?.id).toBe('new')
    expect(await stat(`${indexPath}.bak`).then(() => true, () => false)).toBe(false)
    expect(await stat(`${piStatePath}.bak`).then(() => true, () => false)).toBe(false)
  })

  test('索引按紧凑 JSON 写盘，旧格式（带缩进）文件仍可读且迁移后保留备份', async () => {
    const { indexPath } = await setup()
    const indented = `${JSON.stringify({ version: 1, sessions: [meta('legacy', piFields)] }, null, 2)}\n`
    await writeFile(indexPath, indented, 'utf8')
    const store = createSyncSessionIndexStore(() => indexPath)
    expect(store.get('legacy')?.id).toBe('legacy')

    const raw = await readFile(indexPath, 'utf8')
    expect(raw).not.toContain('\n')
    expect(raw).toBe(JSON.stringify(JSON.parse(raw)))
    // 迁移前（带缩进的旧版）完整内容留在 .bak 里，可回溯。
    expect(await readFile(`${indexPath}.bak`, 'utf8')).toBe(indented)
  })

  test('硬链接不支持时回退到整份拷贝备份', async () => {
    const { indexPath } = await setup()
    await writeFile(indexPath, JSON.stringify({ version: 1, sessions: [meta('original')] }), 'utf8')
    const store = createSyncSessionIndexStore(() => indexPath)
    // 只让 linkSync 报错，其余 node:fs 导出原样透传。
    const linkSpy = spyOn(nodeFs, 'linkSync').mockImplementation(() => {
      throw Object.assign(new Error('不支持硬链接'), { code: 'EPERM' })
    })
    try {
      store.write({ version: 1, sessions: [meta('next')] })
    } finally {
      linkSpy.mockRestore()
    }
    const backup = JSON.parse(await readFile(`${indexPath}.bak`, 'utf8')) as AgentSessionsIndex
    expect(backup.sessions[0]?.id).toBe('original')
    expect((await readJson(indexPath) as AgentSessionsIndex).sessions[0]?.id).toBe('next')
  })

  test('提交路径与恢复路径在硬链接备份下保持不变', async () => {
    const { indexPath, piStatePath } = await setup()
    const store = createSyncSessionIndexStore(() => indexPath)
    store.write({ version: 1, sessions: [meta('v1', piFields)] })
    store.write({ version: 1, sessions: [meta('v1', piFields), meta('v2')] })

    // 提交：主文件与 .bak 不是同一个 inode（rename 换掉了目录项），.bak 内容仍是上一版。
    const [mainStat, bakStat] = await Promise.all([stat(indexPath), stat(`${indexPath}.bak`)])
    expect(bakStat.ino).not.toBe(mainStat.ino)
    expect((await readJson(`${indexPath}.bak`) as AgentSessionsIndex).sessions.map(session => session.id)).toEqual(['v1'])

    // 恢复：主文件损坏时回读 .bak，且恢复过程不把损坏主文件写回 .bak。
    const backupBefore = await readFile(`${indexPath}.bak`, 'utf8')
    await writeFile(indexPath, '{broken-after-hardlink-backup}', 'utf8')
    const reopened = createSyncSessionIndexStore(() => indexPath)
    expect(reopened.get('v1')?.id).toBe('v1')
    expect(await readFile(`${indexPath}.bak`, 'utf8')).toBe(backupBefore)
    expect((await readJson(indexPath) as AgentSessionsIndex).sessions.map(session => session.id)).toEqual(['v1'])

    // Pi 状态：.bak 也能在重建时作为恢复源。
    const piBefore = await readJson(piStatePath) as { states: Record<string, Record<string, unknown>> }
    expect(piBefore.states.v1?.piEntryBindings).toEqual({ 'msg-1': 'entry-1' })
  })

  test('节点数稳定：重复写盘不会和 .bak 共用同一个 inode', async () => {
    const { indexPath } = await setup()
    const store = createSyncSessionIndexStore(() => indexPath)
    store.write({ version: 1, sessions: [meta('a')] })
    store.write({ version: 1, sessions: [meta('a', { title: 'a2' })] })
    const main = await stat(indexPath)
    const bak = await stat(`${indexPath}.bak`)
    expect(bak.ino).not.toBe(main.ino)
    // 主文件 nlink 为 1：旧 inode 只被 .bak 独占，避免再改主文件时把备份带脏。
    expect(main.nlink).toBe(1)
  })
})
