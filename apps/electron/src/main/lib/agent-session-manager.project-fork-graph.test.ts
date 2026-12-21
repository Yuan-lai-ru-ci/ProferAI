// 本文件验收旧桌面 writer；新核默认与归属保护由 Core 专项测试覆盖。
process.env.PROFER_LOCAL_CORE_MODE = 'legacy'

/**
 * project 会话 fork 后的任务图落点。
 *
 * 旧实现 `copyTruncatedGraphJsonl` 写死 `getAgentSessionsDir()`，project 会话 fork 后
 * 图被写到中央目录：新会话读不到（任务图空白），中央还多出一份影子文件。
 * 退役 Claude 后唯一可执行原生 fork 是 Pi：用真实 `@earendil-works/pi-coding-agent`
 * 走一遍 entry binding → branched session → fork 的链，不 mock 任何 SDK。
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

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

const sandbox = mkdtempSync(join(tmpdir(), 'profer-project-fork-graph-'))
const configRoot = join(sandbox, 'config')
process.env.PROFER_DEV = '1'
process.env.PROFER_CONFIG_DIR = configRoot

const {
  createAgentSession,
  forkAgentSession,
  updateAgentSessionMeta,
} = await import('./agent-session-manager')
const { appendGraphEvent, loadGraph } = await import('./project-graph-service')
const { getAgentSessionGraphPath, getPiTranscriptDirForSession } = await import('./config-paths')
const { invalidateWorkspaceLocation } = await import('./workspace-locator')

const indexPath = join(configRoot, 'agent-workspaces.json')
const sessionsIndexPath = join(configRoot, 'agent-sessions.json')

afterAll(() => {
  rmSync(sandbox, { recursive: true, force: true })
})

beforeEach(() => {
  for (const file of [indexPath, sessionsIndexPath]) {
    rmSync(file, { force: true })
    rmSync(`${file}.bak`, { force: true })
    rmSync(`${file}.tmp`, { force: true })
  }
  rmSync(join(configRoot, 'agent-workspaces'), { recursive: true, force: true })
  rmSync(join(sandbox, 'projects'), { recursive: true, force: true })
  invalidateWorkspaceLocation()
})

function makeProject(name: string): string {
  const root = join(sandbox, 'projects', name)
  mkdirSync(join(root, '.profer', 'sessions'), { recursive: true })
  writeFileSync(join(root, 'README.md'), '# project\n', 'utf-8')
  return realpathSync(root)
}

function writeWorkspaces(workspaces: Array<Record<string, unknown>>): void {
  mkdirSync(dirname(indexPath), { recursive: true })
  writeFileSync(indexPath, JSON.stringify({ version: 4, workspaces }), 'utf-8')
  invalidateWorkspaceLocation()
}

interface PiTranscriptEntryInput {
  id: string
  parentId: string | null
  role: 'user' | 'assistant'
  text: string
}

/** 真实 Pi session JSONL：header + 两条 message entry（SDK 可解析的格式）。 */
function writePiTranscript(filePath: string, sessionId: string, cwd: string, entries: PiTranscriptEntryInput[]): void {
  const timestamp = new Date().toISOString()
  const lines = [
    JSON.stringify({ type: 'session', version: 3, id: sessionId, timestamp, cwd }),
    ...entries.map((entry) => JSON.stringify({
      type: 'message',
      id: entry.id,
      parentId: entry.parentId,
      timestamp,
      message: {
        role: entry.role,
        content: [{ type: 'text', text: entry.text }],
        ...(entry.role === 'assistant'
          ? { provider: 'fixture', model: 'fixture', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, stopReason: 'stop' }
          : {}),
      },
    })),
  ]
  writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf-8')
}

/** 只读探测：派生 session 里是否已携带源任务图（缺失时应为空图）。 */
function forkGraphNodeSubject(forkedId: string): string | undefined {
  return loadGraph(forkedId).nodes['task-1']?.subject
}

