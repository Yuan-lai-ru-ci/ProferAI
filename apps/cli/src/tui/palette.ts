/**
 * TUI 与 CLI 共享的色彩系统与排版原语。
 *
 * 设计目标：
 * - 契合 Profer 桌面端（雾纸暖灰 / 森息夜语 / 纸面书卷气）的克制质感：
 *   深色以暖曜石底衬温润翡翠绿，浅色以暖宣纸感配深松绿与碳炭墨字。
 * - 自动感知 truecolor（24-bit）与 256 色终端；同时遵循 NO_COLOR / FORCE_COLOR。
 * - 样式函数使用作用域闭合码（39/49/22/23/24/29），避免嵌套 `bold(mint(x))` 时
 *   内层的 `\x1b[0m` 把外层加粗或底色意外冲掉。
 */
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui'
import { themeNames, type ThemeName } from './preferences'

export { themeNames, type ThemeName } from './preferences'

export interface Palette {
  /** 品牌主强调色（温润翡翠绿 / 深松绿） */
  accent: string
  /** 更柔和的辅助强调（青灰 / 雾蓝） */
  accentSoft: string
  /** 极柔和的主色文字（行内代码、命令提示） */
  accentText: string
  /** 品牌主纸色 / 墨色（用于徽记主体与标题字标） */
  paper: string
  /** 暖铜点缀（克制的次级高亮，呼应 Profer 翡翠×暖铜视觉） */
  bronze: string
  /** 正文主前景色 */
  fg: string
  /** 次要说明文字 */
  muted: string
  /** 更轻的元信息 / 边框文字 */
  quiet: string
  /** 细腻分割线 / 卡片边框 */
  border: string
  /** 强一点的激活边框 */
  borderStrong: string
  /** 警告 / 进行中（暖琥珀） */
  amber: string
  /** 角色 / 思考 / 引用（淡紫灰） */
  purple: string
  /** 信息蓝 */
  info: string
  /** 错误 / 危险（柔和珊瑚红 / 深朱红） */
  error: string
  /** 选中行背景 */
  selectedBg: string
  /** 选中行前景 */
  selectedFg: string
  /** 顶栏 / 卡片等微弱抬高底色 */
  surfaceBg: string
  /** 用户消息 / 引用块底色 */
  userBg: string
  /** 代码块 / 行内代码底色 */
  codeBg: string
  /** 搜索命中背景 */
  matchBg: string
  /** 搜索当前命中背景 */
  matchActiveBg: string
  /** 语法高亮色系 */
  synKeyword: string
  synString: string
  synComment: string
  synNumber: string
  synType: string
  synFunc: string
  synProp: string
  synAddBg: string
  synAddFg: string
  synDelBg: string
  synDelFg: string
}

export type ColorMode = 'none' | 'ansi256' | 'truecolor'

/**
 * 探测终端色深能力：
 * - 遵循 FORCE_COLOR / NO_COLOR / TERM=dumb；
 * - 识别 COLORTERM=truecolor|24bit、Windows Terminal（WT_SESSION）与常见真彩 TERM_PROGRAM。
 */
export function detectColorMode(env: NodeJS.ProcessEnv = process.env): ColorMode {
  const force = env.FORCE_COLOR?.trim()
  if (force && force !== '0') {
    if (force === '3') return 'truecolor'
    if (force === '2') return 'ansi256'
  } else {
    if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return 'none'
    if (env.TERM?.trim().toLowerCase() === 'dumb') return 'none'
  }
  const colorterm = env.COLORTERM?.trim().toLowerCase() ?? ''
  if (colorterm === 'truecolor' || colorterm === '24bit') return 'truecolor'
  if (env.WT_SESSION) return 'truecolor'
  const termProgram = env.TERM_PROGRAM?.trim().toLowerCase() ?? ''
  if (termProgram === 'iterm.app' || termProgram === 'wezterm' || termProgram === 'vscode' || termProgram === 'ghostty') {
    return 'truecolor'
  }
  return 'ansi256'
}

const useTruecolor = (): boolean => detectColorMode() === 'truecolor'
const colorsEnabled = (): boolean => detectColorMode() !== 'none'

const fg = (rgb: string, c256: number) => () => useTruecolor() ? `38;2;${rgb}` : `38;5;${c256}`
const bg = (rgb: string, c256: number) => () => useTruecolor() ? `48;2;${rgb}` : `48;5;${c256}`

type PaletteSpec = { [K in keyof Palette]: () => string }

