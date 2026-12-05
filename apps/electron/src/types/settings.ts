/**
 * 应用设置类型
 *
 * 主题模式、IPC 通道等设置相关定义。
 */

import type { EnvironmentCheckResult, ThinkingConfig, AgentEffort, FeishuSessionMirrorSettings, AgentRuntime, AgentSessionMeta, AgentWorkspace } from '@profer/shared'

/** 通知音场景类型 */
export type NotificationSoundType = 'taskComplete' | 'permissionRequest' | 'exitPlanMode' | 'planningReminder'

/** 可选通知音 ID（内置 + 自定义） */
export type NotificationSoundId = string

/** 自定义通知音元数据 */
export interface CustomNotificationSound {
  /** 唯一 ID，格式 "custom-{timestamp}-{random}" */
  id: string
  /** 用户指定的显示名称 */
  label: string
  /** 实际存储的文件名（UUID + 扩展名） */
  fileName: string
  /** 添加时间戳 */
  addedAt: number
}

/** 各场景通知音配置 */
export interface NotificationSoundSettings {
  /** 任务完成 */
  taskComplete?: NotificationSoundId
  /** 权限审批（含 AskUser） */
  permissionRequest?: NotificationSoundId
  /** 计划审批 */
  exitPlanMode?: NotificationSoundId
  /** 任务/日程提醒 */
  planningReminder?: NotificationSoundId
}

/** 语音输入供应商 */
export type VoiceDictationProvider = 'doubao'

/** 豆包 ASR 连接模式 */
export type VoiceDictationEndpointMode = 'async' | 'duplex'

/** 语音输入输出方式 */
export type VoiceDictationOutputMode = 'auto' | 'clipboard' | 'profer-input'

/** 语音输入浮窗位置 */
export interface VoiceDictationWindowPosition {
  x: number
  y: number
  /** 窗口相对于所在屏幕 workArea 的归一化水平偏移 (0~1) */
  relativeX?: number
  /** 窗口相对于所在屏幕 workArea 的归一化垂直偏移 (0~1) */
  relativeY?: number
}

/** 语音输入设置（渲染进程读取到的是解密后的值） */
export interface VoiceDictationSettings {
  /** 是否启用语音输入 */
  enabled: boolean
  /** 语音识别供应商 */
  provider: VoiceDictationProvider
  /** 豆包 APP ID，对应 X-Api-App-Key 请求头 */
  appId: string
  /** 豆包 Access Token，对应 X-Api-Access-Key 请求头 */
  accessToken: string
  /** 豆包 Resource ID */
  resourceId: string
  /** 语言，空字符串表示自动 */
  language: string
  /** WebSocket 端点模式 */
  endpointMode: VoiceDictationEndpointMode
  /** 输出方式 */
  outputMode: VoiceDictationOutputMode
  /** 自定义热词，按行或逗号分隔，启动识别时直传给豆包 ASR */
  customHotwords: string
  /** 语音输入浮窗上次拖动后的位置 */
  windowPosition?: VoiceDictationWindowPosition
}

/** 语音输入设置更新 */
export type VoiceDictationSettingsUpdate = Partial<VoiceDictationSettings>

/** 落盘配置，保留旧字段用于从 MVP 早期版本平滑迁移 */
export interface VoiceDictationPersistedSettings extends Partial<VoiceDictationSettings> {
  /** @deprecated 使用 appId */
  appKey?: string
  /** @deprecated 使用 accessToken */
  accessKey?: string
}

/** 语音输入转写事件 */
export interface VoiceDictationTranscriptEvent {
  sessionId: string
  text: string
  isFinal: boolean
}

/** 语音输入状态事件 */
export interface VoiceDictationStateEvent {
  sessionId?: string
  status: 'idle' | 'connecting' | 'recording' | 'stopping' | 'completed' | 'error'
  message?: string
}

/** 开始语音输入会话参数 */
export interface VoiceDictationStartInput {
  sessionId: string
}

/** 语音音频分片 */
export interface VoiceDictationAudioChunkInput {
  sessionId: string
  data: ArrayBuffer
}

/** 结束语音输入会话参数 */
export interface VoiceDictationStopInput {
  sessionId: string
}

/** 输出语音输入文本参数 */
export interface VoiceDictationCommitInput {
  text: string
}

/** 调整语音输入浮窗尺寸参数 */
export interface VoiceDictationResizeInput {
  height: number
}

/** 输出语音输入文本结果 */
export interface VoiceDictationCommitResult {
  mode: 'profer-input' | 'cursor' | 'clipboard'
  success: boolean
  message: string
}

