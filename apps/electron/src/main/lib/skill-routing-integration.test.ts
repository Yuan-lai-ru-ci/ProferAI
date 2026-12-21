import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DefaultResourceLoader, SettingsManager, AgentSession, ModelRuntime, SessionManager, loadSkillsFromDir } from '@earendil-works/pi-coding-agent'
import { Agent } from '@earendil-works/pi-agent-core'
import { createEffectiveAgentPresetPolicy } from '@profer/shared'
import { prepareAgentSkillRouting, buildSkillRuntimeOptions } from './skill-runtime-routing'
import { routeSkillsForTask } from './skill-routing'
import { createProferSkillsOverride, preparePromptWithProferSkills } from './adapters/pi-skill-resources'
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

async function prepare(slugs: string[]) {
  const root = mkdtempSync(join(tmpdir(), 'profer-skill-chain-'))
  roots.push(root)
  const skills = ['alpha', 'beta', 'pdf', 'automation'].map(slug => {
    const path = join(root, 'skills', slug)
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, 'SKILL.md'), `---\n"name": shared-name\ndescription: test skill\n---\nSECRET_${slug}\n`)
    // 依赖由模块自己声明：automation 组被预设关闭时，这个 Skill 必须整块不可用。
    if (slug === 'automation') writeFileSync(join(path, 'SKILL.json'), JSON.stringify({ schemaVersion: 1, dependencies: { toolGroups: ['automation'] } }))
    return { slug, name: 'shared-name', path, version: '1', scope: 'workspace' as const, actualSource: 'workspace' as const }
  })
  const policy = createEffectiveAgentPresetPolicy({ id: 'test', name: 'test', description: '', isBuiltin: false, createdAt: 0, updatedAt: 0, skillSlugs: slugs, disabledToolGroups: ['automation'] }, { presetId: 'test', presetScope: 'workspace', workspaceSlug: 'ws' }, { runtimeSupportsSubagents: true })
  const routing = await prepareAgentSkillRouting({ projection: { path: root, skills, diagnostics: [] }, policy, toolNames: ['Read', 'Bash'] })
  const runtime = buildSkillRuntimeOptions(routing, 'pi')
  const loader = new DefaultResourceLoader({ cwd: root, agentDir: root, noContextFiles: true, noExtensions: true, noSkills: true, additionalSkillPaths: [], settingsManager: SettingsManager.inMemory(), skillsOverride: createProferSkillsOverride(runtime.additionalSkillPaths, runtime.skillSlugs, loadSkillsFromDir) })
  await loader.reload()
  return { root, routing, runtime, loader }
}

describe('共享策略 → 实际 adapter/SDK Skill 链路', () => {
  test('同名 alpha/beta 仅允许 beta，Pi 只通过 Profer 路由正文', async () => {
    const { routing, runtime, loader } = await prepare(['beta', 'pdf', 'automation'])
    expect(runtime.skills).toEqual([])
    expect(runtime.skillMentions).toEqual([])
    expect(routing.snapshot.allowedSlugs).toEqual(['beta', 'pdf'])
    expect(loader.getSkills().skills).toEqual([])
    const route = routeSkillsForTask(routing.snapshot, { userMessage: '/skill:beta /skill:automation 合并 PDF 文件' })
    expect(route.prompt).toContain('SECRET_beta')
    expect(route.prompt).toContain('SECRET_pdf')
    expect(route.prompt).not.toContain('SECRET_automation')
    // 追加消息同样使用冻结快照，但按最新用户意图重选，不复用上一条推荐。
    const queued = routeSkillsForTask(routing.snapshot, { userMessage: '/skill:alpha 你好' })
    expect(queued.recommended).toEqual([])
    expect(queued.prompt).toContain('preset-denied')
    expect(queued.prompt).not.toContain('SECRET_')
  })
  test('方式 A 的实际 Pi system prompt 仅有 Profer catalog，SDK 不再发现或展开', async () => {
    const { root, routing } = await prepare(['beta', 'pdf', 'automation'])
    const runtime = buildSkillRuntimeOptions(routing, 'pi')
    expect(runtime.skills).toEqual([])
    expect(runtime.skillSlugs).toEqual([])
    expect(runtime.additionalSkillPaths).toEqual([])
    expect(runtime.plugins).toEqual([])
    expect(runtime.skillMentions).toEqual([])

    const loader = new DefaultResourceLoader({
      cwd: root, agentDir: root, noContextFiles: true, noExtensions: true, noSkills: true,
      noThemes: true, noPromptTemplates: true, appendSystemPrompt: [], additionalSkillPaths: [],
      settingsManager: SettingsManager.inMemory(),
      skillsOverride: createProferSkillsOverride(runtime.additionalSkillPaths, runtime.skillSlugs, loadSkillsFromDir),
      systemPromptOverride: () => runtime.skillCatalogPrompt,
    })
    await loader.reload()
    const modelRuntime = await ModelRuntime.create({
      authPath: join(root, 'test-auth.json'), modelsPath: null,
      modelsStorePath: join(root, 'model-cache'), refreshOnCreate: false, allowModelNetwork: false,
    })
    const makeSession = (resourceLoader: DefaultResourceLoader) => new AgentSession({
      agent: new Agent({ streamFn: () => { throw new Error('本测试禁止模型请求') } }),
      sessionManager: SessionManager.inMemory(), settingsManager: SettingsManager.inMemory(),
      cwd: root, resourceLoader, modelRuntime, initialActiveToolNames: ['read'],
    })
    const session = makeSession(loader)
    try {
      expect(session.systemPrompt).toContain('<skill_catalog>')
      expect(session.systemPrompt).not.toContain('<available_skills>')
      expect(session.systemPrompt.match(/<skill_catalog>/g)).toHaveLength(1)
      expect(session.systemPrompt).toContain('name="beta"')
      expect(session.systemPrompt).toContain('name="pdf"')
      expect(session.systemPrompt).not.toContain('name="automation"')
      expect(session.systemPrompt).not.toContain('SECRET_')
      const route = routeSkillsForTask(routing.snapshot, { userMessage: '/skill:beta', maxRecommendations: 0 })
      expect(route.prompt.match(/SECRET_beta/g)).toHaveLength(1)
      expect(route.prompt).not.toContain('SECRET_pdf')
      expect(await preparePromptWithProferSkills(loader, route.prompt, runtime.skillMentions)).toBe(route.prompt)
    } finally {
      session.dispose()
    }
  })

  test('全禁不会通过 loader 或 options 退回默认全部 Skill', async () => {
    const { routing, runtime, loader } = await prepare([])
    expect(runtime.skills).toEqual([])
    expect(runtime.skillSlugs).toEqual([])
    expect(loader.getSkills().skills).toEqual([])
    expect(routeSkillsForTask(routing.snapshot, { userMessage: '/skill:pdf' }).prompt).not.toContain('SECRET_pdf')
  })
})
