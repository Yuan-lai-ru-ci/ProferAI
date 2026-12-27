/**
 * 运行时相关类型定义
 * 用于 Electron 应用的运行时环境检测和状态管理
 */

/**
 * 支持的操作系统平台
 */
export type Platform = 'darwin' | 'linux' | 'win32'

/**
 * 支持的 CPU 架构
 */
export type Architecture = 'arm64' | 'x64'

/**
 * 平台-架构组合标识
 * 用于确定下载哪个 Bun 二进制文件
 */
export type PlatformArch =
  | 'darwin-arm64'
  | 'darwin-x64'
  | 'linux-arm64'
  | 'linux-x64'
  | 'win32-x64'

/**
 * Bun 二进制下载信息
 */
export interface BunDownloadInfo {
  /** 目标平台架构 */
  platformArch: PlatformArch
  /** 下载 URL */
  url: string
  /** Bun GitHub releases 中的文件名 */
  zipFileName: string
  /** 解压后的二进制文件名 */
  binaryName: string
}

/**
 * Bun 运行时状态
 */
export interface BunRuntimeStatus {
  /** 是否可用 */
  available: boolean
  /** Bun 二进制路径 */
  path: string | null
  /** Bun 版本号 */
  version: string | null
  /** 来源：system（系统 PATH）| bundled（打包内置）| vendor（开发环境 vendor 目录）*/
  source: 'system' | 'bundled' | 'vendor' | null
  /** 错误信息（如果不可用）*/
  error: string | null
}

/**
 * Node.js 运行时状态
 */
export interface NodeRuntimeStatus {
  /** 是否可用 */
  available: boolean
  /** Node.js 版本号 */
  version: string | null
  /** Node.js 可执行路径 */
  path: string | null
  /** 错误信息（如果不可用）*/
  error: string | null
}

/**
 * Git 运行时状态
 */
export interface GitRuntimeStatus {
  /** 是否可用 */
  available: boolean
  /** Git 版本号 */
  version: string | null
  /** Git 可执行路径 */
  path: string | null
  /** 错误信息（如果不可用）*/
  error: string | null
}

/**
 * Git 仓库状态
 */
export interface GitRepoStatus {
  /** 是否为 Git 仓库 */
  isRepo: boolean
  /** 当前分支名称 */
  branch: string | null
  /** 是否有未提交的更改 */
  hasChanges: boolean
  /** 远程仓库 URL */
  remoteUrl: string | null
}

/** 变更文件状态 */
export type ChangedFileStatus = 'modified' | 'deleted' | 'untracked'

/** 文件来源标识 */
export type ChangeSource = 'session' | 'workspace' | 'both' | 'none'

/** 单个变更文件条目 */
export interface ChangedFileEntry {
  /** 文件路径（相对于仓库根） */
  filePath: string
  /** 变更状态 */
  status: ChangedFileStatus
  /** 新增行数 */
  additions: number
  /** 删除行数 */
  deletions: number
  /** 文件来源 */
  source: ChangeSource
  /** 所属 Git 仓库根目录 */
  gitRoot: string
}

/** 单个未追踪文件条目 */
export interface UntrackedFileEntry {
  /** 文件路径（相对于仓库根） */
  filePath: string
  /** 所属 Git 仓库根目录 */
  gitRoot: string
}

/** 未暂存变更结果 */
export interface UnstagedChangesResult {
  /** 是否为 Git 仓库 */
  isGitRepo: boolean
  /** 已追踪文件的变更列表 */
  files: ChangedFileEntry[]
  /** 未追踪文件列表 */
  untrackedFiles: UntrackedFileEntry[]
  /** Git 仓库根目录名数组（多仓库场景用于分组显示） */
  gitRootNames: string[]
}

/** Git Worktree 信息 */
export interface WorktreeInfo {
  /** worktree 绝对路径 */
  path: string
  /** 分支名 */
  branch: string
  /** HEAD commit hash (short) */
  head: string
  /** 是否为主 worktree */
  isMain: boolean
  /** 显示名（路径最后一段） */
  name: string
}

