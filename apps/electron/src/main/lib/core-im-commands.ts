import { classifyAgentHistory, isChannelEnabledForRuntime, normalizeAgentRuntime, isVisibleAgentSession } from '@profer/shared'
import type { BridgeChatBinding } from './bridge-command-handler'
import type { CoreClient, CoreSession } from './core-client'

export const CORE_IM_COMMANDS = new Set(['/list', '/ls', '/switch', '/sw', '/workspace', '/ws', '/model', '/m', '/now'])
/** 历史只读：身份不是 Pi（已退役 Claude、缺字段/未知、冲突）的会话只能查看，不能绑定/换模型。 */
const READ_ONLY_SESSION = '此历史会话仅可查看或导出。请新建 Pi 会话继续。'
function isExecutablePi(session: Pick<CoreSession, 'agentRuntime'>): boolean {
  return classifyAgentHistory(session.agentRuntime) === 'pi'
}
function historyRuntimeLabel(session: Pick<CoreSession, 'agentRuntime'>): string {
  const identity = classifyAgentHistory(session.agentRuntime)
  if (identity === 'pi') return 'Pi'
  if (identity === 'claude') return 'Claude（历史只读）'
  return '未确认（历史只读）'
}
function select<T>(items: readonly T[], key: string, match: (item: T) => boolean): T | undefined {
  if (/^[1-9]\d*$/.test(key)) return items[Number(key) - 1]
  const matched = items.filter(match)
  return matched.length === 1 ? matched[0] : undefined
}
function sessionRows(sessions: readonly CoreSession[], selected?: string) {
  return sessions.slice(0, 40).map((item, i) => `${i + 1}. ${item.title} [${item.id.slice(0, 8)}]${item.id === selected ? ' ← 当前' : ''}`)
}

/** Background commands project the bot's Core, never the foreground window or legacy stores. */
export async function executeCoreIMCommand(client: Pick<CoreClient, 'listSessions' | 'listWorkspaces' | 'listChannels' | 'getSessionDetail' | 'searchFiles' | 'updateSessionMeta'>, command: string, arg: string, binding: BridgeChatBinding | undefined, ports: {
  assertCore(expectedCoreId?: string): Promise<string>
  bind(session: CoreSession, coreId: string): void
  switchWorkspace(workspaceId: string): void
}) {
  const coreId = await ports.assertCore(binding?.coreId)
  const check = () => ports.assertCore(coreId)
  if (command === '/list' || command === '/ls' || command === '/switch' || command === '/sw') {
    const sessions = (await client.listSessions()).filter(item => isVisibleAgentSession({ draft: Boolean(item.draft) }))
    await check()
    if (command === '/list' || command === '/ls') return sessionRows(sessions, binding?.sessionId).join('\n') || '当前 Core 没有会话。使用 /new 创建。'
    const session = select(sessions, arg, item => !!arg && item.id.startsWith(arg))
    if (!session) return '未找到唯一会话。使用 /list 查看后输入序号或完整 ID。'
    // 历史只读：不得把已退役 Claude / 身份未确认的 Core 会话绑成可执行（否则 /model 会把它折成 Pi 换模型）。
    if (!isExecutablePi(session)) return READ_ONLY_SESSION
    ports.bind(session, coreId)
    return `已切换到：${session.title}`
  }
  if (command === '/workspace' || command === '/ws') {
    const list = await client.listWorkspaces()
    await check()
    if (!arg) return list.map((item, i) => `${i + 1}. ${item.name}${item.id === binding?.workspaceId ? ' ← 当前' : ''}`).join('\n') || '当前 Core 没有工作区。'
    const match = select(list, arg, item => item.slug === arg || item.name.toLowerCase() === arg.toLowerCase())
    if (!match) return '未找到唯一工作区。使用 /workspace 查看列表。'
    ports.switchWorkspace(match.id)
    return `已切换工作区：${match.name}。下一条消息将在该工作区建立会话。`
  }
  if (!binding) return '当前没有绑定的 Core 会话；使用 /new 或 /switch。'
  const { active, session } = await client.getSessionDetail(binding.sessionId)
  if (command === '/now') {
    const [workspaces, channels, files] = await Promise.all([client.listWorkspaces(), client.listChannels(), client.searchFiles(session.id, '', 15)])
    await check()
    const fileLines = files.sessionEntries.map(file => `${file.type === 'dir' ? '[目录] ' : ''}${file.name}`)
    return [`会话：${session.title}`, `状态：${active ? '运行中' : '空闲'}`, `内核：${historyRuntimeLabel(session)}`,
      `工作区：${workspaces.find(item => item.id === session.workspaceId)?.name ?? '无'}`,
      `模型：${channels.find(item => item.id === session.channelId)?.name ?? '无'} / ${session.modelId ?? '无'}`,
      ...(fileLines.length ? ['会话文件：', ...fileLines] : [])].join('\n')
  }
  // 历史只读：不把已退役/未确认的内核归一到 Pi 去列出或切换模型。
  if (!isExecutablePi(session)) return READ_ONLY_SESSION
  const channels = (await client.listChannels()).filter(item => isChannelEnabledForRuntime({ ...item, enabled: item.enabled !== false }, normalizeAgentRuntime(session.agentRuntime)))
  await check()
  const [channelKey, ...rest] = arg.split(/\s+/)
  const modelKey = rest.join(' ')
  if (!channelKey) return channels.map((item, i) => `${i + 1}. ${item.name}${item.id === session.channelId ? ' ← 当前' : ''}`).join('\n') || '当前会话没有可用的 Core 渠道。'
  const channel = select(channels, channelKey, item => item.id === channelKey || item.name.toLowerCase() === channelKey.toLowerCase())
  if (!channel) return '未找到唯一渠道。使用 /model 查看列表。'
  const models = channel.models?.filter(model => model.enabled) ?? []
  if (!modelKey) return models.map((item, i) => `${i + 1}. ${item.name} [${item.id}]`).join('\n') || '该渠道没有启用模型。'
  const model = select(models, modelKey, item => item.id === modelKey || item.name.toLowerCase() === modelKey.toLowerCase())
  if (!model) return '未找到唯一模型。使用 /model <渠道> 查看列表。'
  if (active) return '当前运行还未结束；请等候后再切换模型。'
  const updated = await client.updateSessionMeta(session.id, { channelId: channel.id, modelId: model.id, ...(typeof session.revision === 'number' ? { expectedRevision: session.revision } : {}) })
  await check()
  ports.bind(updated, coreId)
  return `已切换到：${channel.name} / ${model.name}`
}
