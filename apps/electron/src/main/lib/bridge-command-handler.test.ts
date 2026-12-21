// 本文件验收旧桌面 Bridge 执行链（P1 迁移前基线）；新核路由由 Core 专项测试覆盖。
process.env.PROFER_LOCAL_CORE_MODE = 'legacy'

import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentRuntime, AgentSessionMeta, ChannelsConfig } from '@profer/shared'

// ===== 渠道配置夹具（真实 channel-manager 读取） =====
const configDir = mkdtempSync(join(tmpdir(), 'profer-bridge-command-handler-'))
const channelsPath = join(configDir, 'channels.json')
const originalConfigDir = process.env.PROFER_CONFIG_DIR

function channel(
  id: string,
  agentRuntimes: Array<'pi' | 'claude'>,
): ChannelsConfig['channels'][number] {
  return {
    id,
    name: id,
    provider: 'custom',
    baseUrl: 'https://example.com/v1',
    agentBaseUrl: 'https://example.com/v1',
    apiKey: 'test-secret',
    models: [{ id: `${id}-model`, name: `${id} model`, enabled: true }],
    enabled: true,
    agentRuntimes,
    createdAt: 1,
    updatedAt: 1,
  }
}

function writeChannels(): void {
  writeFileSync(
    channelsPath,
    JSON.stringify({
      version: 1,
      channels: [channel('pi-only', ['pi']), channel('claude-only', ['claude']), channel('dual', ['pi', 'claude'])],
    }, null, 2),
    'utf-8',
  )
}

// ===== 设置夹具 =====
interface SettingsFixture {
  agentRuntime: AgentRuntime
  agentChannelId?: string
  agentModelId?: string
  agentWorkspaceId?: string
}

let settings: SettingsFixture = { agentRuntime: 'pi', agentChannelId: 'pi-only' }

// ===== 会话夹具 =====
interface CreatedSessionCall {
  title?: string
  channelId?: string
  workspaceId?: string
  modelId?: string
  agentRuntime?: AgentRuntime
}

const createdSessionCalls: CreatedSessionCall[] = []
const sessionMetas = new Map<string, AgentSessionMeta>()
let sessionSeq = 0
/** 模拟建会话失败（project 根被移走 / 目录不可写）。 */
let failSessionCreation: Error | null = null

function seedSession(meta: Partial<AgentSessionMeta> & { id: string }): AgentSessionMeta {
  const full = {
    title: meta.id,
    channelId: 'pi-only',
    agentRuntime: 'pi',
    agentRuntimeLocked: true,
    createdAt: 1,
    updatedAt: 1,
    ...meta,
  } as AgentSessionMeta
  sessionMetas.set(full.id, full)
  return full
}

// ===== 被 mock 的本地依赖 =====
mock.module('./settings-service', () => ({
  getSettings: () => settings,
}))

mock.module('./agent-session-manager', () => ({
  createAgentSession: (
    title?: string,
    channelId?: string,
    workspaceId?: string,
    modelId?: string,
    agentRuntime?: AgentRuntime,
  ) => {
    if (failSessionCreation) throw failSessionCreation
    createdSessionCalls.push({ title, channelId, workspaceId, modelId, agentRuntime })
    const id = `session-${++sessionSeq}`
    return seedSession({
      id,
      title: title ?? '新会话',
      channelId,
      agentRuntime: agentRuntime ?? 'claude',
      agentRuntimeLocked: false,
    })
  },
  listAgentSessions: () => Array.from(sessionMetas.values()),
  getAgentSessionMeta: (id: string) => sessionMetas.get(id),
  getAgentSessionSDKMessages: () => [],
  updateAgentSessionMeta: (id: string, updates: Partial<AgentSessionMeta>) => {
    const existing = sessionMetas.get(id)
    if (!existing) throw new Error(`Agent 会话不存在: ${id}`)
    const next = { ...existing, ...updates, revision: (existing.revision ?? 0) + 1, updatedAt: Date.now() }
    sessionMetas.set(id, next)
    return next
  },
  // 本文件的命令用例不落盘写布局/消息，保留无副作用的空实现。
  resolveAgentSessionWriteLayout: () => undefined,
  appendSDKMessages: () => undefined,
  enqueueSDKMessages: () => undefined,
  getAgentSessionMessages: () => [],
  lockAgentSessionRuntime: (id: string, runtime: AgentRuntime) => {
    const existing = sessionMetas.get(id)
    if (!existing) throw new Error(`Agent 会话不存在: ${id}`)
    if (existing.agentRuntime !== runtime) throw new Error(`会话内核不匹配: ${existing.agentRuntime} != ${runtime}`)
    if (existing.agentRuntimeLocked === true) return existing
    const next = { ...existing, agentRuntimeLocked: true, updatedAt: Date.now() }
    sessionMetas.set(id, next)
    return next
  },
}))

