/**
 * 模型主动提议建立 Goal 的工具（对齐 Claude Code 的 ProposeGoal）。
 *
 * 与 `update_goal` 的区别：
 * - `update_goal` 只在 Goal 轮次内部存在，用来汇报本轮结果；
 * - `propose_goal` 在一轮普通对话里存在，用来建议「这件事值得开一个 Goal」。
 *
 * 工具不阻塞当前轮：登记提议后立刻返回，模型继续把手上的活做完；
 * 用户批准后由 GoalSessionService 接管后续轮次。
 */

import type { AgentGoalContract, GoalProposal } from '@profer/shared'
import type { GoalProposalPolicy } from './goal-proposal-service'

export interface GoalProposalToolsContext {
  sessionId: string
  /** 当前策略；disabled 时不注入工具。 */
  policy: GoalProposalPolicy
  /** 当前会话是否已经有 Goal；有 Goal 时不需要再提议。 */
  hasActiveGoal: boolean
  /** 计划模式下不提议（此时用户还没确认要做）。 */
  planMode: boolean
  /** 登记成功后通知渲染层（auto 策略下直接创建 Goal 时由调用方处理）。 */
  onPropose: (proposal: GoalProposal, contract?: AgentGoalContract) => void
}

/** 是否应该给这轮对话注入 propose_goal。 */
export function shouldInjectGoalProposalTool(ctx: Pick<GoalProposalToolsContext, 'policy' | 'hasActiveGoal' | 'planMode'>): boolean {
  return ctx.policy !== 'disabled' && !ctx.hasActiveGoal && !ctx.planMode
}
