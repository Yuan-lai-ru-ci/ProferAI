/**
 * Shared utility functions for profer
 */

export { shouldNotifyAutomationTarget, extractAssistantText, buildAutomationFeishuCard } from './automation-notification-format'
export type { AutomationNotificationCardPayload } from './automation-notification-format'
export function noop(): void {
  // no-op
}

export { isGoalTransitionAllowed, getGoalActions, normalizeGoalReason, isGoalResumableByMessage, createGoalLifecycleEvent, applyGoalTransition, capGoalLifecycle, GOAL_LIFECYCLE_LIMIT, GOAL_STATUSES, GOAL_REASON_CODES, GOAL_REASON_LABELS } from './goal-lifecycle'
export { resolvePiThinkingLevel, resolveGlobalThinkingLevel } from './agent-thinking-level'
export type { ThinkingLevelSettings } from './agent-thinking-level'
export { parseCompactCommand, compactProviderFields } from './compact-command'
export type { CompactCommand } from './compact-command'
export { buildAgentSessionUiProjection } from './agent-session-ui-projection'
export { parseAgentSessionUiAction, buildAgentSessionUiUpdates } from './agent-session-ui-action'
export type { AgentSessionUiAction } from './agent-session-ui-action'
export { buildArchiveToggleUpdates, shouldClearSessionUnreadOnRunStart, shouldMarkSessionUnreadOnCompletion } from './agent-unread-policy'
export type { AgentUnreadPolicyMode, AgentCompletionUnreadInput, ArchiveToggleUpdates } from './agent-unread-policy'
export { diffCapabilities } from './capabilities-diff'
export { type AgentHistoryIdentity, classifyAgentHistory, assertPiExecution, AgentExecutionRejectedError, canSelectAgentSessionRuntime, AGENT_SESSION_RUNTIME_LOCKED_MESSAGE, AgentSessionRuntimeMismatchError, AgentRunAlreadyActiveError, resolveAgentRuntimeChannelConflict, runtimeDisplayName } from './agent-session-runtime'
export type { CapabilityChange } from './capabilities-diff'
export { parseGoalCommand, parseGoalContractInput, parseGoalLimitsInput, applyGoalLimitsPatch, isValidGoalLimits, getGoalBudgetDimensions, getGoalBudgetExhaustedReasons, stripGoalResultBlocks, GOAL_UPDATE_TOOL_NAME, GOAL_PROPOSE_TOOL_NAME, isGoalIterationMessage, isGoalUpdateToolName, isGoalProposalToolName } from './goal-contract'
export type { GoalLimitsInput, AgentGoalLimitsPatch, GoalBudgetDimension } from './goal-contract'
export {
  DEFAULT_CONTEXT_WINDOW,
  ONE_MILLION_CONTEXT_WINDOW,
  CODEX_GPT_CONTEXT_WINDOW,
  CODEX_GPT_54_MINI_CONTEXT_WINDOW,
  supports1MContext,
  supportsVerified1MContext,
  isNextGeneration1MContextModel,
  inferContextWindow,
  normalizeContextModelId,
  isDeepSeekV4Model,
  resolveAgentSdkModelId,
  strip1MContextSuffix,
  resolveOneMillionContextDecision,
  resolveAgentSdk1MSelection,
  inferAgentSdkContextWindow,
  resolveContextWindowFromModelUsage,
} from './context-window'
export type { OneMillionContextSource, OneMillionContextDecision, AgentSdk1MSelection } from './context-window'
export { parseVersionSegments, isVersionAtLeast, extractVersionAfterPrefix } from './model-version'
export { calculateContextUsageRatio, normalizeAgentContextBreakdown } from './context-usage'
export { appendAgentTaskPrompt, prependPiCompactionTaskGuidance } from './task-prompt-guidance'
export { readMessageProvenance, getMessageAuthor, projectMessageProvenance } from './message-provenance'
export {
  THINKING_SIGNATURE_ERROR_CODE,
  THINKING_SIGNATURE_ERROR_TITLE,
  THINKING_SIGNATURE_ERROR_MESSAGE,
  isThinkingSignatureError,
  formatThinkingSignatureError,
  normalizeThinkingSignatureError,
} from './thinking-signature-error'
export { isInternalChipPath } from './file-change-path'
export { normalizePathForCompare } from './normalize-path'
export {
  DEFAULT_IMAGE_ATTACHMENT_PROMPT,
  resolveAgentAttachmentPrompt,
  isImageAttachmentMediaType,
} from './agent-image-attachment'
export type { AgentAttachmentKind } from './agent-image-attachment'
export { supportsProviderPlanQuota } from './channel-plan-quota'
export { promoteMru, removeMruId, selectMruFallbackId } from './tab-mru'
// Pi 自动压缩阈值（80% 占用触发）
export {
  PI_AUTO_COMPACTION_THRESHOLD_RATIO,
  calculatePiAutoCompactionReserveTokens,
  calculatePiAutoCompactionThresholdTokens,
} from './pi-compaction'
// 定时任务触发时间展开（日历视图展示用，多值调度适配）
export {
  getAutomationOccurrencesByDay,
  AUTOMATION_OCCURRENCE_SAMPLES_PER_DAY,
} from './automation-schedule'
export type {
  AutomationScheduleFields,
  AutomationOccurrenceDay,
} from './automation-schedule'
// 会话交接文档撰写 Prompt（桌面旧链与 Core 共用）
export { HANDOFF_DOCUMENT_PROMPT } from './session-handoff-prompt'
// PPT 交付：能力门禁、逐页视觉计划与交付审计（桌面与 Core 共用的唯一判定）
export { evaluatePptCapability } from './ppt-capability'
export type { PptCapabilityDecision, EvaluatePptCapabilityInput, EvaluatePptCapabilityResult } from './ppt-capability'
export { planPptVisuals, auditPptDelivery, assertPptDeliveryAccepted } from './ppt-delivery'
export type { PptHeroVisual, PptVisualPlanSlide, PptVisualPlan, PptDeliveryAuditSlide, PptDeliveryAudit, PptEntrySource } from './ppt-delivery'
// Agent 图片输出工具契约（桌面与 Core 共用）
export {
  SEND_LOCAL_IMAGE_TOOL_NAME,
  GENERATE_IMAGE_TOOL_NAME,
  AGENT_IMAGE_OUTPUT_TEXT_RULE,
  AGENT_CONTEXT_IMAGE_TEXT_RULE,
  SEND_LOCAL_IMAGE_TOOL_DESCRIPTION,
  formatSendLocalImageToolResultText,
} from './agent-image-output'
// 会话内可视化工具契约（桌面与 Core 共用）
export { PRESENT_VISUALIZATION_DESCRIPTION, INSPECT_VISUALIZATION_DESCRIPTION } from './visualization-contract'
