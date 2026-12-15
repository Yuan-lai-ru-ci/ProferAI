import { scopedAutomationTools, taskModelInput } from '@profer/agent-runtime/automation-tool-operations'
import { DEFAULT_AGENT_RUNTIME } from '@profer/shared'
import type { AutomationAgentToolContext, AutomationToolOperations } from '@profer/agent-runtime/automation-tool-operations'
/**
 * Agent 内置定时任务工具
 *
 * 通过 SDK MCP Server 暴露 Profer Automation 的创建、维护和运行记录能力。
 * 这些工具服务于 Agent 模式，不经过渲染进程 IPC，因此这里必须独立做参数校验。
 */

import {
  type AgentRuntime,
  type Automation,
  type AutomationScheduleType,
  type CreateAutomationInput,
  type UpdateAutomationInput,
} from '@profer/shared'
import { filterDisabledTools } from '@profer/shared'

interface AutomationToolResult extends Record<string, unknown> {
  content: Array<{ type: 'text'; text: string }>
}

type ZodModule = typeof import('zod')

const TIME_OF_DAY_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/

function validScheduleType(v: unknown): v is AutomationScheduleType {
  return v === 'interval' || v === 'daily' || v === 'weekly' || v === 'monthly' || v === 'once'
}

function isFiniteInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v)
}

function assertNonBlank(value: string | undefined, field: string): string {
  if (!value || value.trim().length === 0) {
    throw new Error(`${field} 不能为空`)
  }
  return value.trim()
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
    throw new Error(`非法的 timeOfDay: ${JSON.stringify(input.timeOfDay)}（需为 HH:MM 或最多 10 个的数组）`)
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
  if (input.agentRuntime !== undefined && input.agentRuntime !== 'claude' && input.agentRuntime !== 'pi') {
    throw new Error(`非法的 agentRuntime: ${String(input.agentRuntime)}`)
  }
  if (input.sessionMode !== undefined && input.sessionMode !== 'daily' && input.sessionMode !== 'reuse' && input.sessionMode !== 'fresh') {
    throw new Error(`非法的 sessionMode: ${String(input.sessionMode)}`)
  }
}

function summarizeAutomation(a: Automation, includeHistory: boolean): Record<string, unknown> {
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
    runCount: a.runCount ?? 0,
    agentRuntime: a.agentRuntime ?? DEFAULT_AGENT_RUNTIME,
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

function jsonResult(payload: unknown): AutomationToolResult {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(payload, null, 2),
      },
    ],
  }
}

function getCurrentAutomationId(ctx: AutomationAgentToolContext, getAgentSessionMeta: AutomationToolOperations['getAgentSessionMeta']): string | undefined {
  return getAgentSessionMeta(ctx.sessionId)?.sourceAutomationId
}

