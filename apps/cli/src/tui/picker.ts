import { CURSOR_MARKER, fuzzyFilter, Input, matchesKey, truncateToWidth, visibleWidth } from '@earendil-works/pi-tui'
import type { TerminalHost, TerminalChange } from '@profer/agent-host'
import type { AgentSessionMeta } from '@profer/shared'
import { badge, fgStyle, keycap, paint, relativeTime, rule, surfaceLine, type Palette } from './palette'
import { amber, bar, bold, mint, muted, plain, quiet } from './view'

interface Hooks {
  readOnly?: boolean
  embedded?: boolean
  current(): AgentSessionMeta
  load(session: AgentSessionMeta): Promise<void>
  insert(text: string): void
  note(text: string): void
  render(): void
}
type Row = {
  label: string
  /** 用于搜索匹配的完整文本（保留完整 UUID、工作区名与时间戳）。 */
  detail?: string
  /** 视觉展示用的精简副标题（不刷屏长 UUID）。 */
  displayDetail?: string
  /** 右侧辅助信息（如相对时间）。 */
  meta?: string
  icon?: string
  active?: boolean
  danger?: boolean
  select(): Promise<void> | void
}
const clean = (s: string) => plain(s).replaceAll('\n', ' ')

/** 可浏览的历史范围：当前工作区优先，同一宿主的其他工作区也要能被搜到。 */
export type SessionScope = 'mine' | 'all'

/** 只按宿主给出的摘要筛选：归档与草稿都不进列表。 */
export function scopedSessions(all: readonly AgentSessionMeta[], scope: SessionScope, workspaceId?: string) {
  return all.filter(s => !s.draft && !s.archived && (scope === 'all' || !workspaceId || s.workspaceId === workspaceId))
    .sort((a, b) => b.updatedAt - a.updatedAt)
}

export function sessionHeading(scope: SessionScope, workspaceName?: string) {
  return scope === 'all' ? '全部会话 · 全部工作区' : `会话历史 · ${workspaceName || '当前工作区'}`
}

const MENU_ICONS: Record<string, string> = {
  '/resume': '≡',
  '/sessions': '≡',
  '/workspace': '□',
  '/model': '◆',
  '/preset': '◈',
  '/thinking': '◐',
  '/permission': '◇',
  '/skills': '✦',
  '/mcp': '⬡',
  '/fork': '»',
  '/rewind': '↺',
}

