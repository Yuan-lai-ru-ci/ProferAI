import { Notification } from 'electron'
import { getSettings } from './settings-service'

const seen = new Set<string>()

/** Live settlement only; a catalog refresh or replay is not a notification. */
export function showCoreAutomationTerminal(coreId: string, payload: unknown): void {
  if (!payload || typeof payload !== 'object' || !('desktopTerminal' in payload)) return
  const event = payload.desktopTerminal
  if (!event || typeof event !== 'object' || !('runId' in event) || typeof event.runId !== 'string'
    || !('automationName' in event) || typeof event.automationName !== 'string'
    || !('status' in event) || (event.status !== 'success' && event.status !== 'error' && event.status !== 'stopped')) return
  const key = JSON.stringify([coreId, event.runId])
  if (seen.has(key) || !getSettings().notificationsEnabled || !Notification.isSupported()) return
  try {
    new Notification({ title: event.status === 'success' ? '自动化任务已完成' : event.status === 'stopped' ? '自动化任务已停止' : '自动化任务未成功完成', body: event.automationName }).show()
    seen.add(key)
    if (seen.size > 1024) seen.delete(seen.values().next().value!)
  } catch (error) { console.error('[Core Automation] 显示桌面通知失败:', error) }
}