/** 语音输入测试结果 */
export interface VoiceDictationTestResult {
  success: boolean
  message: string
}

/** 麦克风权限检查结果 */
export interface MicPermissionResult {
  status: 'granted' | 'denied' | 'not-determined' | 'unsupported'
  platform: NodeJS.Platform
}

/**
 * 用户自定义快捷键覆盖（持久化到 settings.json）
 *
 * 字段三态语义：
 * - `undefined`（字段缺失）→ 使用默认快捷键
 * - 非空字符串 → 使用该自定义 accelerator
 * - `null` → 用户已主动禁用此平台的快捷键，不注册任何监听
 */
export interface ShortcutOverrides {
  [shortcutId: string]: {
    mac?: string | null
    win?: string | null
  }
}

/** 主题模式 */
export type ThemeMode = 'light' | 'dark' | 'system' | 'special'

/**
 * 特殊风格值即皮肤包 id。权威来源是主进程扫描得到的皮肤注册表，
 * 不使用编译期白名单，以支持用户导入的皮肤。
 */
export type ThemeStyle = string
export type ThemeStyleId = ThemeStyle

/** 皮肤包 manifest 的安全解析结果，供主/渲染进程共享。 */
export interface SkinInfo {
  id: string
  name: string
  tone: 'light' | 'dark'
  /** Skin Surface Contract 版本；缺失视为 v1，内置皮肤 v2 起必须显式声明 2。 */
  contractVersion: number
  version?: string
  author?: string
  description?: string
  titlebar?: { color: string; symbolColor: string }
  builtin: boolean
  previewScale?: number
  previewPosition?: string
  tooltip?: string
}

/** 皮肤安装/删除的结构化结果；冲突由前端确认后以 replace 重试。 */
export interface SkinManagerResult {
  ok: boolean
  status: 'installed' | 'replaced' | 'deleted' | 'conflict' | 'cancelled' | 'error'
  skin?: SkinInfo
  message?: string
}

/** 默认主题模式：新用户首次启动为浅色 */
export const DEFAULT_THEME_MODE: ThemeMode = 'light'

/** 默认特殊风格 */
export const DEFAULT_THEME_STYLE: ThemeStyle = 'default'

/** 界面风格：经典保留旧版视觉，现代使用当前更克制的 UI */
export type InterfaceVariant = 'classic' | 'modern'

/** 默认界面风格 */
export const DEFAULT_INTERFACE_VARIANT: InterfaceVariant = 'classic'

/** Markdown 预览字号档位 */
export type MarkdownFontSize = 'small' | 'medium' | 'large'

/** 默认 Markdown 字号档位 */
export const DEFAULT_MARKDOWN_FONT_SIZE: MarkdownFontSize = 'medium'

/** 用户消息所在侧 */
export type UserMessagePosition = 'left' | 'right'

/** 用户消息默认显示在右侧 */
export const DEFAULT_USER_MESSAGE_POSITION: UserMessagePosition = 'right'

/**
 * 对话内容列宽度（px，默认 46rem = 736px）
 *
 * 输入区与消息、代码块、表格共用同一条列；用户拖动列边缘时改这个值，
 * 数据写入 settings.json，重启后保持。
 */
export const DEFAULT_CHAT_CONTENT_WIDTH = 736
/** 最小列宽（px）：再窄中文正文每行不足 30 字，阅读节奏崩掉 */
export const MIN_CHAT_CONTENT_WIDTH = 560
/** 最大列宽（px）：仅供超宽屏自定义，超过窗口时由 CSS 的 100% 兜底 */
export const MAX_CHAT_CONTENT_WIDTH = 1400

/** 列宽归一：非法值回落默认，越界收进区间并取整 */
export function normalizeChatContentWidth(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_CHAT_CONTENT_WIDTH
  return Math.min(Math.max(Math.round(value), MIN_CHAT_CONTENT_WIDTH), MAX_CHAT_CONTENT_WIDTH)
}

/** 界面缩放档位（默认标准，见 atoms/ui-scale.ts） */
export type UiScale = 'standard' | 'large' | 'xlarge' | 'huge' | 'massive' | 'max'

/** 默认界面缩放档位 */
export const DEFAULT_UI_SCALE: UiScale = 'standard'

/** 文件预览打开方式：独立标签页 / 与所属会话分屏（左右并排） */
export type PreviewOpenMode = 'tab' | 'split'

/** 默认文件预览打开方式：独立标签页（保持既有行为） */
export const DEFAULT_PREVIEW_OPEN_MODE: PreviewOpenMode = 'tab'

