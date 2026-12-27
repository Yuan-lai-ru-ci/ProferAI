import { stripVTControlCharacters } from 'node:util'
import { Markdown, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component } from '@earendil-works/pi-tui'
import { highlightCode, highlightDiffLine, looksLikeDiff } from './highlight'
import {
  brandMark,
  card,
  contextMeter,
  fgStyle,
  getActiveTheme,
  keycap,
  paint,
  rule,
  setActiveTheme,
  sgr,
  SPLASH_TIPS,
  surfaceLine,
  themeNames,
  timeGreeting,
  type Palette,
  type ThemeName,
} from './palette'

export { themeNames, type ThemeName } from './preferences'

/** 切换调色板；返回实际生效的主题名，未知名称返回 undefined。 */
export function setTheme(name: string): ThemeName | undefined {
  return setActiveTheme(name)
}
export function currentTheme(): ThemeName {
  return getActiveTheme()
}

export const mint = fgStyle('accent')
export const accentSoft = fgStyle('accentSoft')
export const fgText = fgStyle('fg')
export const muted = fgStyle('muted')
export const quiet = fgStyle('quiet')
export const borderColor = fgStyle('border')
export const amber = fgStyle('amber')
export const purple = fgStyle('purple')
export const infoColor = fgStyle('info')
export const error = fgStyle('error')
export const bold = sgr.bold
export const italic = sgr.italic
export const selected = (text: string) => paint(text, { fg: 'selectedFg', bg: 'selectedBg', bold: true })

export const plain = (value: string) => stripVTControlCharacters(value).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, ' ')
export const component = (render: Component['render']): Component => ({ render, invalidate() {} })

const markdownTheme = {
  heading: (text: string) => paint(text, { fg: 'accent', bold: true }),
  link: (text: string) => fgStyle('info')(text),
  linkUrl: (text: string) => fgStyle('quiet')(text),
  code: (text: string) => paint(text, { fg: 'accentText', bg: 'codeBg' }),
  codeBlock: (text: string) => fgStyle('fg')(text),
  codeBlockBorder: (text: string) => fgStyle('border')(text),
  codeBlockIndent: '  ',
  highlightCode,
  quote: (text: string) => paint(text, { fg: 'muted', italic: true }),
  quoteBorder: (text: string) => fgStyle('purple')(text),
  hr: (text: string) => fgStyle('border')(text),
  listBullet: (text: string) => fgStyle('accent')(text),
  bold: sgr.bold,
  italic: sgr.italic,
  strikethrough: sgr.strike,
  underline: sgr.underline,
}

export const demos = [
  ['读取示例文件', '读取 brief.md，列出验收项', '真实调用 Read 工具'],
  ['向我提问', '请问我想用哪种汇报方式', '选择答案，继续执行'],
  ['中途停止', '等待 6 秒', '按 Esc 取消这次运行'],
  ['查询试用编号', '/skill:ticket-check', '全局 Skill 调用本机 MCP'],
] as const

export function bar(width: number, left: string, right: string): string {
  const gap = width - visibleWidth(left) - visibleWidth(right)
  return gap < 2 ? truncateToWidth(left, width) : left + ' '.repeat(gap) + right
}

/** 根据工具名返回克制、单宽可靠的语义图标。 */
export function toolIcon(name: string): string {
  const lower = name.toLowerCase()
  if (lower.includes('__')) return '⬡'
  if (lower === 'read' || lower.includes('view') || lower.includes('cat')) return '≡'
  if (lower === 'write' || lower === 'edit' || lower.includes('patch') || lower.includes('replace')) return '±'
  if (lower === 'bash' || lower === 'shell' || lower === 'exec' || lower.includes('cmd')) return '$'
  if (lower === 'grep' || lower === 'glob' || lower.includes('search') || lower.includes('find')) return '⌕'
  if (lower.includes('ask') || lower.includes('question')) return '?'
  if (lower.includes('skill')) return '✦'
  if (lower.includes('web') || lower.includes('fetch') || lower.includes('http')) return '↗'
  return '◈'
}

function padRightVisible(text: string, target: number): string {
  return text + ' '.repeat(Math.max(0, target - visibleWidth(text)))
}

export interface WelcomeOptions {
  workspace?: string
  model?: string
  modeLabel?: string
  permissionLabel?: string
  permissionMode?: string
  version?: string
  userName?: string
  tipIndex?: number
  hour?: number
}

const DEMO_ICONS = ['≡', '?', '■', '✦'] as const
const BRAND_WORDMARK = 'P  R  O  F  E  R'

function centerIn(text: string, target: number): string {
  const gap = Math.max(0, Math.floor((target - visibleWidth(text)) / 2))
  return ' '.repeat(gap) + text
}

function demoRow(span: number, index: number, active: boolean, compact: boolean): string {
  const [label, , detail] = demos[index]!
  const num = String(index + 1)
  if (compact) {
    const line = active
      ? `${mint('▌')} ${mint(bold('›  ' + num))}  ${paint(label, { fg: 'selectedFg', bold: true })}`
      : `     ${quiet(num)}  ${fgText(bold(label))}`
    return active ? surfaceLine(span, line, 'selectedBg', 'selectedFg') : line
  }
  const icon = active ? mint(DEMO_ICONS[index]!) : quiet(DEMO_ICONS[index]!)
  const labelStyled = padRightVisible(active ? paint(label, { fg: 'selectedFg', bold: true }) : fgText(bold(label)), 14)
  const detailStyled = active ? fgText(detail) : muted(detail)
  const marker = active ? `${mint('▌')} ${mint(bold('›  ' + num))}` : `     ${quiet(num)}`
  const line = `${marker}   ${icon}  ${labelStyled}  ${detailStyled}`
  return active ? surfaceLine(span, line, 'selectedBg', 'selectedFg') : truncateToWidth(line, span)
}

