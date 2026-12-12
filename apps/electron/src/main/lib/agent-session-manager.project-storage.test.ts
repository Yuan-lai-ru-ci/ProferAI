// 本文件验收旧桌面 writer；新核默认与归属保护由 Core 专项测试覆盖。
process.env.PROFER_LOCAL_CORE_MODE = 'legacy'

/**
 * P0：会话消息/任务图/Harness 按会话布局落盘
 *
 * 锁住三条不变量：
 * - project 会话的消息写进 `<root>/.profer/sessions/<sid>/messages.jsonl`；
 * - managed 会话保持 `~/.profer/agent-sessions/<sid>.jsonl` 不变；
 * - 跨工作区迁移时消息文件跟着会话走，迁移后仍能读回。
 */
import { afterAll, beforeEach, describe, expect, test, mock } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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

const sandbox = mkdtempSync(join(tmpdir(), 'profer-project-session-storage-'))
const configRoot = join(sandbox, 'config')
process.env.PROFER_DEV = '1'
process.env.PROFER_CONFIG_DIR = configRoot

const {
  appendAgentMessage,
  appendSDKMessages,
  createAgentSession,
  getAgentSessionMeta,
  getAgentSessionSDKMessages,
  ensureProjectDraftAgentSession,
  moveSessionToWorkspace,
  updateAgentSessionMeta,
  resolveMessageBlobs,
} = await import('./agent-session-manager')
const { createAgentPreset, rebindAgentSessionPreset } = await import('./agent-preset-manager')
const { getAgentSessionGraphPath, getAgentSessionMessagesPath, getAgentSessionWorkspacePath, getPiHarnessEventsPath, getPiTranscriptDirForSession } = await import('./config-paths')
const { resolvePiTranscriptPath } = await import('./pi-session-files')
const { appendGraphEvent } = await import('./project-graph-service')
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
  rmSync(join(configRoot, 'agent-sessions'), { recursive: true, force: true })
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

function projectEntry(slug: string, rootPath: string): Record<string, unknown> {
  return { id: `id-${slug}`, name: slug, slug, createdAt: 1, updatedAt: 1, type: 'personal', storageMode: 'project', rootPath }
}

function managedEntry(slug: string): Record<string, unknown> {
  return { id: `id-${slug}`, name: slug, slug, createdAt: 1, updatedAt: 1, type: 'personal', storageMode: 'managed' }
}

/** 写一个只含单个自定义预设、并把它设为默认的工作区预设文件。 */
function writePresetFile(slug: string, presetId: string): void {
  const dir = join(configRoot, 'agent-workspaces', slug)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'agent-presets.json'), JSON.stringify({
    presets: [{ id: presetId, name: presetId, isBuiltin: false, version: '1.0.0', createdAt: 1, updatedAt: 1 }],
    defaultPresetId: presetId,
    defaultPresetReference: { presetId, presetScope: 'workspace', workspaceSlug: slug },
    disabledGlobalPresetIds: [],
    disabledWorkspacePresetIds: [],
  }), 'utf-8')
}

function appendUserMessage(sessionId: string, text: string): void {
  appendAgentMessage(sessionId, { id: `m-${text}`, role: 'user', content: text, createdAt: Date.now() })
}

