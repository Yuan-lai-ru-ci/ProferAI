import { listCoreTargets } from './core-target-service'

/** 剥离 preload 的末尾 scope，并在所有权判断前校验来源。旧 legacy 调用允许无 envelope。 */
export function captureCoreMaintenanceScope<T extends unknown[]>(rawArgs: unknown[]): { args: T; assertCurrent: () => void } {
  const args = rawArgs.slice()
  const tail: unknown = args.at(-1)
  const hasScope = typeof tail === 'object' && tail !== null && '__proferCoreResourceScope' in tail
  const supplied: unknown = hasScope ? (tail as Record<string, unknown>).__proferCoreResourceScope : undefined
  const current = listCoreTargets()
  let captured = { targetId: current.currentId, generation: current.generation }
  if (hasScope) {
    args.pop()
    if (typeof supplied !== 'object' || supplied === null
      || !('targetId' in supplied) || typeof supplied.targetId !== 'string'
      || !('generation' in supplied) || typeof supplied.generation !== 'number'
      || !Number.isSafeInteger(supplied.generation) || supplied.generation < 0) {
      throw new Error('Core 维护请求 scope 无效')
    }
    captured = { targetId: supplied.targetId, generation: supplied.generation }
  }
  // 也捕获无 scope 的旧 legacy 请求，防止 lazy import 等待期间切走再切回。
  const assertCurrent = (): void => {
    const target = listCoreTargets()
    if (target.currentId !== captured.targetId || target.generation !== captured.generation) {
      throw new Error('Core 已切换，拒绝旧维护请求')
    }
  }
  assertCurrent()
  return { args: args as T, assertCurrent }
}