/** 欢迎页与对话共用滚动区，固定输入栏不随消息滚走。按终端口径切换 Swiss 扉页 / 居中印章 / 紧凑布局。 */
export function welcome(width: number, rows: number, demo: boolean, choice: number, info: WelcomeOptions = {}): string[] {
  const bronze = fgStyle('bronze')
  const paper = fgStyle('paper')
  const isLight = getActiveTheme() === 'light'
  const cmdStyle = (cmd: string) => isLight ? paint(cmd, { fg: 'accent', bold: true }) : mint(cmd)
  const tipText = SPLASH_TIPS[Math.abs(info.tipIndex ?? 0) % SPLASH_TIPS.length]!
  const userName = info.userName ? plain(info.userName).replace(/\s+/g, ' ').trim() : ''
  const greetBase = `${timeGreeting(info.hour)}，今天想做点什么？`
  const greeting = demo ? '今天想做点什么？' : userName ? `${userName}，${greetBase}` : greetBase
  const rightTag = demo
    ? paint('离线演示', { fg: 'bronze', bold: true })
    : info.version ? quiet(`v${info.version}`) : ''

  const lines: string[] = []
  let blockWidth = Math.min(width, 64)

  if (width >= 76 && rows >= 22) {
    // Tier 1：Swiss 扉页（左 10×5 品牌徽记，右字标锁齐字帽线与基线，下方无框 T 型双栏索引）
    const span = width >= 104 ? 68 : Math.min(64, width - 8)
    blockWidth = span
    const mark = brandMark()
    const rw = span - 14
    const headGap = Math.max(2, rw - visibleWidth(BRAND_WORDMARK) - visibleWidth(rightTag))
    const subtitle = demo
      ? muted('脚本模型驱动  ·  无需 API Key  ·  可随时 Esc 中断')
      : `${bronze('◇')} ${bronze(tipText)}`
    const lockupRight = [
      `${paper(bold(BRAND_WORDMARK))}${' '.repeat(headGap)}${rightTag}`,
      borderColor('─'.repeat(rw)),
      truncateToWidth(paint(greeting, { fg: 'fg', bold: true }), rw),
      '',
      truncateToWidth(subtitle, rw),
    ]
    for (let i = 0; i < 5; i++) lines.push(`${mark[i]!}    ${lockupRight[i]!}`)
    lines.push('')
    if (rows >= 26) lines.push('')

    if (demo) {
      lines.push(borderColor('─'.repeat(span)))
      lines.push('')
      for (let i = 0; i < demos.length; i++) lines.push(demoRow(span, i, i === choice, false))
      lines.push('')
      lines.push(borderColor('─'.repeat(span)))
      const hint = `${keycap('↑↓')} ${muted('选择')}   ${quiet('·')}   ${keycap('Enter', true)} ${muted('运行')}   ${quiet('·')}   ${keycap('1–4', true)} ${muted('直达')}   ${quiet('·')}   ${cmdStyle('/help')} ${quiet('全部命令')}`
      lines.push(truncateToWidth(hint, span))
    } else {
      const leftW = Math.floor(span / 2) - 1
      const rightW = span - leftW - 1
      const leftItems: readonly (readonly [string, string])[] = [
        ['/resume', '续接历史会话'],
        ['/sessions', '浏览全部会话'],
        ['/model', '切换模型与推理'],
        ['/preset', '切换工作预设'],
      ]
      const rightItems: readonly (readonly [string, string])[] = [
        ['Shift+Tab', '循环审批模式'],
        ['Shift+↑/↓', '调节推理档位'],
        ['Ctrl+O', '展开执行过程'],
        ['Ctrl+T', '展开思考内容'],
      ]
      lines.push(borderColor('─'.repeat(leftW) + '┬' + '─'.repeat(rightW)))
      lines.push(' '.repeat(leftW) + borderColor('│'))
      for (let i = 0; i < 4; i++) {
        const [cmd, desc] = leftItems[i]!
        const [key, kdesc] = rightItems[i]!
        const l = padRightVisible(`${padRightVisible(cmdStyle(cmd), 11)}${muted(desc)}`, leftW)
        const r = `${padRightVisible(keycap(key), 12)}${muted(kdesc)}`
        lines.push(truncateToWidth(`${l}${borderColor('│')}   ${r}`, span))
      }
      lines.push('')
      const footerHints = `${keycap('Ctrl+A')} ${muted('会话')} ${quiet('·')} ${keycap('Ctrl+L')} ${muted('模型')} ${quiet('·')} ${cmdStyle('/skills')} ${quiet('·')} ${cmdStyle('/mcp')} ${quiet('·')} ${cmdStyle('/theme')} ${quiet('·')} ${cmdStyle('/help')}`
      const footerCompact = `${keycap('Ctrl+A')} ${muted('会话')} ${quiet('·')} ${keycap('Ctrl+L')} ${muted('模型')} ${quiet('·')} ${cmdStyle('/skills')} ${quiet('·')} ${cmdStyle('/mcp')} ${quiet('·')} ${cmdStyle('/help')}`
      lines.push(truncateToWidth(visibleWidth(footerHints) <= span ? footerHints : footerCompact, span))
    }
  } else if (width >= 54 && rows >= 23) {
    // Tier 2：居中建筑印章（适合 54–75 列中等窗口）
    const span = Math.min(width - 4, 58)
    blockWidth = span
    const mark = brandMark()
    for (const row of mark) lines.push(centerIn(row, span))
    lines.push('')
    const wordLine = demo ? `${paper(bold(BRAND_WORDMARK))}  ${quiet('·')}  ${paint('离线演示', { fg: 'bronze', bold: true })}` : paper(bold(BRAND_WORDMARK))
    lines.push(centerIn(wordLine, span))
    lines.push('')
    lines.push(centerIn(truncateToWidth(paint(greeting, { fg: 'fg', bold: true }), span), span))
    lines.push(centerIn(truncateToWidth(demo ? muted('脚本模型驱动 · 真实工具链路') : `${bronze('◇')} ${bronze(tipText)}`, span), span))
    lines.push('')

    if (demo) {
      lines.push(borderColor('─'.repeat(span)))
      for (let i = 0; i < demos.length; i++) lines.push(demoRow(span, i, i === choice, false))
      lines.push(borderColor('─'.repeat(span)))
      lines.push(centerIn(`${keycap('↑↓')} ${muted('选择')}  ${quiet('·')}  ${keycap('Enter', true)} ${muted('运行')}  ${quiet('·')}  ${keycap('1–4', true)} ${muted('直达')}`, span))
    } else {
      const leftW = Math.floor(span / 2) - 1
      const rightW = span - leftW - 1
      const leftItems: readonly (readonly [string, string])[] = [
        ['/resume', '续接会话'],
        ['/sessions', '全部会话'],
        ['/model', '模型推理'],
        ['/preset', '切换预设'],
      ]
      const rightItems: readonly (readonly [string, string])[] = [
        ['Shift+Tab', '审批模式'],
        ['Shift+↑/↓', '推理档位'],
        ['Ctrl+O', '执行过程'],
        ['Ctrl+T', '思考内容'],
      ]
      lines.push(borderColor('─'.repeat(leftW) + '┬' + '─'.repeat(rightW)))
      for (let i = 0; i < 4; i++) {
        const [cmd, desc] = leftItems[i]!
        const [key, kdesc] = rightItems[i]!
        const l = padRightVisible(`${padRightVisible(cmdStyle(cmd), 10)}${muted(desc)}`, leftW)
        const r = `${padRightVisible(keycap(key), 11)}${muted(kdesc)}`
        lines.push(truncateToWidth(`${l}${borderColor('│')}  ${r}`, span))
      }
      lines.push('')
      lines.push(centerIn(`${cmdStyle('/skills')} ${muted('技能')}  ${quiet('·')}  ${cmdStyle('/mcp')} ${muted('工具')}  ${quiet('·')}  ${cmdStyle('/theme')} ${muted('主题')}  ${quiet('·')}  ${cmdStyle('/help')} ${muted('全部')}`, span))
    }
  } else {
    // Tier 3：紧凑模式（窄屏 <54 列或矮屏 <22 行）
    const span = Math.max(16, Math.min(width - 2, 48))
    blockWidth = span
    const ver = demo ? '  ' + paint('离线演示', { fg: 'bronze', bold: true }) : info.version ? '  ' + quiet(`v${info.version}`) : ''
    lines.push(centerIn(mint(bold('◆ PROFER')) + ver, span))
    lines.push('')
    lines.push(centerIn(truncateToWidth(paint(greeting, { fg: 'fg', bold: true }), span), span))
    lines.push('')
    if (demo) {
      for (let i = 0; i < demos.length; i++) lines.push(demoRow(span, i, i === choice, width < 44))
      lines.push('')
      const hint = width < 44
        ? muted('↑ ↓ 选择，回车运行（') + keycap('1–4', true) + muted('）')
        : `${keycap('↑↓')} ${muted('选择')}  ${quiet('·')}  ${keycap('Enter', true)} ${muted('运行')}  ${quiet('·')}  ${keycap('1–4', true)} ${muted('直达')}`
      lines.push(centerIn(truncateToWidth(hint, span), span))
    } else {
      lines.push(centerIn(truncateToWidth(muted('Shift+Tab 审批 · Shift+↑/↓ 推理'), span), span))
      lines.push(centerIn(truncateToWidth(`${cmdStyle('/resume')} ${muted('续接')}  ${quiet('·')}  ${cmdStyle('/help')} ${muted('全部命令')}`, span), span))
    }
  }

  const pad = ' '.repeat(Math.max(0, Math.floor((width - blockWidth) / 2)))
  const availableRows = Math.max(0, rows - 7)
  const top = Math.max(0, Math.floor((availableRows - lines.length) * 0.45))
  return [...Array<string>(top).fill(''), ...lines.map(line => line ? truncateToWidth(pad + line, width) : '')]
}