/** 默认 Agent runtime：2026-11-15 起新建会话默认使用 Pi。 */
export const DEFAULT_AGENT_RUNTIME: AgentRuntime = 'pi'

/**
 * 建议新开会话的轮数阈值默认值：0 = 关闭。
 *
 * 默认关闭，因为它会在输入框上方常驻一条建议条；这属于打扰性提示，
 * 应该由用户主动开启，而不是升级后突然出现在所有人的长会话里。
 */
export const DEFAULT_HANDOFF_SUGGEST_TURN_COUNT = 0

/** 轮数阈值的上限，防止误输入一个大到无意义的数字（也避免设置页排版溢出）。 */
export const MAX_HANDOFF_SUGGEST_TURN_COUNT = 500

/** 提升此版本可要求用户重新确认更新后的受管浏览器风险告知。 */
export const BROWSER_RISK_DISCLAIMER_VERSION = 1

/** 应用设置 */
export interface AppSettings {
  /** 主题模式 */
  themeMode: ThemeMode
  /** 特殊风格主题 */
  themeStyle?: ThemeStyle
  /** 界面风格 */
  interfaceVariant?: InterfaceVariant
  /** Agent 默认渠道 ID（仅限 Anthropic 渠道） — 当前选中的渠道 */
  agentChannelId?: string
  /** Agent 默认模型 ID */
  agentModelId?: string
  /** 新建 Agent 会话的默认 runtime；历史设置缺省时回退 Claude。 */
  agentRuntime?: AgentRuntime
  /** Agent 启用的渠道 ID 列表（多选，Switch 开关） */
  agentChannelIds?: string[]
  /** Agent 当前工作区 ID */
  agentWorkspaceId?: string
  /** 是否允许 Profer 使用桌面操作（全局总开关）。
   * 缺省视为关闭；预设仍可进一步限制哪些 Agent 会话能使用。 */
  computerUseEnabled?: boolean
  /** 用户选择的 Cua Driver.app 或 cua-driver 可执行文件；缺省时自动查找。 */
  computerDriverPath?: string
  /** 是否已完成 Onboarding 流程 */
  onboardingCompleted?: boolean
  /** 已看过的界面蒙层引导（CoachTour）内容版本；低于当前版本时自动重播一次。缺省视为 0 */
  coachTourVersion?: number
  /** 是否跳过了环境检测 */
  environmentCheckSkipped?: boolean
  /** 最后一次环境检测结果（缓存） */
  lastEnvironmentCheck?: EnvironmentCheckResult
  /** 是否启用桌面通知 */
  notificationsEnabled?: boolean
  /**
   * 手动确认已读（默认 false）。
   *
   * 关闭（默认）时行为与既有一致：未读只在「完成时用户不在该会话」时产生，
   * 打开/切换/关闭标签页等路径会自动清掉。
   * 开启后「已读」只能由用户显式确认（最新一轮回复操作栏的「确认已读」按钮
   * 或侧边栏会话菜单），用户自己发新一轮、归档/删除时也会解除。
   */
  manualReadConfirmEnabled?: boolean
  /** 是否启用通知提示音（阻塞 Hook 触发时播放） */
  notificationSoundEnabled?: boolean
  /**
   * Goal 空闲自检间隔（分钟）。轮次结束后没有新输入时，宿主隔这么久自动续跑一轮；
   * 0 = 关闭（默认）。开启后建议按无人值守场景设置，普通交互不需要它。
   */
  goalIdleCheckinMinutes?: number
  /** 连续空闲自检次数上限；达到后不再自动唤醒，用户发消息会清零并立即续跑。默认 3。 */
  goalIdleCheckinMaxCount?: number
  /**
   * 模型主动提议建立 Goal 的策略：
   * - `alwaysAsk`（默认）：模型提议后要你确认；
   * - `auto`：模型提议后直接创建 Goal；
   * - `disabled`：不给模型这个工具。
   */
  goalProposalPolicy?: import('@profer/shared').GoalProposalPolicy
  /** 各场景通知音选择 */
  notificationSounds?: NotificationSoundSettings
  /** 用户添加的自定义通知音 */
  customNotificationSounds?: CustomNotificationSound[]
  /** 标签页持久化状态（重启恢复） */
  tabState?: PersistedTabSettings
  /** 按执行Core分别保存桌面会话导航，不与Core业务数据混写。 */
  coreTabStates?: Record<string, CoreTabSettings>
  /** Agent 思考模式 */
  agentThinking?: ThinkingConfig
  /** Agent 推理深度 */
  agentEffort?: AgentEffort
  /** Agent 最大预算（美元/次） */
  agentMaxBudgetUsd?: number
  /** Agent 最大轮次（0 或 undefined = SDK 默认） */
  agentMaxTurns?: number
  /**
   * 超过多少轮对话后建议新开会话（0 / undefined = 关闭，默认关闭）。
   *
   * 命中后在输入框上方显示一条建议条：点击会让当前会话先写一份交接文档，
   * 再新开一个会话并加载该文档。它和 80% 上下文自动压缩是互补关系——
   * 压缩是「让这一轮继续跑」，交接是「让下一个会话从头开始」。
   */
  handoffSuggestTurnCount?: number
  /**
   * 回合结束后是否生成「下一句输入建议」（默认开启）。
   *
   * 开启后，用户发起的一轮正常结束后，主进程会用当前会话的渠道/模型发一次
   * 短请求，把建议显示在输入框占位符里；Tab 接受，Esc 忽略。
   */
  turnSuggestionsEnabled?: boolean
  /** 已确认的受管浏览器风险告知版本；低于当前版本时首次使用会再次要求确认。 */
  browserRiskDisclaimerVersion?: number
  /** 新标签页默认首页 URL；空串/未设置 = 显示自定义起始页。 */
  browserHomeUrl?: string
  /** 教程推荐横幅是否已关闭 */
  tutorialBannerDismissed?: boolean
  /** 自动归档天数（0 = 禁用，默认 7） */
  archiveAfterDays?: number
  /**
   * 每个工作区保留的最近会话数（默认 3，0 = 不保留）。
   *
   * 这些会话即使超过归档天数也不会被自动归档；其余会话仍需同时满足
   * 「超过归档天数 + 无未完成任务 + 非置顶 + 非运行中」才会归档。
   */
  archiveKeepRecentPerWorkspace?: number
  /** 发送消息快捷键模式：true = Cmd/Ctrl+Enter 发送，false(默认) = Enter 发送 */
  sendWithCmdEnter?: boolean
  /** 用户自定义快捷键覆盖 */
  shortcutOverrides?: ShortcutOverrides
  /** 是否在左侧栏显示我的积分（默认 true） */
  showCreditsInSidebar?: boolean
  /** 左侧栏「当前会话」区最多显示的会话数（默认 5，可填 1–30，实际可见数还受窗口高度夹算） */
  currentSessionVisibleCount?: number
  /** 鼠标悬停侧栏会话时是否弹出会话内容迷你预览（默认 true，缺省按开启处理） */
  sessionHoverPreviewEnabled?: boolean
  /** 是否显示用户消息悬浮置顶条（默认 true） */
  stickyUserMessageEnabled?: boolean
  /** 用户消息与头像的显示位置（默认右侧） */
  userMessagePosition?: UserMessagePosition
  /** 对话内容列宽度（px，默认 736）。拖动输入区所在列的边缘调整，输入框、消息、代码块共用 */
  chatContentWidth?: number
  /** 粘贴超过阈值的长文本时是否自动转为附件（默认 false） */
  longTextPasteAsAttachmentEnabled?: boolean
  /** 输入框是否渲染 Markdown 富文本格式（默认 false，关闭后为纯文本模式，仍保留 Mention 引用） */
  richTextRenderingEnabled?: boolean
  /**
   * Windows 鼠标滚轮平滑滚动（默认 false，仅 Windows 生效）。
   *
   * 开启后用弹簧曲线接管离散滚轮刻度，补上 macOS 那样的速度加速与惯性；
   * 但接管需要非 passive 的 wheel 监听，会让滚动离开合成器线程改由主线程逐帧写，
   * 流式输出等重负载场景可能比原生更卡，因此默认关闭、由用户显式开启。
   * 触控板 / 高精度滚轮的像素级输入始终直通原生。
   */
  smoothScrollEnabled?: boolean
  /**
   * 平滑滚动是否强制接管像素级输入（触控板 / 高精度滚轮），默认 false。
   *
   * 默认只接管鼠标滚轮的离散刻度；自带平滑滚动的驱动（Logitech 等）与触控板
   * 会被判定为像素级输入而直通原生，打开此项后它们也走弹簧曲线。
   */
  smoothScrollForceEnabled?: boolean
  /** 窗口内高低于该值（px）时输入框进入紧凑档（默认 700；0 = 关闭，输入框高度恒定） */
  inputCompactViewportHeight?: number
  /** 紧凑档下输入框最小高度（px，默认 60；决定空内容时变矮多少，常规为 81） */
  inputCompactMinHeight?: number
  /** 紧凑档下输入框最大高度（px，默认 140；展开档为该值 2 倍且不超过 500） */
  inputCompactMaxHeight?: number
  /** Markdown 预览字号档位（默认 'medium'，对应 15px） */
  markdownFontSize?: MarkdownFontSize
  /** 界面缩放档位（默认 'standard' 100%） */
  uiScale?: UiScale
  /**
   * 文件预览打开方式（默认 'tab'）：
   * - 'tab'：预览开成独立标签页（既有行为）
   * - 'split'：预览与所属会话标签左右并排（组合标签分屏）
   */
  previewModePreference?: PreviewOpenMode
  /** 上次是否在 Scratch Pad 页（用于重启恢复） */
  scratchPadActive?: boolean
  /** 应用图标变体 ID（dock + window icon），'default' 或 logo 变体 id */
  appIconVariant?: string
  /** 语音输入设置（Access Token 以加密态存储，由专用服务解密后返回渲染进程） */
  voiceDictation?: VoiceDictationPersistedSettings
  /** 是否启用快速任务窗口（使用当前平台全局快捷键，默认 false，启用后预创建隐藏窗口） */
  quickTaskEnabled?: boolean
  /** 飞书 Session 镜像设置：每个 Profer Session 可创建一个仅包含用户与指定 Bot 的飞书群 */
  feishuSessionMirror?: FeishuSessionMirrorSettings
  /** 启动时自动清理临时文件（profer-preview、profer-installers），默认 true */
  autoCleanupTempOnStart?: boolean
  /** 自动清理 N 天前已归档会话的 SDK 数据（0 = 禁用，默认 0） */
  autoCleanupArchivedDays?: number
  /** 主窗口状态（大小、位置、是否最大化） */
  mainWindowState?: MainWindowState
  /** 规划中心独立窗口状态（大小、位置、是否最大化） */
  planningWindowState?: MainWindowState
  /** 是否开机自启动（默认 false） */
  autoLaunch?: boolean
  /** 是否已通过版本号连击解锁开发者模式。 */
  developerModeEnabled?: boolean
  /** @deprecated 旧版插件入口解锁标记，仅兼容读取，不再写入。 */
  pluginSystemEnabled?: boolean
  /** 是否启用局域网移动模式（试验版）；启动后自动恢复。 */
  pocketModeEnabled?: boolean
  /** 移动模式服务端口（正式版默认 7788，开发模式默认 7789；0/缺省表示使用默认端口）。 */
  pocketModePort?: number
  /** Windows Shell 环境偏好：'auto'（自动检测，优先 Git Bash）| 'git-bash' | 'wsl'（默认 'auto'） */
  agentShellPreference?: 'auto' | 'git-bash' | 'wsl'
  /** 桌面输入工具栏的显示与排序偏好；移动端不读取此字段。 */
  composerToolbarPreferences?: ComposerToolbarPreferences
}

