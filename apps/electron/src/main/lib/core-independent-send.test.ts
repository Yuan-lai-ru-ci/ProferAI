import { expect, test } from 'bun:test'
import { CoreClient } from './core-client'
import { prepareIndependentCoreMessage } from './core-local-bridge'
import type { AgentSendInput } from '@profer/shared'

const session: import('./core-client').CoreSession = {
  id: 'fixture-session', title: 'Fixture', agentRuntime: 'pi', workspaceId: 'fixture-workspace',
  createdAt: 1, updatedAt: 1,
}
const channel: import('./core-client').CoreChannel = {
  id: 'fixture-channel', name: 'Fixture', provider: 'anthropic', baseUrl: 'https://fixture.invalid',
  enabled: true, agentRuntimes: ['pi', 'claude'], models: [{ id: 'fixture-model', name: 'Fixture', enabled: true }],
}
const input: AgentSendInput = {
  sessionId: session.id, workspaceId: session.workspaceId!, agentRuntime: 'pi', channelId: channel.id,
  modelId: 'fixture-model', userMessage: 'synthetic prompt', rawUserMessage: 'display prompt', uuid: 'fixture-uuid',
}

test.each(['pi', 'claude'] as const)('independent Core admits Pi without credentials and rejects retired history (%s)', async agentRuntime => {
  const pending = prepareIndependentCoreMessage({ ...input, agentRuntime }, {
    async getSessionDetail(id) { expect(id).toBe(session.id); return { session: { ...session, agentRuntime }, active: false } },
    async listChannels() { return [channel] },
  }, () => {})
  if (agentRuntime === 'claude') {
    await expect(pending).rejects.toThrow('仅可查看或导出')
    return
  }
  const prepared = await pending
  expect(prepared).toMatchObject({ channelId: channel.id, modelId: 'fixture-model', uuid: input.uuid, rawUserMessage: input.rawUserMessage })
  expect(prepared).not.toHaveProperty('credentials')
  expect(prepared.context?.trigger.id).toBe(`message:${session.id}:${input.uuid}`)
})

test.each([true, false])('Core 消息携带单轮 Skill 限制，仅兼容端可接收：%s', async supported => {
  const sent: unknown[] = []
  const client = new CoreClient({ baseUrl: 'http://127.0.0.1:1', token: 'fixture', fetchImpl: async (url, init) => {
    if (url.endsWith('/identity')) return Response.json({ capabilities: supported ? ['agent.turn-skills.v1'] : [] })
    sent.push(JSON.parse(String(init?.body)))
    return Response.json({ accepted: true, sessionId: session.id })
  } })
  const options = await prepareIndependentCoreMessage({ ...input, skipSkillsOnce: true }, {
    async getSessionDetail() { return { session, active: false } },
    async listChannels() { return [channel] },
  }, () => {})
  const send = client.sendMessage(session.id, input.userMessage, options)
  if (supported) {
    await send
    expect(sent[0]).toMatchObject({ skipSkillsOnce: true })
  } else {
    await expect(send).rejects.toThrow('不支持单轮关闭 Skill')
    expect(sent).toHaveLength(0)
  }
})

test.each([false, true])('组合限制只预检一次，不支持时不创建镜像也不发送：%s', async supported => {
  const calls: string[] = []
  const client = new CoreClient({ baseUrl: 'http://127.0.0.1:1', token: 'fixture', fetchImpl: async (url, init) => {
    if (url.endsWith('/identity')) {
      calls.push('identity')
      return Response.json({ capabilities: ['agent.turn-skills.v1', 'agent.work-contract.v1', ...(supported ? ['agent.turn-user-mcp.v1'] : [])] })
    }
    calls.push('send')
    expect(JSON.parse(String(init?.body))).toMatchObject({ skipUserMcpOnce: true, skipSkillsOnce: true })
    return Response.json({ accepted: true, sessionId: session.id })
  } })
  const options = await prepareIndependentCoreMessage({ ...input, skipUserMcpOnce: true, skipSkillsOnce: true }, {
    async getSessionDetail() { return { session, active: false } },
    async listChannels() { return [channel] },
  }, () => {})
  const send = client.sendMessage(session.id, input.userMessage, options, undefined, async () => { calls.push('mirror') })
  if (supported) await send
  else await expect(send).rejects.toThrow('不支持单轮跳过用户 MCP')
  expect(calls).toEqual(supported ? ['identity', 'mirror', 'send'] : ['identity'])
})

test('不支持工作约束能力时先拒绝，不镜像也不发送', async () => {
  const calls: string[] = []
  const client = new CoreClient({ baseUrl: 'http://127.0.0.1:1', token: 'fixture', fetchImpl: async url => { calls.push(new URL(url).pathname); return Response.json({ capabilities: [] }) } })
  const options = await prepareIndependentCoreMessage({ ...input, skipGoalOnce: true }, { async getSessionDetail() { return { session, active: false } }, async listChannels() { return [channel] } }, () => {})
  await expect(client.sendMessage(session.id, input.userMessage, options, undefined, async () => { calls.push('mirror') })).rejects.toThrow('工作约束')
  expect(calls).toEqual(['/identity'])
})

test('工作约束不接受自动化来源', async () => {
  const client = new CoreClient({ baseUrl: 'http://127.0.0.1:1', token: 'fixture', fetchImpl: async () => { throw new Error('unexpected request') } })
  await expect(client.sendMessage(session.id, input.userMessage, { skipGoalOnce: true, context: { trigger: { schemaVersion: 1, id: 'internal', kind: 'automation', actor: { type: 'automation' }, createdAt: 1 } } })).rejects.toThrow('仅支持手动发送')
})

test('independent local Core rejects a missing/disabled channel without credential fallback', async () => {
  const core = {
    async getSessionDetail() { return { session, active: false } },
    async listChannels() { return [] },
  }
  await expect(prepareIndependentCoreMessage(input, core, () => {})).rejects.toThrow('AGENT_CHANNEL_NOT_FOUND')
  await expect(prepareIndependentCoreMessage(input, {
    ...core, async listChannels() { return [{ ...channel, enabled: false }] },
  }, () => {})).rejects.toThrow('AGENT_CHANNEL_DISABLED')
})

test('independent local Core refuses a target changed while catalog is loading', async () => {
  let current = true
  await expect(prepareIndependentCoreMessage(input, {
    async getSessionDetail() { return { session, active: false } },
    async listChannels() { current = false; return [channel] },
  }, () => { if (!current) throw new Error('target changed') })).rejects.toThrow('target changed')
})