const SPECS: Record<ThemeName, PaletteSpec> = {
  // 深色：雾纸暖石墨底 + 温润翡翠绿 + 暖铜 + 纸白徽记（呼应 mist-paper-dark 与 Profer 品牌视觉）
  dark: {
    accent: fg('94;184;146', 72),
    accentSoft: fg('132;190;180', 109),
    accentText: fg('132;210;176', 115),
    paper: fg('242;240;236', 255),
    bronze: fg('192;163;118', 180),
    fg: fg('236;234;228', 254),
    muted: fg('155;150;141', 246),
    quiet: fg('114;110;102', 242),
    border: fg('62;59;53', 239),
    borderStrong: fg('94;184;146', 72),
    amber: fg('232;186;100', 221),
    purple: fg('178;160;224', 141),
    info: fg('126;178;232', 111),
    error: fg('234;122;122', 210),
    selectedBg: bg('34;56;47', 23),
    selectedFg: fg('236;248;242', 231),
    surfaceBg: bg('32;30;27', 235),
    userBg: bg('37;34;39', 236),
    codeBg: bg('26;25;22', 234),
    matchBg: bg('78;62;28', 94),
    matchActiveBg: bg('220;170;60', 178),
    synKeyword: fg('192;156;242', 141),
    synString: fg('136;214;164', 114),
    synComment: fg('114;112;108', 243),
    synNumber: fg('240;180;108', 215),
    synType: fg('122;198;216', 117),
    synFunc: fg('130;182;245', 111),
    synProp: fg('216;206;168', 187),
    synAddBg: bg('24;52;38', 22),
    synAddFg: fg('140;230;172', 114),
    synDelBg: bg('62;28;32', 52),
    synDelFg: fg('245;145;145', 210),
  },
  // 浅色：暖宣纸调 + 深松绿 + 暖赭铜 + 碳墨徽记
  light: {
    accent: fg('29;122;86', 29),
    accentSoft: fg('38;104;116', 30),
    accentText: fg('22;98;68', 28),
    paper: fg('22;21;19', 234),
    bronze: fg('143;96;37', 130),
    fg: fg('26;24;21', 234),
    muted: fg('94;86;74', 240),
    quiet: fg('134;126;112', 245),
    border: fg('206;198;181', 250),
    borderStrong: fg('29;122;86', 29),
    amber: fg('168;98;18', 130),
    purple: fg('104;62;148', 91),
    info: fg('32;90;166', 25),
    error: fg('178;42;48', 160),
    selectedBg: bg('216;234;223', 194),
    selectedFg: fg('19;55;39', 234),
    surfaceBg: bg('234;227;213', 254),
    userBg: bg('231;226;236', 254),
    codeBg: bg('230;224;212', 253),
    matchBg: bg('250;228;150', 222),
    matchActiveBg: bg('214;142;24', 172),
    synKeyword: fg('118;48;156', 91),
    synString: fg('26;118;68', 28),
    synComment: fg('134;128;118', 244),
    synNumber: fg('176;88;22', 130),
    synType: fg('26;104;128', 30),
    synFunc: fg('28;84;166', 25),
    synProp: fg('122;82;38', 94),
    synAddBg: bg('220;242;226', 194),
    synAddFg: fg('20;102;52', 28),
    synDelBg: bg('250;224;224', 224),
    synDelFg: fg('164;38;42', 160),
  },
}

let activeTheme: ThemeName = 'dark'

export function setActiveTheme(name: string): ThemeName | undefined {
  const found = themeNames.find(key => key === name)
  if (found) activeTheme = found
  return found
}

export function getActiveTheme(): ThemeName {
  return activeTheme
}

export function colorCode(token: keyof Palette): string {
  return SPECS[activeTheme][token]()
}

/** 前景着色，使用 `\x1b[39m` 仅复位前景色，不破坏外层 bold/bg。 */
export function fgStyle(token: keyof Palette): (text: string) => string {
  return (text: string) => text && colorsEnabled() ? `\x1b[${colorCode(token)}m${text}\x1b[39m` : text
}

/** 背景着色，使用 `\x1b[49m` 仅复位背景色。 */
export function bgStyle(token: keyof Palette): (text: string) => string {
  return (text: string) => text && colorsEnabled() ? `\x1b[${colorCode(token)}m${text}\x1b[49m` : text
}