const headlessCalls: Array<{
  sessionId: string
  channelId: string
  modelId?: string
  userMessage?: string
  rawUserMessage?: string
}> = []

mock.module('./agent-service', () => ({
  runAgentHeadless: async (input: {
    sessionId: string
    channelId: string
    modelId?: string
    userMessage?: string
    rawUserMessage?: string
  }) => {
    headlessCalls.push({
      sessionId: input.sessionId,
      channelId: input.channelId,
      modelId: input.modelId,
      userMessage: input.userMessage,
      rawUserMessage: input.rawUserMessage,
    })
  },
  agentEventBus: { on: () => () => {} },
  stopAgent: () => {},
  isAgentSessionActive: () => false,
}))

mock.module('./agent-workspace-manager', () => ({
  listAgentWorkspacesByUpdatedAt: () => [],
  getAgentWorkspace: () => undefined,
  getWorkspaceCapabilities: () => ({ mcpServers: [], skills: [] }),
  getWorkspaceAttachedDirectories: () => [],
  getWorkspaceAttachedFiles: () => [],
  getWorkspaceMcpConfig: () => ({ servers: {} }),
  getEffectiveWorkspaceMcpConfig: () => ({ servers: {} }),
  getWorkspaceAutoMemoryDir: () => undefined,
  getWorkspaceSkills: () => [],
  // 夹具里没有工作区 profile 文件，读取结果为空。
  readWorkspaceProfile: () => undefined,
}))

const { BridgeCommandHandler } = await import('./bridge-command-handler')

function createHandler(): { handler: InstanceType<typeof BridgeCommandHandler>; sent: string[] } {
  const sent: string[] = []
  const handler = new BridgeCommandHandler({
    platformName: '测试',
    source: 'dingtalk',
    adapter: {
      sendText: async (_chatId: string, text: string) => {
        sent.push(text)
      },
    },
  })
  return { handler, sent }
}

beforeEach(() => {
  process.env.PROFER_CONFIG_DIR = configDir
  writeChannels()
  settings = { agentRuntime: 'pi', agentChannelId: 'pi-only' }
  createdSessionCalls.length = 0
  headlessCalls.length = 0
  sessionMetas.clear()
  sessionSeq = 0
  failSessionCreation = null
})

afterAll(() => {
  if (originalConfigDir === undefined) delete process.env.PROFER_CONFIG_DIR
  else process.env.PROFER_CONFIG_DIR = originalConfigDir
  rmSync(configDir, { recursive: true, force: true })
})

describe('Bot 建会话使用全局 Agent 内核', () => {
  test('Given 全局内核 Pi 且默认渠道 Pi-only When 收到消息 Then 建会话传 pi 并写入 binding', async () => {
    const { handler, sent } = createHandler()

    await handler.handleIncomingMessage('chat-1', '你好')

    expect(createdSessionCalls).toHaveLength(1)
    expect(createdSessionCalls[0]?.agentRuntime).toBe('pi')
    expect(createdSessionCalls[0]?.channelId).toBe('pi-only')
    expect(handler.getBinding('chat-1')?.agentRuntime).toBe('pi')
    // 发送路径同样使用 Pi-only 渠道，而不是退回 Claude 渠道
    expect(headlessCalls[0]?.channelId).toBe('pi-only')
    expect(sent.some((line) => line.includes('Agent 处理中'))).toBe(true)
  })

  test('Given 全局内核 Pi When /new 建会话 Then 也传 pi', async () => {
    const { handler } = createHandler()

    await handler.handleIncomingMessage('chat-2', '/new 测试会话')

    expect(createdSessionCalls[0]?.agentRuntime).toBe('pi')
    expect(handler.getBinding('chat-2')?.agentRuntime).toBe('pi')
  })

  test('Given 默认渠道只留旧 Claude 勾选而全局内核是 Pi When 建会话 Then 直接使用该渠道', async () => {
    settings = { agentRuntime: 'pi', agentChannelId: 'claude-only' }
    const { handler, sent } = createHandler()

    await handler.handleIncomingMessage('chat-3', '/new')

    expect(createdSessionCalls[0]?.channelId).toBe('claude-only')
    expect(createdSessionCalls[0]?.agentRuntime).toBe('pi')
    expect(createdSessionCalls[0]?.modelId).toBe('claude-only-model')
    expect(sent.some((line) => line.includes('已自动改用其它可用渠道'))).toBe(false)
  })
})