/** 单个输入工具的桌面显示与排序偏好。 */
export interface ComposerToolbarItemPreference {
  visible: boolean
  order: number
}

/** Chat/Agent 各自维护工具栏偏好，便于两个模式独立配置。 */
export interface ComposerToolbarPreferences {
  chat?: Record<string, ComposerToolbarItemPreference>
  agent?: Record<string, ComposerToolbarItemPreference>
}

/** 主窗口大小、位置和最大化/全屏状态 */
export interface MainWindowState {
  width: number
  height: number
  x: number
  y: number
  isMaximized: boolean
  /**
   * 退出时是否处于 macOS 原生全屏。
   *
   * 缺失（旧版写入的状态或首次启动）按 false 处理：历史实现只存 isMaximized，
   * 从未能恢复全屏，所以旧状态本来就不存在「该恢复全屏」的语义。
   */
  isFullScreen?: boolean
}

/** 持久化的标签页状态 */
export interface PersistedTabSettings {
  tabs: import('../renderer/atoms/tab-atoms').TabItem[]
  activeTabId: string | null
  /** 旧版单组合布局；仅用于向后兼容读取。 */
  group?: import('../renderer/atoms/tab-group-atoms').PersistedTabGroup
  /** 可选的多个左右组合布局；缺省或空数组表示单栏。 */
  groups?: import('../renderer/atoms/tab-group-atoms').PersistedTabGroup[]
}