/** 菜单只在本机检索摘要，选定条目后才读取会话正文。 */
export function createPicker(host: TerminalHost, hooks: Hooks) {
  let title = ''
  let activeMenu = ''
  let search = new Input({ prompt: '' })
  let warning = ''
  let rows: Row[] = []
  let index = 0
  let loading = false
  let version = 0
  let lastPageSize = 6
  /** 会话列表的浏览范围与所属工作区；只有会话列表响应 Ctrl+A，其余菜单为 undefined。 */
  let scoped: SessionScope | undefined
  /** 当前范围之外、可供搜索的会话（同一宿主的其他工作区），仅当前范围为 mine 时非空。 */
  let outside: Row[] = []
  /** /model 面板内嵌的推理档位滑条状态（支持 ←/→ 直接调节，不离开模型面板）。 */
  let modelThinking: { level: AgentSessionMeta['openAIThinkingLevel']; options: NonNullable<AgentSessionMeta['openAIThinkingLevel']>[] } | undefined
  const show = (caption: string, items: Row[], query = '', menuName = '') => {
    search = new Input({ prompt: '' })
    search.focused = true
    search.setValue(clean(query))
    search.handleInput('\x05') // Pi Input 设置值后仍在行首，移到已有搜索词末尾。
    title = caption
    if (menuName) activeMenu = menuName
    else if (!caption) activeMenu = ''
    rows = items
    warning = ''
    index = 0
    scoped = undefined
    outside = []
    modelThinking = undefined
    hooks.render()
  }
  const close = () => { version++; show('', [], '', '') }
  /** 搜索时把同宿主其他工作区的匹配也列在末尾，让「当前项目优先但可搜到其他工作区」。 */
  const filtered = () => {
    const query = search.getValue().toLowerCase()
    const hit = (row: Row) => [row.label, row.detail].join(' ').toLowerCase().includes(query)
    if (!query) return rows
    const exact = [...rows.filter(hit), ...outside.filter(hit)]
    if (exact.length || !scoped) return exact
    // 标题模糊匹配不拼接时间和 UUID，避免短关键词误命中随机编号。
    const fuzzy = (items: Row[]) => fuzzyFilter(items, query, row => row.label)
    return [...fuzzy(rows), ...fuzzy(outside)]
  }
  const apply = async (session: AgentSessionMeta) => { await hooks.load(session); close() }
  async function applyChange(label: string, change: TerminalChange, timing = '下一轮生效') {
    const { id, revision } = hooks.current()
    await apply(await host.sessions.configure(id, change, revision ?? 0))
    hooks.note(`已切换为 ${label}（${timing}）`)
  }
  function confirmDanger(caption: string, label: string, detail: string, action: () => Promise<void>, back: () => Promise<void> | void) {
    show(caption, [
      { label: '取消', icon: '←', detail: '返回上一步，不做改动', select: back },
      { label, icon: '×', detail, danger: true, select: action },
    ])
  }
  async function sessions(scope: SessionScope, workspaceId?: string, query?: string, create = false) {
    // 全量范围不绑定任何工作区：避免把旧工作区的名字和「新建会话」带进全局列表。
    if (scope === 'all') workspaceId = undefined
    const [all, spaces] = await Promise.all([host.sessions.list(), host.workspaces.list()])
    const names = new Map(spaces.map(w => [w.id, w.name]))
    const toRow = (s: AgentSessionMeta, extra?: string): Row => ({
      label: s.title || '未命名会话',
      active: s.id === hooks.current().id,
      icon: '≡',
      detail: [names.get(s.workspaceId ?? ''), extra, new Date(s.updatedAt).toLocaleString(), s.id].filter(Boolean).join('  ·  '),
      displayDetail: [names.get(s.workspaceId ?? ''), extra, s.id.slice(0, 8)].filter(Boolean).join('  ·  '),
      meta: relativeTime(s.updatedAt),
      async select() {
        const next = await host.sessions.get(s.id)
        if (!next) throw new Error('会话已不存在，请刷新列表')
        await apply(next)
      },
    })
    const items = scopedSessions(all, scope, workspaceId).map(s => toRow(s))
    if (!hooks.readOnly && workspaceId && (create || !items.length)) {
      items.unshift({ label: '＋ 新建会话', icon: '✦', displayDetail: names.get(workspaceId) ?? '在当前工作区开始', select: async () => apply(await host.sessions.create({ workspaceId })) })
    }
    if (!hooks.readOnly && !workspaceId && !items.length) {
      items.push({ label: '选择工作区并新建会话', icon: '□', select: () => populate('/workspace') })
    }
    show(sessionHeading(scope, names.get(workspaceId ?? '')), items, query, scope === 'all' ? '/sessions' : '/resume')
    if (!create && hooks.current().workspaceId) scoped = scope
    // 当前范围之外的同宿主会话不进默认列表，但搜索时可以跳到；用后缀标明来源。
    // 从 /workspace 选位打开的「新建会话」列表保持纯工作区语义，不混入其他工作区的搜索结果。
    outside = scope === 'mine' && workspaceId && !create
      ? scopedSessions(all, 'all').filter(s => s.workspaceId !== workspaceId).map(s => toRow(s, '其他工作区'))
      : []
  }
  async function populate(name: string, query = '') {
    const current = hooks.current()
    if (name === '/resume' || name === '/sessions') {
      return sessions(name === '/resume' && current.workspaceId ? 'mine' : 'all', current.workspaceId, query)
    }
    if (name === '/workspace') {
      const spaces = await host.workspaces.list()
      show('选择工作区', spaces.map(w => ({
        label: w.name,
        icon: '□',
        detail: w.slug,
        displayDetail: w.slug,
        active: current.workspaceId === w.id,
        select: () => sessions('mine', w.id, '', true),
      })), query, '/workspace')
      return
    }
    if (name === '/fork') {
      // 分叉锚点只能是带 Pi entry 绑定的 assistant 回复（与桌面 forkAgentSession 同一口径）；
      // 列表用该轮的用户提问做标题，方便认出是哪一轮。
      const messages = await host.sessions.messages(current.id) as { type?: string; uuid?: string; message?: { content?: unknown } }[]
      const textOf = (content: unknown) => {
        const raw = typeof content === 'string' ? content
          : Array.isArray(content) ? content.map(item => (item as { text?: string })?.text ?? '').join('') : ''
        const flat = clean(raw).trim()
        return flat.length > 60 ? flat.slice(0, 59) + '…' : flat
      }
      const rows: Row[] = []
      let lastUser = ''
      for (const m of messages) {
        if (m.type === 'user') { lastUser = textOf(m.message?.content); continue }
        if (m.type !== 'assistant' || typeof m.uuid !== 'string' || !m.uuid) continue
        const reply = textOf(m.message?.content)
        rows.push({
          label: `${rows.length + 1}. ${lastUser || reply || '（空回复）'}`,
          icon: '»',
          detail: [reply, m.uuid].filter(Boolean).join('  ·  '),
          displayDetail: reply || m.uuid.slice(0, 8),
          meta: `#${rows.length + 1}`,
          async select() {
            const created = await host.sessions.fork(current.id, m.uuid)
            await hooks.load(created)
            close()
            hooks.note(`已分叉为新会话：${created.title || created.id.slice(0, 8)}`)
          },
        })
      }
      if (!rows.length) { show('分叉会话', [{ label: '还没有可分叉的回复', icon: '·', select: close }], query, '/fork'); return }
      show('分叉会话 · 选择截断点（保留到这条回复）', rows, query, '/fork')
      return
    }
    const catalog = await host.sessions.catalog(current.id)
    if (name === '/preset') show('Agent 预设 · 下一轮生效', catalog.presets.map(p => ({
      label: p.name,
      icon: '◈',
      active: p.active,
      detail: `${p.reference.presetId} · ${p.reference.presetScope}  ${p.description ?? ''}`,
      displayDetail: p.description || `${p.reference.presetId} · ${p.reference.presetScope}`,
      select: () => applyChange(`预设 ${p.name}`, { presetReference: p.reference }),
    })), query, '/preset')
    if (name === '/model') {
      show('渠道与模型 · 下一轮生效', catalog.models.map(m => ({
        label: `${m.channelName} / ${m.name ?? m.modelId}`,
        icon: '◆',
        detail: m.modelId,
        displayDetail: m.modelId,
        active: m.channelId === current.channelId && m.modelId === current.modelId,
        select: () => applyChange(`${m.channelName} / ${m.modelId}`, { channelId: m.channelId, modelId: m.modelId }),
      })), query, '/model')
      if (catalog.thinking.options.length) {
        modelThinking = { level: current.openAIThinkingLevel ?? null, options: [...catalog.thinking.options] }
        hooks.render()
      }
    }
    if (name === '/rewind') {
      // 对话回退：保留到选定的 assistant 回复（inclusive），后面的消息全部丢弃；也可清空整个对话。
      const messages = await host.sessions.messages(current.id) as { type?: string; uuid?: string; message?: { content?: unknown } }[]
      const textOf = (content: unknown) => {
        const raw = typeof content === 'string' ? content
          : Array.isArray(content) ? content.map(item => (item as { text?: string })?.text ?? '').join('') : ''
        const flat = clean(raw).trim()
        return flat.length > 56 ? flat.slice(0, 55) + '…' : flat
      }
      const rows: Row[] = []
      let lastUser = ''
      for (const m of messages) {
        if (m.type === 'user') { lastUser = textOf(m.message?.content); continue }
        if (m.type !== 'assistant' || typeof m.uuid !== 'string' || !m.uuid) continue
        const reply = textOf(m.message?.content)
        rows.push({
          label: `${rows.length + 1}. 保留到：${lastUser || reply || '（空回复）'}`,
          icon: '↺',
          detail: [reply, m.uuid].filter(Boolean).join('  ·  '),
          displayDetail: reply || m.uuid.slice(0, 8),
          meta: `#${rows.length + 1}`,
          async select() {
            const result = await host.sessions.rewind(current.id, m.uuid)
            const next = await host.sessions.get(current.id)
            if (next) await hooks.load(next)
            close()
            hooks.note(`已回退，当前保留 ${result.remainingMessages} 条消息`)
          },
        })
      }
      rows.push({
        label: '清空整个对话（回到会话开始）',
        icon: '×',
        detail: '谨慎：会删除全部消息历史',
        displayDetail: '谨慎：会删除全部消息历史（需二次确认）',
        danger: true,
        select() {
          confirmDanger(
            '确认清空整个对话？',
            '确认清空全部历史',
            '删除后不可恢复',
            async () => {
              const result = await host.sessions.rewind(current.id)
              const next = await host.sessions.get(current.id)
              if (next) await hooks.load(next)
              close()
              hooks.note(`已清空对话，当前保留 ${result.remainingMessages} 条消息`)
            },
            () => populate('/rewind'),
          )
        },
      })
      show('回退对话 · 选择保留到哪条回复', rows, query, '/rewind')
      return
    }
    if (name === '/permission') {
      const currentMode = catalog.permission.mode
      const labels: Record<string, string> = { plan: '计划模式', auto: hooks.embedded ? '逐次审批' : '自动审批', bypassPermissions: '完全自动' }
      const descs: Record<string, string> = {
        plan: '先拟定方案，批准后再改动文件',
        auto: hooks.embedded ? '修改或执行前逐次确认' : '按策略自动判定工具调用',
        bypassPermissions: '跳过工具确认，谨慎开启',
      }
      show('权限模式 · 立即生效', catalog.permission.options.map(mode => ({
        label: labels[mode] ?? mode,
        icon: '◇',
        detail: mode,
        displayDetail: descs[mode] ?? mode,
        active: currentMode === mode,
        danger: mode === 'bypassPermissions',
        select: () => applyChange(`权限 ${labels[mode] ?? mode}`, { permissionMode: mode }, '立即生效'),
      })), query, '/permission')
      return
    }
    if (name === '/thinking') {
      const currentLevel = current.openAIThinkingLevel ?? null
      const options = catalog.thinking.options
      if (!options.length) { show('思考档位', [{ label: '当前模型不支持可选思考档位', icon: '·', select: close }], query, '/thinking'); return }
      show('思考档位 · 下一轮生效', [
        { label: '跟随默认', icon: '○', detail: '清除会话级覆盖，用全局设置', active: currentLevel === null,
          select: () => applyChange('跟随默认', { openAIThinkingLevel: null }) },
        ...options.map(level => ({
          label: level,
          icon: '◐',
          active: currentLevel === level,
          detail: level === 'off' ? '关闭思考' : '会话级推理深度覆盖',
          select: () => applyChange(`思考 ${level}`, { openAIThinkingLevel: level }),
        })),
      ], query, '/thinking')
    }
    if (name === '/skills') show('选择 Skill · 插入到输入框', catalog.skills.map(s => ({
      label: `/skill:${s.slug}`,
      icon: '✦',
      detail: s.description ?? s.name,
      displayDetail: s.description ?? s.name,
      select() { hooks.insert(`/skill:${s.slug} `); close() },
    })), query, '/skills')
    if (name === '/mcp') show('工作区 MCP 服务', catalog.mcp.map(m => ({
      label: m.name,
      icon: '⬡',
      detail: m.status,
      displayDetail: `${m.enabled ? '已启用' : '已禁用'}  ·  ${m.status}${m.tools?.length ? `  ·  ${m.tools.length} 个工具` : ''}`,
      meta: m.enabled ? '●' : '○',
      select() {
        const entries: Row[] = [{ label: '返回服务列表', icon: '←', select: () => populate('/mcp') }]
        if (m.enabled) entries.push({ label: `引用 #mcp:${m.name}`, icon: '✦', detail: '插入到输入框', select() { hooks.insert(`#mcp:${m.name} `); close() } })
        for (const tool of m.tools ?? []) entries.push({ label: tool, icon: '◈', detail: '最近探测的工具', select() {} })
        if (m.enabled) entries.push({ label: `重启 ${m.name}`, icon: '↻', detail: '下一次调用时重新建立连接', danger: true, select() {
          confirmDanger(
            `确认重启 ${m.name}？`,
            '确认重启',
            '下一次调用时重新建立连接',
            async () => {
              await host.sessions.restartMcp(current.id, m.name)
              close()
              hooks.note(`${m.name} 已重置，下次调用时重新连接。`)
            },
            () => populate('/mcp'),
          )
        } })
        show(`${m.name} · ${m.status}`, entries, '', '/mcp')
      },
    })), query, '/mcp')
  }
  async function run(action: Row['select']) {
    const token = version
    loading = true; warning = ''; hooks.render()
    try { await action() } catch (err) {
      if (token === version) warning = clean(err instanceof Error ? err.message : String(err))
    } finally { loading = false; hooks.render() }
  }
  return {
    get visible() { return !!title }, close,
    /** 主题切换后重新渲染菜单（保留当前列表与搜索词）。 */
    refresh() { hooks.render() },
    async open(command: string) {
      const [name, ...rest] = command.trim().split(/\s+/)
      if (!name || !['/workspace','/sessions','/resume','/preset','/skills','/model','/mcp','/thinking','/fork','/rewind','/permission'].includes(name)) return false
      show('读取中…', [], '', name)
      await run(() => populate(name, rest.join(' ')))
      return true
    },
    key(key: string) {
      if (loading) return
      const results = filtered()
      if (scoped && (matchesKey(key, 'ctrl+a') || matchesKey(key, 'tab'))) {
        // 切换范围时保留搜索词；回到当前工作区时以当前会话的工作区为准。
        const next: SessionScope = scoped === 'all' ? 'mine' : 'all'
        const workspaceId = next === 'all' ? undefined : hooks.current().workspaceId
        void run(() => sessions(next, workspaceId, search.getValue()))
        return
      }
      if (matchesKey(key, 'escape')) { close(); return }
      if (matchesKey(key, 'enter')) {
        const item = results[index]
        if (item) void run(item.select)
        return
      }
      if (activeMenu === '/model' && modelThinking && modelThinking.options.length > 0 && !search.getValue()
        && (matchesKey(key, 'left') || matchesKey(key, 'right'))) {
        const order: (AgentSessionMeta['openAIThinkingLevel'] | null)[] = [null, ...modelThinking.options]
        const currentIdx = Math.max(0, order.indexOf(modelThinking.level ?? null))
        const delta = matchesKey(key, 'right') ? 1 : -1
        const nextIdx = Math.max(0, Math.min(order.length - 1, currentIdx + delta))
        const next = order[nextIdx]!
        if (nextIdx !== currentIdx) {
          void run(async () => {
            const cur = hooks.current()
            const updated = await host.sessions.configure(cur.id, { openAIThinkingLevel: next }, cur.revision ?? 0)
            await hooks.load(updated)
            if (modelThinking) modelThinking.level = updated.openAIThinkingLevel ?? null
          })
        }
        return
      }
      if (matchesKey(key, 'up') || matchesKey(key, 'down') || matchesKey(key, 'ctrl+p') || matchesKey(key, 'ctrl+n')) {
        const count = results.length || 1
        const up = matchesKey(key, 'up') || matchesKey(key, 'ctrl+p')
        index = (index + count + (up ? -1 : 1)) % count
      } else if (matchesKey(key, 'pageUp') || matchesKey(key, 'pageDown')) {
        if (results.length) {
          const step = Math.max(1, lastPageSize)
          index = matchesKey(key, 'pageUp')
            ? Math.max(0, index - step)
            : Math.min(results.length - 1, index + step)
        }
      } else {
        const before = search.getValue()
        search.handleInput(key)
        const value = search.getValue()
        if (value !== before) {
          if (clean(value) !== value) search.setValue(clean(value))
          index = 0
        }
      }
      hooks.render()
    },
    render(width: number, height: number) {
      const result = filtered()
      const panelWidth = Math.max(24, Math.min(width, 108))
      const leftMargin = ' '.repeat(Math.max(0, Math.floor((width - panelWidth) / 2)))
      const innerWidth = Math.max(18, panelWidth - 4)
      const border = fgStyle('border')
      const hasFrame = width >= 44 && height >= 10

      const showThinkingBar = activeMenu === '/model' && !!modelThinking && modelThinking.options.length > 0
      // 上下固定区：空行(1) + 标题行(1) + 搜索框(1) + [推理滑条(1)] + 提示/分割(1) + 底提示(1) + 框线(2)
      const fixedRows = (hasFrame ? 8 : 6) + (showThinkingBar ? 1 : 0)
      const maxVisible = Math.max(1, Math.floor((height - fixedRows) / 2))
      lastPageSize = maxVisible
      const start = Math.max(0, Math.min(index - Math.floor(maxVisible / 2), Math.max(0, result.length - maxVisible)))
      const visibleItems = result.slice(start, start + maxVisible)
      const needsScroll = result.length > maxVisible
      const hasMoreAbove = start > 0
      const hasMoreBelow = start + maxVisible < result.length
      const rowInnerWidth = Math.max(10, innerWidth - (needsScroll ? 2 : 0))

      const menuIcon = MENU_ICONS[activeMenu] ?? '◆'
      const hitOutside = !!search.getValue() && outside.length > 0 && result.length > 0 && outside.includes(result[result.length - 1]!)
      const countText = result.length ? `${index + 1} / ${result.length}` : '0'
      const scopePills = scoped
        ? `${scoped === 'mine' ? badge('当前', 'selectedFg', 'selectedBg', true) : quiet('当前')} ${scoped === 'all' ? badge('全部', 'selectedFg', 'selectedBg', true) : quiet('全部')}`
        : ''
      const titleRight = [
        hitOutside ? amber('含其他工作区匹配') : '',
        scopePills,
        quiet(countText),
      ].filter(Boolean).join('  ')

      const inputRaw = search.render(Math.max(1, innerWidth - 5))[0]!.replace(CURSOR_MARKER + '\x1b[7m', CURSOR_MARKER).replace('\x1b[27m', '')
      const queryEmpty = !search.getValue()
      const inputRendered = queryEmpty ? inputRaw.replace(/ +$/, '') : inputRaw
      const searchContent = ` ${mint('⌕')} ${inputRendered}${queryEmpty ? quiet('输入关键词筛选…') : ''}`
      const searchBar = surfaceLine(innerWidth, searchContent, 'surfaceBg', 'fg')

      const bodyLines: string[] = [
        bar(innerWidth, `${mint(menuIcon)} ${bold(clean(title))}`, titleRight),
        searchBar,
      ]
      if (showThinkingBar && modelThinking) {
        const order: (AgentSessionMeta['openAIThinkingLevel'] | null)[] = [null, ...modelThinking.options]
        const activeLevel = modelThinking.level ?? null
        const chips = order.map(level => {
          const text = level ?? '默认'
          return level === activeLevel ? badge(text, 'selectedFg', 'selectedBg', true) : quiet(text)
        }).join('  ')
        const rightHint = queryEmpty ? quiet('←/→ 调节') : ''
        bodyLines.push(bar(innerWidth, ` ${muted('推理')}  ${chips}`, rightHint))
      }
      bodyLines.push(rule(innerWidth, '', 'border'))

      if (!result.length) {
        bodyLines.push(loading ? amber('  正在读取列表…') : muted('  暂无匹配项，试试其他关键词'))
        bodyLines.push('')
      } else {
        const totalRows = visibleItems.length * 2
        const thumbHeight = Math.max(1, Math.round((maxVisible / result.length) * totalRows))
        const thumbPos = needsScroll ? Math.min(totalRows - thumbHeight, Math.round((start / Math.max(1, result.length - maxVisible)) * (totalRows - thumbHeight))) : 0

        visibleItems.forEach((item, offset) => {
          const isSelected = offset + start === index
          const accentTone: keyof Palette = item.danger ? 'error' : 'accent'
          const pointer = isSelected ? fgStyle(accentTone)('▌ ') : '  '
          const icon = item.icon ? `${isSelected ? fgStyle(accentTone)(item.icon) : quiet(item.icon)} ` : ''
          const activeBadge = item.active ? '  ' + fgStyle(isSelected ? 'selectedFg' : 'accent')('· 当前') : ''
          const labelStyle = isSelected
            ? (text: string) => paint(text, { fg: item.danger ? 'error' : 'selectedFg', bold: true })
            : item.danger
              ? fgStyle('error')
              : (text: string) => paint(text, { fg: 'fg', bold: true })
          const metaText = item.meta ? (isSelected ? fgStyle('selectedFg')(item.meta) : quiet(item.meta)) : ''
          const topRowRaw = bar(rowInnerWidth, `${pointer}${icon}${labelStyle(clean(item.label))}${activeBadge}`, metaText)
          const detailText = clean(item.displayDetail ?? item.detail ?? '')
          const bottomRowRaw = `${isSelected ? fgStyle(accentTone)('▌ ') : '  '}  ${isSelected ? fgStyle('muted')(detailText) : quiet(detailText)}`

          const line1 = isSelected ? surfaceLine(rowInnerWidth, topRowRaw, 'selectedBg', 'selectedFg') : truncateToWidth(topRowRaw, rowInnerWidth)
          const line2 = isSelected ? surfaceLine(rowInnerWidth, bottomRowRaw, 'selectedBg', 'muted') : truncateToWidth(bottomRowRaw, rowInnerWidth)

          const scrollChar = (rowOffset: number) => {
            if (!needsScroll) return ''
            const idx = offset * 2 + rowOffset
            if (idx === 0 && hasMoreAbove) return ' ' + fgStyle('accent')('▲')
            if (idx === totalRows - 1 && hasMoreBelow) return ' ' + fgStyle('accent')('▼')
            return idx >= thumbPos && idx < thumbPos + thumbHeight ? ' ' + fgStyle('accent')('┃') : ' ' + fgStyle('border')('│')
          }
          bodyLines.push(line1 + scrollChar(0))
          bodyLines.push(line2 + scrollChar(1))
        })
      }

      const scopeHint = scoped
        ? `${keycap('Ctrl+A')} ${muted(scoped === 'all' ? '只看当前工作区' : '搜索全部工作区')}   `
        : ''
      const thinkingHint = showThinkingBar && queryEmpty ? `   ${keycap('←/→')} ${muted('推理')}` : ''
      const clearHint = !queryEmpty ? `   ${keycap('Ctrl+U')} ${muted('清空')}` : ''
      const pageHint = needsScroll ? `   ${keycap('PgUp/Dn')} ${muted('翻页')}` : ''
      const footerLeft = warning
        ? amber('× ' + warning)
        : loading
          ? amber('↻ 正在处理…')
          : hooks.readOnly
            ? `${scopeHint}${amber('只读')} ${quiet('· 退出旧桌面后运行 profer -r 可续聊 · Esc 返回')}`
            : `${scopeHint}${keycap('↑↓')} ${muted('选择')}   ${keycap('Enter')} ${muted('确认')}${thinkingHint}${pageHint}${clearHint}   ${keycap('Esc')} ${muted('返回')}`
      bodyLines.push(rule(innerWidth, '', 'border'))
      bodyLines.push(truncateToWidth(footerLeft, innerWidth))

      const out: string[] = ['']
      if (hasFrame) {
        out.push(leftMargin + border(`╭${'─'.repeat(panelWidth - 2)}╮`))
        const side = border('│')
        for (const line of bodyLines) {
          const clipped = truncateToWidth(line, innerWidth, '')
          const pad = ' '.repeat(Math.max(0, innerWidth - visibleWidth(clipped)))
          out.push(`${leftMargin}${side} ${clipped}${pad} ${side}`)
        }
        out.push(leftMargin + border(`╰${'─'.repeat(panelWidth - 2)}╯`))
      } else {
        for (const line of bodyLines) out.push(leftMargin + truncateToWidth(line, panelWidth))
      }
      return out.slice(0, height).map(line => truncateToWidth(line, width))
    },
  }
}