/** 快捷键分组定义（供分类卡片使用）。 */
export const hotkeyGroups: readonly { title: string; items: readonly (readonly [string, string])[] }[] = [
  {
    title: '发送与编辑',
    items: [
      ['Enter', '发送 / 独立 Pi 执行中调整方向'],
      ['Alt+Enter', '在当前任务结束后跟进'],
      ['Ctrl+J', '换行（支持多行粘贴）'],
      ['Ctrl+G', '外部编辑器编辑输入'],
      ['Alt+Up', '取回全部排队消息'],
      ['Esc', '停止并取回队列 / 取消选择'],
      ['Ctrl+C', '停止 / 清空输入 / 空闲时退出'],
      ['Ctrl+D', '输入为空时退出'],
    ],
  },
  {
    title: '导航与视图',
    items: [
      ['PgUp / PgDn', '向上 / 向下翻页'],
      ['Ctrl+Shift+F', '在对话记录中搜索'],
      ['Ctrl+O', '展开或收起执行过程'],
      ['Ctrl+T', '展开或收起思考块'],
      ['Ctrl+X', '复制最后一条回复'],
      ['↑ ↓', '历史 / 菜单选择 / 欢迎页选项'],
    ],
  },
  {
    title: '快捷切换与补全',
    items: [
      ['Ctrl+A', '全部会话 / 历史列表切换范围'],
      ['Ctrl+L', '打开模型选择（←/→ 调推理）'],
      ['Ctrl+P', '切换到下一个模型'],
      ['Shift+Tab', '循环审批模式'],
      ['Shift+↑/↓', '调节推理档位'],
      ['/', '命令补全'],
      ['@', '工作区文件路径补全'],
      ['Tab', '接受补全'],
    ],
  },
]

