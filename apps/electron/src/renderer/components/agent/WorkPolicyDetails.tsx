import * as React from 'react'
import { ArrowRight, BookOpen, Brain, ChevronRight, CircleMinus, Filter, Network, Plug, Search, ShieldCheck, Wrench } from 'lucide-react'
import { describeTurnResources, PROFER_PERMISSION_MODE_CONFIG, type WorkPolicyGroup, type WorkPolicyRestriction, type WorkPolicySummary } from '@profer/shared'
import { Button } from '@profer/ui/primitives/button'
import { Input } from '@profer/ui/primitives/input'

import { ScrollRegion } from '@/components/ai-elements/scroll-region'
import { cn } from '@/lib/utils'

const SOURCE = { builtin: '内置', global: '全局', workspace: '工作区' }
const REASON: Record<WorkPolicyRestriction, string> = {
  'preset-group': '预设关闭了整组', 'preset-tool': '预设单独关闭', runtime: '运行环境不支持',
  dependency: '未满足皮肤制作技能与预设条件', session: '当前会话有限制', task: '本次任务范围限制',
}
const DELEGATION = { preset: '预设关闭了委派', runtime: '运行环境不支持', tools: '单个与批量委派均已关闭', session: '当前会话限制了委派', task: '本次任务范围限制了委派' }

function scopeText(names: readonly string[] | null): string {
  return names === null ? '不额外限制' : names.length ? `仅 ${names.length} 项` : '全部关闭'
}

function Scope({ title, names, status }: { title: string; names: readonly string[] | null; status: string }): React.ReactElement {
  const [query, setQuery] = React.useState('')
  const items = names?.filter(name => name.toLowerCase().includes(query.trim().toLowerCase()))
  return <section className="space-y-2">
    <div className="flex items-center justify-between gap-3">
      <h4 className="flex items-center gap-2 text-sm font-medium">{title === 'Skill' ? <BookOpen className="size-4" /> : <Plug className="size-4" />}{title}</h4>
      <span className="text-xs text-muted-foreground">{status}</span>
    </div>
    {names?.length ? <>
      {names.length > 8 && <Input type="search" aria-label={`筛选${title}`} className="h-8 text-xs" placeholder={`按名称筛选 ${title}`} value={query} onChange={e => setQuery(e.target.value)} />}
      <div className="flex flex-wrap gap-1.5">{items?.map(name => <span key={name} title={name} className="min-w-0 max-w-full truncate rounded-md bg-muted px-2 py-1 font-mono text-xs">{name}</span>)}
        {!items?.length && <p className="text-xs text-muted-foreground">没有匹配项</p>}
      </div>
    </> : <p className="text-xs leading-5 text-muted-foreground">{names === null ? '沿用工作区的启用范围。' : `此策略不加载任何${title === 'Skill' ? '技能' : '用户 MCP 服务'}。`}</p>}
  </section>
}

function GroupRow({ group, expanded }: { group: WorkPolicyGroup; expanded: boolean }): React.ReactElement {
  const count = group.tools.filter(tool => tool.reason).length
  const all = count === group.tools.length
  return <details className="group border-b border-border/50 last:border-0" open={expanded}>
    <summary className="flex cursor-pointer list-none items-center gap-2 whitespace-nowrap rounded-md px-2 py-3 text-[13px] hover:bg-accent/60 focus-visible:outline-focus [&::-webkit-details-marker]:hidden">
      <ChevronRight className="size-3.5 shrink-0 text-muted-foreground transition-transform group-open:rotate-90" />
      <span className="truncate font-medium" title={group.label}>{group.label}</span>
      <span className="text-xs tabular-nums text-muted-foreground">{group.tools.length}</span>
      <span className={cn('ml-auto text-xs', !count ? 'text-muted-foreground' : 'font-medium')}>{!count ? '未限制' : all ? '全部受限' : `${count} 项受限`}</span>
    </summary>
    <ul className="mb-2 rounded-lg bg-muted/50 px-3 py-1">
      {group.tools.map(tool => <li key={tool.name} className="flex items-center justify-between gap-3 border-b border-border/40 py-2 text-xs last:border-0">
        <div className="min-w-0 [overflow-wrap:anywhere]">{tool.label}{tool.label !== tool.name && <div className="mt-0.5 font-mono text-[11px] text-muted-foreground">{tool.name}</div>}</div>
        <span className={cn('flex max-w-[48%] items-center gap-1.5 text-right', !tool.reason && 'text-muted-foreground')}>{tool.reason && <CircleMinus className="size-3.5 shrink-0 text-warning" />}{tool.reason ? REASON[tool.reason] : '未限制'}</span>
      </li>)}
    </ul>
  </details>
}

