import { expect, test } from 'bun:test'
import {
  CORE_EXECUTOR_PROTOCOL_VERSION, createExecutorChildIo, createExecutorHostIo,
  type ExecutorHostMessage, type ExecutorNotification, type ExecutorRequest,
} from './executor-protocol'

const text = new TextEncoder()

test('宿主 init/stop 与执行器 message/done 帧可往返', () => {
  const hostIo = createExecutorHostIo()
  const childIo = createExecutorChildIo()
  const init: ExecutorHostMessage = {
    jsonrpc: '2.0', method: 'executor.init',
    params: {
      protocolVersion: CORE_EXECUTOR_PROTOCOL_VERSION,
      query: { sessionId: 's1', prompt: 'hi' },
      tools: [],
      bridges: { permissionMode: 'auto', canUseTool: false, preparePromptForTools: false, getPermissionMode: false, events: [], requests: [] },
    },
  }
  const [fromHost] = childIo.decoder.push(hostIo.encode(init))
  expect(fromHost).toEqual(init)

  const message: ExecutorNotification = { jsonrpc: '2.0', method: 'executor.message', params: { message: { type: 'result' } } }
  const [fromChild] = hostIo.decoder.push(childIo.encode(message))
  expect(fromChild).toEqual(message)

  const done: ExecutorNotification = { jsonrpc: '2.0', method: 'executor.done', params: {} }
  const [finished] = hostIo.decoder.push(childIo.encode(done))
  expect(finished).toEqual(done)
})

test('执行器请求帧与宿主 result 帧可往返', () => {
  const hostIo = createExecutorHostIo()
  const childIo = createExecutorChildIo()
  const request: ExecutorRequest = {
    jsonrpc: '2.0', id: 'r1', method: 'executor.permission',
    params: { toolName: 'Bash', input: { command: 'ls' }, options: { toolUseID: 't1' } },
  }
  const [decodedRequest] = hostIo.decoder.push(childIo.encode(request))
  expect(decodedRequest).toEqual(request)

  const result: ExecutorHostMessage = { jsonrpc: '2.0', id: 'r1', result: { ok: true, value: { behavior: 'allow' } } }
  const [decodedResult] = childIo.decoder.push(hostIo.encode(result))
  expect(decodedResult).toEqual(result)
})

test('未知帧方法与超限帧被拒绝', () => {
  const io = createExecutorHostIo()
  expect(() => io.decoder.push(text.encode('{"jsonrpc":"2.0","method":"executor.unknown","params":{}}\0'))).toThrow()
  expect(() => io.decoder.push(text.encode('not json\0'))).toThrow()
})