/** 快捷键表（保留扁平导出兼容现有测试与脚本调用）。 */
export const hotkeyLines = [
  '  Enter        发送 / 独立 Pi 执行中调整方向',
  '  Alt+Enter    在当前任务结束后跟进',
  '  Ctrl+J       换行',
  '  Esc          停止并取回排队消息 / 取消选择',
  '  Ctrl+C       停止并取回队列 / 清空输入 / 空闲时退出',
  '  Ctrl+D       输入为空时退出',
  '  Ctrl+A       空输入打开全部会话，历史列表切换范围',
  '  Ctrl+T       展开或收起思考块',
  '  Ctrl+O       展开或收起执行过程',
  '  Ctrl+L       打开模型选择（←/→ 调推理）',
  '  Ctrl+P       切换到下一个模型',
  '  Ctrl+G       外部编辑器编辑输入',
  '  Ctrl+X       复制最后一条回复',
  '  Shift+Tab    循环审批模式',
  '  Shift+↑/↓    调节推理档位',
  '  Alt+Up       取回全部排队消息',
  '  PgUp / PgDn  翻页',
  '  Ctrl+Shift+F 对话内搜索',
  '  ↑ ↓          历史 / 菜单选择 / 欢迎页选项',
  '  /            命令补全',
  '  @            工作区文件路径补全',
  '  Tab          接受补全',
] as const

/** /help 命令表：命令列宽固定，按可用宽度自动排 1～3 列，避免中文词中间折行。 */
export const helpItems = [
  ['/resume', '历史（Ctrl+A 切全部）'], ['/sessions', '全部会话'], ['/workspace', '切换工作区'],
  ['/preset', '切换预设'], ['/model', '切换渠道与模型'], ['/skills', '选择技能'],
  ['/mcp', '服务与工具'], ['/new', '新建会话'], ['/history', '回到开头'],
  ['/thinking', '选择推理档位'], ['/theme', '切换深色/浅色调色板'], ['/compact', '压缩上下文，可加说明'],
  ['/copy', '复制最后一条回复'], ['/name', '重命名当前会话'],
  ['/fork', '从某条回复分叉会话'], ['/clone', '复制全部历史到新会话'],
  ['/rewind', '回退对话到某条回复'], ['/permission', '切换权限模式'],
  ['/export', '导出会话 Markdown'], ['/events', '事件明细'], ['/status', '会话与用量'],
  ['/reply', '回答共享会话请求'], ['/hotkeys', '快捷键表'], ['/help', '帮助'], ['/quit', '退出'],
] as const

export const helpGroups: readonly { title: string; commands: readonly string[] }[] = [
  { title: '会话与历史', commands: ['/resume', '/sessions', '/new', '/name', '/fork', '/clone', '/rewind', '/export'] },
  { title: '工作区与模型', commands: ['/workspace', '/preset', '/model', '/thinking', '/permission', '/skills', '/mcp'] },
  { title: '视图与辅助', commands: ['/compact', '/copy', '/history', '/status', '/events', '/theme', '/reply', '/hotkeys', '/help', '/quit'] },
]

export function helpLines(width: number): string {
  const usable = Math.max(10, width - 5)
  const cellText = ([cmd, text]: readonly [string, string]) => `${mint(cmd.padEnd(11))}${muted(text)}`.trimEnd()
  const lines: string[] = []
  let row: string[] = []
  let rowWidth = 0
  const flush = () => { if (row.length) { lines.push(row.join('  ')); row = []; rowWidth = 0 } }
  for (const item of helpItems) {
    const cell = cellText(item)
    const cellWidth = visibleWidth(cell)
    // 最多 3 列，且总宽不超过可用宽度；单格超宽时单独一行并截断，保证不溢出。
    if (row.length && (row.length >= 3 || rowWidth + 2 + cellWidth > usable)) flush()
    if (cellWidth > usable) { lines.push(truncateToWidth(cell, usable)); continue }
    row.push(cell)
    rowWidth += (row.length > 1 ? 2 : 0) + cellWidth
  }
  flush()
  return lines.join('\n')
}

/** 渲染分组命令卡片（用于 TUI 内 /help）。 */
export function formatHelpCard(width: number, footerNote?: string): string[] {
  const cardWidth = Math.max(24, Math.min(width - 4, 96))
  const innerWidth = cardWidth - 4
  const map = new Map<string, readonly [string, string]>(helpItems.map(item => [item[0], item]))
  const body: string[] = []
  const twoCol = innerWidth >= 66
  const colWidth = twoCol ? Math.floor((innerWidth - 3) / 2) : innerWidth

  for (const [gi, group] of helpGroups.entries()) {
    if (gi > 0) body.push('')
    body.push(paint(group.title, { fg: 'accentSoft', bold: true }))
    const entries = group.commands.map(cmd => map.get(cmd)).filter((x): x is readonly [string, string] => !!x)
    const formatEntry = ([cmd, desc]: readonly [string, string]) => `${mint(cmd.padEnd(12))}${muted(desc)}`
    if (twoCol) {
      for (let i = 0; i < entries.length; i += 2) {
        const left = padRightVisible(formatEntry(entries[i]!), colWidth)
        const right = entries[i + 1] ? formatEntry(entries[i + 1]!) : ''
        body.push(right ? `${left}   ${right}` : left)
      }
    } else {
      for (const entry of entries) body.push(formatEntry(entry))
    }
  }

  if (footerNote) {
    body.push('', rule(innerWidth, '', 'border'), quiet(footerNote))
  }
  return ['', ...card(cardWidth, body, { title: '命令参考', titleRight: '/hotkeys 快捷键', titleTone: 'accent', paddingX: 1 }).map(line => '  ' + line)]
}

