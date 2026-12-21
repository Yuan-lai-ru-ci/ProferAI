// 本文件验收旧桌面 writer；新核默认与归属保护由 Core 专项测试覆盖。
process.env.PROFER_LOCAL_CORE_MODE = 'legacy'

/**
 * P2：headless / 自动化链补 SDK settings 内联透传（P1-8 的同类修复）。
 *
 * 锁住的行为：
 * 1. project 会话经 runtime 入口（`runRuntimeHeadlessEntry`）构造的 query，在 provider preparation
 *    产出的 Claude options 里必须带 `settings`，且 `plansDirectory` 与会话写入布局同值
 *    （相对项目根解析后 = `<storageDir>/.context`），`skipWebFetchPreflight` / `autoMemoryDirectory` 同磁盘 settings；
 * 2. managed 不传 `settings`（SDK 继续读 cwd 下的 `.claude/settings.json`，行为与改造前逐字一致）；
 * 3. automation 来源（同一入口、`triggeredBy: 'automation'`）同样生效；
 * 4. 只影响 Claude：Pi options 不出现 `settings`；权限模式等既有字段保持不变。
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { AgentRuntimeQuery } from '@profer/agent-runtime'

const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'profer-provider-settings-')))
const configRoot = join(sandbox, 'config')
process.env.PROFER_DEV = '1'
process.env.PROFER_CONFIG_DIR = configRoot

mock.module('electron', () => ({
  app: { getPath: () => configRoot, getName: () => 'profer-dev', isPackaged: false },
  safeStorage: { isEncryptionAvailable: () => false, encryptString: (value: string) => Buffer.from(value) },
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => undefined },
  dialog: {},
  nativeImage: { createFromBuffer: () => ({ isEmpty: () => true }) },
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

const { createAgentSession, resolveAgentSessionWriteLayout } = await import('./agent-session-manager')
const { getWorkspaceAutoMemoryDir } = await import('./agent-workspace-manager')
const { runRuntimeHeadlessEntry } = await import('./agent-runtime-entry')
const { createElectronProviderQueryPreparation } = await import('./agent-runtime-provider-preparation')
const { agentRuntimePolicyRuns } = await import('./agent-runtime-policy-snapshot')
const { invalidateWorkspaceLocation } = await import('./workspace-locator')

const workspacesIndexPath = join(configRoot, 'agent-workspaces.json')
const workspacesDir = join(configRoot, 'agent-workspaces')

afterAll(() => {
  rmSync(sandbox, { recursive: true, force: true })
})

beforeEach(() => {
  for (const file of [workspacesIndexPath, join(configRoot, 'agent-sessions.json')]) {
    rmSync(file, { force: true })
    rmSync(`${file}.bak`, { force: true })
    rmSync(`${file}.tmp`, { force: true })
  }
  rmSync(workspacesDir, { recursive: true, force: true })
  rmSync(join(sandbox, 'projects'), { recursive: true, force: true })
  invalidateWorkspaceLocation()
})

interface WorkspaceEntry {
  id: string
  name: string
  slug: string
  createdAt: number
  updatedAt: number
  type: string
  storageMode: string
  rootPath?: string
}

function writeWorkspacesIndex(workspaces: WorkspaceEntry[]): void {
  mkdirSync(dirname(workspacesIndexPath), { recursive: true })
  writeFileSync(workspacesIndexPath, JSON.stringify({ version: 4, workspaces }), 'utf-8')
  invalidateWorkspaceLocation()
}

function managedEntry(slug: string): WorkspaceEntry {
  return { id: `id-${slug}`, name: slug, slug, createdAt: 1, updatedAt: 1, type: 'personal', storageMode: 'managed' }
}

function projectEntry(slug: string, rootPath: string): WorkspaceEntry {
  return { id: `id-${slug}`, name: slug, slug, createdAt: 1, updatedAt: 1, type: 'personal', storageMode: 'project', rootPath }
}

function makeProject(name: string): string {
  const root = join(sandbox, 'projects', name)
  for (const file of ['src/a.ts', 'package.json']) {
    const full = join(root, file)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, `content:${file}\n`, 'utf-8')
  }
  // `.profer/memory` 是 project 工作区创建后的稳态落点（AUTO memory 目录），预建好避免用例误判污染。
  mkdirSync(join(root, '.profer', 'memory'), { recursive: true })
  return realpathSync(root)
}

/**
 * 走一次真实 runtime 入口，捕获宿主要交给 provider 的 query。
 *
 * 只替换 `run`（不启动 provider）与端口替身，其余（query 构造、策略挂载、持久化器、终态投影）
 * 都与生产同源，因此随后对 query 调 provider preparation 得到的就是 headless 链真实 provider options。
 */
