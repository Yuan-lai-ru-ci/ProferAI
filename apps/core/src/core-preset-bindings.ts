import type { AgentSessionMeta, AgentWorkspace, PresetReference } from '@profer/shared'
import type { CoreConfig } from './config'
import type { CoreAutomationService } from './automation-service'
import type { CorePresetBindingPort, CorePresetBindingSnapshot } from './resource-presets'
import { resolveCorePreset } from './preset-resources'
import { reference as validatePresetReference } from './resource-preset-validation'

interface CorePresetBindingDependencies {
  config: CoreConfig
  workspaces: { list(): AgentWorkspace[] }
  sessions: { getMeta(id: string): AgentSessionMeta | undefined }
  automations: Pick<CoreAutomationService, 'readPresetBinding' | 'writePresetBinding'>
  isSessionActive(id: string): boolean
  // 第四参数在真实runtime的串行队列内重验归属与active，不能仅在入队前检查。
  updateSessionMeta(id: string, patch: { presetReference: PresetReference }, expectedRevision: number, isCurrent: () => boolean): Promise<AgentSessionMeta>
  restoreSessionBinding(id: string, reference: PresetReference, previous: Pick<AgentSessionMeta, 'presetId' | 'presetReference' | 'permissionMode' | 'permissionModeSource'>, expectedRevision: number, isCurrent: () => boolean): Promise<AgentSessionMeta>
}

/** 管理domain只经所属runtime改绑，复用权限来源、父级上限和原子revision，不直接写session文件。 */
export function createCorePresetBindingPort(dependencies: CorePresetBindingDependencies): CorePresetBindingPort {
  const { config, workspaces, sessions, automations } = dependencies
  function sessionSnapshot(id: string, slug: string): CorePresetBindingSnapshot {
    const session = sessions.getMeta(id), workspace = workspaces.list().find(item => item.slug === slug)
    if (!session || !workspace || session.workspaceId !== workspace.id) throw new Error('会话不属于当前Core工作区')
    const reference = session.presetReference ? structuredClone(session.presetReference)
      : session.presetId ? resolveCorePreset(config, session, workspace).reference : undefined
    const previous = structuredClone({ presetId: session.presetId, presetReference: session.presetReference,
      permissionMode: session.permissionMode, permissionModeSource: session.permissionModeSource })
    return {
      reference,
      revision: session.revision ?? 0,
      active: dependencies.isSessionActive(id),
      ...(reference ? { restore: async (expectedRevision: number) => {
        const updated = await dependencies.restoreSessionBinding(id, reference, previous, expectedRevision, () => {
          try { return !sessionSnapshot(id, slug).active } catch { return false }
        })
        return updated.revision ?? 0
      } } : {}),
    }
  }
  return {
    read: (kind, id, slug) => kind === 'automation' ? automations.readPresetBinding(id, slug) : sessionSnapshot(id, slug),
    async write(kind, id, slug, reference, expectedRevision) {
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new Error('Core binding expectedRevision无效')
      if (kind === 'automation') return automations.writePresetBinding(id, slug, reference, expectedRevision)
      const snapshot = sessionSnapshot(id, slug)
      if (snapshot.active) throw new Error('活跃会话不能改绑预设')
      if (snapshot.revision !== expectedRevision) throw new Error('REVISION_CONFLICT: 会话已更新，请刷新后重试')
      // scope改绑的目标与补偿快照都必须是明确引用；不把缺失绑定猜成当前默认岗位。
      if (!reference) throw new Error('会话改绑必须有明确预设引用')
      const validated = validatePresetReference(reference, slug)
      const updated = await dependencies.updateSessionMeta(id, { presetReference: validated }, expectedRevision, () => {
        try { return !sessionSnapshot(id, slug).active } catch { return false }
      })
      return updated.revision ?? 0
    },
  }
}
