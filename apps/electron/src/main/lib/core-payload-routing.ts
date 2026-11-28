import type { CoreMessagePage, CoreMessagePageInput } from '@profer/shared'
import { captureCoreNativeRoute, type CoreNativeRoute } from './core-native-routing'
import { getCoreTargetGeneration, getCurrentCoreTargetId } from './core-target-service'

/** 先校验preload捕获的目标，再决定Core或明确legacy，禁止切换后误落本机。 */
export function captureCorePayloadRoute<T extends unknown[]>(input: unknown[]): {
  args: T; route: CoreNativeRoute | null; assertCurrent(): void
} {
  const args = input.slice()
  while (args.at(-1) === undefined && args.length) args.pop()
  const tail = args.at(-1)
  const hasScope = typeof tail === 'object' && tail !== null && '__proferCoreResourceScope' in tail
  const targetId = getCurrentCoreTargetId(), generation = getCoreTargetGeneration()
  if (hasScope) {
    const scope: unknown = tail.__proferCoreResourceScope
    args.pop()
    if (!scope || typeof scope !== 'object' || !('targetId' in scope) || typeof scope.targetId !== 'string'
      || !('generation' in scope) || !Number.isSafeInteger(scope.generation) || (scope.generation as number) < 0
      || scope.targetId !== targetId || scope.generation !== generation) throw new Error('Core payload scope 无效或已过期')
  }
  while (args.at(-1) === undefined && args.length) args.pop()
  const route = captureCoreNativeRoute(args[0] as string)
  if (route && !hasScope) throw new Error('Core payload 请求缺少scope')
  const assertCurrent = (): void => {
    if (getCurrentCoreTargetId() !== targetId || getCoreTargetGeneration() !== generation) throw new Error('Core 已切换，拒绝旧payload请求')
    route?.assertCurrent()
  }
  assertCurrent()
  return { args: args as T, route, assertCurrent }
}

/** Renderer可保留超过200条；单次Core读取仍按真实页限额，禁止跨revision拼历史。 */
export async function readCorePayloadPage(route: CoreNativeRoute, input: CoreMessagePageInput, assertCurrent: () => void): Promise<CoreMessagePage> {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !['tail', 'turns', 'before'].includes(key))
    || input.tail !== undefined && (input.turns !== undefined || !Number.isSafeInteger(input.tail) || input.tail < 1)
    || input.turns !== undefined && (!Number.isSafeInteger(input.turns) || input.turns < 1 || input.turns > 20)
    || input.before !== undefined && (!Number.isSafeInteger(input.before) || input.before < 0)) throw new Error('INVALID_PAYLOAD_REQUEST')
  const assertPage = (page: CoreMessagePage, tail: number | undefined, before: number | undefined): void => {
    if (!Array.isArray(page.messages) || !Array.isArray(page.issues) || !/^[a-f0-9]{64}$/.test(page.revision)
      || !Number.isSafeInteger(page.total) || page.total < 0 || page.endIndex !== Math.min(before ?? page.total, page.total)
      || (tail !== undefined
        ? page.startIndex !== Math.max(0, page.endIndex - tail)
        : !Number.isSafeInteger(page.startIndex) || page.startIndex < 0 || page.startIndex > page.endIndex)
      || page.hasMore !== (page.startIndex > 0)) throw new Error('INVALID_PAYLOAD_PAGE')
    if (Object.hasOwn(page, 'messageIndexes') && (!Array.isArray(page.messageIndexes) || page.messageIndexes.length !== page.messages.length
      || page.messageIndexes.some((index, offset, indexes) => !Number.isSafeInteger(index) || index < page.startIndex || index >= page.endIndex
        || offset > 0 && index <= indexes[offset - 1]!))) throw new Error('INVALID_PAYLOAD_PAGE')
  }
  if (input.turns !== undefined) {
    // 对话组模式由 Core 负责轮次边界，桌面只校验响应形状，不再按消息条数二次切页。
    assertCurrent()
    const page = await route.client.getMessagePage(route.sessionId, { turns: input.turns, ...(input.before !== undefined ? { before: input.before } : {}) }, assertCurrent)
    assertCurrent()
    assertPage(page, undefined, input.before)
    return page
  }
  const chunks: CoreMessagePage[] = []
  let before = input.before, targetStart: number | undefined
  for (;;) {
    const tail = Math.min(200, targetStart === undefined ? input.tail ?? 200 : before! - targetStart)
    assertCurrent()
    const page = await route.client.getMessagePage(route.sessionId, { tail, ...(before !== undefined ? { before } : {}) }, assertCurrent)
    assertCurrent()
    const first = chunks[0]
    if (first && (page.revision !== first.revision || page.total !== first.total)) throw new Error('PAYLOAD_REVISION_CONFLICT')
    assertPage(page, tail, before)
    chunks.push(page)
    targetStart ??= Math.max(0, page.endIndex - (input.tail ?? page.endIndex))
    if (page.startIndex <= targetStart) break
    before = page.startIndex
  }
  const first = chunks[0]!, earliest = chunks.at(-1)!, chronological = chunks.toReversed()
  // 一块旧Core页无映射就整体省略，不能让首块spread泄漏成部分对齐数组。
  const { messageIndexes: _firstIndexes, ...base } = first
  return { ...base, messages: chronological.flatMap(page => page.messages),
    ...(chunks.every(page => Object.hasOwn(page, 'messageIndexes')) ? { messageIndexes: chronological.flatMap(page => page.messageIndexes!) } : {}),
    issues: chronological.flatMap(page => page.issues), startIndex: earliest.startIndex, hasMore: earliest.hasMore }
}