/** 旧 Claude 历史文件夹具：直接落索引，绕开当前版本拒绝 claude 创建的入口。 */
function writeLegacyClaudeIndexEntry(workspaceId: string): string {
  const id = 'legacy-claude-session'
  mkdirSync(configRoot, { recursive: true })
  writeFileSync(sessionsIndexPath, JSON.stringify({
    version: 1,
    sessions: [{
      id,
      title: '旧 Claude 历史',
      workspaceId,
      agentRuntime: 'claude',
      agentRuntimeLocked: true,
      sdkSessionId: 'claude-sdk-session',
      createdAt: 1,
      updatedAt: 1,
    }],
  }, null, 2), 'utf-8')
  return id
}

describe('project 会话 fork 的任务图落点', () => {
  test('Given project Pi 会话 When fork Then 图路径指向 fork 自己的项目数据目录，不写中央目录', async () => {
    const root = makeProject('fork-project')
    writeWorkspaces([{
      id: 'id-p1', name: 'p1', slug: 'p1', createdAt: 1, updatedAt: 1,
      type: 'personal', storageMode: 'project', rootPath: root,
    }])

    const source = createAgentSession('source', undefined, 'id-p1', undefined, 'pi')
    const piFile = join(getPiTranscriptDirForSession(source.id), '2026-12-20T19-00-00-000Z_pi-source.jsonl')
    mkdirSync(dirname(piFile), { recursive: true })
    writePiTranscript(piFile, 'pi-source-session', root, [
      { id: 'entry-0', parentId: null, role: 'user', text: 'fork me' },
      { id: 'entry-1', parentId: 'entry-0', role: 'assistant', text: 'forked answer' },
    ])
    updateAgentSessionMeta(source.id, {
      sdkSessionId: 'pi-source-session',
      piSessionFile: piFile,
      piEntryBindings: { 'assistant-1': 'entry-1' },
    })
    appendGraphEvent(source.id, {
      type: 'task_created',
      taskId: 'task-1',
      timestamp: 1,
      payload: { subject: 'fork me', description: '', dependsOn: [] },
    })

    const forked = await forkAgentSession({ sessionId: source.id, upToMessageUuid: 'assistant-1' })

    // 真实 Pi fork：新会话是 Pi 运行时，且带自己的原生 transcript。
    expect(forked.agentRuntime).toBe('pi')
    expect(forked.sdkSessionId).toBeTruthy()
    expect(forked.sdkSessionId).not.toBe('pi-source-session')
    expect(forked.piSessionFile).toBeTruthy()
    expect(existsSync(forked.piSessionFile!)).toBe(true)

    // 图路径必须落在 fork 自己的项目数据目录，而不是中央目录的影子文件。
    const destGraphPath = getAgentSessionGraphPath(forked.id)
    expect(destGraphPath).toBe(join(root, '.profer', 'sessions', forked.id, `${forked.id}-graph.jsonl`))
    expect(existsSync(join(configRoot, 'agent-sessions', `${forked.id}-graph.jsonl`))).toBe(false)

    expect(existsSync(destGraphPath)).toBe(true)
    expect(forkGraphNodeSubject(forked.id)).toBe('fork me')
  })

  // 旧 Claude 历史只读：不再提供 Claude 原生 fork；反向验证拒绝发生在创建 fork 会话/图之前。
  test('Given 旧 Claude 历史文件夹具 When 请求 fork Then 拒绝且不写任何 fork 图文件', async () => {
    const root = makeProject('legacy-claude-project')
    writeWorkspaces([{
      id: 'id-p1', name: 'p1', slug: 'p1', createdAt: 1, updatedAt: 1,
      type: 'personal', storageMode: 'project', rootPath: root,
    }])

    const legacyId = writeLegacyClaudeIndexEntry('id-p1')
    // 夹具落盘后确认索引确实只读回了退役 runtime，再请求 fork。
    expect(JSON.parse(await Bun.file(sessionsIndexPath).text()).sessions[0].agentRuntime).toBe('claude')

    await expect(forkAgentSession({ sessionId: legacyId })).rejects.toThrow('此历史会话仅可查看或导出')
    expect(existsSync(join(root, '.profer', 'sessions', legacyId, `${legacyId}-graph.jsonl`))).toBe(false)
    expect(existsSync(join(configRoot, 'agent-sessions', `${legacyId}-graph.jsonl`))).toBe(false)
  })
})
