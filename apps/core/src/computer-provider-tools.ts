/**
 * 独立 Core 的桌面操作宿主工具。
 *
 * Core 不持有驱动：工具调用统一经 host bridge 转到已连接的桌面外壳，由桌面主进程执行，
 * 因而 TCC 授权、驱动生命周期与并发控制都留在桌面侧。
 * 工具面与桌面内嵌链路共用 `@profer/agent-provider-pi/computer-tools`，避免两份 schema 漂移。
 */
import {
  COMPUTER_TOOL_NAMES,
  loadPiComputerToolDefinitions,
  type ComputerToolName,
} from '@profer/agent-provider-pi/computer-tools'
import type { HostToolResult } from '@profer/agent-provider-pi/host-tools'
import type { CoreHostTools, CoreHostToolContext } from './host-tools'

export const CORE_COMPUTER_MCP_SERVER_NAME = 'computer'

/** 动作批次可能跑到 60s 以上；观察类按 60s 收口。 */
function timeoutOf(name: ComputerToolName): number {
  return name === 'ComputerAct' || name === 'ComputerLaunch' ? 180_000 : 60_000
}

export interface CoreComputerContext extends CoreHostToolContext {
  disabledTools?: readonly string[]
}

function isContentBlock(value: unknown): value is HostToolResult['content'][number] {
  if (!value || typeof value !== 'object') return false
  const block = value as Record<string, unknown>
  if (block.type === 'text') return typeof block.text === 'string'
  return block.type === 'image' && typeof block.data === 'string' && typeof block.mimeType === 'string'
}

/** 保留桌面返回的文字/图片块，避免把截图序列化进文本。 */
function result(value: unknown): HostToolResult {
  if (value && typeof value === 'object' && 'content' in value && Array.isArray((value as { content?: unknown[] }).content)
    && ((value as { content: unknown[] }).content).every(isContentBlock)) {
    const payload = value as HostToolResult
    return { content: payload.content, details: payload.details, ...(payload.isError === true ? { isError: true } : {}) }
  }
  return { content: [{ type: 'text', text: JSON.stringify(value) ?? 'null' }], details: value }
}

function disabled(context: CoreComputerContext, name: string): boolean {
  return context.disabledTools?.includes(name) === true
    || context.disabledTools?.includes(`mcp__${CORE_COMPUTER_MCP_SERVER_NAME}__${name}`) === true
}

async function invoke(
  tools: CoreHostTools,
  context: CoreComputerContext,
  name: ComputerToolName,
  input: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<HostToolResult> {
  const operationSignal = signal ? AbortSignal.any([context.signal, signal]) : context.signal
  operationSignal.throwIfAborted()
  if (disabled(context, name)) throw new Error('当前预设已禁用此桌面操作工具')
  return result(await tools.computer(
    { connectionId: context.connectionId, sessionId: context.sessionId, runId: context.runId, signal: operationSignal },
    name,
    input,
    timeoutOf(name),
  ))
}

export async function loadCorePiComputerTools(tools: CoreHostTools, context: CoreComputerContext) {
  return loadPiComputerToolDefinitions({
    disabledTools: COMPUTER_TOOL_NAMES.filter(name => disabled(context, name)),
    execute: (name, input, signal) => invoke(tools, context, name, input, signal),
  })
}