describe('/model 按会话内核过滤', () => {
  test('Given Pi 会话 When 查看渠道列表 Then 列出全部启用渠道（旧勾选不隐藏）', async () => {
    const { handler, sent } = createHandler()
    await handler.handleIncomingMessage('chat-4', 'hi')

    await handler.handleIncomingMessage('chat-4', '/model')

    const listMessage = sent.at(-1) ?? ''
    expect(listMessage).toContain('pi-only')
    expect(listMessage).toContain('dual')
    expect(listMessage).toContain('claude-only')
    expect(listMessage).toContain('当前内核: Pi')
  })

  test('Given 旧 binding 无 agentRuntime When 会话元数据是历史 Claude Then 只读不可执行且不提供可切换渠道', async () => {
    const { handler, sent } = createHandler()
    // 先用 Pi 建会话，再模拟旧持久化数据：binding 没有 agentRuntime，会话元数据是历史 Claude
    const binding = handler.ensureBinding('chat-5')
    expect(binding).not.toBeNull()
    delete binding!.agentRuntime
    seedSession({ id: binding!.sessionId, agentRuntime: 'claude', channelId: 'pi-only' })

    // 历史 Claude 只读：/model 不能再把它挂到 claude-only 上切换
    await handler.handleIncomingMessage('chat-5', '/model')
    const listMessage = sent.at(-1) ?? ''
    expect(listMessage).toContain('暂无同时启用该内核的可用渠道')
    expect(listMessage).toContain('Claude')

    const before = handler.getBinding('chat-5')?.channelId
    await handler.handleIncomingMessage('chat-5', '/model 1 1')
    // Claude 渠道已达不可切换：序号不会解析到任何渠道（不会挂到 claude-only/pi-only）
    expect(sent.at(-1) ?? '').not.toContain('已切换模型')
    expect(sent.at(-1) ?? '').toContain('暂无同时启用该内核的可用渠道')
    expect(handler.getBinding('chat-5')?.channelId).toBe(before)

    // 普通消息同样不得落到 runAgentHeadless，也不能写入处理中/缓冲
    await handler.handleIncomingMessage('chat-5', '继续这个会话')
    expect(headlessCalls).toHaveLength(0)
    expect(sent.at(-1) ?? '').toContain('旧 Claude Code 历史')
    expect(sent.some((line) => line.includes('Agent 处理中'))).toBe(false)
  })

  test('Given Pi 会话 When 选择不存在的序号 Then 明确提示当前内核而不是静默失败', async () => {
    const { handler, sent } = createHandler()
    await handler.handleIncomingMessage('chat-6', 'hi')

    // Pi 可用渠道有 3 个，序号 4 越界
    await handler.handleIncomingMessage('chat-6', '/model 4')

    const reply = sent.at(-1) ?? ''
    expect(reply).toContain('未找到渠道')
    expect(reply).toContain('当前内核: Pi')
    expect(handler.getBinding('chat-6')?.channelId).toBe('pi-only')
  })

  test('Given 没有该内核可用渠道 When 查看渠道列表 Then 给出明确提示', async () => {
    settings = { agentRuntime: 'claude', agentChannelId: 'pi-only' }
    writeFileSync(
      channelsPath,
      JSON.stringify({ version: 1, channels: [channel('pi-only', ['pi'])] }, null, 2),
      'utf-8',
    )
    const { handler, sent } = createHandler()
    // 无 binding 时按全局设置解析内核（Claude），但没有任何 Claude 渠道
    await handler.handleIncomingMessage('chat-7', '/model')

    const reply = sent.at(-1) ?? ''
    expect(reply).toContain('暂无同时启用该内核的可用渠道')
    expect(reply).toContain('Claude')
  })
})

