/**
 * `STREAM_COMPLETE` 的 IPC 载荷脱敏（性能 P1-4）。
 *
 * 背景：一条 completion 同时发往两处：
 * - 进程内 `eventBus`（`run_complete` 事件）—— `turn-suggestion-service` 在**主进程内**直接读
 *   `completion.messages` 取本轮最近对话，不能动；
 * - 渲染层专用 IPC `agent:stream:complete` —— renderer 的 `handleStreamComplete` 从不读
 *   `data.messages`（终态后它靠刷新链路重新读持久化的消息页），全量消息列表只制造结构化克隆开销。
 *
 * 旧链 orchestrator / Core Pi 镜像 / 运行完成回放里，`completion.messages` 是
 * `getAgentSessionMessages(sessionId)` 的**全量读盘**（最长会话 20+ MB/次）。这里只剥掉
 * 发往 IPC 的副本上的 `messages`，保留 API 形状（字段可缺省）与进程内 payload 的完整语义。
 */
import type { AgentStreamCompletePayload } from '@profer/shared'

/** 复制 completion 但移除可由 renderer 从持久化消息页重读的 `messages`。 */
export function stripCompletionMessagesForIpc(
  completion: AgentStreamCompletePayload,
): AgentStreamCompletePayload {
  if (!('messages' in completion)) return completion
  const { messages: _messages, ...rest } = completion
  return rest
}
