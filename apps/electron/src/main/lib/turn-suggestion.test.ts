import { describe, expect, test } from 'bun:test'
import type { AgentMessage } from '@profer/shared'
import {
  buildTurnSuggestionPrompt,
  collectTurnSuggestionMessages,
  lastUserMessageText,
  sanitizeTurnSuggestion,
  shouldGenerateTurnSuggestion,
} from './turn-suggestion'

function message(role: AgentMessage['role'], content: string, id = `${role}-${content}`): AgentMessage {
  return { id, role, content, createdAt: 0 }
}

describe('shouldGenerateTurnSuggestion', () => {
  const base = { initiator: 'user' as const, hasWindow: true }

  test('用户发起、正常完成、有窗口时生成', () => {
    expect(shouldGenerateTurnSuggestion(base)).toBe(true)
    expect(shouldGenerateTurnSuggestion({ ...base, endReason: 'completed' })).toBe(true)
    expect(shouldGenerateTurnSuggestion({ ...base, outcomeStatus: 'completed' })).toBe(true)
  })

  test('非用户发起不生成', () => {
    for (const initiator of ['automation', 'external', 'goal', 'delegation', undefined] as const) {
      expect(shouldGenerateTurnSuggestion({ ...base, initiator })).toBe(false)
    }
  })

  test('停止、报错、后台任务、非正常结束都不生成', () => {
    expect(shouldGenerateTurnSuggestion({ ...base, stoppedByUser: true })).toBe(false)
    expect(shouldGenerateTurnSuggestion({ ...base, resultErrors: ['boom'] })).toBe(false)
    expect(shouldGenerateTurnSuggestion({ ...base, backgroundTasksPending: true })).toBe(false)
    expect(shouldGenerateTurnSuggestion({ ...base, endReason: 'max_turns' })).toBe(false)
    expect(shouldGenerateTurnSuggestion({ ...base, outcomeStatus: 'failed' })).toBe(false)
  })

  test('Plan 模式、子会话、归档、自动化会话、无窗口都不生成', () => {
    expect(shouldGenerateTurnSuggestion({ ...base, permissionMode: 'plan' })).toBe(false)
    expect(shouldGenerateTurnSuggestion({ ...base, parentSessionId: 'parent' })).toBe(false)
    expect(shouldGenerateTurnSuggestion({ ...base, archived: true })).toBe(false)
    expect(shouldGenerateTurnSuggestion({ ...base, draft: true })).toBe(false)
    expect(shouldGenerateTurnSuggestion({ ...base, sourceAutomationId: 'auto' })).toBe(false)
    expect(shouldGenerateTurnSuggestion({ ...base, hasWindow: false })).toBe(false)
  })
})

describe('collectTurnSuggestionMessages', () => {
  test('只保留 user/assistant，按时间顺序取最近几条', () => {
    const messages = [
      message('user', '旧问题'),
      message('assistant', '旧回答'),
      message('tool', '工具结果'),
      message('user', '新问题'),
      message('assistant', '新回答'),
    ]
    expect(collectTurnSuggestionMessages(messages, { maxMessages: 2 })).toEqual([
      { role: 'user', content: '新问题' },
      { role: 'assistant', content: '新回答' },
    ])
  })

  test('缺少 user 或 assistant 时不生成', () => {
    expect(collectTurnSuggestionMessages([message('assistant', '只有回答')])).toEqual([])
    expect(collectTurnSuggestionMessages([message('user', '只有问题')])).toEqual([])
  })

  test('兼容 Core/Pi 的 SDKMessage 形态', () => {
    expect(collectTurnSuggestionMessages([
      { type: 'user', message: { content: [{ type: 'text', text: '晚饭吃什么' }] } },
      { type: 'assistant', message: { content: [{ type: 'thinking', thinking: '思考' }, { type: 'text', text: '推荐热汤面' }] } },
      { type: 'result', subtype: 'success' },
    ])).toEqual([
      { role: 'user', content: '晚饭吃什么' },
      { role: 'assistant', content: '推荐热汤面' },
    ])
  })

  test('去掉附件正文块并截断超长消息', () => {
    const long = 'x'.repeat(2000)
    const collected = collectTurnSuggestionMessages([
      message('user', `<file name="a.txt">${long}</file>请总结`),
      message('assistant', '好'),
    ], { perMessageChars: 20 })
    expect(collected[0]?.content.startsWith('[附件]')).toBe(true)
    expect(Array.from(collected[0]?.content ?? '').length).toBeLessThanOrEqual(21)
  })

  test('总量超限时优先保留最近消息', () => {
    const collected = collectTurnSuggestionMessages([
      message('user', 'a'.repeat(50)),
      message('assistant', 'b'.repeat(50)),
      message('user', 'c'.repeat(50)),
      message('assistant', 'd'.repeat(50)),
    ], { totalChars: 110 })
    expect(collected.at(-1)?.content).toBe('d'.repeat(50))
    expect(collected.some((item) => item.content === 'a'.repeat(50))).toBe(false)
  })
})

describe('buildTurnSuggestionPrompt', () => {
  test('按 user/assistant 角色渲染对话', () => {
    const prompt = buildTurnSuggestionPrompt([
      { role: 'user', content: '修复登录' },
      { role: 'assistant', content: '已定位到 token 过期' },
    ])
    expect(prompt?.user).toContain('用户：修复登录')
    expect(prompt?.user).toContain('助手：已定位到 token 过期')
    expect(prompt?.system).toContain('只输出这句话本身')
  })

  test('空消息返回 null', () => {
    expect(buildTurnSuggestionPrompt([])).toBeNull()
  })
})

describe('sanitizeTurnSuggestion', () => {
  test('去掉引号、前缀、Markdown 与句末标点', () => {
    expect(sanitizeTurnSuggestion('建议：**按这个方向继续改**。')).toBe('按这个方向继续改')
    expect(sanitizeTurnSuggestion('“运行一遍测试”')).toBe('运行一遍测试')
    expect(sanitizeTurnSuggestion('- `补上边界用例`')).toBe('补上边界用例')
  })

  test('多行只取第一行', () => {
    expect(sanitizeTurnSuggestion('先跑测试\n再修问题')).toBe('先跑测试')
  })

  test('拒绝空泛建议、重复用户原话、JSON/XML', () => {
    expect(sanitizeTurnSuggestion('继续')).toBeNull()
    expect(sanitizeTurnSuggestion('好的')).toBeNull()
    expect(sanitizeTurnSuggestion('运行测试', '运行测试')).toBeNull()
    expect(sanitizeTurnSuggestion('{"suggestion":"继续"}')).toBeNull()
    expect(sanitizeTurnSuggestion('<p>继续</p>')).toBeNull()
    expect(sanitizeTurnSuggestion('')).toBeNull()
  })

  test('超长建议截断到 40 字符以内', () => {
    const result = sanitizeTurnSuggestion('一'.repeat(100))
    expect(result).not.toBeNull()
    expect(Array.from(result ?? '').length).toBeLessThanOrEqual(40)
  })
})

describe('lastUserMessageText', () => {
  test('取最后一条用户消息', () => {
    expect(lastUserMessageText([
      { role: 'user', content: '旧' },
      { role: 'assistant', content: '答' },
      { role: 'user', content: '新' },
    ])).toBe('新')
  })
})
