// 本文件验收旧桌面 writer；新核默认与归属保护由 Core 专项测试覆盖。
process.env.PROFER_LOCAL_CORE_MODE = 'legacy'

/**
 * Chat → Agent 会话迁移：保留哪些信息、丢弃哪些。
 *
 * 现场问题：迁移后历史只剩「问题 + 结论」，思考过程、工具调用、附件、标题全部消失；
 * 而且 Chat 的分支树被整棵搬进线性历史，被放弃的回答看起来像「同一问题答了两遍」。
 *
 * 本文件锁四条：
 * 1. 只迁 activePath（当前生效分支），不搬被放弃的分支；
 * 2. assistant 的 reasoning 还原成 thinking 块；toolActivities 还原成 tool_use/tool_result；
 * 3. 附件复制到会话存储目录、登记进 attachedFiles，并在历史正文里可见；
 * 4. 会话标题沿用 Chat 标题，而不是留默认标题等自动命名重写。
 */
import { afterAll, beforeEach, describe, expect, test, mock } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { ChatMessage } from '@profer/shared'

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

const sandbox = mkdtempSync(join(tmpdir(), 'profer-migrate-chat-'))
const configRoot = join(sandbox, 'config')
process.env.PROFER_DEV = '1'
process.env.PROFER_CONFIG_DIR = configRoot

const { createAgentSession, getAgentSessionMeta, getAgentSessionSDKMessages, migrateChatToAgentSession } = await import('./agent-session-manager')
const { createConversation, appendMessage, setActivePath } = await import('./conversation-manager')
const { getAgentSessionWorkspacePath } = await import('./config-paths')
const { invalidateWorkspaceLocation } = await import('./workspace-locator')

const indexPath = join(configRoot, 'agent-workspaces.json')
const sessionsIndexPath = join(configRoot, 'agent-sessions.json')

afterAll(() => {
  rmSync(sandbox, { recursive: true, force: true })
})

beforeEach(() => {
  rmSync(indexPath, { force: true })
  rmSync(sessionsIndexPath, { force: true })
  rmSync(join(configRoot, 'agent-workspaces'), { recursive: true, force: true })
  rmSync(join(configRoot, 'agent-sessions'), { recursive: true, force: true })
  rmSync(join(configRoot, 'attachments'), { recursive: true, force: true })
  mkdirSync(dirname(indexPath), { recursive: true })
  writeFileSync(indexPath, JSON.stringify({
    version: 4,
    workspaces: [{ id: 'id-profer', name: 'profer', slug: 'profer', createdAt: 1, updatedAt: 1, type: 'personal', storageMode: 'managed' }],
  }), 'utf-8')
  invalidateWorkspaceLocation()
})

function chatMessage(overrides: Partial<ChatMessage> & Pick<ChatMessage, 'id' | 'role' | 'content'>): ChatMessage {
  return { parentId: null, createdAt: Date.now(), ...overrides }
}

/** 写一条渠道配置（供「渠道是否启用 Pi / 模型绑定」用例使用）。 */
function writeChannels(channels: Array<Record<string, unknown>>): void {
  mkdirSync(configRoot, { recursive: true })
  writeFileSync(join(configRoot, 'channels.json'), JSON.stringify({ version: 1, channels }), 'utf-8')
}