/** 当前Core上次打开的会话与工作区；key使用Core身份，本机保留local。 */
export interface CoreTabSettings extends PersistedTabSettings {
  workspaceId?: string | null
}

/** 移动模式（Pocket 远程接入）服务状态与连接信息 */
export interface PocketPublicEndpoint {
  /** 公网 IP（v4/v6）或域名 */
  host: string
  port: number
  /** 二维码/手机使用的完整 WSS 地址 */
  url: string
  trustMode: 'pinned' | 'system'
  /** 仅 IP 端点有：手动连接时需要填的证书指纹 */
  pin: string | null
}

export interface PocketModeStatus {
  enabled: boolean
  running: boolean
  port: number
  /** 未显式配置时的默认端口（正式版 7788 / 开发版 7789），UI 用于显示“默认/自定义”状态 */
  defaultPort: number
  localUrl: string | null
  lanUrl: string | null
  token: string | null
  /** 手动配置的公网连接地址；未配置为 null */
  publicEndpoint: PocketPublicEndpoint | null
  /** 最近一次启动失败原因；服务恢复后清空。 */
  error: string | null
  /** 启动时的非致命提示（如端口被占已自动改用其他端口）；无需提示时为 null */
  notice: string | null
}

export const SKIN_IPC_CHANNELS = {
  GET_SKINS: 'skins:get-list',
  GET_SKIN_CSS: 'skins:get-css',
  GET_SKIN_PREVIEW: 'skins:get-preview',
  SELECT_ZIP: 'skins:select-zip',
  SELECT_FOLDER: 'skins:select-folder',
  INSTALL_ZIP: 'skins:install-zip',
  INSTALL_FOLDER: 'skins:install-folder',
  DELETE_USER_SKIN: 'skins:delete-user',
  OPEN_USER_FOLDER: 'skins:open-user-folder',
  OPEN_TEMPLATE_FOLDER: 'skins:open-template-folder',
  REFRESH: 'skins:refresh',
  /** 皮肤安装/删除/刷新后广播给所有窗口（多窗口同步刷新） */
  ON_SKINS_CHANGED: 'skins:changed',
} as const