function ToolCatalog({ groups, initialRestricted, initialQuery }: { groups: WorkPolicyGroup[]; initialRestricted: boolean; initialQuery: string }): React.ReactElement {
  const [query, setQuery] = React.useState(initialQuery)
  const [restricted, setRestricted] = React.useState(initialRestricted)
  const keyword = query.trim().toLowerCase()
  const matching = groups.filter(group => (!restricted || group.tools.some(tool => tool.reason)) &&
    (group.label.toLowerCase().includes(keyword) || group.tools.some(tool => `${tool.label} ${tool.name}`.toLowerCase().includes(keyword))))
  return <div className="flex min-h-0 flex-1 flex-col gap-2">
    <div className="flex items-center gap-2">
      <div className="relative min-w-0 flex-1"><Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground" />
        <Input type="search" value={query} onChange={e => setQuery(e.target.value)} aria-label="搜索工具" placeholder="搜索工具组、操作或工具名" className="pl-8 text-sm" />
      </div>
      <Button size="sm" className="shrink-0" variant={restricted ? 'secondary' : 'ghost'} aria-pressed={restricted} onClick={() => setRestricted(!restricted)}><Filter />受限组</Button>
    </div>
    <ScrollRegion className="min-h-0 flex-1 overflow-y-auto" key={`${restricted}-${keyword}`}>
      {matching.map(group => <GroupRow key={group.id} group={group} expanded={!!keyword || matching.length === 1} />)}
      {!matching.length && <div className="py-10 text-center text-sm text-muted-foreground">{keyword ? '没有匹配的工具组' : '没有受限的工具组'}<div><Button variant="link" size="sm" onClick={() => { setRestricted(false); setQuery('') }}>查看全部工具</Button></div></div>}
    </ScrollRegion>
  </div>
}

function MemoryScope({ group, onSelect }: { group: WorkPolicyGroup; onSelect: () => void }): React.ReactElement {
  const scopes = [
    { label: '工作区检索', names: ['search_memory'] },
    { label: '全局查阅', names: ['search_global_memory', 'read_global_memory'] },
    { label: '全局追加', names: ['append_global_memory'] },
  ]
  const blockedCount = group.tools.filter(tool => tool.reason).length
  const compact = !blockedCount ? '未限制' : blockedCount === group.tools.length ? '全部关闭' : `${blockedCount} 项受限`
  return <Button variant="ghost" className="h-10 w-full justify-start px-2 text-[13px]" onClick={onSelect}>
    <Brain className="text-muted-foreground" />
    <span className="shrink-0">记忆工具</span>
    <span className="ml-auto text-xs font-normal text-muted-foreground sm:hidden">{compact}</span>
    <span className="ml-auto hidden items-center gap-3 text-xs font-normal sm:flex">
      {scopes.map(({ label, names }) => {
        const tools = group.tools.filter(tool => names.includes(tool.name))
        const blocked = tools.filter(tool => tool.reason).length
        const status = tools.length !== names.length ? '未知' : !blocked ? '未限制' : blocked === tools.length ? '已关闭' : '部分受限'
        return <span key={label} className={cn('inline-flex items-center gap-1', !blocked && 'text-muted-foreground')}>
          {blocked > 0 && <CircleMinus className="text-warning" />}{`${label}：${status}`}
        </span>
      })}
    </span>
    <ChevronRight className="text-muted-foreground" />
  </Button>
}

interface DetailsProps {
  policy: WorkPolicySummary
  page?: string
  filter?: string
  navigate?: (page: string, query?: string) => void
}

