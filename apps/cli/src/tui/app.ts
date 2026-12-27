import { version as cliVersion } from '../../package.json'
import { randomUUID } from 'node:crypto'
import { getKeybindings, isKeyRelease, ProcessTerminal, ScrollView, truncateToWidth, TuiAltScreen, visibleWidth, VStack, matchesKey } from '@earendil-works/pi-tui'
import type { AgentHostRun, RunAnswer, RunEvent, SessionFollower } from '@profer/agent-host'
import type { AgentContextUsageSnapshot, AgentSessionMeta, AskUserRequest, ExitPlanModeRequest, PermissionRequest } from '@profer/shared'
import { DEFAULT_USER_NAME, readUserProfile } from '@profer/user-memory'
import { createPicker } from './picker'
import { createComposer, createInputEditor } from './composer'
import { editInExternalEditor, editorCommand } from './external-editor'
import { copyToClipboard } from './clipboard'
import { initialTheme, readTuiPreferences, writeTuiPreferences } from './preferences'
import { openSource, initialSession, type TerminalSource } from './source'
import type { CommandContext } from '../registry'
import { closestCommand, fgStyle, keycap, paint, RUNNING_PHRASES, SPLASH_TIPS, surfaceLine, themeSwatches } from './palette'
import { amber, bar, bold, borderColor, component, currentTheme, demos, error as errorStyle, formatHelpCard, formatHotkeysCard, formatRequestCard, formatStatusCard, helpItems, infoColor, mint, muted, plain, purple, quiet, setTheme, themeNames, Transcript } from './view'

const hint = (text: string) => plain(text).replaceAll('\n', ' ')

/** 从候选的 (left, right) 优先级列表中选出第一组能放进 width 的组合，防止右侧关键信息被整段丢弃。 */
function fitPair(width: number, leftOptions: string[], rightOptions: string[]): string {
  for (const right of rightOptions) {
    for (const left of leftOptions) {
      if (visibleWidth(left) + visibleWidth(right) + (right ? 2 : 0) <= width) {
        return bar(width, left, right)
      }
    }
  }
  return truncateToWidth(leftOptions.at(-1) ?? '', width)
}

function renderHeaderBar(
  width: number,
  leftFull: string,
  leftCompact: string,
  rightTiers: string[],
): string {
  return surfaceLine(width, fitPair(width, [leftFull, leftCompact], [...rightTiers, '']), 'surfaceBg')
}
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)
const frames = ['⠋','⠙','⠹','⠸','⠼','⠴','⠦','⠧','⠇','⠏']

type Pending = {
  approval?: boolean
  id: string
  question: string
  cardTitle: string
  cardLines: string[]
  cardTone: 'amber' | 'info'
  options: string[]
  answer: (text: string) => RunAnswer | undefined
}

function summarizeInputLines(input: unknown): string[] {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return input === undefined ? [] : [hint(String(input))]
  }
  const record = input as Record<string, unknown>
  const entries = Object.entries(record).filter(([key, value]) => {
    // 部分宿主同时附带 path 与 file_path；值完全相同时只展示一次，减少审批卡片噪声。
    if (key === 'file_path' && typeof value === 'string' && record.path === value) return false
    return true
  })
  if (!entries.length) return []
  return entries.slice(0, 8).flatMap(([key, value]) => {
    if (typeof value === 'string') {
      const flat = plain(value)
      const lines = flat.split('\n')
      if (lines.length === 1 && flat.length <= 96) return [`${muted(key + ':')} ${fgStyle('fg')(flat)}`]
      const preview = lines.slice(0, 4).map(line => `  ${quiet(line.length > 96 ? line.slice(0, 95) + '…' : line)}`)
      if (lines.length > 4) preview.push(`  ${quiet(`… 其余 ${lines.length - 4} 行`)}`)
      return [`${muted(key + ':')}`, ...preview]
    }
    const serialized = JSON.stringify(value)
    const clipped = serialized.length > 96 ? serialized.slice(0, 95) + '…' : serialized
    return [`${muted(key + ':')} ${quiet(clipped)}`]
  })
}

function conciseDescription(text?: string): string {
  if (!text) return ''
  const first = plain(text).replace(/\s+/g, ' ').trim()
  if (!first) return ''
  return first.length > 84 ? first.slice(0, 83) + '…' : first
}

function promptFor(event: RunEvent): Pending | undefined {
  if (!event.requestId) return
  const id = event.requestId
  if (event.type === 'permission_request') {
    const req = event.data as PermissionRequest
    const detail = summarizeInputLines(req.toolInput)
    const desc = conciseDescription(req.description)
    const lines = [
      paint(`允许本次 ${plain(req.toolName)}？`, { fg: 'fg', bold: true }),
      ...(desc ? [muted(desc)] : []),
      ...detail,
    ]
    return {
      id,
      approval: true,
      cardTitle: `权限审批 · ${plain(req.toolName)}`,
      cardLines: lines,
      cardTone: 'amber',
      question: `允许本次 ${req.toolName}？\n${req.description ?? ''}\n${JSON.stringify(req.toolInput, null, 2)}`,
      options: ['n 拒绝（默认）', 'y 仅允许一次'],
      answer: text => ({ decision: text.toLowerCase() === 'y' ? 'allow' : 'deny' }),
    }
  }
  if (event.type === 'exit_plan_mode_request') {
    const req = event.data as ExitPlanModeRequest
    const plan = req.toolInput?.plan
    if (typeof plan !== 'string' || !plan.trim()) return
    const planLines = plain(plan.trim()).split('\n').slice(0, 24).map(line => `  ${fgStyle('fg')(line)}`)
    if (plan.trim().split('\n').length > 24) planLines.push(`  ${quiet('…（完整计划较长，仅预览前 24 行）')}`)
    const extra = req.allowedPrompts?.length ? ['', `${muted('附加权限:')} ${quiet(JSON.stringify(req.allowedPrompts))}`] : []
    return {
      id,
      approval: true,
      cardTitle: '计划审批',
      cardLines: [paint('是否批准计划并允许编辑？', { fg: 'fg', bold: true }), '', ...planLines, ...extra],
      cardTone: 'info',
      question: `是否批准计划并允许编辑？\n${plan}\n${JSON.stringify(req.allowedPrompts ?? [])}`,
      options: ['n 拒绝（默认）', 'y 批准计划'],
      answer: text => ({ approved: text.toLowerCase() === 'y' }),
    }
  }
  if (event.type === 'ask_user_request') {
    const { questions } = event.data as AskUserRequest
    const labels = questions.map(q => q.options?.map(o => o.label) ?? [])
    const cardLines: string[] = []
    questions.forEach((q, i) => {
      if (i > 0) cardLines.push('')
      const headerTag = q.header ? paint(`[${plain(q.header)}] `, { fg: 'info', bold: true }) : ''
      cardLines.push(`${headerTag}${paint(plain(q.question), { fg: 'fg', bold: true })}`)
      ;(q.options ?? []).forEach((opt, j) => {
        const desc = opt.description ? quiet(` — ${plain(opt.description)}`) : ''
        cardLines.push(`  ${keycap(String(j + 1), true)}  ${fgStyle('fg')(plain(opt.label))}${desc}`)
      })
    })
    const question = questions.map((q, i) => [q.question, ...labels[i]!.map((v, j) => `  ${j + 1}. ${v}`)].join('\n')).join('\n')
    return {
      id,
      cardTitle: '需要你的选择',
      cardLines,
      cardTone: 'info',
      question,
      options: [questions.length > 1 ? '按顺序用分号分隔各题答案' : '输入编号或文字', 'Esc 取消'],
      answer: text => {
        const values = questions.length === 1 ? [text] : text.split(/[;；]/)
        if (values.length !== questions.length || values.some(v => !v.trim())) return
        return { answers: Object.fromEntries(questions.map((q, i) => {
          const value = values[i]!.trim()
          const parts = q.multiSelect ? value.split(/[,，]/) : [value]
          return [q.question, parts.map(part => labels[i]![Number(part) - 1] ?? part.trim()).join(', ')]
        })) }
      },
    }
  }
}

