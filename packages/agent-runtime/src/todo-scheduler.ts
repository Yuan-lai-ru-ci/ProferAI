import { assertPiExecution, buildTodoAgentPrompt, classifyAgentHistory, resolveTodoWrapUp, type Todo, type TodoExecution, type TodoExecutionResult } from '@profer/shared'

interface ExecutionStore {
  getTodo(id: string): Todo | undefined
  listTodoExecutions(status: 'pending' | 'running'): TodoExecution[]
  claimTodoExecution(id: string, now: number, runId: string): Todo | undefined
  bindTodoExecution(id: string, sessionId: string): void
  finishTodoExecution(id: string, result: TodoExecutionResult): void
}

export interface TodoSchedulerOptions {
  store: ExecutionStore
  prepare(todo: Todo, execution: TodoExecution): string
  dispatch(todo: Todo, execution: TodoExecution & { sessionId: string; runId: string }, prompt: string, takeTodoWrapUp: () => Promise<string | undefined>): Promise<TodoExecutionResult>
  recover(execution: TodoExecution): TodoExecutionResult | undefined
  ownsPlanning?(): boolean
  now?(): number
}

// 一分钟内视为正常调度延迟；休眠、离线导致的积压不能静默批量执行。
const GRACE_MS = 60_000
const RETRY_MS = 15_000
const formatTime = (at: number) => new Date(at).toLocaleString('zh-CN', { hour12: false })

/** 宿主各自提供会话、运行与账本；唯一的领取权来自 Planning 事务，而非内存计时器。 */
export function createTodoScheduler(options: TodoSchedulerOptions) {
  const { store, prepare, dispatch, recover, now = Date.now } = options
  let timer: ReturnType<typeof setTimeout> | undefined
  let started = false
  let checking = false
  const active = new Set<string>()
  const owns = () => started && (options.ownsPlanning?.() ?? true)

  function arm(delay?: number) {
    clearTimeout(timer)
    timer = undefined
    if (started && delay !== undefined) {
      timer = setTimeout(tick, Math.max(0, delay))
      timer.unref?.()
    }
  }

  function refresh() {
    if (!started || checking) return
    try {
      if (!owns()) return arm()
      const next = store.listTodoExecutions('pending')[0]
      // 限制单次等待，系统校时后重新基于墙钟判定，不把远期时间传给 32 位定时器。
      arm(next ? Math.min(next.startAt - now(), GRACE_MS) : undefined)
    } catch (error) {
      console.error('[Todo] 无法刷新执行安排', error)
      arm(RETRY_MS)
    }
  }

  function interrupted(error: unknown): TodoExecutionResult {
    return { status: 'interrupted', finishedAt: now(), error: `执行结果未确认：${String(error)}` }
  }

  function settle(id: string, result: TodoExecutionResult) {
    active.delete(id)
    if (!owns()) return
    try {
      store.finishTodoExecution(id, result)
    } catch (error) {
      console.error('[Todo] 写入执行结果失败，将从运行记录核对', error)
      arm(RETRY_MS)
    }
  }

  function launch(plan: TodoExecution, at: number) {
    const runId = crypto.randomUUID()
    const todo = store.claimTodoExecution(plan.id, at, runId)
    const execution = todo?.execution
    if (!todo || !execution) return
    if (at - execution.startAt > GRACE_MS) {
      store.finishTodoExecution(plan.id, { status: 'missed', finishedAt: at })
      return
    }
    let sessionId: string
    try {
      // Pi 单引擎：排期目标必须显式核实为 Pi。缺来源的旧记录、Claude 与未知值一律不新建、不派发。
      assertPiExecution(execution.target.agentRuntime, classifyAgentHistory(execution.target.agentRuntime))
      sessionId = prepare(todo, execution)
      store.bindTodoExecution(plan.id, sessionId)
    } catch (error) {
      store.finishTodoExecution(plan.id, { status: 'blocked', error: String(error), finishedAt: now() })
      return
    }
    active.add(plan.id)
    try {
      let prompt = buildTodoAgentPrompt(todo.id, 'pi', todo)
      const budget = resolveTodoWrapUp(at, todo.arrangement?.endAt, todo.dueAt)
      if (budget) prompt += `\n本次建议收尾时间为 ${formatTime(budget.at)}，以最新安排为准。到点不强制停止。`

      // 每次执行独占一个闭包，Provider 重试共用。只在原轮自然继续时检查，不发消息或启动计时任务。
      let taken = false
      const takeTodoWrapUp = async (): Promise<string | undefined> => {
        if (taken || !active.has(plan.id) || !owns()) return
        const current = store.getTodo(todo.id)
        const run = current?.execution
        if (!current || current.status !== 'open' || current.workspaceId !== execution.workspaceId
          || !run || run.id !== execution.id || run.runId !== runId || run.sessionId !== sessionId
          || run.status !== 'running' || run.waitingForUser) return
        const latest = resolveTodoWrapUp(at, current.arrangement?.endAt, current.dueAt)
        if (!latest || now() < latest.at) return
        // 同步读取并领取，避免同批工具完成时重复注入。系统上下文不拼接任务正文。
        taken = true
        const reason = latest.reason === 'due' ? '任务截止时间已到' : '本次预留时段已结束'
        return `规划中心自动提醒：${reason}（${formatTime(latest.at)}）。建议完成手头必要的检查后收尾，说明已完成和未完成的事项。如仍需继续，请简述原因。这是时间提醒，不是强制停止指令。`
      }
      void dispatch(todo, { ...execution, sessionId, runId }, prompt, takeTodoWrapUp).then(
        result => settle(plan.id, result),
        error => settle(plan.id, interrupted(error)),
      )
    } catch (error) {
      settle(plan.id, interrupted(error))
    }
  }

  function tick() {
    if (checking || !started) return
    checking = true
    let failed = false
    try {
      if (!owns()) return
      for (const previous of store.listTodoExecutions('running')) {
        if (!active.has(previous.id)) {
          store.finishTodoExecution(previous.id, recover(previous) ?? interrupted('上次运行已中断，不会自动重放'))
        }
      }
      const at = now()
      for (const plan of store.listTodoExecutions('pending')) {
        if (plan.startAt > at || !owns()) break
        launch(plan, at)
      }
    } catch (error) {
      failed = true
      console.error('[Todo] 检查执行安排失败', error)
    } finally {
      checking = false
      if (failed) arm(RETRY_MS)
      else refresh()
    }
  }

  return {
    start() { if (!started) { started = true; tick() } },
    refresh,
    tick,
    dispose() { started = false; arm() },
  }
}
