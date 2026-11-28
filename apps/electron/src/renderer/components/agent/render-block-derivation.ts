/** 原 SDK block → 归一化段 → 过程/回复分组；纯派生层不持有折叠或窗口状态。 */
import type {
  SDKAssistantMessage,
  SDKContentBlock,
  SDKMessage,
  SDKToolResultBlock,
  SDKToolUseBlock,
  SDKUserMessage,
} from '@profer/shared'
import { isGoalUpdateToolName } from '@profer/shared'
import { canonicalAgentToolName } from '@profer/shared'
import { normalizeThinkTagsInContentBlocks } from './thinking-tag-parser'
import { isTaskProgressTool } from './task-progress'
import type { ParsedAgentImageAttachment } from './image-attachment-marker'

export interface StableContentBlock extends IndexedContentBlock {
  identity: string
}

interface EnrichedBlock extends StableContentBlock {
  parentToolUseId?: string | null
}

interface DeriveAssistantTurnBlocksOptions {
  isStreaming?: boolean
  /** 无 UUID/stableKey 的旧消息由调用方提供对象引用身份，不依赖数组位置。 */
  getMessageIdentity: (message: SDKAssistantMessage) => string
}

export interface DerivedAssistantTurnBlocks {
  enrichedBlocks: EnrichedBlock[]
  topLevelItems: StableContentBlock[]
  topLevelBlocks: SDKContentBlock[]
  childBlocksMap: Map<string, SDKContentBlock[]>
  hasError: boolean
  errorContent: SDKAssistantMessage | null
}

export function deriveAssistantTurnBlocks(
  messages: SDKAssistantMessage[],
  options: DeriveAssistantTurnBlocksOptions,
): DerivedAssistantTurnBlocks {
  const enrichedBlocks: EnrichedBlock[] = []
  let hasError = false
  let errorContent: SDKAssistantMessage | null = null

  for (const message of messages) {
    const isError = !!message.error
    if (isError) {
      hasError = true
      errorContent = message
    }
    const blocks = message.message?.content
    if (!Array.isArray(blocks)) continue
    // 空输出回合：模型的思考就是这一轮唯一的产出，保留思考块让用户看到它想了什么。
    // 其余错误消息的 content 仍整条跳过，错误文案由 error 字段单独渲染。
    const keepThinkingOnly = isError && (message as { _errorCode?: string })._errorCode === 'empty_output'
    if (isError && !keepThinkingOnly) continue
    const stableKey = (message as unknown as { _proferStableKey?: unknown })._proferStableKey
    const messageIdentity = message.uuid
      || (typeof stableKey === 'string' ? stableKey : options.getMessageIdentity(message))
    for (const [rawIndex, rawBlock] of blocks.entries()) {
      if (keepThinkingOnly && rawBlock.type !== 'thinking') continue
      const toolId = rawBlock.type === 'tool_use' && typeof rawBlock.id === 'string' ? rawBlock.id : undefined
      const source = toolId ? `tool:${encodeURIComponent(toolId)}` : `block:${rawIndex}`
      const occurrences = new Map<string, number>()
      for (const block of normalizeThinkTagsInContentBlocks([rawBlock], {
        // 终态漏闭合标签仍保留既有正文兜底；流式阶段等待闭标签。
        unclosedTagAsText: !options.isStreaming,
      })) {
        const occurrence = occurrences.get(block.type) ?? 0
        occurrences.set(block.type, occurrence + 1)
        enrichedBlocks.push({
          block,
          index: enrichedBlocks.length,
          identity: `${encodeURIComponent(messageIdentity)}:${source}:${encodeURIComponent(block.type)}:${occurrence}`,
          parentToolUseId: message.parent_tool_use_id,
        })
      }
    }
  }

  const agentToolIds = new Set<string>()
  for (const { block } of enrichedBlocks) {
    if (block.type === 'tool_use') {
      const tool = block as SDKToolUseBlock
      if (tool.name === 'Agent' || tool.name === 'Task') agentToolIds.add(tool.id)
    }
  }
  const childBlocksMap = new Map<string, SDKContentBlock[]>()
  const topLevelItems: StableContentBlock[] = []
  for (const item of enrichedBlocks) {
    if (item.parentToolUseId && agentToolIds.has(item.parentToolUseId)) {
      const children = childBlocksMap.get(item.parentToolUseId) ?? []
      children.push(item.block)
      childBlocksMap.set(item.parentToolUseId, children)
    } else {
      topLevelItems.push({ block: item.block, index: topLevelItems.length, identity: item.identity })
    }
  }
  return {
    enrichedBlocks, topLevelItems,
    topLevelBlocks: topLevelItems.map((item) => item.block),
    childBlocksMap, hasError, errorContent,
  }
}

