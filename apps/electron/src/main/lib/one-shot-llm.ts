/**
 * 一次性 LLM 调用的请求体构造（纯函数）。
 *
 * 从 retrospective-service 拆出来，避免「回合结束建议」在启动时静态加载整个回溯服务
 * （回溯服务依赖项目图与会话存储，是动态导入的重模块）。
 */

import { AnthropicAdapter, GoogleAdapter, OpenAIResponsesAdapter } from '@profer/core'
import type { ProviderAdapter } from '@profer/core'

export type OneShotProtocol = 'openai-chat' | 'anthropic' | 'google' | 'responses'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 把标题请求的骨架改写成「一次性请求」。
 *
 * 不能只看 URL 二分判断协议：Google 的生成端点是 `:generateContent`，Responses 是
 * `/responses`，两者既不是 `/chat/completions`，也不该被当成 Anthropic messages。
 * 协议由调用方从适配器实例判定后传入（`resolveOneShotProtocol`），这里只负责改写。
 *
 * `json=false` 用于纯文本输出（例如下一句输入建议）：OpenAI Chat 不带
 * `response_format`，Google 不要求 JSON MIME；Anthropic / Responses 本身没有 JSON 模式。
 */
export function buildOneShotBody(
  skeleton: Record<string, unknown>,
  protocol: OneShotProtocol,
  systemPrompt: string,
  userPrompt: string,
  maxTokens: number,
  json = true,
): Record<string, unknown> {
  const body: Record<string, unknown> = { ...skeleton }

  if (protocol === 'google') {
    // Google 原生协议：顶层只认 contents / systemInstruction / generationConfig，
    // 其余字段（messages、system、max_tokens、temperature、stream）都是非法字段。
    const generationConfig = isRecord(body.generationConfig) ? { ...body.generationConfig } : {}
    generationConfig.maxOutputTokens = maxTokens
    generationConfig.temperature = 0
    if (json) generationConfig.responseMimeType = 'application/json'
    else delete generationConfig.responseMimeType
    body.contents = [{ role: 'user', parts: [{ text: userPrompt }] }]
    body.systemInstruction = { parts: [{ text: systemPrompt }] }
    body.generationConfig = generationConfig
    delete body.max_tokens
    delete body.temperature
    delete body.stream
    return body
  }

  if (protocol === 'responses') {
    // OpenAI Responses 协议：system → instructions，上限 → max_output_tokens。
    body.instructions = systemPrompt
    body.input = [{ role: 'user', content: userPrompt }]
    body.max_output_tokens = maxTokens
    body.temperature = 0
    delete body.max_tokens
    return body
  }

  if (protocol === 'openai-chat') {
    body.messages = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ]
    body.max_tokens = maxTokens
    body.temperature = 0
    if (json) body.response_format = { type: 'json_object' }
    else delete body.response_format
    return body
  }

  // Anthropic messages：system 是顶层字段，messages 只放对话。
  body.system = systemPrompt
  body.messages = [{ role: 'user', content: userPrompt }]
  body.max_tokens = maxTokens
  body.temperature = 0
  return body
}

/**
 * 从适配器实例判定一次性调用该用哪种请求体形态。
 *
 * 不能用 URL 或骨架字段猜：商业代管路由会把 url 换成 `/v1/proxy/chat` / `/v1/proxy/messages`，
 * 而 Chat Completions 与 Anthropic 的骨架字段完全一样，猜错就会把 `system` 塞进
 * OpenAI 请求体（或反之）。适配器类就是协议的单一事实源。
 */
export function resolveOneShotProtocol(adapter: ProviderAdapter): OneShotProtocol {
  if (adapter instanceof GoogleAdapter) return 'google'
  if (adapter instanceof OpenAIResponsesAdapter) return 'responses'
  if (adapter instanceof AnthropicAdapter) return 'anthropic'
  return 'openai-chat'
}
