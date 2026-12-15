import * as React from 'react'
import { Button } from '@profer/ui/primitives/button'
import type { AgentRuntime, Channel, ExecutionModelRoute } from '@profer/shared'
import { modelChoices } from '@/domains/execution-preferences/model-choices'

interface Props {
  original?: ExecutionModelRoute
  preferred?: ExecutionModelRoute
  channels?: Channel[]
  runtime: AgentRuntime
  scope: 'todo' | 'automation'
  disabled?: boolean
  onChoose: (route: ExecutionModelRoute) => void
}

/** 仅在失效的配置旁询问，保留原选择，用户可忽略或使用完整的模型选择器。 */
export function ModelRecovery({ original, preferred, channels, runtime, scope, disabled, onChoose }: Props) {
  const choices = modelChoices(channels, runtime, original, preferred)
  if (!choices) return null
  const todo = scope === 'todo'
  return <div role="alert" className="min-w-0 space-y-2 rounded-lg bg-muted/60 p-3 text-xs leading-relaxed">
    <p className="break-words">{original ? `模型 ${original.channelId} / ${original.modelId} 不可用。` : '未配置默认模型。'}
      {todo ? '要为这次执行换一个模型吗？不会修改默认偏好。' : '要为此任务改用固定模型吗？选择后将用于后续执行，不修改默认偏好。'}</p>
    {choices.length > 0 && <div className="flex flex-wrap gap-2">{choices.map(({ route, label }) => (
      <Button key={JSON.stringify(route)} type="button" size="sm" variant="outline" disabled={disabled}
        className="max-w-full" title={label} onClick={() => onChoose(route)}>
        <span className="truncate">{todo ? '本次使用' : '固定为'} {label}</span>
      </Button>
    ))}</div>}
    <p className="text-muted-foreground">{todo ? '也可以手动选择主模型，或暂不执行。' : '也可以恢复原模型，或手动选择固定模型。'}</p>
  </div>
}
