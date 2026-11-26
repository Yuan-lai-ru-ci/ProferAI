import type { CoreChatRequestStatusFound } from '@profer/shared'

/**
 * Core Chat 持久请求的回执诊断行。
 *
 * 只在「结果需要用户知道」时保留：回执未确认、消息未落库、运行中或未收敛。
 * Core 一旦确认用户消息与回复都已落库，会话里本身就有完整内容，
 * 诊断行必须撤掉——否则每轮正常结束都会永久挂在消息区下方。
 */
export interface ChatRequestDeliveryCopy {
  terminal: boolean
  label: string
  /** true 表示这一行不应继续显示（内容已由会话历史自证）。 */
  dismiss: boolean
}

export function describeChatRequestStatus(status: CoreChatRequestStatusFound): ChatRequestDeliveryCopy {
  const terminal = status.state !== 'pending'
  const summary = status.state === 'completed' ? '运行完成' : status.state === 'stopped' ? '已停止'
    : status.state === 'failed' ? '运行失败' : status.state === 'interrupted' ? '运行中断'
    : status.live ? '已受理，执行或收尾中' : '已受理，运行结果未确认'
  const saved = status.userMessageSaved === true && Boolean(status.messageId)
  const userPart = status.userMessageSaved ? '用户消息已保存；' : terminal ? '用户消息未确认落库；' : ''
  const label = `${summary}；${userPart}${status.messageId ? '回复已保存' : terminal ? '未确认回复落库' : '等待保存回复'}`
  return { terminal, label, dismiss: terminal && !status.live && saved }
}
