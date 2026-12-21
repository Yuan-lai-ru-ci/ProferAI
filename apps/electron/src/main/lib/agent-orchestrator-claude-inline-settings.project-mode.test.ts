// 本文件验收旧桌面 writer；新核默认与归属保护由 Core 专项测试覆盖。
process.env.PROFER_LOCAL_CORE_MODE = 'legacy'

/**
 * P1-8（反向验收）：project 下的 `<storageDir>/.claude/settings.json` 已停写
 *
 * 旧事实链：Claude SDK 只从 **cwd** 下的 `.claude/settings.json` 读项目设置，所以宿主必须
 * 以 `ClaudeAgentQueryOptions.settings` 把 plansDirectory / autoMemoryDirectory /
 * skipWebFetchPreflight 内联下发。单引擎改造后 Claude Agent SDK 不再分发，这一整套
 * “SDK 专属设置 + 内联对象”已经没有消费者，必须停止生成，同时保住布局权限隔离。
 *
 * 本文件锁定四件事：
 * 1. 创建会话后不再生成 `<storageDir>/.claude/settings.json`（managed 与 project 都不生成）；
 * 2. plan 目录语义不变：`layout.plansDirectory` 仍是相对项目根的路径，解析回 `storageDir/.context`，
 *    计划文件落 `<storageDir>/.context/plan`，不在项目根的 `.context/plan`；
 * 3. managed 会话同样不生成 settings 文件，cwd 与 storageDir 一致；
 * 4. 源码守卫：旧编排器与 runtime provider preparation 都不再把 Claude 专属 `settings` 内联字段
 *    交给 provider，且 `agent-claude-inline-sdk-settings.ts` 不再是被产品引用的构造器。
 *
 * 边界说明：这里验证的是「宿主不再生成/传递什么」，**不**证明 SDK 真的读不到（无实机 E2E）；
 * 反向验收不做实机运行，只锁停写的产品契约。
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

mock.module('electron', () => ({
  app: { getPath: () => '', getName: () => 'profer-dev', isPackaged: false },
  safeStorage: { isEncryptionAvailable: () => false, encryptString: (value: string) => Buffer.from(value) },
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => undefined },
  dialog: {},
  nativeImage: {},
  nativeTheme: {},
  Notification: class {},
  powerMonitor: {},
  powerSaveBlocker: {},
  screen: {},
  shell: {},
  net: {},
  protocol: {},
  session: {},
  systemPreferences: {},
  View: class {},
  WebContentsView: class {},
}))

// 全路径先 realpath：macOS 上 /var → /private/var，否则 `relative(rootPath, storageDir)` 会算出假相对路径。
const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'profer-claude-inline-settings-')))
const configRoot = join(sandbox, 'config')
process.env.PROFER_DEV = '1'
process.env.PROFER_CONFIG_DIR = configRoot

const { createAgentSession, resolveAgentSessionCwd, resolveAgentSessionWriteLayout } = await import('./agent-session-manager')
const { invalidateWorkspaceLocation } = await import('./workspace-locator')

/**
 * 产品源码守卫（只读文本，不执行）。
 *
 * 为什么不直接 import `agent-orchestrator.ts`：它与 `agent-service.ts` 存在加载期循环
 * （service 在模块顶层 `new AgentOrchestrator(...)`），直接 import 会在 bun test 里抛
 * ReferenceError。这里改为读取真实源码文本做断言，验证生产源码本身。
 */
const orchestratorSource = readFileSync(new URL('./agent-orchestrator.ts', import.meta.url), 'utf8')
const providerPreparationSource = readFileSync(new URL('./agent-runtime-provider-preparation.ts', import.meta.url), 'utf8')

const workspacesIndexPath = join(configRoot, 'agent-workspaces.json')
const sessionsIndexPath = join(configRoot, 'agent-sessions.json')
const workspacesDir = join(configRoot, 'agent-workspaces')

afterAll(() => {
  rmSync(sandbox, { recursive: true, force: true })
})

beforeEach(() => {
  for (const file of [workspacesIndexPath, sessionsIndexPath]) {
    rmSync(file, { force: true })
    rmSync(`${file}.bak`, { force: true })
    rmSync(`${file}.tmp`, { force: true })
  }
  rmSync(workspacesDir, { recursive: true, force: true })
  rmSync(join(sandbox, 'projects'), { recursive: true, force: true })
  invalidateWorkspaceLocation()
})

interface RawWorkspace {
  id: string
  name: string
  slug: string
  createdAt: number
  updatedAt: number
  type: string
  storageMode: string
  rootPath?: string
}

function writeWorkspacesIndex(workspaces: RawWorkspace[]): void {
  mkdirSync(dirname(workspacesIndexPath), { recursive: true })
  writeFileSync(workspacesIndexPath, JSON.stringify({ version: 4, workspaces }), 'utf-8')
  invalidateWorkspaceLocation()
}

function managedEntry(slug: string): RawWorkspace {
  return { id: `id-${slug}`, name: slug, slug, createdAt: 1, updatedAt: 1, type: 'personal', storageMode: 'managed' }
}

