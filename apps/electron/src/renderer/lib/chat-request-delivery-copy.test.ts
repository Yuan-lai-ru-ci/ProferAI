import { describe, expect, test } from 'bun:test'
import type { CoreChatRequestStatusFound } from '@profer/shared'
import { describeChatRequestStatus } from './chat-request-delivery-copy'

function status(overrides: Partial<CoreChatRequestStatusFound> = {}): CoreChatRequestStatusFound {
  return {
    version: 1, found: true, conversationId: 'c', runId: 'r', acceptedAt: 1,
    state: 'completed', live: false, revision: 'rev', messageId: 'm', userMessageSaved: true,
    ...overrides,
  }
}

describe('Core Chat 回执诊断行', () => {
  test('Given 已确认用户消息与回复落库 When 终态且不再持有 Then 撤掉诊断行', () => {
    expect(describeChatRequestStatus(status())).toMatchObject({ terminal: true, dismiss: true })
    expect(describeChatRequestStatus(status({ state: 'stopped' })).dismiss).toBe(true)
    expect(describeChatRequestStatus(status({ state: 'failed' })).dismiss).toBe(true)
  })
  test('Given 回复缺失或有缺口 When 终态 Then 保留警告，不假装已保存', () => {
    const missing = describeChatRequestStatus(status({ messageId: undefined, userMessageSaved: true }))
    expect(missing).toMatchObject({ terminal: true, dismiss: false })
    expect(missing.label).toContain('未确认回复落库')
    const interrupted = describeChatRequestStatus(status({ state: 'interrupted', messageId: undefined }))
    expect(interrupted.label).toContain('运行中断')
    expect(interrupted.dismiss).toBe(false)
    const unsavedUser = describeChatRequestStatus(status({ userMessageSaved: false }))
    expect(unsavedUser.dismiss).toBe(false)
    expect(unsavedUser.label).not.toContain('用户消息已保存')
    expect(unsavedUser.label).toContain('用户消息未确认落库')
  })
  test('Given Core 仍持有请求 When 终态 Then 等收敛后再撤掉', () => {
    expect(describeChatRequestStatus(status({ live: true })).dismiss).toBe(false)
  })
  test('Given 运行中 When 读取状态 Then 展示受理语义且不撤下', () => {
    const running = describeChatRequestStatus(status({ state: 'pending', live: true, messageId: undefined, userMessageSaved: true }))
    expect(running).toMatchObject({ terminal: false, dismiss: false })
    expect(running.label).toContain('执行或收尾中')
    expect(running.label).toContain('等待保存回复')
    const unknown = describeChatRequestStatus(status({ state: 'pending', live: false, messageId: undefined, userMessageSaved: undefined }))
    expect(unknown.label).toContain('运行结果未确认')
  })
})