describe('旧 binding 发送时渠道回退', () => {
  test('Given binding 指向旧 Claude 勾选渠道 When 发送消息 Then 直接使用该渠道，不误回退', async () => {
    const { handler } = createHandler()
    const binding = handler.ensureBinding('chat-8')
    expect(binding).not.toBeNull()
    binding!.channelId = 'claude-only'
    binding!.agentRuntime = 'pi'

    await handler.handleIncomingMessage('chat-8', '继续')

    expect(headlessCalls[0]?.channelId).toBe('claude-only')
    expect(headlessCalls[0]?.modelId).toBe('claude-only-model')
  })
})

describe('卡片渲染钩子', () => {
  interface CardHandlerOptions {
    withSendCard?: boolean
  }

  function createCardHandler(options: CardHandlerOptions = {}): {
    handler: InstanceType<typeof BridgeCommandHandler>
    sent: string[]
    cards: unknown[]
  } {
    const sent: string[] = []
    const cards: unknown[] = []
    const handler = new BridgeCommandHandler({
      platformName: '测试',
      source: 'dingtalk',
      adapter: {
        sendText: async (_chatId: string, text: string) => {
          sent.push(text)
        },
        ...(options.withSendCard === false
          ? {}
          : {
              sendCard: async (_chatId: string, card: unknown) => {
                cards.push(card)
              },
            }),
      },
      renderers: {
        help: () => ({ kind: 'help' }),
        sessionList: (input) => ({ kind: 'sessionList', input }),
        channelList: (input) => ({ kind: 'channelList', input }),
        now: (snapshot) => ({ kind: 'now', snapshot }),
      },
    })
    return { handler, sent, cards }
  }

  test('提供 sendCard 与渲染器时 /help 发卡片且不发文本', async () => {
    const { handler, sent, cards } = createCardHandler()
    await handler.handleIncomingMessage('card-1', '/help')
    expect(cards).toHaveLength(1)
    expect(cards[0]).toEqual({ kind: 'help' })
    expect(sent).toHaveLength(0)
  })

  test('平台未提供 sendCard 时回退纯文本', async () => {
    const { handler, sent, cards } = createCardHandler({ withSendCard: false })
    await handler.handleIncomingMessage('card-2', '/help')
    expect(cards).toHaveLength(0)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('/help')
  })

  test('/list 卡片收到分组与当前标记', async () => {
    const { handler, cards } = createCardHandler()
    await handler.handleIncomingMessage('card-3', '/new 卡片会话')
    await handler.handleIncomingMessage('card-3', '/list')

    const card = cards.at(-1) as { kind: string; input: { groups: Array<{ name: string; sessions: Array<{ active: boolean; title: string }> }> } }
    expect(card.kind).toBe('sessionList')
    expect(card.input.groups[0]?.name).toBe('未分配工作区')
    expect(card.input.groups[0]?.sessions[0]?.title).toBe('卡片会话')
    expect(card.input.groups[0]?.sessions[0]?.active).toBe(true)
  })

  test('/model 卡片收到按内核过滤后的渠道列表', async () => {
    const { handler, cards } = createCardHandler()
    await handler.handleIncomingMessage('card-4', 'hi')
    await handler.handleIncomingMessage('card-4', '/model')

    const card = cards.at(-1) as { kind: string; input: { items: Array<{ name: string; isCurrent: boolean }> } }
    expect(card.kind).toBe('channelList')
    const names = card.input.items.map((item) => item.name)
    expect(names).toContain('pi-only')
    expect(names).toContain('claude-only')
    expect(names).toContain('dual')
  })
})

describe('/now 文本输出保持不变', () => {
  test('无渲染器时 /now 仍是纯文本状态摘要', async () => {
    const { handler, sent } = createHandler()
    await handler.handleIncomingMessage('now-1', '/new 状态会话')
    await handler.handleIncomingMessage('now-1', '/now')

    const reply = sent.at(-1) ?? ''
    expect(reply).toContain('📊 当前状态:')
    expect(reply).toContain('会话: 状态会话')
    expect(reply).toContain('内核:')
    // 测试夹具没有工作区，走「未设置」分支
    expect(reply).toContain('工作区: 未设置')
  })
})

