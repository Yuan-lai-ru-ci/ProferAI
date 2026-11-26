import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCoreAgentRuntime } from './runtime'
import { loadCorePiVisualizationTools, type CoreVisualizationToolContext } from './visualization-tools'

const chart = {
  chartType: 'bar' as const, xKey: 'name', valueKey: 'value',
  series: [{ dataKey: 'value', label: '数量' }],
  data: [{ name: 'A', value: 1 }, { name: 'B', value: 2 }],
}

async function present(context: CoreVisualizationToolContext, input: Record<string, unknown> = { chart, title: '数量对比', summary: '两组数据对比' }) {
  const tools = await loadCorePiVisualizationTools(context)
  const tool = tools.find(item => item.name === 'present_visualization') as unknown as { execute: (...args: unknown[]) => Promise<unknown> }
  return await tool.execute('call-1', input, undefined, undefined, undefined) as { details: { visualization: { id: string; revision: string; title: string } } }
}

test('Core 可视化工具写入会话存储并由领域操作读取', async () => {
  const root = mkdtempSync(join(tmpdir(), 'profer-core-viz-'))
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces') })
  try {
    const workspace = runtime.workspaces.createManaged('可视化')
    const agentCwd = join(root, 'workspaces', workspace.slug)
    mkdirSync(agentCwd, { recursive: true })
    const session = runtime.sessions.create({ workspaceId: workspace.id, title: '可视化会话', runtime: 'claude' })
    const updates: Array<{ id: string }> = []
    const toolContext: CoreVisualizationToolContext = {
      context: { sessionId: session.id, agentCwd, storageDir: join(root, 'agent-visualizations', session.id), allowedRoots: [] },
      signal: new AbortController().signal,
      onUpdate: record => updates.push(record),
    }
    expect((await loadCorePiVisualizationTools(toolContext)).map(tool => tool.name)).toEqual(['present_visualization', 'inspect_visualization'])

    const record = (await present(toolContext)).details.visualization
    expect(record.title).toBe('数量对比')
    expect(updates).toEqual([record])

    const listed = await runtime.domainOperation('listVisualizations', [session.id]) as Array<{ id: string }>
    expect(listed.map(item => item.id)).toEqual([record.id])
    const content = await runtime.domainOperation('readVisualization', [session.id, record.id]) as { record: { id: string; revision: string }; html: string }
    expect(content.record.id).toBe(record.id)
    expect(content.html).toBe('')

    await runtime.domainOperation('saveVisualizationViewState', [session.id, record.id, content.record.revision, { selected: 'A' }])
    expect(await runtime.domainOperation('readVisualizationViewState', [session.id, record.id, content.record.revision])).toEqual({ selected: 'A' })

    await expect(runtime.domainOperation('listVisualizations', ['missing'])).rejects.toThrow('SESSION_NOT_FOUND')
    await expect(runtime.domainOperation('readVisualization', [session.id, 'not-a-uuid'])).rejects.toThrow('可视化 id 无效')
  } finally {
    await runtime.shutdown()
    rmSync(root, { recursive: true, force: true })
  }
})

test('计划模式禁止发布可视化，禁用项不注入', async () => {
  const root = mkdtempSync(join(tmpdir(), 'profer-core-viz-gate-'))
  try {
    const context: CoreVisualizationToolContext = {
      context: { sessionId: 'session-gate', agentCwd: root, storageDir: join(root, 'agent-visualizations', 'session-gate'), allowedRoots: [] },
      signal: new AbortController().signal,
      assertCanPresent: () => { throw new Error('计划模式不能公布可视化；请先完成计划审批') },
    }
    await expect(present(context)).rejects.toThrow('计划模式不能公布可视化')
    expect(await loadCorePiVisualizationTools({ ...context, disabledTools: ['present_visualization'] })).toHaveLength(1)
    expect(await loadCorePiVisualizationTools({ ...context, disabledTools: ['mcp__visualization__present_visualization', 'mcp__visualization__inspect_visualization'] })).toEqual([])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
