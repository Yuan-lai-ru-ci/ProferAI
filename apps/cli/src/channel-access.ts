import { ownerChannels } from './owner-channels'
export { ownerChannels }
import type { ProferChannelConfig } from '@profer/sdk'
import { existingCore } from './local-core'
import { cliChannelDir, type PathOptions } from './paths'
import type { ChannelSetup } from './channel-input'
export { channelInput, fetchCatalog, manualProvider, validateBaseUrl } from './channel-input'

export type ChannelSummary = Omit<ProferChannelConfig, 'apiKey' | 'codexOAuthCredentials' | 'xaiOAuthCredentials'>
export interface ChannelAccess extends ChannelSetup {
  list(): Promise<ChannelSummary[]>
  rotate(id: string, apiKey: string): Promise<void>
}

/** 本机服务有自己的渠道目录；无服务时只读磁盘，不为列举渠道申请执行写锁。 */
export async function listChannels(paths: PathOptions): Promise<ChannelSummary[]> {
  // Windows 独立服务尚未开放，不能为只读命令强制查找外部 profer-core.exe。
  if (process.platform !== 'win32') {
    const core = await existingCore(paths)
    if (core) return ownerChannels(core).list()
  }
  const { listSavedChannels } = await import('@profer/sdk/embedded')
  return listSavedChannels(cliChannelDir(paths))
}

/** 已有 owner 继续持锁；冷启动只借用本地 SDK，不在命令结束后留下守护进程。 */
export async function withChannels<T>(paths: PathOptions, run: (access: ChannelAccess) => Promise<T>): Promise<T> {
  const core = await existingCore(paths)
  if (core) return run(ownerChannels(core))
  const { openTerminal } = await import('@profer/sdk/embedded')
  const host = await openTerminal({ configDir: cliChannelDir(paths) })
  try { return await run(host.channels) }
  finally { await host.close() }
}
