import { AUTOMATION_IPC_CHANNELS, type Automation } from '@profer/shared'

export interface RecommendationAutomationRoute {
  (channel: string, args: unknown[]): Promise<{ result: unknown } | null>
}

/**
 * 推荐刷新必须读当前数据归属方。
 *
 * Core 接管后桌面 automation-manager 的 readIndex 会直接拒绝（“请从 Core 查询”）。
 * route 返回 null 表示当前是未接管的旧桌面链，才允许回读桌面账本。
 */
export async function collectRecommendationAutomations(deps: {
  route: RecommendationAutomationRoute
  legacy: () => Automation[]
}): Promise<Automation[]> {
  const routed = await deps.route(AUTOMATION_IPC_CHANNELS.LIST, [])
  if (!routed) return deps.legacy()
  if (!Array.isArray(routed.result)) throw new Error('Automation列表响应无效')
  return routed.result as Automation[]
}