function projectEntry(slug: string, rootPath: string): RawWorkspace {
  return {
    id: `id-${slug}`,
    name: slug,
    slug,
    createdAt: 1,
    updatedAt: 1,
    type: 'personal',
    storageMode: 'project',
    rootPath,
  }
}

/** 建一个已进入稳态的项目根（`.profer/memory` 是工作区创建后的真实状态）。 */
function makeProject(name: string): string {
  const root = join(sandbox, 'projects', name)
  for (const file of ['src/a.ts', 'package.json', '.profer/mcp.json']) {
    const full = join(root, file)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, `content:${file}\n`, 'utf-8')
  }
  mkdirSync(join(root, '.profer', 'memory'), { recursive: true })
  return realpathSync(root)
}

describe('project 下不再生成 Claude SDK 专属 settings（反向验收）', () => {
  test('Given project 会话 When 创建会话 Then 不写 .claude/settings.json，plan 布局仍解析回 storageDir/.context', () => {
    const root = makeProject('inline')
    writeWorkspacesIndex([projectEntry('p1', root), managedEntry('default')])

    const meta = createAgentSession('project session', undefined, 'id-p1', undefined, 'pi', false)
    const layout = resolveAgentSessionWriteLayout('p1', meta.id)
    expect(layout.storageDir.startsWith(join(root, '.profer', 'sessions'))).toBe(true)
    expect(layout.contextDir.startsWith(join(root, '.profer', 'sessions'))).toBe(true)

    // 反向验收：单引擎下不再生成 SDK 专属设置文件
    expect(existsSync(layout.claudeSettingsPath)).toBe(false)
    expect(existsSync(join(layout.storageDir, '.claude'))).toBe(false)

    // plan 目录语义不变：`plansDirectory` 相对项目根解析后正好是 storageDir/.context，
    // 于是计划文件落在 storageDir/.context/plan（不是 <root>/.context/plan）。
    expect(layout.plansDirectory).not.toBeUndefined()
    expect(resolve(root, layout.plansDirectory as string)).toBe(layout.contextDir)
    expect(layout.plansDir).toBe(join(layout.contextDir, 'plan'))
  })

  test('Given project 会话 When 写入布局准备执行 Then 不创建 .claude 目录也不写 settings', () => {
    const root = makeProject('inline-layout')
    writeWorkspacesIndex([projectEntry('p1', root), managedEntry('default')])

    const meta = createAgentSession('project session', undefined, 'id-p1', undefined, 'pi', false)
    const layout = resolveAgentSessionWriteLayout('p1', meta.id)

    expect(existsSync(layout.contextDir)).toBe(true)
    expect(existsSync(layout.plansDir)).toBe(true)
    expect(existsSync(layout.claudeSettingsPath)).toBe(false)
    expect(existsSync(join(layout.storageDir, '.claude'))).toBe(false)
  })

  test('Given managed 会话 When 创建会话 Then 不生成 settings 文件（布局值仍在），cwd 与 storageDir 一致', () => {
    writeWorkspacesIndex([managedEntry('default')])
    const meta = createAgentSession('managed session', undefined, 'id-default', undefined, 'pi', false)
    const layout = resolveAgentSessionWriteLayout('default', meta.id)
    const cwd = resolveAgentSessionCwd('default', meta.id)

    // managed：storageDir === cwd，且不再写 SDK 专属 `.claude/settings.json`
    expect(layout.storageDir).toBe(cwd)
    expect(layout.plansDirectory).toBe('.context')
    expect(layout.claudeSettingsPath).toBe(join(cwd, '.claude', 'settings.json'))
    expect(existsSync(layout.claudeSettingsPath)).toBe(false)
  })
})

describe('orchestrator 与 provider preparation 不再下发 Claude 专属 settings（源码守卫）', () => {
  test('Given 旧编排器源码 When 组装 provider 选项 Then 不再出现 claudeInlineSdkSettings / buildClaudeInlineSdkSettings', () => {
    expect(orchestratorSource).not.toContain('claudeInlineSdkSettings')
    expect(orchestratorSource).not.toContain('buildClaudeInlineSdkSettings')
    // 旧链仍保留 isPartialSDKMessage 等共享判断；只禁 SDK 专属 settings 内联。
    expect(orchestratorSource).not.toContain("...(agentRuntime === 'claude' && claudeInlineSdkSettings && { settings: claudeInlineSdkSettings }),")
  })

  test('Given runtime provider preparation 源码 When 组装 provider 选项 Then 不再带 Claude 专属 settings 字段', () => {
    expect(providerPreparationSource).not.toContain('buildClaudeInlineSdkSettings')
    expect(providerPreparationSource).not.toContain('claudeInlineSdkSettings')
  })

  test('Given 内联设置模块 When 读取产品引用 Then 不再被 orchestrator/provider 引用，专用模块已退役', () => {
    expect(existsSync(new URL('./agent-claude-inline-sdk-settings.ts', import.meta.url))).toBe(false)
    expect(orchestratorSource).not.toContain("from './agent-claude-inline-sdk-settings'")
  })
})
