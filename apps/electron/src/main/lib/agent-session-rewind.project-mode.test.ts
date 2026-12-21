// 本文件验收旧桌面 writer；新核默认与归属保护由 Core 专项测试覆盖。
process.env.PROFER_LOCAL_CORE_MODE = 'legacy'

/**
 * P1-1 回归：project 工作区的「回退到此处 / 清空对话」必须把文件快照恢复到项目根，
 * 不能写到中央会话存储目录（storageDir）。
 *
 * 背景：`rewindFilesFromSnapshot` 的 `cwd` 是快照相对路径的基准 + 允许写入根。
 * project 下 cwd = rootPath，storageDir = `~/.profer/agent-workspaces/<slug>/sessions/<sid>`。
 * 两者混用会让「回退」在中央目录里写出一棵影子目录，而用户项目文件没有变化（还报成功）。
 *
 * managed 侧同时保留一条对照用例：cwd === storageDir，行为与改造前逐字一致。
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

mock.module('electron', () => ({
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => undefined },
  app: { getPath: () => '', isPackaged: false },
  clipboard: { readText: () => '', writeText: () => undefined },
  dialog: {},
  nativeImage: {},
  nativeTheme: {},
  Notification: class {},
  powerMonitor: {},
  powerSaveBlocker: {},
  safeStorage: {},
  screen: {},
  shell: {},
  systemPreferences: {},
}))

const sandbox = mkdtempSync(join(tmpdir(), 'profer-project-rewind-'))
const configRoot = join(sandbox, 'config')
process.env.PROFER_DEV = '1'
process.env.PROFER_CONFIG_DIR = configRoot

const { invalidateWorkspaceLocation } = await import('./workspace-locator')

const INDEX_PATH = join(configRoot, 'agent-workspaces.json')
const PROJECT_SLUG = 'ws-project'
const MANAGED_SLUG = 'ws-managed'
const PROJECT_WORKSPACE_ID = 'ws-project-id'
const MANAGED_WORKSPACE_ID = 'ws-managed-id'

type Orchestrator = {
  rewindSession: (
    sessionId: string,
    assistantMessageUuid?: string,
  ) => Promise<{ remainingMessages: number; fileRewind?: { canRewind: boolean; error?: string; filesChanged?: string[] } }>
}

// 每个用例用带 cache key 的独立模块实例：agent-service 在模块初始化时就 new 了
// AgentOrchestrator，两个模块的静态循环依赖会撑到「Cannot access before initialization」。
let orchestrator: Orchestrator
let sessions: typeof import('./agent-session-manager')
let configPaths: typeof import('./config-paths')

let projectRoot = ''

afterAll(() => {
  rmSync(sandbox, { recursive: true, force: true })
})

beforeEach(async () => {
  rmSync(configRoot, { recursive: true, force: true })
  mkdirSync(configRoot, { recursive: true })
  projectRoot = realpathSync(mkdtempSync(join(sandbox, 'proj-')))
  writeIndex([
    {
      id: PROJECT_WORKSPACE_ID,
      name: 'project',
      slug: PROJECT_SLUG,
      createdAt: 1,
      updatedAt: 1,
      type: 'personal',
      storageMode: 'project',
      rootPath: projectRoot,
    },
    { id: MANAGED_WORKSPACE_ID, name: 'managed', slug: MANAGED_SLUG, createdAt: 1, updatedAt: 1, type: 'personal' },
  ])

  const cacheKey = `${Date.now()}-${Math.random()}`
  const { AgentOrchestrator } = await import(`./agent-orchestrator?project-rewind=${cacheKey}`)
  sessions = await import(`./agent-session-manager?project-rewind=${cacheKey}`)
  configPaths = await import(`./config-paths?project-rewind=${cacheKey}`)
  orchestrator = new AgentOrchestrator({} as never, { on: () => {}, emit: () => {} } as never) as never
})

function writeIndex(workspaces: Array<Record<string, unknown>>): void {
  mkdirSync(configRoot, { recursive: true })
  writeFileSync(INDEX_PATH, JSON.stringify({ version: 4, workspaces }), 'utf-8')
  invalidateWorkspaceLocation()
}

function seedProferMessages(sessionId: string, lines: unknown[]): void {
  // 按会话实际布局写入（project 在项目 .profer/sessions/<sid>/messages.jsonl）。
  const filePath = configPaths.getAgentSessionMessagesPath(sessionId)
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, lines.map((line) => JSON.stringify(line)).join('\n') + '\n', 'utf-8')
}

const userMsg = (uuid: string, text: string) => ({ type: 'user', uuid, message: { content: [{ type: 'text', text }] } })
const assistantMsg = (uuid: string) => ({ type: 'assistant', uuid, message: { content: [{ type: 'text', text: '回复' }] } })

/**
 * 写一份真实的 Pi transcript（header + entry 链）+ 把 entry 绑定写进会话元数据。
 *
 * entry 语义与 `agent-session-manager.rewindPiSession` 一致：回退按目标消息 uuid 对应的
 * entry 截断 Pi transcript（header + 祖先链），并同步截断 Profer 展示 JSONL。
 */
