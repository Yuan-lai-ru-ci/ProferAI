/**
 * 独立 Core 的桌面操作宿主工具。
 *
 * Core 不持有驱动：工具调用统一经 host bridge 转到已连接的桌面外壳，由桌面主进程执行，
 * 因而 TCC 授权、驱动生命周期与并发控制都留在桌面侧。
 * 工具面与桌面内嵌链路共用 `@profer/agent-provider-pi/computer-tools`，避免两份 schema 漂移。
 */
import { createRequire } from 'node:module'
import type { AnyZodRawShape } from '@anthropic-ai/claude-agent-sdk'
import {
  COMPUTER_TOOL_DESCRIPTIONS,
  COMPUTER_TOOL_NAMES,
  loadPiComputerToolDefinitions,
  type ComputerToolName,
} from '@profer/agent-provider-pi/computer-tools'
import type { HostToolResult } from '@profer/agent-provider-pi/host-tools'
import type { RuntimeCanUseTool } from '@profer/agent-runtime'
import type { CoreHostTools, CoreHostToolContext } from './host-tools'

export const CORE_COMPUTER_MCP_SERVER_NAME = 'computer'

/** 动作批次可能跑到 60s 以上；观察类按 60s 收口。 */
function timeoutOf(name: ComputerToolName): number {
  return name === 'ComputerAct' || name === 'ComputerLaunch' ? 180_000 : 60_000
}

export interface CoreComputerContext extends CoreHostToolContext {
  disabledTools?: readonly string[]
}

export interface CoreComputerClaudeContext extends CoreComputerContext {
  /** 必须传入本次运行的 canUseTool，不能绕过 Core 统一权限。 */
  canUseTool: RuntimeCanUseTool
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

export async function createCoreClaudeComputerMcpServer(
  sdk: Pick<typeof import('@anthropic-ai/claude-agent-sdk'), 'tool' | 'createSdkMcpServer'>,
  tools: CoreHostTools,
  context: CoreComputerClaudeContext,
) {
  // Zod 随 Claude SDK 安装，按 SDK 所在位置解析，不依赖 Core 的扁平 node_modules。
  interface SchemaBuilder {
    min(value: number): SchemaBuilder
    max(value: number): SchemaBuilder
    int(): SchemaBuilder
    positive(): SchemaBuilder
    optional(): SchemaBuilder
    describe(value: string): SchemaBuilder
  }
  const { z } = createRequire(import.meta.resolve('@anthropic-ai/claude-agent-sdk'))('zod') as {
    z: { string(): SchemaBuilder; number(): SchemaBuilder; boolean(): SchemaBuilder; enum(values: string[]): SchemaBuilder; array(value: unknown): SchemaBuilder; record(a: unknown, b: unknown): SchemaBuilder; unknown(): unknown }
  }

  const pid = z.number().int().positive().optional().describe('目标进程 pid，来自 ComputerApps 或 ComputerWindows。')
  const windowId = z.number().int().positive().optional().describe('目标窗口 windowId，来自 ComputerWindows。')
  const step = z.record(z.string(), z.unknown()).describe('单步动作，形如 {"click":{"role":"button","name":"保存"}}；工具名可为 click/double_click/right_click/set_value/type_text/press_key/hotkey/scroll/drag/move_cursor。')

  const schemas = {
    ComputerApps: {},
    ComputerWindows: { pid },
    ComputerObserve: {
      mode: z.enum(['window', 'screen']).optional().describe('window（默认）读取指定窗口；screen 截取整个屏幕。'),
      pid,
      windowId,
      maxElements: z.number().int().min(20).max(600).optional().describe('AX 元素上限。'),
      maxDepth: z.number().int().min(1).max(40).optional().describe('AX 树深度上限。'),
      includeScreenshot: z.boolean().optional().describe('是否附带截图，默认 true。'),
      query: z.string().min(1).max(200).optional().describe('只保留匹配该文本的元素及其祖先。'),
    },
    ComputerLaunch: { name: z.string().min(1).max(200).describe('应用显示名或 bundle id。') },
    ComputerAct: {
      pid,
      windowId,
      steps: z.array(step).min(1).max(64).describe('按顺序执行的动作；每步可带 wait_for / expect 校验。'),
      observe: z.boolean().optional().describe('结束时返回一次窗口观察，默认 true。'),
      delayMs: z.number().int().min(0).max(2000).optional().describe('步骤之间的停顿毫秒数。'),
    },
    ComputerPermissions: {},
  } as unknown as Record<ComputerToolName, AnyZodRawShape>

  const readOnly = { annotations: { readOnlyHint: true } }
  const entries = COMPUTER_TOOL_NAMES
    .filter(name => !disabled(context, name))
    .map(name => sdk.tool(
      name,
      COMPUTER_TOOL_DESCRIPTIONS[name],
      schemas[name],
      async (args: Record<string, unknown>, extra: unknown) => {
        const extraSignal = extra && typeof extra === 'object' && 'signal' in extra
          && (extra as { signal?: unknown }).signal instanceof AbortSignal
          ? (extra as { signal: AbortSignal }).signal
          : undefined
        const signal = extraSignal ? AbortSignal.any([context.signal, extraSignal]) : context.signal
        const decision = await context.canUseTool(`mcp__${CORE_COMPUTER_MCP_SERVER_NAME}__${name}`, args, { signal })
        if (decision.behavior !== 'allow') throw new Error(decision.message)
        const response = await invoke(tools, context, name, decision.updatedInput ?? args, signal)
        return { content: response.content, ...(response.isError ? { isError: true } : {}) }
      },
      name === 'ComputerAct' || name === 'ComputerLaunch' ? undefined : readOnly,
    ))

  return sdk.createSdkMcpServer({ name: CORE_COMPUTER_MCP_SERVER_NAME, version: '1.0.0', tools: entries })
}
