import { randomUUID } from 'node:crypto'
import { unlinkSync, realpathSync } from 'node:fs'
import type { AgentSessionMeta, SDKMessage } from '@profer/shared'
import { withSession } from './embedded-concurrency'
import { permissionCatalog, type terminalFeatures } from './embedded-terminal'
import { selectModel, type createEmbeddedStore } from './embedded-store'
import type { EmbeddedChannels } from './embedded-channels'
import { rewindAcpFiles } from './acp-file-rewind'
import {
  bindingsForBranch, bindingsForMessages, branchNativeSession, buildForkMeta, findUserMessageIndex,
  isAcpSide, isUserPromptMessage, textFingerprint, userMessageText, isVisibleUserMessage, lastAssistantAnchor, messageUuid, removeCreatedNativeFile,
  selectFullFork, selectPointFork, selectSideFork, sideNativeFile, turnStartIndex,
  validateMessagePoint, validateNativeHistory,
  type AcpMessagePoint, type AcpOrigin, type NativeBranch,
} from './embedded-acp-history'

type Store = ReturnType<typeof createEmbeddedStore>
type Model = { channelId: string; modelId: string }
type AcpSessionMeta = AgentSessionMeta & { acpOrigin?: AcpOrigin }

// 回放消息和 Pi 的真实上下文必须同时存在。拒绝损坏的原生文件，不能让 Pi 忽略坏行后静默续聊。
function snapshot(dir: string, store: Store, session: AgentSessionMeta, cwd: string) {
  const page = store.messages.readPage(session.id, { tail: Number.MAX_SAFE_INTEGER })
  if (page.issues?.length) throw new Error('会话历史损坏')
  validateNativeHistory(dir, session, cwd, page.total > 0)
  return page.messages
}

