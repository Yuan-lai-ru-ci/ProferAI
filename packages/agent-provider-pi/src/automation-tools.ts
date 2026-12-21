import { scopedAutomationTools, taskModelInput } from '@profer/agent-runtime/automation-tool-operations'
import { Type } from 'typebox'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { AgentToolResult } from '@earendil-works/pi-agent-core'
import type { AgentRuntime, Automation, CreateAutomationInput, UpdateAutomationInput } from '@profer/shared'
import type { AutomationAgentToolContext, AutomationToolOperations } from '@profer/agent-runtime/automation-tool-operations'
type PiSdk = Pick<typeof import('@earendil-works/pi-coding-agent'), 'defineTool'>
function jsonToolResult(payload: unknown): AgentToolResult<unknown> { return { content: [{type:'text',text:JSON.stringify(payload,null,2)}], details:payload } }
export async function loadPiAutomationToolDefinitions(ctx: AutomationAgentToolContext, operations: AutomationToolOperations): Promise<ToolDefinition[]> { return buildPiAutomationToolDefinitions(await import('@earendil-works/pi-coding-agent'), ctx, operations) }
function getCurrentAutomationId(ctx: AutomationAgentToolContext, getAgentSessionMeta: AutomationToolOperations['getAgentSessionMeta']): string | undefined {
  return getAgentSessionMeta(ctx.sessionId)?.sourceAutomationId
}

interface AutomationSummary {
  id: string
  name: string
  active: boolean
  scheduleType: string
  [key: string]: unknown
}

function summarizeAutomation(a: import('@profer/shared').Automation, includeHistory: boolean): AutomationSummary {
  return {
    id: a.id,
    name: a.name,
    active: a.active,
    scheduleType: a.scheduleType,
    intervalMinutes: a.intervalMinutes,
    timeOfDay: a.timeOfDay,
    timeZone: a.timeZone,
    dayOfWeek: a.dayOfWeek,
    dayOfMonth: a.dayOfMonth,
    scheduledAt: a.scheduledAt,
    maxRuns: a.maxRuns,
    ...(a.agentRuntime !== undefined && { agentRuntime: a.agentRuntime }),
    runCount: a.runCount ?? 0,
    completedAt: a.completedAt,
    sessionMode: a.sessionMode,
    channelId: a.channelId, modelId: a.modelId, modelPolicy: a.modelPolicy, childModelPolicy: a.childModelPolicy,
    presetId: a.presetId,
    workspaceId: a.workspaceId,
    sourceSessionId: a.sourceSessionId,
    boundSessionId: a.boundSessionId,
    dispatchBlockReason: a.dispatchBlockReason,
    lastSessionId: a.lastSessionId,
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
    nextRunAt: a.nextRunAt,
    lastRunAt: a.lastRunAt,
    consecutiveFailures: a.consecutiveFailures ?? 0,
    prompt: a.prompt,
    ...(includeHistory && { runHistory: a.runHistory }),
  }
}

const TIME_OF_DAY_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/

function isFiniteInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v)
}

function assertNonBlank(value: string | undefined, field: string): string {
  if (!value || value.trim().length === 0) {
    throw new Error(`${field} 不能为空`)
  }
  return value.trim()
}

type AutomationScheduleType = 'interval' | 'daily' | 'weekly' | 'monthly' | 'once'

function validScheduleType(v: unknown): v is AutomationScheduleType {
  return v === 'interval' || v === 'daily' || v === 'weekly' || v === 'monthly' || v === 'once'
}

function validTimeOfDayArr(v: unknown): boolean {
  if (typeof v === 'string') return TIME_OF_DAY_PATTERN.test(v)
  if (Array.isArray(v)) return v.length <= 10 && v.every((t) => typeof t === 'string' && TIME_OF_DAY_PATTERN.test(t))
  return false
}

function validDayOfWeekArr(v: unknown): boolean {
  if (typeof v === 'number') return isFiniteInt(v) && v >= 0 && v <= 6
  if (Array.isArray(v)) return v.length <= 7 && v.every((d) => typeof d === 'number' && isFiniteInt(d) && d >= 0 && d <= 6)
  return false
}

function validDayOfMonthArr(v: unknown): boolean {
  if (typeof v === 'number') return isFiniteInt(v) && v >= 1 && v <= 31
  if (Array.isArray(v)) return v.length <= 31 && v.every((d) => typeof d === 'number' && isFiniteInt(d) && d >= 1 && d <= 31)
  return false
}

