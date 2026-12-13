import { expect, test } from 'bun:test'
import type { SDKMessage } from '@profer/shared'
import { collectWorkReceipt } from './work-policy-receipt'

const user = (uuid: string): SDKMessage => ({ type: 'user', uuid, parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'private input' }] } })
const tools: SDKMessage = { type: 'assistant', parent_tool_use_id: null, message: { content: ['a', 'b', 'c'].map(id => ({ type: 'tool_use', id, name: 'read', input: { path: 'private path' } })) } }
const results: SDKMessage = { type: 'user', parent_tool_use_id: null, message: { content: [
  { type: 'tool_result', tool_use_id: 'b', is_error: true, content: 'private result' },
  { type: 'tool_result', tool_use_id: 'a' },
] } }
const done: SDKMessage = { type: 'result', subtype: 'success', usage: { input_tokens: 0, output_tokens: 0 } }

test('按调用 ID 关联最近一次输入，保留错误和缺失结果，不复制输入或返回正文', () => {
  const receipt = collectWorkReceipt([user('old'), tools, done, user('now'), tools, tools, results, done])
  expect(receipt?.uuid).toBe('now')
  expect(receipt?.calls.map(c => c.status)).toEqual(['已返回', '报错', '无结果'])
  expect(receipt?.status).toBe('运行结束')
  expect(JSON.stringify(receipt)).not.toContain('private')
})

test('缺少起点或终态不推断成功，后续后台结果不计入直发', () => {
  expect(collectWorkReceipt([tools, done])).toBeNull()
  expect(collectWorkReceipt([user('now'), done, tools])?.calls).toEqual([])
  expect(collectWorkReceipt([user('now'), tools])?.status).toBe('未记录终态')
  expect(collectWorkReceipt([user('now'), { ...done, subtype: 'error' }])?.status).toBe('运行失败')
  expect(collectWorkReceipt([user('now'), { ...done, terminal_reason: 'cancelled' }])?.status).toBe('已取消')
})
