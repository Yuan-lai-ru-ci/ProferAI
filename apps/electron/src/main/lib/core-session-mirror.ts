import type { AgentSessionMeta } from '@profer/shared'

/**
 * Core 会话的桌面镜像端口（飞书群 + 流式卡片）。
 *
 * Core 在独立进程里运行，事件不从桌面 `agentEventBus` 经过；这里给两个 Core 桥
 * （本机 / 远程）一个统一出口，由主进程启动时把飞书桥接进来，避免桥与服务
 * 互相 import 形成环。未接线时所有调用都是 no-op。
 */
export interface CoreSessionMirrorPort {
  /** 建群（幂等，不打开卡片）。 */
  ensure(session: AgentSessionMeta): Promise<void>
  /** 建群（幂等）并打开本轮流式卡片。 */
  start(session: AgentSessionMeta): Promise<void>
  stop(sessionId: string): void
  payload(sessionId: string, payload: unknown): void
}

let port: CoreSessionMirrorPort | undefined

export function registerCoreSessionMirror(value: CoreSessionMirrorPort): void {
  port = value
}

/** 会话创建时调用：只建群，不等结果，也不影响会话创建。 */
export function ensureCoreSessionMirror(session: AgentSessionMeta): void {
  void Promise.resolve(port?.ensure(session)).catch(error => console.error('[飞书 Session 镜像] Core 会话建群失败:', error))
}

/** 用户发起的 Core 轮次开始前调用；镜像是可选能力，失败不得影响发送。 */
export async function startCoreSessionMirror(session: AgentSessionMeta): Promise<void> {
  try { await port?.start(session) } catch (error) { console.error('[飞书 Session 镜像] Core 会话镜像启动失败:', error) }
}

export function stopCoreSessionMirror(sessionId: string): void {
  try { port?.stop(sessionId) } catch (error) { console.error('[飞书 Session 镜像] Core 会话镜像停止失败:', error) }
}

/** Core 桥收到任意会话事件时调用；没有镜像绑定的会话由桥内部快速返回。 */
export function observeCoreSessionMirrorPayload(sessionId: string, payload: unknown): void {
  try { port?.payload(sessionId, payload) } catch (error) { console.error('[飞书 Session 镜像] Core 会话镜像事件处理失败:', error) }
}