/** 独立于终端的窄接口，只允许已验证归属的项目会话，绝不向客户端提供渠道配置。 */
export function acpSessions(dir: string, store: Store, channels: EmbeddedChannels, features: ReturnType<typeof terminalFeatures>) {
  function describe({ session: meta, mode, policy }: ReturnType<Store['acpContext']>) {
    const permission = isAcpSide(meta) ? permissionCatalog('plan', 'plan') : permissionCatalog(mode, policy.permissionMode)
    const rows = channels.read()
    const models = features.models(rows).filter(row => {
      try { selectModel(rows, row.channelId, row.modelId); return true } catch { return false }
    })
    return { sessionId: meta.id, revision: meta.revision ?? 0, channelId: meta.channelId, modelId: meta.modelId, models, permission }
  }
  function change(id: string, cwd: string, revision: number, selection: Model | NonNullable<AgentSessionMeta['permissionMode']>) {
    return withSession(dir, id, async () => {
      features.assertIdle(id)
      const checked = store.acpContext(id, cwd)
      const current = describe(checked)
      if (current.revision !== revision) throw new Error('会话已更新，请重新加载')
      if (typeof selection === 'string') {
        if (isAcpSide(checked.session)) throw new Error('侧聊为只读会话，不能切换权限模式')
        if (!current.permission.options.includes(selection)) throw new Error('当前预设不允许此权限模式')
        store.port.updateMeta(id, { permissionMode: selection })
      } else {
        if (!current.models.some(m => m.channelId === selection.channelId && m.modelId === selection.modelId)) throw new Error('选项已失效')
        features.saveModel(id, selection)
      }
      return describe(store.acpContext(id, cwd))
    })
  }
  function responseOf(id: string, cwd: string) {
    const checked = store.acpContext(id, cwd)
    const messages = snapshot(dir, store, checked.session, checked.cwd)
    return { ...describe(checked), messages }
  }
  function forkOrigin(sourceId: string, cwd: string, side: boolean): AcpOrigin {
    return { id: randomUUID(), configRoot: realpathSync(dir), cwd, ...(side ? { side: { parentId: sourceId } } : {}) }
  }
  function insertFork(
    source: AgentSessionMeta,
    sourceCwd: string,
    sourceId: string,
    retained: SDKMessage[],
    branch: NativeBranch | undefined,
    bindings: Record<string, string>,
    side: boolean,
    cwd: string,
  ) {
    let inserted = false
    let nextId: string | undefined
    try {
      const origin = forkOrigin(sourceId, sourceCwd, side)
      const next = buildForkMeta(source, origin, branch, bindings, side)
      nextId = next.id
      validateNativeHistory(dir, next, sourceCwd, retained.length > 0)
      store.insertSession(next, retained)
      inserted = true
      return responseOf(next.id, cwd)
    } catch (error) {
      if (inserted && nextId) {
        try { store.deleteSession(nextId) } catch { /* 保留原始失败原因 */ }
      }
      if (branch) {
        try { removeCreatedNativeFile(branch.file) } catch { /* 保留原始失败原因 */ }
      }
      throw error
    }
  }
  async function forkSide(id: string, cwd: string, point?: AcpMessagePoint) {
    if (features.editing.has(id)) throw new Error('会话正在执行或修改，请稍后再试')
    const checked = store.acpContext(id, cwd)
    const page = store.messages.readPage(id, { tail: Number.MAX_SAFE_INTEGER })
    if (page.issues?.length) throw new Error('会话历史损坏')
    const sourceBindings = checked.session.piEntryBindings ?? {}
    const selection = selectSideFork(page.messages, sourceBindings, point)
    const prefixBindings = bindingsForMessages(selection.retained, sourceBindings)
    validateNativeHistory(dir, checked.session, checked.cwd, selection.retained.length > 0, prefixBindings)
    const branch = await branchNativeSession(dir, checked.session, checked.cwd, selection.anchor!.entryId, 'fork')
    const bindings = bindingsForBranch(selection.retained, sourceBindings, branch.entryIds)
    return insertFork(checked.session, checked.cwd, id, selection.retained, branch, bindings, true, cwd)
  }
  return {
    create(cwd: string, model: Partial<Model>, hidden = false) { return describe(store.acpContext(store.createAcp(cwd, model, hidden).id, cwd)) },
    restore(id: string, cwd: string) {
      return withSession(dir, id, async () => {
        features.assertIdle(id)
        const checked = store.acpContext(id, cwd)
        const messages = snapshot(dir, store, checked.session, checked.cwd)
        return { ...describe(checked), messages, hidden: isAcpSide(checked.session) }
      })
    },
    async fork(id: string, cwd: string, point?: AcpMessagePoint & { messageId?: string }, side?: boolean) {
      if (side !== undefined && typeof side !== 'boolean') throw new Error('侧聊标记无效')
      const target = point === undefined ? undefined : validateMessagePoint(point)
      if (point?.messageId && side) throw new Error('侧聊只支持从最近完成回合分叉')
      if (side === true) return forkSide(id, cwd, target)
      return withSession(dir, id, async () => {
        features.assertIdle(id)
        features.editing.add(id)
        try {
          const checked = store.acpContext(id, cwd)
          const sourceBindings = checked.session.piEntryBindings ?? {}
          const messages = snapshot(dir, store, checked.session, checked.cwd)
          if (isAcpSide(checked.session)) throw new Error('临时会话不可派生持久分支')
          // yuyu-code 的 JetBrains 扩展定位助手回复，而 SDK 的无 ID 定位器定位用户输入。
          let selection
          if (point?.messageId && target) {
            const index = messages.findIndex(row => row.type === 'assistant' && messageUuid(row) === point.messageId)
            if (index < 0 || textFingerprint(userMessageText(messages[index]!)) !== target.messageFingerprint) throw new Error('回复定位已失效')
            const next = messages.findIndex((row, i) => i > index && isVisibleUserMessage(row))
            selection = selectFullFork(messages.slice(0, next < 0 ? messages.length : turnStartIndex(messages, next)), sourceBindings)
            if (selection.anchor?.uuid !== point.messageId) throw new Error('只能从完整回复分叉')
          } else selection = target ? selectPointFork(messages, sourceBindings, target) : selectFullFork(messages, sourceBindings)
          let branch: NativeBranch | undefined
          let bindings: Record<string, string> = {}
          if (selection.anchor) {
            branch = await branchNativeSession(dir, checked.session, checked.cwd, selection.anchor.entryId, 'fork')
            bindings = bindingsForBranch(selection.retained, sourceBindings, branch.entryIds)
          }
          return insertFork(checked.session, checked.cwd, id, selection.retained, branch, bindings, false, cwd)
        } finally { features.editing.delete(id) }
      })
    },
    rewind(id: string, cwd: string, point: AcpMessagePoint | { ref: string; revision: number }, restoreFiles: boolean) {
      const target = 'ref' in point ? point : validateMessagePoint(point)
      if (typeof restoreFiles !== 'boolean') throw new Error('文件恢复选项无效')
      return withSession(dir, id, async () => {
        features.assertIdle(id)
        features.editing.add(id)
        try {
          const checked = store.acpContext(id, cwd)
          const messages = snapshot(dir, store, checked.session, checked.cwd)
          if (isAcpSide(checked.session)) throw new Error('临时会话不可回退')
          if ('ref' in target && target.revision !== (checked.session.revision ?? 0)) throw new Error('会话已变更')
          const targetIndex = 'ref' in target ? messages.findIndex(row => isVisibleUserMessage(row) && messageUuid(row) === target.ref)
            : findUserMessageIndex(messages, target)
          if (targetIndex < 0) throw new Error('缺少用户消息定位')
          const cut = turnStartIndex(messages, targetIndex)
          let retained = messages.slice(0, cut)
          const removed = messages.slice(cut)
          const sourceBindings = checked.session.piEntryBindings ?? {}
          // 仅剩孤立的触发/系统消息、没有可续接的对话内容时，回到彻底清空的状态。
          if (retained.length > 0 && !lastAssistantAnchor(retained, sourceBindings) && !retained.some(isVisibleUserMessage)) retained = []
          const removedUserUuids = removed.filter(isUserPromptMessage).flatMap(message => {
            const uuid = messageUuid(message)
            return uuid ? [uuid] : []
          })
          return await rewindAcpFiles(dir, id, checked.cwd, removedUserUuids, restoreFiles, async () => {
            let branch: NativeBranch | undefined
            let committed = false
            try {
              const now = Date.now()
              let nextMeta: AgentSessionMeta
              if (retained.length > 0) {
                const anchor = lastAssistantAnchor(retained, sourceBindings)
                if (!anchor) throw new Error('缺少对应的原生历史锚点，未修改会话')
                branch = await branchNativeSession(dir, checked.session, checked.cwd, anchor.entryId, 'rewind')
                const bindings = bindingsForBranch(retained, sourceBindings, branch.entryIds)
                nextMeta = {
                  ...checked.session, updatedAt: now, revision: (checked.session.revision ?? 0) + 1,
                  sdkSessionId: branch.sessionId, piSessionFile: branch.file, piEntryBindings: bindings,
                  piFileCheckpoints: undefined, resumeAtMessageUuid: undefined,
                }
              } else {
                nextMeta = {
                  ...checked.session, updatedAt: now, revision: (checked.session.revision ?? 0) + 1,
                  sdkSessionId: undefined, piSessionFile: undefined, piEntryBindings: undefined,
                  piFileCheckpoints: undefined, resumeAtMessageUuid: undefined,
                }
              }
              validateNativeHistory(dir, nextMeta, checked.cwd, retained.length > 0)
              store.commitHistory(nextMeta, retained, messages)
              committed = true
              const next = store.acpContext(id, cwd)
              const after = snapshot(dir, store, next.session, next.cwd)
              return { ...describe(next), messages: after }
            } catch (error) {
              if (committed) {
                try { store.commitHistory(checked.session, messages, retained) } catch { /* 保留原始失败原因 */ }
              }
              if (branch) {
                try { removeCreatedNativeFile(branch.file) } catch { /* 保留原始失败原因 */ }
              }
              throw error
            }
          })
        } finally { features.editing.delete(id) }
      })
    },
    async deleteSide(id: string, cwd: string) {
      return withSession(dir, id, async () => {
        features.assertIdle(id)
        features.editing.add(id)
        try {
          const checked = store.acpContext(id, cwd)
          if (!isAcpSide(checked.session)) throw new Error('只能删除侧聊临时会话')
          const native = sideNativeFile(dir, checked.session)
          store.deleteSession(id)
          if (native) {
            try { unlinkSync(native) }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
          }
        } finally { features.editing.delete(id) }
      })
    },
    switchModel(id: string, cwd: string, revision: number, selection: Model) {
      return change(id, cwd, revision, selection)
    },
    switchMode(id: string, cwd: string, revision: number, mode: NonNullable<AgentSessionMeta['permissionMode']>) {
      return change(id, cwd, revision, mode)
    },
    current(id: string, cwd: string) { return describe(store.acpContext(id, cwd)) },
  }
}
