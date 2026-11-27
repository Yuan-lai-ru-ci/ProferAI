import type { CoreMessagePage, RewindTarget, SDKMessage } from '@profer/shared'

/** 使用已提交的回退锚点，避免用后端 UUID 计数裁剪包含无 UUID 记录的分页。 */
export function clipAgentHistoryAfterRewind(messages: SDKMessage[], target: RewindTarget): SDKMessage[] {
  if (target.kind !== 'message') return []
  const end = messages.findIndex(message => 'uuid' in message && message.uuid === target.messageUuid)
  return messages.slice(0, end + 1)
}

export interface AgentHistoryPageLike {
  messages: SDKMessage[]
  startIndex?: number
  hasMore?: boolean
}

export interface AgentHistoryCursorState {
  startIndex: number
  hasMore: boolean
}

interface AgentHistoryResultBase {
  messages: SDKMessage[]
  cursor: AgentHistoryCursorState
  isPage: boolean
}

/** Core窗口只携带stored投影；不混入乐观/实时消息，不代替native CAS或路由身份。 */
export interface AgentCoreHistoryResult extends AgentHistoryResultBase {
  kind: 'core'
  isPage: true
  mapping: 'explicit' | 'missing'
  window: CoreMessagePage
}

interface AgentLegacyHistoryResult extends AgentHistoryResultBase {
  kind: 'legacy'
}

export type AgentHistoryLoadResult = AgentCoreHistoryResult | AgentLegacyHistoryResult

export type AgentHistoryRefreshNormalization = AgentHistoryLoadResult & {
  /** 旧页为消息数，Core页为裁掉的raw槽位数；不可用来slice解析后的消息。 */
  clippedCount: number
}

function invalidCoreWindow(): never { throw new Error('INVALID_AGENT_CORE_WINDOW') }
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const nonnegativeIndex = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

/** 只检查本层窗口合同，不按issue错误码猜测缺槽，也不将UUID当作raw位置。 */
function coreWindow(value: unknown): AgentCoreHistoryResult {
  if (!record(value) || !Array.isArray(value.messages) || !Array.isArray(value.issues)
    || typeof value.revision !== 'string' || !/^[a-f0-9]{64}$/.test(value.revision)
    || !nonnegativeIndex(value.total) || !nonnegativeIndex(value.startIndex) || !nonnegativeIndex(value.endIndex)
    || value.startIndex > value.endIndex || value.endIndex > value.total || value.hasMore !== (value.startIndex > 0)
    || value.messages.length > value.endIndex - value.startIndex) return invalidCoreWindow()
  const { startIndex, endIndex, total, revision, hasMore } = value
  const messages = Array.from(value.messages)
  if (messages.some(message => !record(message) || typeof message.type !== 'string')) return invalidCoreWindow()
  const issues: CoreMessagePage['issues'] = []
  for (const issue of value.issues) {
    if (!record(issue) || !nonnegativeIndex(issue.index) || issue.index < startIndex || issue.index >= endIndex
      || typeof issue.path !== 'string' || typeof issue.code !== 'string' || !issue.code) return invalidCoreWindow()
    issues.push({ index: issue.index, path: issue.path, code: issue.code })
  }
  const mapped = Object.hasOwn(value, 'messageIndexes')
  let messageIndexes: number[] | undefined
  if (mapped) {
    if (!Array.isArray(value.messageIndexes) || value.messageIndexes.length !== messages.length) return invalidCoreWindow()
    messageIndexes = []
    for (const index of value.messageIndexes) {
      if (!nonnegativeIndex(index) || index < startIndex || index >= endIndex
        || messageIndexes.length > 0 && index <= messageIndexes[messageIndexes.length - 1]!) return invalidCoreWindow()
      messageIndexes.push(index)
    }
  }
  const window: CoreMessagePage = { messages, issues, total, startIndex, endIndex, hasMore: hasMore as boolean, revision,
    ...(mapped ? { messageIndexes: messageIndexes! } : {}) }
  return { kind: 'core', mapping: mapped ? 'explicit' : 'missing', window, messages,
    cursor: { startIndex, hasMore: window.hasMore }, isPage: true }
}

/** 边界在raw区间内才可裁剪；origin即使在坏行或零解析消息处也有效。 */
function clipCoreWindow(result: AgentCoreHistoryResult, startIndex: number): AgentCoreHistoryResult {
  const page = result.window
  return coreWindow({ ...page, startIndex, hasMore: startIndex > 0,
    messages: page.messages.filter((_message, offset) => page.messageIndexes![offset]! >= startIndex),
    messageIndexes: page.messageIndexes!.filter(index => index >= startIndex),
    issues: page.issues.filter(issue => issue.index >= startIndex) })
}

/** 只有相同修订和显式位置才保持旧起点；旧Core整窗替换，不停用正常读取。 */
export function refreshAgentCoreHistoryWindow(
  page: CoreMessagePage,
  previous: Pick<CoreMessagePage, 'revision' | 'startIndex'> | null,
): AgentCoreHistoryResult & { clippedCount: number } {
  const result = coreWindow(page)
  if (!previous || previous.revision !== result.window.revision || result.mapping === 'missing'
    || !nonnegativeIndex(previous.startIndex) || previous.startIndex <= result.window.startIndex
    || previous.startIndex >= result.window.endIndex) return { ...result, clippedCount: 0 }
  return { ...clipCoreWindow(result, previous.startIndex), clippedCount: previous.startIndex - result.window.startIndex }
}