export function WorkPolicyDetails({ policy, page = 'policy', filter = '', navigate }: DetailsProps): React.ReactElement {
  const memory = policy.groups?.find(group => group.id === 'memory')
  const running = policy.phase === 'running'
  const skipped = running ? '本轮跳过' : '下次直发跳过'
  const skillStatus = policy.skipSkillsOnce ? skipped : scopeText(policy.skills)
  const mcpStatus = policy.skipUserMcpOnce ? skipped : scopeText(policy.mcpServers)
  const legacy = <p className="py-3 text-xs text-muted-foreground">当前版本仅提供禁用摘要</p>
  if (page === 'tools') return policy.groups
    ? <ToolCatalog groups={policy.groups} initialRestricted={!!filter && filter !== memory?.label} initialQuery={filter} /> : legacy
  if (page === 'details') return <ScrollRegion className="min-h-0 flex-1 space-y-5 overflow-y-auto pb-3">
    <Scope title="Skill" names={policy.skills} status={skillStatus} />
    <Scope title="用户 MCP" names={policy.mcpServers} status={mcpStatus} />
    {policy.groups?.some(group => group.id === 'mcp' && group.tools.some(tool => tool.reason)) &&
      <p className="text-xs text-muted-foreground">连接管理受限，用户 MCP 允许名单单独生效。</p>}
  </ScrollRegion>
  const defaultMode = policy.defaultMode !== policy.permissionMode ? policy.defaultMode : undefined
  const disabled = [...policy.disabledGroups, ...policy.disabledTools]
  const summary = [policy.disabledGroups.length && `${policy.disabledGroups.length} 个工具组`, policy.disabledTools.length && `${policy.disabledTools.length} 个单项`].filter(Boolean).join('、')
  const scope = describeTurnResources(policy)
  return <ScrollRegion className="min-h-0 flex-1 space-y-3 overflow-y-auto pb-2">
    <div className="flex items-center justify-between gap-3">
      <div className="min-w-0"><h3 className="truncate text-lg font-semibold" title={policy.presetName}>{policy.presetName}</h3><p className="text-xs text-muted-foreground">{SOURCE[policy.source]}预设</p></div>
      <span className="flex shrink-0 items-center gap-1.5 rounded-full bg-muted px-2.5 py-1 text-xs font-medium"><span className={cn('size-1.5 rounded-full', running ? 'bg-success' : 'bg-info')} />{running ? '本轮生效' : '下轮预览'}</span>
    </div>
    {scope && <p className="text-xs leading-5 text-muted-foreground">{running ? '本轮' : '下次直发'}{scope}</p>}
    <div className="grid grid-cols-2 divide-x divide-border/60 border-b border-border/60 pb-3">
      <div className="pr-2"><div className="flex items-center gap-1.5 text-xs text-muted-foreground"><ShieldCheck className="size-3.5" />审批方式</div>
        <p className="mt-1 text-sm font-medium">{PROFER_PERMISSION_MODE_CONFIG[policy.permissionMode].label}</p>{defaultMode && <p className="mt-1 text-xs text-muted-foreground">预设默认：{PROFER_PERMISSION_MODE_CONFIG[defaultMode].label}</p>}</div>
      <div className="pl-4"><div className="flex items-center gap-1.5 text-xs text-muted-foreground"><Network className="size-3.5" />子任务委派</div>
        <p className="mt-1 text-sm font-medium">{policy.canDelegate ? '策略允许' : '已关闭'}</p>{policy.delegationReason && <p className="mt-1 text-xs text-muted-foreground">{DELEGATION[policy.delegationReason]}</p>}</div>
    </div>
    <div className="flex items-center justify-between gap-2"><h4 className="text-sm font-medium">{summary ? `${summary}受限` : '未禁用工具组或单项'}</h4>
      {policy.groups && <Button size="sm" variant="ghost" className="shrink-0 px-1" onClick={() => navigate?.('tools')}>查看工具<ArrowRight /></Button>}
    </div>
    {disabled.length > 0 && <div className="flex flex-wrap gap-1.5">{disabled.map((name, i) => <Button key={`${i}-${name}`} size="sm" variant="ghost" className="h-6 min-w-0 max-w-full rounded-md bg-muted px-2 font-normal" title={name} disabled={!policy.groups} onClick={() => navigate?.('tools', name)}><span className="truncate">{name}</span></Button>)}</div>}
    {!policy.groups && legacy}
    <div className="divide-y divide-border/50 border-t border-border/50">
      {memory && <MemoryScope group={memory} onSelect={() => navigate?.('tools', memory.label)} />}
      {([['Skill', skillStatus, BookOpen, policy.skills], ['用户 MCP', mcpStatus, Plug, policy.mcpServers]] as const).map(([label, status, Icon, names]) =>
        <Button key={label} variant="ghost" className="h-10 w-full justify-start px-2 text-[13px]" onClick={() => navigate?.('details')}>
          <Icon className="text-muted-foreground" />{label}<span className="ml-auto min-w-0 truncate text-xs font-normal text-muted-foreground" title={names?.join('、')}>{status}</span><ChevronRight className="text-muted-foreground" />
        </Button>)}
    </div>
  </ScrollRegion>
}
