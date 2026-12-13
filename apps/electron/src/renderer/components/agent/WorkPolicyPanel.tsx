import * as React from 'react'
import { useAtomValue } from 'jotai'
import { Loader2, RefreshCw, Settings2, ShieldCheck } from 'lucide-react'
import { previewTurnPolicy, WORK_CONTRACT_LABELS, WORK_CONTRACT_KEYS, type TurnResourcePolicy, type WorkPolicySummary } from '@profer/shared'
import { Button } from '@profer/ui/primitives/button'
import { Switch } from '@profer/ui/primitives/switch'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@profer/ui/primitives/dialog'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@profer/ui/primitives/tabs'
import { agentSessionStreamingStateAtomFamily } from '@/atoms/agent-atoms'
import { getComposerWorkPolicy } from '@/domains/composer/composer-api'
import { WorkPolicyDetails } from './WorkPolicyDetails'
import { WorkPolicyReceipt } from './WorkPolicyReceipt'
import { ScrollRegion } from '@/components/ai-elements/scroll-region'

export interface TurnResourceControls {
  turnResources?: TurnResourcePolicy
  onTurnResourcesChange?: (update: (current: TurnResourcePolicy) => TurnResourcePolicy) => void
}

interface PanelProps extends TurnResourceControls {
  sessionId: string
  onClose: () => void
  onManage?: () => void
}

const effects = {
  skipMemoryReadOnce: '跳过长期记忆索引与检索，不清除已有对话',
  skipMemoryWriteOnce: '不开放追加工具，已有记忆保持不变',
  skipDelegationOnce: '关闭协作工具，不中断已派出的任务',
  skipAutomationOnce: '关闭定时任务工具，保留待办与日历',
  skipGoalOnce: '不提议新目标，不影响已有目标',
}
const tabs = [
  ['policy', '概览', '概览'], ['task', '任务范围', '任务'], ['tools', '工具明细', '工具'],
  ['details', 'Skill 与 MCP', '资源'], ['receipt', '验收', '验收'],
] as const

