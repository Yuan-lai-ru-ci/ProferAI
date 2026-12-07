import { expect, test } from 'bun:test'
import { runInNewContext } from 'node:vm'
import { BUILD_WRITE_ELEMENT_VALUE_FUNCTION } from './browser-script-policy'

test('目标字段写入及清空各通知一次，不接触另一个编辑器', () => {
  class Field extends EventTarget { tagName = 'INPUT'; value = 'draft' }
  const write = runInNewContext(`(${BUILD_WRITE_ELEMENT_VALUE_FUNCTION})`, {
    HTMLInputElement: Field, HTMLTextAreaElement: class {}, Event,
  })
  const field = new Field()
  const sentinel = new Field()
  const events: string[] = []
  for (const type of ['input', 'change']) {
    field.addEventListener(type, () => events.push(type))
    sentinel.addEventListener(type, () => events.push(`sentinel:${type}`))
  }
  for (const text of ['目标字段', '']) {
    expect(write.call(field, text).ok).toBe(true)
    expect(field.value).toBe(text)
  }
  expect(events).toEqual(['input', 'change', 'input', 'change'])
  expect(sentinel.value).toBe('draft')
})