/** 获取文件 Diff 的输入 */
export interface GetFileDiffInput {
  dirPath: string
  filePath: string
  /** 文件所属 Git 仓库根，多仓库场景下必须传入 */
  gitRoot?: string
  /** 当前 Agent 会话 ID，用于主进程校验可访问路径 */
  sessionId?: string
  /** 基准 ref（如 "origin/main"），用于 worktree vs main 模式 */
  baseRef?: string
}

/** 独立预览窗口输入 */
export interface DetachedPreviewWindowInput {
  /** 当前 Agent 会话 ID，用于主进程校验可访问路径 */
  sessionId: string
  /** 要预览的文件路径 */
  filePath: string
  /** Diff 模式下的工作目录；纯预览模式下作为路径解析候选 */
  dirPath: string
  /** 文件所属 Git 仓库根，多仓库场景下必须传入 */
  gitRoot?: string
  /** true = 纯文件预览，false/undefined = diff 模式 */
  previewOnly?: boolean
  /** true = 预览只读，不允许从预览面板写回临时/源文件 */
  readOnly?: boolean
  /** 候选基础目录（previewOnly 模式下用于路径解析） */
  basePaths?: string[]
  /** 窗口标题 */
  title?: string
}

/** 独立预览窗口数据 */
export interface DetachedPreviewWindowData extends DetachedPreviewWindowInput {
  id: string
}

/** Revert 文件变更的输入 */
export interface RevertFileInput {
  dirPath: string
  filePath: string
  /** 文件所属 Git 仓库根，多仓库场景下必须传入 */
  gitRoot?: string
  /** 当前 Agent 会话 ID，用于主进程校验可访问路径 */
  sessionId?: string
}

/** 文件预览/附加目录 IPC 的访问上下文 */
export interface FileAccessOptions {
  /** 当前 Agent 会话 ID，主进程据此查会话和工作区授权目录 */
  sessionId?: string
  /** 工作区 slug；通常可由 sessionId 推导，少数无 session 调用可显式传入 */
  workspaceSlug?: string
  /** 路径解析候选目录；主进程会先过滤到已授权目录内再使用 */
  candidateBasePaths?: string[]
  /** 预检模式：仅快速判断文件是否存在，不做全局递归搜索（FilePathChip 批量预检用，避免主进程被同步目录搜索阻塞） */
  preflight?: boolean
}

/** 已授权本地文件的 profer-file URL */
export interface ResolvedFileUrl {
  url: string
  /** 主进程最终解析到的本地绝对路径，供路径 chip 展示和预览标题使用。 */
  resolvedPath?: string
}

/** 文件路径 chip 的一次候选搜索请求。授权根目录由主进程根据 sessionId 构造。 */
export interface FileSearchCandidateRequest {
  requestId: string
  sessionId: string
  targetName: string
  /** 完整/绝对路径搜索时使用；存在时主进程只查询该路径，不按文件名递归搜索。 */
  targetPath?: string
  mode: 'simple' | 'deep'
  alreadyFound: string[]
}

/** 文件路径 chip 的一次候选搜索结果；简单搜索返回一个 candidate，深度搜索可返回多个 candidates。 */
export interface FileSearchCandidateResult {
  requestId: string
  candidate?: { path: string }
  candidates?: Array<{ path: string }>
  done: boolean
  cancelled: boolean
  error?: string
}

/** Office 文件内联预览类型 */
export type OfficePreviewKind = 'spreadsheet' | 'presentation'

/** Office 文件内联预览结果 */
export interface OfficePreviewResult {
  resolvedPath: string
  kind: OfficePreviewKind
  html: string
  text: string
}

/**
 * Git Bash 运行时状态（Windows 平台）
 */
export interface GitBashStatus {
  /** 是否可用 */
  available: boolean
  /** bash.exe 可执行路径 */
  path: string | null
  /** Bash 版本号 */
  version: string | null
  /** 错误信息（如果不可用）*/
  error: string | null
}

/** 系统编辑器应用信息 */
export interface EditorApp {
  /** 显示名称，如 "Visual Studio Code" */
  name: string
  /** .app 路径，如 "/Applications/Visual Studio Code.app" */
  path: string
}

/** 某个文件路径在本机系统中的默认打开应用信息 */
export interface DefaultAppInfo {
  /** 显示名称，如 "Visual Studio Code"、"Typora"、"Preview" */
  name: string
  /** 应用绝对路径（macOS 为 .app bundle，Windows 为 .exe），用于点击打开/调试 */
  appPath: string
  /** App 图标的 PNG dataURL；通过 Electron app.getFileIcon 抓取 */
  iconDataUrl: string
}

