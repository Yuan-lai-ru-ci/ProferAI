import { expect, test } from 'bun:test'
import {
  CorePipeFrameDecoder, CorePipeFrameError, encodeCorePipeFrame, type CorePipeMessage,
} from './core-pipe-protocol'

const request: CorePipeMessage = { jsonrpc: '2.0', id: 'r1', method: 'core.request', params: { method: 'GET', path: '/health' } }
const event: CorePipeMessage = { jsonrpc: '2.0', method: 'core.event', params: { frame: { kind: 'agent_event', eventId: 'e1', payload: '中文事件' } } }

test('编码/解码单帧并保留消息内容', () => {
  const decoder = new CorePipeFrameDecoder()
  expect(decoder.push(encodeCorePipeFrame(request))).toEqual([request])
})

test('一包多帧与跨 chunk 的 UTF-8 多字节字符', () => {
  const decoder = new CorePipeFrameDecoder()
  const bytes = new Uint8Array([...encodeCorePipeFrame(event), ...encodeCorePipeFrame(request)])
  // 在“中文”字符的 UTF-8 字节中间切开
  const split = 10
  const messages = [...decoder.push(bytes.subarray(0, split)), ...decoder.push(bytes.subarray(split))]
  expect(messages).toEqual([event, request])
})

test('超大帧与非法帧明确报错', () => {
  const small = new CorePipeFrameDecoder(16)
  expect(() => small.push(encodeCorePipeFrame(event))).toThrow(CorePipeFrameError)
  const decoder = new CorePipeFrameDecoder()
  expect(() => decoder.push(new TextEncoder().encode('{"jsonrpc":"2.0"}\0'))).toThrow(CorePipeFrameError)
  expect(() => decoder.push(new Uint8Array([0]))).toThrow('空帧')
})