async function captureHeadlessQuery(input: Record<string, unknown>, options: {
  cwd: string
  workspaceId: string
  workspaceSlug: string
  runtime?: 'claude' | 'pi'
}): Promise<AgentRuntimeQuery> {
  let captured: AgentRuntimeQuery | undefined
  await runRuntimeHeadlessEntry(
    input as never,
    { onEvent: () => undefined },
    {
      resolveRunContext: () => ({
        runtime: options.runtime ?? 'claude',
        cwd: options.cwd,
        toolAssemblyContext: {
          sessionId: input.sessionId,
          workspaceId: options.workspaceId,
          workspaceSlug: options.workspaceSlug,
          agentCwd: options.cwd,
        },
      }),
      run: (query: AgentRuntimeQuery) => {
        captured = query
        return {
          sessionId: query.sessionId,
          runtime: query.runtime,
          promise: Promise.resolve({ status: 'completed' as const }),
          stop: async () => undefined,
        }
      },
      sessions: {
        getMeta: () => undefined,
        appendMessages: () => undefined,
        updateMeta: () => undefined,
        getMessages: () => [],
      },
      messages: () => [],
      emitPlanModeEvent: () => undefined,
      onRunStarted: () => undefined,
      applyCompletionUnread: () => undefined,
      sink: { onError: () => undefined, onComplete: () => undefined },
    } as never,
  )
  agentRuntimePolicyRuns.releaseRun(String(input.sessionId))
  if (!captured) throw new Error('runtime 入口未把 query 交给 run')
  return captured
}

async function prepareProviderOptions(query: AgentRuntimeQuery): Promise<Record<string, unknown>> {
  return await createElectronProviderQueryPreparation().prepare(
    query,
    {
      credentials: { apiKey: 'fixture-key', baseUrl: undefined, provider: 'anthropic', forceBearerAuth: false },
      systemPrompt: 'prepared prompt',
    },
    new AbortController().signal,
  ) as Record<string, unknown>
}

