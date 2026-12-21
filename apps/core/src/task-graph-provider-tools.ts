import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { loadPiTaskGraphTools } from '@profer/agent-provider-pi/task-graph-tools'
import type { CoreTaskGraphContext, CoreTaskGraphService } from './task-graph-service'

/** Pi 装配时屏蔽内存/SDK原生任务工具，所有任务归属Core图。 */
export const CORE_TASK_GRAPH_REPLACED_TOOL_NAMES = ['TaskCreate', 'TaskUpdate', 'TaskGet', 'TaskList'] as const
function signalFor(context: CoreTaskGraphContext, signal?: AbortSignal): AbortSignal {
  return signal ? AbortSignal.any([context.signal, signal]) : context.signal
}
/** Pi adapter 已统一调用 prepared.canUseTool；此处不重复询问。 */
export async function loadCorePiTaskGraphTools(service: CoreTaskGraphService, context: CoreTaskGraphContext): Promise<ToolDefinition[]> {
  return loadPiTaskGraphTools({ disabledTools: context.disabledTools ? [...context.disabledTools] : undefined,
    execute: (name, input, signal, operationId) => service.execute({ ...context, signal: signalFor(context, signal) }, name, input, operationId) })
}
