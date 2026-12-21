import { assertPiExecution, assertTodoTarget, classifyAgentHistory, type AgentMessage, type Todo, type TodoExecution, type TodoExecutionResult, type TodoExecutionTarget } from '@profer/shared'
import type { HeadlessAgentCompletionOptions } from './agent-headless-runner-registry'
import type { TodoSchedulerOptions } from '@profer/agent-runtime'
import { getAgentWorkspace } from './agent-workspace-manager'
import { createAgentSession, getAgentSessionMeta, updateAgentSessionMeta } from './agent-session-manager'
import { findAgentRunForTrigger, isAgentSessionActive, runAgentRuntimeHeadless, agentEventBus } from './agent-service'
import { assertEnabledModelForChannel } from './agent-model-selection'
import { listAgentPresets, resolveFallbackPresetReference } from './agent-preset-manager'
import { effectiveExecutionPreferences } from './execution-preferences'
import { getSettings } from './settings-service'
import { listCalendarEvents, setTodoExecutionWaiting } from './planning-manager'

import { legacyTodoLinks } from './planning-legacy-links'

export function resolveDesktopTodoTarget(todo: Todo, requested?: TodoExecutionTarget): TodoExecutionTarget {
  const workspace = todo.workspaceId && getAgentWorkspace(todo.workspaceId)
  if (!workspace) throw new Error('Todo 所选工作区不可用，请重新选择')
  if (legacyTodoLinks.conflicts(todo.id, listCalendarEvents)) throw new Error('请先停用已关联的旧定时任务')
  const prefs = effectiveExecutionPreferences(workspace)
  const targetSessionId = requested ? requested.targetSessionId : prefs.todoSession === 'last' ? todo.lastExecutionSessionId : undefined
  const session = targetSessionId ? getAgentSessionMeta(targetSessionId) : undefined
  const route = requested ?? (targetSessionId ? session : prefs.todoModel)
  if (!route?.channelId || !route.modelId) throw new Error(targetSessionId ? '目标会话或模型已不可用' : '请先选择 Todo 执行模型')
  const { channelId, modelId } = route
  // Pi 单引擎：显式请求/目标会话只有核实为 Pi 才能执行；缺字段的旧记录不默认 Claude，也不套用当前默认引擎。
  const agentRuntime = requested?.agentRuntime !== undefined
    ? assertPiExecution(requested.agentRuntime, session ? classifyAgentHistory(session.agentRuntime) : undefined)
    : session ? assertPiExecution(session.agentRuntime, classifyAgentHistory(session.agentRuntime))
      : assertPiExecution(getSettings().agentRuntime)
  const presets = listAgentPresets(workspace.slug).filter(p => p.enabledInWorkspace !== false)
  const presetId = requested?.presetId ?? (session ? session.presetId : resolveFallbackPresetReference(workspace.slug)?.presetId ?? presets[0]?.id)
  if (!presetId || !presets.some(p => p.id === presetId)) {
    throw new Error('Todo 执行预设已不可用')
  }
  const target = { channelId, modelId, agentRuntime, presetId, targetSessionId, childModelPolicy: requested?.childModelPolicy }
  if (targetSessionId) {
    assertTodoTarget({ ...target, todoId: todo.id, workspaceId: workspace.id, expectedUpdatedAt: todo.updatedAt }, session, isAgentSessionActive(targetSessionId))
  }
  assertEnabledModelForChannel({ channelId, modelId, runtime: agentRuntime, purpose: 'Todo 执行' })
  if (target.childModelPolicy?.mode === 'fixed') {
    assertEnabledModelForChannel({ ...target.childModelPolicy.route, runtime: agentRuntime, purpose: 'Todo 子代理' })
  }
  return target
}

// 只接受与预留运行、代次、任务和会话均匹配的账本结果。
function executionSummary(value: unknown): string | undefined {
  if (typeof value !== 'string') return
  const summary = value.trim()
  return summary ? summary.slice(0, 2_000) : undefined
}

