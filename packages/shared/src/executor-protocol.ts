/**
 * 宿主 ↔ 每会话执行器（Pi runtime host）的帧协议 v1。
 *
 * 物理格式与 desktop↔core 管道一致（NUL 分隔 UTF-8 JSON，JSON-RPC 2.0 形状），
 * 语义只覆盖一次 query 的生命周期：init →（消息/事件/请求）* → done|error。
 * 函数型输入在宿主侧保留，通过 executor.tool / executor.permission /
 * executor.prompt / executor.hook 四类请求回宿主执行；宿主用 result 帧应答。
 */
import { JsonFrameDecoder, JsonFrameError, encodeJsonFrame } from './json-frame'

export const CORE_EXECUTOR_PROTOCOL_VERSION = 1
/** 子进程入口开关：置 1 时 Core 进程改为运行执行器入口。 */
export const CORE_EXECUTOR_ENV_FLAG = 'PROFER_CORE_PI_EXECUTOR_MODE'
export const CORE_EXECUTOR_MAX_FRAME_BYTES = 64 * 1024 * 1024

export interface ExecutorToolDescriptor {
  name: string
  label: string
  description: string
  promptSnippet?: string
  promptGuidelines?: string[]
  executionMode?: 'sequential' | 'parallel'
  /** TypeBox schema 的 JSON 形式；子进程按原样注册代理工具。 */
  parameters: Record<string, unknown>
}

export type ExecutorRequestMethod =
  | 'executor.tool'
  | 'executor.permission'
  | 'executor.prompt'
  | 'executor.hook'

export type ExecutorRequest =
  | { jsonrpc: '2.0'; id: string; method: 'executor.tool'; params: { toolCallId: string; name: string; input: Record<string, unknown> } }
  | { jsonrpc: '2.0'; id: string; method: 'executor.permission'; params: { toolName: string; input: Record<string, unknown>; options: Record<string, unknown> } }
  | { jsonrpc: '2.0'; id: string; method: 'executor.prompt'; params: { toolNames: string[] } }
  | { jsonrpc: '2.0'; id: string; method: 'executor.hook'; params: { hook: string; payload: unknown } }

export type ExecutorNotification =
  | { jsonrpc: '2.0'; method: 'executor.hello'; params: { protocolVersion: number } }
  | { jsonrpc: '2.0'; method: 'executor.message'; params: { message: unknown } }
  | { jsonrpc: '2.0'; method: 'executor.event'; params: { name: string; args: unknown[] } }
  | { jsonrpc: '2.0'; method: 'executor.done'; params: Record<string, unknown> }
  | { jsonrpc: '2.0'; method: 'executor.error'; params: { message: string } }

export interface ExecutorBridgeManifest {
  /** 初始权限模式快照（子进程无法同步读取宿主实时模式）。 */
  permissionMode: string
  canUseTool: boolean
  preparePromptForTools: boolean
  getPermissionMode: boolean
  /** 以通知帧转发、不等待结果的回调名。 */
  events: string[]
  /** 以请求帧转发并等待宿主结果的回调名。 */
  requests: string[]
  goalReport?: { iteration: number }
}

export type ExecutorHostMessage =
  | { jsonrpc: '2.0'; method: 'executor.init'; params: { protocolVersion: number; query: Record<string, unknown>; tools: ExecutorToolDescriptor[]; bridges: ExecutorBridgeManifest } }
  | { jsonrpc: '2.0'; method: 'executor.stop'; params: Record<string, unknown> }
  | { jsonrpc: '2.0'; method: 'executor.permission_mode'; params: { mode: string } }
  | { jsonrpc: '2.0'; method: 'executor.tool_update'; params: { toolCallId: string; update: unknown } }
  | { jsonrpc: '2.0'; id: string; result: { ok: true; value?: unknown } | { ok: false; error: string } }

export interface CoreExecutorIo<Out, In> {
  encode(message: Out): Uint8Array
  decoder: JsonFrameDecoder<In>
}

const REQUEST_METHODS: readonly ExecutorRequestMethod[] = ['executor.tool', 'executor.permission', 'executor.prompt', 'executor.hook']
const NOTIFICATION_METHODS = ['executor.hello', 'executor.message', 'executor.event', 'executor.done', 'executor.error'] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function isExecutorRequest(value: unknown): value is ExecutorRequest {
  if (!isRecord(value) || value.jsonrpc !== '2.0') return false
  return typeof value.id === 'string' && typeof value.method === 'string'
    && (REQUEST_METHODS as readonly string[]).includes(value.method) && isRecord(value.params)
}

export function isExecutorNotification(value: unknown): value is ExecutorNotification {
  if (!isRecord(value) || value.jsonrpc !== '2.0') return false
  return typeof value.method === 'string'
    && (NOTIFICATION_METHODS as readonly string[]).includes(value.method) && isRecord(value.params)
}

export function isExecutorHostMessage(value: unknown): value is ExecutorHostMessage {
  if (!isRecord(value) || value.jsonrpc !== '2.0') return false
  if (typeof value.id === 'string' && isRecord(value.result)) return true
  return typeof value.method === 'string'
    && ['executor.init', 'executor.stop', 'executor.permission_mode', 'executor.tool_update'].includes(value.method)
    && isRecord(value.params)
}

function acceptChildMessage(value: unknown): ExecutorRequest | ExecutorNotification {
  if (isExecutorRequest(value)) return value
  if (isExecutorNotification(value)) return value
  throw new Error('执行器帧缺少合法的 method/result')
}

function acceptHostMessage(value: unknown): ExecutorHostMessage {
  if (isExecutorHostMessage(value)) return value
  throw new Error('宿主帧缺少合法的 method/result')
}

export function createExecutorChildIo(): CoreExecutorIo<ExecutorRequest | ExecutorNotification, ExecutorHostMessage> {
  return {
    encode: message => encodeJsonFrame(message),
    decoder: new JsonFrameDecoder({
      maxFrameBytes: CORE_EXECUTOR_MAX_FRAME_BYTES,
      accept: value => {
        try { return acceptHostMessage(value) }
        catch (error) { throw new JsonFrameError('INVALID_FRAME', error instanceof Error ? error.message : String(error)) }
      },
    }),
  }
}

export function createExecutorHostIo(): CoreExecutorIo<ExecutorHostMessage, ExecutorRequest | ExecutorNotification> {
  return {
    encode: message => encodeJsonFrame(message),
    decoder: new JsonFrameDecoder({
      maxFrameBytes: CORE_EXECUTOR_MAX_FRAME_BYTES,
      accept: value => {
        try { return acceptChildMessage(value) }
        catch (error) { throw new JsonFrameError('INVALID_FRAME', error instanceof Error ? error.message : String(error)) }
      },
    }),
  }
}