/**
 * WSL 运行时状态（Windows 平台）
 */
export interface WslStatus {
  /** 是否可用 */
  available: boolean
  /** WSL 版本（1 或 2）*/
  version: 1 | 2 | null
  /** 默认 WSL 发行版 */
  defaultDistro: string | null
  /** 已安装的发行版列表 */
  distros: string[]
  /** 错误信息（如果不可用）*/
  error: string | null
}

/**
 * Shell 环境状态（Windows 平台特有）
 */
export interface ShellEnvironmentStatus {
  /** Git Bash 状态 */
  gitBash: GitBashStatus
  /** WSL 状态 */
  wsl: WslStatus
  /** 推荐使用的 Shell 环境 */
  recommended: 'git-bash' | 'wsl' | null
}

/**
 * 完整运行时状态
 */
export interface RuntimeStatus {
  /** Node.js 运行时状态 */
  node: NodeRuntimeStatus
  /** Bun 运行时状态 */
  bun: BunRuntimeStatus
  /** Git 运行时状态 */
  git: GitRuntimeStatus
  /** Shell 环境状态（仅 Windows 平台）*/
  shell?: ShellEnvironmentStatus
  /** Shell 环境变量是否已加载（仅 macOS 相关）*/
  envLoaded: boolean
  /** 初始化时间戳 */
  initializedAt: number
}

/**
 * 运行时初始化选项
 */
export interface RuntimeInitOptions {
  /** 是否跳过 Shell 环境加载（用于测试或特殊场景）*/
  skipEnvLoad?: boolean
  /** 是否跳过 Node.js 检测 */
  skipNodeDetection?: boolean
  /** 是否跳过 Bun 检测 */
  skipBunDetection?: boolean
  /** 是否跳过 Git 检测 */
  skipGitDetection?: boolean
  /** 是否跳过 Shell 环境检测（仅 Windows）*/
  skipShellDetection?: boolean
}

/**
 * Shell 环境加载结果
 */
export interface ShellEnvResult {
  /** 是否成功加载 */
  success: boolean
  /** 加载的环境变量数量 */
  loadedCount: number
  /** 错误信息（如果失败）*/
  error: string | null
}

/**
 * IPC 通道名称常量
 */
