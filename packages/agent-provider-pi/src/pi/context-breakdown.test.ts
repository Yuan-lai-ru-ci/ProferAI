import { describe, expect, test } from 'bun:test'
import type { SDKAssistantMessage } from '@profer/shared'
import type { AssistantMessage, ImageContent, Message, SystemMessage, Tool, ToolResultMessage, UserMessage } from '@earendil-works/pi-ai'
import * as estimateUtils from '@earendil-works/pi-ai/utils/estimate'
import * as transcriptUtils from '@earendil-works/pi-ai/utils/transcript'
import * as textUtils from '@earendil-works/pi-ai/utils/text'
import {
  allocateContextBreakdown,
  contextBreakdownForAssistantMessage,
  estimatePiContextBreakdownWeights,
  loadPiContextMeter,
  type PiContextBreakdownWeights,
  type PiContextMeter,
} from './context-breakdown'

const { estimateTextTokens } = estimateUtils
const meter: PiContextMeter = {
  estimateMessageTokens: estimateUtils.estimateMessageTokens,
  estimateTextTokens: estimateUtils.estimateTextTokens,
  getCurrentSystemMessage: transcriptUtils.getCurrentSystemMessage,
  getSystemMessageText: textUtils.getSystemMessageText,
}

const readTool: Tool = {
  name: 'read_file',
  description: 'Read a file',
  parameters: { type: 'object', properties: { path: { type: 'string' } } } as Tool['parameters'],
}

const grepTool: Tool = {
  name: 'grep',
  description: 'Search files',
  parameters: { type: 'object', properties: { pattern: { type: 'string' } } } as Tool['parameters'],
}

function assistantMessage(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: 'assistant',
    content: [
      { type: 'text', text: 'answer' },
      { type: 'thinking', thinking: 'plan' },
      { type: 'toolCall', id: 'call-1', name: 'read_file', arguments: { path: '/tmp/a' } },
    ],
    api: 'anthropic-messages',
    provider: 'anthropic',
    model: 'test-model',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'toolUse',
    timestamp: 4,
    ...overrides,
  }
}

function imageBlock(dataLength: number): ImageContent {
  return { type: 'image', data: 'A'.repeat(dataLength), mimeType: 'image/png' }
}

function sdkAssistant(usage: SDKAssistantMessage['message']['usage'], extra: Partial<SDKAssistantMessage> = {}): SDKAssistantMessage {
  return {
    type: 'assistant',
    message: { content: [{ type: 'text', text: 'ok' }], usage, stop_reason: 'stop' },
    parent_tool_use_id: null,
    ...extra,
  }
}

describe('estimatePiContextBreakdownWeights', () => {
  const system: SystemMessage = { role: 'system', content: 'SYSTEM', toolsAdded: [readTool, grepTool], timestamp: 0 }
  const projectInstruction: SystemMessage = { role: 'system', content: 'PROJECT', timestamp: 1 }
  const user: UserMessage = { role: 'user', content: [imageBlock(50), { type: 'text', text: 'hello' }], timestamp: 2 }
  const assistant = assistantMessage()
  const toolResult: ToolResultMessage = {
    role: 'toolResult',
    toolCallId: 'call-1',
    toolName: 'read_file',
    content: [{ type: 'text', text: 'file body' }],
    isError: false,
    timestamp: 5,
  }
  const messages: Message[] = [system, projectInstruction, user, assistant, toolResult]

  test('按 Pi 0.86 transcript system 消息拆分系统指令与工具声明，消息/工具回包各归其类', () => {
    const weights = estimatePiContextBreakdownWeights({ messages }, meter)
    expect(weights.systemInstructions).toBe(estimateTextTokens('SYSTEM\n\nPROJECT'))
    expect(weights.toolDefinitions).toBe(estimateTextTokens(JSON.stringify([readTool, grepTool])))
    // user: text 5 + image 4800 chars -> 1202 tokens
    // assistant: text 6 + thinking 4 + toolCall name 9 + JSON args 17 = 36 chars -> 9 tokens
    expect(weights.messages).toBe(1202 + 9)
    // toolResult: 'file body' 9 chars -> 3 tokens
    expect(weights.toolResults).toBe(3)
    expect(weights).toEqual({
      systemInstructions: 4,
      toolDefinitions: estimateTextTokens(JSON.stringify([readTool, grepTool])),
      messages: 1211,
      toolResults: 3,
    })
  })

  test('图片附件只按固定权重估算，不受 base64 长度影响，也不序列化附件内容', () => {
    const shortImage = estimatePiContextBreakdownWeights({
      messages: [{ role: 'user', content: [imageBlock(10), { type: 'text', text: 'hello' }], timestamp: 1 }],
    }, meter)
    const longImage = estimatePiContextBreakdownWeights({
      messages: [{ role: 'user', content: [imageBlock(200_000), { type: 'text', text: 'hello' }], timestamp: 1 }],
    }, meter)
    expect(shortImage.messages).toBe(1202)
    expect(longImage.messages).toBe(1202)
  })

  test('工具移除后工具声明按当前生效集合计算', () => {
    const removed: SystemMessage = { role: 'system', content: '', toolsRemoved: [{ name: 'grep' }], timestamp: 3 }
    const weights = estimatePiContextBreakdownWeights({ messages: [system, removed] }, meter)
    expect(weights.toolDefinitions).toBe(estimateTextTokens(JSON.stringify([readTool])))
  })

  test('只读估算，不修改传入的消息与内容', () => {
    const frozenMessages = Object.freeze(messages.map(message => Object.freeze({ ...message }))) as unknown as Message[]
    expect(() => estimatePiContextBreakdownWeights({ messages: frozenMessages }, meter)).not.toThrow()
    expect(frozenMessages).toEqual(messages)
  })

  test('运行时动态加载 Pi 计量函数（纯 ESM 不能进入 CJS 顶层 require）', async () => {
    const loaded = await loadPiContextMeter()
    expect(typeof loaded.estimateMessageTokens).toBe('function')
    expect(typeof loaded.estimateTextTokens).toBe('function')
    expect(typeof loaded.getCurrentSystemMessage).toBe('function')
    expect(typeof loaded.getSystemMessageText).toBe('function')
  })
})