describe('绑定与停止钩子', () => {
  function createHookHandler(): {
    handler: InstanceType<typeof BridgeCommandHandler>
    sent: string[]
    enriched: Array<{ binding: unknown; contextData: unknown }>
    bindingChanges: number[]
    stopped: string[]
  } {
    const sent: string[] = []
    const enriched: Array<{ binding: unknown; contextData: unknown }> = []
    const bindingChanges: number[] = []
    const stopped: string[] = []
    const handler = new BridgeCommandHandler({
      platformName: '测试',
      source: 'dingtalk',
      adapter: {
        sendText: async (_chatId: string, text: string) => {
          sent.push(text)
        },
      },
      enrichBinding: (binding, contextData) => {
        enriched.push({ binding, contextData })
      },
      afterBindingChanged: () => {
        bindingChanges.push(bindingChanges.length + 1)
      },
      afterStop: (sessionId) => {
        stopped.push(sessionId)
      },
    })
    return { handler, sent, enriched, bindingChanges, stopped }
  }

  test('/new 触发 enrichBinding 并收到透传的平台上下文', async () => {
    const { handler, enriched, bindingChanges } = createHookHandler()
    const ctx = { senderOpenId: 'ou_1', chatType: 'group' }

    await handler.handleIncomingMessage('hook-1', '/new', ctx)

    expect(enriched).toHaveLength(1)
    expect(enriched[0]?.contextData).toBe(ctx)
    expect((enriched[0]?.binding as { chatId: string }).chatId).toBe('hook-1')
    expect(bindingChanges.length).toBeGreaterThan(0)
  })

  test('/ws 无工作区时不会误删绑定', async () => {
    const { handler, bindingChanges } = createHookHandler()
    await handler.handleIncomingMessage('hook-2', '/new')
    const before = bindingChanges.length
    // 夹具里没有工作区，走「暂无工作区」分支，绑定必须原样保留
    await handler.handleIncomingMessage('hook-2', '/ws')
    expect(bindingChanges.length).toBe(before)
  })

  test('/stop 触发 afterStop 并传入会话 ID', async () => {
    const { handler, stopped } = createHookHandler()
    await handler.handleIncomingMessage('hook-3', '/new')
    const sessionId = handler.getBinding('hook-3')?.sessionId
    expect(sessionId).toBeDefined()

    await handler.handleIncomingMessage('hook-3', '/stop')

    expect(stopped).toEqual([sessionId as string])
  })
})

describe('可注入的绑定存储', () => {
  test('注入 Map 后命令写入的是同一份数据', async () => {
    const bindings = new Map<string, { chatId: string; sessionId: string; workspaceId: string; channelId: string }>()
    const sessionToChat = new Map<string, string>()
    const handler = new BridgeCommandHandler({
      platformName: '测试',
      source: 'feishu',
      adapter: { sendText: async () => {} },
      bindings: bindings as unknown as Map<string, import('./bridge-command-handler').BridgeChatBinding>,
      sessionToChat,
    })

    await handler.handleIncomingMessage('inject-1', '/new')

    expect(bindings.size).toBe(1)
    const sessionId = bindings.get('inject-1')?.sessionId as string
    expect(sessionToChat.get(sessionId)).toBe('inject-1')
  })
})


describe('IM 消息进桌面端的展示文本', () => {
  test('带附件时 userMessage 含 attached_files，rawUserMessage 只保留用户文本', async () => {
    const { handler } = createHandler()

    await handler.handleIncomingMessage('display-1', '看一下这个文件', undefined, [
      { absolutePath: '/tmp/a.png', label: 'a.png', kind: 'image' },
    ])

    const call = headlessCalls.at(-1)
    expect(call?.userMessage).toContain('<attached_files>')
    expect(call?.rawUserMessage).toBe('看一下这个文件')
  })
})

describe('建会话失败必须回可见原因', () => {
  test('Given 建会话抛错 When 收到普通消息 Then 回一条带原因的提示且不写入 binding', async () => {
    const { handler, sent } = createHandler()
    failSessionCreation = new Error('项目目录不存在，且不会被自动创建: /gone/project')

    await handler.handleIncomingMessage('fail-1', '你好')

    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('无法创建 Agent 会话')
    expect(sent[0]).toContain('/gone/project')
    expect(handler.getBinding('fail-1')).toBeUndefined()
    expect(headlessCalls).toHaveLength(0)
  })

  test('Given 建会话抛错 When /new Then 同样回提示', async () => {
    const { handler, sent } = createHandler()
    failSessionCreation = new Error('EACCES: permission denied')

    await handler.handleIncomingMessage('fail-2', '/new 新会话')

    expect(sent.at(-1)).toContain('无法创建 Agent 会话')
    expect(handler.getBinding('fail-2')).toBeUndefined()
  })
})

