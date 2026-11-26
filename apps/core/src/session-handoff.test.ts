import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SDKMessage } from '@profer/shared'
import { createCoreAgentRuntime } from './runtime'

test('Core 会话交接：无可用模型时按转录兜底，并沿用执行前提', async () => {
  const root = mkdtempSync(join(tmpdir(), 'profer-core-handoff-'))
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces') })
  try {
    expect(runtime.domainOperation.capabilities('owner')).toContain('domain.createHandoffSession.v1')
    expect(runtime.domainOperation.capabilities('paired')).not.toContain('domain.createHandoffSession.v1')

    const workspace = runtime.workspaces.createManaged('交接工作区')
    const attached = join(root, 'attached-fixture')
    mkdirSync(attached, { recursive: true })
    const source = runtime.sessions.create({ workspaceId: workspace.id, title: '长会话', runtime: 'claude' })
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
  } finally {
    await runtime.shutdown()
    rmSync(root, { recursive: true, force: true })
  }
})
