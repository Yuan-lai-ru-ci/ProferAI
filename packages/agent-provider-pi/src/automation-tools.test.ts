import { describe, expect, test } from 'bun:test'
import type { AutomationToolOperations } from '@profer/agent-runtime/automation-tool-operations'
import type { Automation, CreateAutomationInput, UpdateAutomationInput } from '@profer/shared'
import { buildPiAutomationToolDefinitions } from './automation-tools'

function fixtureSdk() {
  return { defineTool: <T>(definition: T): T => definition } as unknown as Parameters<typeof buildPiAutomationToolDefinitions>[0]
}

function automation(agentRuntime?: 'pi' | 'claude'): Automation {
  return {
    id: agentRuntime === 'claude' ? 'legacy-claude' : agentRuntime === 'pi' ? 'current-pi' : 'legacy-missing',
    name: 'offline fixture', prompt: 'offline only', active: false, scheduleType: 'interval', intervalMinutes: 10,
    ...(agentRuntime !== undefined ? { agentRuntime } : {}), channelId: 'fixture', modelId: 'claude-sonnet-4-5', workspaceId: 'workspace',
    ...(agentRuntime === 'claude' ? { dispatchBlockReason: '已停止的旧任务' } : {}),
    createdAt: 1, updatedAt: agentRuntime === 'claude' ? 2 : 1, nextRunAt: 1, runCount: 0, runHistory: [],
  }
}

function fixture() {
  const items = [automation(), automation('claude'), automation('pi')]
  const creates: CreateAutomationInput[] = []
  const updates: UpdateAutomationInput[] = []
  const operations: AutomationToolOperations = {
    listAutomations: () => items,
    getAutomation: id => items.find(item => item.id === id),
    createAutomation: input => {
      creates.push(input)
      return { ...automation(input.agentRuntime), id: 'created', name: input.name, agentRuntime: input.agentRuntime }
    },
    updateAutomation: input => {
      updates.push(input)
      const existing = items.find(item => item.id === input.id)
      if (!existing) return undefined
      Object.assign(existing, input)
      return existing
    },
    deleteAutomation: () => false,
    runAutomationNow: async () => undefined,
    broadcastAutomationsChanged: () => undefined,
    getAgentSessionMeta: () => undefined,
  }
  const tools = buildPiAutomationToolDefinitions(fixtureSdk(), {
    sessionId: 'current-session', workspaceId: 'workspace', channelId: 'fixture', modelId: 'fixture',
  }, operations)
  const tool = (name: string) => {
    const definition = tools.find(item => item.name === name)
    if (!definition) throw new Error(`missing fixture tool: ${name}`)
    return definition.execute as unknown as (callId: string, params: unknown) => Promise<{ details?: unknown }>
  }
  return {
    items, creates, updates, tools, list: () => tool('mcp__automation__list_automations'),
    get: () => tool('mcp__automation__get_automation'), create: () => tool('mcp__automation__create_automation'),
    update: () => tool('mcp__automation__update_automation'),
  }
}

describe('Pi automation tool projection and input contract', () => {
  test('list/get preserve missing engines as missing, Claude as Claude, and Pi as Pi', async () => {
    const f = fixture()
    const listed = (await f.list()('call-list', {})).details as { automations: Array<Record<string, unknown>> }
    expect(listed.automations).toHaveLength(3)
    expect(listed.automations[0]).not.toHaveProperty('runHistory')
    const withHistory = await f.list()('with-history', { includeHistory: true })
    expect(withHistory.details).toMatchObject({ automations: f.items.map(() => expect.objectContaining({ runHistory: [] })) })
    expect(listed.automations.map(item => item.agentRuntime)).toEqual([undefined, 'claude', 'pi'])
    expect(listed.automations[0]).not.toHaveProperty('agentRuntime')
    expect(listed.automations[1]).toMatchObject({ id: 'legacy-claude', dispatchBlockReason: '已停止的旧任务' })
    expect(listed.automations[2]?.agentRuntime).toBe('pi')
    const read = (await f.get()('call-get', { id: 'legacy-missing' })).details as { automation: Record<string, unknown> }
    expect(read.automation).not.toHaveProperty('agentRuntime')
    expect(read.automation.agentRuntime).toBeUndefined()
    expect(read.automation).toMatchObject({ id: 'legacy-missing' })
    const legacy = (await f.get()('call-get-claude', { id: 'legacy-claude' })).details as { automation: Record<string, unknown> }
    expect(legacy.automation).toMatchObject({ id: 'legacy-claude', agentRuntime: 'claude', dispatchBlockReason: '已停止的旧任务' })
    expect(f.items).toHaveLength(3)
  })

  test('create and update schemas expose Pi only', () => {
    const f = fixture()
    const schema = (name: string) => f.tools.find(item => item.name === name)?.parameters as { properties?: Record<string, unknown>; required?: string[] }
    for (const name of ['mcp__automation__create_automation', 'mcp__automation__update_automation']) {
      const runtime = schema(name).properties?.agentRuntime
      expect(JSON.stringify(runtime)).toContain('"const":"pi"')
      expect(JSON.stringify(runtime)).not.toContain('"const":"claude"')
      expect(schema(name).required ?? []).not.toContain('agentRuntime')
    }
    expect(JSON.stringify(schema('mcp__automation__update_automation').properties?.agentRuntime)).toContain('不会自动修复')
  })

  test('explicit legacy or unknown engine rejects before create/update, while explicit Pi repairs', async () => {
    const f = fixture()
    for (const agentRuntime of ['claude', 'bogus'] as const) {
      const beforeCreate = f.creates.length
      await expect(f.create()('call-create-invalid', { name: 'fixture', prompt: 'offline', scheduleType: 'interval', intervalMinutes: 10, agentRuntime })).rejects.toThrow('非法的 agentRuntime')
      expect(f.creates).toHaveLength(beforeCreate)
    }
    const beforeUpdate = f.updates.length
    await expect(f.update()('call-update-invalid', { id: 'legacy-missing', agentRuntime: 'claude' })).rejects.toThrow('非法的 agentRuntime')
    expect(f.updates).toHaveLength(beforeUpdate)
    await f.update()('call-update-fix', { id: 'legacy-claude', agentRuntime: 'pi' })
    expect(f.updates.at(-1)?.agentRuntime).toBe('pi')
    expect(f.items.find(item => item.id === 'legacy-claude')?.agentRuntime).toBe('pi')
  })

  test('create omission stores Pi; update omission leaves legacy missing or Claude unchanged', async () => {
    const f = fixture()
    await f.create()('call-create-default', { name: 'new fixture', prompt: 'offline', scheduleType: 'interval', intervalMinutes: 10 })
    expect(f.creates).toHaveLength(1)
    expect(f.creates[0]?.agentRuntime).toBe('pi')
    for (const id of ['legacy-missing', 'legacy-claude']) {
      const target = f.items.find(item => item.id === id)
      await f.update()('call-update-omit', { id, name: 'offline rename' })
      expect(f.updates.at(-1)?.agentRuntime).toBeUndefined()
      expect(f.updates.at(-1)).not.toHaveProperty('agentRuntime')
      expect(f.items.find(item => item.id === id)).toBe(target)
      expect(target?.agentRuntime).toBe(id === 'legacy-claude' ? 'claude' : undefined)
      expect(target?.name).toBe('offline rename')
    }
  })
})
