import { expect, test } from 'bun:test'
import { openProgrammaticHost } from '../apps/core/src/programmatic-host'
import { createDemo } from '../apps/cli/src/tui/demo'
import { initialSession } from '../apps/cli/src/tui/source'
import { randomUUID } from 'node:crypto'

test('终端：真实 Pi 路由技能到 MCP，切换预设后撤销服务，重开同一个 ID 读取历史', async () => {
  const demo = await createDemo()
  const options = { configDir: demo.configDir, channels: demo.channels, interactive: true }
  let app = await openProgrammaticHost(options)
  try {
    const workspace = await app.workspaces.createManaged('Playground')
    await demo.seed(workspace.slug, workspace.id)
    const { session } = await initialSession({ app, demo, desktop: false }, {})
    expect(session.workspaceId).toBe(workspace.id)
    const { id } = session
    const before = await app.sessions.catalog(id)
    expect(before.skills.some(s => s.slug === 'ticket-check')).toBeTrue()
    expect(JSON.stringify(before)).not.toMatch(/apiKey|unused|127\.0\.0\.1|promptSections/)
    expect(before.mcp.map(m => m.name)).toEqual(['playground'])
    async function run() {
      const handle = await app.runs.start({ sessionId: id, prompt: '/skill:ticket-check', requestId: randomUUID() })
      for await (const event of handle.events) {
        if (event.type === 'permission_request') {
          const tool = (event.data as {toolName: string}).toolName
          await handle.respond(event.requestId!, { decision: tool.endsWith('playground__ticket') ? 'allow' : 'deny' })
        }
      }
      return handle.result()
    }
    expect((await run()).text).toContain('MCP 工具获取')
    expect((await app.sessions.catalog(id)).mcp[0]?.status).toContain('已连接')
    await app.sessions.restartMcp(id, 'playground')
    expect((await app.sessions.catalog(id)).mcp[0]?.status).toBe('按需连接')
    await expect(app.sessions.configure(id, { channelId: 'fake', modelId: 'not-enabled' })).rejects.toThrow('失效')
    // 思考档位：目录列出当前模型真实支持的选项，configure 生效且拒绝越界值。
    expect(before.thinking.level).toBeNull()
    expect(before.thinking.options).toContain('high')
    const thought = await app.sessions.configure(id, { openAIThinkingLevel: 'high' })
    expect(thought.openAIThinkingLevel).toBe('high')
    expect((await app.sessions.catalog(id)).thinking.level).toBe('high')
    await expect(app.sessions.configure(id, { openAIThinkingLevel: 'max' })).rejects.toThrow('失效')
    expect((await app.sessions.configure(id, { openAIThinkingLevel: null })).openAIThinkingLevel).toBeNull()
    // 会话改名：与桌面 /name 同源，写 title 后目录/会话回读能读到新标题。
    const renamed = await app.sessions.configure(id, { title: '重命名验证' })
    expect(renamed.title).toBe('重命名验证')
    expect((await app.sessions.get(id))?.title).toBe('重命名验证')
    await expect(app.sessions.configure(id, { title: '   ' })).rejects.toThrow('失效')
    // 权限模式：目录列出全部模式，configure 写入后会话元数据与投影读得到（标 user 来源）。
    expect(before.permission.options).toEqual(['auto', 'bypassPermissions', 'plan'])
    const planMode = await app.sessions.configure(id, { permissionMode: 'plan' })
    expect(planMode.permissionMode).toBe('plan')
    expect(planMode.permissionModeSource).toBe('user')
    expect((await app.sessions.catalog(id)).permission.mode).toBe('plan')
    expect((await app.sessions.configure(id, { permissionMode: 'auto' })).permissionMode).toBe('auto')
    const model = before.models[0]!
    await app.sessions.configure(id, { channelId: model.channelId, modelId: model.modelId })
    const presetReference = before.presets.find(p => p.reference.presetId === 'demo-reader')!.reference
    const updated = await app.sessions.configure(id, { presetReference })
    expect(updated.id).toBe(id)
    expect((await app.sessions.catalog(id)).mcp).toEqual([])
    await expect(app.sessions.restartMcp(id, 'playground')).rejects.toThrow('未启用')
    expect((await run()).text).toContain('没有加载 playground')
    await app.close()
    app = await openProgrammaticHost(options)
    // -c 续接不猜工作区：显式选回原工作区（多工作区下没选会被拒）。
    const resumed = await initialSession({ app, desktop: false }, { continue: true, workspace: workspace.id })
    expect(resumed.session.id).toBe(id)
    expect(resumed.session.presetReference).toEqual(presetReference)
    expect(JSON.stringify(await app.sessions.messages(id))).toContain('MCP 工具获取')
    await initialSession({ app, desktop: false }, { resume: true })
    expect(await app.sessions.list()).toHaveLength(1)
    // 分叉：从最后一条用户消息开新会话，源会话历史与消息都不变（/fork 与 /clone 走同一接口）。
    const forked = await app.sessions.fork(id)
    expect(forked.id).not.toBe(id)
    expect(forked.workspaceId).toBe(session.workspaceId)
    // 分叉应保留全部已完成轮次（锚点为最后一条 assistant 消息）。
    const sourceMessages = await app.sessions.messages(id) as { type?: string }[]
    const forkMessages = await app.sessions.messages(forked.id) as { type?: string }[]
    expect(forkMessages.filter(m => m.type === 'assistant').length).toBe(sourceMessages.filter(m => m.type === 'assistant').length)
    expect(JSON.stringify(forkMessages)).toContain('MCP 工具获取')
    expect(JSON.stringify(await app.sessions.messages(id))).toContain('MCP 工具获取')
    expect((await app.sessions.list()).map(s => s.id)).toEqual(expect.arrayContaining([id, forked.id]))
    // 回退：保留到指定 assistant 回复（inclusive），后面的消息被截掉；源会话仍可继续运行。
    const assistants = (await app.sessions.messages(id) as { type?: string; uuid?: string }[]).filter(m => m.type === 'assistant' && m.uuid)
    const beforeRewind = (await app.sessions.messages(id) as unknown[]).length
    const trimmed = await app.sessions.rewind(id, assistants[0]!.uuid)
    expect(trimmed.remainingMessages).toBeLessThan(beforeRewind)
    const afterRewind = await app.sessions.messages(id) as { type?: string; uuid?: string }[]
    expect(afterRewind.length).toBe(trimmed.remainingMessages)
    expect(afterRewind.at(-1)?.uuid).toBe(assistants[0]!.uuid)
  } finally { await app.close(); await demo.dispose() }
}, 30_000)