/** 跨窗口同步的开发者模式快照。 */
export interface DeveloperSettingsSnapshot {
  developerModeEnabled: boolean
}

export const SETTINGS_IPC_CHANNELS = {
  RENDERER_READY: 'settings:renderer-ready',
  GET: 'settings:get',
  UPDATE: 'settings:update',
  UPDATE_SYNC: 'settings:update-sync',
  GET_SYSTEM_THEME: 'settings:get-system-theme',
  ON_SYSTEM_THEME_CHANGED: 'settings:system-theme-changed',
  /** 用户手动切换主题时广播给所有窗口 */
  ON_THEME_SETTINGS_CHANGED: 'settings:theme-settings-changed',
  /** 开发者模式变化时广播给所有窗口 */
  ON_DEVELOPER_SETTINGS_CHANGED: 'settings:developer-settings-changed',
  /** 获取/设置开机自启动状态 */
  GET_AUTO_LAUNCH: 'settings:get-auto-launch',
  SET_AUTO_LAUNCH: 'settings:set-auto-launch',
  /** 移动模式（试验版）运行时控制 */
  GET_POCKET_MODE_STATUS: 'settings:get-pocket-mode-status',
  SET_POCKET_MODE_ENABLED: 'settings:set-pocket-mode-enabled',
  /** 设置移动模式服务端口（保存并热应用；服务运行时自动重启） */
  SET_POCKET_MODE_PORT: 'settings:set-pocket-mode-port',
  /** 保存手动公网连接地址（自建 FRP/端口映射）；服务运行时自动重启 */
  SET_POCKET_PUBLIC_ENDPOINT: 'settings:set-pocket-public-endpoint',
  /** 获取安卓版 APK 扫码下载二维码（指向官网 profer.cn 域名；始终返回） */
  GET_APK_QR: 'settings:get-apk-qr',
} as const

/** 自定义通知音 IPC 通道 */
export const NOTIFICATION_SOUND_IPC_CHANNELS = {
  /** 添加自定义音效：{ sourcePath, label } → CustomNotificationSound */
  ADD: 'notification-sound:add',
  /** 删除自定义音效：{ id } → CustomNotificationSound[] */
  REMOVE: 'notification-sound:remove',
  /** 获取自定义音效的文件 URL：{ fileName } → string */
  GET_URL: 'notification-sound:get-url',
} as const

/** 桌面通知 IPC 通道（主进程弹出原生 Notification） */
export const DESKTOP_NOTIFICATION_IPC_CHANNELS = {
  /** 渲染进程 → 主进程：请求弹出桌面通知 */
  SHOW: 'desktop-notification:show',
  /** 主进程 → 渲染进程：用户点击了通知 */
  CLICKED: 'desktop-notification:clicked',
} as const