function validateScheduleFields(input: Partial<CreateAutomationInput | UpdateAutomationInput>): void {
  if (input.timeZone !== undefined) {
    if (typeof input.timeZone !== 'string' || !input.timeZone.trim()) throw new Error('Automation时区无效')
    new Intl.DateTimeFormat('en', { timeZone: input.timeZone }).format()
  }
  if (input.presetId !== undefined && typeof input.presetId !== 'string') {
    throw new Error(`非法的 presetId: ${String(input.presetId)}（应为预设 ID 字符串；空字符串恢复默认）`)
  }
  if (input.scheduleType !== undefined && !validScheduleType(input.scheduleType)) {
    throw new Error(`非法的 scheduleType: ${String(input.scheduleType)}`)
  }
  if (input.intervalMinutes !== undefined && (!isFiniteInt(input.intervalMinutes) || input.intervalMinutes < 1)) {
    throw new Error(`非法的 intervalMinutes: ${String(input.intervalMinutes)}`)
  }
  if (input.timeOfDay !== undefined && !validTimeOfDayArr(input.timeOfDay)) {
    throw new Error(`非法的 timeOfDay: ${JSON.stringify(input.timeOfDay)}（需为 HH:MM 或数组）`)
  }
  if (input.dayOfWeek !== undefined && !validDayOfWeekArr(input.dayOfWeek)) {
    throw new Error(`非法的 dayOfWeek: ${JSON.stringify(input.dayOfWeek)}（需为 0-6 整数或数组）`)
  }
  if (input.dayOfMonth !== undefined && !validDayOfMonthArr(input.dayOfMonth)) {
    throw new Error(`非法的 dayOfMonth: ${JSON.stringify(input.dayOfMonth)}（需为 1-31 整数或数组）`)
  }
  if (input.scheduledAt !== undefined && (typeof input.scheduledAt !== 'number' || !Number.isFinite(input.scheduledAt) || input.scheduledAt <= 0)) {
    throw new Error(`非法的 scheduledAt: ${String(input.scheduledAt)}（应为毫秒时间戳）`)
  }
  if (input.maxRuns !== undefined && (!isFiniteInt(input.maxRuns) || input.maxRuns < 1)) {
    throw new Error(`非法的 maxRuns: ${String(input.maxRuns)}（应为 ≥1 的整数）`)
  }
  // Pi 单引擎：工具只能建/改 Pi 任务；claude 在写入前拒绝。
  if (input.agentRuntime !== undefined && input.agentRuntime !== 'pi') {
    throw new Error(`非法的 agentRuntime: ${String(input.agentRuntime)}`)
  }
  if (input.sessionMode !== undefined && input.sessionMode !== 'daily' && input.sessionMode !== 'reuse' && input.sessionMode !== 'fresh') {
    throw new Error(`非法的 sessionMode: ${String(input.sessionMode)}`)
  }
}

