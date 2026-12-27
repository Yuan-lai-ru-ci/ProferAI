import { existsSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { homedir } from 'node:os'
import { localSessionHost } from './local-session-host'
import { desktopHistory } from './desktop-history'
import { isChannelEnabledForRuntime, resolveSessionModelPreference, type AgentSessionMeta } from '@profer/shared'
import type { TerminalHost, TerminalWorkspace } from '@profer/agent-host'
import { attachTerminal } from '@profer/agent-host/terminal-bridge'
import { startupDirectory } from '../startup-directory'
import { strFlag } from '../args'
import { cliChannelDir, resolveConfigDir } from '../paths'
import type { CommandContext } from '../registry'
import { existingCore } from '../local-core'
import { ownerChannels } from '../owner-channels'
import type { ChannelSetup } from '../channel-input'
import type { ProferChannelConfig } from '@profer/sdk/embedded'
import { readProferChannels } from '../programmatic-config'
import { connectSessionHost, type CoreClient } from '@profer/core-client'
import { attachCoreTerminal } from './core-terminal'
import { setupChannel } from './setup'
import { readTuiPreferences, writeTuiPreferences } from './preferences'
import { createDemo } from './demo'

type ChannelAccess = ChannelSetup & {
  list(): Promise<Pick<ProferChannelConfig, 'id' | 'provider' | 'enabled' | 'models'>[]>
}

export interface TerminalSource {
  readOnly?: boolean
  embedded?: boolean
  startupId?: string
  app: TerminalHost
  client?: CoreClient
  demo?: Awaited<ReturnType<typeof createDemo>>
  desktop: boolean
  /** TUI 偏好位置，旧版渠道沿用原位置，不代表会话根。 */
  configDir: string
  changed?(sessionId: string): void
  dropped?(): void
}

// 系统目录本身不是项目；其下的普通项目目录仍按真实路径匹配。
const posixSystemRoots = new Set(['/System', '/Applications', '/Library', '/Users', '/Volumes', '/usr', '/usr/bin', '/usr/local', '/usr/sbin', '/bin', '/sbin', '/opt', '/etc', '/private/etc', '/var', '/private/var', '/tmp', '/private/tmp', '/home'])
const winSystemRootPattern = /^[a-z]:(?:\\(?:windows(?:\\system32|\\syswow64)?|program files(?: \(x86\))?|users))?$/i
export function isSystemRoot(cwd: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === 'win32') {
    const normalized = cwd.replace(/\//g, '\\').replace(/\\+$/, '')
    return winSystemRootPattern.test(normalized)
  }
  return posixSystemRoots.has(cwd)
}
function terminalDirectory() {
  const cwd = startupDirectory()
  return cwd && !isSystemRoot(cwd) ? cwd : undefined
}

export async function openSource(ctx: CommandContext, offline: boolean): Promise<TerminalSource> {
  const { flags } = ctx.args
  const legacy = join(homedir(), '.profer-tui')
  const configDir = flags.isolated ? legacy : resolveConfigDir(ctx.pathOpts)
  const bridge = join(configDir, 'terminal-owner.json')
  // 自动发现只替代 --desktop，不替代短码确认；连接拒绝、断开都不切到其他宿主。
  async function connectDesktop(): Promise<TerminalSource> {
    let source: TerminalSource | undefined
    const app = await attachTerminal(configDir, code => {
      process.stderr.write(`请在 Profer 桌面核对连接码 ${code}，一致后允许本次连接。\n`)
    }, id => source?.changed?.(id), () => source?.dropped?.())
    source = { app, desktop: true, configDir }
    return source
  }
  if (!offline && (flags.desktop || (!flags.isolated && existsSync(bridge)))) return connectDesktop()
  const demo = offline ? await createDemo() : undefined
  const root = demo?.configDir ?? configDir
  const channelDir = demo || flags.isolated ? root : cliChannelDir(ctx.pathOpts)
  let app: TerminalHost | undefined
  try {
    let source: TerminalSource
    const core = offline ? undefined : await existingCore({ configDir })
    let client: CoreClient | undefined
    let channels: ChannelAccess
    let startupId: string | undefined
    if (core) {
      client = core.sharedSessions ? await core.sessionClient() : undefined
      app = client
        ? await connectSessionHost(client, id => source?.changed?.(id))
        : await attachCoreTerminal(core.terminalSocket(), () => source?.dropped?.())
      channels = ownerChannels(core)
    } else {
      const { openTerminal } = await import('@profer/sdk/embedded')
      const configured = demo?.channels ?? readProferChannels()
      const open = () => openTerminal({ configDir: root, channelDir, channels: configured })
      const local = await open()
      app = local
      channels = local.channels
      if (demo) {
        const space = await local.workspaces.createManaged('Playground')
        await demo.seed(space.slug, space.id)
      } else if (!flags.resume && !flags.continue) {
        const ref = strFlag(ctx.args.flags, 'workspace')
        if (ref) {
          if (!(await local.workspaces.list()).some(w => w.id === ref || w.slug === ref)) throw new Error(`找不到指定的工作区：${ref}`)
        } else {
          const cwd = terminalDirectory()
          const match = cwd && matchingWorkspace(await local.workspaces.list(), cwd)
          startupId = match ? match.id : (await local.workspaces.resolveDirectory(cwd)).id
        }
      }
      if (!demo && !flags.isolated) {
        const host = localSessionHost(open, root)
        try { app = await prepareModels(host, channels, channelDir, flags) }
        finally { await local.close() }
        return { app, desktop: false, embedded: true, configDir: channelDir, startupId }
      }
      app = { ...local, sessions: { ...local.sessions, create: input => local.sessions.create({ ...input, storageLayout: 'managed' }) } }
    }
    source = { app, client, desktop: false, demo, startupId, configDir: core ? root : channelDir, embedded: !core }
    if (!demo) source.app = await prepareModels(app, channels, source.configDir, flags)
    return source
  } catch (error) {
    try { await app?.close() } finally { await demo?.dispose() }
    if (!offline && !app && error instanceof Error && error.message.includes('同一配置根已有 Core')) {
      if (!flags.isolated && existsSync(bridge)) return connectDesktop()
      if (!flags.isolated && existsSync(join(root, 'agent-workspaces.json')) && existsSync(join(root, 'agent-sessions.json'))) {
        return { app: desktopHistory(root), configDir: root, desktop: false, readOnly: true }
      }
      throw new Error('共享会话库正由其他进程使用。请更新桌面版，或使用 profer --isolated。')
    }
    throw error
  }
}

/** 只为新会话应用用户在该 TUI 选择的模型，续接不改模型，显式参数优先。 */
async function prepareModels(app: TerminalHost, access: ChannelAccess, configDir: string, flags: CommandContext['args']['flags']) {
  let channels = (await access.list()).filter(c => isChannelEnabledForRuntime({ ...c, enabled: c.enabled !== false }, 'pi'))
  const remember = (channelId: string, modelId: string) => {
    writeTuiPreferences(configDir, { selection: { channelId, modelId } }, true)
  }
  let selection = readTuiPreferences(configDir).selection
  if (!flags.resume && !flags.continue && !flags.channel && !flags.model && !channels.some(c => c.models?.some(m => m.enabled))) {
    selection = await setupChannel(access)
    channels = await access.list()
    remember(selection.channelId, selection.modelId)
  }
  const sessions = app.sessions
  const configured: TerminalHost['sessions'] = {
    ...sessions,
    async create(input) {
      if (!selection || input.channelId !== undefined || input.modelId !== undefined) return sessions.create(input)
      const choice = resolveSessionModelPreference({}, selection, channels)
      return sessions.create({ ...input, ...choice })
    },
    async configure(id, change, revision) {
      const next = await sessions.configure(id, change, revision)
      if ('channelId' in change && next.channelId && next.modelId) {
        selection = { channelId: next.channelId, modelId: next.modelId }
        remember(next.channelId, next.modelId)
      }
      return next
    },
  }
  return { ...app, sessions: configured }
}

export function latest(sessions: AgentSessionMeta[], workspaceId?: string) {
  return sessions.filter(s => !s.archived && !s.draft && (!workspaceId || s.workspaceId === workspaceId))
    .sort((a, b) => b.updatedAt - a.updatedAt)[0]
}

export async function initialSession({ app, demo, startupId, readOnly }: Pick<TerminalSource, 'app' | 'desktop' | 'demo' | 'startupId' | 'readOnly'>, flags: CommandContext['args']['flags']) {
  const workspaces = await app.workspaces.list()
  const ref = demo ? 'playground' : strFlag(flags, 'workspace') ?? startupId
  const chosen = workspaces.find(w => w.id === ref) ?? workspaces.find(w => w.slug === ref)
  if (ref && !chosen) throw new Error(`找不到指定的工作区：${ref}`)
  if (!workspaces.length) throw new Error('没有可用工作区，请先创建工作区')
  const resume = strFlag(flags, 'resume')
  const cwd = terminalDirectory()
  const match = cwd ? matchingWorkspace(workspaces, cwd) : workspaces.find(w => w.slug === 'default') ?? workspaces.find(w => w.name === '默认工作区')
  if (resume || flags.continue) {
    if (!resume && !chosen && !match && (cwd || workspaces.length > 1)) {
      throw new Error('当前目录没有可续接的会话，请使用 profer -r 搜索全部工作区。')
    }
    const session = resume ? await app.sessions.get(resume) : latest(await app.sessions.list(), chosen?.id ?? match?.id)
    if (!session || session.archived || session.draft || (chosen && session.workspaceId !== chosen.id)) throw new Error('没有可续接的会话')
    return { session }
  }
  // 工作区选择前不写入占位会话。无 ID 的 -r 只打开选择器，不偷偷打开最新会话。
  const workspace = chosen ?? match ?? (workspaces.length === 1 ? workspaces[0] : undefined)
  if (readOnly || !workspace || flags.resume === true) {
    if (flags.channel || flags.model) throw new Error('指定模型新建会话时，请用 --workspace 指定工作区')
    const session: AgentSessionMeta = { id: '', title: '', workspaceId: workspace?.id, createdAt: 0, updatedAt: 0 }
    const command = readOnly || flags.resume ? (workspace ? '/resume' : '/sessions') : '/workspace'
    return { session, command, workspaceName: workspace?.name }
  }
  const session = await app.sessions.create({ workspaceId: workspace.id, channelId: strFlag(flags, 'channel'), modelId: strFlag(flags, 'model') })
  return { session }
}

function matchingWorkspace(spaces: TerminalWorkspace[], cwd: string) {
  return spaces.filter(({ rootPath }) => {
    if (!rootPath || !isAbsolute(rootPath)) return false
    const sub = relative(rootPath, cwd)
    return !isAbsolute(sub) && sub !== '..' && !sub.startsWith(`..${sep}`)
  }).sort((a, b) => b.rootPath!.length - a.rootPath!.length)[0]
}
