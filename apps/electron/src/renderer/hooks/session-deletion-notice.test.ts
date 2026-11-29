import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

// 执行真实handler片段，确认状态帧交给统一反馈出口，且重试按钮受Core代际保护；不启动UI或真实删除。
const source = readFileSync(new URL('./useGlobalAgentListeners.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const start = source.indexOf("        if (payload.kind === 'session_deletion') {")
const end = source.indexOf("        if (payload.kind === 'session_projection')", start)
if (start < 0 || end < start) throw new Error('删除状态handler不存在')
const script = new Bun.Transpiler({ loader: 'ts' }).transformSync(`function receive(payload) { ${source.slice(start, end)} }; return receive`)

test('删除状态交给统一反馈出口，切Core后旧重试按钮不发送删除', async () => {
  let generation = 1
  const errors: Array<{ message: string }> = []
  const forwarded: Array<{ payload: Record<string, unknown>; options: { onRetry?: () => void } }> = []
  const deleted: string[] = []
  const receive = new Function('store', 'coreTargetsAtom', 'sessionDeletionFeedback', 'toast', 'window', script)(
    { get: () => ({ generation }) }, {},
    { status: (payload: Record<string, unknown>, options: { onRetry?: () => void }) => forwarded.push({ payload, options }) },
    { error: (message: string) => errors.push({ message }) },
    { electronAPI: { deleteAgentSession: async (id: string) => { deleted.push(id) } } },
  ) as (payload: Record<string, unknown>) => void
  const failure = { kind: 'session_deletion', requestId: 'request', sessionId: 'core:owner:raw', title: 'fixture', status: 'failed', revision: 2, error: 'stop did not drain' }
  receive(failure)
  expect(forwarded).toHaveLength(1)
  expect(forwarded[0]?.payload).toEqual(failure)
  forwarded[0]?.options.onRetry?.()
  expect(deleted).toEqual(['core:owner:raw'])
  generation++
  forwarded[0]?.options.onRetry?.()
  expect(deleted).toHaveLength(1)
  expect(errors[0]?.message).toContain('已切换Core')
})
