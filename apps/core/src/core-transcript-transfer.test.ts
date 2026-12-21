import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import type { AgentSessionMeta, AgentWorkspace, SDKMessage } from '@profer/shared'
import { createCoreAgentPayloadHost } from './core-agent-payload-host'
import { createCoreTranscriptImport } from './core-transcript-import'
import { createCoreTranscriptTransfer, resolveExportRuntime } from './core-transcript-transfer'
import { createCorePayloadReader } from './payload-read-service'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const user = (text: string): SDKMessage => ({ type: 'user', uuid: `u-${text}`, message: { role: 'user', content: text } } as unknown as SDKMessage)

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'profer-core-transcript-'))
  roots.push(root)
  const index = new Map<string, AgentSessionMeta>()
  const workspace: AgentWorkspace = { id: 'ws', name: 'ws', slug: 'ws', createdAt: 1, updatedAt: 1, storageMode: 'managed' } as unknown as AgentWorkspace
  const sessions = { getMeta: (id: string) => index.get(id), getMetaReadOnly: (id: string) => index.get(id) }
  const workspaces = { list: () => [workspace] }
  const payloadHost = createCoreAgentPayloadHost({ configDir: root, sessions, workspaces })
  const reader = createCorePayloadReader({ configDir: root, sessions: { getMeta: (id: string) => index.get(id) } as never, workspaces: { list: () => [workspace] } as never })
  const importTranscript = createCoreTranscriptImport({
    configDir: root, host: payloadHost, getMeta: sessions.getMeta,
    workspace: id => id === workspace.id ? workspace : undefined,
    blockedWorkspace: () => false, deletedSession: () => false,
    publish: meta => { index.set(meta.id, meta) },
  })
  const transfer = createCoreTranscriptTransfer({
    payloads: reader, getMeta: sessions.getMeta, busy: () => false, importTranscript,
  })
  return { root, index, transfer, reader }
}

describe('transcript 导出：来源不明的历史不得落成可执行归档', () => {
  test('显式 pi / claude 各按原标记导出', () => {
    expect(resolveExportRuntime({ agentRuntime: 'pi' })).toBe('pi')
    expect(resolveExportRuntime({ agentRuntime: 'claude' })).toBe('claude')
  })

  test('缺标记且无证据拒绝导出，不带默认值', () => {
    expect(() => resolveExportRuntime({})).toThrow('LAYOUT_TRANSFER_RUNTIME_UNKNOWN')
  })

  test('未知原始值不归一、不猜成 Pi/Claude，直接拒绝', () => {
    expect(() => resolveExportRuntime({ agentRuntime: 'legacy' as never })).toThrow('LAYOUT_TRANSFER_RUNTIME_UNKNOWN')
    expect(() => resolveExportRuntime({ agentRuntime: null as never })).toThrow('LAYOUT_TRANSFER_RUNTIME_UNKNOWN')
    expect(() => resolveExportRuntime({ agentRuntime: 'claude' })).not.toThrow()
    expect(() => resolveExportRuntime({ agentRuntime: 'pi' })).not.toThrow()
  })

  test('缺标记历史真实导出直接拒绝且不碰消息存储', async () => {
    const { root, index, transfer } = fixture()
    index.set('old', { id: 'old', title: 'old', createdAt: 1, updatedAt: 1, workspaceId: 'ws' })
    // 无消息文件：如果导出先读历史再判来源，会抛别的错误；这里必须稳定给出 UNKNOWN。
    await expect(transfer.exportTranscript('old')).rejects.toThrow('LAYOUT_TRANSFER_RUNTIME_UNKNOWN')
    expect(root).toBeTruthy()
  })
})

describe('transcript 导入：校验、幂等与来源保真', () => {
  test('校验失败（格式/校验和）不产生任何会话', () => {
    const { index, transfer } = fixture()
    expect(() => transfer.importTranscript({ format: 'x' }, 'ws', 'imp-1')).toThrow('INVALID_DOMAIN_REQUEST')
    const payload = { format: 'profer.core.transcript.v1', title: 't', runtime: 'pi', messages: [] as SDKMessage[] }
    expect(() => transfer.importTranscript({ ...payload, checksum: '0'.repeat(64) }, 'ws', 'imp-1')).toThrow('LAYOUT_TRANSFER_BAD_CHECKSUM_OR_SIZE')
    expect(index.size).toBe(0)
  })

  test('claude 来源的归档导入后保留 claude，不被改绑成 Pi', () => {
    const { index, transfer } = fixture()
    const payload = { format: 'profer.core.transcript.v1', title: '旧会话', runtime: 'claude', messages: [] as SDKMessage[] }
    const checksum = createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex')
    const imported = transfer.importTranscript({ ...payload, checksum }, 'ws', 'imp-claude-1')
    expect(imported.agentRuntime).toBe('claude')
    expect(index.get(imported.id)?.agentRuntime).toBe('claude')
    // 不带原生恢复凭据
    expect(imported.sdkSessionId).toBeUndefined()
    expect(imported.piSessionFile).toBeUndefined()
  })

  test('同一导入 ID 重复导入命中同一会话，不新建也不改来源', () => {
    const { index, transfer } = fixture()
    const payload = { format: 'profer.core.transcript.v1', title: '旧会话', runtime: 'pi', messages: [user('hi')] as SDKMessage[] }
    const checksum = createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex')
    const first = transfer.importTranscript({ ...payload, checksum }, 'ws', 'imp-pi-1')
    const second = transfer.importTranscript({ ...payload, checksum }, 'ws', 'imp-pi-1')
    expect(second.id).toBe(first.id)
    expect(second.agentRuntime).toBe('pi')
    expect(index.size).toBe(1)
  })
})

describe('transcript 导出 → 导入往返', () => {
  test('explicit pi 历史导出保留 runtime 与消息，可再次导入且带新身份', async () => {
    const { root, index, transfer } = fixture()
    mkdirSync(join(root, 'agent-sessions'), { recursive: true })
    const message = user('hello')
    writeFileSync(join(root, 'agent-sessions', 'src.jsonl'), JSON.stringify(message) + '\n')
    index.set('src', { id: 'src', title: '来源会话', createdAt: 1, updatedAt: 1, workspaceId: 'ws', storageMode: undefined, agentRuntime: 'pi' } as unknown as AgentSessionMeta)
    const archive = await transfer.exportTranscript('src')
    expect(archive.runtime).toBe('pi')
    expect(archive.messages.length).toBe(1)
    expect(archive.checksum).toBeString()
    const imported = transfer.importTranscript(archive, 'ws', 'roundtrip-1')
    expect(imported.id).not.toBe('src')
    expect(imported.agentRuntime).toBe('pi')
    // 再导出导入后的会话，来源与消息仍保真
    const again = await transfer.exportTranscript(imported.id)
    expect(again.runtime).toBe('pi')
    expect(again.messages.length).toBe(1)
  })
})
