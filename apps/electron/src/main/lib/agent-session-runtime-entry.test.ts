import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { assertPiExecution, canSelectAgentSessionRuntime, classifyAgentHistory, normalizeAgentRuntime, isAgentRuntime, AGENT_SESSION_RUNTIME_LOCKED_MESSAGE, type AgentRuntime, type AgentSessionMeta } from '@profer/shared'

// 编译真实 handler 段，注入持久化/IPC 边界；不启动 Electron/WS、不访问用户配置。
const transpiler = new Bun.Transpiler({ loader: 'ts', target: 'bun' })
function compile<T>(source: string, symbol: string, deps: Record<string, unknown>): T {
  return new Function(...Object.keys(deps), `${transpiler.transformSync(source)}\nreturn ${symbol}`)(...Object.values(deps)) as T
}
const ipcSource = readFileSync(new URL('../ipc.ts', import.meta.url), 'utf8')
const ipcStart = ipcSource.indexOf('  // 首次发送前选择 runtime')
const ipcEnd = ipcSource.indexOf('  // ===== 工作区记忆文件管理', ipcStart)
const ipcBlock = ipcSource.slice(ipcStart, ipcEnd).replace(/assertSensitiveAgentIpcSender\(event\)/g, 'assertSensitiveAgentIpcSender()')
const remoteSource = readFileSync(new URL('./remote-service.ts', import.meta.url), 'utf8')
const remoteStart = remoteSource.indexOf("    case 'update_session_runtime':")
const remoteBlock = remoteSource.slice(remoteStart, remoteSource.indexOf("    case 'update_permission_mode':", remoteStart))

type Handler = (event: unknown, id: string, runtime: unknown) => Promise<AgentSessionMeta>
function fixture(meta: AgentSessionMeta, active = false, settingsFail = false) {
  let session = { ...meta }
  const writes: unknown[] = []
  const projections: AgentSessionMeta[] = []
  const deps = {
    assertPiExecution, classifyAgentHistory, normalizeAgentRuntime, isAgentRuntime, canSelectAgentSessionRuntime, AGENT_SESSION_RUNTIME_LOCKED_MESSAGE,
    assertSensitiveAgentIpcSender() {},
    resolveSessionCoreRoute: () => null,
    routeSessionMetaToCore: async () => null,
    getAgentSessionMeta: (id: string) => id === session.id ? session : undefined,
    isAgentSessionActive: () => active,
    snapshotAgentRuntimeMeta: () => ({ ...session }),
    updateAgentSessionMeta: (_id: string, patch: Partial<AgentSessionMeta>) => {
      writes.push(patch)
      session = { ...session, ...patch, revision: (session.revision ?? 0) + 1 }
      return session
    },
    restoreAgentRuntimeMeta: (_id: string, previous: AgentSessionMeta) => {
      session = { ...previous, revision: (session.revision ?? 0) + 1 }
      return session
    },
    updateSettings: (patch: unknown) => { writes.push(patch); if (settingsFail) throw new Error('settings failed') },
    publishAgentSessionProjection: (meta: AgentSessionMeta) => projections.push(meta),
    validateExpectedRevision: (parsed: Record<string, unknown>) => parsed.expectedRevision !== undefined && parsed.expectedRevision !== session.revision
      ? { ok: false, error: 'revision conflict' } : undefined,
    buildSessionItem: (meta: AgentSessionMeta) => ({ ...meta, agentRuntimeLocked: !canSelectAgentSessionRuntime(meta) }),
    prepareAgentSessionConfigurationChange: async () => {},
    updateAgentSessionUiMeta: (_id: string, patch: Partial<AgentSessionMeta>) => {
      writes.push(patch); session = { ...session, ...patch, revision: (session.revision ?? 0) + 1 }; projections.push(session); return session
    },
  }
  let handler!: Handler
  compile<void>(ipcBlock, 'undefined', { ...deps, AGENT_IPC_CHANNELS: { UPDATE_SESSION_AGENT_RUNTIME: 'select-runtime' }, ipcMain: { handle: (_name: string, fn: Handler) => { handler = fn } } })
  const remote = compile<(parsed: Record<string, unknown>) => Promise<{ ok: boolean; error?: string; data?: AgentSessionMeta }>>(`async function remote(parsed) { switch(parsed.type) { ${remoteBlock} } }`, 'remote', deps)
  return { ipc: handler, remote: (runtime: unknown, extra = {}) => remote({ type: 'update_session_runtime', sessionId: session.id, runtime, ...extra }), writes, projections, session: () => session }
}
const meta = (runtime: AgentRuntime | undefined, extra: Partial<AgentSessionMeta> = {}): AgentSessionMeta => ({ id: 'session', title: 'history', ...(runtime !== undefined ? { agentRuntime: runtime } : {}), createdAt: 1, updatedAt: 1, ...extra })