/** 组合前景色 + 背景色 + 可选加粗，避免嵌套重置破坏彼此。 */
export function paint(text: string, opts: { fg?: keyof Palette; bg?: keyof Palette; bold?: boolean; italic?: boolean; dim?: boolean }): string {
  if (!text) return ''
  const useColor = colorsEnabled()
  const open: string[] = []
  const close: string[] = []
  if (useColor) {
    if (opts.bold) { open.push('1'); close.push('22') }
    if (opts.dim) { open.push('2'); close.push('22') }
    if (opts.italic) { open.push('3'); close.push('23') }
    if (opts.fg) { open.push(colorCode(opts.fg)); close.push('39') }
    if (opts.bg) { open.push(colorCode(opts.bg)); close.push('49') }
  }
  if (!open.length) return text
  return `\x1b[${open.join(';')}m${text}\x1b[${close.join(';')}m`
}

export const sgr = {
  bold: (text: string) => text && colorsEnabled() ? `\x1b[1m${text}\x1b[22m` : text,
  dim: (text: string) => text && colorsEnabled() ? `\x1b[2m${text}\x1b[22m` : text,
  italic: (text: string) => text && colorsEnabled() ? `\x1b[3m${text}\x1b[23m` : text,
  underline: (text: string) => text && colorsEnabled() ? `\x1b[4m${text}\x1b[24m` : text,
  strike: (text: string) => text && colorsEnabled() ? `\x1b[9m${text}\x1b[29m` : text,
  inverse: (text: string) => text && colorsEnabled() ? `\x1b[7m${text}\x1b[27m` : text,
}