export const IPC_CHANNELS = {
  /** 获取运行时状态 */
  GET_RUNTIME_STATUS: 'runtime:get-status',
  /** 重新初始化运行时（用户安装完 Git/Node 后触发） */
  REINIT_RUNTIME: 'runtime:reinit',
  /** 获取指定目录的 Git 仓库状态 */
  GET_GIT_REPO_STATUS: 'git:get-repo-status',
  /** 获取未暂存的变更文件列表 */
  GET_UNSTAGED_CHANGES: 'git:get-unstaged-changes',
  /** 获取单个文件的 diff */
  GET_FILE_DIFF: 'git:get-file-diff',
  /** 获取未追踪文件内容 */
  GET_UNTRACKED_CONTENT: 'git:get-untracked-content',
  /** 还原文件变更 */
  REVERT_FILE: 'git:revert-file',
  GET_DIFF_CONTENTS: 'git:get-diff-contents',
  /** 列出 Git Worktree */
  LIST_WORKTREES: 'git:list-worktrees',
  /** 获取 Worktree 相对于基准分支的全量变更 */
  GET_WORKTREE_CHANGES: 'git:get-worktree-changes',
  /** 在系统默认浏览器中打开外部链接 */
  OPEN_EXTERNAL: 'shell:open-external',
  /** 用系统默认应用打开任意文件 */
  SYSTEM_OPEN_FILE: 'shell:system-open-file',
  /** 在系统文件管理器（访达/资源管理器）中显示文件 */
  SHOW_ITEM_IN_FOLDER: 'shell:show-item-in-folder',
  /** 扫描系统中可用的编辑器应用 */
  SCAN_EDITORS: 'shell:scan-editors',
  /** 查询某个文件在本机系统中的默认打开应用信息（带图标） */
  GET_DEFAULT_APP_FOR_FILE: 'shell:get-default-app-for-file',
  /** 打开独立预览窗口 */
  OPEN_DETACHED_PREVIEW: 'preview:open-detached',
  /** 获取独立预览窗口数据 */
  GET_DETACHED_PREVIEW_DATA: 'preview:get-detached-data',
  /** 最小化窗口 */
  WINDOW_MINIMIZE: 'window:minimize',
  /** 最大化/还原窗口 */
  WINDOW_MAXIMIZE: 'window:maximize',
  /** 关闭窗口 */
  WINDOW_CLOSE: 'window:close',
  /** macOS 27+ 自绘标题栏拖动兜底：按下后由主进程按光标位移移动窗口 */
  WINDOW_DRAG_START: 'window:drag-start',
  /** 结束自绘标题栏拖动 */
  WINDOW_DRAG_END: 'window:drag-end',
  /** macOS 27+ 自绘标题栏双击兜底：按系统偏好缩放/最小化窗口 */
  WINDOW_TITLEBAR_DOUBLE_CLICK: 'window:titlebar-double-click',
  /** 窗口是否最大化 */
  WINDOW_IS_MAXIMIZED: 'window:is-maximized',
  /** macOS 原生全屏状态查询 */
  WINDOW_IS_FULL_SCREEN: 'window:is-full-screen',
  /** macOS 原生全屏状态变化（主进程 → 渲染进程） */
  WINDOW_FULL_SCREEN_CHANGED: 'window:full-screen-changed',
  /** 窗口最大化状态变化通知（主进程 → 渲染进程） */
  WINDOW_MAXIMIZE_CHANGED: 'window:maximize-changed',
  /** 读取当前主应用窗口的引导信息（窗口 ID、是否主窗口、初始 Tab） */
  WINDOW_GET_BOOTSTRAP: 'window:get-bootstrap',
  WINDOW_REPORT_SESSIONS: 'window:report-sessions',
  WINDOW_APP_WINDOWS_CHANGED: 'window:app-windows-changed',
  WINDOW_FOCUS_SESSION: 'window:focus-session',
  WINDOW_SESSION_NAVIGATION: 'window:session-navigation',
  WINDOW_MOVE_SESSION_HERE: 'window:move-session-here',
  WINDOW_MOVE_PREPARE: 'window:move-prepare',
  WINDOW_MOVE_ACCEPT: 'window:move-accept',
  WINDOW_MOVE_REPLY: 'window:move-reply',
  WINDOW_REPORT_PHASE: 'window:report-phase',
  WINDOW_ACK_TAB_HANDOFF: 'window:ack-tab-handoff',
  WINDOW_TAB_HANDOFF: 'window:tab-handoff',
  WINDOW_CONFIRM_BOOTSTRAP: 'window:confirm-bootstrap',
  /** 把当前窗口的会话 Tab 移动到一个新主窗口 */
  WINDOW_OPEN_TAB_IN_NEW_WINDOW: 'window:open-tab-in-new-window',
  /** 独立会话窗口把当前会话移回主窗口（renderer → main） */
  WINDOW_RETURN_TO_MAIN: 'window:return-to-main',
  /** 主窗口接收独立窗口回归的 Tab（main → renderer） */
  WINDOW_REATTACH_TAB: 'window:reattach-tab',
  /** 截图导出：将 HTML 渲染为 PNG 图片 */
  SCREENSHOT_CAPTURE: 'screenshot:capture',
  /** 使 git diff 缓存失效（Agent 写文件/git 突变后调用，传 changedPath 可定向失效） */
  INVALIDATE_GIT_DIFF_CACHE: 'git:invalidate-diff-cache',
} as const

/**
 * 可被移动到独立主窗口的 Tab 类型。
 *
 * 浏览器 / 插件页依赖主窗口的原生 View，文件预览属于会话工作 Tab；
 * 这些暂不参与多窗口迁移。
 */
export type MainWindowTabType = 'chat' | 'agent'

/** 移动到一个新主窗口时携带的 Tab 快照 */
export interface MainWindowTabPayload {
  id: string
  type: MainWindowTabType
  sessionId: string
  title: string
  parentSessionId?: string
  /** 未发送的输入草稿（纯文本）；拆窗时随 Tab 一起带走，避免用户输入丢失 */
  draft?: string
  /** 未发送的富文本草稿（含引用胶囊等结构）；与 draft 一起拆窗，避免划词引用退化 */
  draftHtml?: string
}

