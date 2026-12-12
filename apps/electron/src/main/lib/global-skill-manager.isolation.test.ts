/**
 * 故障隔离：单个工作区不可用不得升级为「整个 Agent 不可用」。
 *
 * 2026-12-11 现场：外接盘被拔掉后，project 工作区的中央 runtimeDir 仍在
 * `~/.profer/agent-workspaces/<slug>/`，技能枚举把该 slug 当 managed 工作区，
 * `getAgentWorkspacePath()` 抛 WorkspaceRootMissingError，经
 * `ensureGlobalSkillSystemReady` 穿到每一个工作区的首轮 run —— 结果是不在那个盘上的
 * 项目也发不出消息。
 *
 * 本文件锁两条契约：
 * 1. 技能系统初始化（seed / 迁移 / 旧路由侧车）永不抛错，失败只降级并等下一轮重试；
 * 2. 单工作区的 Skill 投影失败时 `prepareRuntimeSkillsSafe` 返回 undefined，调用方继续跑本轮。
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const configRoot = mkdtempSync(join(tmpdir(), 'profer-skill-isolation-'))
process.env.PROFER_CONFIG_DIR = configRoot

const {
  configureGlobalSkillSystem,
  ensureGlobalSkillSystemReady,
  prepareRuntimeSkillsSafe,
  __resetGlobalSkillRoots,
} = await import('./global-skill-manager')

const indexPath = join(configRoot, 'agent-workspaces.json')
const bundleRoot = join(configRoot, 'bundle', 'default-skills')

afterAll(() => {
  delete process.env.PROFER_CONFIG_DIR
  rmSync(configRoot, { recursive: true, force: true })
})

beforeEach(() => {
  rmSync(indexPath, { force: true })
  rmSync(join(configRoot, 'agent-workspaces'), { recursive: true, force: true })
  rmSync(join(configRoot, 'global-skills'), { recursive: true, force: true })
  rmSync(bundleRoot, { recursive: true, force: true })
  mkdirSync(bundleRoot, { recursive: true })
  __resetGlobalSkillRoots()
})

function writeIndex(workspaces: Array<Record<string, unknown>>): void {
  mkdirSync(configRoot, { recursive: true })
  writeFileSync(indexPath, JSON.stringify({ version: 4, workspaces }), 'utf-8')
}

const offlineProject = {
  id: 'id-gone',
  name: '学万物',
  slug: 'workspace-1796652165914',
  createdAt: 1,
  updatedAt: 1,
  type: 'personal',
  storageMode: 'project',
  rootPath: join(configRoot, 'ejected-volume', '学万物'),
}

describe('技能系统故障隔离', () => {
  test('Given 离线 project 工作区的中央 runtimeDir 仍在 When 初始化 Then 不抛错且工作区被跳过', () => {
    // 真实形态：项目卷被拔掉，但会话运行数据目录还留在中央。
    mkdirSync(join(configRoot, 'agent-workspaces', offlineProject.slug, 'sessions'), { recursive: true })
    writeIndex([offlineProject])
    configureGlobalSkillSystem(bundleRoot)

    expect(() => ensureGlobalSkillSystemReady()).not.toThrow()
  })

  test('Given 项目根缺失 When 取该工作区的运行时 Skill 投影 Then 返回 undefined 而不是抛错', () => {
    mkdirSync(join(configRoot, 'agent-workspaces', offlineProject.slug, 'sessions'), { recursive: true })
    writeIndex([offlineProject])
    configureGlobalSkillSystem(bundleRoot)

    expect(() => prepareRuntimeSkillsSafe(offlineProject.slug)).not.toThrow()
    expect(prepareRuntimeSkillsSafe(offlineProject.slug)).toBeUndefined()
  })

  test('Given 健康 managed 工作区 When 取 Skill 投影 Then 正常返回且不因离线工作区受影响', () => {
    mkdirSync(join(configRoot, 'agent-workspaces', offlineProject.slug, 'sessions'), { recursive: true })
    writeIndex([
      offlineProject,
      { id: 'id-ok', name: 'profer', slug: 'profer', createdAt: 1, updatedAt: 1, type: 'personal', storageMode: 'managed' },
    ])
    configureGlobalSkillSystem(bundleRoot)

    expect(() => ensureGlobalSkillSystemReady()).not.toThrow()
    const projection = prepareRuntimeSkillsSafe('profer')
    expect(projection).toBeDefined()
    expect(projection!.path).toContain(join('agent-workspaces', 'profer'))
    expect(Array.isArray(projection!.skills)).toBe(true)
  })

  test('Given 未指定工作区 When 取 Skill 投影 Then 直接 undefined（不猜工作区）', () => {
    expect(prepareRuntimeSkillsSafe(undefined)).toBeUndefined()
  })
})
