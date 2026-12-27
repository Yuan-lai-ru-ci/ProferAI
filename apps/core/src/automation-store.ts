import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, openSync, fsyncSync, closeSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { CoreAutomationIndex } from './automation-project-mirror'

function fileSignature(path: string): string | null {
  try {
    const stat = statSync(path)
    return `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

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
  private cache: { signature: string; value: CoreAutomationIndex } | null = null
  constructor(private readonly path: string) {}
  private loadAndValidate(): CoreAutomationIndex {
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
  read(): CoreAutomationIndex {
    const signature = fileSignature(this.path)
    if (signature === null) {
      this.cache = null
      return { version: 4, automations: [], triggers: [] }
    }
    // 文件未变更时直接复用已校验快照的副本，避免低配主机高频读盘与重复校验。
    if (this.cache && this.cache.signature === signature) {
      return structuredClone(this.cache.value)
    }
    const value = this.loadAndValidate()
    this.cache = { signature, value }
    return structuredClone(value)
  }
  write(index: CoreAutomationIndex): void {
    for (const item of index.automations) assertAutomationNotificationTargets(item.notificationTargets)
    const previous = this.read()
    // 只信任已持久化水位。manager、恢复及trigger状态写入都经过同一原子文件入口。
    const revisions: Record<string, number> = { ...previous.presetBindingRevisions }
    const prevAutomations = new Map(previous.automations.map(item => [item.id, item]))
    const nextAutomations = new Map(index.automations.map(item => [item.id, item]))
    const groupTriggers = (list: CoreAutomationIndex['triggers']) => {
      const map = new Map<string, NonNullable<CoreAutomationIndex['triggers']>>()
      for (const trigger of list ?? []) {
        let bucket = map.get(trigger.automationId)
        if (!bucket) { bucket = []; map.set(trigger.automationId, bucket) }
        bucket.push(trigger)
      }
      return map
    }
    const prevTriggers = groupTriggers(previous.triggers)
    const nextTriggers = groupTriggers(index.triggers)
    const ids = new Set([...prevAutomations.keys(), ...nextAutomations.keys()])
    for (const id of ids) {
      const prevState = JSON.stringify({ automation: prevAutomations.get(id), triggers: prevTriggers.get(id) })
      const nextState = JSON.stringify({ automation: nextAutomations.get(id), triggers: nextTriggers.get(id) })
      if (prevState === nextState) continue
      const next = (Object.hasOwn(revisions, id) ? revisions[id]! : 0) + 1
      if (!Number.isSafeInteger(next)) throw new Error('Core Automation绑定revision已达上限')
      Object.defineProperty(revisions, id, { value: next, enumerable: true, configurable: true, writable: true })
    }
    const persisted = { ...index, presetBindingRevisions: revisions }
    mkdirSync(dirname(this.path), { recursive: true })
    const temp = `${this.path}.${randomUUID()}.tmp`
    try {
      // 缓存必须与读盘结果一致：JSON 会省略 undefined（例如旧预设没有 presetReference）。
      const serialized = JSON.stringify(persisted, null, 2)
      const fd = openSync(temp, 'wx', 0o600)
      try { writeFileSync(fd, serialized); fsyncSync(fd) }
      finally { closeSync(fd) }
      renameSync(temp, this.path)
      const signature = fileSignature(this.path)
      this.cache = signature ? { signature, value: JSON.parse(serialized) } : null
    } finally { if (existsSync(temp)) unlinkSync(temp) }
  }
}
