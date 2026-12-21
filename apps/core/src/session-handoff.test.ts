import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SDKMessage, AgentSessionMeta } from '@profer/shared'
import { createCoreAgentRuntime } from './runtime'
import { importClaudeHistory } from './pi-query-fixture'
import { createCoreSessionHandoff } from './session-handoff'

test('Core 会话交接：无可用模型时按转录兜底，并沿用执行前提', async () => {
  const root = mkdtempSync(join(tmpdir(), 'profer-core-handoff-'))
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces') })
  try {
    expect(runtime.domainOperation.capabilities('owner')).toContain('domain.createHandoffSession.v1')
    expect(runtime.domainOperation.capabilities('paired')).not.toContain('domain.createHandoffSession.v1')

    const workspace = runtime.workspaces.createManaged('交接工作区')
    const attached = join(root, 'attached-fixture')
    mkdirSync(attached, { recursive: true })
    const source = runtime.sessions.create({ workspaceId: workspace.id, title: '长会话', runtime: 'pi' })
    // 没有渠道时不会尝试模型撰写，直接走确定性转录摘要。
    runtime.sessions.updateMeta(source.id, { permissionMode: 'plan', attachedDirectories: [attached] })
    runtime.sessions.appendMessages(source.id, [
      { type: 'user', uuid: 'handoff-user', session_id: source.id, parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'text', text: '帮我排查构建失败' }] } },
      { type: 'assistant', uuid: 'handoff-assistant', session_id: source.id, message: { role: 'assistant', content: [{ type: 'text', text: '先看 tsconfig 的 include 范围' }] } },
    ] as SDKMessage[])

    const result = await runtime.domainOperation('createHandoffSession', [source.id]) as {
      session: { id: string; title: string; workspaceId?: string; permissionMode?: string; attachedDirectories?: string[] }
      fromSessionId: string
      handoffPath: string
      handoffDir: string
      handoffSource: 'agent' | 'transcript'
    }
    expect(result.fromSessionId).toBe(source.id)
    expect(result.handoffSource).toBe('transcript')
    expect(result.handoffDir).toBe(join(root, 'agent-handoffs'))
    expect(existsSync(result.handoffPath)).toBe(true)
    const document = readFileSync(result.handoffPath, 'utf8')
    expect(document).toContain('# 会话交接文档')
    expect(document).toContain('转录自动摘要（兜底）')
    expect(document).toContain('帮我排查构建失败')

    expect(result.session).toMatchObject({ title: '长会话 · 交接', workspaceId: workspace.id, permissionMode: 'plan' })
    expect(result.session.id).not.toBe(source.id)
    // 接手者要能读取交接文档：目录必须进入附加目录。
    expect(result.session.attachedDirectories).toContain(result.handoffDir)
    expect(result.session.attachedDirectories).toContain(attached)
    // 新会话不带任何消息，首轮 prompt 由渲染层发出。
    expect(runtime.sessions.readMessages(result.session.id)).toEqual([])

    await expect(runtime.domainOperation('createHandoffSession', ['missing'])).rejects.toThrow('SESSION_NOT_FOUND')

    // 旧 Claude 历史可读可导出，但不得起模型撰写（已退役引擎不可执行），也不得借用旧引擎绑定的渠道/模型新建会话。
    const legacy = await importClaudeHistory(runtime, workspace.id, { title: '旧历史', messages: [
      { type: 'user', uuid: 'legacy-u1', session_id: 'legacy-claude', parent_tool_use_id: null, message: { role: 'user', content: '旧问题' } },
    ] })
    expect(legacy.agentRuntime).toBe('claude')
    const count = runtime.sessions.list().length
    await expect(runtime.domainOperation('createHandoffSession', [legacy.id])).rejects.toThrow('仅可查看或导出')
    expect(runtime.sessions.list()).toHaveLength(count)
    expect(runtime.sessions.getMeta(legacy.id)?.agentRuntime).toBe('claude')
    expect(runtime.sessions.readMessages(legacy.id)).toHaveLength(1)
  } finally {
    await runtime.shutdown()
    rmSync(root, { recursive: true, force: true })
  }
})

function handoffFixture(onWrite: (messages: SDKMessage[]) => void) {
  const root = mkdtempSync(join(tmpdir(), 'profer-handoff-anchor-'))
  const source = {
    id: 'source', title: '源会话', workspaceId: 'workspace', channelId: 'channel', modelId: 'model', agentRuntime: 'pi',
  } as AgentSessionMeta
  const created = { ...source, id: 'created', title: '源会话 · 交接' } as AgentSessionMeta
  const messages: SDKMessage[] = [{
    type: 'assistant', uuid: 'old-document', _createdAt: 100,
    message: { role: 'assistant', content: [{ type: 'text', text: `## 旧文档\n${'旧内容'.repeat(200)}` }] },
  } as unknown as SDKMessage]
  const handoff = createCoreSessionHandoff({
    configDir: root,
    getMeta: id => id === 'source' ? source : undefined,
    readTail: async () => messages.slice(),
    writeDocument: async () => { onWrite(messages) },
    createSession: () => created,
    updateMeta: (_id, patch) => ({ ...created, ...patch }),
  })
  return { root, handoff }
}

test('Core 会话交接拒绝非 Pi 源会话：不起模型撰写、不新建会话', async () => {
  for (const agentRuntime of ['claude', undefined] as const) {
    let writes = 0
    let created = 0
    const source = { id: 'legacy', title: '旧会话', workspaceId: 'workspace', channelId: 'channel', modelId: 'legacy-model', agentRuntime } as AgentSessionMeta
    const handoff = createCoreSessionHandoff({
      configDir: mkdtempSync(join(tmpdir(), 'profer-handoff-reject-')),
      getMeta: id => id === 'legacy' ? source : undefined,
      readTail: async () => [],
      writeDocument: async () => { writes += 1 },
      createSession: () => { created += 1; throw new Error('不得新建') },
      updateMeta: (_id, patch) => ({ ...source, ...patch }),
    })
    await expect(handoff.handoff('legacy')).rejects.toThrow('仅可查看或导出')
    expect(writes).toBe(0)
    expect(created).toBe(0)
  }
})

test('Core 会话交接只认本轮撰写产生的文档，旧回复不能顶替', async () => {
  const { root, handoff } = handoffFixture(messages => {
    messages.push({
      type: 'assistant', uuid: 'new-document', _createdAt: Date.now(),
      message: { role: 'assistant', content: [{ type: 'text', text: `## 新交接\n${'新内容'.repeat(200)}` }] },
    } as unknown as SDKMessage)
  })
  try {
    const result = await handoff.handoff('source')
    expect(result.handoffSource).toBe('agent')
    expect(readFileSync(result.handoffPath, 'utf8')).toContain('## 新交接')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('Core 会话交接在本轮没有合格文档时回落转录，不会抓取更早的 assistant 回复', async () => {
  const { root, handoff } = handoffFixture(messages => {
    messages.push({
      type: 'assistant', uuid: 'short-reply', _createdAt: Date.now(),
      message: { role: 'assistant', content: [{ type: 'text', text: '好的' }] },
    } as unknown as SDKMessage)
  })
  try {
    const result = await handoff.handoff('source')
    expect(result.handoffSource).toBe('transcript')
    const document = readFileSync(result.handoffPath, 'utf8')
    expect(document).toContain('转录自动摘要（兜底）')
  } finally { rmSync(root, { recursive: true, force: true }) }
})