export function buildPiAutomationToolDefinitions(sdk: PiSdk, ctx: AutomationAgentToolContext, operations: AutomationToolOperations): ToolDefinition[] {
 const { listAutomations, getAutomation, createAutomation, updateAutomation, deleteAutomation, runAutomationNow, broadcastAutomationsChanged, getAgentSessionMeta } = scopedAutomationTools(ctx, operations)

  return [
    sdk.defineTool({
      name: 'mcp__automation__list_automations',
      label: '列出定时任务',
      description: '列出 Profer 持久化定时任务。用于查看已有长期反复任务、判断是否需要新建任务、检查运行状态和最近失败情况。',
      parameters: Type.Object({
        active: Type.Optional(Type.Boolean({ description: '只列出启用或暂停任务；不传则列出全部' })),
        includeHistory: Type.Optional(Type.Boolean({ description: '是否包含运行历史，默认 false' })),
      }),
      async execute(_toolCallId: string, params: unknown) {
        const args = params as { active?: boolean; includeHistory?: boolean }
        const items = listAutomations()
          .filter((a) => args.active === undefined || a.active === args.active)
          .map((a) => summarizeAutomation(a, args.includeHistory === true))
        return jsonToolResult({ automations: items })
      },
    }),
    sdk.defineTool({
      name: 'mcp__automation__get_automation',
      label: '查看定时任务',
      description: '读取单个 Profer 定时任务详情和运行记录。定时任务自动执行中可以省略 id 来读取当前任务，用于自检和自迭代。',
      parameters: Type.Object({
        id: Type.Optional(Type.String({ description: '定时任务 ID；定时任务自动执行中可省略以读取当前任务' })),
      }),
      async execute(_toolCallId: string, params: unknown) {
        const args = params as { id?: string }
        const id = args.id?.trim() || getCurrentAutomationId(ctx, getAgentSessionMeta)
        if (!id) throw new Error('id 必填；只有定时任务自动执行中才可以省略 id')
        const automation = getAutomation(id)
        if (!automation) throw new Error(`定时任务不存在: ${id}`)
        return jsonToolResult({ automation: summarizeAutomation(automation, true) })
      },
    }),
    sdk.defineTool({
      name: 'mcp__automation__create_automation',
      label: '创建定时任务',
      description: '创建 Profer 持久化定时任务。适合无人值守、有稳定价值的场景。纯提醒/闹钟、需要用户实时参与判断、或现在就该做完即终结的事不要创建。',
      parameters: Type.Object({
        name: Type.String({ description: '任务名，简短说明长期反复执行的目标' }),
        prompt: Type.String({ description: '每次触发时发送给 Agent 的完整自然语言指令' }),
        scheduleType: Type.Union([
          Type.Literal('interval'),
          Type.Literal('daily'),
          Type.Literal('weekly'),
          Type.Literal('monthly'),
          Type.Literal('once'),
        ], { description: '调度类型' }),
        intervalMinutes: Type.Optional(Type.Number({ description: '固定间隔分钟数；scheduleType=interval 时必填' })),
        timeZone: Type.Optional(Type.String({ description: 'IANA时区，例如Asia/Shanghai；远程Core按此解释触发时间' })),
        timeOfDay: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())], { description: '每天/每周/每月触发时间，HH:MM。支持单个时间或数组' })),
        dayOfWeek: Type.Optional(Type.Union([Type.Number(), Type.Array(Type.Number())], { description: '每周触发日，0=周日，...，6=周六。支持单日或数组' })),
        dayOfMonth: Type.Optional(Type.Union([Type.Number(), Type.Array(Type.Number())], { description: '每月触发日，1-31。支持单日或数组' })),
        scheduledAt: Type.Optional(Type.Number({ description: '一次性任务的绝对触发时间（毫秒时间戳）；scheduleType=once 时必填' })),
        maxRuns: Type.Optional(Type.Number({ description: '最大运行次数上限；达到后任务自动停用' })),
        active: Type.Optional(Type.Boolean({ description: '创建后是否启用，默认 true' })),
        agentRuntime: Type.Optional(Type.Literal('pi', { description: '运行该任务的 Agent runtime；仅支持 Pi，不传则新建时使用 Pi' })),
        modelPolicy: Type.Optional(Type.Union([Type.Literal('fixed'), Type.Literal('workspace')], { description: 'workspace 每次执行跟随工作区有效偏好（可继承全局），省略渠道和型号；fixed 须同时指定 channelId 和 modelId。新建时省略三者则优先跟随偏好，未配置时使用当前会话。' })),
        channelId: Type.Optional(Type.String({ minLength: 1, description: '固定时与 modelId 一起提供' })),
        modelId: Type.Optional(Type.String({ minLength: 1 })),
        sessionMode: Type.Optional(Type.Union([Type.Literal('daily'), Type.Literal('reuse'), Type.Literal('fresh')], { description: '省略时采用工作区有效会话偏好（可继承全局，系统默认 daily）；fresh 每次新建，daily 每日复用，reuse 长期复用。' })),
        presetId: Type.Optional(Type.String({ minLength: 1, maxLength: 200, description: '运行该任务的 Agent 预设 ID（内置 standard/code/minimal 或任务工作区的自定义预设）。不传则继承当前会话预设；未知或停用预设明确拒绝' })),
        boundSessionId: Type.Optional(Type.String({ minLength: 1, maxLength: 200, description: '可选的固定目标会话 ID；指定后忙碌时排队，目标失效时不静默换会话' })),
      }),
      async execute(_toolCallId: string, params: unknown) {
        const args = params as Record<string, unknown>
        if (ctx.triggeredBy === 'automation' || getCurrentAutomationId(ctx, getAgentSessionMeta)) {
          throw new Error('当前是定时任务自动执行，禁止递归创建新的定时任务')
        }
        const input: CreateAutomationInput = {
          name: assertNonBlank(args.name as string, 'name'),
          prompt: assertNonBlank(args.prompt as string, 'prompt'),
          scheduleType: args.scheduleType as AutomationScheduleType,
          intervalMinutes: (args.intervalMinutes as number) ?? 10,
          timeZone: args.timeZone as string | undefined,
          timeOfDay: args.timeOfDay as string | string[] | undefined,
          dayOfWeek: args.dayOfWeek as number | number[] | undefined,
          dayOfMonth: args.dayOfMonth as number | number[] | undefined,
          scheduledAt: args.scheduledAt as number | undefined,
          maxRuns: args.maxRuns as number | undefined,
          // Pi 单引擎：省略引擎的新任务写 pi；显式 claude/其它由 validateScheduleFields 拒绝，不沿用会话的未核实引擎。
          agentRuntime: (args.agentRuntime as AgentRuntime | undefined) ?? 'pi',
          channelId: ctx.channelId,
          modelId: ctx.modelId,
          ...taskModelInput(args),
          workspaceId: ctx.workspaceId,
          sessionMode: args.sessionMode as 'daily' | 'reuse' | 'fresh' | undefined,
          presetId: (args.presetId as string | undefined) ?? getAgentSessionMeta(ctx.sessionId)?.presetId,
          ...(args.presetId === undefined ? { presetReference: getAgentSessionMeta(ctx.sessionId)?.presetReference } : {}),
          sourceSessionId: ctx.sessionId,
          boundSessionId: args.boundSessionId as string | undefined,
          promptAuthor: { type: 'agent', id: ctx.sessionId },
          active: (args.active as boolean) ?? true,
        }
        validateScheduleFields(input)
        if (input.scheduleType === 'interval' && args.intervalMinutes === undefined) {
          throw new Error('scheduleType=interval 时 intervalMinutes 必填')
        }
        if ((input.scheduleType === 'daily' || input.scheduleType === 'weekly' || input.scheduleType === 'monthly') && !validTimeOfDayArr(input.timeOfDay)) {
          throw new Error('scheduleType=daily/weekly/monthly 时 timeOfDay 必填（支持字符串或数组）')
        }
        if (input.scheduleType === 'weekly' && !validDayOfWeekArr(input.dayOfWeek)) {
          throw new Error('scheduleType=weekly 时 dayOfWeek 必填（支持数值或数组）')
        }
        if (input.scheduleType === 'monthly' && !validDayOfMonthArr(input.dayOfMonth)) {
          throw new Error('scheduleType=monthly 时 dayOfMonth 必填（支持数值或数组）')
        }
        if (input.scheduleType === 'once' && input.scheduledAt === undefined) {
          throw new Error('scheduleType=once 时 scheduledAt（绝对触发时间戳）必填')
        }
        const automation = createAutomation(input)
        broadcastAutomationsChanged()
        return jsonToolResult({ automation: summarizeAutomation(automation, true) })
      },
    }),
    sdk.defineTool({
      name: 'mcp__automation__update_automation',
      label: '修改定时任务',
      description: '修改 Profer 定时任务，包括名称、执行提示词、频率和启用状态。定时任务自动执行中可以省略 id 来修改当前任务。',
      parameters: Type.Object({
        id: Type.Optional(Type.String({ description: '定时任务 ID；定时任务自动执行中可省略以更新当前任务' })),
        name: Type.Optional(Type.String({ description: '新的任务名' })),
        prompt: Type.Optional(Type.String({ description: '新的执行提示词' })),
        scheduleType: Type.Optional(Type.Union([
          Type.Literal('interval'),
          Type.Literal('daily'),
          Type.Literal('weekly'),
          Type.Literal('monthly'),
          Type.Literal('once'),
        ])),
        intervalMinutes: Type.Optional(Type.Number({ description: '新的固定间隔分钟数' })),
        timeZone: Type.Optional(Type.String({ description: 'IANA时区，例如Asia/Shanghai；远程Core按此解释触发时间' })),
        timeOfDay: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())], { description: '新的每天/每周/每月触发时间。支持单个时间或数组' })),
        dayOfWeek: Type.Optional(Type.Union([Type.Number(), Type.Array(Type.Number())], { description: '新的每周触发日。支持单日或数组' })),
        dayOfMonth: Type.Optional(Type.Union([Type.Number(), Type.Array(Type.Number())], { description: '新的每月触发日。支持单日或数组' })),
        scheduledAt: Type.Optional(Type.Number({ description: '新的一次性触发时间（毫秒时间戳）' })),
        maxRuns: Type.Optional(Type.Number({ description: '新的最大运行次数上限' })),
        active: Type.Optional(Type.Boolean({ description: '启用或暂停任务' })),
        agentRuntime: Type.Optional(Type.Literal('pi', { description: '显式改为 Pi；不传则保留原值，旧任务不会自动修复' })),
        modelPolicy: Type.Optional(Type.Union([Type.Literal('fixed'), Type.Literal('workspace')], { description: 'workspace 每次执行跟随工作区有效偏好（可继承全局），省略渠道和型号；fixed 须同时指定 channelId 和 modelId。新建时省略三者则优先跟随偏好，未配置时使用当前会话。' })),
        channelId: Type.Optional(Type.String({ minLength: 1, description: '固定时与 modelId 一起提供' })),
        modelId: Type.Optional(Type.String({ minLength: 1 })),
        sessionMode: Type.Optional(Type.Union([Type.Literal('daily'), Type.Literal('reuse'), Type.Literal('fresh')])),
        presetId: Type.Optional(Type.String({ maxLength: 200, description: '新的 Agent 预设 ID（内置或任务工作区的自定义预设）；下次触发生效。传空字符串恢复跟随工作区默认' })),
        boundSessionId: Type.Optional(Type.String({ maxLength: 200, description: '新的固定目标会话 ID；传空字符串清除绑定' })),
      }),
      async execute(_toolCallId: string, params: unknown) {
        const args = params as Record<string, unknown>
        const id = (args.id as string)?.trim() || getCurrentAutomationId(ctx, getAgentSessionMeta)
        if (!id) throw new Error('id 必填；只有定时任务自动执行中才可以省略 id')
        const input: UpdateAutomationInput = {
          id,
          ...taskModelInput(args),
          name: (args.name as string)?.trim(),
          prompt: (args.prompt as string)?.trim(),
          scheduleType: args.scheduleType as AutomationScheduleType | undefined,
          intervalMinutes: args.intervalMinutes as number | undefined,
          timeZone: args.timeZone as string | undefined,
          timeOfDay: args.timeOfDay as string | string[] | undefined,
          dayOfWeek: args.dayOfWeek as number | number[] | undefined,
          dayOfMonth: args.dayOfMonth as number | number[] | undefined,
          scheduledAt: args.scheduledAt as number | undefined,
          maxRuns: args.maxRuns as number | undefined,
          active: args.active as boolean | undefined,
          ...(args.agentRuntime !== undefined ? { agentRuntime: args.agentRuntime as AgentRuntime } : {}),
          sessionMode: args.sessionMode as 'daily' | 'reuse' | 'fresh' | undefined,
          presetId: args.presetId as string | undefined,
          boundSessionId: args.boundSessionId as string | undefined,
          ...(args.prompt !== undefined ? { promptAuthor: { type: 'agent', id: ctx.sessionId } } : {}),
        }
        if (input.name !== undefined) assertNonBlank(input.name, 'name')
        if (input.prompt !== undefined) assertNonBlank(input.prompt, 'prompt')
        validateScheduleFields(input)
        if (input.scheduleType === 'once' && input.scheduledAt === undefined) {
          const existing = getAutomation(id)
          if (!existing?.scheduledAt) {
            throw new Error('scheduleType 改为 once 时必须提供 scheduledAt')
          }
        }
        const automation = updateAutomation(input)
        if (!automation) throw new Error(`定时任务不存在: ${id}`)
        broadcastAutomationsChanged()
        return jsonToolResult({ automation: summarizeAutomation(automation, true) })
      },
    }),
    sdk.defineTool({
      name: 'mcp__automation__delete_automation',
      label: '删除定时任务',
      description: '删除 Profer 定时任务。只在用户明确要求删除，或任务已经长期无价值且用户确认后使用。',
      parameters: Type.Object({
        id: Type.String({ description: '要删除的定时任务 ID' }),
      }),
      async execute(_toolCallId: string, params: unknown) {
        const args = params as { id: string }
        const ok = deleteAutomation(assertNonBlank(args.id, 'id'))
        if (ok) broadcastAutomationsChanged()
        return jsonToolResult({ deleted: ok })
      },
    }),
    sdk.defineTool({
      name: 'mcp__automation__run_automation_now',
      label: '立即运行定时任务',
      description: '立即运行 Profer 定时任务。用于用户要求马上验证，或修改任务后需要试跑一次。',
      parameters: Type.Object({
        id: Type.Optional(Type.String({ description: '要立即运行的定时任务 ID；定时任务自动执行中可省略以运行当前任务' })),
      }),
      async execute(_toolCallId: string, params: unknown) {
        const args = params as { id?: string }
        const id = args.id?.trim() || getCurrentAutomationId(ctx, getAgentSessionMeta)
        if (!id) throw new Error('id 必填；只有定时任务自动执行中才可以省略 id')
        if (ctx.triggeredBy === 'automation' && id === getCurrentAutomationId(ctx, getAgentSessionMeta)) {
          throw new Error('当前任务正在自动执行，不能立即运行自身')
        }
        await runAutomationNow(id)
        return jsonToolResult({ started: true, id })
      },
    }),
  ]
}
