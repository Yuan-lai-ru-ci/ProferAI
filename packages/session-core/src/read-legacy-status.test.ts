import { describe, expect, test } from 'bun:test'
import { readSessionMessagesFromString } from './index'

describe('legacy status 消息归一', () => {
  const notice = "python3 -c \"print('ok')\"\n退出码: 0\nok\n"

  test('Given 无 errorCode 的 status 通知 When 读取 JSONL Then 归一为 background_task_notice', () => {
    const raw = JSON.stringify({ id: 'notice-1', role: 'status', content: notice, createdAt: 123 })
    const [message] = readSessionMessagesFromString(raw)
    expect(message).toMatchObject({
      type: 'system',
      subtype: 'background_task_notice',
      uuid: 'notice-1',
      content: [notice],
      _createdAt: 123,
    })
    expect('error' in message!).toBe(false)
  })

  test('Given 带 errorCode 的 status 错误卡 When 读取 JSONL Then 仍为 assistant error', () => {
    const raw = JSON.stringify({
      id: 'err-1',
      role: 'status',
      content: '执行错误: boom',
      createdAt: 456,
      errorCode: 'unknown_error',
      errorTitle: '执行错误',
    })
    const [message] = readSessionMessagesFromString(raw)
    expect(message).toMatchObject({
      type: 'assistant',
      error: { message: '执行错误: boom', errorType: 'unknown_error' },
      _errorTitle: '执行错误',
    })
  })
})