describe('历史 Claude 会话不得被 /switch 归一成 Pi 执行', () => {
  test('Given /list 含旧 Claude 会话 When /switch 到它 Then 明确只读拒绝且不落任何可执行 binding', async () => {
    const { handler, sent } = createHandler()
    seedSession({ id: 'legacy-claude-switch', title: '旧 Claude 会话', agentRuntime: 'claude', channelId: 'pi-only' })
    // 先建立一条 Pi 绑定，确保 /switch 走的是「清理旧绑定并改指向」的真实路径
    await handler.handleIncomingMessage('switch-legacy-1', 'hi')
    const piBinding = handler.getBinding('switch-legacy-1')
    expect(piBinding?.agentRuntime).toBe('pi')

    // /list 的第 1 条是旧 Claude 会话（listAgentSessions 返回全部）
    await handler.handleIncomingMessage('switch-legacy-1', '/list')
    expect(sent.at(-1) ?? '').toContain('旧 Claude 会话')

    await handler.handleIncomingMessage('switch-legacy-1', '/switch 1')

    // 历史 Claude 只读：不会出现「已切换到会话」的成功回复
    expect(sent.at(-1) ?? '').not.toContain('已切换到会话')
    // 必须是「历史只读」的明确拒绝，不能只说「Claude 内核暂无可用渠道」误导用户去重启用退役引擎。
    expect(sent.at(-1) ?? '').toContain('仅可查看')
    // 也不得把 binding 改指向旧 Claude 会话（更不能把它归一成可执行 Pi）
    expect(handler.getBinding('switch-legacy-1')?.sessionId).not.toBe('legacy-claude-switch')
    expect(handler.getBinding('switch-legacy-1')?.agentRuntime).toBe('pi')
  })
})

describe('历史 Claude 绑定的 /now 不得把内核显示成 Pi', () => {
  test('Given binding 指向旧 Claude 会话 When /now Then 内核一栏必须暴露出历史只读身份而非 Pi', async () => {
    const { handler, sent } = createHandler()
    const binding = handler.ensureBinding('now-legacy-1')
    expect(binding).not.toBeNull()
    // 旧持久化数据：binding 没 agentRuntime，会话元数据是历史 claude
    delete binding!.agentRuntime
    seedSession({ id: binding!.sessionId, agentRuntime: 'claude', channelId: 'pi-only' })

    await handler.handleIncomingMessage('now-legacy-1', '/now')

    const reply = sent.at(-1) ?? ''
    // 旧实现把 binding>session>settings 用 normalizeAgentRuntime 折成 Pi，显示「内核: Pi」误导用户。
    expect(reply).not.toContain('内核: Pi')
    expect(reply).toContain('Claude')
  })
})