export interface IndexedContentBlock {
  block: SDKContentBlock
  /** 归一化位置只用于任务映射/展示顺序，不作为渲染身份。 */
  index: number
  /** 由原 SDK 消息与原 block 派生；旧的纯分组调用可以不传。 */
  identity?: string
}

export type AssistantTurnRenderItem<T extends IndexedContentBlock = IndexedContentBlock> =
  | { type: 'block'; item: T }
  | { type: 'visualization'; record: import('@profer/shared').VisualizationRecord; identity: string }
  | { type: 'image-output'; toolUseId: string; images: ParsedAgentImageAttachment[]; identity: string }
  | { type: 'process-group'; items: T[] }

interface BuildAssistantTurnRenderItemsOptions {
  isStreaming?: boolean
  /**
   * 已完成结果的 tool_use id（来自本轮 user 消息里的 tool_result）。
   * 流式期只有前置工具都已出结果，才把尾部正文当最终回复提前外置；否则收在过程组里，
   * 避免「正文先跳出来、工具一开又缩回折叠行」的来回抖动。
   */
  completedToolResultIds?: Set<string>
  /**
   * 已成功产出图片的工具调用 → 图片附件。
   * 位于本轮尾部的交付图片提升为独立内容块；过程阶段的图片由渲染层就地展示，随过程折叠。
   */
  imageOutputsByToolUseId?: Map<string, ParsedAgentImageAttachment[]>
  /**
   * 上层是否展示 thinking 块；显式 false 时把 thinking 从可见块里剔除。
   * 缺省 true 保持旧行为（不传的调用方不受影响）。
   */
  showThinking?: boolean
  /**
   * 思考是本轮唯一可见产出时，把思考块提到正文位置，而不是留在默认折叠的过程组里。
   * 否则「模型只回了思考」的回合收起来只剩一行「执行过程：1 段思考」。
   */
  promoteThinkingAsReply?: boolean
}

export function buildCompletedToolResultIds(turnMessages: SDKMessage[]): Set<string> {
  const ids = new Set<string>()
  for (const msg of turnMessages) {
    if (msg.type !== 'user') continue
    const userMsg = msg as SDKUserMessage
    const blocks = userMsg.message?.content
    if (!Array.isArray(blocks)) continue
    for (const b of blocks) {
      if (b.type !== 'tool_result') continue
      const rb = b as SDKToolResultBlock
      ids.add(rb.tool_use_id)
    }
  }
  return ids
}

/** 提升到正文的图片输出项，按其在 visibleBlocks 中的下标索引。 */
type PromotedImageOutput = Extract<AssistantTurnRenderItem, { type: 'image-output' }>

interface TrailingOutputSplit {
  /** 最终正文（最后一段连续 text）在数组中的起始下标 */
  textStartIndex: number
  /** 最终正文结束下标（含） */
  textEndIndex: number
}

/** 尾部提问工具（AskUserQuestion）：其前面的正文是本轮要展示给用户的问题背景，
 *  不是「给工具看的中间说明」，应外置为可见回复而不是随过程折叠。 */
function isAskUserQuestionTool(block: SDKContentBlock | undefined): boolean {
  return block?.type === 'tool_use'
    && canonicalAgentToolName((block as SDKToolUseBlock).name) === 'AskUserQuestion'
}

/**
 * 定位「最终正文」区间：数组里最后一段连续的 text 块。
 *
 * 过程阶段的中间说明（「我先查一下」「浏览器不可用，改用命令行」）必须随过程折叠；
 * 只有整轮收尾的那段正文外置。判据沿用旧链路：
 * - 最后一段 text 之后只允许是 thinking（模型可能先写正文、后补思考）；
 * - 也允许是 AskUserQuestion 提问工具（正文是向用户提出的问题背景，需常驻可见）；
 * - 若正文之后还跟着其它 tool_use，这段 text 是给工具看的中间说明，不算最终回复；
 * - 没有 text 时整轮都是过程。
 */