/** Scratch Pad IPC 通道 */
export const SCRATCH_PAD_IPC_CHANNELS = {
  /** 从磁盘加载 scratch-pad.md 内容 */
  LOAD: 'scratch-pad:load',
  /** 保存内容到 scratch-pad.md */
  SAVE: 'scratch-pad:save',
  /** 同步保存（beforeunload 场景） */
  SAVE_SYNC: 'scratch-pad:save-sync',
  /** 导出为 Markdown 到指定目录 */
  EXPORT: 'scratch-pad:export',
  /** 打开保存对话框选择导出路径 */
  CHOOSE_EXPORT_PATH: 'scratch-pad:choose-export-path',
} as const

/** 应用图标 IPC 通道 */
export const APP_ICON_IPC_CHANNELS = {
  /** 设置应用图标（variant ID） */
  SET: 'app-icon:set',
} as const

/** Dock/Launcher 角标 IPC 通道 */
export const DOCK_BADGE_IPC_CHANNELS = {
  /** 设置系统应用角标数量 */
  SET_COUNT: 'dock-badge:set-count',
} as const

/** 快速任务窗口 IPC 通道 */
export const QUICK_TASK_IPC_CHANNELS = {
  /** 提交快速任务（渲染进程 → 主进程） */
  SUBMIT: 'quick-task:submit',
  /** 隐藏快速任务窗口 */
  HIDE: 'quick-task:hide',
  /** 通知渲染进程聚焦输入框 */
  FOCUS: 'quick-task:focus',
  /** 重新注册全局快捷键（设置变更后） */
  REREGISTER_GLOBAL_SHORTCUTS: 'quick-task:reregister-global-shortcuts',
} as const

/** 语音输入 IPC 通道 */
export const VOICE_DICTATION_IPC_CHANNELS = {
  /** 获取语音输入设置 */
  GET_SETTINGS: 'voice-dictation:get-settings',
  /** 更新语音输入设置 */
  UPDATE_SETTINGS: 'voice-dictation:update-settings',
  /** 测试豆包 ASR 连接 */
  TEST_CONNECTION: 'voice-dictation:test-connection',
  /** 唤起或停止语音输入浮窗 */
  TOGGLE: 'voice-dictation:toggle',
  /** 开始语音输入会话 */
  START: 'voice-dictation:start',
  /** 发送音频分片 */
  SEND_AUDIO: 'voice-dictation:send-audio',
  /** 停止语音输入会话 */
  STOP: 'voice-dictation:stop',
  /** 取消语音输入会话 */
  CANCEL: 'voice-dictation:cancel',
  /** 输出最终文本 */
  COMMIT: 'voice-dictation:commit',
  /** 隐藏语音输入窗口 */
  HIDE: 'voice-dictation:hide',
  /** 调整语音输入窗口高度 */
  RESIZE: 'voice-dictation:resize',
  /** 窗口显示后通知渲染进程开始 */
  SHOWN: 'voice-dictation:shown',
  /** 全局快捷键请求当前录音停止 */
  TOGGLE_STOP: 'voice-dictation:toggle-stop',
  /** 转写文本事件 */
  TRANSCRIPT: 'voice-dictation:transcript',
  /** 状态事件 */
  STATE: 'voice-dictation:state',
  /** 主窗口插入文本 */
  INSERT_TEXT: 'voice-dictation:insert-text',
  /** 检查麦克风权限状态 */
  CHECK_MIC_PERMISSION: 'voice-dictation:check-mic-permission',
  /** 请求麦克风权限 */
  REQUEST_MIC_PERMISSION: 'voice-dictation:request-mic-permission',
} as const

/** 快速任务提交输入 */
export interface QuickTaskSubmitInput {
  /** 任务文本内容 */
  text: string
  /** 目标模式 */
  mode: 'chat' | 'agent'
  /** 附件列表（base64 编码或本地路径引用） */
  files?: QuickTaskFile[]
}

/** 快速任务附件 */
export interface QuickTaskFile {
  filename: string
  mediaType: string
  base64?: string
  sourcePath?: string
  size: number
}

/** 主窗口接收的快速任务打开会话数据 */
export interface QuickTaskOpenSessionData {
  mode: 'chat' | 'agent'
  text: string
  files?: QuickTaskFile[]
}

/** 菜单栏打开 Agent 会话事件 */
export interface TrayOpenAgentSessionData {
  /** Agent 会话 ID */
  sessionId: string
  /** 标签页标题 */
  title: string
}

/** 菜单栏创建会话事件 */
export interface TrayCreateSessionData {
  /** 目标模式 */
  mode: 'chat' | 'agent'
}