describe('会话存储布局', () => {
  test('Given 委派父级为 auto When 用户试图持久化 bypass Then 写盘前拒绝且 revision 不变', () => {
    writeWorkspaces([managedEntry('default')])
    const parent = createAgentSession('parent', undefined, 'id-default', undefined, 'pi', false, 'standard')
    updateAgentSessionMeta(parent.id, { permissionMode: 'auto', permissionModeSource: 'user' })
    const child = createAgentSession('child', undefined, 'id-default', undefined, 'pi', false, 'standard')
    const before = updateAgentSessionMeta(child.id, { sourceDelegationId: 'delegation-fixture', parentSessionId: parent.id, permissionMode: 'plan', permissionModeSource: 'preset' })
    expect(() => updateAgentSessionMeta(child.id, { permissionMode: 'bypassPermissions', permissionModeSource: 'user' })).toThrow('父级权限上限')
    expect(getAgentSessionMeta(child.id)?.revision).toBe(before.revision)
    expect(getAgentSessionMeta(child.id)?.permissionMode).toBe('plan')
    expect(updateAgentSessionMeta(child.id, { permissionMode: 'auto', permissionModeSource: 'user' }).permissionMode).toBe('auto')
  })

  test('Given project 工作区 When 新建会话并写消息 Then 落在项目 .profer/sessions/<sid>/messages.jsonl', () => {
    const root = makeProject('p1')
    writeWorkspaces([projectEntry('p1', root), managedEntry('default')])

    const session = createAgentSession('project session', undefined, 'id-p1', undefined, 'pi', false, 'standard')
    appendUserMessage(session.id, 'hello-project')

    const messagesPath = join(root, '.profer', 'sessions', session.id, 'messages.jsonl')
    expect(getAgentSessionMeta(session.id)?.storageLayout).toBe('project')
    expect(getAgentSessionMessagesPath(session.id)).toBe(messagesPath)
    expect(existsSync(messagesPath)).toBe(true)
    expect(readFileSync(messagesPath, 'utf-8')).toContain('hello-project')

    // 全局目录不应出现该会话的消息文件
    expect(existsSync(join(configRoot, 'agent-sessions', `${session.id}.jsonl`))).toBe(false)
    expect(getAgentSessionSDKMessages(session.id).length).toBe(1)

    // 任务图与 Harness 账本同布局
    expect(dirname(getAgentSessionGraphPath(session.id))).toBe(dirname(messagesPath))
    expect(dirname(getPiHarnessEventsPath(session.id))).toBe(dirname(messagesPath))
  })

  test('Given project 会话 When 运行时追加 SDKMessage Then 也落在项目消息文件', () => {
    const root = makeProject('p-runtime')
    writeWorkspaces([projectEntry('p-runtime', root), managedEntry('default')])

    const session = createAgentSession('runtime messages', undefined, 'id-p-runtime', undefined, 'pi', false, 'standard')
    appendSDKMessages(session.id, [{
      type: 'assistant',
      uuid: 'a-runtime',
      message: { content: [{ type: 'text', text: 'runtime-write' }] },
    }] as never)

    const projectPath = join(root, '.profer', 'sessions', session.id, 'messages.jsonl')
    expect(existsSync(projectPath)).toBe(true)
    expect(readFileSync(projectPath, 'utf-8')).toContain('runtime-write')
    // 运行时写入也不能在中央目录留下影子文件
    expect(existsSync(join(configRoot, 'agent-sessions', `${session.id}.jsonl`))).toBe(false)
    expect(getAgentSessionSDKMessages(session.id).length).toBe(1)
  })

  test('Given managed 工作区 When 新建会话并写消息 Then 保持全局 agent-sessions 布局', () => {
    writeWorkspaces([managedEntry('default')])

    const session = createAgentSession('managed session', undefined, 'id-default', undefined, 'pi', false, 'standard')
    appendUserMessage(session.id, 'hello-managed')

    const messagesPath = join(configRoot, 'agent-sessions', `${session.id}.jsonl`)
    expect(getAgentSessionMeta(session.id)?.storageLayout).toBe('managed')
    expect(getAgentSessionMessagesPath(session.id)).toBe(messagesPath)
    expect(existsSync(messagesPath)).toBe(true)
    expect(readFileSync(messagesPath, 'utf-8')).toContain('hello-managed')
  })

  test('Given managed 会话 When 迁移到 project 工作区 Then 消息文件跟着搬，历史仍可读', () => {
    const root = makeProject('p2')
    writeWorkspaces([projectEntry('p2', root), managedEntry('default')])

    const session = createAgentSession('move me', undefined, 'id-default', undefined, 'pi', false, 'standard')
    appendUserMessage(session.id, 'before-move')

    const oldPath = join(configRoot, 'agent-sessions', `${session.id}.jsonl`)
    expect(existsSync(oldPath)).toBe(true)

    const moved = moveSessionToWorkspace(session.id, 'id-p2')
    const newPath = join(root, '.profer', 'sessions', session.id, 'messages.jsonl')

    expect(moved.storageLayout).toBe('project')
    expect(getAgentSessionMessagesPath(session.id)).toBe(newPath)
    expect(existsSync(newPath)).toBe(true)
    expect(existsSync(oldPath)).toBe(false)
    expect(getAgentSessionSDKMessages(session.id).map((message) => message.type)).toContain('user')

    appendUserMessage(session.id, 'after-move')
    expect(readFileSync(newPath, 'utf-8')).toContain('after-move')
  })

  test('Given 会话带着源工作区的预设引用 When 移动到另一个工作区 Then 预设引用重绑到目标工作区', () => {
    // 现场回归：chat→agent 迁移/移动工作区后，会话仍带 `workspace/<源slug>` 的预设引用，
    // 发送时用目标工作区上下文解析 → 报「预设不存在: workspace/<id>」，会话从此发不出去。
    writeWorkspaces([managedEntry('ws-a'), managedEntry('ws-b')])
    writePresetFile('ws-a', 'preset-a')
    writePresetFile('ws-b', 'preset-b')

    const session = createAgentSession('carry preset', undefined, 'id-ws-a', undefined, 'pi', false, 'preset-a')
    expect(getAgentSessionMeta(session.id)?.presetReference).toMatchObject({ presetId: 'preset-a', presetScope: 'workspace', workspaceSlug: 'ws-a' })

    const moved = moveSessionToWorkspace(session.id, 'id-ws-b')

    // 目标工作区没有同 id 预设：回退到目标工作区的默认预设，绝不能继续带着源工作区的引用。
    expect(moved.presetReference?.presetId).toBe('preset-b')
    expect(moved.presetReference?.presetScope).toBe('workspace')
    expect(moved.presetReference?.workspaceSlug).toBe('ws-b')
    expect(moved.presetId).toBe('preset-b')
    expect(getAgentSessionMeta(session.id)?.presetReference?.workspaceSlug).toBe('ws-b')
  })

  test('Given 会话带着目标工作区也存在的同名预设 When 移动 Then 保留同一预设 id 并改绑作用域', () => {
    writeWorkspaces([managedEntry('ws-a'), managedEntry('ws-b')])
    writePresetFile('ws-a', 'shared-preset')
    writePresetFile('ws-b', 'shared-preset')

    const session = createAgentSession('twin preset', undefined, 'id-ws-a', undefined, 'pi', false, 'shared-preset')
    const moved = moveSessionToWorkspace(session.id, 'id-ws-b')

    expect(moved.presetReference).toMatchObject({ presetId: 'shared-preset', presetScope: 'workspace', workspaceSlug: 'ws-b' })
    expect(moved.permissionModeSource).toBe('preset')
  })

  test('Given 会话带附件 When 移动到另一个工作区 Then 附件引用跟着会话目录重写，用户项目文件不动', () => {
    // 回归：整目录 rename 会把附件文件带走，但 meta.attachedFiles 与消息里的绝对路径
    // 仍指向旧目录（已不存在）——附件 chip 与 [附件] 路径全部失效。
    writeWorkspaces([managedEntry('ws-a'), managedEntry('ws-b')])
    const session = createAgentSession('附件会话', undefined, 'id-ws-a', undefined, 'pi', false, 'standard')
    const oldDir = getAgentSessionWorkspacePath('ws-a', session.id)
    mkdirSync(join(oldDir, 'attachments'), { recursive: true })
    const oldAttachment = join(oldDir, 'attachments', 'pic.png')
    writeFileSync(oldAttachment, 'bytes', 'utf-8')
    // 用户自己加进工作区的文件：不属于会话目录，迁移不该改写它
    const userFile = join(configRoot, 'agent-workspaces', 'ws-a', 'notes.md')
    writeFileSync(userFile, 'notes', 'utf-8')
    updateAgentSessionMeta(session.id, { attachedFiles: [oldAttachment, userFile] })
    appendAgentMessage(session.id, {
      id: 'msg-attach',
      role: 'user',
      content: `看图\n\n[附件] pic.png（${oldAttachment}）`,
      createdAt: 1,
      attachments: [{ filename: 'pic.png', path: oldAttachment, mediaType: 'image/png' }],
    })

    const moved = moveSessionToWorkspace(session.id, 'id-ws-b')
    const newDir = getAgentSessionWorkspacePath('ws-b', session.id)

    expect(existsSync(join(newDir, 'attachments', 'pic.png'))).toBe(true)
    expect(moved.attachedFiles).toContain(join(newDir, 'attachments', 'pic.png'))
    expect(moved.attachedFiles).toContain(userFile)

    const raw = readFileSync(getAgentSessionMessagesPath(session.id), 'utf-8')
    expect(raw).not.toContain(oldDir)
    expect(raw).toContain(join(newDir, 'attachments', 'pic.png'))
  })

  test('Given project 会话 When 解析 Pi transcript Then 落在会话数据目录的 pi/ 下', () => {
    const root = makeProject('p3')
    writeWorkspaces([projectEntry('p3', root), managedEntry('default')])

    const projectSession = createAgentSession('project pi', undefined, 'id-p3', undefined, 'pi', false, 'standard')
    const managedSession = createAgentSession('managed pi', undefined, 'id-default', undefined, 'pi', false, 'standard')

    const projectPiDir = getPiTranscriptDirForSession(projectSession.id)
    expect(projectPiDir).toBe(join(root, '.profer', 'sessions', projectSession.id, 'pi'))
    expect(getPiTranscriptDirForSession(managedSession.id)).toBe(join(configRoot, 'sdk-config', 'sessions', 'pi'))

    // 模拟 Pi SDK 在该目录写入 transcript：resolvePiTranscriptPath 应能按 header 找到
    mkdirSync(projectPiDir, { recursive: true })
    const transcript = join(projectPiDir, '2026-11-04T00-00-00-000Z_sdk-1.jsonl')
    writeFileSync(transcript, `${JSON.stringify({ type: 'session', id: 'sdk-1' })}\n`, 'utf-8')
    expect(resolvePiTranscriptPath('sdk-1', undefined, { rootDir: projectPiDir, force: true })).toBe(transcript)
  })

  test('Given project 会话 When 迁移回 managed Then 消息搬回全局 agent-sessions', () => {
    const root = makeProject('p4')
    writeWorkspaces([projectEntry('p4', root), managedEntry('default')])

    const session = createAgentSession('move back', undefined, 'id-p4', undefined, 'pi', false, 'standard')
    appendUserMessage(session.id, 'in-project')
    const projectMessages = join(root, '.profer', 'sessions', session.id, 'messages.jsonl')
    expect(existsSync(projectMessages)).toBe(true)

    const moved = moveSessionToWorkspace(session.id, 'id-default')
    const globalMessages = join(configRoot, 'agent-sessions', `${session.id}.jsonl`)

    expect(moved.storageLayout).toBe('managed')
    expect(existsSync(globalMessages)).toBe(true)
    expect(readFileSync(globalMessages, 'utf-8')).toContain('in-project')
    expect(existsSync(projectMessages)).toBe(false)
    expect(getAgentSessionSDKMessages(session.id).length).toBe(1)
  })

  test('Given project 会话 When 往返 managed 再回 project Then 消息/图/Harness 都跟随且不重复', () => {
    const root = makeProject('p-roundtrip')
    writeWorkspaces([projectEntry('p-roundtrip', root), managedEntry('default')])

    const session = createAgentSession('round trip', undefined, 'id-p-roundtrip', undefined, 'pi', false, 'standard')
    appendUserMessage(session.id, 'round-trip-message')
    appendGraphEvent(session.id, {
      type: 'task_created', taskId: 'task-rt', timestamp: 1,
      payload: { subject: 'round trip', description: '', dependsOn: [] },
    })
    writeFileSync(getPiHarnessEventsPath(session.id), '{"version":1}\n', 'utf-8')

    moveSessionToWorkspace(session.id, 'id-default')
    expect(existsSync(join(configRoot, 'agent-sessions', `${session.id}.jsonl`))).toBe(true)
    expect(existsSync(join(configRoot, 'agent-sessions', `${session.id}-graph.jsonl`))).toBe(true)
    expect(existsSync(join(configRoot, 'agent-sessions', `${session.id}-pi-harness.jsonl`))).toBe(true)
    expect(existsSync(join(root, '.profer', 'sessions', session.id, 'messages.jsonl'))).toBe(false)

    moveSessionToWorkspace(session.id, 'id-p-roundtrip')
    const dataDir = join(root, '.profer', 'sessions', session.id)
    expect(readFileSync(join(dataDir, 'messages.jsonl'), 'utf-8')).toContain('round-trip-message')
    expect(existsSync(join(dataDir, `${session.id}-graph.jsonl`))).toBe(true)
    expect(existsSync(join(dataDir, `${session.id}-pi-harness.jsonl`))).toBe(true)
    expect(existsSync(join(configRoot, 'agent-sessions', `${session.id}.jsonl`))).toBe(false)
  })

  test('Given project 会话 When 写入超限消息 Then 大载荷落在项目 .profer/blobs', async () => {
    const root = makeProject('p-blob')
    writeWorkspaces([projectEntry('p-blob', root), managedEntry('default')])

    const session = createAgentSession('blob session', undefined, 'id-p-blob', undefined, 'pi', false, 'standard')
    const fullText = `PROJECT-BLOB-${'y'.repeat(300_000)}`
    appendSDKMessages(session.id, [{
      type: 'assistant',
      uuid: 'a-blob',
      message: { content: [{ type: 'text', text: fullText }] },
    }] as never)

    const projectBlobRoot = join(root, '.profer', 'blobs')
    expect(existsSync(projectBlobRoot)).toBe(true)
    expect(readdirSync(projectBlobRoot).length).toBeGreaterThan(0)
    expect(existsSync(join(configRoot, 'blobs'))).toBe(false)

    const resolved = await resolveMessageBlobs(getAgentSessionSDKMessages(session.id)[0]!)
    const text = (resolved as { message?: { content?: Array<{ text?: string }> } }).message?.content?.[0]?.text
    expect(text).toBe(fullText)
  })

  test('Given 历史 project 会话只有全局消息 When 读取 Then 继续读全局，不因升级丢历史', () => {
    const root = makeProject('legacy')
    writeWorkspaces([projectEntry('legacy', root), managedEntry('default')])

    // 手工种一条没有 storageLayout 标记的历史会话（升级前状态）
    mkdirSync(dirname(sessionsIndexPath), { recursive: true })
    writeFileSync(sessionsIndexPath, JSON.stringify({
      version: 1,
      sessions: [{ id: 'legacy-session', title: 'legacy', workspaceId: 'id-legacy', createdAt: 1, updatedAt: 1 }],
    }), 'utf-8')
    const legacyPath = join(configRoot, 'agent-sessions', 'legacy-session.jsonl')
    mkdirSync(dirname(legacyPath), { recursive: true })
    writeFileSync(legacyPath, '{"type":"user","message":{"role":"user","content":[{"type":"text","text":"old"}]}}\n', 'utf-8')

    expect(getAgentSessionMessagesPath('legacy-session')).toBe(legacyPath)
    expect(getAgentSessionSDKMessages('legacy-session').length).toBe(1)
  })
})


