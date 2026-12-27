import { expect, test } from 'bun:test'
import { createRuntimeEntryQuery } from './agent-runtime-entry'
import { clearAgentRuntimeRunFacts } from './agent-runtime-host'

/**
 * /compact 对 Pi 及整条消息就是 /compact（或 `/compact <说明>`）时转为 compactRequest，
 * 与旧编排器、Core、桌面 IPC 共用 `parseCompactCommand` 同一判据。
 */
test.each([
  ['/compact', true],
  ['  /compact  ', true],
  ['/compact 只保留部署决定', true],
  ['解释 /compact', undefined],
  ['正常消息', undefined],
] as const)('Pi 入口：%j → compactRequest=%j', (userMessage, expected) => {
  const sessionId = `compact-entry-${encodeURIComponent(userMessage)}`
  try {
    const built = createRuntimeEntryQuery(
      { sessionId, channelId: 'fixture', agentRuntime: 'pi', userMessage, initiator: 'user' } as never,
      { runtime: 'pi', toolAssemblyContext: { sessionId } } as never,
    )
    expect(built.query.providerInput?.compactRequest).toBe(expected)
  } finally {
    clearAgentRuntimeRunFacts(sessionId)
  }
})

test('/compact <自定义摘要指令> 的说明原样传给 provider；纯 /compact 不带空指令', () => {
  const build = (userMessage: string) => {
    const sessionId = `compact-instructions-${encodeURIComponent(userMessage)}`
    try {
      return createRuntimeEntryQuery(
        { sessionId, channelId: 'fixture', agentRuntime: 'pi', userMessage, initiator: 'user' } as never,
        { runtime: 'pi', toolAssemblyContext: { sessionId } } as never,
      ).query.providerInput
    } finally {
      clearAgentRuntimeRunFacts(sessionId)
    }
  }
  expect(build('/compact 只保留部署相关决定')).toMatchObject({ compactRequest: true, compactInstructions: '只保留部署相关决定' })
  expect(build('/compact')).not.toHaveProperty('compactInstructions')
  expect(build('普通消息')).toBeUndefined()
})
