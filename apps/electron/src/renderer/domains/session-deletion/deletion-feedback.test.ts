import { expect, test } from 'bun:test'
import type { AgentSessionDeletionStatusPayload } from '@profer/shared'
import { SessionDeletionFeedback, sessionDeletionToastId, type DeletionToast, type DeletionToastOptions } from './deletion-feedback'

type Call =
  | { kind: 'info' | 'error'; message: string; options?: DeletionToastOptions }
  | { kind: 'dismiss'; id: string }

function fixture() {
  const calls: Call[] = []
  const toast: DeletionToast = {
    info: (message, options) => { calls.push({ kind: 'info', message, options }); return message },
    error: (message, options) => { calls.push({ kind: 'error', message, options }); return message },
    dismiss: (id) => { calls.push({ kind: 'dismiss', id }) },
  }
  return { calls, feedback: new SessionDeletionFeedback(toast) }
}

function status(overrides: Partial<AgentSessionDeletionStatusPayload> = {}): AgentSessionDeletionStatusPayload {
  return { kind: 'session_deletion', requestId: 'r1', sessionId: 's1', title: '会话一', status: 'pending', revision: 1, ...overrides }
}

test('本机删除不提示等待，完成后也不留下 toast', () => {
  const { calls, feedback } = fixture()
  feedback.accepted({ requestId: 'r1', sessionId: 's1', origin: 'local' })
  feedback.status(status({ revision: 1 }))
  feedback.status(status({ status: 'completed', revision: 2 }))
  expect(calls).toEqual([])
})

test('远端删除受理时提示一次，完成后按同一 id 关闭', () => {
  const { calls, feedback } = fixture()
  feedback.accepted({ requestId: 'r1', sessionId: 's1', origin: 'remote' })
  feedback.accepted({ requestId: 'r1', sessionId: 's1', origin: 'remote' })
  expect(calls).toHaveLength(1)
  expect(calls[0]).toMatchObject({ kind: 'info', options: { id: sessionDeletionToastId('r1') } })
  expect((calls[0] as { message: string }).message).not.toContain('Core')
  feedback.status(status({ status: 'completed', revision: 2 }))
  expect(calls[1]).toEqual({ kind: 'dismiss', id: sessionDeletionToastId('r1') })
})

test('终态先于回执到达时，晚到的受理不得复活提示', () => {
  const { calls, feedback } = fixture()
  feedback.status(status({ status: 'completed', revision: 2 }))
  feedback.accepted({ requestId: 'r1', sessionId: 's1', origin: 'remote' })
  expect(calls).toEqual([])
})

test('失败帧先于回执到达时保留失败提示，且不叠加受理提示', () => {
  const { calls, feedback } = fixture()
  feedback.status(status({ status: 'failed', revision: 2, error: '运行未停止' }))
  feedback.accepted({ requestId: 'r1', sessionId: 's1', origin: 'remote' })
  expect(calls).toHaveLength(1)
  expect(calls[0]).toMatchObject({ kind: 'error' })
  expect(calls.some(call => call.kind === 'info')).toBe(false)
})

test('本地删除失败仍然必须可见，并带重试动作', () => {
  const { calls, feedback } = fixture()
  let retried = 0
  feedback.accepted({ requestId: 'r1', sessionId: 's1', origin: 'local' })
  feedback.status(status({ status: 'failed', revision: 2, error: '路径越界' }), { onRetry: () => { retried += 1 } })
  const failure = calls.find(call => call.kind === 'error') as { message: string; options?: DeletionToastOptions }
  expect(failure.message).toContain('未能删除')
  expect(failure.options?.duration).toBe(Infinity)
  expect(failure.options?.description).toBe('路径越界')
  failure.options?.action?.onClick()
  expect(retried).toBe(1)
})

test('revision 单调：重复或迟到的帧不重复弹提示', () => {
  const { calls, feedback } = fixture()
  feedback.status(status({ status: 'failed', revision: 2 }), {})
  feedback.status(status({ status: 'failed', revision: 2 }), {})
  feedback.status(status({ status: 'completed', revision: 1 }))
  expect(calls).toHaveLength(1)
})

test('本机删除的 pending 帧静默，失败后补一条错误', () => {
  const { calls, feedback } = fixture()
  feedback.status(status({ status: 'pending', revision: 1 }))
  feedback.accepted({ requestId: 'r1', sessionId: 's1', origin: 'local' })
  expect(calls).toEqual([])
  feedback.status(status({ status: 'failed', revision: 2, error: '共享检查点仍被引用' }))
  expect(calls).toHaveLength(1)
  expect(calls[0]).toMatchObject({ kind: 'error' })
})