/** 兼容旧Core无映射的连续raw分页；不能跨修订、跨total或拼接重叠/断裂的窗口。 */
export function prependAgentCoreHistoryWindow(earlier: CoreMessagePage, current: CoreMessagePage): AgentCoreHistoryResult {
  const left = coreWindow(earlier), right = coreWindow(current)
  if (left.window.revision !== right.window.revision || left.window.total !== right.window.total
    || left.window.endIndex !== right.window.startIndex || left.window.startIndex === left.window.endIndex) {
    throw new Error('INCOMPATIBLE_AGENT_CORE_WINDOWS')
  }
  const mapped = left.mapping === 'explicit' && right.mapping === 'explicit'
  // 缺映射时整体省略，不能泄漏任何一个窗口的部分数组。
  return coreWindow(combineCoreWindows(left, right, mapped))
}

function combineCoreWindows(left: AgentCoreHistoryResult, right: AgentCoreHistoryResult, mapped: boolean): CoreMessagePage {
  const { messageIndexes: _indexes, ...base } = right.window
  return { ...base, startIndex: left.window.startIndex, hasMore: left.window.hasMore,
    messages: [...left.messages, ...right.messages], issues: [...left.window.issues, ...right.window.issues],
    ...(mapped ? { messageIndexes: [...left.window.messageIndexes!, ...right.window.messageIndexes!] } : {}) }
}

/** 尾部缓存按raw跨度裁剪；旧Core无位置证据时保留请求窗并显式降级，不伪造精确裁剪。 */
export function trimAgentCoreHistoryWindow(page: CoreMessagePage, maxRawSlots: number): AgentCoreHistoryResult {
  if (!Number.isSafeInteger(maxRawSlots) || maxRawSlots < 1) throw new Error('INVALID_AGENT_RAW_WINDOW_LIMIT')
  const result = coreWindow(page)
  const startIndex = Math.max(result.window.startIndex, result.window.endIndex - maxRawSlots)
  return result.mapping === 'missing' || startIndex === result.window.startIndex ? result : clipCoreWindow(result, startIndex)
}

/** 兼容分页对象与旧版纯数组返回值。旧数组由调用方的 hasMore 状态函数决定是否继续。 */
export function normalizeAgentHistoryResult(
  value: unknown,
  previous: AgentHistoryCursorState,
  legacyHasMore?: boolean,
): AgentHistoryLoadResult {
  if (record(value) && ('revision' in value || 'messageIndexes' in value)) return coreWindow(value)
  const isPage = !Array.isArray(value) && value !== null && typeof value === 'object' && 'messages' in value
  if (!isPage) {
    return {
      kind: 'legacy',
      messages: Array.isArray(value) ? value as SDKMessage[] : [],
      cursor: {
        startIndex: Math.max(0, previous.startIndex - (Array.isArray(value) ? value.length : 0)),
        hasMore: typeof legacyHasMore === 'boolean' ? legacyHasMore : previous.hasMore,
      },
      isPage: false,
    }
  }

  const page = value as AgentHistoryPageLike
  const messages = Array.isArray(page.messages) ? page.messages : []
  const startIndex = typeof page.startIndex === 'number'
    ? page.startIndex
    : Math.max(0, previous.startIndex - messages.length)
  return {
    kind: 'legacy',
    messages,
    cursor: {
      startIndex,
      // Older page objects may omit hasMore; a positive cursor still proves there is history.
      hasMore: page.hasMore === true || startIndex > 0,
    },
    isPage: true,
  }
}

/**
 * refresh（流结束 / 终止 / 出错 / rewind）后的窗口归一化。
 *
 * 触发 refresh 的 tail = 「已加载条数」+ 余量，而「已加载条数」本身已经包含上一次
 * refresh 顺带拉回的更早历史 —— 直接采用会让窗口每刷新一次向前膨胀一个余量
 * （用户凭空看到更早的若干轮对话），且随刷新次数线性累积、会话越长越明显。
 *
 * 这里裁掉超出原起点的前缀：窗口起点保持不动，只追加本轮新消息；同时把游标推进到
 * 实际显示的起点，保证后续「加载更早消息」不会重复拉取已经显示的区间。
 *
 * 越界保护：rewind 会把会话文件截断变小，原起点可能落在返回页之外。此时整页保留
 * （窗口重置），绝不裁剪，否则会把消息区裁空。
 *
 * @param page 归一化后的分页结果
 * @param previousStartIndex 本次 refresh 之前已加载窗口的起点；会话切换时为 null
 *   （此时窗口基准来自内存缓存，不存在跨 refresh 的累计膨胀）
 */
export function normalizeAgentHistoryRefresh(
  page: AgentHistoryLoadResult,
  previousStartIndex: number | null,
): AgentHistoryRefreshNormalization {
  if (page.kind === 'core') {
    // 现有调用方只有旧数字起点，没有previous revision；不可据此裁剪Core窗口。
    return refreshAgentCoreHistoryWindow(page.window, null)
  }
  const { messages, cursor } = page
  // 兼容旧版 preload 的纯数组返回：其推算出的 startIndex 会得到 overflow === 整页长度，
  // 交由下方边界守卫拦下；这里显式短路以表明意图。
  if (!page.isPage || previousStartIndex === null) {
    return { ...page, messages, cursor, isPage: page.isPage, clippedCount: 0 }
  }
  const overflow = previousStartIndex - cursor.startIndex
  // overflow <= 0：窗口没有前移，无需裁剪。
  // overflow >= messages.length：返回页整体早于原窗口（文件被截断 / 窗口重置），保留整页。
  if (overflow <= 0 || overflow >= messages.length) {
    return { ...page, messages, cursor, isPage: true, clippedCount: 0 }
  }
  const startIndex = cursor.startIndex + overflow
  return {
    ...page,
    messages: messages.slice(overflow),
    cursor: { startIndex, hasMore: startIndex > 0 },
    isPage: true,
    clippedCount: overflow,
  }
}
