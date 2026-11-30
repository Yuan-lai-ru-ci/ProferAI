/**
 * Pi 执行器子进程入口（P2-a）。
 *
 * 由 Core 宿主按每次 query 拉起：stdin 收 init/stop/tool_update/result 帧，
 * stdout 回 message/event/请求/done/error 帧。模型与工具循环在本进程内运行；
 * 宿主侧闭包（自定义工具、权限审批、提示词定型、重赏回调）通过 RPC 帧回宿主执行。
 * 本入口只接收宿主已应用过 prepared 映射的纯数据查询，函数能力由 bridges 清单重建。
 */
import type { Readable, Writable } from 'node:stream'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { PiAgentQueryOptions } from '@profer/agent-provider-pi'
import { PiAgentAdapter } from '@profer/agent-provider-pi'
import {
  createExecutorChildIo, CORE_EXECUTOR_PROTOCOL_VERSION,
  type ExecutorBridgeManifest, type ExecutorHostMessage,
  type ExecutorNotification, type ExecutorRequest, type ExecutorToolDescriptor,
} from '@profer/shared'
import { FrameWriteQueue, pumpFrames } from './frame-channel'

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

const REQUEST_TIMEOUT_MS = 30 * 60 * 1000

/** 宿主侧权限选项里可跨帧的字段（signal 由子进程本地重建）。 */
const PERMISSION_OPTION_KEYS = ['suggestions', 'blockedPath', 'decisionReason', 'decisionReasonType',
  'classifierApprovable', 'toolUseID', 'agentID', 'title', 'displayName', 'description', 'requestId'] as const

function serializePermissionOptions(options: Record<string, unknown>): Record<string, unknown> {
  const serialized: Record<string, unknown> = {}
  for (const key of PERMISSION_OPTION_KEYS) if (options[key] !== undefined) serialized[key] = options[key]
  return serialized
}