describe('allocateContextBreakdown', () => {
  const weights: PiContextBreakdownWeights = { systemInstructions: 100, toolDefinitions: 300, messages: 50, toolResults: 50 }

  test('按权重用最大余数法分配，非负整数且合计严格等于含缓存实测输入', () => {
    const breakdown = allocateContextBreakdown(weights, 1001)
    expect(breakdown).toEqual({ systemInstructions: 200, toolDefinitions: 601, messages: 100, toolResults: 100 })
    expect(Object.values(breakdown!).every(value => Number.isSafeInteger(value) && value >= 0)).toBe(true)
    expect(Object.values(breakdown!).reduce((sum, value) => sum + value, 0)).toBe(1001)
  })

  test.each([1, 2, 3, 7, 10, 11, 4096, 123_457])('任意实测输入 %i 都严格配平', (inputTokens) => {
    const breakdown = allocateContextBreakdown({ systemInstructions: 3, toolDefinitions: 0, messages: 5, toolResults: 2 }, inputTokens)!
    expect(breakdown.toolDefinitions).toBe(0)
    const sum = breakdown.systemInstructions + breakdown.toolDefinitions + breakdown.messages + breakdown.toolResults
    expect(sum).toBe(inputTokens)
    for (const value of Object.values(breakdown)) expect(Number.isSafeInteger(value) && value >= 0).toBe(true)
  })

  test('权重或总量无效时不产出明细', () => {
    expect(allocateContextBreakdown(weights, 0)).toBeUndefined()
    expect(allocateContextBreakdown(weights, -1)).toBeUndefined()
    expect(allocateContextBreakdown(weights, 10.5)).toBeUndefined()
    expect(allocateContextBreakdown(weights, Number.NaN)).toBeUndefined()
    expect(allocateContextBreakdown({ systemInstructions: 0, toolDefinitions: 0, messages: 0, toolResults: 0 }, 10)).toBeUndefined()
    expect(allocateContextBreakdown({ ...weights, messages: -1 }, 10)).toBeUndefined()
    expect(allocateContextBreakdown({ ...weights, messages: Number.NaN }, 10)).toBeUndefined()
  })
})

describe('contextBreakdownForAssistantMessage', () => {
  const weights: PiContextBreakdownWeights = { systemInstructions: 10, toolDefinitions: 20, messages: 30, toolResults: 40 }

  test('按消息自身 usage 的 input + cache_read + cache_creation 配平', () => {
    const breakdown = contextBreakdownForAssistantMessage(
      sdkAssistant({ input_tokens: 120, output_tokens: 30, cache_read_input_tokens: 500, cache_creation_input_tokens: 80 }),
      weights,
    )
    expect(breakdown).toBeDefined()
    const sum = breakdown!.systemInstructions + breakdown!.toolDefinitions + breakdown!.messages + breakdown!.toolResults
    expect(sum).toBe(120 + 500 + 80)
    expect(breakdown).toEqual({ systemInstructions: 70, toolDefinitions: 140, messages: 210, toolResults: 280 })
  })

  test('错误消息、失败终态与无效 usage 都不携带明细', () => {
    expect(contextBreakdownForAssistantMessage(undefined as never, weights)).toBeUndefined()
    expect(contextBreakdownForAssistantMessage(sdkAssistant({ input_tokens: 10 }), undefined)).toBeUndefined()
    expect(contextBreakdownForAssistantMessage(sdkAssistant({ input_tokens: 10 }, { error: { message: 'failed' } }), weights)).toBeUndefined()
    expect(contextBreakdownForAssistantMessage(
      { message: { content: [], usage: { input_tokens: 10 }, stop_reason: 'error' } },
      weights,
    )).toBeUndefined()
    expect(contextBreakdownForAssistantMessage(sdkAssistant(undefined), weights)).toBeUndefined()
    expect(contextBreakdownForAssistantMessage(sdkAssistant({ input_tokens: 0, cache_read_input_tokens: 0 }), weights)).toBeUndefined()
    expect(contextBreakdownForAssistantMessage(sdkAssistant({ input_tokens: 10, cache_read_input_tokens: 2.5 }), weights)).toBeUndefined()
    expect(contextBreakdownForAssistantMessage(sdkAssistant({ input_tokens: -1 }), weights)).toBeUndefined()
  })
})