/** 把一行内容铺满指定宽度并填充背景色（保证选中条、顶栏视觉整齐连续）。 */
export function surfaceLine(width: number, content: string, bgToken: keyof Palette, defaultFg?: keyof Palette): string {
  const safeWidth = Math.max(0, width)
  const clipped = truncateToWidth(content, safeWidth, '')
  const pad = Math.max(0, safeWidth - visibleWidth(clipped))
  if (!colorsEnabled()) return clipped + ' '.repeat(pad)
  const bgCode = colorCode(bgToken)
  const fgOpen = defaultFg ? `${colorCode(defaultFg)};` : ''
  const restore = defaultFg ? `\x1b[39;49m` : `\x1b[49m`
  // 如果内部子串有 `\x1b[0m` 或 `\x1b[49m`，重新补上背景码，保证底色不断裂。
  const filled = clipped.replace(/\x1b\[(?:0|49)m/g, match => `${match}\x1b[${bgCode}m`)
  return `\x1b[${fgOpen}${bgCode}m${filled}${' '.repeat(pad)}${restore}`
}

/** 胶囊标签（如 `桌面共享` / `Ctrl+O` / `2%`）。 */
export function badge(text: string, fgToken: keyof Palette, bgToken: keyof Palette = 'surfaceBg', boldText = false): string {
  return paint(` ${text} `, { fg: fgToken, bg: bgToken, bold: boldText })
}

/** 键帽标签（用于快捷键提示条与欢迎页）。 */
export function keycap(key: string, accent = false): string {
  return paint(key, { fg: accent ? 'accent' : 'fg', bold: true })
}

/** 带水平线的标题分隔条：`── label ────────`。 */
export function rule(width: number, label = '', fgToken: keyof Palette = 'border', labelToken: keyof Palette = 'quiet'): string {
  const safeWidth = Math.max(0, width)
  if (!label) return fgStyle(fgToken)('─'.repeat(safeWidth))
  const left = fgStyle(fgToken)('── ')
  const mid = fgStyle(labelToken)(label)
  const used = 3 + visibleWidth(label) + 1
  const rightCount = Math.max(0, safeWidth - used)
  return truncateToWidth(`${left}${mid} ${fgStyle(fgToken)('─'.repeat(rightCount))}`, safeWidth, '')
}

/** 圆角卡片框架：统一管理 CJK 宽度、换行与边框颜色。 */
export function card(
  width: number,
  bodyLines: string[],
  opts: { title?: string; titleRight?: string; border?: keyof Palette; titleTone?: keyof Palette; paddingX?: number } = {},
): string[] {
  const safeWidth = Math.max(10, width)
  const padX = opts.paddingX ?? 1
  const innerWidth = Math.max(2, safeWidth - 2 - padX * 2)
  const borderColor = fgStyle(opts.border ?? 'border')
  const titleColor = fgStyle(opts.titleTone ?? 'accent')

  let top = ''
  if (opts.title) {
    const title = truncateToWidth(` ${opts.title} `, Math.max(1, safeWidth - 4))
    const right = opts.titleRight ? truncateToWidth(` ${opts.titleRight} `, Math.max(0, safeWidth - 5 - visibleWidth(title))) : ''
    const dashes = Math.max(1, safeWidth - 3 - visibleWidth(title) - visibleWidth(right) - (right ? 1 : 0))
    top = borderColor('╭─') + titleColor(title) + borderColor('─'.repeat(dashes)) + (right ? right + borderColor('─') : '') + borderColor('╮')
  } else {
    top = borderColor(`╭${'─'.repeat(safeWidth - 2)}╮`)
  }
  const topClipped = truncateToWidth(top, safeWidth, '')

  const rows: string[] = [topClipped]
  const side = borderColor('│')
  const padStr = ' '.repeat(padX)
  for (const raw of bodyLines) {
    const wrapped = raw === '' ? [''] : wrapTextWithAnsi(raw, innerWidth)
    for (const line of wrapped) {
      const w = visibleWidth(line)
      const tail = ' '.repeat(Math.max(0, innerWidth - w))
      rows.push(`${side}${padStr}${line}${tail}${padStr}${side}`)
    }
  }
  rows.push(borderColor(`╰${'─'.repeat(safeWidth - 2)}╯`))
  return rows
}

/** 迷你上下文进度条（如 `▰▰▱▱▱▱`），按占比自动变色。 */
export function contextMeter(ratio: number, segments = 6): string {
  const clamped = Math.max(0, Math.min(1, ratio))
  const filled = Math.max(clamped > 0 ? 1 : 0, Math.round(clamped * segments))
  const tone: keyof Palette = clamped >= 0.9 ? 'error' : clamped >= 0.7 ? 'amber' : 'accent'
  return fgStyle(tone)('▰'.repeat(filled)) + fgStyle('border')('▱'.repeat(Math.max(0, segments - filled)))
}

/** 相对时间显示（用于会话列表：刚刚 / 5 分钟前 / 2 小时前 / 昨天 / 12/24）。 */
export function relativeTime(timestamp: number, now = Date.now()): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return '—'
  const diff = now - timestamp
  if (diff >= -60_000 && diff < 60_000) return '刚刚'
  if (diff >= 60_000 && diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  const date = new Date(timestamp)
  const today = new Date(now)
  const sameDay = date.getFullYear() === today.getFullYear() && date.getMonth() === today.getMonth() && date.getDate() === today.getDate()
  const hhmm = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  if (sameDay) return `今天 ${hhmm}`
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1)
  if (date.getFullYear() === yesterday.getFullYear() && date.getMonth() === yesterday.getMonth() && date.getDate() === yesterday.getDate()) {
    return `昨天 ${hhmm}`
  }
  if (date.getFullYear() === today.getFullYear()) {
    return `${String(date.getMonth() + 1).padStart(2, '0')}/${String(date.getDate()).padStart(2, '0')} ${hhmm}`
  }
  return `${date.getFullYear()}/${String(date.getMonth() + 1).padStart(2, '0')}/${String(date.getDate()).padStart(2, '0')}`
}

/** 品牌色点预览（用于 /theme 切换反馈；使用实体圆点在各类终端和纯文本下都清晰可见）。 */
export function themeSwatches(): string {
  return [
    fgStyle('accent')('●'),
    fgStyle('info')('●'),
    fgStyle('amber')('●'),
    fgStyle('purple')('●'),
    fgStyle('error')('●'),
  ].join(' ')
}

type MarkPixel = '.' | 'A' | 'B'

/** 严格采样自 apps/electron/resources/profer-logos/icon.svg（Γ 形圆角主体 + 独立竖条）。 */
function sampleProferLogo(nx: number, ny: number): MarkPixel {
  const x = nx * 100
  const y = ny * 100
  if (x >= 72.86 && x <= 100 && y >= 46.3 && y <= 100) return 'B'
  const rx = 21.77
  const cx = x < rx ? rx : x > 100 - rx ? 100 - rx : x
  const cy = y < rx ? rx : y > 100 - rx ? 100 - rx : y
  if ((x - cx) ** 2 + (y - cy) ** 2 > rx * rx) return '.'
  if (x >= 51.23 && y >= 26.13) return '.'
  return 'A'
}

function buildLogoGrid(cols: number, pxRows: number): string[] {
  return Array.from({ length: pxRows }, (_, py) =>
    Array.from({ length: cols }, (_, px) => sampleProferLogo((px + 0.5) / cols, (py + 0.5) / pxRows)).join(''),
  )
}