function writePiTranscript(sessionId: string, piSessionId: string): string {
  // project 会话的 Pi transcript 随项目走（<root>/.profer/sessions/<sid>/pi）；managed 在 sdk-config 下。
  const dir = configPaths.getPiTranscriptDirForSession(sessionId)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `2026-07-20T00-00-00-000Z_${piSessionId}.jsonl`)
  const entries = [
    JSON.stringify({ type: 'session', version: 3, id: piSessionId, cwd: projectRoot }),
    JSON.stringify({ id: 'entry-0', parentId: null, type: 'message', message: { role: 'user', content: '第一问' } }),
    JSON.stringify({ id: 'entry-1', parentId: 'entry-0', type: 'message', message: { role: 'assistant', content: 'a-1' } }),
    JSON.stringify({ id: 'entry-2', parentId: 'entry-1', type: 'message', message: { role: 'user', content: '第二问' } }),
    JSON.stringify({ id: 'entry-3', parentId: 'entry-2', type: 'message', message: { role: 'assistant', content: 'a-2' } }),
  ]
  writeFileSync(file, entries.join('\n') + '\n', 'utf-8')
  return file
}

function createPiSession(workspaceId: string): { sessionId: string; piSessionFile: string } {
  const meta = sessions.createAgentSession('rewind', undefined, workspaceId, undefined, 'pi')
  const piSessionFile = writePiTranscript(meta.id, `pi-rewind-${meta.id}`)
  sessions.updateAgentSessionMeta(meta.id, {
    piSessionFile,
    piEntryBindings: { 'a-1': 'entry-1', 'a-2': 'entry-3' },
  })
  seedProferMessages(meta.id, [userMsg('u-1', '第一问'), assistantMsg('a-1'), userMsg('u-2', '第二问'), assistantMsg('a-2')])
  return { sessionId: meta.id, piSessionFile }
}

function writeProjectFile(relativePath: string, content: string): string {
  const fullPath = join(projectRoot, relativePath)
  mkdirSync(join(fullPath, '..'), { recursive: true })
  writeFileSync(fullPath, content, 'utf-8')
  return fullPath
}

describe('project：回退到此处 / 清空对话（Pi：会话截断 + 文件回退交给 git）', () => {
  test('Given 项目会话 When 回退到此处 Then 对话与 Pi transcript 截断到锚点，文件回退明确降级（git）且中央目录不出现影子文件', async () => {
    const { sessionId, piSessionFile } = createPiSession(PROJECT_WORKSPACE_ID)
    const projectFile = writeProjectFile('src/app.ts', 'NEW CONTENT AFTER EDIT')
    const storageDir = configPaths.getAgentSessionWorkspacePath(PROJECT_SLUG, sessionId)

    const result = await orchestrator.rewindSession(sessionId, 'a-1')

    // 对话与 Pi transcript 都截断到锚点（u-1 / a-1 两条）。
    expect(result.remainingMessages).toBe(2)
    expect(sessions.getAgentSessionSDKMessages(sessionId).map((m) => (m as { uuid?: string }).uuid)).toEqual(['u-1', 'a-1'])
    const keptPi = readFileSync(piSessionFile, 'utf-8').split('\n').filter(Boolean).map((line) => (JSON.parse(line) as { id?: string }).id)
    expect(keptPi).toEqual(['pi-rewind-' + sessionId, 'entry-0', 'entry-1'])
    // project 模式不创建文件检查点；文件回退交给 git（明确降级，不静默假成功）。
    expect(result.fileRewind?.canRewind).toBe(false)
    expect(result.fileRewind?.error).toBe('项目模式下文件回退由 git 负责，本次仅回退对话')
    // 关键回归断言：cwd 不是 storageDir，项目文件未被 Pi 对话回退改动，中央目录不能出现影子文件。
    expect(readFileSync(projectFile, 'utf-8')).toBe('NEW CONTENT AFTER EDIT')
    expect(existsSync(join(storageDir, 'src', 'app.ts'))).toBe(false)
  })

  test('Given 项目会话 When 清空对话 Then 对话与 Pi transcript 清空，存储目录仍干净', async () => {
    const { sessionId, piSessionFile } = createPiSession(PROJECT_WORKSPACE_ID)
    writeProjectFile('src/app.ts', 'EDITED IN SESSION')
    const storageDir = configPaths.getAgentSessionWorkspacePath(PROJECT_SLUG, sessionId)

    const result = await orchestrator.rewindSession(sessionId)

    expect(result.remainingMessages).toBe(0)
    expect(sessions.getAgentSessionSDKMessages(sessionId)).toEqual([])
    const piLines = readFileSync(piSessionFile, 'utf-8').split('\n').filter(Boolean)
    expect(piLines).toHaveLength(1)
    expect((JSON.parse(piLines[0]!) as { type?: string }).type).toBe('session')
    expect(result.fileRewind?.canRewind).toBe(false)
    expect(result.fileRewind?.error).toBe('项目模式下文件回退由 git 负责，本次仅清空对话')
    expect(existsSync(join(storageDir, 'src', 'app.ts'))).toBe(false)
  })

  test('Given 项目根已不可用 When 回退 Then 直接报错，不静默改到用户主目录', async () => {
    const { sessionId } = createPiSession(PROJECT_WORKSPACE_ID)
    writeIndex([
      {
        id: PROJECT_WORKSPACE_ID,
        name: 'project',
        slug: PROJECT_SLUG,
        createdAt: 1,
        updatedAt: 1,
        type: 'personal',
        storageMode: 'project',
        rootPath: join(sandbox, 'missing-project'),
      },
    ])

    // 项目目录不存在时存储目录解析会抛 WorkspaceRootMissingError（与改造前一致），
    // 断言重点是「报错而不是回落到 homedir 执行文件恢复」。
    await expect(orchestrator.rewindSession(sessionId, 'a-1')).rejects.toThrow('项目目录不存在')
  })
})