function getTrailingOutputSplit(blocks: SDKContentBlock[]): TrailingOutputSplit | null {
  let textEndIndex = -1
  for (let index = blocks.length - 1; index >= 0; index--) {
    if (blocks[index]?.type === 'text') {
      textEndIndex = index
      break
    }
  }
  if (textEndIndex < 0) return null

  for (let index = textEndIndex + 1; index < blocks.length; index++) {
    const trailing = blocks[index]
    if (trailing?.type === 'thinking') continue
    if (isAskUserQuestionTool(trailing)) continue
    return null
  }

  let textStartIndex = textEndIndex
  while (textStartIndex > 0 && blocks[textStartIndex - 1]?.type === 'text') {
    textStartIndex -= 1
  }
  return { textStartIndex, textEndIndex }
}

function areToolsBeforeIndexCompleted(
  blocks: SDKContentBlock[],
  endIndex: number,
  completedToolResultIds: Set<string> | undefined,
): boolean {
  if (!completedToolResultIds) return false

  // 末尾 text 前的所有 tool_use 索引（用于区分「单工具」与「多工具收尾」场景）
  const toolIndices: number[] = []
  for (let index = 0; index < endIndex; index++) {
    const block = blocks[index]
    if (block?.type !== 'tool_use') continue
    toolIndices.push(index)
  }
  if (toolIndices.length === 0) {
    // 没有 tool_use 时不认为"工具已完成"——流式中只有 thinking + 尾部 text
    // 时，text 还可能变成下一段过程。
    return false
  }

  // 多工具长序列：允许「最后一个工具的 result 还在路上」时也把尾部 text 外置——
  // 此时 text 几乎可以确定是最终回复（Agent 已开始收尾输出）。
  for (let i = 0; i < toolIndices.length; i++) {
    const isLastTool = i === toolIndices.length - 1
    if (toolIndices.length > 1 && isLastTool) continue
    const toolBlock = blocks[toolIndices[i]!] as SDKToolUseBlock
    if (!completedToolResultIds.has(toolBlock.id)) return false
  }

  return true
}

/**
 * 判定哪些图片输出工具的结果算「本轮交付内容」，需要从过程区提升到正文。
 *
 * 判据：该图片工具是本轮最后一个 tool_use（之后没有其它工具调用）。
 * 位于过程阶段的图片（后面还有工具调用）留在原地，跟随过程组一起折叠 ——
 * 否则试作图会跳到正文区，看起来像思考里的图跑到了正式输出。
 *
 * 流式期间位置尚未定型，一律不提升；过程组默认收起，缩略图随过程展开可见。
 * 轮次结束后再按最终形态判定，避免图片先出现在正文、随后又跳回过程区。
 */
function collectPromotedImageOutputs(
  blocks: IndexedContentBlock[],
  imageOutputsByToolUseId?: Map<string, ParsedAgentImageAttachment[]>,
  isStreaming?: boolean,
): Map<number, PromotedImageOutput> {
  const promoted = new Map<number, PromotedImageOutput>()
  if (isStreaming || !imageOutputsByToolUseId || imageOutputsByToolUseId.size === 0) return promoted

  let lastToolUseIndex = -1
  for (let index = blocks.length - 1; index >= 0; index--) {
    if (blocks[index]?.block.type === 'tool_use') {
      lastToolUseIndex = index
      break
    }
  }
  if (lastToolUseIndex < 0) return promoted

  const lastToolUse = blocks[lastToolUseIndex]!.block as SDKToolUseBlock
  if (typeof lastToolUse.id !== 'string') return promoted
  const images = imageOutputsByToolUseId.get(lastToolUse.id)
  if (!images || images.length === 0) return promoted

  promoted.set(lastToolUseIndex, {
    type: 'image-output',
    toolUseId: lastToolUse.id,
    images,
    identity: `image-output:${lastToolUse.id}`,
  })
  return promoted
}

/** thinking 块是否有可展示内容。上游偶尔回只有空白的块，字段类型也可能不是字符串。 */
export function hasRenderableThinking(block: SDKContentBlock): boolean {
  const thinking = (block as { thinking?: unknown }).thinking
  return typeof thinking === 'string' && thinking.trim().length > 0
}

