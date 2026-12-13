import * as React from 'react'
import { useAtomValue } from 'jotai'
import { ClipboardList, CircleAlert, Check, Clock3 } from 'lucide-react'
import { describeTurnResources, getAgentPresetCapabilityTool, type TurnResourcePolicy } from '@profer/shared'
import { liveMessagesAtomFamily, agentSessionStreamingStateAtomFamily } from '@/atoms/agent-atoms'
import { mergeMessagesByUuid } from '@/lib/agent-message-merge'
import { useAgentHistoryContext } from './agent-history-context'
import { collectWorkReceipt } from './work-policy-receipt'

export type SentWorkScope = { uuid: string; resources: TurnResourcePolicy }
export const SentWorkContext = React.createContext<SentWorkScope | null>(null)

export function WorkPolicyReceipt({ sessionId }: { sessionId: string }): React.ReactElement {
  const history = useAgentHistoryContext()
  const live = useAtomValue(liveMessagesAtomFamily(sessionId))
  const stream = useAtomValue(agentSessionStreamingStateAtomFamily(sessionId))
  const sent = React.useContext(SentWorkContext)
  const receipt = React.useMemo(() => collectWorkReceipt(mergeMessagesByUuid(history?.messages ?? [], live ?? [])), [history?.messages, live])
  if (!receipt) return <div className="flex flex-col items-center gap-3 py-10 text-sm text-muted-foreground">
    <ClipboardList className="size-6" />当前记录中暂无可验收的消息
  </div>
  const scope = sent && sent.uuid === receipt.uuid ? describeTurnResources(sent.resources) : ''
  const errors = receipt.calls.filter(call => call.status === '报错').length
  const missing = receipt.calls.filter(call => call.status === '无结果').length
  const status = stream?.running && receipt.status === '未记录终态' ? '会话运行中' : receipt.status
  return <section className="space-y-3 text-sm">
    <div className="flex items-center justify-between gap-2"><h4 className="font-medium">最近一次输入</h4><span className="text-xs text-muted-foreground">{status}</span></div>
    {scope && <p className="text-xs leading-5 text-muted-foreground">发送时选择：{scope}</p>}
    <div className="flex flex-wrap gap-x-4 gap-y-1 border-y border-border/60 py-3 text-xs tabular-nums">
      <span>工具调用 {receipt.calls.length}</span><span>已返回 {receipt.calls.length - errors - missing}</span>
      <span className={errors ? 'text-warning' : undefined}>报错 {errors}</span><span>无结果 {missing}</span>
    </div>
    <ol className="divide-y divide-border/50">{receipt.calls.map(call => {
      const label = getAgentPresetCapabilityTool(call.name)?.label ?? call.name
      const Icon = call.status === '已返回' ? Check : call.status === '报错' ? CircleAlert : Clock3
      return <li key={call.id} className="flex items-center gap-3 py-2 text-xs">
        <span className="min-w-0 flex-1 truncate" title={call.name}>{label}</span>
        <span className="flex shrink-0 items-center gap-1 text-muted-foreground"><Icon className="size-3.5" />{call.status}</span>
      </li>
    })}</ol>
  </section>
}
