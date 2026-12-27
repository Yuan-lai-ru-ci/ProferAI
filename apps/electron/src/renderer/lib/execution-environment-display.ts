import type { EnvironmentConnectionState, ProferEnvironment } from '@profer/shared'

export function environmentDisplayStatus(environment: ProferEnvironment, state: EnvironmentConnectionState | undefined, options: { current: boolean; opening: boolean }): { label: string; tone: 'online' | 'pending' | 'idle' | 'error' } {
  if (options.opening) return { label: '正在打开…', tone: 'pending' }
  if (environment.kind === 'local') return options.current ? { label: '本机直接运行', tone: 'online' } : { label: '本机', tone: 'idle' }
  const status = state?.status ?? 'disconnected'
  if (status === 'connected') return { label: '已连接', tone: 'online' }
  if (status === 'connecting') return { label: '连接中…', tone: 'pending' }
  if (status === 'error') return { label: '连接失败', tone: 'error' }
  return { label: '未连接', tone: 'idle' }
}

/** 当前环境是否应显示“重试”：远端且未连接、或最近一次连接失败。 */
export function needsRetry(environment: ProferEnvironment, state: EnvironmentConnectionState | undefined): boolean {
  if (environment.kind === 'local') return false
  const status = state?.status ?? 'disconnected'
  return status === 'disconnected' || status === 'error'
}

/** 点击列表行的动作：恢复中不响应；当前且断开的远端为重试；已连接或连接中的当前环境无动作。 */
export function resolveEnvironmentAction(
  environment: ProferEnvironment,
  state: EnvironmentConnectionState | undefined,
  options: { current: boolean; restoring: boolean },
): 'noop' | 'open' | 'retry' {
  if (options.restoring) return 'noop'
  if (!options.current) return 'open'
  return needsRetry(environment, state) ? 'retry' : 'noop'
}
