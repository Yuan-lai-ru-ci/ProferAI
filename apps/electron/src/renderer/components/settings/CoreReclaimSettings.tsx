import * as React from 'react'
import { useAtomValue } from 'jotai'
import { Button } from '@profer/ui/primitives/button'
import { coreTargetsAtom } from '@/atoms/core-target-atoms'
import { SettingsRow, SettingsSection } from './primitives'

export interface CoreGcPreview { complete: boolean; blockers: string[]; revision: string; eligibleCount: number; eligibleBytes: number }
export interface CoreGcPurge { freedBytes: number; deletedCount: number; errors: string[] }
interface Scope { targetId: string; generation: number }
interface Api {
  previewCoreGc(scope: Scope): Promise<CoreGcPreview>
  prepareCoreGc(scope: Scope): Promise<{ admissions: number; draftPins: number }>
  purgeCoreGc(revision: string, confirmation: 'permanent', scope: Scope): Promise<CoreGcPurge>
}

export function CoreReclaimSettings(): React.ReactElement | null {
  const state = useAtomValue(coreTargetsAtom)
  const target = state.targets.find(item => item.id === state.currentId)
  const api = window.electronAPI as unknown as Partial<Api>
  if (!target?.capabilities?.includes('domain.storageGcPreview.v1') || !api.previewCoreGc || !api.prepareCoreGc || !api.purgeCoreGc) return null
  return <TargetReclaimSettings key={`${state.currentId}:${state.generation}`} api={api as Api} scope={{ targetId: state.currentId, generation: state.generation }} />
}

function TargetReclaimSettings({ api, scope }: { api: Api; scope: Scope }): React.ReactElement {
  const [plan, setPlan] = React.useState<CoreGcPreview | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [confirmed, confirm] = React.useState(false)
  const [status, setStatus] = React.useState('')
  const running = React.useRef(false)
  async function run(action: 'preview' | 'prepare' | 'purge') {
    if (running.current || (action === 'purge' && (!plan?.complete || !plan.eligibleCount || !confirmed))) return
    running.current = true; setBusy(true); confirm(false); setStatus('')
    try {
      if (action === 'prepare') {
        const result = await api.prepareCoreGc(scope)
        setStatus(`已退役 ${result.admissions} 条终态准入和 ${result.draftPins} 条上传 pin；未删除文件。`)
      } else if (action === 'purge' && plan) {
        const result = await api.purgeCoreGc(plan.revision, 'permanent', scope)
        setStatus(`已删除 ${result.deletedCount} 个文件（逻辑大小 ${result.freedBytes.toLocaleString()} 字节）。${result.errors.length ? `${result.errors.length} 个文件处理失败。` : ''}`)
      }
      setPlan(await api.previewCoreGc(scope))
    } catch (error) {
      setPlan(null)
      setStatus(error instanceof Error ? error.message : '无法确认 Core 回收结果，请重新预览。')
    } finally { running.current = false; setBusy(false) }
  }
  return <SettingsSection title="Core 安全回收" description="仅回收已确认删除、且无存活引用的 Chat 数据。">
    <SettingsRow label="已删除数据" description={plan ? (plan.complete ? `${plan.eligibleCount} 个文件，${plan.eligibleBytes.toLocaleString()} 字节` : '引用清单不完整，不会删除文件。') : '先预览所属 Core 的引用和删除意图。'}>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" size="sm" disabled={busy} onClick={() => void run('preview')}>预览</Button>
        <Button variant="outline" size="sm" disabled={busy || !plan?.complete} onClick={() => void run('prepare')}>退役已删除 Chat 的准入与上传 pin</Button>
        <Button variant="destructive" size="sm" disabled={busy || !plan?.complete || !plan.eligibleCount} onClick={() => confirm(true)}>永久回收</Button>
      </div>
    </SettingsRow>
    {confirmed && <div role="alert" className="space-y-2 text-sm">
      <p>永久删除预览中的 {plan?.eligibleCount} 个文件？不会创建备份；Core 会重新核对本次预览的版本。</p>
      <div className="flex gap-2"><Button variant="outline" size="sm" onClick={() => confirm(false)}>取消</Button><Button variant="destructive" size="sm" onClick={() => void run('purge')}>确认永久删除</Button></div>
    </div>}
    {plan && !plan.complete && <details className="text-sm"><summary>查看阻塞原因（{plan.blockers.length} 项）</summary><ul>{plan.blockers.slice(0, 20).map((item, index) => <li key={`${index}:${item}`}>{item}</li>)}</ul></details>}
    {status && <p role="status" className="text-sm text-muted-foreground">{status}</p>}
  </SettingsSection>
}
