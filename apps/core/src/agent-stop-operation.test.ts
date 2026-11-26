import { expect, test } from 'bun:test'
import { stopCoreAgent } from './agent-stop-operation'
import type { CoreAgentRuntime } from './runtime'

test('cascading cleanup cannot retarget stop to the next Agent run', async () => {
  let active = 'first'
  let releaseChildren!: () => void
  const children = new Promise<void>(resolve => { releaseChildren = resolve })
  const stopped: string[] = []
  let cascades = 0
  const runtime = {
    sessions: { getMeta: () => ({ id: 'session' }) },
    deletions: { isDeleting: () => false },
    goals: { list: () => [] },
    coordinator: { captureStop: (_sessionId: string, runId?: string) => {
      if (runId !== active) return undefined
      const captured = active
      return async () => { stopped.push(captured); return 'stopped' }
    } },
    stopDelegationsForParent: () => { cascades++; return children },
  } as unknown as CoreAgentRuntime
  const stop = stopCoreAgent(runtime, 'session', 'first')
  expect(stopped).toEqual(['first'])
  active = 'next'
  expect(await stopCoreAgent(runtime, 'session', 'first')).toEqual({ sessionId: 'session', stopped: false })
  releaseChildren()
  expect(await stop).toEqual({ sessionId: 'session', stopped: true })
  expect(stopped).toEqual(['first'])
  expect(cascades).toBe(1)
})
