/** 默认复用现有服务；只有显式 --core 才允许冷启动外部进程。 */
import { classifyAgentHistory, type AgentSessionMeta } from '@profer/shared'
import { boolFlag } from '../args'
import { connectLocalCore, existingCore } from '../local-core'
import { cliChannelDir, resolveConfigDir } from '../paths'
import { UsageError } from '../output'
import type { CommandContext } from '../registry'

export type RunHost =
  | { kind: 'core'; core: Awaited<ReturnType<typeof connectLocalCore>> }
  | { kind: 'sdk'; configDir: string; channelDir: string }

/** `--core` / `--local` 互斥；两者都只接受布尔形式。 */
export function assertRunMode(flags: CommandContext['args']['flags']): { explicitCore: boolean; local: boolean } {
  for (const key of ['local', 'core']) {
    if (key in flags && !boolFlag(flags, key)) throw new UsageError(`--${key} 不接受参数`)
  }
  const local = boolFlag(flags, 'local')
  const explicitCore = boolFlag(flags, 'core')
  if (local && explicitCore) throw new UsageError('--local 与 --core 不能同时使用')
  return { explicitCore, local }
}

export async function selectRunHost({ args, pathOpts }: CommandContext): Promise<RunHost> {
  const { explicitCore, local } = assertRunMode(args.flags)
  if (!local) {
    // existingCore 仅在服务不存在或已退出时返回空；鉴权和协议错误不能静默换道。
    const core = explicitCore ? await connectLocalCore(pathOpts, { autoStart: true }) : await existingCore(pathOpts)
    if (core) return { kind: 'core', core }
  }
  return { kind: 'sdk', configDir: resolveConfigDir(pathOpts), channelDir: cliChannelDir(pathOpts) }
}

/** 与 Core 路径同一判据（classifyAgentHistory）：旧引擎/未知来源历史只读，不能续接。 */
export function assertRunnableHistory(session: Pick<AgentSessionMeta, 'agentRuntime'>): void {
  if (classifyAgentHistory(session.agentRuntime) !== 'pi') {
    throw new Error('此历史会话仅可查看或导出，不能用终端续接。请新建 Pi 会话。')
  }
}
