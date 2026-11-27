import { expect, spyOn, test } from 'bun:test'
import type { AgentSessionMeta } from '@profer/shared'
import { ensureCoreSessionMirror, observeCoreSessionMirrorPayload, registerCoreSessionMirror, startCoreSessionMirror, stopCoreSessionMirror } from './core-session-mirror'

const session = { id: 'session-1', title: '镜像会话', createdAt: 1, updatedAt: 1 } as AgentSessionMeta

test('Core 会话镜像端口分发 ensure/start/stop/payload', async () => {
  const calls: string[] = []
  registerCoreSessionMirror({
    ensure: async value => { calls.push(`ensure:${value.id}`) },
    start: async value => { calls.push(`start:${value.id}`) },
    stop: id => { calls.push(`stop:${id}`) },
    payload: (id, payload) => { calls.push(`payload:${id}:${(payload as { kind?: string }).kind}`) },
  })
  ensureCoreSessionMirror(session)
  await startCoreSessionMirror(session)
  stopCoreSessionMirror('session-1')
  observeCoreSessionMirrorPayload('session-1', { kind: 'sdk_message' })
  await new Promise(done => setTimeout(done, 0))
  expect(calls.sort()).toEqual(['ensure:session-1', 'payload:session-1:sdk_message', 'start:session-1', 'stop:session-1'])
})

test('镜像端口抛错不会影响调用方', async () => {
  const error = spyOn(console, 'error').mockImplementation(() => {})
  try {
    registerCoreSessionMirror({
      ensure: async () => { throw new Error('ensure failed') },
      start: async () => { throw new Error('start failed') },
      stop: () => { throw new Error('stop failed') },
      payload: () => { throw new Error('payload failed') },
    })
    await expect(startCoreSessionMirror(session)).resolves.toBeUndefined()
    expect(() => { ensureCoreSessionMirror(session); stopCoreSessionMirror('session-1'); observeCoreSessionMirrorPayload('session-1', {}) }).not.toThrow()
    await new Promise(done => setTimeout(done, 0))
    expect(error).toHaveBeenCalledTimes(4)
  } finally {
    error.mockRestore()
  }
})