/** 主应用窗口类型：完整主界面 / 独立会话窗口 */
export type MainWindowKind = 'main' | 'session'

export interface AppWindowSession {
  type: 'chat' | 'agent'
  sessionId: string
}

/** main 在每个接收窗口的 Core 上下文中采样，异步交接不得跨 generation。 */
export interface WindowMoveCore {
  targetId: string
  coreId?: string
  generation: number
}

export interface PrepareWindowSessionMove {
  handoffId: string
  session: AppWindowSession
  core: WindowMoveCore
}

/** probe/activate must inspect an existing exact (type, sessionId) tab; never create one. */
export interface WindowSessionNavigation extends PrepareWindowSessionMove {
  action: 'probe' | 'activate' | 'open-local'
  intentId: string
}
export type WindowNavigationResult = 'local' | 'other' | 'blocked'

export interface AcceptWindowSessionMove {
  handoffId: string
  tab: MainWindowTabPayload
  core: WindowMoveCore
}

export type PrepareWindowSessionMoveResult = { tab: MainWindowTabPayload } | { error: string }
export interface WindowMoveResult { ok: boolean; error?: string }

export interface AppWindowSummary {
  windowId: string
  isPrimary: boolean
  sessions: AppWindowSession[]
}

/** 主应用窗口启动时向主进程读取的引导信息 */
export interface MainWindowBootstrap {
  /** 主进程分配的稳定窗口 ID；首个主窗口为 'primary'，接任不改变原窗口 ID。 */
  windowId: string
  openWindows: AppWindowSummary[]
  /** 窗口类型：main = 完整主界面，session = 单会话独立窗口 */
  kind: MainWindowKind
  /** 是否是应用主窗口（负责持久化 Tab 状态与启动闪屏） */
  isPrimary: boolean
  /** 会话窗口创建时指定要打开的 Tab；主窗口为 null */
  initialTab: MainWindowTabPayload | null
  handoffId?: string
  recoverableHandoffs?: WindowTabHandoffEvent[]
}

/** 「在新窗口打开」的结果 */
export interface WindowTabHandoffEvent {
  /** 既有窗口交接的源标签一直保留到目标确认（与创建新窗口的提前 detach 不同）。 */
  existingWindowMove?: true
  sourceGeneration?: number
  sourceCore: { targetId: string; coreId?: string }
  status: 'committed' | 'failed'
  handoffId: string
  tab: MainWindowTabPayload
  error?: string
}

export interface OpenTabInNewWindowResult {
  ok: boolean
  accepted?: boolean
  handoffId?: string
  error?: string
}

/**
 * IPC 通道名称类型
 */
export type IpcChannel = (typeof IPC_CHANNELS)[keyof typeof IPC_CHANNELS]

/**
 * 截图导出的统一配额。
 *
 * 渲染端做廉价预检（元素数 / 原始 HTML 字节数），失败立即向用户反馈，避免昂贵的
 * inlineComputedStyles + IPC 传输后才被主进程拒绝。主进程兜底拦截（含 inline 样式
 * 后的 HTML 字节数、最终像素预算），构成纵深防御。
 */
export const SCREENSHOT_LIMITS = {
  /** 渲染端预检：编辑器 DOM 元素数上限。超过会导致 inlineComputedStyles 卡顿明显 */
  MAX_ELEMENTS: 3000,
  /** 渲染端预检：原始 outerHTML 字节数上限（不含 inline 样式）。膨胀系数 5-10× 对应主进程 12MB */
  MAX_RAW_HTML_BYTES: 2 * 1024 * 1024,
  /** 主进程兜底：含 inline 样式的 HTML 字节数上限 */
  MAX_HTML_BYTES: 12 * 1024 * 1024,
  /** 主进程兜底：渲染像素预算（width × height × scale²）。4 字节/像素 ≈ 400MB */
  MAX_PIXELS: 100_000_000,
  /** 输出图片宽度下限 */
  MIN_WIDTH: 480,
  /** 输出图片宽度上限。渲染端与主进程统一 */
  MAX_WIDTH: 1600,
} as const
