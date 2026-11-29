/**
 * 桌面 ↔ 内嵌 Core 的本机管道协议（v1）。
 *
 * 桌面拉起 Core 时通过标准输入（父→Core）与标准输出（Core→父）传递帧，
 * 每帧是一个 UTF-8 JSON 对象，以 NUL 字节分隔。日志固定写 stderr，
 * stdin 同时承担宿主存活信号（EOF 即关闭）。
 *
 * 本文件只依赖 TextEncoder/TextDecoder，Core 与 Electron 两侧共用，
 * 避免协议实现分叉。
 */

import { JsonFrameDecoder, encodeJsonFrame } from './json-frame'

export const CORE_PIPE_PROTOCOL_VERSION = 1
export const CORE_PIPE_ENV_FLAG = 'PROFER_CORE_DESKTOP_PIPE'
/** 单帧上限；需容纳附件/文件读取的 base64 JSON。 */
export const CORE_PIPE_MAX_FRAME_BYTES = 100 * 1024 * 1024
/** 发送队列上限；超过即认为对端失联并关闭管道，靠快照恢复而不是无限堆积。 */
export const CORE_PIPE_MAX_QUEUE_BYTES = 256 * 1024 * 1024

export interface CorePipeRequestParams {
  method: string
  path: string
  body?: unknown
}

export interface CorePipeCommandParams {
  command: Record<string, unknown>
}

export type CorePipeRpcRequest =
  | { jsonrpc: '2.0'; id: string; method: 'core.request'; params: CorePipeRequestParams }
  | { jsonrpc: '2.0'; id: string; method: 'core.command'; params: CorePipeCommandParams }

export type CorePipeResult =
  | { kind: 'response'; status: number; body: unknown }
  | { kind: 'command'; ok: true; data?: unknown }
  | { kind: 'command'; ok: false; error: string; code?: string }

export type CorePipeRpcResponse = { jsonrpc: '2.0'; id: string; result: CorePipeResult }

export type CorePipeNotification =
  | { jsonrpc: '2.0'; method: 'core.hello'; params: { protocolVersion: number; serverTime: number } }
  | { jsonrpc: '2.0'; method: 'core.pong'; params: { serverTime: number } }
  | { jsonrpc: '2.0'; method: 'core.event'; params: { frame: Record<string, unknown> } }
  | { jsonrpc: '2.0'; method: 'core.host_request'; params: { request: Record<string, unknown> } }

export type CorePipeMessage = CorePipeRpcRequest | CorePipeRpcResponse | CorePipeNotification

export type CorePipeFrameErrorCode = 'FRAME_TOO_LARGE' | 'INVALID_FRAME'

export class CorePipeFrameError extends Error {
  readonly code: CorePipeFrameErrorCode
  constructor(code: CorePipeFrameErrorCode, message: string) {
    super(message)
    this.name = 'CorePipeFrameError'
    this.code = code
  }
}

export function encodeCorePipeFrame(message: CorePipeMessage): Uint8Array {
  return encodeJsonFrame(message)
}

function validateFrame(value: unknown): CorePipeMessage {
  if (!value || typeof value !== 'object' || Array.isArray(value) || (value as { jsonrpc?: unknown }).jsonrpc !== '2.0') {
    throw new CorePipeFrameError('INVALID_FRAME', '帧必须是 jsonrpc 2.0 对象')
  }
  const record = value as Record<string, unknown>
  const method = record.method
  const id = record.id
  const isRequest = typeof id === 'string' && (method === 'core.request' || method === 'core.command') && typeof record.params === 'object'
  const isResponse = typeof id === 'string' && typeof record.result === 'object' && record.result !== null
  const isNotification = typeof method === 'string'
    && ['core.hello', 'core.pong', 'core.event', 'core.host_request'].includes(method)
    && typeof record.params === 'object'
  if (!isRequest && !isResponse && !isNotification) throw new CorePipeFrameError('INVALID_FRAME', '帧缺少合法的 method/result')
  return value as CorePipeMessage
}

/** 增量解帧：处理跨 chunk 的多字节字符与一包多帧。 */
export class CorePipeFrameDecoder {
  private readonly decoder: JsonFrameDecoder<CorePipeMessage>

  constructor(maxFrameBytes: number = CORE_PIPE_MAX_FRAME_BYTES) {
    this.decoder = new JsonFrameDecoder({
      maxFrameBytes,
      accept: validateFrame,
      createError: (code, message) => new CorePipeFrameError(code, message),
    })
  }

  push(chunk: Uint8Array): CorePipeMessage[] {
    return this.decoder.push(chunk)
  }
}