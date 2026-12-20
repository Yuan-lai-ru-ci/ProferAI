import { expect, test } from 'bun:test'
import type { AgentSession, ResourceLoader } from '@earendil-works/pi-coding-agent'
import { PiBackgroundWait } from './pi/background-wait'
import type { BackgroundTaskPort } from '@profer/agent-runtime'
import { PiAgentAdapter } from './pi-agent-adapter'

for (const priority of ['now', 'later'] as const) {
  for (const change of ['stop', 'replace', 'invalidate'] as const) {
    test(`真实 Pi adapter：Skill reload 期间 ${change} 不得提交 ${priority}`, async () => {
      let release!: () => void
      let entered!: () => void
      const started = new Promise<void>(resolve => { entered = resolve })
      const gate = new Promise<void>(resolve => { release = resolve })
      let deliveries = 0
      const session = { steer: async () => { deliveries++ }, followUp: async () => { deliveries++ } } as unknown as AgentSession
      const active = {
        session, ready: Promise.resolve(session), abortRequested: false, disposed: false,
        resourceLoader: {
          reload: async () => { entered(); await gate },
          getSkills: () => ({ skills: [], diagnostics: [] }),
        } as unknown as ResourceLoader,
      }
      const adapter = new PiAgentAdapter()
      const sessions = (adapter as unknown as { activeSessions: Map<string, typeof active> }).activeSessions
      sessions.set('queued-generation', active)
      let current = true
      const sending = adapter.sendQueuedMessage('queued-generation', {
        type: 'user', message: { role: 'user', content: '/skill:fixture' },
        parent_tool_use_id: null, session_id: 'queued-generation', priority,
      }, { isCurrent: () => current })
      await started
      if (change === 'stop') active.abortRequested = true
      if (change === 'replace') sessions.set('queued-generation', { ...active })
      if (change === 'invalidate') current = false
      release()
      try {
        await expect(sending).rejects.toThrow()
        expect(deliveries).toBe(0)
      } finally { sessions.clear(); adapter.dispose() }
    })
  }
}

const waitPort = {
  waitForCommand: async (_sessionId: string, id: string, signal?: AbortSignal) => {
    if (id === 'fast') return { snapshot: { taskId: id, status: 'completed' }, output: 'ok' }
    return new Promise<never>((_, reject) => signal?.addEventListener('abort', () => reject(Error('取消'))))
  },
} as BackgroundTaskPort

test('混合后台命令先完成者先唤醒，不阻塞到最慢命令；超预算不产生结果', async () => {
  const stop = new AbortController()
  expect(await new PiBackgroundWait().first(waitPort, 's', ['slow', 'fast'], 1000, stop.signal)).toMatchObject([{ taskId: 'fast' }])
  expect(await new PiBackgroundWait().first(waitPort, 's', ['slow'], 5, stop.signal)).toEqual([])
})

for (const priority of ['now', 'later'] as const) {
  test(`等待中 ${priority} 用户消息抢占自动续轮，由同一 prompt owner 消费`, async () => {
    const adapter = new PiAgentAdapter({ backgroundWaitMs: 20 })
    const parkedWait = new PiBackgroundWait()
    const active = { session: {}, parkedWait }
    const sessions = (adapter as unknown as { activeSessions: Map<string, typeof active> }).activeSessions
    sessions.set('s', active)
    const results = parkedWait.first(waitPort, 's', ['fast', 'slow'], 20, new AbortController().signal)
    const accepted = adapter.sendQueuedMessage('s', {
      type: 'user', message: { role: 'user', content: 'next' }, parent_tool_use_id: null, session_id: 's', priority,
    })
    expect(await results).toEqual([])
    const user = parkedWait.takeUserPrompt()!
    expect(await user.contentReady).toBe('next')
    user.resolveAccepted()
    await accepted
    sessions.clear()
  })
}
