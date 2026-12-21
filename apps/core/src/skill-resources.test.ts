import { expect, test } from 'bun:test'
import { mkdtemp, mkdir, writeFile, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEffectiveAgentPresetPolicy } from '@profer/shared'
import { prepareCoreWorkspaceSkills } from './skill-resources'
import { parseCoreMessageOptions } from './message-input'
import { createCoreAgentRuntime } from './runtime'
import { importClaudeHistory } from './pi-query-fixture'
import { ModelRuntime, createScriptedTransport } from '../../../packages/agent-provider-pi/test/pi-scripted-transport'

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'profer-core-skills-'))
  const workspaceConfigDir = join(root, 'workspaces', 'fixture')
  await mkdir(join(workspaceConfigDir, 'skills', 'fixture-skill'), { recursive: true })
  await writeFile(join(workspaceConfigDir, 'skills', 'fixture-skill', 'SKILL.md'), '---\nname: fixture-skill\ndescription: Harmless fixture for checking Core resource routing\n---\n\nSKILL_BODY_SENTINEL. Do not execute any external action.\n')
  return { root, workspaceConfigDir, config: { host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces') } }
}

test('Core工作区Skill按白名单与实际工具依赖投影，禁用项不复制或泄露', async () => {
  const f = await fixture()
  try {
    const policy = createEffectiveAgentPresetPolicy({ id: 'fixture', name: 'fixture', description: 'fixture', isBuiltin: false, createdAt: 0, updatedAt: 0, skillSlugs: ['fixture-skill'] }, { presetId: 'fixture', presetScope: 'workspace', workspaceSlug: 'fixture' })
    const input = { ...f, sessionId: crypto.randomUUID(), runId: crypto.randomUUID(), policy, toolNames: ['Read'], prompt: '/skill:fixture-skill' }
    const result = await prepareCoreWorkspaceSkills(input)
    expect(result.loaded).toEqual(['fixture-skill'])
    expect(result.system).toContain('fixture-skill')
    expect(result.task).toContain('SKILL_BODY_SENTINEL')
    expect(await readdir(join(f.root, 'core-resources', input.sessionId, 'skill-projection', 'skills'))).toEqual(['fixture-skill'])
    const disabled = createEffectiveAgentPresetPolicy({ id: 'none', name: 'none', description: 'fixture', isBuiltin: false, createdAt: 0, updatedAt: 0, skillSlugs: [] }, { presetId: 'none', presetScope: 'builtin-meta' })
    const denied = await prepareCoreWorkspaceSkills({ ...input, runId: crypto.randomUUID(), policy: disabled })
    expect(denied.system).toBe('')
    expect(denied.loaded).toEqual([])
    expect(denied.task).toContain('not-found')
    await writeFile(join(f.workspaceConfigDir, 'skills', 'fixture-skill', 'profer-routing.json'), JSON.stringify({ requiredTools: ['missing_tool'] }))
    await expect(prepareCoreWorkspaceSkills({ ...input, runId: crypto.randomUUID() })).rejects.toThrow('依赖不可用')
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test('同一会话跨Run的Skill投影与system prompt完全稳定，不破坏prompt缓存前缀', async () => {
  const f = await fixture()
  try {
    const policy = createEffectiveAgentPresetPolicy({ id: 'fixture', name: 'fixture', description: 'fixture', isBuiltin: false, createdAt: 0, updatedAt: 0, skillSlugs: ['fixture-skill'] }, { presetId: 'fixture', presetScope: 'workspace', workspaceSlug: 'fixture' })
    const sessionId = crypto.randomUUID()
    const firstRun = crypto.randomUUID()
    const secondRun = crypto.randomUUID()
    const first = await prepareCoreWorkspaceSkills({ ...f, sessionId, runId: firstRun, policy, toolNames: ['Read'], prompt: '/skill:fixture-skill' })
    const second = await prepareCoreWorkspaceSkills({ ...f, sessionId, runId: secondRun, policy, toolNames: ['Read'], prompt: '/skill:fixture-skill' })
    // system prompt 中的 <skill_root> 绝对路径不能带每轮 runId，否则每轮都会从系统提示词起全量缓存失效。
    expect(first.system).toBe(second.system)
    expect(first.system).toContain(join(f.root, 'core-resources', sessionId, 'skill-projection', 'skills'))
    expect(first.system).not.toContain(firstRun)
    expect(first.system).not.toContain(secondRun)
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test.each([false, true])('Core 显式 Skill 引用经 Pi 真实装配进入查询，单轮跳过=%s', async skip => {
  const f = await fixture()
  const prototype = ModelRuntime.prototype as unknown as Record<string, unknown>
  const original = { stream: prototype.stream, streamSimple: prototype.streamSimple }
  const transport = createScriptedTransport([{ textChunks: ['fixture done'] }, { textChunks: ['fixture done two'] }])
  prototype.stream = transport.streamSimple; prototype.streamSimple = transport.streamSimple
  const runtime = createCoreAgentRuntime({ ...f.config, channels: [{ id: 'offline', name: 'offline', provider: 'anthropic', apiKey: 'unused', baseUrl: 'https://api.anthropic.com' }] })
  try {
    const project = join(f.root, 'skill-project')
    await mkdir(join(project, '.profer', 'skills', 'fixture-skill'), { recursive: true })
    await writeFile(join(project, '.profer', 'skills', 'fixture-skill', 'SKILL.md'), '---\nname: fixture-skill\ndescription: Harmless Core Pi resource fixture\n---\n\nCORE_PI_SKILL_REF_BODY_SENTINEL\n')
    const workspace = runtime.workspaces.bindProject({ rootPath: project }).workspace
    const session = runtime.sessions.create({ title: 'Pi skills', runtime: 'pi', workspaceId: workspace.id, channelId: 'offline', permissionMode: 'auto' })
    const trigger = { schemaVersion: 1 as const, id: 'fixture-user-message', createdAt: Date.now(), kind: 'user_message' as const, actor: { type: 'user' as const } }
    const options = parseCoreMessageOptions(skip ? { skipSkillsOnce: true, context: { trigger } } : { context: { trigger } }, true)
    // 运行中的冻结工作策略只在运行态可读（结束/预览回落到预设），用事件抓运行开始那一刻的快照。
    let runningSkipSkills: unknown
    runtime.subscribe(event => {
      if (event.sessionId === session.id && (event.payload as { type?: string })?.type === 'runtime_started') runningSkipSkills = runtime.getWorkPolicy(session)?.skipSkillsOnce
    })
    const handle = runtime.coordinator.run(runtime.createQuery(session, '/skill:fixture-skill inspect fixture', {
      ...options,
      ...(skip && { skipMemoryReadOnce: true, skipAutomationOnce: true, skipDelegationOnce: true }),
    }))
    expect(await handle.promise).toEqual({ status: 'completed' })
    expect(runningSkipSkills).toBe(skip ? true : undefined)
    // Pi 真实装配：Skill 目录与正文只在本轮未跳过时进入 system/user 文本。
    expect(String(transport.calls[0]?.systemPrompt).includes('<skill_catalog>')).toBe(!skip)
    expect(JSON.stringify(transport.calls[0]?.userTexts).includes('CORE_PI_SKILL_REF_BODY_SENTINEL')).toBe(!skip)
    if (skip) {
      const names = transport.calls[0]?.toolNames.map(name => name.split('__').at(-1)) ?? []
      expect(names).toContain('append_global_memory')
      for (const tool of ['read_global_memory', 'create_automation', 'delegate_agent']) expect(names).not.toContain(tool)
    }
    // 反例：显式 Claude 历史会话不得进入 provider。
    const claudeHistory = await importClaudeHistory(runtime, workspace.id, { title: 'claude history' })
    expect(claudeHistory.agentRuntime).toBe('claude')
    expect(() => runtime.createQuery(claudeHistory, '/skill:fixture-skill x')).toThrow('请新建 Pi 会话')
    expect(transport.calls).toHaveLength(1)
  } finally {
    await runtime.shutdown(); prototype.stream = original.stream; prototype.streamSimple = original.streamSimple; transport.releasePending()
    await rm(f.root, { recursive: true, force: true })
  }
})

test('Core Skill真实Pi请求中含摘要与显式正文，不需要模型联网', async () => {
  const f = await fixture()
  const prototype = ModelRuntime.prototype as unknown as Record<string, unknown>
  const original = { stream: prototype.stream, streamSimple: prototype.streamSimple }
  const transport = createScriptedTransport([{ textChunks: ['skip'] }, { textChunks: ['fixture done'] }, { textChunks: ['fixture done two'] }])
  prototype.stream = transport.streamSimple; prototype.streamSimple = transport.streamSimple
  const runtime = createCoreAgentRuntime({ ...f.config, channels: [{ id: 'offline', name: 'offline', provider: 'anthropic', apiKey: 'unused', baseUrl: 'https://api.anthropic.com' }] })
  try {
    // fixture目录不是已登记工作区；显式绑定项目目录，Core资源目录按项目.profer解析。
    const project = join(f.root, 'project')
    await mkdir(join(project, '.profer', 'skills', 'fixture-skill'), { recursive: true })
    await writeFile(join(project, '.profer', 'skills', 'fixture-skill', 'SKILL.md'), '---\nname: fixture-skill\ndescription: Harmless fixture for Core skill injection\n---\n\nCORE_PI_SKILL_BODY_SENTINEL\n')
    const workspace = runtime.workspaces.bindProject({ rootPath: project }).workspace
    const session = runtime.sessions.create({ title: 'skills fixture', runtime: 'pi', workspaceId: workspace.id, channelId: 'offline', modelId: 'claude-sonnet-4-5' })
    const options = parseCoreMessageOptions({
      context: { trigger: { schemaVersion: 1, id: 'pi-user', createdAt: 1, kind: 'user_message', actor: { type: 'user' } } },
      skipSkillsOnce: true, skipMemoryReadOnce: true, skipAutomationOnce: true, skipDelegationOnce: true,
    }, true)
    const skipped = runtime.coordinator.run(runtime.createQuery(session, '/skill:fixture-skill skip', options))
    expect(await skipped.promise).toEqual({ status: 'completed' })
    expect(transport.calls[0]?.systemPrompt).not.toContain('<skill_catalog>')
    expect(transport.calls[0]?.userTexts.join('\n')).not.toContain('CORE_PI_SKILL_BODY_SENTINEL')
    expect(runtime.getWorkPolicy(session)?.skills).toBeNull()
    expect(runtime.sessions.getMeta(session.id)).not.toHaveProperty('skipSkillsOnce')
    // 默认外部来源不能消费手动任务的限制。
    const handle = runtime.coordinator.run(runtime.createQuery(session, '/skill:fixture-skill read the fixture only', { skipSkillsOnce: true }))
    expect(await handle.promise).toEqual({ status: 'completed' })
    const inventories = transport.calls.map(call => call.toolNames.map(name => name.split('__').at(-1)))
    expect(inventories[0]).toContain('append_global_memory')
    for (const tool of ['read_global_memory', 'create_automation', 'delegate_agent']) {
      expect(inventories[0]).not.toContain(tool)
      expect(inventories[1]).toContain(tool)
    }
    expect(transport.calls[1]?.systemPrompt).toContain('<skill_catalog>')
    expect(transport.calls[1]?.systemPrompt).toContain('fixture-skill')
    expect(transport.calls[1]?.userTexts.join('\n')).toContain('CORE_PI_SKILL_BODY_SENTINEL')
    expect(transport.calls[1]?.userTexts.join('\n')).toContain('/skill:fixture-skill read the fixture only')
    // 同一会话的下一轮必须复用同一份 system prompt（skill_root 固定），否则每轮 prompt 缓存全量失效。
    const firstSystemPrompt = transport.calls[1]!.systemPrompt
    const resumed = runtime.sessions.getMeta(session.id) ?? session
    const secondHandle = runtime.coordinator.run(runtime.createQuery(resumed, '/skill:fixture-skill second turn'))
    expect(await secondHandle.promise).toEqual({ status: 'completed' })
    expect(transport.calls).toHaveLength(3)
    expect(transport.calls[2]?.systemPrompt).toBe(firstSystemPrompt)
  } finally {
    await runtime.shutdown(); prototype.stream = original.stream; prototype.streamSimple = original.streamSimple; transport.releasePending()
    await rm(f.root, { recursive: true, force: true })
  }
})