function buildAutomationSchemas(z: ZodModule['z']) {
  const scheduleType = z.enum(['interval', 'daily', 'weekly', 'monthly', 'once'])
  const sessionMode = z.enum(['daily', 'reuse', 'fresh'])
  const agentRuntime = z.enum(['claude', 'pi'])
  return {
    list: {
      active: z.boolean().optional().describe('只列出启用或暂停任务；不传则列出全部'),
      includeHistory: z.boolean().optional().describe('是否包含运行历史，默认 false'),
    },
    get: {
      id: z.string().optional().describe('定时任务 ID；定时任务自动执行中可省略以读取当前任务'),
    },
    create: {
      name: z.string().describe('任务名，简短说明长期反复执行的目标'),
      prompt: z.string().describe('每次触发时发送给 Agent 的完整自然语言指令'),
      scheduleType: scheduleType.describe('调度类型：interval 固定间隔，daily 每天定点，weekly 每周定点，monthly 每月定点，once 指定时刻只运行一次'),
      intervalMinutes: z.number().int().min(1).optional().describe('固定间隔分钟数；scheduleType=interval 时必填。间隔可以远大于 10-30 分钟，如 1440=每天、10080=每周'),
      timeZone: z.string().min(1).optional().describe('IANA时区，例如Asia/Shanghai；远程Core按此解释触发时间'),
      timeOfDay: z.union([z.string().regex(TIME_OF_DAY_PATTERN, 'HH:MM 格式'), z.array(z.string().regex(TIME_OF_DAY_PATTERN, 'HH:MM 格式')).min(1).max(10)]).optional()
        .describe('每天/每周/每月触发时间，24 小时制 HH:MM。支持单个时间或最多 10 个的时间数组'),
      dayOfWeek: z.union([z.number().int().min(0).max(6), z.array(z.number().int().min(0).max(6)).min(1).max(7)]).optional()
        .describe('每周触发日，0=周日，1=周一，...，6=周六。支持单日或多选数组'),
      dayOfMonth: z.union([z.number().int().min(1).max(31), z.array(z.number().int().min(1).max(31)).min(1).max(31)]).optional()
        .describe('每月触发日，1-31。支持单日或多选数组'),
      scheduledAt: z.number().int().positive().optional().describe('一次性任务的绝对触发时间（毫秒时间戳）；scheduleType=once 时必填。用于"在某个具体时间点跑一次"，如 N 小时/天后或某个日期时刻'),
      maxRuns: z.number().int().min(1).optional().describe('最大运行次数上限（按实际执行次数计，成功+失败都算）；达到后任务自动停用。不传=不限次。可与任意 scheduleType 叠加，如 interval+maxRuns=3 表示"每隔一段时间跑，共跑 3 次就停"'),
      active: z.boolean().optional().describe('创建后是否启用，默认 true'),
      agentRuntime: agentRuntime.optional().describe('运行该任务的 Agent runtime：claude 或 pi。不传则继承当前会话 runtime'),
      modelPolicy: z.enum(['fixed', 'workspace']).optional().describe('workspace 每次执行跟随工作区有效偏好（可继承全局），省略渠道和型号；fixed 须同时指定 channelId 和 modelId。新建时省略三者则优先跟随偏好，未配置时使用当前会话。'),
      channelId: z.string().min(1).optional().describe('固定时与 modelId 一起提供'),
      modelId: z.string().min(1).optional(),
      sessionMode: sessionMode.optional().describe('省略时采用工作区有效会话偏好（可继承全局，系统默认 daily）；fresh 每次新建，daily 每日复用，reuse 长期复用。'),
      presetId: z.string().min(1).max(200).optional().describe('运行该任务的 Agent 预设 ID（内置 standard/code/minimal 或任务工作区的自定义预设）。不传则继承当前会话预设；未知或停用预设明确拒绝'),
      boundSessionId: z.string().min(1).max(200).optional().describe('可选的固定目标会话 ID；指定后忙碌时排队，目标失效时不静默换会话'),
    },
    update: {
      id: z.string().optional().describe('定时任务 ID；定时任务自动执行中可省略以更新当前任务'),
      name: z.string().optional().describe('新的任务名'),
      prompt: z.string().optional().describe('新的执行提示词'),
      scheduleType: scheduleType.optional().describe('新的调度类型'),
      intervalMinutes: z.number().int().min(1).optional().describe('新的固定间隔分钟数'),
      timeZone: z.string().min(1).optional().describe('IANA时区，例如Asia/Shanghai；远程Core按此解释触发时间'),
      timeOfDay: z.union([z.string().regex(TIME_OF_DAY_PATTERN, 'HH:MM 格式'), z.array(z.string().regex(TIME_OF_DAY_PATTERN, 'HH:MM 格式')).min(1).max(10)]).optional()
        .describe('新的每天/每周/每月触发时间。支持单个时间或数组'),
      dayOfWeek: z.union([z.number().int().min(0).max(6), z.array(z.number().int().min(0).max(6)).min(1).max(7)]).optional()
        .describe('新的每周触发日。支持单日或多选数组'),
      dayOfMonth: z.union([z.number().int().min(1).max(31), z.array(z.number().int().min(1).max(31)).min(1).max(31)]).optional()
        .describe('新的每月触发日。支持单日或多选数组'),
      scheduledAt: z.number().int().positive().optional().describe('新的一次性触发时间（毫秒时间戳），scheduleType=once 时使用'),
      maxRuns: z.number().int().min(1).optional().describe('新的最大运行次数上限（按实际执行次数计）；改动会重置已执行次数计数'),
      active: z.boolean().optional().describe('启用或暂停任务'),
      agentRuntime: agentRuntime.optional().describe('新的 Agent runtime：claude 或 pi'),
      modelPolicy: z.enum(['fixed', 'workspace']).optional().describe('workspace 每次执行跟随工作区有效偏好（可继承全局），省略渠道和型号；fixed 须同时指定 channelId 和 modelId。新建时省略三者则优先跟随偏好，未配置时使用当前会话。'),
      channelId: z.string().min(1).optional().describe('固定时与 modelId 一起提供'),
      modelId: z.string().min(1).optional(),
      sessionMode: sessionMode.optional().describe('新的会话模式：fresh=每次新建；daily=同一自然日内复用，跨日新建；reuse=始终复用同一个子会话'),
      presetId: z.string().max(200).optional().describe('新的 Agent 预设 ID（内置或任务工作区的自定义预设）；下次触发生效。传空字符串恢复跟随工作区默认'),
      boundSessionId: z.string().max(200).optional().describe('新的固定目标会话 ID；传空字符串清除绑定'),
    },
    delete: {
      id: z.string().describe('要删除的定时任务 ID'),
    },
    runNow: {
      id: z.string().optional().describe('要立即运行的定时任务 ID；定时任务自动执行中可省略以运行当前任务'),
    },
  }
}