/** 菜单栏 IPC 事件通道 */
export const TRAY_IPC_CHANNELS = {
  /** 打开已有 Agent 会话 */
  OPEN_AGENT_SESSION: 'tray:open-agent-session',
  /** 创建新会话 */
  CREATE_SESSION: 'tray:create-session',
} as const

/** 当前 Core 内核目标的去敏展示信息。 */
export interface CoreEndpointSummary {
  id: string
  label: string
  baseUrl: string
}

/** 单条线路的独立探活结果；不切换当前连接。 */
export interface CoreEndpointTestResult {
  latencyMs: number
  coreId: string
  version: string
  platform?: string
  osId?: string
}

export interface CoreTargetInput {
  name: string
  baseUrl: string
  token: string
  label?: string
  expectedCoreId?: string
}

export interface CoreEndpointInput {
  endpointId?: string
  label?: string
  baseUrl: string
  token?: string
  /** Owner 直连线路（如 SSH 转发的 http://127.0.0.1）：不继承配对 identityPin/bindingId。 */
  plainOwnerEndpoint?: boolean
}

export interface CoreTargetSummary {
  /** 执行归属独立于连接/身份状态；仅显式 legacy 可使用桌面执行链。 */
  executionOwner?: 'core' | 'legacy'
  expiresAt?: number
  id: string
  name: string
  kind: 'local' | 'remote'
  independent?: boolean
  baseUrl?: string
  endpoints?: CoreEndpointSummary[]
  selectedEndpointId?: string
  latencyMs?: number
  /** starting=本机内核进程启动中；connecting=已发起握手/重连；两者都不是故障。 */
  status: 'starting' | 'connecting' | 'connected' | 'disconnected' | 'error'
  /** 当前目标断线后正在自动重连；用于线路选择页展示状态。 */
  reconnecting?: boolean
  reconnectAttempt?: number
  /** 下次自动重连的本地时间戳。 */
  nextRetryAt?: number
  /** 最近一次连接/重连失败原因，仅本机可见。 */
  lastError?: string
  version?: string
  coreId?: string
  capabilities?: string[]
  /** 所属 Core 的运行平台；新建项目选择器据此决定路径文案。 */
  platform?: string
  /** Linux os-release 的发行版 ID；旧版 Core 可缺省。 */
  osId?: string
}

export interface CoreTargetsSnapshot {
  currentId: string
  generation: number
  revision?: number
  startup?: 'restoring' | 'offline'
  targets: CoreTargetSummary[]
}

/** 冷启动先用上次目录填充界面；身份由主进程校验，渲染层不自行跨内核复用。 */
export interface CoreCatalogCacheSnapshot {
  targetId: string
  coreId?: string
  savedAt: number
  sessions?: AgentSessionMeta[]
  workspaces?: AgentWorkspace[]
}

/** 当前 Core 内核目标管理。 */
export const CORE_TARGET_IPC_CHANNELS = {
  LIST: 'core-target:list',
  CHANNELS: 'core-target:channels',
  CREATE_CHANNEL: 'core-target:create-channel',
  UPDATE_CHANNEL: 'core-target:update-channel',
  DELETE_CHANNEL: 'core-target:delete-channel',
  FETCH_MODELS: 'core-target:fetch-models',
  TEST_CHANNEL: 'core-target:test-channel',
  TEST: 'core-target:test',
  ADD: 'core-target:add',
  UPDATE: 'core-target:update',
  SAVE_ENDPOINT: 'core-target:save-endpoint',
  SELECT_ENDPOINT: 'core-target:select-endpoint',
  TEST_ENDPOINT: 'core-target:test-endpoint',
  CATALOG_CACHE: 'core-target:catalog-cache',
  REMOVE_ENDPOINT: 'core-target:remove-endpoint',
  SELECT: 'core-target:select',
  REMOVE: 'core-target:remove',
} as const


export const STORAGE_IPC_CHANNELS = {
  /** 计算各目录存储统计 */
  GET_STATS: 'storage:get-stats',
  /** 按选项清理存储 */
  CLEANUP: 'storage:cleanup',
  /** 仅清理临时文件（启动时/快速清理） */
  CLEANUP_TEMP: 'storage:cleanup-temp',
  /** 预览历史会话整理：只统计可收敛的超限行与体积，不写入 */
  SESSION_COMPACTION_PREVIEW: 'storage:session-compaction-preview',
  /** 执行历史会话整理：就地收敛超限行，不删除任何会话 */
  SESSION_COMPACTION_APPLY: 'storage:session-compaction-apply',
  /** 按需取回被外部化的会话消息完整内容（用户点击时调用） */
  SESSION_RESOLVE_BLOBS: 'storage:session-resolve-blobs',
} as const