function recover(execution: TodoExecution): TodoExecutionResult | undefined {
  const run = findAgentRunForTrigger(execution.id)
  if (!run || !execution.runId || run.id !== execution.runId || run.triggerId !== execution.id || run.taskId !== `todo:${execution.todoId}`
    || !execution.sessionId || run.sessionRef !== execution.sessionId) return
  const summary = executionSummary((run as typeof run & { summary?: unknown }).summary)
  if (run.status === 'waiting') {
    setTodoExecutionWaiting(execution.id, true)
    return { status: 'blocked', error: '等你处理', summary, finishedAt: run.finishedAt ?? Date.now() }
  }
  if (run.status === 'running' || run.status === 'queued') {
    setTodoExecutionWaiting(execution.id, false)
    return
  }
  if (run.finishedAt === undefined) return
  setTodoExecutionWaiting(execution.id, false)
  if (run.status === 'completed') return { status: 'succeeded', summary, finishedAt: run.finishedAt }
  if (run.status === 'failed' || run.status === 'stopped') return {
    status: run.status === 'failed' ? 'failed' : 'interrupted', finishedAt: run.finishedAt, summary,
    error: run.failureReason ?? (run.status === 'failed' ? 'Agent 执行失败' : 'Agent 已停止'),
  }
}

export const desktopTodoExecution: Pick<TodoSchedulerOptions, 'prepare' | 'dispatch' | 'recover'> = {
  recover,
  prepare(todo, execution) {
    const target = resolveDesktopTodoTarget(todo, execution.target)
    if (target.targetSessionId) return target.targetSessionId
    const session = createAgentSession(`处理：${todo.title}`, target.channelId, execution.workspaceId,
      target.modelId, target.agentRuntime, false, target.presetId)
    if (target.childModelPolicy) updateAgentSessionMeta(session.id, { childModelPolicy: target.childModelPolicy })
    return session.id
  },
  async dispatch(todo, execution, prompt, takeTodoWrapUp) {
    let error: string | undefined
    let summary: string | undefined
    const requests = new Set<string>()
    const unsubscribe = agentEventBus.on((sessionId, payload) => {
      if (sessionId !== execution.sessionId || payload.kind !== 'profer_event') return
      const event = payload.event
      if (event.type === 'permission_request' || event.type === 'ask_user_request' || event.type === 'exit_plan_mode_request') {
        requests.add(event.request.requestId)
      } else if (event.type === 'permission_resolved' || event.type === 'ask_user_resolved' || event.type === 'exit_plan_mode_resolved') {
        requests.delete(event.requestId)
      } else return
      setTodoExecutionWaiting(execution.id, requests.size > 0)
    })
    try {
      const existing = findAgentRunForTrigger(execution.id)
      if (existing) {
        const result = recover(execution)
        return result ?? { status: 'interrupted', finishedAt: Date.now(), error: '已有运行记录但身份或终态不匹配，不自动重放' }
      }
      try {
        await runAgentRuntimeHeadless({
          sessionId: execution.sessionId, workspaceId: execution.workspaceId, userMessage: prompt,
          runId: execution.runId,
          channelId: execution.target.channelId, modelId: execution.target.modelId, agentRuntime: assertPiExecution(execution.target.agentRuntime, classifyAgentHistory(execution.target.agentRuntime)),
          initiator: 'todo', taskId: `todo:${todo.id}`, triggerId: execution.id,
          taskOrigin: { actor: { type: 'system', id: 'todo' } }, messageAuthor: { type: 'system', id: 'todo' },
        }, {
          takeTodoWrapUp,
          onError: reason => { error = reason },
          onComplete(messages: AgentMessage[] | undefined, fields?: HeadlessAgentCompletionOptions) {
            if (fields?.runId !== execution.runId) return
            const texts = (messages ?? []).filter((message: AgentMessage) => message.role === 'assistant' && typeof message.content === 'string')
              .map((message: AgentMessage) => message.content.trim()).filter(Boolean)
            summary = executionSummary(texts.at(-1))
          },
          onTitleUpdated() {},
        })
      } catch (cause) { error = String(cause) }
      const result = recover(execution)
      return result ? { ...result, summary: summary ?? result.summary } : { status: 'interrupted', finishedAt: Date.now(), error: error ?? '无法确认运行终态，不自动重放', summary }
    } catch (cause) {
      return { status: 'interrupted', finishedAt: Date.now(), error: error ?? String(cause), summary }
    } finally {
      unsubscribe()
    }
  },
}
