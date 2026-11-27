/**
 * 渲染窗口 —— 把一轮回复拆成「过程」与「回复」两类段，各自独立套一个尾部窗口。
 *
 * 目的：过程（思考 + 工具调用）可能累积几百段，而用户真正要读的是回复正文。
 * 如果两类共用一个窗口，过程会把回复挤出可视范围；分开计数后，过程再长也不影响回复。
 *
 * 本模块只做「渲染裁剪」，不改动底层数据，也不影响任何派生计算（任务映射、迷你地图等）。
 * 展开/收起属于渲染层职责，这里只负责把被折叠的段原样交出去。
 */
import type { AssistantTurnRenderItem, IndexedContentBlock } from './render-block-derivation'

/** 段窗口配置；过程与回复分别计数 */
export interface RenderWindowLimits {
  /** 回复区保留的最近段数 */
  replySegments: number
  /** 过程区保留的最近段数 */
  processSegments: number
}

/** 初始粗值：回复按「2~3 屏」估，过程按「用户极少回看」估；后续按实测调整 */
export const DEFAULT_RENDER_WINDOW: RenderWindowLimits = {
  replySegments: 30,
  processSegments: 20,
}

export interface RenderWindowOptions {
  /**
   * 过程区显式折叠的前导段数。
   *
   * 由调用方按「内容未挂载时才允许推进」冻结（见 process-fold-gate）：
   * 折叠会移走已经渲染出来的段，只有在内容不可见时推进才不会造成可见重排。
   * 省略时退化为按 processSegments 即时计算的尾部窗口。
   */
  processFoldCount?: number
}

export interface WindowedTurnItems<T extends IndexedContentBlock = IndexedContentBlock> {
  /** 窗口内的渲染项（保持原顺序） */
  items: AssistantTurnRenderItem<T>[]
  /** 过程区被折叠的段（最早的若干段，按原顺序） */
  foldedProcessItems: T[]
  /** 回复区被折叠的段（按原顺序） */
  foldedReplyItems: T[]
  /** 回复区完整折叠项（含可视结果/图片输出），用于保持原有展示顺序。 */
  foldedReplyRenderItems: Array<Extract<AssistantTurnRenderItem<T>, { type: 'block' | 'visualization' | 'image-output' }>>
}

/**
 * 按过程/回复两个窗口裁剪一轮的渲染项。
 *
 * - 窗口锚定末尾：保留最近 N 段，更早的进 folded*Items
 * - 过程与回复独立计数，互不挤占
 * - 不修改入参，返回新数组
 */
export function applyRenderWindow<T extends IndexedContentBlock>(
  items: AssistantTurnRenderItem<T>[],
  limits: RenderWindowLimits = DEFAULT_RENDER_WINDOW,
  options: RenderWindowOptions = {},
): WindowedTurnItems<T> {
  const processLimit = Math.max(0, limits.processSegments)
  const replyLimit = Math.max(0, limits.replySegments)

  // 回复项（type !== 'process-group'）可能与过程组交错；统一取尾部窗口。
  const replyIndexes: number[] = []
  for (let index = 0; index < items.length; index++) {
    if (items[index]!.type !== 'process-group') replyIndexes.push(index)
  }
  const replyKeepFrom = Math.max(0, replyIndexes.length - replyLimit)
  const visibleReplyIndexes = new Set(replyIndexes.slice(replyKeepFrom))
  const foldedReplyRenderItems = replyIndexes.slice(0, replyKeepFrom)
    .map((index) => items[index] as Extract<AssistantTurnRenderItem<T>, { type: 'block' | 'visualization' | 'image-output' }>)
  const foldedReplyItems: T[] = foldedReplyRenderItems.flatMap((item) => item.type === 'block' ? [item.item] : [])

  const windowed: AssistantTurnRenderItem<T>[] = []
  const foldedProcessItems: T[] = []
  // 一轮里可能有多个过程组（正文把过程切开时），折叠计数按全轮统一从最早的段开始。
  const totalProcessItems = items.reduce((count, item) => count + (item.type === 'process-group' ? item.items.length : 0), 0)
  const foldTarget = options.processFoldCount !== undefined
    ? Math.min(Math.max(0, options.processFoldCount), totalProcessItems)
    : Math.max(0, totalProcessItems - processLimit)
  let foldRemaining = foldTarget

  for (let index = 0; index < items.length; index++) {
    const item = items[index]!
    if (item.type !== 'process-group') {
      if (visibleReplyIndexes.has(index)) windowed.push(item)
      continue
    }
    const foldCount = Math.min(foldRemaining, item.items.length)
    foldRemaining -= foldCount
    foldedProcessItems.push(...item.items.slice(0, foldCount))
    if (foldCount < item.items.length) {
      windowed.push(foldCount === 0 ? item : { type: 'process-group', items: item.items.slice(foldCount) })
    }
  }

  return { items: windowed, foldedProcessItems, foldedReplyItems, foldedReplyRenderItems }
}
