import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync, openSync, fsyncSync, closeSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { CoreAutomationIndex } from './automation-project-mirror'

/** 通知目标是持久化资产；缺字段或未知渠道不能静默当作可投递配置。 */
export function assertAutomationNotificationTargets(value: unknown): void {
  if (value === undefined) return
  if (!Array.isArray(value) || value.some(target => !target || typeof target !== 'object'
    || target.type !== 'feishu' || typeof target.enabled !== 'boolean'
    || !['always', 'success', 'error'].includes(target.trigger)
    || typeof target.botId !== 'string' || !target.botId.trim()
    || typeof target.chatId !== 'string' || !target.chatId.trim())) throw new Error('Core Automation通知目标格式无效，拒绝覆盖或导入')
}

/** Core私有单写者存储；每次返回副本，写盘失败不发布内存中的半成功修改。 */
export class CoreAutomationStore {
  constructor(private readonly path: string) {}
  read(): CoreAutomationIndex {
    if (!existsSync(this.path)) return { version: 4, automations: [], triggers: [] }
    const value = JSON.parse(readFileSync(this.path, 'utf8')) as CoreAutomationIndex
    if (value.version !== 4 || !Array.isArray(value.automations) || !Array.isArray(value.triggers)) throw new Error('Core Automation存储格式无效，拒绝覆盖或调度')
    if (value.presetBindingRevisions !== undefined && (!value.presetBindingRevisions || typeof value.presetBindingRevisions !== 'object'
      || Array.isArray(value.presetBindingRevisions) || Object.values(value.presetBindingRevisions).some(revision => !Number.isSafeInteger(revision) || revision < 0))) throw new Error('Core Automation绑定revision损坏')
    const ids = new Set<string>(), triggers = new Set<string>()
    for (const item of value.automations) {
      if (!item || typeof item.id !== 'string' || !item.id || ids.has(item.id) || !Array.isArray(item.runHistory)
        || !Number.isFinite(item.nextRunAt) || typeof item.active !== 'boolean') throw new Error('Core Automation定义无效')
      assertAutomationNotificationTargets(item.notificationTargets)
      ids.add(item.id)
    }
    for (const record of value.triggers) {
      if (!record || typeof record.triggerId !== 'string' || !record.triggerId || triggers.has(record.triggerId)
        || !ids.has(record.automationId) || !['queued', 'blocked', 'running', 'completed', 'failed', 'cancelled', 'interrupted'].includes(record.status)
        || !Number.isFinite(record.scheduledAt)) throw new Error('Core Automation触发记录无效')
      triggers.add(record.triggerId)
    }
    if (value.projectMirrors !== undefined && (!Array.isArray(value.projectMirrors) || value.projectMirrors.some(state => !state
      || typeof state.workspaceId !== 'string' || typeof state.rootPath !== 'string' || typeof state.pending !== 'boolean'
      || !Array.isArray(state.knownAutomationIds) || state.knownAutomationIds.some(id => typeof id !== 'string')
      || state.lastHash !== undefined && !/^[a-f0-9]{64}$/.test(state.lastHash))
      || new Set(value.projectMirrors.map(state => state.workspaceId)).size !== value.projectMirrors.length)) throw new Error('Core Automation镜像状态无效')
    if (value.notificationOutbox !== undefined && (!Array.isArray(value.notificationOutbox) || value.notificationOutbox.some(item => !item || typeof item.id !== 'string' || !item.id || !item.automation || !item.run || !item.target || !['pending', 'sending', 'delivered', 'uncertain'].includes(item.status)) || new Set(value.notificationOutbox.map(item => item.id)).size !== value.notificationOutbox.length)) throw new Error('Core Automation通知队列无效')
    return value
  }
  write(index: CoreAutomationIndex): void {
    for (const item of index.automations) assertAutomationNotificationTargets(item.notificationTargets)
    const previous = this.read()
    // 只信任已持久化水位。manager、恢复及trigger状态写入都经过同一原子文件入口。
    const revisions: Record<string, number> = { ...previous.presetBindingRevisions }
    const ids = new Set([...previous.automations, ...index.automations].map(item => item.id))
    for (const id of ids) {
      const state = (value: CoreAutomationIndex) => JSON.stringify({ automation: value.automations.find(item => item.id === id), triggers: value.triggers?.filter(item => item.automationId === id) })
      if (state(previous) === state(index)) continue
      const next = (Object.hasOwn(revisions, id) ? revisions[id]! : 0) + 1
      if (!Number.isSafeInteger(next)) throw new Error('Core Automation绑定revision已达上限')
      Object.defineProperty(revisions, id, { value: next, enumerable: true, configurable: true, writable: true })
    }
    const persisted = { ...index, presetBindingRevisions: revisions }
    mkdirSync(dirname(this.path), { recursive: true })
    const temp = `${this.path}.${randomUUID()}.tmp`
    try {
      const fd = openSync(temp, 'wx', 0o600)
      try { writeFileSync(fd, JSON.stringify(persisted, null, 2)); fsyncSync(fd) }
      finally { closeSync(fd) }
      renameSync(temp, this.path)
    } finally { if (existsSync(temp)) unlinkSync(temp) }
  }
}