export function WorkPolicyPanel({ sessionId, onClose, onManage, turnResources = {}, onTurnResourcesChange }: PanelProps): React.ReactElement {
  const stream = useAtomValue(agentSessionStreamingStateAtomFamily(sessionId))
  const [refresh, setRefresh] = React.useState(0)
  const turn = React.useMemo(() => ({ sessionId }), [sessionId, stream?.runId, stream?.running, stream?.startedAt])
  const request = React.useMemo(() => ({ turn, refresh }), [turn, refresh])
  const [result, setResult] = React.useState<{ request: typeof request; policy: WorkPolicySummary | null | 'error' }>()
  React.useEffect(() => {
    let current = true
    void getComposerWorkPolicy(request.turn.sessionId).then(
      policy => { if (current) setResult({ request, policy }) },
      () => { if (current) setResult({ request, policy: 'error' }) },
    )
    return () => { current = false }
  }, [request])
  const loading = result?.request !== request
  const policy = result?.request.turn === turn ? result.policy : undefined
  const selectable = !!policy && policy !== 'error' && !!onTurnResourcesChange ? policy : undefined
  const [page, setPage] = React.useState('policy')
  const [filter, setFilter] = React.useState('')
  const effective = policy && policy !== 'error' ? previewTurnPolicy(policy, turnResources) : undefined
  const skills = !!selectable?.supportsTurnSkills && (selectable.skills?.length !== 0 || selectable.skipSkillsOnce || turnResources.skipSkillsOnce)
  const mcp = !!selectable?.supportsTurnUserMcp && (selectable.mcpServers?.length !== 0 || selectable.skipUserMcpOnce || turnResources.skipUserMcpOnce)
  const contract = !!selectable?.supportsWorkContract
  function toggle(key: keyof TurnResourcePolicy, enabled: boolean) {
    onTurnResourcesChange?.(current => {
      const next = { ...current }
      if (enabled) next[key] = true
      else delete next[key]
      return next
    })
  }
  return <Dialog open onOpenChange={open => { if (!open) onClose() }}>
    <DialogContent className="flex h-[min(590px,calc(100dvh-1rem))] w-[calc(100vw-1rem)] max-w-[640px] flex-col gap-4 p-0 sm:w-[calc(100vw-2rem)] [@media(max-height:480px)]:gap-1" aria-busy={loading}>
      <div className="flex shrink-0 items-center justify-between border-b border-border/60 py-3 pl-5 pr-14 sm:pl-6">
        <DialogTitle className="flex items-center gap-2 text-sm"><ShieldCheck className="size-4" />工作策略</DialogTitle>
        <Button size="icon-sm" variant="ghost" disabled={loading} onClick={() => setRefresh(n => n + 1)} aria-label="刷新工作策略" title="刷新工作策略"><RefreshCw className={loading ? 'animate-spin' : undefined} /></Button>
      </div>
      {effective ? <>
        <Tabs value={page} onValueChange={value => { setFilter(''); setPage(value) }} className="flex min-h-0 flex-1 flex-col gap-3 px-4 sm:px-6">
          <TabsList className="grid w-full shrink-0 grid-cols-5">
            {tabs.map(([id, title, short]) => <TabsTrigger key={id} value={id} title={title} aria-label={title} className="min-w-0 whitespace-nowrap px-1 text-xs sm:text-sm">
              <span className="sm:hidden">{short}</span><span className="hidden sm:inline">{title}</span>
            </TabsTrigger>)}
          </TabsList>
          <TabsContent value={page} key={page} className="mt-0 flex min-h-0 flex-1 flex-col">
            {page === 'task' ? <ScrollRegion className="min-h-0 flex-1 overflow-y-auto">
              <div className="flex items-center justify-between gap-2 py-2 text-xs font-medium">
                <span>下次直发关闭</span><span className="text-muted-foreground">{effective.phase === 'running' ? '不改变本轮' : '仅一次'}</span>
              </div>
              {contract ? WORK_CONTRACT_KEYS.map(key => <label key={key} className="flex cursor-pointer items-center justify-between gap-3 border-t border-border/50 py-2">
                <span className="min-w-0 text-sm">{WORK_CONTRACT_LABELS[key]}
                  <span className="mt-0.5 block text-xs leading-5 text-muted-foreground">{effects[key]}</span>
                </span>
                <Switch aria-label={`下次直发关闭${WORK_CONTRACT_LABELS[key]}`} checked={!!turnResources[key]} onCheckedChange={value => toggle(key, value)} disabled={loading} />
              </label>) : <p className="py-4 text-sm text-muted-foreground">当前 Core 不支持任务范围限制。</p>}
            </ScrollRegion> : page === 'receipt' ? <ScrollRegion className="min-h-0 flex-1 overflow-y-auto"><WorkPolicyReceipt sessionId={sessionId} /></ScrollRegion>
              : <WorkPolicyDetails policy={effective} page={page} filter={filter} navigate={(target, query = '') => { setFilter(query); setPage(target) }} />}
          </TabsContent>
        </Tabs>
        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border/60 px-3 py-3 text-xs sm:px-6 [@media(max-height:480px)]:py-1">
          <DialogDescription className="sr-only">仅显示策略范围</DialogDescription>
          <div className="flex min-w-0 shrink items-center gap-2 whitespace-nowrap sm:gap-4" role="group" aria-label="下次直发跳过">
            <span className="hidden text-muted-foreground sm:inline" title="仅影响下一条手动直发">下次跳过</span>
            {skills && <label className="flex h-8 cursor-pointer items-center gap-1.5"><Switch aria-label="下次直发不加载 Skill" checked={!!turnResources.skipSkillsOnce} onCheckedChange={value => toggle('skipSkillsOnce', value)} disabled={loading} />Skill</label>}
            {mcp && <label title="仅跳过用户 MCP，内置工具不受影响" className="flex h-8 cursor-pointer items-center gap-1.5"><Switch aria-label="下次直发不加载用户 MCP" checked={!!turnResources.skipUserMcpOnce} onCheckedChange={value => toggle('skipUserMcpOnce', value)} disabled={loading} />用户 MCP</label>}
          </div>
          {onManage && <Button className="shrink-0 max-sm:size-8 max-sm:p-0" size="sm" variant="outline" aria-label="管理预设" title="管理预设" onClick={() => { onClose(); onManage() }}><Settings2 /><span className="hidden sm:inline">管理预设</span></Button>}
        </div>
      </> : <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center text-sm text-muted-foreground">{policy === 'error' ? <p role="alert">无法读取工作策略，请检查会话与 Core 连接。</p> : <p role="status">{policy === null ? '本轮策略尚未就绪，请稍后刷新。' : '正在读取工作策略…'}</p>}{loading ? <Loader2 className="size-4 animate-spin" /> : <Button variant="outline" size="sm" onClick={() => setRefresh(n => n + 1)}>重新读取</Button>}</div>}
    </DialogContent>
  </Dialog>
}