/** 渲染分组快捷键卡片（用于 TUI 内 /hotkeys 与 /help）。 */
export function formatHotkeysCard(width: number): string[] {
  const cardWidth = Math.max(24, Math.min(width - 4, 96))
  const innerWidth = cardWidth - 4
  const body: string[] = []
  const twoCol = innerWidth >= 78
  const colWidth = twoCol ? Math.floor((innerWidth - 3) / 2) : innerWidth

  for (const [gi, group] of hotkeyGroups.entries()) {
    if (gi > 0) body.push('')
    body.push(paint(group.title, { fg: 'accentSoft', bold: true }))
    const formatItem = ([key, desc]: readonly [string, string]) => `${padRightVisible(keycap(key, false), 14)}${muted(desc)}`
    if (twoCol) {
      for (let i = 0; i < group.items.length; i += 2) {
        const left = padRightVisible(formatItem(group.items[i]!), colWidth)
        const right = group.items[i + 1] ? formatItem(group.items[i + 1]!) : ''
        body.push(right ? `${left}   ${right}` : left)
      }
    } else {
      for (const item of group.items) body.push(formatItem(item))
    }
  }
  return ['', ...card(cardWidth, body, { title: '快捷键', titleTone: 'info', paddingX: 1 }).map(line => '  ' + line)]
}

/** 渲染对齐的键值状态卡片（用于 /status 与交互提示）。 */
export function formatStatusCard(
  width: number,
  title: string,
  rows: readonly { label: string; value: string }[],
  opts: { titleRight?: string; footer?: string; border?: keyof Palette; titleTone?: keyof Palette } = {},
): string[] {
  const cardWidth = Math.max(24, Math.min(width - 4, 88))
  const labelWidth = Math.min(12, Math.max(...rows.map(r => visibleWidth(r.label)), 4) + 2)
  const body = rows.map(row => `${padRightVisible(muted(row.label), labelWidth)}${row.value}`)
  if (opts.footer) {
    body.push('', rule(cardWidth - 4, '', 'border'), quiet(opts.footer))
  }
  return ['', ...card(cardWidth, body, { title, titleRight: opts.titleRight, border: opts.border ?? 'border', titleTone: opts.titleTone ?? 'accent', paddingX: 1 }).map(line => '  ' + line)]
}

/** 渲染带颜色与圆角框的交互请求卡片（审批 / 计划 / 提问）。 */
export function formatRequestCard(
  width: number,
  title: string,
  lines: string[],
  options: string[],
  tone: 'amber' | 'info' = 'amber',
): string[] {
  const cardWidth = Math.max(24, Math.min(width - 4, 92))
  const body = [
    ...lines,
    ...(options.length ? [options.map(opt => paint(opt, { fg: tone, bold: true })).join(quiet('  ·  '))] : []),
  ]
  return card(cardWidth, body, { title, border: tone, titleTone: tone, paddingX: 1 }).map(line => '  ' + line)
}

type Block = { type: string; text?: string; thinking?: string; name?: string; id?: string; input?: Record<string, unknown>; tool_use_id?: string; is_error?: boolean; content?: unknown }
type Usage = { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number }
type Message = {
  type: string
  subtype?: string
  _partial?: boolean
  uuid?: string
  message?: { content?: Block[] | string; usage?: Usage; model?: string } | string
  usage?: Usage
  total_cost_usd?: number
  modelUsage?: Record<string, { contextWindow?: number }>
  summary?: string
  compact_error?: string
  compact_result?: string
  tool_name?: string
  decision_reason?: string
  reason?: string
}
type Tool = { name: string; path: string; status: string; started: number; ended?: number; summary?: string; detail?: string }
type ThinkingEntry = { key: string; text: string; active: boolean; closed: boolean }
type Reply = { body: Markdown; intermediate: boolean; streaming: boolean }
type Progress = { tools: Tool[]; replies: Reply[]; hasThinking: boolean }
const newProgress = (): Progress => ({ tools: [], replies: [], hasThinking: false })
type UsageState = { context?: number; window?: number; totalInput: number; totalOutput: number; cost?: number }

export function formatTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  if (count >= 1_000) return `${(count / 1_000).toFixed(1).replace(/\.0$/, '')}k`
  return String(count)
}

/** tool_result 的 content 可能是字符串或内容块数组；只取文本用于一行摘要。 */
function resultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(item => {
    if (typeof item === 'string') return item
    if (item && typeof item === 'object') {
      const record = item as Record<string, unknown>
      if (typeof record.text === 'string') return record.text
    }
    return ''
  }).join('\n')
}

function summarizeResult(content: unknown): string | undefined {
  const text = plain(resultText(content)).trim()
  const lines = text.split('\n').map(line => line.trim()).filter(Boolean)
  const first = lines[0]
  if (!first) return undefined
  const head = first.length > 96 ? first.slice(0, 95) + '…' : first
  return lines.length > 1 ? `${lines.length} 行 · ${head}` : head
}

function toolBreakdown(tools: readonly Tool[]): string {
  const counts = new Map<string, number>()
  for (const tool of tools) counts.set(tool.name, (counts.get(tool.name) ?? 0) + 1)
  return [...counts.entries()].slice(0, 3).map(([name, n]) => n > 1 ? `${name}×${n}` : name).join(' · ')
}

function totalDurationLabel(tools: readonly Tool[]): string {
  const finished = tools.filter(t => t.ended !== undefined)
  if (!finished.length) return ''
  const ms = finished.reduce((sum, t) => sum + Math.max(0, (t.ended ?? t.started) - t.started), 0)
  return ms >= 100 ? `${(ms / 1000).toFixed(1)}s` : ''
}

