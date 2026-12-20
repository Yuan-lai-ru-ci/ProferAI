/** 桌面和独立 Core 共用的展示记录。按宿主传入的会话或运行 ID 隔离，不参与回退。 */
import type { SDKMessage, SDKToolResultBlock } from '@profer/shared'

/** 一条 chip 展示记录：受控写入路径或低置信度的 Bash 目录变化观察。 */
export interface FileWriteChipFact {
  path: string
  source: string
}

interface FileWriteChipLedger {
  record(sessionId: string, toolUseId: string, fact: FileWriteChipFact): void
  /** 把命中的 tool_use 写入事实挂到 `tool_result` block 上；无命中时返回原对象 */
  attach(sessionId: string, message: SDKMessage): SDKMessage
  dropSession(sessionId: string): void
}

/**
 * 单会话最多留多少个「还没等到 tool_result」的工具调用。
 * 正常轮次挂载后立即删除，这里只是防止长期运行里失败/中断轮次无界累积。
 */
const MAX_PENDING_PER_SESSION = 256

export function createFileWriteChipLedger(): FileWriteChipLedger {
  const bySession = new Map<string, Map<string, FileWriteChipFact[]>>()

  function sessionMap(sessionId: string): Map<string, FileWriteChipFact[]> {
    let current = bySession.get(sessionId)
    if (!current) {
      current = new Map()
      bySession.set(sessionId, current)
    }
    return current
  }

  return {
    record(sessionId, toolUseId, fact) {
      if (!sessionId || !toolUseId || !fact.path) return
      const writes = sessionMap(sessionId)
      const existing = writes.get(toolUseId) ?? []
      // 同一工具调用对同一路径只记一次，避免多次上报生成重复 chip。
      if (existing.some(item => item.path === fact.path)) return
      writes.set(toolUseId, [...existing, fact])
      if (writes.size > MAX_PENDING_PER_SESSION) {
        const oldest = writes.keys().next()
        if (!oldest.done) writes.delete(oldest.value)
      }
    },

    attach(sessionId, message) {
      const writes = bySession.get(sessionId)
      if (!writes || writes.size === 0) return message
      if (message.type !== 'user') return message
      const blocks = (message as { message?: { content?: unknown } }).message?.content
      if (!Array.isArray(blocks)) return message

      let changed = false
      const nextBlocks = blocks.map((block) => {
        if (!block || typeof block !== 'object') return block
        if ((block as { type?: string }).type !== 'tool_result') return block
        const toolUseId = (block as { tool_use_id?: unknown }).tool_use_id
        if (typeof toolUseId !== 'string') return block
        const facts = writes.get(toolUseId)
        if (!facts?.length) return block
        // 已挂过就不重复挂（Provider 重发或消息被多次转发时保持幂等）。
        writes.delete(toolUseId)
        changed = true
        return { ...(block as SDKToolResultBlock), proferFileChanges: facts }
      })
      if (!changed) return message
      return {
        ...(message as { message: Record<string, unknown> }),
        message: { ...((message as { message: Record<string, unknown> }).message ?? {}), content: nextBlocks },
      } as SDKMessage
    },

    dropSession(sessionId) {
      bySession.delete(sessionId)
    },
  }
}