describe('Core IM 命令不把历史会话绑定成可执行 Pi', () => {
  test('Given Core 有旧 Claude 与身份未确认的历史会话 When /switch 到它们 Then 只读拒绝、不 bind，Pi 会话仍可切换', async () => {
    const { executeCoreIMCommand } = await import('./core-im-commands')
    const legacy = { id: 'legacy-claude', title: '旧 Claude', workspaceId: 'ws', channelId: 'ch', modelId: 'old', agentRuntime: 'claude', revision: 4 }
    const unknown = { id: 'unknown-hist', title: '身份未知', workspaceId: 'ws', channelId: 'ch', modelId: 'old', revision: 4 }
    const piSession = { id: 'pi-live', title: 'Pi 会话', workspaceId: 'ws', channelId: 'ch', modelId: 'm', agentRuntime: 'pi', revision: 4 }
    const sessions = [legacy, unknown, piSession]
    const client = {
      listSessions: async () => sessions,
      listWorkspaces: async () => [{ id: 'ws', name: 'W', slug: 'w' }] as never,
      listChannels: async () => [{ id: 'ch', name: 'Ch', provider: 'anthropic', agentRuntimes: ['pi'], models: [{ id: 'm2', name: 'M2', enabled: true }] }] as never,
      getSessionDetail: async (id: string) => ({ active: false, session: sessions.find(s => s.id === id)! }),
      searchFiles: async () => ({ entries: [], total: 0, sessionEntries: [], workspaceEntries: [] }) as never,
      updateSessionMeta: async (_id: string, patch: Record<string, unknown>) => ({ ...(sessions[0] as object), ...patch }) as never,
    }
    let bound: string | undefined
    const ports = {
      async assertCore() { return 'core' },
      bind(meta: { id: string }) { bound = meta.id },
      switchWorkspace() {},
    }
    const bot = (c: string, a = '') => executeCoreIMCommand(client as never, c, a, undefined, ports as never)

    // 旧 Claude 与缺字段未确认的历史：不得 bind（否则 /model 会把它们折成 Pi 换模型）
    expect(await bot('/switch', 'legacy-claude')).toContain('仅可查看')
    expect(bound).toBeUndefined()
    expect(await bot('/switch', 'unknown-hist')).toContain('仅可查看')
    expect(bound).toBeUndefined()
    // Pi 会话正常：可切换并绑定
    expect(await bot('/switch', 'pi-live')).toBe('已切换到：Pi 会话')
    expect(bound).toBe('pi-live')
  })

  test('Given 绑定到旧 Claude Core 会话 When /now 或 /model Then 显示历史只读且不列出可切换渠道', async () => {
    const { executeCoreIMCommand } = await import('./core-im-commands')
    const legacy = { id: 'legacy-claude', title: '旧 Claude', workspaceId: 'ws', channelId: 'ch', modelId: 'old', agentRuntime: 'claude', revision: 4 }
    const client = {
      listSessions: async () => [legacy],
      listWorkspaces: async () => [{ id: 'ws', name: 'W', slug: 'w' }] as never,
      listChannels: async () => [{ id: 'ch', name: 'Ch', provider: 'anthropic', agentRuntimes: ['pi'], models: [{ id: 'm2', name: 'M2', enabled: true }] }] as never,
      getSessionDetail: async () => ({ active: false, session: legacy }),
      searchFiles: async () => ({ entries: [], total: 0, sessionEntries: [], workspaceEntries: [] }) as never,
      updateSessionMeta: async () => { throw new Error('历史只读不得写元数据') },
    }
    const ports = { async assertCore() { return 'core' }, bind() {}, switchWorkspace() {} }
    const binding = { chatId: 'bot', sessionId: 'legacy-claude', workspaceId: 'ws', channelId: 'ch', modelId: 'old', coreId: 'core' } as never
    const bot = (c: string, a = '') => executeCoreIMCommand(client as never, c, a, binding, ports as never)

    const now = await bot('/now')
    expect(now).toContain('Claude（历史只读）')
    expect(now).not.toContain('内核：claude')
    // 历史只读：/model 不列表、不换模型
    expect(await bot('/model')).toContain('仅可查看')
    expect(await bot('/model', '1 1')).toContain('仅可查看')
  })
})

describe('/model 对身份未确认的历史会话不得折成 Pi 提供切换', () => {
  test('Given binding 与会话元数据都缺 agentRuntime When /model Then 只读拒绝而不是按 Pi 列出可切换渠道', async () => {
    const { handler, sent } = createHandler()
    const binding = handler.ensureBinding('model-unknown-1')
    expect(binding).not.toBeNull()
    delete binding!.agentRuntime
    const session = seedSession({ id: binding!.sessionId, channelId: 'pi-only' })
    delete (session as { agentRuntime?: unknown }).agentRuntime

    await handler.handleIncomingMessage('model-unknown-1', '/model')

    const reply = sent.at(-1) ?? ''
    // 身份未确认不能回落到全局设置折成 Pi 去列渠道/切模型
    expect(reply).toContain('仅可查看')
    expect(reply).not.toContain('已切换')
    expect(handler.getBinding('model-unknown-1')?.modelId).toBe(binding!.modelId)
  })
})

describe('/switch 对身份未确认的会话同样只读拒绝', () => {
  test('Given 历史会话缺 agentRuntime When /switch 到它 Then 只读拒绝且不改绑定', async () => {
    const { handler, sent } = createHandler()
    const s = seedSession({ id: 'unknown-identity-switch', title: '未知内核会话', channelId: 'pi-only' })
    delete (s as { agentRuntime?: unknown }).agentRuntime
    await handler.handleIncomingMessage('sw-unknown-1', 'hi')
    const before = handler.getBinding('sw-unknown-1')?.sessionId

    await handler.handleIncomingMessage('sw-unknown-1', '/switch 1')

    expect(sent.at(-1) ?? '').toContain('仅可查看')
    expect(sent.at(-1) ?? '').not.toContain('已切换到会话')
    expect(handler.getBinding('sw-unknown-1')?.sessionId).toBe(before)
  })
})