test('Given legacy 预设默认权限 When 新建/手动改绑 Then 模式跟随预设并清除旧 user 来源', () => {
  writeWorkspaces([managedEntry('default')])
  const plan = createAgentPreset('default', { name: '计划预设', description: '', permissionMode: 'plan' })
  const auto = createAgentPreset('default', { name: '自动预设', description: '', permissionMode: 'auto' })
  const session = createAgentSession('permission', undefined, 'id-default', undefined, 'pi', false, plan.id)
  expect(session).toMatchObject({ permissionMode: 'plan', permissionModeSource: 'preset' })
  updateAgentSessionMeta(session.id, { permissionMode: 'bypassPermissions', permissionModeSource: 'user' })
  expect(getAgentSessionMeta(session.id)).toMatchObject({ permissionMode: 'bypassPermissions', permissionModeSource: 'user' })
  const saved = JSON.parse(readFileSync(join(configRoot, 'agent-sessions.json'), 'utf8'))
  expect(saved.sessions.find((item: { id: string }) => item.id === session.id)).toMatchObject({ permissionMode: 'bypassPermissions', permissionModeSource: 'user' })
  const rebound = rebindAgentSessionPreset(session.id, { presetId: auto.id, presetScope: 'workspace', workspaceSlug: 'default' })
  expect(rebound).toMatchObject({ permissionMode: 'auto', permissionModeSource: 'preset' })
  const back = rebindAgentSessionPreset(session.id, { presetId: plan.id, presetScope: 'workspace', workspaceSlug: 'default' })
  expect(back).toMatchObject({ permissionMode: 'plan', permissionModeSource: 'preset' })
})

describe('项目草稿预设自愈', () => {
  test('Given 旧草稿没有预设 When 打开项目 Then 就地补上工作区默认预设', () => {
    writeWorkspaces([managedEntry('default')])
    const created = createAgentSession('旧草稿', undefined, 'id-default', undefined, 'pi', true)
    // 直接把索引里的预设字段抹掉，模拟迁移丢字段；再让下次读取从磁盘重建。
    const index = JSON.parse(readFileSync(sessionsIndexPath, 'utf8')) as { sessions: Array<Record<string, unknown>> }
    const entry = index.sessions.find((item) => item.id === created.id)!
    delete entry.presetId
    delete entry.presetReference
    // 索引缓存按文件签名失效：改写文件后下一次读取会重新读盘。
    writeFileSync(sessionsIndexPath, JSON.stringify(index), 'utf8')
    expect(getAgentSessionMeta(created.id)?.presetReference).toBeUndefined()

    const reopened = ensureProjectDraftAgentSession('id-default')
    expect(reopened.id).toBe(created.id)
    expect(reopened.presetReference?.presetId).toBeTruthy()
    expect(getAgentSessionMeta(created.id)?.presetReference?.presetId).toBe(reopened.presetReference?.presetId)
  })
})
