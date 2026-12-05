import { expect, test } from 'bun:test'
import { AGENT_IPC_CHANNELS as C } from '@profer/shared'
import { attachLocalCoreClient, detachLocalCoreClient, isLocalCoreSessionActive, registerLocalCoreSession, setLocalCorePublisher } from './core-local-bridge'
import { registerCoreSessionMirror } from './core-session-mirror'
import type { CoreAgentEvent, CoreClient } from './core-client'

test('本机 Core 主动推送和桌面接管均通知活动边界；接管后不再发布第二份完成', () => {
  const listeners = new Set<(event: CoreAgentEvent) => void>()
  const listen = (fn: (event: CoreAgentEvent) => void) => { listeners.add(fn); return () => { listeners.delete(fn) } }
  const client = { addEventListener: listen, addStatusListener: () => () => {}, addSnapshotListener: () => () => {}, addWorkspaceEventListener: () => () => {}, addAutomationEventListener: () => () => {}, identity: async () => ({ coreId: 'local' }), setHostRequestHandler: () => {} } as unknown as CoreClient
  const frames: Array<[string, string, unknown]> = []
  const emit = (type: string) => listeners.forEach(fn => fn({ kind: 'agent_event', sessionId: 's', payload: { kind: 'profer_event', event: { type } } }))
  try {
    attachLocalCoreClient(client, (...args) => frames.push(args))
    emit('runtime_started'); expect(isLocalCoreSessionActive('s')).toBe(true)
    emit('run_completed'); expect(isLocalCoreSessionActive('s')).toBe(false)
    expect(frames.map(f => f[0])).toEqual([C.SESSION_ACTIVITY_INVALIDATED,C.STREAM_EVENT,C.SESSION_ACTIVITY_INVALIDATED,C.STREAM_EVENT,C.STREAM_COMPLETE])
    frames.length = 0
    let owned = 0
    const release = registerLocalCoreSession('s', () => { owned++ })
    emit('runtime_started'); emit('run_completed'); release()
    expect(owned).toBe(2)
    expect(frames).toEqual(Array(2).fill([C.SESSION_ACTIVITY_INVALIDATED,'s',{ sessionId: 's' }]))
    detachLocalCoreClient(false)
    emit('run_completed'); expect(frames).toHaveLength(2)
  } finally { detachLocalCoreClient(false) }
})

test('Core 进程登记变化只刷新进程面板，不进入消息事件与运行流', () => {
  const listeners = new Set<(event: CoreAgentEvent) => void>()
  const client = { addEventListener: (fn: (event: CoreAgentEvent) => void) => { listeners.add(fn); return () => { listeners.delete(fn) } },
    addStatusListener: () => () => {}, addSnapshotListener: () => () => {}, addWorkspaceEventListener: () => () => {}, addAutomationEventListener: () => () => {},
    identity: async () => ({ coreId: 'local' }), setHostRequestHandler: () => {} } as unknown as CoreClient
  const published: Array<[string, unknown]> = []
  const frames: unknown[] = []
  let handled = 0
  setLocalCorePublisher((channel, payload) => published.push([channel, payload]))
  try {
    attachLocalCoreClient(client, (...args) => frames.push(args))
    const release = registerLocalCoreSession('s', () => { handled++ })
    for (const listener of listeners) listener({ kind: 'agent_event', sessionId: 's', payload: { kind: 'profer_event', event: { type: 'runtime_processes_changed', sessionId: 's' } } })
    release()
    expect(published).toEqual([[C.RUNTIME_PROCESSES_CHANGED, { sessionId: 's' }]])
    expect(frames).toHaveLength(0)
    expect(handled).toBe(0)
  } finally {
    detachLocalCoreClient(false)
    setLocalCorePublisher(() => {})
  }
})

test('本机 Core 事件同时转发给会话镜像端口', () => {
  const observed: Array<[string, string | undefined]> = []
  registerCoreSessionMirror({
    ensure: async () => {}, start: async () => {}, stop: () => {},
    payload: (sessionId, payload) => { observed.push([sessionId, (payload as { kind?: string }).kind]) },
  })
  const listeners = new Set<(event: CoreAgentEvent) => void>()
  const client = { addEventListener: (fn: (event: CoreAgentEvent) => void) => { listeners.add(fn); return () => { listeners.delete(fn) } },
    addStatusListener: () => () => {}, addSnapshotListener: () => () => {}, addWorkspaceEventListener: () => () => {}, addAutomationEventListener: () => () => {},
    identity: async () => ({ coreId: 'local' }), setHostRequestHandler: () => {} } as unknown as CoreClient
  try {
    attachLocalCoreClient(client, () => {})
    for (const listener of listeners) listener({ kind: 'agent_event', sessionId: 'mirror-session', payload: { kind: 'sdk_message', message: { type: 'assistant' } } })
    expect(observed).toEqual([['mirror-session', 'sdk_message']])
  } finally {
    detachLocalCoreClient(false)
  }
})