/**
 * 本轮是否该把思考块默认展开。
 *
 * 只在「本轮唯一可见产出就是思考」时成立：既没有正文，也没有工具调用。纯工具轮次同样带思考块，
 * 但那不是空回合，把思考摊开会淹没真正要看的过程。goal 更新工具不计入可见产出（它不渲染）。
 * empty_output 的合成错误消息只有提示文案，也不算正文。
 */
export function shouldExpandThinkingByDefault(blocks: SDKContentBlock[], messages: SDKMessage[]): boolean {
  if (!blocks.some((block) => block.type === 'thinking' && hasRenderableThinking(block))) return false
  const hasVisibleToolUse = blocks.some(
    (block) => block.type === 'tool_use' && !isGoalUpdateToolName((block as SDKToolUseBlock).name),
  )
  if (hasVisibleToolUse) return false
  return !messages.some((message) => {
    if (message.type !== 'assistant') return false
    if (typeof (message as { _errorCode?: string })._errorCode === 'string') return false
    const content = (message as { message?: { content?: Array<{ type?: string; text?: string }> } }).message?.content
    return Array.isArray(content)
      && content.some((block) => block.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0)
  })
}

export function buildAssistantTurnRenderItems(
  blocks: StableContentBlock[],
  options?: BuildAssistantTurnRenderItemsOptions,
): AssistantTurnRenderItem<StableContentBlock>[]
export function buildAssistantTurnRenderItems(
  blocks: SDKContentBlock[],
  options?: BuildAssistantTurnRenderItemsOptions,
): AssistantTurnRenderItem[]
export function buildAssistantTurnRenderItems(
  blocks: SDKContentBlock[] | StableContentBlock[],
  options: BuildAssistantTurnRenderItemsOptions = {},
): AssistantTurnRenderItem[] {
  const mappedBlocks = blocks
    .map((entry, index): IndexedContentBlock => {
      // 新渲染链直接传派生 item，分组保持同一对象与身份；兼容既有纯 block 调用。
      if ('block' in entry && 'identity' in entry && 'index' in entry) return entry as StableContentBlock
      return { block: entry as SDKContentBlock, index }
    })
  const visibleBlocks = mappedBlocks
    .filter(({ block }) => {
      if (block.type === 'tool_use' && isGoalUpdateToolName((block as SDKToolUseBlock).name)) return false
      // TaskCreate/TaskUpdate/TodoWrite 不参与过程折叠：它们由 turn 顶部的任务进度卡
      // 常驻展示，保证「任务在跑、按顺序推进」不被过程摘要吞掉。
      if (block.type === 'tool_use' && isTaskProgressTool((block as SDKToolUseBlock).name)) return false
      // 上层已判定不展示思考（Pi 内核上只回摘要的 GPT/Codex 系）时，必须在派生阶段就剔除 thinking：
      // 否则过程组会把它算进执行过程摘要，展开后却什么都渲染不出来。
      if (block.type === 'thinking' && options.showThinking === false) return false
      // 上游（DeepSeek 系、部分 OpenAI 兼容网关）会回一个只有空白字符的 thinking 块。
      // 它既渲染不出内容，又会被算成「N 段思考」并撑出一个空的虚线框，直接剔除。
      if (block.type === 'thinking' && !hasRenderableThinking(block)) return false
      // 空白 text 会渲染成一行空内容，外置后还会把过程组切成两段，直接剔除。
      if (block.type === 'text' && !hasRenderableText(block)) return false
      return true
    })
  if (visibleBlocks.length === 0) return []

  // 只有本轮尾部交付的图片才提升为正文内容块；过程阶段生成的图片留在原位、随过程折叠。
  const imageItems = collectPromotedImageOutputs(visibleBlocks, options.imageOutputsByToolUseId, options.isStreaming)

  // 过程阶段与最终回复的划分沿用旧链路：只有整轮收尾的最后一段连续正文外置，
  // 其余 text（「我先查一下」「浏览器不可用，改用命令行」）都并入过程组折叠。
  //
  // `processBlocks` 特意用「剔除空白 thinking 之前」的块集：空白思考只说明思考内容
  // 还没到，不代表本轮没有过程阶段。否则 [空白思考, 正文] 会先把正文外置，等首个
  // tool_use 到达又收回过程组，用户在流式中看到正文先跳出去再缩回。
  const processBlocks = mappedBlocks
    .filter(({ block }) => {
      if (block.type === 'tool_use' && isGoalUpdateToolName((block as SDKToolUseBlock).name)) return false
      if (block.type === 'tool_use' && isTaskProgressTool((block as SDKToolUseBlock).name)) return false
      if (block.type === 'thinking' && options.showThinking === false) return false
      return true
    })
    .map(({ block }) => block)
  const renderBlocks = visibleBlocks.map(({ block }) => block)
  const hasProcessBlock = processBlocks.some((block) => block.type === 'tool_use' || block.type === 'thinking')
  const outputSplit = getTrailingOutputSplit(renderBlocks)
  const canSplitStreamingFinalOutput = !!options.isStreaming
    && hasProcessBlock
    && outputSplit !== null
    && outputSplit.textStartIndex > 0
    && areToolsBeforeIndexCompleted(renderBlocks, outputSplit.textStartIndex, options.completedToolResultIds)
  // 尾部正文后跟提问工具（AskUserQuestion）时，这段正文是向用户提问的背景。
  // 提问期间本轮仍显示为流式（等在用户回答），不能等收到 result 才外置，否则背景会一直折在过程里。
  const outputSplitEndsWithQuestion = outputSplit !== null
    && renderBlocks.slice(outputSplit.textEndIndex + 1).some((block) => isAskUserQuestionTool(block))
  const canTreatTrailingTextAsReply = !options.isStreaming || canSplitStreamingFinalOutput || !hasProcessBlock || outputSplitEndsWithQuestion
  const replyTextIndexes = new Set<number>()
  if (outputSplit && canTreatTrailingTextAsReply) {
    for (let index = outputSplit.textStartIndex; index <= outputSplit.textEndIndex; index++) {
      if (visibleBlocks[index]?.block.type === 'text') replyTextIndexes.add(index)
    }
  }
  // 图文混排：紧邻图片的连续 text 也算正文，保证「文字 → 图 → 文字」按原顺序呈现。
  // 图片前后没有直接相邻 text 的中间说明仍然留在过程组，不把长叙述搬进正文。
  for (const imageIndex of imageItems.keys()) {
    for (const step of [-1, 1]) {
      let index = imageIndex + step
      while (index >= 0 && index < visibleBlocks.length && visibleBlocks[index]?.block.type === 'text') {
        replyTextIndexes.add(index)
        index += step
      }
    }
  }
  // 运行中把助手所有文字都外置为可见反馈：像「能用了。开始演示：」这种关键进展
  // 不能被收进「执行过程」里等用户展开。思考与工具仍留在过程组；本轮完成后
  // 中间文字再按既有规则收拢回过程组，收尾正文照旧外置。
  if (options.isStreaming) {
    for (const [index, entry] of visibleBlocks.entries()) {
      if (entry.block.type === 'text') replyTextIndexes.add(index)
    }
  }

  const renderItems: AssistantTurnRenderItem[] = []
  let pendingProcess: IndexedContentBlock[] = []
  const flushProcess = (): void => {
    if (pendingProcess.length === 0) return
    renderItems.push({ type: 'process-group', items: pendingProcess })
    pendingProcess = []
  }

  for (const [index, entry] of visibleBlocks.entries()) {
    const imageItem = imageItems.get(index)
    if (imageItem) {
      flushProcess()
      renderItems.push(imageItem)
      continue
    }
    const block = entry.block
    if (block.type === 'text' && replyTextIndexes.has(index)) {
      flushProcess()
      renderItems.push({ type: 'block', item: entry })
      continue
    }
    // 思考是本轮唯一可见产出时提到正文位置：留在过程组里只会被折叠成一行摘要。
    if (options.promoteThinkingAsReply && block.type === 'thinking') {
      flushProcess()
      renderItems.push({ type: 'block', item: entry })
      continue
    }
    pendingProcess.push(entry)
  }
  flushProcess()
  return renderItems
}

/** text 块是否有可展示内容。 */
function hasRenderableText(block: SDKContentBlock): boolean {
  const text = (block as { text?: unknown }).text
  return typeof text === 'string' && text.trim().length > 0
}