export async function injectAutomationMcpServer(
  sdk: Pick<typeof import('@anthropic-ai/claude-agent-sdk'), 'tool' | 'createSdkMcpServer'>,
  mcpServers: Record<string, Record<string, unknown>>,
  ctx: AutomationAgentToolContext,
  disabledTools?: string[],
  operations?: AutomationToolOperations,
): Promise<void> {
  if (!operations) throw new Error('Automation工具缺少所属宿主操作')
  const { listAutomations, getAutomation, createAutomation, updateAutomation, deleteAutomation, runAutomationNow, broadcastAutomationsChanged, getAgentSessionMeta } = scopedAutomationTools(ctx, operations)
  const { z } = await import('zod')
  const schemas = buildAutomationSchemas(z)

  const tools = [
      sdk.tool(
        'list_automations',
        '列出 Profer 持久化定时任务。用于查看已有长期反复任务、判断是否需要新建任务、检查运行状态和最近失败情况。',
        schemas.list,
        async (args) => {
          const items = listAutomations()
            .filter((a) => args.active === undefined || a.active === args.active)
            .map((a) => summarizeAutomation(a, args.includeHistory === true))
          return jsonResult({ automations: items })
        },
        { annotations: { readOnlyHint: true } },
      ),
      sdk.tool(
        'get_automation',
        '读取单个 Profer 定时任务详情和运行记录。定时任务自动执行中可以省略 id 来读取当前任务，用于自检和自迭代。',
        schemas.get,
        async (args) => {
          const id = args.id?.trim() || getCurrentAutomationId(ctx, getAgentSessionMeta)
          if (!id) throw new Error('id 必填；只有定时任务自动执行中才可以省略 id')
          const automation = getAutomation(id)
          if (!automation) throw new Error(`定时任务不存在: ${id}`)
          return jsonResult({ automation: summarizeAutomation(automation, true) })
        },
        { annotations: { readOnlyHint: true } },
      ),
      sdk.tool(
        'create_automation',
        '创建 Profer 持久化定时任务。适合无人值守、有稳定价值的场景：长期反复的周期任务（interval/daily/weekly/monthly），以及未来某个时间点跑一次的延时任务（once + scheduledAt）或跑有限几次就停的任务（maxRuns）。纯提醒/闹钟、需要用户实时参与判断、或现在就该做完即终结的事不要创建。',
        schemas.create,
        async (args) => {
          if (ctx.triggeredBy === 'automation' || getCurrentAutomationId(ctx, getAgentSessionMeta)) {
            throw new Error('当前是定时任务自动执行，禁止递归创建新的定时任务；请改用 update_automation 调整当前任务')
          }
          const input: CreateAutomationInput = {
            name: assertNonBlank(args.name, 'name'),
            prompt: assertNonBlank(args.prompt, 'prompt'),
            scheduleType: args.scheduleType,
            intervalMinutes: args.intervalMinutes ?? 10,
            timeZone: args.timeZone,
            timeOfDay: args.timeOfDay,
            dayOfWeek: args.dayOfWeek,
            dayOfMonth: args.dayOfMonth,
            scheduledAt: args.scheduledAt,
            maxRuns: args.maxRuns,
            agentRuntime: args.agentRuntime ?? ctx.agentRuntime,
            channelId: ctx.channelId,
            modelId: ctx.modelId,
            ...taskModelInput(args),
            workspaceId: ctx.workspaceId,
            sessionMode: args.sessionMode,
            presetId: args.presetId ?? getAgentSessionMeta(ctx.sessionId)?.presetId,
            ...(args.presetId === undefined ? { presetReference: getAgentSessionMeta(ctx.sessionId)?.presetReference } : {}),
            sourceSessionId: ctx.sessionId,
            boundSessionId: args.boundSessionId,
            promptAuthor: { type: 'agent', id: ctx.sessionId },
            active: args.active ?? true,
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
          return jsonResult({ automation: summarizeAutomation(automation, true) })
        },
      ),
      sdk.tool(
        'update_automation',
        '修改 Profer 定时任务，包括名称、执行提示词、频率和启用状态。定时任务自动执行中可以省略 id 来修改当前任务。',
        schemas.update,
        async (args) => {
          const id = args.id?.trim() || getCurrentAutomationId(ctx, getAgentSessionMeta)
          if (!id) throw new Error('id 必填；只有定时任务自动执行中才可以省略 id')
          const input: UpdateAutomationInput = {
            id,
            ...taskModelInput(args),
            name: args.name?.trim(),
            prompt: args.prompt?.trim(),
            scheduleType: args.scheduleType,
            intervalMinutes: args.intervalMinutes,
            timeZone: args.timeZone,
            timeOfDay: args.timeOfDay,
            dayOfWeek: args.dayOfWeek,
            dayOfMonth: args.dayOfMonth,
            scheduledAt: args.scheduledAt,
            maxRuns: args.maxRuns,
            active: args.active,
            agentRuntime: args.agentRuntime,
            sessionMode: args.sessionMode,
            presetId: args.presetId,
            boundSessionId: args.boundSessionId,
            ...(args.prompt !== undefined ? { promptAuthor: { type: 'agent', id: ctx.sessionId } } : {}),
          }
          if (input.name !== undefined) assertNonBlank(input.name, 'name')
          if (input.prompt !== undefined) assertNonBlank(input.prompt, 'prompt')
          validateScheduleFields(input)
          // 改成 once 时必须有可用的 scheduledAt（本次传入或任务已存在）
          if (input.scheduleType === 'once' && input.scheduledAt === undefined) {
            const existing = getAutomation(id)
            if (!existing?.scheduledAt) {
              throw new Error('scheduleType 改为 once 时必须提供 scheduledAt（绝对触发时间戳）')
            }
          }
          const automation = updateAutomation(input)
          if (!automation) throw new Error(`定时任务不存在: ${id}`)
          broadcastAutomationsChanged()
          return jsonResult({ automation: summarizeAutomation(automation, true) })
        },
      ),
      sdk.tool(
        'delete_automation',
        '删除 Profer 定时任务。只在用户明确要求删除，或任务已经长期无价值且用户确认后使用。',
        schemas.delete,
        async (args) => {
          const ok = deleteAutomation(assertNonBlank(args.id, 'id'))
          if (ok) broadcastAutomationsChanged()
          return jsonResult({ deleted: ok })
        },
      ),
      sdk.tool(
        'run_automation_now',
        '立即运行 Profer 定时任务。用于用户要求马上验证，或修改任务后需要试跑一次。定时任务自动执行中不要调用自己触发重入。',
        schemas.runNow,
        async (args) => {
          const id = args.id?.trim() || getCurrentAutomationId(ctx, getAgentSessionMeta)
          if (!id) throw new Error('id 必填；只有定时任务自动执行中才可以省略 id')
          if (ctx.triggeredBy === 'automation' && id === getCurrentAutomationId(ctx, getAgentSessionMeta)) {
            throw new Error('当前任务正在自动执行，不能立即运行自身')
          }
          await runAutomationNow(id)
          return jsonResult({ started: true, id })
        },
      ),
  ]

  const server = sdk.createSdkMcpServer({
    name: 'automation',
    version: '1.0.0',
    tools: filterDisabledTools(tools, disabledTools),
  })

  mcpServers.automation = server as unknown as Record<string, unknown>
  console.log('[Agent 编排] 已注入内置定时任务工具 (automation)')
}