const PROFER_MARK_10 = buildLogoGrid(10, 10)

/**
 * 基于 profer-logos/icon.svg 实时半块渲染的 10×5 品牌徽记。
 * 在 1:2 等宽字符比例下呈 1:1 方正轮廓；圆角与右下缺口均为真透明，适配任意终端底色。
 */
export function brandMark(): string[] {
  const useColor = colorsEnabled()
  const colorFor = (pixel: Exclude<MarkPixel, '.'>): keyof Palette => pixel === 'A' ? 'paper' : 'accent'
  const rows: string[] = []
  for (let y = 0; y < PROFER_MARK_10.length; y += 2) {
    const topRow = PROFER_MARK_10[y]!
    const botRow = PROFER_MARK_10[y + 1]!
    let line = ''
    for (let x = 0; x < topRow.length; x++) {
      const top = topRow[x] as MarkPixel
      const bot = botRow[x] as MarkPixel
      if (top === '.' && bot === '.') line += ' '
      else if (top === '.' && bot !== '.') line += useColor ? `\x1b[${colorCode(colorFor(bot))}m▄\x1b[39m` : '▄'
      else if (bot === '.' && top !== '.') line += useColor ? `\x1b[${colorCode(colorFor(top))}m▀\x1b[39m` : '▀'
      else if (top !== '.' && bot !== '.' && top === bot) line += useColor ? `\x1b[${colorCode(colorFor(top))}m█\x1b[39m` : '█'
      else if (top !== '.' && bot !== '.') {
        if (!useColor) { line += '▀'; continue }
        const bgCode = colorCode(colorFor(bot)).replace(/^38;/, '48;')
        line += `\x1b[${colorCode(colorFor(top))};${bgCode}m▀\x1b[39;49m`
      }
    }
    rows.push(line)
  }
  return rows
}

/** 契合桌面端 WelcomeEmptyState 的时段问候。 */
export function timeGreeting(hour = new Date().getHours()): string {
  if (hour < 6) return '夜深了'
  if (hour < 12) return '早上好'
  if (hour < 18) return '下午好'
  return '晚上好'
}

/** 终端版欢迎页Tips（与真实 CLI 快捷键严格一致）。 */
export const SPLASH_TIPS: readonly string[] = [
  '输入 @ 引用工作区文件，/ 打开命令菜单',
  '按 Shift+Tab 即时循环审批模式',
  '按 Shift+↑/↓ 无需中断直接调节推理档位',
  '按 Ctrl+O 展开执行过程，Ctrl+T 查看思考内容',
  '按 Alt+Enter 在当前任务结束后自动跟进',
  '按 Ctrl+G 调用外部编辑器撰写长提示词',
]

/** 简单的编辑距离（用于未知斜杠命令纠错提示）。 */
export function closestCommand(input: string, candidates: readonly string[]): string | undefined {
  const target = input.toLowerCase()
  if (!target.startsWith('/') || target.length < 2) return undefined
  let best: string | undefined
  let bestScore = Infinity
  for (const cand of candidates) {
    const a = target
    const b = cand.toLowerCase()
    const dp = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0))
    for (let i = 0; i <= a.length; i++) dp[i]![0] = i
    for (let j = 0; j <= b.length; j++) dp[0]![j] = j
    for (let i = 1; i <= a.length; i++) {
      for (let j = 1; j <= b.length; j++) {
        dp[i]![j] = Math.min(
          dp[i - 1]![j]! + 1,
          dp[i]![j - 1]! + 1,
          dp[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
        )
      }
    }
    const dist = dp[a.length]![b.length]!
    const threshold = Math.max(1, Math.floor(Math.max(a.length, b.length) / 2))
    if (dist <= threshold && dist < bestScore) {
      bestScore = dist
      best = cand
    }
  }
  return best
}

/** 终端运行态轮换文案（呼应 Profer 纸面书卷气与克制冷幽默）。 */
export const RUNNING_PHRASES: readonly string[] = [
  '推演中…',
  '梳理脉络中…',
  '翻阅卷宗中…',
  '抽丝剥茧中…',
  '精雕细琢中…',
  '逐行核对中…',
  '寻根溯源中…',
  '排版校样中…',
  '推敲细节中…',
  '校准齿轮中…',
  '串联线索中…',
  '稳稳推进中…',
  '比对差异中…',
  '理清头绪中…',
]
