import { expect, test } from 'bun:test'
import { compactProviderFields, parseCompactCommand } from './compact-command'

test('纯 /compact 与带说明的 /compact 都识别，说明原样保留（含换行）', () => {
  expect(parseCompactCommand('/compact')).toEqual({ request: true })
  expect(parseCompactCommand('  /compact  ')).toEqual({ request: true })
  expect(parseCompactCommand('/compact 只保留部署决定')).toEqual({ request: true, instructions: '只保留部署决定' })
  expect(parseCompactCommand('/compact   多行\n指令  ')).toEqual({ request: true, instructions: '多行\n指令' })
  expect(compactProviderFields('/compact')).toEqual({ compactRequest: true })
  expect(compactProviderFields('/compact 保留 A')).toEqual({ compactRequest: true, compactInstructions: '保留 A' })
})

test('非压缩消息不误判：普通句子、带前后文的斜线、相近命令名', () => {
  for (const text of ['explain /compact', '/compactx', '/compact-now', 'hello', '']) {
    expect(parseCompactCommand(text)).toBeUndefined()
    expect(compactProviderFields(text)).toEqual({})
  }
})