export async function runPiExecutor(input: Readable = process.stdin, output: Writable = process.stdout): Promise<void> {
  // stdout 只承载协议帧；执行器内的一切日志改走 stderr。
  const log = (...args: unknown[]): void => { process.stderr.write(args.map(value => typeof value === 'string' ? value : String(value)).join(' ') + '\n') }
  console.log = log
  console.info = log
  console.debug = log

  const io = createExecutorChildIo()
  const writer = new FrameWriteQueue(output)
  const controller = new AbortController()
  const pending = new Map<string, PendingRequest>()
  const toolUpdates = new Map<string, (update: unknown) => void>()
  let nextRequestId = 0
  let finished = false
  // 宿主可在运行中推送权限模式变更；同步读取器返回最新快照。
  let currentPermissionMode = 'auto'

  const notify = (message: ExecutorNotification): void => { writer.push(io.encode(message)) }
  const respondError = (id: string, error: unknown): void => {
    const entry = pending.get(id)
    if (!entry) return
    pending.delete(id)
    entry.reject(error instanceof Error ? error : new Error(String(error)))
  }
  const onHostMessage = (message: ExecutorHostMessage): void => {
    if ('result' in message) {
      const entry = pending.get(message.id)
      if (!entry) return
      pending.delete(message.id)
      if (message.result.ok) entry.resolve(message.result.value)
      else entry.reject(new Error(message.result.error))
      return
    }
    if (message.method === 'executor.stop') { controller.abort(); return }
    if (message.method === 'executor.permission_mode') { currentPermissionMode = message.params.mode; return }
    if (message.method === 'executor.tool_update') {
      toolUpdates.get(message.params.toolCallId)?.(message.params.update)
      return
    }
    if (message.method === 'executor.init') resolveInit(message.params)
  }

  let resolveInit!: (params: { query: Record<string, unknown>; tools: ExecutorToolDescriptor[]; bridges: ExecutorBridgeManifest }) => void
  let rejectInit!: (error: Error) => void
  const initialized = new Promise<{ query: Record<string, unknown>; tools: ExecutorToolDescriptor[]; bridges: ExecutorBridgeManifest }>((resolve, reject) => {
    resolveInit = resolve
    rejectInit = error => reject(error)
  })
  const onFrameError = (error: Error): void => { rejectInit(error); finishWithError(error) }
  const detach = pumpFrames(input, io.decoder, onHostMessage, onFrameError)
  const finishWithError = (error: Error): void => {
    if (finished) return
    finished = true
    for (const entry of pending.values()) entry.reject(error)
    pending.clear()
    if (!controller.signal.aborted) controller.abort()
    notify({ jsonrpc: '2.0', method: 'executor.error', params: { message: error.message } })
  }

  const request = (message: ExecutorRequest, onUpdate?: (update: unknown) => void): Promise<unknown> => new Promise((resolve, reject) => {
    const release = (): void => { const toolCallId = message.method === 'executor.tool' ? message.params.toolCallId : undefined; if (toolCallId) toolUpdates.delete(toolCallId) }
    const timer = setTimeout(() => {
      pending.delete(message.id)
      // 超时也必须走包装后的 reject：否则 toolUpdates 里的 onUpdate 闭包会泄漏到进程退出。
      release()
      reject(new Error(`执行器请求超时: ${message.method}`))
    }, REQUEST_TIMEOUT_MS)
    ;(timer as { unref?: () => void }).unref?.()
    const toolCallId = message.method === 'executor.tool' ? message.params.toolCallId : undefined
    pending.set(message.id, {
      resolve: value => { clearTimeout(timer); release(); resolve(value) },
      reject: error => { clearTimeout(timer); release(); reject(error) },
    })
    if (toolCallId && onUpdate) toolUpdates.set(toolCallId, onUpdate)
    writer.push(io.encode(message))
  })
  const requestId = (): string => String(++nextRequestId)

  input.once('end', () => { controller.abort(); rejectInit(new Error('宿主管道已关闭')); finishWithError(new Error('宿主管道已关闭')) })
  input.once('error', error => finishWithError(error))

  notify({ jsonrpc: '2.0', method: 'executor.hello', params: { protocolVersion: CORE_EXECUTOR_PROTOCOL_VERSION } })

  let init: Awaited<typeof initialized>
  try { init = await initialized }
  catch (error) {
    detach()
    finishWithError(error instanceof Error ? error : new Error(String(error)))
    return
  }

  const { query, tools, bridges } = init
  currentPermissionMode = bridges.permissionMode
  if (controller.signal.aborted) { detach(); notify({ jsonrpc: '2.0', method: 'executor.done', params: { reason: 'stopped' } }); return }

  const options: Record<string, unknown> = { ...query, prepared: {} }
  options.abortSignal = controller.signal
  options.customTools = tools.map(descriptor => createProxyTool(descriptor, request))
  if (bridges.canUseTool) {
    options.canUseTool = async (toolName: string, toolInput: Record<string, unknown>, toolOptions: Record<string, unknown>) =>
      await request({ jsonrpc: '2.0', id: requestId(), method: 'executor.permission', params: { toolName, input: toolInput, options: serializePermissionOptions(toolOptions) } })
  }
  if (bridges.preparePromptForTools) {
    options.preparePromptForTools = async (toolNames: string[]) =>
      await request({ jsonrpc: '2.0', id: requestId(), method: 'executor.prompt', params: { toolNames } })
  }
  if (bridges.getPermissionMode) options.getPermissionMode = () => currentPermissionMode
  if (bridges.goalReport) {
    options.goalReport = {
      iteration: bridges.goalReport.iteration,
      report: (result: unknown) => notify({ jsonrpc: '2.0', method: 'executor.event', params: { name: 'goalReport.report', args: [result] } }),
    }
  }
  for (const name of bridges.events) {
    options[name] = (...args: unknown[]) => notify({ jsonrpc: '2.0', method: 'executor.event', params: { name, args } })
  }
  for (const name of bridges.requests) {
    options[name] = async (...args: unknown[]) => await request({ jsonrpc: '2.0', id: requestId(), method: 'executor.hook', params: { hook: name, payload: args } })
  }

  const adapter = new PiAgentAdapter()
  try {
    for await (const message of adapter.query(options as unknown as PiAgentQueryOptions)) {
      if (controller.signal.aborted) break
      notify({ jsonrpc: '2.0', method: 'executor.message', params: { message } })
    }
    notify({ jsonrpc: '2.0', method: 'executor.done', params: controller.signal.aborted ? { reason: 'stopped' } : {} })
  } catch (error) {
    finishWithError(error instanceof Error ? error : new Error(String(error)))
  } finally {
    finished = true
    detach()
    for (const entry of pending.values()) entry.reject(new Error('执行器已结束'))
    pending.clear()
  }
}

/** 宿主工具代理：执行 RPC 回宿主，onUpdate 帧沿同一 toolCallId 转发。 */
function createProxyTool(descriptor: ExecutorToolDescriptor, request: (message: ExecutorRequest, onUpdate?: (update: unknown) => void) => Promise<unknown>): ToolDefinition {
  return {
    name: descriptor.name,
    label: descriptor.label,
    description: descriptor.description,
    ...(descriptor.promptSnippet ? { promptSnippet: descriptor.promptSnippet } : {}),
    ...(descriptor.promptGuidelines ? { promptGuidelines: descriptor.promptGuidelines } : {}),
    ...(descriptor.executionMode ? { executionMode: descriptor.executionMode } : {}),
    parameters: descriptor.parameters as unknown as ToolDefinition['parameters'],
    execute: async (toolCallId: string, params: unknown, _signal: AbortSignal | undefined, onUpdate: ((update: unknown) => void) | undefined) => {
      return await request(
        { jsonrpc: '2.0', id: 'tool-' + toolCallId + '-' + Math.random().toString(36).slice(2), method: 'executor.tool', params: { toolCallId, name: descriptor.name, input: params as Record<string, unknown> } },
        onUpdate ? update => onUpdate(update) : undefined,
      )
    },
  } as unknown as ToolDefinition
}