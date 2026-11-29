/**
 * 桌面宿主可用性判定 —— **结构性门禁的唯一入口**。
 *
 * 为什么需要它：预览 / 剪贴板这类工具是**界面能力**。CLI、automation、飞书、独立 Core
 * 这些没有桌面壳的场景里，把工具交给模型只会让它反复调用并收获
 * 「桌面宿主未连接」，还会让它误判自己"什么都不能做"。
 *
 * 所以这里只回答一件事：**这个会话此刻有没有可用的桌面宿主**。
 * 判定必须是结构性的（工具不存在），不能用提示词约束表达。
 *
 * 口径与既有实现保持一致：
 * 1. 先看会话自身绑定，再回落到 `parentSessionId`（委派子会话借用父会话的壳）；
 * 2. 绑定必须仍在线（`isConnected`），断连的绑定不算；
 * 3. 不校验 runLedger —— 装配发生在 run 准备阶段，此刻 run 尚未登记；
 *    运行中身份校验由 `CoreDesktopHostBridge.isRunActive` 在每次 RPC 时做。
 */

export interface HostBindingSession {
  id: string
  parentSessionId?: string
}

/** 纯函数，便于单测与复用；调用方注入 Map 读取与在线判定。 */
export function resolveHostBinding(
  session: HostBindingSession,
  read: (sessionId: string) => string | undefined,
  isConnected: (connectionId: string) => boolean,
): string | undefined {
  const own = read(session.id)
  const inherited = own ?? (session.parentSessionId ? read(session.parentSessionId) : undefined)
  if (!inherited) return undefined
  return isConnected(inherited) ? inherited : undefined
}