describe('Chat → Agent 迁移保留关键信息', () => {
  test('只迁移 activePath：被放弃的分支不进入线性 Agent 历史', async () => {
    const conv = createConversation('分支对话')
    const root = chatMessage({ id: 'root', role: 'user', content: '问题' })
    const kept = chatMessage({ id: 'kept', role: 'assistant', content: '被采用的回答', parentId: root.id })
    const dropped = chatMessage({ id: 'dropped', role: 'assistant', content: '被放弃的回答', parentId: root.id })
    for (const message of [root, kept, dropped]) appendMessage(conv.id, message)
    setActivePath(conv.id, [root.id, kept.id])

    const session = createAgentSession('新 Agent 会话', undefined, 'id-profer', undefined, 'pi', false, 'standard')
    await migrateChatToAgentSession(conv.id, session.id)

    const texts = getAgentSessionSDKMessages(session.id).map((message) => JSON.stringify(message))
    expect(texts.some((text) => text.includes('被采用的回答'))).toBe(true)
    expect(texts.some((text) => text.includes('被放弃的回答'))).toBe(false)
  })

  test('思考过程与工具活动还原成可渲染的内容块', async () => {
    const conv = createConversation('过程对话')
    const user = chatMessage({ id: 'u1', role: 'user', content: '查一下' })
    const assistant = chatMessage({
      id: 'a1',
      role: 'assistant',
      content: '查完了',
      parentId: user.id,
      model: 'deepseek-flash',
      reasoning: '先看目录再回答',
      toolActivities: [
        { toolCallId: 'tool-1', toolName: 'Grep', type: 'start', input: { pattern: 'x' } },
        { toolCallId: 'tool-1', toolName: 'Grep', type: 'result', result: 'match' },
      ],
    })
    for (const message of [user, assistant]) appendMessage(conv.id, message)
    setActivePath(conv.id, [user.id, assistant.id])

    const session = createAgentSession('新 Agent 会话', undefined, 'id-profer', undefined, 'pi', false, 'standard')
    await migrateChatToAgentSession(conv.id, session.id)

    const messages = getAgentSessionSDKMessages(session.id) as Array<{ type: string; message?: { content?: Array<Record<string, unknown>> } }>
    const blocks = messages.find((message) => message.type === 'assistant')?.message?.content ?? []
    expect(blocks).toContainEqual({ type: 'thinking', thinking: '先看目录再回答' })
    expect(blocks).toContainEqual({ type: 'tool_use', id: 'tool-1', name: 'Grep', input: { pattern: 'x' } })
    expect(blocks).toContainEqual({ type: 'tool_result', tool_use_id: 'tool-1', content: 'match' })
    expect(blocks).toContainEqual({ type: 'text', text: '查完了' })
  })

  test('附件复制到会话存储目录、登记进 attachedFiles，并在历史正文里可见', async () => {
    const conv = createConversation('附件对话')
    const attachmentDir = join(configRoot, 'attachments', conv.id)
    mkdirSync(attachmentDir, { recursive: true })
    const storedName = '11111111-1111-4111-8111-111111111111.png'
    writeFileSync(join(attachmentDir, storedName), Buffer.from('png-bytes'))
    const user = chatMessage({
      id: 'u-attach',
      role: 'user',
      content: '看这张图',
      attachments: [{
        id: 'att-1',
        filename: '截图.png',
        mediaType: 'image/png',
        localPath: `${conv.id}/${storedName}`,
        size: 9,
      }],
    })
    appendMessage(conv.id, user)
    setActivePath(conv.id, [user.id])

    const session = createAgentSession('新 Agent 会话', undefined, 'id-profer', undefined, 'pi', false, 'standard')
    await migrateChatToAgentSession(conv.id, session.id)

    const storageDir = getAgentSessionWorkspacePath('profer', session.id)
    const migratedPath = join(storageDir, 'attachments', storedName)
    expect(existsSync(migratedPath)).toBe(true)
    expect(readFileSync(migratedPath, 'utf-8')).toBe('png-bytes')
    expect(getAgentSessionMeta(session.id)?.attachedFiles).toContain(migratedPath)

    const texts = getAgentSessionSDKMessages(session.id).map((message) => JSON.stringify(message))
    expect(texts.some((text) => text.includes('[附件] 截图.png'))).toBe(true)
  })

  test('新建 Pi 目标迁移后锁定，不允许改绑旧历史', async () => {
    const conv = createConversation('内核归属')
    const user = chatMessage({ id: 'u-runtime', role: 'user', content: '继续' })
    appendMessage(conv.id, user)
    setActivePath(conv.id, [user.id])

    const session = createAgentSession('新 Agent 会话', undefined, 'id-profer', undefined, 'pi', false, 'standard')
    expect(session.agentRuntime).toBe('pi')

    await migrateChatToAgentSession(conv.id, session.id)

    const migrated = getAgentSessionMeta(session.id)!
    expect(migrated.agentRuntime).toBe('pi')
    expect(migrated.agentRuntimeLocked).toBe(true)
    expect(getAgentSessionSDKMessages(session.id).length).toBeGreaterThan(0)
  })

  test('旧目标拒绝迁移且不补写模型或附件', async () => {
    const legacy = { id: 'legacy', agentRuntime: 'claude', title: '原历史', createdAt: 1, updatedAt: 1 }
    writeFileSync(sessionsIndexPath, JSON.stringify({ version: 1, sessions: [legacy] }))
    const before = readFileSync(sessionsIndexPath)
    await expect(migrateChatToAgentSession('unused', legacy.id)).rejects.toThrow('仅可查看或导出')
    expect(readFileSync(sessionsIndexPath)).toEqual(before)
  })

  test('目标会话已有用户消息时拒绝改绑内核，避免撕坏历史', async () => {
    const conv = createConversation('非空目标')
    const user = chatMessage({ id: 'u-nonempty', role: 'user', content: '继续' })
    appendMessage(conv.id, user)
    setActivePath(conv.id, [user.id])

    const session = createAgentSession('已聊过的会话', undefined, 'id-profer', undefined, 'pi', false, 'standard')
    // 模拟目标会话已经跑过一轮（迁移入口只会建空会话，这里防的是误用）
    const { appendSDKMessages } = await import('./agent-session-manager')
    appendSDKMessages(session.id, [{ type: 'user', uuid: 'u-1', message: { content: [{ type: 'text', text: '旧内容' }] } }] as never)

    await expect(migrateChatToAgentSession(conv.id, session.id)).rejects.toThrow('目标会话已有用户消息')
  })

  test('旧 Claude 勾选的启用渠道配置即用于 Pi，迁移放行；停用渠道迁移前拒绝', async () => {
    const claudeOnlyChannelId = 'channel-claude-only'
    mkdirSync(configRoot, { recursive: true })
    writeFileSync(join(configRoot, 'channels.json'), JSON.stringify({
      version: 1,
      channels: [
        {
          id: claudeOnlyChannelId,
          name: 'Claude Only',
          provider: 'anthropic',
          baseUrl: 'https://fixture.invalid',
          apiKey: 'encrypted-fixture',
          enabled: true,
          agentRuntimes: ['claude'],
          models: [{ id: 'model-1', name: 'm1', enabled: true }],
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 'channel-disabled',
          name: 'Disabled',
          provider: 'anthropic',
          baseUrl: 'https://fixture.invalid',
          apiKey: 'encrypted-fixture',
          enabled: false,
          models: [{ id: 'model-1', name: 'm1', enabled: true }],
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    }), 'utf-8')

    const conv = createConversation('渠道可用')
    const user = chatMessage({ id: 'u-channel', role: 'user', content: '继续' })
    appendMessage(conv.id, user)
    setActivePath(conv.id, [user.id])

    const session = createAgentSession('旧勾选渠道会话', claudeOnlyChannelId, 'id-profer', undefined, 'pi', false, 'standard')
    await expect(migrateChatToAgentSession(conv.id, session.id)).resolves.toBeUndefined()

    const disabledConv = createConversation('渠道停用')
    const disabledUser = chatMessage({ id: 'u-disabled-channel', role: 'user', content: '继续' })
    appendMessage(disabledConv.id, disabledUser)
    setActivePath(disabledConv.id, [disabledUser.id])

    const disabledSession = createAgentSession('停用渠道会话', 'channel-disabled', 'id-profer', undefined, 'pi', false, 'standard')
    await expect(migrateChatToAgentSession(disabledConv.id, disabledSession.id)).rejects.toThrow('当前渠道已停用')
  })

  test('迁移保留部分绑定，不擅自选择模型', async () => {
    writeChannels([{
      id: 'channel-pi', name: 'Pi 渠道', provider: 'custom',
      baseUrl: 'https://fixture.invalid', apiKey: 'encrypted-fixture', enabled: true,
      agentRuntimes: ['pi'], createdAt: 1, updatedAt: 1,
      models: [
        { id: 'm-disabled', name: 'disabled', enabled: false },
        { id: 'm-enabled', name: 'enabled', enabled: true },
      ],
    }])

    const conv = createConversation('绑定补齐')
    const user = chatMessage({ id: 'u-binding', role: 'user', content: '继续' })
    appendMessage(conv.id, user)
    setActivePath(conv.id, [user.id])

    const session = createAgentSession('新 Agent 会话', 'channel-pi', 'id-profer', undefined, 'pi', false, 'standard')
    expect(session.modelId).toBeUndefined()

    await migrateChatToAgentSession(conv.id, session.id)

    const migrated = getAgentSessionMeta(session.id)!
    expect(migrated.channelId).toBe('channel-pi')
    expect(migrated.modelId).toBeUndefined()
  })

  test('调用方已显式绑定模型时不覆盖', async () => {
    writeChannels([{
      id: 'channel-pi', name: 'Pi 渠道', provider: 'custom',
      baseUrl: 'https://fixture.invalid', apiKey: 'encrypted-fixture', enabled: true,
      agentRuntimes: ['pi'], createdAt: 1, updatedAt: 1,
      models: [
        { id: 'm-first', name: 'first', enabled: true },
        { id: 'm-chosen', name: 'chosen', enabled: true },
      ],
    }])

    const session = createAgentSession('显式模型', 'channel-pi', 'id-profer', 'm-chosen', 'pi', false, 'standard')
    expect(session.modelId).toBe('m-chosen')
  })

  test('迁移记录来源 Chat：同一对话再次点击迁移时可打开已有会话而不是重复搬运', async () => {
    const conv = createConversation('来源记录')
    const user = chatMessage({ id: 'u-source', role: 'user', content: '你好' })
    appendMessage(conv.id, user)
    setActivePath(conv.id, [user.id])

    const session = createAgentSession('新 Agent 会话', undefined, 'id-profer', undefined, 'pi', false, 'standard')
    await migrateChatToAgentSession(conv.id, session.id)

    expect(getAgentSessionMeta(session.id)?.sourceConversationId).toBe(conv.id)
  })

  test('会话标题沿用 Chat 标题', async () => {
    const conv = createConversation('AI模型网关合作方案')
    const user = chatMessage({ id: 'u-title', role: 'user', content: '你好' })
    appendMessage(conv.id, user)
    setActivePath(conv.id, [user.id])

    const session = createAgentSession('新 Agent 会话', undefined, 'id-profer', undefined, 'pi', false, 'standard')
    await migrateChatToAgentSession(conv.id, session.id)

    expect(getAgentSessionMeta(session.id)?.title).toBe('AI模型网关合作方案')
  })
})