describe('工作区已被移除的会话：不把用户主目录当 cwd', () => {
  test('Given 会话还挂着已移除的 workspaceId When 回退 Then 对话仍截断，文件恢复明确降级', async () => {
    const { sessionId } = createPiSession('ws-removed-project')
    // 索引里删掉这个工作区（project 移除 = 只删索引，会话保留）
    writeIndex([
      { id: MANAGED_WORKSPACE_ID, name: 'managed', slug: MANAGED_SLUG, createdAt: 1, updatedAt: 1, type: 'personal' },
    ])

    const result = await orchestrator.rewindSession(sessionId, 'a-1')

    expect(result.remainingMessages).toBe(2)
    expect(result.fileRewind?.canRewind).toBe(false)
    expect(result.fileRewind?.error).toBeString()
  })
})

describe('managed：cwd 仍等于会话存储目录（零回归）', () => {
  test('Given managed 会话 When 回退到此处 Then 文件恢复到会话目录（旧行为）', async () => {
    const meta = sessions.createAgentSession('rewind', undefined, MANAGED_WORKSPACE_ID, undefined, 'pi')
    const sessionId = meta.id
    const storageDir = configPaths.getAgentSessionWorkspacePath(MANAGED_SLUG, sessionId)
    mkdirSync(join(storageDir, 'src'), { recursive: true })
    writeFileSync(join(storageDir, 'src', 'app.ts'), 'ORIGINAL AT TURN 1', 'utf-8')
    // Pi 每轮开始前保存文件基线，绑定到该轮的 entry；回退按这个基线恢复文件。
    const { createPiFileCheckpoint } = await import('./pi-file-checkpoint')
    const checkpoint = createPiFileCheckpoint(sessionId, storageDir, configPaths.getPiCheckpointsDir())
    writeFileSync(join(storageDir, 'src', 'app.ts'), 'EDITED', 'utf-8')
    const piSessionFile = writePiTranscript(sessionId, `pi-rewind-${sessionId}`)
    sessions.updateAgentSessionMeta(sessionId, {
      piSessionFile,
      piEntryBindings: { 'a-1': 'entry-1', 'a-2': 'entry-3' },
      piFileCheckpoints: { 'entry-1': checkpoint.path },
    })
    seedProferMessages(sessionId, [userMsg('u-1', '第一问'), assistantMsg('a-1'), userMsg('u-2', '第二问'), assistantMsg('a-2')])

    const result = await orchestrator.rewindSession(sessionId, 'a-1')

    expect(result.fileRewind?.canRewind).toBe(true)
    expect(readFileSync(join(storageDir, 'src', 'app.ts'), 'utf-8')).toBe('ORIGINAL AT TURN 1')
    expect(existsSync(join(projectRoot, 'src', 'app.ts'))).toBe(false)
  })
})

describe('Pi transcript 回退授权边界', () => {
  test('Given 锚点缺失的绑定 When 回退 Then 拒绝且不改写 project 文件', async () => {
    const { sessionId, piSessionFile } = createPiSession(PROJECT_WORKSPACE_ID)
    // 把目标 a-1 的绑定抹掉：回退应失败（不能静默退到更早一轮）。
    sessions.updateAgentSessionMeta(sessionId, { piEntryBindings: { 'a-2': 'entry-3' } })
    writeProjectFile('src/app.ts', 'EDITED')
    const piBefore = readFileSync(piSessionFile, 'utf-8')
    const msgsBefore = sessions.getAgentSessionSDKMessages(sessionId)

    await expect(orchestrator.rewindSession(sessionId, 'a-1')).rejects.toThrow()
    expect(readFileSync(piSessionFile, 'utf-8')).toBe(piBefore)
    expect(sessions.getAgentSessionSDKMessages(sessionId)).toHaveLength(msgsBefore.length)
  })
})