/** 渲染期美化 Markdown 任务清单复选框（不改动代码块内文本与原始回复）。 */
function formatTaskCheckboxes(markdown: string): string {
  let inFence = false
  return markdown.split('\n').map(line => {
    if (/^\s*(?:```|~~~)/.test(line)) { inFence = !inFence; return line }
    if (inFence) return line
    return line
      .replace(/^(\s*[-*+]\s+)\[[xX]\]\s+/, '$1✓ ')
      .replace(/^(\s*[-*+]\s+)\[ \]\s+/, '$1□ ')
  }).join('\n')
}

export class Transcript implements Component {
  private entries: Component[] = []
  private tools = new Map<string, Tool>()
  private progress = newProgress()
  private current?: Reply
  private last = ''
  private thinkingEntry?: ThinkingEntry
  readonly usage: UsageState = { totalInput: 0, totalOutput: 0 }
  /** Ctrl+T / /thinking：展开或收起思考块。 */
  showThinking = false
  /** Ctrl+O：展开或收起执行过程。 */
  showTools = false
  /** 欢迎页上下文信息（仅展示用）。 */
  welcomeInfo: WelcomeOptions = {}
  choice = 0
  turns = 0
  get empty() { return this.entries.length === 0 }
  constructor(private demo: boolean, private rows: () => number) {}
  invalidate() { for (const entry of this.entries) entry.invalidate() }
  render(width: number) {
    if (this.empty) return welcome(width, this.rows(), this.demo, this.choice, this.welcomeInfo)
    return this.entries.flatMap(entry => entry.render(width))
  }
  reset() {
    this.entries = []
    this.tools.clear()
    this.progress = newProgress()
    this.current = undefined
    this.last = ''
    this.thinkingEntry = undefined
    this.usage.context = this.usage.window = this.usage.cost = undefined
    this.usage.totalInput = this.usage.totalOutput = 0
    this.turns = this.choice = 0
  }
  toggleThinking(): boolean {
    this.showThinking = !this.showThinking
    this.invalidate()
    return this.showThinking
  }
  toggleTools(): boolean {
    this.showTools = !this.showTools
    this.invalidate()
    return this.showTools
  }
  /** 最近一条助手回复的纯文本（/copy 与 Ctrl+X 用）；没有时返回空字符串。 */
  lastAnswer(): string {
    return this.last.trim()
  }
  /** 状态栏右侧的上下文徽标：有窗口时显示百分比，否则只显示读数。 */
  usageBadge(): string {
    const { context, window, totalInput, totalOutput } = this.usage
    // 读数太小（如离线脚本模型的 1 token）时不展示百分比，避免“上下文 0% · 1/1M”这类噪声。
    if (context && window && context >= 1000) return `上下文 ${Math.round(context / window * 100)}% · ${formatTokens(context)}/${formatTokens(window)}`
    if (context && context >= 1000) return `上下文 ${formatTokens(context)}`
    if (totalInput || totalOutput) return `本轮 ${formatTokens(totalInput + totalOutput)} token`
    return ''
  }
  /** 状态栏用的迷你上下文进度条（没有窗口占比时返回空串）。 */
  usageMeter(segments = 6): string {
    const { context, window } = this.usage
    if (context && window && context >= 1000) return contextMeter(context / window, segments)
    return ''
  }
  /** 插入自定义渲染块（卡片、分隔条等），避免 note() 破坏边框对齐。 */
  block(render: Component['render'], visible?: () => boolean) {
    this.entries.push(component(width => visible && !visible() ? [] : render(width)))
  }
  private observeUsage(m: Message) {
    if (m.type !== 'assistant' || m._partial || typeof m.message === 'string' || !m.message?.usage) return
    const u = m.message.usage
    const input = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)
    if (input > 0) this.usage.context = input
  }
  private observeResult(m: Message) {
    const u = m.usage
    if (u) {
      this.usage.totalInput = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)
      this.usage.totalOutput = u.output_tokens ?? 0
    }
    const window = Object.values(m.modelUsage ?? {}).find(value => typeof value?.contextWindow === 'number' && value.contextWindow > 0)?.contextWindow
    if (window) this.usage.window = window
    if (typeof m.total_cost_usd === 'number') this.usage.cost = m.total_cost_usd
  }
  private thinking(uuid: string | undefined, text: string, active: boolean) {
    const clean = plain(text).trim()
    if (!clean) return
    const key = uuid ?? ''
    let entry = this.thinkingEntry
    if (!entry || entry.key !== key || entry.closed) {
      entry = { key, text: clean, active, closed: false }
      this.thinkingEntry = entry
      const turn = this.progress
      turn.hasThinking = true
      this.entries.push(component(width => this.showThinking || !turn.tools.length ? this.renderThinking(entry!, width) : []))
      return
    }
    entry.text = clean
    entry.active = active
  }
  private renderThinking(entry: ThinkingEntry, width: number): string[] {
    const count = Array.from(entry.text).length
    const icon = entry.active ? amber('◐') : this.showThinking ? purple('▾') : quiet('▸')
    const label = entry.active
      ? amber(`思考中 · ${count} 字`)
      : this.showThinking
        ? purple(`思考 · ${count} 字`) + quiet(' · Ctrl+T 收起')
        : quiet(`思考 · ${count} 字 · Ctrl+T 展开`)
    const lines = [truncateToWidth(`  ${icon} ${label}`, width)]
    if (this.showThinking && !entry.active) {
      const wrapped = wrapTextWithAnsi(paint(entry.text, { fg: 'muted', italic: true }), Math.max(1, width - 8))
      const shown = wrapped.slice(0, 32)
      const rail = fgStyle('border')('│')
      for (const line of shown) lines.push(`    ${rail} ${line}`)
      if (wrapped.length > shown.length) lines.push(`    ${fgStyle('border')('╰')} ${quiet(`… 其余 ${wrapped.length - shown.length} 行已省略`)}`)
    }
    return lines
  }
  /** 一轮只挂一个摘要；审批、失败原因和最终答案不进入折叠区域。 */
  private renderProgress(turn: Progress, width: number) {
    const running = turn.tools.find(t => t.status === '运行中')
    const failed = turn.tools.filter(t => t.status === '失败').length
    const state = running ? amber(`● 运行中 · ${running.name}`)
      : failed ? error(`× ${failed} 次失败`)
      : turn.tools.every(t => t.status === '完成') ? mint('✓ 完成')
      : quiet('· 已结束')
    const thinking = turn.hasThinking && !this.showThinking ? quiet(' · Ctrl+T 展开思考') : ''
    const toggle = this.showTools ? '▾ 执行过程 · Ctrl+O 收起' : '▸ 执行过程 · Ctrl+O 展开'
    const breakdown = !this.showTools && !running && width >= 68 ? toolBreakdown(turn.tools) : ''
    const duration = !running && width >= 58 ? totalDurationLabel(turn.tools) : ''
    const meta = [
      `${turn.tools.length} 次工具调用`,
      breakdown ? muted(breakdown) : '',
      duration ? quiet(duration) : '',
    ].filter(Boolean).join(quiet(' · '))
    return [truncateToWidth(`  ${quiet(toggle)}${quiet(' · ')}${fgText(meta)}${quiet(' · ')}${state}${thinking}`, width)]
  }
  private addTool(tool: Tool) {
    const turn = this.progress
    // 直到出现后续工具调用，才能把之前流式显示的文字判为中间说明。
    for (const reply of turn.replies) reply.intermediate = true
    if (!turn.tools.length) this.entries.push(component(width => this.renderProgress(turn, width)))
    turn.tools.push(tool)
    this.entries.push(component(width => this.showTools || tool.status === '失败' ? this.renderTool(tool, width) : []))
  }
  private renderTool(tool: Tool, width: number): string[] {
    const failed = tool.status === '失败'
    const tone = failed ? error : tool.status === '完成' ? mint : tool.status === '运行中' ? amber : quiet
    const statusIcon = failed ? '×' : tool.status === '完成' ? '✓' : tool.status === '运行中' ? '›' : '·'
    const rail = fgStyle(failed ? 'error' : 'border')('│')
    const duration = tool.ended !== undefined ? `${((tool.ended - tool.started) / 1000).toFixed(1)}s` : ''
    const leftHead = `  ${rail} ${tone(statusIcon)} ${muted(toolIcon(tool.name))} ${bold(tool.name)}${tool.path ? '  ' + fgStyle('accentSoft')(tool.path) : ''}`
    const rightHead = `${tone(tool.status)}${duration ? quiet(' · ' + duration) : ''}`
    const lines = [bar(Math.max(10, width - 2), leftHead, rightHead)]
    if (tool.summary) {
      const summaryTone = failed ? error : muted
      lines.push(truncateToWidth(`  ${rail}   ${fgStyle(failed ? 'error' : 'border')('└')} ${summaryTone(tool.summary)}`, width))
    }
    if (this.showTools && tool.detail) {
      const detail = tool.detail.replace(/\r\n?/g, '\n').split('\n')
      const redundantSingleLine = detail.length === 1 && tool.summary && (tool.summary === detail[0] || tool.summary === `错误：${detail[0]}`)
      if (!redundantSingleLine) {
        const shown = detail.slice(0, 50)
        const isDiff = !failed && looksLikeDiff(shown)
        for (const line of shown) {
          const rendered = failed ? error(line) : isDiff ? highlightDiffLine(line) : quiet(line)
          lines.push(truncateToWidth(`  ${rail}     ${rendered}`, width))
        }
        if (detail.length > shown.length) {
          lines.push(`  ${rail}     ${quiet(`… 其余 ${detail.length - shown.length} 行已省略`)}`)
        }
      }
    }
    return lines
  }
  note(text: string, color = muted, visible?: () => boolean) {
    this.entries.push(component(width => {
      if (visible && !visible()) return []
      const hasLeadingNewline = text.startsWith('\n')
      const body = hasLeadingNewline ? text.slice(1) : text
      const wrapped = wrapTextWithAnsi(color(plain(body)), Math.max(1, width - 4)).map(line => '  ' + line)
      return hasLeadingNewline ? ['', ...wrapped] : wrapped
    }))
  }
  user(text: string) {
    this.turns++
    const turnNumber = this.turns
    this.progress = newProgress()
    this.tools.clear()
    this.current = undefined
    this.last = ''
    if (this.thinkingEntry?.active) {
      this.thinkingEntry.active = false
      this.thinkingEntry.closed = true
    }
    const cleanText = plain(text)
    this.entries.push(component(width => {
      const innerWidth = Math.max(8, width - 4)
      const rail = paint('▌', { fg: 'purple' })
      const leftHead = `${rail} ${paint('你', { fg: 'purple', bold: true })}`
      const rightHead = quiet(`#${turnNumber}`)
      const headContent = bar(innerWidth, leftHead, rightHead)
      const lines = ['', '  ' + surfaceLine(innerWidth, headContent, 'userBg')]
      const wrapped = wrapTextWithAnsi(cleanText, Math.max(1, innerWidth - 3))
      for (const line of wrapped) {
        lines.push('  ' + surfaceLine(innerWidth, `${rail} ${paint(line, { fg: 'fg', bold: true })}`, 'userBg'))
      }
      return lines
    }))
  }
  assistant(text: string, partial = false) {
    if (!text || (!this.current && text === this.last)) return
    if (!this.current) {
      const reply: Reply = { body: new Markdown('', 4, 0, markdownTheme, undefined, { transform: formatTaskCheckboxes }), intermediate: false, streaming: partial }
      this.progress.replies.push(reply)
      this.current = reply
      this.entries.push({
        invalidate: () => reply.body.invalidate(),
        render: width => {
          if (reply.intermediate && !this.showTools) return []
          const label = reply.streaming
            ? `  ${mint('◆ Profer')}  ${amber('· 生成中…')}`
            : `  ${mint('◆ Profer')}`
          return ['', label, ...reply.body.render(width)]
        },
      })
    }
    this.current.body.setText(plain(text))
    this.current.streaming = partial
    this.last = text
    if (!partial) this.current = undefined
  }
  message(value: unknown, history = false) {
    const m = value as Message
    if (m?.type === 'result') { this.observeResult(m); return }
    if (m?.type === 'system') { this.system(m); return }
    if (m?.type !== 'user' && m?.type !== 'assistant') return
    const content = typeof m.message === 'string' ? m.message : m.message?.content
    if (!content) return
    const blocks = Array.isArray(content) ? content : [{ type: 'text', text: content }]
    const text = blocks.filter(b => b.type === 'text').map(b => b.text ?? '').join('')
    if (m.type === 'assistant') {
      // 思考块在正文之前展示；同一 uuid 的流式帧原地更新。
      const thinking = blocks.filter(b => b.type === 'thinking').map(b => b.thinking ?? '').join('\n')
      if (thinking) this.thinking(m.uuid, thinking, !!m._partial)
      this.assistant(text, m._partial)
    } else if (history && text) this.user(text)
    for (const b of blocks) {
      if (b.type === 'tool_use' && b.id) {
        // 首帧的部分消息可能还没带完整 input，拿到路径时补上
        const path = String(b.input?.path ?? b.input?.file_path ?? b.input?.command ?? '').replaceAll('\n', ' ')
        const tool = this.tools.get(b.id)
        if (tool) { if (!tool.path && path) tool.path = plain(path) }
        else {
          const created: Tool = { name: plain(String(b.name)), path: plain(path), status: '运行中', started: Date.now() }
          this.tools.set(b.id, created)
          this.addTool(created)
        }
      } else if (b.type === 'tool_result' && b.tool_use_id) {
        const tool = this.tools.get(b.tool_use_id)
        if (!tool) continue
        tool.status = b.is_error ? '失败' : '完成'
        tool.ended = Date.now()
        const summary = summarizeResult(b.content)
        if (summary) tool.summary = b.is_error ? `错误：${summary}` : summary
        tool.detail = plain(resultText(b.content)).trim() || undefined
      }
    }
    if (m.type === 'assistant' && !m._partial && this.thinkingEntry) {
      this.thinkingEntry.active = false
      this.thinkingEntry.closed = true
    }
    this.observeUsage(m)
  }
  /** 系统消息（压缩流程、权限拒绝等）用分隔条展示；其余系统内部消息不占屏。 */
  private system(m: Message) {
    const separator = (label: string, tone: keyof Palette = 'quiet') => {
      this.entries.push(component(width => ['', rule(width, label, 'border', tone)]))
    }
    if (m.subtype === 'compacting') { separator('↻ 正在压缩上下文…', 'amber'); return }
    if (m.subtype === 'compact_boundary') {
      separator('✓ 上下文已压缩', 'accent')
      if (typeof m.summary === 'string' && m.summary.trim()) {
        const summary = plain(m.summary.trim())
        this.entries.push(component(width => {
          const rail = fgStyle('border')('│')
          return wrapTextWithAnsi(muted(summary), Math.max(1, width - 6)).map(line => `  ${rail} ${line}`)
        }))
      }
      return
    }
    if (m.subtype === 'compact_noop' || m.subtype === 'compact_skipped') {
      const text = typeof m.summary === 'string' ? m.summary : typeof m.message === 'string' ? m.message : typeof m.compact_error === 'string' ? m.compact_error : undefined
      this.note('\n· ' + (text ?? (m.subtype === 'compact_skipped' ? '当前会话无需压缩。' : '当前上下文较小，无需压缩。')), amber)
      return
    }
    if (m.subtype === 'status' && m.compact_result === 'failed') {
      this.note('\n× 压缩失败：' + (m.compact_error || '未知错误'), error)
      return
    }
    if (m.subtype === 'permission_denied') {
      const reason = typeof m.message === 'string' ? m.message : m.decision_reason
      this.note('\n⊘ 已拒绝 ' + (m.tool_name ?? '工具') + (reason ? '：' + reason : ''), amber)
    }
  }
  finish(status: string, text: string, message?: string) {
    for (const t of this.tools.values()) if (t.status === '运行中') {
      t.status = status === 'stopped' ? '已停止' : '已结束'
      t.ended = Date.now()
    }
    if (this.thinkingEntry && this.thinkingEntry.active) {
      this.thinkingEntry.active = false
      this.thinkingEntry.closed = true
    }
    for (const reply of this.progress.replies) reply.streaming = false
    const latest = this.progress.replies.at(-1)
    if (text && latest?.intermediate && text === this.last) latest.intermediate = false
    else if (text && (!this.last || latest?.intermediate)) {
      this.current = undefined
      this.assistant(text)
    }
    this.current = undefined
    if (status !== 'completed') {
      const tone = status === 'stopped' ? amber : error
      const icon = status === 'stopped' ? '■ ' : '× '
      this.note(icon + (message ?? (status === 'stopped' ? '已停止本轮。' : '运行失败')), tone)
    }
  }
}

export { badge, card, contextMeter, keycap, paint, rule, surfaceLine, themeSwatches } from './palette'