describe('headless 链：Claude 引擎退役后 provider preparation 的单引擎契约', () => {
  test('Given project 的 Pi 会话 When headless 一轮准备 provider Then 不出现 Claude 专用 SDK options', async () => {
    const root = makeProject('settings-pi')
    writeWorkspacesIndex([projectEntry('p1', root)])
    const meta = createAgentSession('pi settings session', undefined, 'id-p1', undefined, 'pi', false)
    const layout = resolveAgentSessionWriteLayout('p1', meta.id)
    expect(layout.storageDir.startsWith(join(root, '.profer', 'sessions'))).toBe(true)

    const query = await captureHeadlessQuery(
      { sessionId: meta.id, userMessage: '继续', channelId: 'channel-1', workspaceId: 'id-p1', agentRuntime: 'pi', triggeredBy: 'user' },
      { cwd: root, workspaceId: 'id-p1', workspaceSlug: 'p1', runtime: 'pi' },
    )
    const options = await prepareProviderOptions(query)

    expect(query.runtime).toBe('pi')
    // Claude SDK 的内联 settings / CLI / env / sdkPermissionMode 都不再出现；
    // plansDirectory 仍落在会话存储布局里（Pi 通过 runtimeEnv / piTurnPrompt 同源）。
    expect('settings' in options).toBe(false)
    expect('sdkCliPath' in options).toBe(false)
    expect('sdkPermissionMode' in options).toBe(false)
    expect('allowDangerouslySkipPermissions' in options).toBe(false)
    expect('env' in options).toBe(false)
    expect(options.cwd).toBe(root)
  })

  test('Given project 的 Pi 会话带 plan 权限 When headless 准备 provider Then Pi 权限模式保留且无 Claude settings', async () => {
    const root = makeProject('settings-pi-plan')
    writeWorkspacesIndex([projectEntry('p2', root)])
    const meta = createAgentSession('pi plan session', undefined, 'id-p2', undefined, 'pi', false)

    const query = await captureHeadlessQuery(
      {
        sessionId: meta.id,
        userMessage: '继续',
        channelId: 'channel-1',
        workspaceId: 'id-p2',
        agentRuntime: 'pi',
        triggeredBy: 'user',
        permissionModeOverride: 'plan',
      },
      { cwd: root, workspaceId: 'id-p2', workspaceSlug: 'p2', runtime: 'pi' },
    )
    const options = await prepareProviderOptions(query)

    expect(query.runtime).toBe('pi')
    expect((options as { permissionMode?: string }).permissionMode).toBe('plan')
    expect('settings' in options).toBe(false)
    expect('sdkPermissionMode' in options).toBe(false)
  })

  test('Given 退役引擎 claude 的 query When provider preparation Then 直接拒绝，不产出任何 Claude SDK options', async () => {
    const root = makeProject('settings-claude')
    writeWorkspacesIndex([projectEntry('p3', root)])
    const meta = createAgentSession('session for retired-engine query', undefined, 'id-p3')
    const layout = resolveAgentSessionWriteLayout('p3', meta.id)

    await expect(prepareProviderOptions({
      sessionId: meta.id,
      runtime: 'claude',
      prompt: 'fixture',
      cwd: root,
      workspaceId: 'id-p3',
    })).rejects.toThrow('不支持指定的执行引擎')
    // 拒绝发生在任何设置构造之前；磁盘上不应出现 SDK 专用 settings 目录。
    expect(existsSync(join(root, '.claude'))).toBe(false)
    expect(layout.storageDir.startsWith(join(root, '.profer', 'sessions'))).toBe(true)
  })

  test('Given 退役引擎请求经 headless 入口 When 一轮运行 Then 在构造 query 前拒绝，不启动 provider', async () => {
    const root = makeProject('settings-claude-headless')
    writeWorkspacesIndex([projectEntry('p4', root)])
    const meta = { ...createAgentSession('legacy headless session', undefined, 'id-p4'), agentRuntime: 'claude' as const }
    let ran = false
    await expect(runRuntimeHeadlessEntry(
      { sessionId: meta.id, userMessage: '继续', channelId: 'channel-1', workspaceId: 'id-p4', triggeredBy: 'user' } as never,
      { onEvent: () => undefined },
      {
        resolveRunContext: () => ({
          runtime: 'pi',
          cwd: root,
          toolAssemblyContext: { sessionId: meta.id, workspaceId: 'id-p4', workspaceSlug: 'p4', agentCwd: root },
        }),
        run: () => {
          ran = true
          return { sessionId: meta.id, runtime: 'pi', promise: Promise.resolve({ status: 'completed' as const }), stop: async () => undefined }
        },
        sessions: { getMeta: () => meta, appendMessages: () => undefined, updateMeta: () => undefined, getMessages: () => [] },
        messages: () => [],
        emitPlanModeEvent: () => undefined,
        onRunStarted: () => undefined,
        applyCompletionUnread: () => undefined,
        sink: { onError: () => undefined, onComplete: () => undefined },
      } as never,
    )).rejects.toThrow('此历史会话仅可查看或导出')
    expect(ran).toBe(false)
    agentRuntimePolicyRuns.releaseRun(meta.id)
  })
})