async function screen(source: TerminalSource, first: AgentSessionMeta, command?: string, workspaceName?: string, initialPrompt?: string) {
  const { app, desktop } = source
  const demo = !!source.demo
  // 启动先恢复上次的调色板与折叠态（主题优先读桌面 settings.json，避免两端明暗打架）。
  const saved = readTuiPreferences(source.configDir)
  const bootTheme = initialTheme(source.configDir)
  if (bootTheme) setTheme(bootTheme)
  let workspace = workspaceName ?? '选择工作区'
  let preset = ''
  let disconnected = false
  const ui = new TuiAltScreen(new ProcessTerminal(), true, undefined, {
    copyOnSelect: false,
    searchMatchStyle: text => paint(text, { fg: 'fg', bg: 'matchBg' }),
    searchCurrentMatchStyle: text => paint(text, { fg: 'fg', bg: 'matchActiveBg', bold: true }),
    searchNavigationButtonStyle: (text, hovered) => hovered ? paint(text, { fg: 'selectedFg', bg: 'selectedBg', bold: true }) : muted(text),
    copySelection: async text => (await copyToClipboard(text)).ok,
  })
  const transcript = new Transcript(demo, () => ui.terminal.rows)
  if (saved.showThinking !== undefined) transcript.showThinking = saved.showThinking
  if (saved.showTools !== undefined) transcript.showTools = saved.showTools
  const editor = createInputEditor(ui, () => busy)
  const scroll = new ScrollView(transcript, {
    primary: true,
    follow: 'end',
    scrollbar: 'hidden',
  })
  let session = first
  let active: AgentHostRun | undefined
  let pending: Pending[] = []
  let watch: AbortController | undefined
  let following: SessionFollower | undefined
  let replying: { id: string; result: Promise<boolean> } | undefined
  /** 执行中提交的输入：按顺序在本轮结束后自动发送（与常见终端 Agent 一致）。 */
  const queued: string[] = []
  let selecting = false
  let busy = false
  let stopping = false
  let exiting = false
  let started = 0
  let status = '就绪'
  let showDetails = false
  let done!: () => void
  const finished = new Promise<void>(resolve => { done = resolve })
  const modeLabelText = () => source.readOnly ? '桌面只读' : desktop ? '桌面共享' : source.client ? '共享 Core' : source.embedded ? '本地 SDK' : ''
  const welcomeTipIndex = Math.floor(Math.random() * SPLASH_TIPS.length)
  let welcomeUserName: string | undefined
  if (!demo) {
    try {
      const profileName = readUserProfile(source.configDir).userName.trim()
      if (profileName && profileName !== DEFAULT_USER_NAME) welcomeUserName = profileName
    } catch {}
  }
  let lastTitle = ''
  const syncMeta = () => {
    transcript.welcomeInfo = {
      workspace,
      model: demo ? '离线演示' : session.modelId ?? 'Profer',
      modeLabel: modeLabelText(),
      permissionLabel: session.permissionMode ? (permissionLabel[session.permissionMode] ?? session.permissionMode) : undefined,
      permissionMode: session.permissionMode,
      version: cliVersion,
      userName: welcomeUserName,
      tipIndex: welcomeTipIndex,
    }
    const nextTitle = `Profer · ${hint(workspace)}${busy ? ' (运行中)' : ''}`
    if (nextTitle !== lastTitle) {
      lastTitle = nextTitle
      ui.terminal.setTitle(nextTitle)
    }
  }
  const render = () => {
    syncMeta()
    ui.setLayoutRoot(picker.visible ? menu : main)
    ui.requestRender()
  }
  const note = (text: string) => { transcript.note(text, amber); scroll.scrollToEnd(); render() }
  const okNote = (text: string) => { transcript.note(`✓ ${text}`, mint); scroll.scrollToEnd(); render() }
  function showRequest(item: Pending, remote = false) {
    // 审批必须先完整展示；处理后参数随过程折叠。普通问答属于对话正文。
    const extraLines = remote ? ['', amber('用 /reply 加答案回应，例如 /reply n')] : []
    transcript.block(
      width => formatRequestCard(width, item.cardTitle, [...item.cardLines, ...extraLines], item.options, item.cardTone),
      () => !item.approval || pending[0] === item || transcript.showTools,
    )
    scroll.scrollToEnd()
    render()
  }
  const permissionLabel: Record<string, string> = { plan: '计划', auto: source.embedded ? '逐次审批' : '自动审批', bypassPermissions: '完全自动' }
  const permissionStyle = (mode: string) => mode === 'bypassPermissions' ? errorStyle : mode === 'plan' ? infoColor : amber
  const header = component(width => {
    const mode = modeLabelText()
    const modeStyled = source.readOnly ? amber(mode) : mode ? mint(mode) : ''
    const perm = session.permissionMode
      ? `${permissionStyle(session.permissionMode)(permissionLabel[session.permissionMode] ?? session.permissionMode)}`
      : ''
    const modelFull = demo ? amber('离线演示 · 脚本模型') : fgStyle('accentSoft')(hint(session.modelId ?? 'Profer'))
    const modelShort = demo ? amber('离线演示') : fgStyle('accentSoft')(truncateToWidth(hint(session.modelId ?? 'Profer'), 22))
    const wsShort = truncateToWidth(hint(workspace), 16)
    const leftFull = `  ${mint(bold('◆ PROFER'))}  ${fgStyle('border')('│')}  ${fgStyle('fg')(bold(hint(workspace)))}${preset ? quiet('  /  ') + muted(hint(preset)) : ''}`
    const leftCompact = `  ${mint(bold('◆ PROFER'))}  ${fgStyle('border')('│')}  ${fgStyle('fg')(bold(wsShort))}`
    const joinRight = (items: string[]) => items.filter(Boolean).join(quiet('  ·  ')) + '  '
    const rightTiers = [
      joinRight([perm, modeStyled, modelFull]),
      joinRight([modeStyled, modelFull]),
      joinRight([modeStyled, modelShort]),
      joinRight([modelShort]),
    ]
    return [renderHeaderBar(width, leftFull, leftCompact, rightTiers), borderColor('─'.repeat(width))]
  })
  let jumpBtnRect: { start: number; end: number } | undefined
  const statusLine = {
    invalidate() {},
    handleMouse(event: { type: string; button: string; x: number; y: number }) {
      if (event.type === 'press' && event.button === 'left' && jumpBtnRect && event.x >= jumpBtnRect.start && event.x < jumpBtnRect.end) {
        scroll.scrollToEnd()
        render()
        return { handled: true }
      }
      return undefined
    },
    render(width: number) {
      const elapsedMs = Date.now() - started
      const seconds = (elapsedMs / 1000).toFixed(1)
      const counts = active?.inputQueue?.counts()
      const queueParts = [
        counts?.steering ? amber(`调整 ${counts.steering}`) : '',
        counts?.followUp ? infoColor(`跟进 ${counts.followUp}`) : '',
        queued.length ? amber(`排队 ${queued.length}`) : '',
      ].filter(Boolean)
      const queueHint = queueParts.length ? quiet(' · ') + queueParts.join(quiet(' · ')) : ''
      const phrase = RUNNING_PHRASES[Math.floor(elapsedMs / 4500) % RUNNING_PHRASES.length]!
      const baseBusy = mint(`${frames[Math.floor(Date.now() / 100) % frames.length]} ${stopping ? '停止中' : '执行中'}`)
      const makeActivity = (withPhrase: boolean) => disconnected && source.client
        ? amber('● 正在重连，未重发消息')
        : pending.length
          ? amber('● 等待输入  ') + fgStyle('fg')(active ? '' : '/reply  ') + amber(pending[0]!.options.join('  ·  '))
          : busy
            ? baseBusy + (withPhrase && !stopping ? quiet(' · ') + muted(phrase) : '') + quiet(`  ${seconds}s`) + queueHint
            : status.includes('失败')
              ? errorStyle(`● ${status}`)
              : status.includes('已停止')
                ? amber(`● ${status}`)
                : mint(`● ${status}`)
      const toggles = [transcript.showTools ? mint('过程:展开') : '', transcript.showThinking ? purple('思考:展开') : ''].filter(Boolean)
      const badge = transcript.usageBadge()
      const meter = transcript.usageMeter(6)
      const usageWithMeter = badge ? (meter ? `${meter} ${muted(badge)}` : muted(badge)) : ''
      const usageOnly = badge ? muted(badge) : ''
      const turns = muted(`${transcript.turns} 轮`)
      const idShort = quiet(session.id.slice(0, 8))
      // 回到最新固定锚在状态栏最右侧：不再叠加在滚动正文上，也不受左侧计时变化影响。
      const jumpBtn = !scroll.isFollowingEnd ? paint(' ↓ 回到最新 ', { fg: 'selectedFg', bg: 'selectedBg', bold: true }) : ''
      const joinRight = (items: string[]) => {
        const filtered = items.filter(Boolean)
        return filtered.length ? `  ${filtered.join(quiet('  ·  '))}  ` : ''
      }
      const leftOptions = [`  ${makeActivity(true)}`, `  ${makeActivity(false)}`]
      const rightOptions = [
        joinRight([...toggles, usageWithMeter, turns, idShort, jumpBtn]),
        joinRight([...toggles, usageOnly, turns, idShort, jumpBtn]),
        joinRight([usageOnly, turns, idShort, jumpBtn]),
        joinRight([usageOnly, turns, jumpBtn]),
        joinRight([turns, jumpBtn]),
        joinRight([jumpBtn]),
        '',
      ]
      const rendered = fitPair(width, leftOptions, rightOptions)
      if (jumpBtn && rendered.includes(jumpBtn)) {
        const btnWidth = visibleWidth(jumpBtn)
        jumpBtnRect = { start: Math.max(0, width - 2 - btnWidth), end: width - 2 }
      } else {
        jumpBtnRect = undefined
      }
      return [rendered]
    },
  }
  const composer = createComposer(
    editor,
    () => pending.length
      ? active ? '输入回答…' : '输入 /reply 加答案，普通草稿不会作为回答发送'
      : queued.length
        ? `本轮结束后发送已排队的 ${queued.length} 条 ›`
        : busy
          ? active?.inputQueue ? 'Enter 调整当前任务，Alt+Enter 跟进，Esc 停止并取回' : '正在执行，可继续输入排队或按 Esc 停止'
          : '输入任务，/ 查看命令，@ 引用文件',
    {
      borderTone: () => disconnected ? 'error' : pending.length ? 'amber' : busy ? 'amber' : source.readOnly ? 'border' : 'accent',
      rightHint: () => pending.length ? '' : busy
        ? (queued.length ? `排队 ${queued.length}` : 'Esc 停止')
        : session.openAIThinkingLevel ? `推理 ${session.openAIThinkingLevel}` : source.readOnly ? '' : '⇧Tab 权限',
    },
  )
  const footer = component(width => {
    const kv = (k: string, v: string, accent = false) => `${keycap(k, accent)} ${muted(v)}`
    if (editor.isShowingAutocomplete()) {
      return [fitPair(
        width,
        [
          `  ${kv('↑↓', '选择', true)}   ${kv('Tab', '补全', true)}   ${kv('Enter', '确认')}   ${kv('Esc', '收起')}`,
          `  ${kv('↑↓', '选择', true)}  ${kv('Tab', '补全', true)}  ${kv('Esc', '收起')}`,
        ],
        [`  ${quiet('Ctrl+C 清空  ·  /help')}  `, `  ${quiet('/help')}  `, ''],
      )]
    }
    if (pending.length) {
      const leftOpts = active
        ? [
          `  ${kv('y', '允许一次', true)}   ${kv('n', '拒绝')}   ${kv('Enter', '提交')}   ${kv('Esc', '停止')}`,
          `  ${kv('y', '允许', true)}  ${kv('n', '拒绝')}  ${kv('Esc', '停止')}`,
        ]
        : [`  ${kv('/reply', '回应请求', true)}`]
      return [fitPair(width, leftOpts, [`  ${quiet('/help')}  `, ''])]
    }
    if (busy) {
      const leftOpts = active?.inputQueue
        ? [
          `  ${kv('Enter', '调整', true)}   ${kv('Alt+Enter', '跟进')}   ${kv('Alt+↑', '取回')}   ${kv('Esc', '停止')}`,
          `  ${kv('Enter', '调整', true)}  ${kv('Alt+Enter', '跟进')}  ${kv('Esc', '停止')}`,
        ]
        : [`  ${kv('Enter', '排队')}   ${kv('Esc', '停止', true)}`]
      return [fitPair(width, leftOpts, [`  ${quiet('Ctrl+O 过程  ·  Ctrl+T 思考')}  `, `  ${quiet('Ctrl+O 过程')}  `, ''])]
    }
    if (source.readOnly) {
      return [fitPair(
        width,
        [
          `  ${kv('Ctrl+A', '全部会话', true)}   ${kv('Ctrl+O', '过程')}   ${kv('Ctrl+T', '思考')}`,
          `  ${kv('Ctrl+A', '会话', true)}  ${kv('Ctrl+O', '过程')}`,
        ],
        [`  ${quiet('/help  ·  /quit 退出')}  `, `  ${quiet('/help')}  `, ''],
      )]
    }
    // 优先级自适应：100 列终端也能同时保留左侧主操作与右侧折叠/帮助/退出入口。
    return [fitPair(
      width,
      [
        `  ${kv('Enter', '发送')}   ${kv('Ctrl+J', '换行')}   ${kv('Ctrl+A', '会话')}   ${kv('Ctrl+L', '模型')}   ${kv('Tab', '补全')}`,
        `  ${kv('Enter', '发送')}   ${kv('Ctrl+J', '换行')}   ${kv('Ctrl+A', '会话')}   ${kv('Tab', '补全')}`,
        `  ${kv('Enter', '发送')}   ${kv('Ctrl+J', '换行')}   ${kv('Tab', '补全')}`,
        `  ${kv('Enter', '发送')}  ${kv('Tab', '补全')}`,
      ],
      [
        `  ${quiet('Ctrl+O 过程  ·  Ctrl+T 思考  ·  Esc 取消  ·  /quit 退出')}  `,
        `  ${quiet('Ctrl+O 过程  ·  Ctrl+T 思考  ·  /help')}  `,
        `  ${quiet('Ctrl+O 过程  ·  /help  ·  /quit')}  `,
        `  ${quiet('/help  ·  /quit')}  `,
        `  ${quiet('/help')}  `,
        '',
      ],
    )]
  })
  const main = new VStack([header, { component: scroll, grow: 1, basis: 0 }, statusLine, composer, footer])
  const menu = new VStack([header, component(width => picker.render(width, Math.max(1, ui.terminal.rows - 2)))])
  ui.setLayoutRoot(main)
  ui.setFocus(editor)
  let generation = 0
  let refreshTimer: ReturnType<typeof setTimeout> | undefined
  const load = async (next: AgentSessionMeta, refresh = false) => {
    const current = ++generation
    const workspaces = await app.workspaces.list()
    if (current !== generation || exiting || busy || (refresh && picker.visible)) return
    const target = workspaces.find(w => w.id === next.workspaceId)
    if (!target) throw new Error('找不到此会话的工作区')
    const initialStatus = refresh ? '已同步' : '就绪'
    function reset(meta: AgentSessionMeta, messages: unknown[], running: boolean, usage?: AgentContextUsageSnapshot | null) {
      workspace = target!.name
      preset = meta.presetReference?.presetId ?? meta.presetId ?? ''
      session = meta
      pending = []
      transcript.reset()
      for (const m of messages) transcript.message(m, true)
      if (usage) { transcript.usage.context = usage.inputTokens; transcript.usage.window = usage.contextWindow }
      status = running ? '其他客户端执行中' : initialStatus
    }
    if (app.follow) {
      const controller = new AbortController()
      const viewing = () => !exiting && !busy && !controller.signal.aborted && session.id === next.id
      let installed = false
      const follower = await app.follow(next.id, {
        reset(meta, messages, running, usage) {
          if (!installed && (current !== generation || busy || exiting)) { controller.abort(); return }
          if (installed && !viewing()) return
          const wasInstalled = installed
          if (!installed) {
            watch?.abort()
            watch = controller
            installed = true
          }
          const keepLocalOutcome = wasInstalled && !running && /^(?:已完成|已停止|运行失败)/.test(status)
          const priorStatus = status
          reset(meta, messages, running, usage)
          if (keepLocalOutcome) status = priorStatus
          render()
        },
        metadata(meta) {
          if (controller.signal.aborted || exiting || session.id !== meta.id || (session.revision ?? 0) > (meta.revision ?? 0)) return
          if (meta.presetId !== session.presetId) preset = meta.presetId ?? ''
          if (!busy && status === '就绪' && meta.title !== session.title) status = '已同步'
          session = meta
          render()
        },
        started() {
          if (!viewing()) return
          clearTimeout(refreshTimer)
          pending = []
          status = '其他客户端执行中'
          render()
        },
        message(value, reading) {
          if (!viewing()) return
          transcript.message(value, true)
          if (reading) { transcript.usage.context = reading.inputTokens; transcript.usage.window = reading.contextWindow }
          render()
        },
        interaction(event) {
          if (!viewing()) return
          const item = promptFor(event)
          if (!item) { note('请在发起端查看并处理完整请求。'); return }
          pending.push(item)
          if (pending.length === 1) showRequest(item, true)
        },
        resolved(id) {
          if (!viewing()) return
          const first = pending[0]?.id === id
          pending = pending.filter(item => item.id !== id)
          if (first && replying?.id !== id) pending[0] ? showRequest(pending[0], true) : note('其他客户端已处理该请求。')
        },
        finished(outcome, error) {
          if (!viewing()) return
          pending = []
          transcript.finish(outcome, '', error)
          status = outcome === 'completed' ? '其他客户端已完成' : outcome === 'stopped' ? '其他客户端已停止' : '其他客户端运行失败'
          render()
        },
        failed(error) { if (viewing()) note(errorText(error)) },
      }, controller.signal)
      if (controller.signal.aborted) return
      following = follower
    } else {
      const messages = await app.sessions.messages(next.id)
      if (current !== generation || exiting || busy || (refresh && picker.visible)) return
      reset(next, messages, false)
    }
    if (!refresh) scroll.scrollToEnd()
    render()
    // 目录可能需要扫描 Skill，不能阻塞首屏或将旧会话预设显示到新会话。
    if (!source.readOnly && (!refresh || preset)) void app.sessions.catalog(next.id).then(catalog => {
      if (generation !== current || exiting) return
      preset = catalog.presets.find(p => p.active)?.name ?? preset
      if (!refresh && next.agentRuntime === 'pi' && !catalog.models.some(m => m.channelId === next.channelId && m.modelId === next.modelId)) {
        note(catalog.models.length ? '当前渠道不可用。请用 /model 选择渠道后继续原会话。' : '此端没有可用模型，请先配置渠道。')
      }
      render()
    }).catch(() => {})
  }
  const picker = createPicker(app, { readOnly: source.readOnly, embedded: source.embedded, current: () => session, load, insert: text => editor.setText(text), note, render })
  source.changed = id => {
    if (app.follow) return
    if (id !== session.id || busy || exiting || following?.running) return
    clearTimeout(refreshTimer)
    const refresh = async () => {
      if (busy || exiting || id !== session.id || following?.running) return
      if (picker.visible || selecting) { refreshTimer = setTimeout(refresh, 500); return }
      const current = generation
      try {
        const next = await app.sessions.get(id)
        if (current !== generation || busy || exiting || following?.running) return
        if (!next) { note('桌面会话已删除，请使用 /sessions 切换。'); return }
        await load(next, true)
      } catch (error) { note(errorText(error)) }
    }
    refreshTimer = setTimeout(refresh, 350)
  }
  source.dropped = () => {
    if (exiting) return
    disconnected = true
    picker.close()
    note('连接已断开，请退出并重新连接。不会自动重试。')
  }
  const unsubscribeStatus = source.client?.addStatusListener(state => {
    if (exiting) return
    disconnected = state !== 'open'
    status = disconnected ? '连接中断，正在重连…' : following?.running ? '其他客户端执行中' : '已恢复连接'
    render()
  })
  if (first.id) await load(first)
  if (command) await picker.open(command)

  // 按 Pi 的 restoreQueuedMessagesToEditor 顺序取回，保留尚未提交的半行与展开的粘贴内容。
  function restoreDraft(...messages: string[]) {
    if (!messages.length) return
    editor.setText([...messages, editor.getExpandedText()].filter(s => s.trim()).join('\n\n'))
  }
  function takeQueued() { return [...(active?.inputQueue?.take() ?? []), ...queued.splice(0)] }
  async function execute(text: string) {
    generation++
    clearTimeout(refreshTimer)
    editor.addToHistory(text)
    transcript.user(text)
    scroll.scrollToEnd()
    let admitted = false
    let completed = false
    started = Date.now()
    busy = true
    const timer = setInterval(render, 100)
    render()
    try {
      const run = await app.runs.start({ sessionId: session.id, prompt: text, requestId: randomUUID() })
      active = run
      if (stopping || (exiting && (!app.follow || source.embedded))) await run.cancel()
      for await (const event of run.events) {
        if (event.type === 'run_started' || event.type === 'message') admitted = true
        if (showDetails) transcript.note(`${event.seq}  ${event.type}`, quiet)
        if (event.type === 'message') transcript.message(event.data, !!run.inputQueue)
        if (event.type === 'interaction_resolved_elsewhere') {
          const first = pending[0]?.id === event.requestId
          pending = pending.filter(item => item.id !== event.requestId)
          if (first) pending[0] ? showRequest(pending[0]) : note('桌面已处理该请求。')
        }
        const item = promptFor(event)
        if (!item && event.type === 'exit_plan_mode_request') {
          note('终端未展示完整计划，本次不批准。')
          await run.respond(event.requestId!, { approved: false })
        }
        if (item) {
          pending.push(item)
          if (pending.length === 1) showRequest(item)
          scroll.scrollToEnd()
        }
        render()
      }
      const result = await run.result()
      completed = result.status === 'completed'
      transcript.finish(result.status, result.text, result.error)
      // 运行期间忽略自身投影，完成后读回最新 revision。
      if (source.embedded) session = await app.sessions.get(session.id) ?? session
      status = `${result.status === 'completed' ? '已完成' : result.status === 'stopped' ? '已停止' : '运行失败'}  ·  ${((Date.now() - started) / 1000).toFixed(1)}s`
    } catch (error) {
      completed = false
      status = '运行失败'
      transcript.finish('failed', '', errorText(error))
    } finally {
      clearInterval(timer)
      const remaining = active?.inputQueue?.take() ?? []
      if (remaining.length && !exiting) restoreDraft(...remaining)
      active = undefined
      pending = []
      if (!completed || stopping || disconnected || exiting) {
        completed = false
        if (!admitted && !stopping && !disconnected) queued.unshift(text)
        if (!exiting && queued.length) {
          restoreDraft(...queued.splice(0))
          note('草稿已保留，请核对后再发送。')
        }
      }
      stopping = busy = false
      render()
      if (exiting) done()
    }
    // 队列里的下一条（本轮结束、未退出、未断连时自动发送）。
    if (completed && !exiting && !disconnected && queued.length) {
      const next = queued.shift()!
      render()
      await submit(next)
    }
  }

  async function exportMarkdown(arg: string): Promise<string> {
    if (!session.id) throw new Error('当前还没有会话可导出')
    const { mkdirSync, writeFileSync } = await import('node:fs')
    const { dirname, resolve } = await import('node:path')
    const { groupIntoTurns, toTranscript, renderTranscriptMarkdown } = await import('@profer/session-core')
    const messages = await app.sessions.messages(session.id) as never[]
    const turns = toTranscript(groupIntoTurns(messages))
    const markdown = renderTranscriptMarkdown(turns, { sessionId: session.id })
    const target = resolve(process.cwd(), arg || `${session.id.slice(0, 8)}.clean.md`)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, markdown, 'utf8')
    return target
  }

  async function submit(text: string, replyTo?: string, delivery: 'steer' | 'followUp' = 'steer') {
    if (exiting) return
    // 另一端可能先完成请求，随后本端才收到应答确认。重复 /reply 不能残留为下一次审批的草稿。
    if (replying && /^\/reply(?:\s|$)/.test(text)) {
      const inFlight = replying
      const accepted = await inFlight.result
      if (exiting) return
      if (!pending.length) note('当前没有待答请求。')
      else if (accepted || pending[0]?.id !== inFlight.id) note('待答请求已变化，请核对后重新输入。')
      else restoreDraft(text)
      return
    }
    if (selecting || stopping) { restoreDraft(text); return }
    if (text === '/quit') { quit(); return }
    if (source.readOnly && !/^\/(?:resume|sessions|workspace|status|history|help|hotkeys|copy)(?:\s|$)/.test(text)) {
      editor.setText(text); note('桌面只读，未发送。请升级桌面或退出桌面后运行 profer -r；独立使用请运行 profer --isolated。'); return
    }
    if (disconnected) { editor.setText(text); note(source.client ? '重连中，消息未发送。恢复后请按 Enter。' : '连接已关闭，请用 /quit 退出。'); return }
    // 旁观时只允许显式回复，普通草稿、迟到的 /reply 都不得变成新的模型消息。
    const reply = /^\/reply(?:\s+([\s\S]*))?$/.exec(text)
    if (reply && !pending.length) { note('当前没有待答请求。'); return }
    if (reply && replyTo !== pending[0]?.id) { note('待答请求已变化，请核对后重新输入。'); return }
    if (following && !busy && pending[0] && !reply && !text.startsWith('/')) {
      editor.setText(text); note('草稿已保留。请用 /reply 加答案处理其他客户端的请求。'); return
    }
    const responder = active ?? (reply ? following : undefined)
    if (responder && pending[0]) {
      const item = pending[0]
      const value = reply ? reply[1]?.trim() : text
      if (reply && (!value || (item.options[0]?.startsWith('n ') && !/^[yn]$/i.test(value)))) {
        note('请用 /reply 加答案；审批仅接受 y 或 n。'); return
      }
      const answer = item.answer(value ?? '')
      if (!answer) { note('请按提示填写答案。'); return }
      selecting = true
      try {
        replying = { id: item.id, result: responder.respond(item.id, answer) }
        if (await replying.result) {
          pending = pending.filter(request => request.id !== item.id)
          transcript.note(`回答  ›  ${value || '拒绝'}`, purple, () => !item.approval || transcript.showTools)
          if (pending[0]) showRequest(pending[0], !!reply)
        } else note('请求已失效或答案不符合要求。')
      } finally { replying = undefined; selecting = false; render() }
      return
    }
    if (reply) { note('当前没有待答请求。'); return }
    if (!busy && following?.running && (!text.startsWith('/') || /^\/(?:compact|skill:)/.test(text))) {
      editor.setText(text); note('其他客户端正在执行，草稿已保留，本次未发送。'); return
    }
    // 本机直接使用 Pi 的两级队列，尚未提供此能力的宿主只允许成功后的跟进。
    if (busy) {
      if (text.trim() && active?.inputQueue && !text.trimStart().startsWith('/')) {
        try { await active.inputQueue.send(text, delivery) }
        catch (err) { restoreDraft(text); note(errorText(err)) }
      } else if (text.trimStart().startsWith('/') && !text.startsWith('/skill:')) {
        restoreDraft(text); note('执行中不排队终端命令，请在完成后确认。')
      } else if (text.trim()) queued.push(text)
      render()
      return
    }
    if (text.startsWith('/') && !text.startsWith('/skill:')) {
      if (text.startsWith('/thinking ') && session.id) {
        const arg = text.slice('/thinking'.length).trim()
        if (arg) {
          selecting = true
          try { await setThinkingArg(arg) } finally { selecting = false; render() }
          return
        }
      }
      selecting = true
      try {
        if (!session.id && !/^\/(?:workspace|sessions|resume|help)(?:\s|$)/.test(text)) { await picker.open('/workspace'); return }
        if (await picker.open(text)) return
      } finally { selecting = false; render() }
    }
    if (text === '/new') {
      selecting = true
      try {
        await load(await app.sessions.create({ workspaceId: session.workspaceId!, channelId: session.channelId, modelId: session.modelId, presetReference: session.presetReference }))
      } finally { selecting = false; render() }
      return
    }
    if (text === '/history') { scroll.scrollToStart(); render(); return }
    if (text === '/theme' || text.startsWith('/theme ')) {
      const arg = text.slice('/theme'.length).trim()
      const target = arg ? arg : currentTheme() === 'dark' ? 'light' : 'dark'
      const applied = setTheme(target)
      if (!applied) { note(`未知主题：${arg}（可选：${themeNames.join(' / ')}）`); return }
      transcript.invalidate()
      picker.refresh()
      writeTuiPreferences(source.configDir, { theme: applied }, true)
      transcript.block(width => [
        '',
        truncateToWidth(`  ${mint('✓')} 主题已切换为 ${bold(applied)}  ${themeSwatches()}  ${quiet(applied === 'dark' ? '曜石暖灰 · 翡翠绿' : '暖宣纸调 · 深松绿')}`, width),
      ])
      scroll.scrollToEnd(); render(); return
    }
    if (text === '/status') {
      const badge = transcript.usageBadge()
      const meter = transcript.usageMeter(8)
      const usageDisplay = badge ? (meter ? `${meter}  ${fgStyle('fg')(badge)}` : fgStyle('fg')(badge)) : quiet('暂无（发送一轮后显示）')
      const rows = [
        { label: '会话 ID', value: fgStyle('fg')(session.id) },
        { label: '标题', value: fgStyle('fg')(session.title || '未命名') },
        { label: '工作区', value: `${fgStyle('fg')(workspace)}${preset ? quiet('  /  预设 ') + fgStyle('accentSoft')(preset) : ''}` },
        { label: '模型', value: fgStyle('accentSoft')(session.modelId ?? '未指定') },
        { label: '用量', value: usageDisplay },
        { label: '思考', value: `${transcript.showThinking ? mint('已展开') : quiet('已收起')}  ${muted(session.openAIThinkingLevel ?? '跟随默认')}` },
        { label: '过程', value: `${transcript.showTools ? mint('已展开') : quiet('已收起')}  ${quiet('·  事件明细 ' + (showDetails ? '开启' : '关闭'))}` },
        { label: '权限', value: session.permissionMode ? permissionStyle(session.permissionMode)(permissionLabel[session.permissionMode] ?? session.permissionMode) : quiet('跟随预设') },
      ]
      transcript.block(width => formatStatusCard(width, '会话状态', rows, {
        titleRight: modeLabelText() || undefined,
        footer: session.id ? `续接此会话：profer -r ${session.id}` : undefined,
      }))
      scroll.scrollToEnd(); render(); return
    }
    if (text === '/events') { showDetails = !showDetails; okNote(`事件明细已${showDetails ? '开启' : '关闭'}`); return }
    if (text === '/hotkeys') {
      transcript.block(width => formatHotkeysCard(width))
      scroll.scrollToEnd(); render(); return
    }
    if (text === '/export' || text.startsWith('/export ')) {
      const arg = text.slice('/export'.length).trim()
      try {
        const target = await exportMarkdown(arg)
        okNote(`已导出 ${target}`)
      } catch (error) { note(`导出失败：${errorText(error)}`) }
      return
    }
    if (text === '/copy') { await copyLastAnswer(); return }
    if (text === '/clone') {
      // /clone：不选截断点，直接复制当前全部历史到新会话（等价 `/fork` 选最后一条）。
      if (!session.id) { note('还没有会话可分叉'); return }
      try {
        selecting = true
        const created = await app.sessions.fork(session.id)
        await load(created)
        okNote(`已分叉为新会话：${created.title || created.id.slice(0, 8)}`)
      } catch (error) { note(`分叉失败：${errorText(error)}`) }
      finally { selecting = false; render() }
      return
    }
    if (text === '/name' || text.startsWith('/name ') || text === '/rename' || text.startsWith('/rename ')) {
      // 对齐 pi CLI 的 /name：改会话显示名（与桌面标题同一字段，写 titleLockedAt 防止自动命名覆盖）。
      const title = text.replace(/^\/(?:name|rename)\s*/, '').trim()
      if (!session.id) { note('还没有会话，先用 /sessions 或 /new'); return }
      if (!title) { note('用法：/name 新的会话标题（最多 200 字）'); return }
      if (title.length > 200) { note('标题不能超过 200 字'); return }
      try {
        await load(await app.sessions.configure(session.id, { title }, session.revision ?? 0))
        okNote(`会话已重命名为：${session.title}`)
      } catch (error) { note(`重命名失败：${errorText(error)}`) }
      return
    }
    if (text === '/help') {
      const foot = demo
        ? '离线演示：1 读文件 · 2 问答 · 3 测试停止 · 4 查询试用编号（可试试 /skill:ticket-check）'
        : `续接此会话：--resume ${session.id}`
      transcript.block(width => [...formatHelpCard(width, foot), ...formatHotkeysCard(width)])
      scroll.scrollToEnd(); render(); return
    }
    if (!session.id) { await picker.open('/workspace'); return }
    // /compact 交给宿主执行：Pi 适配器识别整条消息为 /compact 时走原生 session.compact()，
    // `/compact <说明>` 的说明会作为自定义摘要指令传给 Pi。
    if (/^\/compact(?:\s|$)/.test(text.trim())) { await execute(text.trim()); return }
    if (/^\/[a-z]+(?:\s|$)/.test(text)) {
      const cmdToken = text.trim().split(/\s+/)[0]!
      const suggestion = closestCommand(cmdToken, helpItems.map(([name]) => name))
      note(suggestion ? `没有这个命令：${cmdToken}。你是想输入 ${suggestion} 吗？输入 /help 查看全部命令。` : '没有这个命令，输入 /help 查看。')
      return
    }
    const action = demo && transcript.empty && !text ? demos[transcript.choice] : demo && /^[1-9]$/.test(text) ? demos[Number(text) - 1] : undefined
    if (action || text) await execute(action?.[1] ?? text)
  }
  function stop() {
    stopping = true
    if (!exiting) restoreDraft(...takeQueued())
    void active?.cancel().catch(err => note(errorText(err)))
    render()
  }
  function quit() {
    exiting = true
    if (busy && (!app.follow || source.embedded)) stop()
    else done()
  }
  let editing = false
  async function cycleModel() {
    if (!session.id || busy) return
    try {
      const catalog = await app.sessions.catalog(session.id)
      const models = catalog.models
      if (models.length < 2) { note('当前只有 1 个可用模型'); return }
      const index = models.findIndex(m => m.channelId === session.channelId && m.modelId === session.modelId)
      const next = models[(index + 1) % models.length]!
      if (busy) { note('执行中不能切换模型'); return }
      selecting = true
      try {
        await load(await app.sessions.configure(session.id, { channelId: next.channelId, modelId: next.modelId }, session.revision ?? 0))
        okNote(`模型已切换为 ${next.channelName} / ${next.name ?? next.modelId}`)
      } finally { selecting = false; render() }
    } catch (error) { note(errorText(error)) }
  }

  async function copyLastAnswer() {
    const text = transcript.lastAnswer()
    if (!text) { note('还没有可复制的助手回复'); return }
    const result = await copyToClipboard(text)
    if (!result.ok) { note(`复制失败：${result.message}`); return }
    const how = result.via === 'osc52' ? '终端剪贴板（OSC 52）' : result.via === 'command' ? result.command : '系统剪贴板'
    okNote(`已复制最后一条回复（${how}，${text.length} 字）`)
  }

  /** Shift+Tab：循环切换审批模式（对齐 Claude Code 手感，立即生效）。 */
  async function cyclePermission() {
    if (!session.id || busy) return
    if (source.readOnly) { note('桌面只读，不能切换审批模式。'); return }
    try {
      const catalog = await app.sessions.catalog(session.id)
      const options = catalog.permission.options
      if (!options.length) { note('当前宿主没有可切换的审批模式'); return }
      const current = catalog.permission.mode ?? session.permissionMode
      if (options.length < 2) {
        note(`当前预设仅允许「${permissionLabel[current ?? options[0]!] ?? options[0]}」，可用 /preset 切换预设`)
        return
      }
      const next = options[(options.indexOf(current!) + 1) % options.length]!
      selecting = true
      try {
        await load(await app.sessions.configure(session.id, { permissionMode: next }, session.revision ?? 0))
        okNote(`权限模式：${permissionLabel[next] ?? next}（Shift+Tab 循环，/permission 可选）`)
      } finally { selecting = false; render() }
    } catch (error) { note(errorText(error)) }
  }

  async function setThinkingArg(raw: string) {
    const catalog = await app.sessions.catalog(session.id)
    const options = catalog.thinking.options
    if (!options.length) { note('当前模型没有可选的推理档位'); return }
    const lower = raw.toLowerCase()
    const target = ['default', 'auto', '默认', '跟随默认'].includes(lower)
      ? null
      : options.find(level => level.toLowerCase() === lower)
    if (target === undefined) {
      note(`未知推理档位：${raw}（可选：default / ${options.join(' / ')}）`)
      return
    }
    await load(await app.sessions.configure(session.id, { openAIThinkingLevel: target }, session.revision ?? 0))
    okNote(`推理档位：${target ?? '跟随默认'}（Shift+↑/↓ 调节，/thinking 可选）`)
  }

  /** Shift+Up / Shift+Down：在「跟随默认 → 可选档位…」间逐档升高或降低（对齐 Claude Code）。 */
  async function stepThinking(delta: 1 | -1) {
    if (!session.id || busy) return
    if (source.readOnly) { note('桌面只读，不能调整推理档位。'); return }
    try {
      const catalog = await app.sessions.catalog(session.id)
      const options = catalog.thinking.options
      if (!options.length) { note('当前模型没有可选的推理档位'); return }
      const current = session.openAIThinkingLevel ?? null
      const order: (typeof current)[] = [null, ...options]
      const currentIdx = Math.max(0, order.indexOf(current))
      const nextIdx = Math.max(0, Math.min(order.length - 1, currentIdx + delta))
      const next = order[nextIdx]!
      if (nextIdx === currentIdx) {
        note(delta > 0 ? `已到最高推理档位：${next ?? '跟随默认'}` : '已是默认推理档位')
        return
      }
      selecting = true
      try {
        await load(await app.sessions.configure(session.id, { openAIThinkingLevel: next }, session.revision ?? 0))
        okNote(`推理档位：${next ?? '跟随默认'}（Shift+↑/↓ 调节，/thinking 可选）`)
      } finally { selecting = false; render() }
    } catch (error) { note(errorText(error)) }
  }

  // DECSCUSR：请求闪烁竖线；退出或交给外部编辑器时恢复终端默认样式。
  function startScreen() {
    ui.start()
    ui.terminal.write('\x1b[5 q')
  }
  function stopScreen(preserveScreen = false) {
    ui.terminal.write('\x1b[0 q')
    ui.stop({ preserveScreen })
  }
  async function openExternalEditor() {
    if (editing || busy) return
    editing = true
    const content = editor.getExpandedText()
    let message = ''
    try {
      stopScreen()
      const result = await editInExternalEditor({ command: editorCommand(), content })
      if (result.status === 'complete') {
        if (result.content !== content) editor.setText(result.content)
        message = '外部编辑器已保存，输入未发送（Enter 发送）'
      } else {
        message = result.message
      }
    } finally {
      editing = false
      startScreen()
      ui.requestRender(true)
      if (message) note(message)
    }
  }
  // pi-tui 先清空编辑器再同步调用 onSubmit。回复只绑定开始输入时的请求。
  let draftTarget: string | undefined
  let drafting = false
  editor.onChange = text => {
    if (!text) { drafting = false; return }
    if (!drafting) { drafting = true; draftTarget = pending[0]?.id }
  }
  editor.onSubmit = value => { void submit(value, draftTarget).catch(err => note(errorText(err))) }
  ui.addInputListener(key => {
    if (isKeyRelease(key)) return
    const up = matchesKey(key, 'up')
    if (matchesKey(key, 'ctrl+c') || (matchesKey(key, 'ctrl+d') && !editor.getText())) {
      if (busy) { if (!stopping) stop() }
      else if (editor.getText() && !picker.visible) editor.setText('')
      else quit()
    } else if (picker.visible) {
      picker.key(key)
    } else if (editor.isShowingAutocomplete() && !busy) return
    else if (matchesKey(key, 'escape')) {
      if (busy) stop()
      else editor.setText('')
    } else if (matchesKey(key, 'alt+enter') && busy && !pending.length && editor.getText()) {
      const text = editor.getExpandedText()
      editor.setText('')
      void submit(text, undefined, 'followUp').catch(err => note(errorText(err)))
    } else if (matchesKey(key, 'alt+up') && busy && !pending.length) {
      restoreDraft(...takeQueued())
    } else if ((matchesKey(key, 'ctrl+a') || matchesKey(key, 'ctrl+l')) && !editor.getText() && !busy) {
      // 输入非空时 Ctrl+A 仍交给编辑器回到行首。
      selecting = true
      void picker.open(matchesKey(key, 'ctrl+a') ? '/sessions' : '/model').finally(() => { selecting = false; render() })
    } else if (matchesKey(key, 'ctrl+p') && !editor.getText() && !busy) {
      void cycleModel()
    } else if (matchesKey(key, 'ctrl+g') && !busy) {
      void openExternalEditor()
    } else if (matchesKey(key, 'shift+tab') && !editor.getText() && !busy) {
      void cyclePermission()
    } else if ((matchesKey(key, 'shift+up') || matchesKey(key, 'shift+down')) && !editor.getText() && !busy) {
      void stepThinking(matchesKey(key, 'shift+up') ? 1 : -1)
    } else if (matchesKey(key, 'ctrl+x') && !editor.getText()) {
      void copyLastAnswer()
    } else if (matchesKey(key, 'ctrl+t') && !editor.getText()) {
      const on = transcript.toggleThinking()
      if (!source.readOnly) writeTuiPreferences(source.configDir, { showThinking: on }, true)
      note(`思考块已${on ? '展开' : '收起'}（Ctrl+T 切换）`)
    } else if (matchesKey(key, 'ctrl+o') && !editor.getText()) {
      const on = transcript.toggleTools()
      if (!source.readOnly) writeTuiPreferences(source.configDir, { showTools: on }, true)
      scroll.scrollToEnd()
    } else if (demo && transcript.empty && !editor.getText() && (up || matchesKey(key, 'down'))) {
      transcript.choice = (transcript.choice + (up ? demos.length - 1 : 1)) % demos.length
    } else if (matchesKey(key, 'enter') && !editor.getText() && demo && transcript.empty) {
      void submit('').catch(err => note(errorText(err)))
    } else return
    render()
    return { consume: true }
  })
  // 全屏默认会先截走 Home/End，输入时应交给编辑器。
  const bindings = getKeybindings()
  const previousKeys = bindings.getUserBindings()
  bindings.setUserBindings({ ...previousKeys, 'tui.altScreen.top': [], 'tui.altScreen.bottom': [] })
  // signal-exit 会在只剩自己的监听器时重发信号；保留监听器直到 finally，避免提前终止、遗留写锁。
  process.on('SIGTERM', quit)
  process.on('SIGHUP', quit)
  process.on('SIGINT', quit)
  try {
    startScreen()
    ui.terminal.setTitle('Profer · Agent 终端')
    // run 的位置参数是首条模型输入，不作为 /export 等终端命令执行；保留后续交互。
    if (initialPrompt) {
      if (command || source.readOnly || pending.length || following?.running || disconnected) {
        restoreDraft(initialPrompt)
        note('首条输入已保留，确认会话后请按 Enter 发送。')
      } else void execute(initialPrompt).catch(err => note(errorText(err)))
    }
    await finished
  } finally {
    clearTimeout(refreshTimer)
    watch?.abort()
    unsubscribeStatus?.()
    bindings.setUserBindings(previousKeys)
    source.changed = source.dropped = undefined
    stopScreen(true)
    process.off('SIGINT', quit)
    process.off('SIGHUP', quit)
    process.off('SIGTERM', quit)
  }
}

export async function launch(ctx: CommandContext, offline: boolean, initialPrompt?: string) {
  const previous = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug }
  // 全屏期间日志不覆盖输入区，启动/运行错误经 API 回传。
  console.log = console.info = console.debug = console.warn = console.error = () => {}
  let source: TerminalSource | undefined
  try {
    source = await openSource(ctx, offline)
    const { session, command, workspaceName } = await initialSession(source, ctx.args.flags)
    await screen(source, session, command, workspaceName, initialPrompt)
  } catch (error) {
    throw new Error(plain(errorText(error)))
  } finally {
    try { await source?.app.close(); await source?.demo?.dispose() }
    finally { Object.assign(console, previous) }
  }
}
