import { captureCoreDomainRoute } from './core-domain-routing'
import type { VisualizationRouteOperation } from './visualization-ipc'

/**
 * Core 接管时把可视化读写派发到当前 Core；返回 null 表示数据归桌面、走本机实现。
 *
 * preload 的目标 scope 若存在，会作为参数组末尾的 envelope 由 captureCoreDomainRoute 剥离。
 */
export function createVisualizationCoreRoute() {
  return async (operation: VisualizationRouteOperation, rawArgs: unknown[]): Promise<{ result: unknown } | null> => {
    const route = captureCoreDomainRoute(rawArgs)
    if (!route) return null
    const args = route.args
    if (operation === 'listVisualizations') {
      const sessionId = typeof args[0] === 'string' ? args[0] : ''
      return { result: await route.dispatch(operation, [sessionId ? route.rawSessionId(sessionId) : sessionId]) }
    }
    const raw = args[0]
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('可视化请求参数非法')
    const input = raw as Record<string, unknown>
    const sessionId = typeof input.sessionId === 'string' ? route.rawSessionId(input.sessionId) : ''
    const mapped = operation === 'saveVisualizationViewState'
      ? [sessionId, input.id, input.revision, input.state]
      : [sessionId, input.id, input.revision]
    return { result: await route.dispatch(operation, mapped) }
  }
}