describe('桌面 IPC / Pocket 会话内核绑定：旧接口只接受 Pi 幂等声明', () => {
  test('显式旧引擎在两种入口都被拒绝，无存储/设置/投影副作用', async () => {
    for (const f of [fixture(meta('pi', { agentRuntimeLocked: false })), fixture(meta('claude')), fixture(meta(undefined)), fixture(meta('pi', { revision: 7, agentRuntimeLocked: true }), true)]) {
      await expect(f.ipc({}, 'session', 'claude')).rejects.toThrow('不支持指定的执行引擎')
      await expect(f.ipc({}, 'session', 'unknown')).rejects.toThrow('不支持指定的执行引擎')
      expect(await f.remote('claude')).toMatchObject({ ok: false })
      expect(await f.remote('unknown')).toMatchObject({ ok: false })
      expect(f.writes).toEqual([])
      expect(f.projections).toEqual([])
    }
  })
  test('已有 Pi 会话重复选择 Pi 幂等：不写存储、不改默认内核、不推进 revision，运行中同样成立', async () => {
    for (const active of [false, true]) {
      const original = meta('pi', { revision: 7, agentRuntimeLocked: true })
      const f = fixture(original, active)
      expect(await f.ipc({}, 'session', 'pi')).toEqual(original)
      expect(await f.remote('pi')).toMatchObject({ ok: true, data: { revision: 7, agentRuntime: 'pi' } })
      expect(f.writes).toEqual([])
      expect(f.projections).toEqual([])
      expect(f.session()).toEqual(original)
    }
  })
  test('旧引擎或未知来源历史不可改绑：显式 Pi 也拒绝，记录原样保留', async () => {
    for (const runtime of ['claude', undefined] as const) {
      const original = meta(runtime, { agentRuntimeLocked: false, revision: 2 })
      const f = fixture(original)
      await expect(f.ipc({}, 'session', 'pi')).rejects.toThrow('仅可查看或导出')
      expect(await f.remote('pi')).toMatchObject({ ok: false, error: expect.stringContaining('仅可查看或导出') })
      expect(f.writes).toEqual([])
      expect(f.session()).toEqual(original)
    }
  })
  test('Pocket 过期 revision 先于幂等返回；非法会话标识被拒绝', async () => {
    const remote = fixture(meta('pi', { agentRuntimeLocked: false, revision: 3 }))
    expect(await remote.remote('pi', { expectedRevision: 2 })).toMatchObject({ ok: false, error: 'revision conflict' })
    expect(remote.writes).toEqual([])
    const f = fixture(meta('pi', { agentRuntimeLocked: false }))
    await expect(f.ipc({}, '', 'claude')).rejects.toThrow('标识无效')
    await expect(f.ipc({}, '', 'pi')).rejects.toThrow('标识无效')
    expect(f.writes).toEqual([])
  })
  test('设置失败等旧写入路径已不在 handler 中：无 updateSettings 调用', async () => {
    const f = fixture(meta('pi', { agentRuntimeLocked: false }), false, true)
    await expect(f.ipc({}, 'session', 'pi')).resolves.toMatchObject({ agentRuntime: 'pi' })
    expect(f.writes).toEqual([])
  })
})
