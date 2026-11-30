import { runCoreWindow } from './lib/core-window-scope'
import './lib/core-ipc-scope'
import { currentCoreId, listCoreTargets, parseCoreSessionId, setWindowCoreChangedHandler, windowUsesLocalCore } from './lib/core-target-service'
import { isIndependentLocalCore, isLocalCoreEnabled } from './lib/core-local-mode'
import './lib/core-local-bootstrap'
import { configureLocalCoreRetry, retryLocalCore, updateLocalCoreStatus } from './lib/core-local-service'
import { app, BrowserWindow, dialog, Menu, powerMonitor, protocol, screen, shell } from 'electron'
import { join } from 'path'
import { createConnection } from 'net'
import { existsSync } from 'fs'
import { appendDevDiagnostic } from './lib/dev-diagnostics-log'
import { localCoreOwnsBusinessData } from './lib/core-business-ownership'
import { decodeCorePairLink, handleCorePairLink, readCorePairLinkFromArgv, shouldAutoSelectPairLink } from './lib/core-deep-link'
import { stopAllSshEnvironments } from './lib/execution-environment-service'
import { pairAndSelectCoreInvitation } from './lib/core-connection-service'
import { STARTUP_STAGE_CORE_READY, STARTUP_STAGE_CORE_FAILED, STARTUP_STAGE_BOOTSTRAP_FAILED, STARTUP_STAGE_MAIN_LOADED, STARTUP_STAGE_WINDOW_CREATED, writeStartupProbe } from './lib/startup-probe'
import { flushSDKMessagePersistence } from './lib/agent-session-manager'
import { flushAgentContextUsageWrites } from './lib/agent-context-usage-store'

// 启动探针：只在发布前的启动冒烟里生效（PROFER_STARTUP_PROBE_FILE）。
// 写在模块顶部是故意的：能到这里就说明 CJS bundle 的模块求值没崩，
// 否则产物即使构建/签名全绿也一定起不来（见 0.16.27 事故）。
writeStartupProbe(STARTUP_STAGE_MAIN_LOADED)

/**
 * dev 模式下等待 Vite dev server 就绪的轮询参数。
 *
 * 冷启动实测耗时极不稳定（同机同仓库观测到 416ms / 510ms / 645ms / 1238ms / 5102ms / 9240ms），
 * 而主窗口的 loadURL 固定发生在启动约第 5s。若早于 dev server 监听端口导航，
 * Chromium 会直接返回 ERR_CONNECTION_REFUSED 且**不会自动重试**：页面停在加载态，
 * renderer 永远不会执行 notifyRendererReady()（它要等 getSettings() 成功），
 * 启动页因此一直不撤——表现为「初始界面加载很久」或彻底卡死。
 */
const DEV_SERVER_READY_TIMEOUT_MS = 30_000
const DEV_SERVER_READY_POLL_MS = 200
const DEV_SERVER_PROBE_TIMEOUT_MS = 1_000
const DEV_SERVER_LOAD_MAX_RETRIES = 5

/** 探测 TCP 端口是否已可连接（不经过 HTTP，不触碰 dev server 的变换流程）。 */
function probeDevServerPort(hostname: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: hostname, port })
    const finish = (ok: boolean): void => {
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(DEV_SERVER_PROBE_TIMEOUT_MS)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

// 仅正式 Windows 安装版声明 AUMID，使任务栏与 Profer.exe / 开始菜单快捷方式绑定。
// 开发版由裸 electron.exe 承载，刻意不声明 AUMID：任务栏使用 Electron 默认图标，
// 避免开发环境向 Windows Shell 注册或污染生产 com.profer.app 身份。
if (process.platform === 'win32' && app.isPackaged) {
  app.setAppUserModelId('com.profer.app')
}


// bootstrap 已完成单实例检查，执行存储锁由随后启动的 Core 持有。
registerProtocolsAndHandlers()

function registerProtocolsAndHandlers(): void {
  // 注册自定义协议方案为“特权”（必须在 app ready 之前）
  // 用于内联预览本地文件（renderer 用 iframe 加载 profer-file:// 资源）
  protocol.registerSchemesAsPrivileged([
    { scheme: 'profer-file', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
    // 皮肤 assets 稳定协议：skin.css 中 url(assets/...) 被替换为 profer-skin://<skinId>/assets/...，
    // 由主进程按需读取（P2：替代 base64 内联，移除大图 IPC 传输与编码开销）
    { scheme: 'profer-skin', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
    // 第三方插件页面资源。具体 handler 注册在每个插件独立 Session 上，主会话不处理该协议。
    { scheme: 'profer-plugin', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: false, stream: true } },
    // 仅受管 partition 注册的同步网页提示端点；无资源/代理能力，必须经真实 guest/frame 授权。
    { scheme: 'profer-browser-dialog', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, bypassCSP: true } },
  ])

  // Windows: 禁用 LCD 次像素抗锯齿（ClearType），改用灰度 AA。
  // ClearType 是为浅色背景+深色文字设计的，在深色代码块背景下会产生彩色边缘，导致文字模糊。
  if (process.platform === 'win32') {
    app.commandLine.appendSwitch('disable-lcd-text')
    // ANGLE 是进程级开关：它改的是整个应用（含主窗口）的 GPU 合成与光栅路径，不是只影响
    // 启动 Splash。历史上一度默认 d3d11on12 来规避部分 NVIDIA + D3D11 环境的 Splash 闪烁，
    // 但那等于让所有 Windows 用户为「仅存在 2.4 秒的启动动画」承担全程非默认 GPU 后端。
    // 现在恢复为 opt-in：默认不追加任何 switch，走 Chromium 自己的后端选择。
    const angleBackend = resolveWindowsAngleBackend()
    if (angleBackend) {
      app.commandLine.appendSwitch('use-angle', angleBackend)
      console.info(`[图形] ANGLE backend 显式指定为: ${angleBackend}`)
    }
  }

  // macOS 文件关联：在 app ready 之前注册 open-file 事件
  app.on('open-file', (event, filePath) => {
    event.preventDefault()
    handleMigrationFileOpen(filePath)
  })

  // 配对深链：profer://core-pair#…（macOS open-url / Windows-Linux second-instance / 首次 argv）
  if (app.isPackaged) {
    try {
      // macOS 的协议声明来自 electron-builder 写进 Info.plist 的 CFBundleURLTypes；
      // 这里主要服务 Windows/Linux 的运行时注册，返回 false 时留一条可诊断日志。
      if (!app.setAsDefaultProtocolClient('profer')) console.warn('[Core] 系统未接受 profer:// 协议注册（macOS 需依赖打包 Info.plist 声明）')
    } catch (error) { console.warn('[Core] 注册配对协议失败：', error) }
  }
  app.on('open-url', (event, url) => {
    event.preventDefault()
    dispatchCorePairLink(url)
  })

  // Windows 文件关联：当用户双击文件时，新实例的参数会通过 second-instance 传给已有实例
  app.on('second-instance', (_event, argv) => {
    // 安装器的退出请求：不要先弹窗口，直接走正常退出清理（会话落盘、远控/持久化收尾）。
    if (isQuitRequest(argv)) {
      console.log('[退出] 收到外部退出请求，正在退出')
      setQuitting(true)
      app.quit()
      return
    }
    showAndFocusMainWindow()
    const pairLink = readCorePairLinkFromArgv(argv)
    if (pairLink) dispatchCorePairLink(pairLink)
    const fileArg = argv.find((arg) => arg.endsWith('.profer-backup') || arg.endsWith('.profer-share'))
    if (fileArg) {
      handleMigrationFileOpen(fileArg)
    }
  })
}



import { getSettings, updateSettings } from './lib/settings-service'
import { resolveAppThemeIsDark } from './lib/app-theme-service'
import { createCenteredStartupSplashBounds, createStartupSplashHtml, SPLASH_READY_TITLE, SPLASH_REVEAL_FALLBACK_MS } from './lib/startup-splash'
import { resolveWindowsAngleBackend, summarizeGpuFeatureStatus } from './lib/windows-graphics'
import { handleProferFileRequest } from './lib/local-file-protocol'
import { handleProferSkinRequest } from './lib/skin-service'
import { disposeAgentPreviewRenderer } from './lib/agent-preview-renderer'
import { pluginViewManager } from './lib/plugins/plugin-view-manager'
import { pluginFloatingWindowManager } from './lib/plugins/plugin-floating-window'
import { registerPluginIpcHandlers } from './lib/plugins/plugin-ipc'

// 处理 EPIPE 错误：当 stdout/stderr 管道被关闭时（如 electronmon 重启），忽略写入错误
// 这在开发环境热重载时经常发生，不影响应用功能
process.stdout?.on?.('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') return
  throw err
})
process.stderr?.on?.('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') return
  throw err
})

// 清理本地环境中的 ANTHROPIC_* 变量，防止干扰应用的认证流程
// Electron 桌面应用通过渠道系统管理 API Key，不应受终端环境变量影响
// 注意：此操作必须在 initializeRuntime()（loadShellEnv）之前执行
for (const key of Object.keys(process.env)) {
  if (key.startsWith('ANTHROPIC_')) {
    delete process.env[key]
  }
}

import { createApplicationMenu, installTextContextMenus } from './menu'
import { registerIpcHandlers, setRendererReadyHandler, stopAllGoalsForProcessExit } from './ipc'
import { setAgentRewindService } from './lib/agent-rewind-gateway'
import { startDebugChannel } from './lib/debug-channel'
import { createElectronAgentRewindService } from './lib/agent-rewind-host'
import { setRemoteServiceEnabled, startRemoteService, stopRemoteService } from './lib/remote-service'
import { startAgentFabricService, stopAgentFabricService } from './lib/agent-fabric/agent-fabric-service'
import { createTray, destroyTray, getTray } from './tray'
import { getRuntimeStatus, initializeRuntime } from './lib/runtime-init'
import { seedDefaultSkills, VITE_DEV_SERVER_URL } from './lib/config-paths'
import { getConfigDir } from './lib/config-paths'
import { getWorkspacesRootPath } from './lib/workspace-locator'
import { LocalCoreLifecycle } from './lib/core-lifecycle'
import { detachLocalCoreClient } from './lib/core-local-bridge'
import { listSessionDeletionRequestsForTransfer, acknowledgeTransferredSessionDeletions, type SessionDeletionRequest } from './lib/agent-session-deletion-queue'
import { setLocalCoreClient, clearLocalCoreTargetClient, publishCoreTargetsSnapshot, activateSavedCoreTarget } from './lib/core-target-service'
import { configureGlobalSkillSystem, ensureGlobalSkillSystemReady } from './lib/global-skill-manager'
import { ensurePresetSystemReady } from './lib/agent-preset-manager'
import { getMainWindow, setMainWindow } from './lib/main-window-state'
import { isWindowTabHandoffPending, getSessionWindowInitialTab, browserSessionWindow, setBrowserHostCreatedHandler, focusSessionWindow, getSessionWindowSummaries, hasOtherVisibleMainWindow, findPrimaryWindowSuccessor, registerMainAppWindow, setPrimaryWindowCloseHandler, setPrimaryWindowChangedHandler, setMainAppWindowsChangedHandler } from './lib/main-app-windows'
import { getSessionWebContents, stopAllAgents, killOrphanedClaudeSubprocesses, initializeAgentRunLedger } from './lib/agent-service'
import {
  reconcileWorkspaceShadowOnStartup,
  SHADOW_RECONCILE_DELAY_MS,
} from './lib/workspace-shadow-reconcile'
import { runStartupAgentTranscriptAudit } from './lib/agent-transcript-audit'
import { disposePiMcpConnections, startMcpConnectionReaper } from './lib/adapters/pi-mcp-tools'
import { disposeLarkCliService } from './lib/lark-cli-service'
import { disposeLarkMcpService } from './lib/lark-mcp-service'
import { browserWindows } from './lib/browser-controller'
import { stopAllGenerations } from './lib/chat-service'
import { initAutoUpdater, cleanupUpdater } from './lib/updater/auto-updater'
import { startWorkspaceWatcher, stopWorkspaceWatcher } from './lib/workspace-watcher'
import { startChatToolsWatcher, stopChatToolsWatcher } from './lib/chat-tools-watcher'
import { getIsQuitting, setQuitting } from './lib/app-lifecycle'
import { resolveAppWindowIconPath } from './lib/app-window-icon'
import { isQuitRequest } from './lib/app-quit-command'
import { awaitQuitCleanup, resolveQuitCleanupTimeoutMs } from './lib/quit-cleanup'
import { logLifecycle } from './lib/lifecycle-diagnostics'
import {
  registerBridge,
  startAllBridges,
  startBridgeSelfHealing,
  stopAllBridges,
  stopBridgeSelfHealing,
} from './lib/bridge-registry'
import { startScheduler, stopScheduler } from './lib/automation-scheduler'
import { startPlanningReminderScheduler, stopPlanningReminderScheduler } from './lib/planning-reminder-scheduler'
import { destroyPlanningWindow } from './lib/planning-window'
import { getWindowFrameColor, updateWindowFrameAppearance } from './lib/titlebar-overlay'
import { feishuBridgeManager } from './lib/feishu-bridge-manager'
import { getFeishuMultiBotConfig } from './lib/feishu-config'
import { stopFeishuSyncSleepBlocker, syncFeishuSyncSleepBlocker } from './lib/feishu-sleep-blocker'
import { dingtalkBridgeManager } from './lib/dingtalk-bridge-manager'
import { getDingTalkMultiBotConfig } from './lib/dingtalk-config'
import { wechatBridge } from './lib/wechat-bridge'
import { getWeChatConfig } from './lib/wechat-config'
import { createQuickTaskWindow, toggleQuickTaskWindow, destroyQuickTaskWindow } from './lib/quick-task-window'
import {
  createVoiceDictationWindow,
  toggleVoiceDictationWindow,
  destroyVoiceDictationWindow,
  shouldSuppressVoiceDictationActivate,
} from './lib/voice-dictation-window'
import { registerGlobalShortcut, unregisterAllGlobalShortcuts } from './lib/global-shortcut-service'
import { maintainDevShellShortcut } from './lib/dev-shell-shortcut'
import { setProferVersion } from '@profer/core'
import { IPC_CHANNELS } from '@profer/shared'
import { TRAY_IPC_CHANNELS } from '../types'
import {
  DEFAULT_MAIN_WINDOW_ZOOM_FACTOR,
  DEFAULT_TRAFFIC_LIGHT_POSITION,
  installMacTrafficLightZoomSync,
} from './lib/mac-traffic-light'

const MIGRATION_IPC_OPEN = 'migration:open-import-file'

/** 检查文件路径是否为迁移文件，如果是则通知渲染进程打开导入流程 */
function handleMigrationFileOpen(filePath: string): void {
  if (filePath.endsWith('.profer-backup') || filePath.endsWith('.profer-share')) {
    sendToMainWindow(MIGRATION_IPC_OPEN, { filePath })
  }
}

// ===== Bridge 注册（新增 Bridge 只需在此添加一个 registerBridge 调用） =====

registerBridge({
  name: '飞书 BridgeManager',
  shouldAutoStart: () => {
    const config = getFeishuMultiBotConfig()
    return config.bots.some((b) => b.enabled && b.appId && b.appSecret)
  },
  needsRecovery: () => {
    const config = getFeishuMultiBotConfig()
    const states = feishuBridgeManager.getStates()
    return config.bots.some((bot) => (
      bot.enabled &&
      !!bot.appId &&
      !!bot.appSecret &&
      states.bots[bot.id]?.status === 'error'
    ))
  },
  start: () => feishuBridgeManager.startAll(),
  stop: () => feishuBridgeManager.stopAll(),
  recover: () => recoverEnabledFeishuBots(),
})

registerBridge({
  name: '钉钉 BridgeManager',
  shouldAutoStart: () => {
    const config = getDingTalkMultiBotConfig()
    return config.bots.some((b) => b.enabled && b.clientId && b.clientSecret)
  },
  needsRecovery: () => {
    const config = getDingTalkMultiBotConfig()
    const states = dingtalkBridgeManager.getStates()
    return config.bots.some((bot) => (
      bot.enabled &&
      !!bot.clientId &&
      !!bot.clientSecret &&
      states.bots[bot.id]?.status === 'error'
    ))
  },
  start: () => dingtalkBridgeManager.startAll(),
  stop: () => dingtalkBridgeManager.stopAll(),
  recover: () => recoverEnabledDingTalkBots(),
})

registerBridge({
  name: '微信 Bridge',
  shouldAutoStart: () => {
    const config = getWeChatConfig()
    return !!(config.enabled && config.credentials)
  },
  needsRecovery: () => wechatBridge.getStatus().status === 'error',
  start: () => wechatBridge.start(),
  stop: () => wechatBridge.stop(),
})

async function recoverEnabledFeishuBots(): Promise<void> {
  const config = getFeishuMultiBotConfig()
  let failedCount = 0
  for (const bot of config.bots) {
    if (!bot.enabled || !bot.appId || !bot.appSecret) continue
    try {
      await feishuBridgeManager.restartBot(bot.id)
    } catch (error) {
      failedCount++
      console.error(`[飞书 BridgeManager] Bot "${bot.name}" 自愈恢复失败:`, error)
    }
  }
  if (failedCount > 0) {
    throw new Error(`${failedCount} 个飞书 Bot 自愈恢复失败`)
  }
}

async function recoverEnabledDingTalkBots(): Promise<void> {
  const config = getDingTalkMultiBotConfig()
  let failedCount = 0
  for (const bot of config.bots) {
    if (!bot.enabled || !bot.clientId || !bot.clientSecret) continue
    try {
      await dingtalkBridgeManager.restartBot(bot.id)
    } catch (error) {
      failedCount++
      console.error(`[钉钉 BridgeManager] Bot "${bot.name}" 自愈恢复失败:`, error)
    }
  }
  if (failedCount > 0) {
    throw new Error(`${failedCount} 个钉钉 Bot 自愈恢复失败`)
  }
}

let mainWindow: BrowserWindow | null = null

/** 诊断 payload 解析失败时保留原始字符串，避免整条记录因解析异常而丢失。 */
function parseDiagnosticPayload(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}
let startupSplashWindow: BrowserWindow | null = null

// 启动闪屏的兜底下限（ms）。
//
// 旧实现是硬编码 2400ms 的「强制展示时长」，用户反馈开屏慢的直接来源之一：
// 即使 renderer 早就 ready，也必须看满 2.4 秒。现在它只是一个防闪烁下限：
// renderer ready 后最多再等这么久就交接，避免小窗一闪而过（<1 帧）显得像没启动。
// 真正的展示时长由 renderer 加载速度决定——加载得越快，小窗消失得越早。
const STARTUP_SPLASH_MIN_MS = 240

/** 小窗交接淡出时长（ms），需与 startup-splash 的页内淡出保持一致 */
const STARTUP_SPLASH_FADE_OUT_MS = 160

/** 启动闪屏的背景明暗：与「Agent 打开的本地预览」共用同一套解析（皮肤 tone 优先于 id 后缀启发式） */
const resolveStartupSplashDark = resolveAppThemeIsDark

/** 获取主窗口实例（供其他模块使用）。 */
export { getMainWindow }

function installWindowsZoomInFallback(win: BrowserWindow): void {
  if (process.platform !== 'win32') return

  win.webContents.on('before-input-event', (event, input) => {
    if (event.defaultPrevented || input.isComposing || input.isAutoRepeat) return
    if (input.type !== 'keyDown' || !input.control || input.alt || input.meta) return

    // Windows 下主键盘的 Ctrl++ 常会以 Ctrl+= 上报；小键盘加号也需要兜底。
    const key = input.key.toLowerCase()
    if (!['=', '+', 'numadd', 'add'].includes(key)) return

    event.preventDefault()
    const currentZoomLevel = win.webContents.getZoomLevel()
    win.webContents.setZoomLevel(Math.min(currentZoomLevel + 0.5, 9))
  })
}

/**
 * 检查窗口是否在可用显示器范围内
 * 处理外接显示器断开后窗口位于不可见区域的情况
 */
function ensureWindowOnScreen(win: BrowserWindow): void {
  const bounds = win.getBounds()
  const displays = screen.getAllDisplays()
  // 检查窗口中心点是否在任一显示器范围内
  const centerX = bounds.x + bounds.width / 2
  const centerY = bounds.y + bounds.height / 2
  const isOnScreen = displays.some((display) => {
    const { x, y, width, height } = display.workArea
    return centerX >= x && centerX <= x + width && centerY >= y && centerY <= y + height
  })
  if (!isOnScreen) {
    // 窗口不在任何屏幕内，移动到主显示器居中位置
    const primary = screen.getPrimaryDisplay()
    const { x, y, width, height } = primary.workArea
    win.setBounds({
      x: x + Math.round((width - bounds.width) / 2),
      y: y + Math.round((height - bounds.height) / 2),
      width: bounds.width,
      height: bounds.height,
    })
    console.log('[窗口] 窗口已重新定位到主显示器')
  }
}

/** 显示并聚焦主窗口，确保窗口在可见区域；若窗口已销毁则重新创建 */
function showAndFocusMainWindow(): void {
  if (process.platform === 'darwin') {
    if (app.dock) app.dock.show()
    app.show()
  }

  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow()
    return
  }
  ensureWindowOnScreen(mainWindow)
  if (mainWindow.isMinimized()) {
    mainWindow.restore()
  }
  mainWindow.show()
  mainWindow.focus()
}

function saveMainWindowState(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  const isMaximized = mainWindow.isMaximized()
  const isFullScreen = mainWindow.isFullScreen()
  // 最大化/全屏时用 getNormalBounds() 保存恢复后的尺寸，
  // 避免 macOS 全屏关闭后下次启动用全屏坐标恢复导致黑屏（上游 PR #1119）
  const bounds = (isMaximized || isFullScreen) ? mainWindow.getNormalBounds() : mainWindow.getBounds()
  updateSettings({
    mainWindowState: {
      width: bounds.width,
      height: bounds.height,
      x: bounds.x,
      y: bounds.y,
      isMaximized,
      // macOS 原生全屏必须单独记录：isMaximized 在全屏态下为 false，
      // 只看它会把「退出时全屏」误判成普通窗口。
      isFullScreen,
    },
  })
}

// 两种完整窗口都在加载页面前注册 guest 宿主，接任只更换主窗角色，不重挂其他窗口的 guest。
setBrowserHostCreatedHandler(win => browserWindows.register(win))
setWindowCoreChangedHandler(sender => browserWindows.onWindowCoreChanged(sender))
browserWindows.sessionWindow = browserSessionWindow
browserWindows.canClaimSession = (sender, id) => {
  if (isWindowTabHandoffPending(sender, id)) return false
  const initial = getSessionWindowInitialTab(sender)
  return (initial?.type === 'agent' && initial.sessionId === id) || sender === getSessionWebContents(id)
}
browserWindows.acceptsSession = (sender, id) => {
  const remote = parseCoreSessionId(id)
  return remote ? !windowUsesLocalCore(sender.id) && runCoreWindow(sender.id, currentCoreId) === remote.coreId : windowUsesLocalCore(sender.id)
}
browserWindows.backgroundWindow = () => {
  const fallback = getMainWindow()
  if (fallback && !fallback.isDestroyed() && windowUsesLocalCore(fallback.webContents.id)) return fallback.webContents
  return BrowserWindow.getAllWindows().find(win => !win.isDestroyed() && browserWindows.has(win.webContents) && windowUsesLocalCore(win.webContents.id))?.webContents
}
setPrimaryWindowChangedHandler(win => {
  mainWindow = win
  if (win) {
    pluginViewManager.setOwnerWindow(win)
    // 监听器原先捕获旧窗口，重新绑定后文件变化仍可到达接任窗口。
    stopWorkspaceWatcher()
    startWorkspaceWatcher(win)
    // 接任窗口原先只有次级窗口事件；补主窗口状态持久化，不改变其 Core/Tab。
    let saveTimer: ReturnType<typeof setTimeout> | undefined
    const saveIfPrimary = (): void => {
      if (saveTimer) clearTimeout(saveTimer)
      saveTimer = setTimeout(() => {
        saveTimer = undefined
        if (getMainWindow() === win) saveMainWindowState()
      }, 500)
    }
    win.on('resize', saveIfPrimary)
    win.on('move', saveIfPrimary)
    win.once('closed', () => { if (saveTimer) clearTimeout(saveTimer) })
  } else {
    pluginViewManager.dispose()
  }
})

setPrimaryWindowCloseHandler(win => {
  if (getIsQuitting()) return true
  saveMainWindowState()
  if (findPrimaryWindowSuccessor(win)) return true
  if (process.platform === 'darwin') {
    // 只剩最后一个完整窗口时保持原 macOS 隐藏语义；异步回调绑定窗口实例。
    let hidden = false
    const hide = (): void => {
      if (hidden || win.isDestroyed() || getIsQuitting()) return
      hidden = true
      win.hide()
      if (!hasOtherVisibleMainWindow(win)) app.hide()
    }
    if (win.isFullScreen()) {
      win.setFullScreen(false)
      const timeout = setTimeout(hide, 1000)
      win.once('leave-full-screen', () => { clearTimeout(timeout); hide() })
    } else hide()
    return false
  }
  if (process.platform === 'win32' && getTray()) {
    win.hide()
    return false
  }
  return true
})

function createWindow(): void {
  const iconPath = resolveAppWindowIconPath()
  const iconExists = iconPath != null

  if (!iconExists) {
    console.warn('App icon not found for platform:', process.platform)
  }

  const isMac = process.platform === 'darwin'
  const isWindows = process.platform === 'win32'

  const titleBarOptions = isMac
    ? {
        // 使用完整隐藏标题栏：hiddenInset 即使隐藏原生按钮仍保留系统标题栏命中区，
        // 会吞掉自定义红绿灯的 hover/click。
        titleBarStyle: 'hidden' as const,
        trafficLightPosition: DEFAULT_TRAFFIC_LIGHT_POSITION,
        vibrancy: 'under-window' as const,
        visualEffectState: 'followWindow' as const,
      }
    : isWindows
      ? { titleBarStyle: 'hidden' as const }
      : {}

  const savedState = getSettings().mainWindowState
  const initialBounds = savedState
    ? { width: savedState.width, height: savedState.height, x: savedState.x, y: savedState.y }
    : { width: 1400, height: 900 }

  const createdWindow = new BrowserWindow({
    ...initialBounds,
    minWidth: 800,
    minHeight: 600,
    icon: iconExists ? iconPath : undefined,
    // Windows 非客户区/DWM 在静止窗口时也可能露出 BrowserWindow 底色。
    // 显式使用当前主题框架色，避免 Electron 默认白色形成一圈白边。
    backgroundColor: getWindowFrameColor(),
    show: false,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      // 仅可信主界面可创建 guest；每次 attach 仍由 BrowserGuestManager 校验一次性票据。
      webviewTag: true,
      // 移动端消息仍需在窗口隐藏、最小化或被其他窗口遮挡时实时落到桌面状态。
      // 默认后台节流会暂停/降频 renderer 的定时器与动画帧，导致消息直到重新显示窗口才提交。
      backgroundThrottling: false,
    },
    ...titleBarOptions,
  })
  // 主窗口必须先注册到多窗口注册表，renderer 才能读到窗口引导信息；
  // 后续次级窗口（标签拖出 / 右键在新窗口打开）共用同一套注册表。
  registerMainAppWindow(createdWindow, { isPrimary: true })
  // 启动冒烟的「窗口真的建出来了」信号：到这一步才算应用起得来；
  // renderer 白屏不属本次事故的判定范围（那由 startup budget / 日常验收盯）。
  writeStartupProbe(STARTUP_STAGE_WINDOW_CREATED, { version: app.getVersion() })
  // 主界面保持 100% 页面缩放：非整数缩放（如 110%）会与系统 DPI 相乘得到 1.375，
  // Chromium 会把 border-radius 圆角光栅成 45° 斜切（圆角被“切掉”）。
  // 详见 DEFAULT_MAIN_WINDOW_ZOOM_FACTOR 注释。
  createdWindow.webContents.setZoomFactor(DEFAULT_MAIN_WINDOW_ZOOM_FACTOR)
  // GPU 合成/光栅状态落日志：GPU 进程崩溃后 Chromium 会静默降级到软件合成且不自动恢复，
  // 表现为动画与流式输出掉到个位数帧率。没有这条日志时，这种降级会被误判成「渲染代码慢」，
  // 从而在错误的层面做优化。等页面加载完再读，保证 GPU 进程已完成能力协商。
  createdWindow.webContents.once('did-finish-load', () => {
    const status = app.getGPUFeatureStatus()
    const diagnostics = summarizeGpuFeatureStatus(status)
    if (diagnostics.degraded) {
      console.warn(`[图形] ${diagnostics.summary}`)
      console.warn('[图形] 完整 GPU 能力表:', JSON.stringify(status))
      return
    }
    console.info(`[图形] ${diagnostics.summary}`)
  })
  // 开发版将 renderer Console 直接镜像到 supervisor 日志，白屏/模块加载失败可无需手动打开 DevTools 即定位。
  // 对话 resize 调试日志额外落盘（异步写入）。终端 scrollback（例如 Ghostty）不可由自动化稳定回放，
  // 只持久化带专用前缀的结构化诊断，避免把正常 renderer 日志无限写入用户目录。
  if (!app.isPackaged) {
    const diagnosticsDir = join(app.getPath('userData'), 'diagnostics')

    createdWindow.webContents.on('console-message', (_event, level, message, line, sourceId) => {
      const severity = ['verbose', 'info', 'warning', 'error'][level] ?? String(level)
      console.log(`[renderer:${severity}] ${sourceId}:${line} ${message}`)

      if (message.startsWith('[CONVERSATION-SCROLL-DEBUG] ') && process.env.PROFER_DEV_DIAGNOSTICS === '1') {
        appendDevDiagnostic(diagnosticsDir, 'conversation-scroll-debug.jsonl', {
          timestamp: new Date().toISOString(),
          severity,
          sourceId,
          line,
          payload: parseDiagnosticPayload(message.slice('[CONVERSATION-SCROLL-DEBUG] '.length)),
        })
      }

      // 「一条用户消息两个模型头像」的现场采集：renderer 发现同轮多个助手块时上报，
      // 无条件落盘（无需 PROFER_DEV_DIAGNOSTICS），便于直接读取真实断组来源。
      if (message.startsWith('[AGENT-TURN-DEBUG] ')) {
        appendDevDiagnostic(diagnosticsDir, 'agent-turn-debug.jsonl', {
          timestamp: new Date().toISOString(),
          severity,
          payload: parseDiagnosticPayload(message.slice('[AGENT-TURN-DEBUG] '.length)),
        })
      }
    })

    // 原生窗口几何：与 renderer 侧 window.innerHeight 按时间戳对照，用于定位
    // “Electron 窗口边界与界面边界不同步”。必须在拖拽期间也能写入，因此同样异步且不做同步 I/O。
    // 默认关闭：需要时设 PROFER_DEV_DIAGNOSTICS=1 启动 dev（与 renderer 侧观测一起使用）。
    const logWindowGeometry = (): void => {
      if (process.env.PROFER_DEV_DIAGNOSTICS !== '1') return
      if (createdWindow === null || createdWindow.isDestroyed()) return
      appendDevDiagnostic(diagnosticsDir, 'window-geometry-debug.jsonl', {
        timestamp: new Date().toISOString(),
        epoch: Date.now(),
        bounds: createdWindow.getBounds(),
        contentBounds: createdWindow.getContentBounds(),
        zoomFactor: createdWindow.webContents.getZoomFactor(),
      })
    }
    createdWindow.on('resize', logWindowGeometry)
    createdWindow.on('resized', logWindowGeometry)
    let devServerLoadRetries = 0
    createdWindow.webContents.on('did-finish-load', () => {
      devServerLoadRetries = 0
    })
    createdWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      console.error(`[renderer:did-fail-load] mainFrame=${isMainFrame} code=${errorCode} ${errorDescription}: ${validatedURL}`)
      // 兜底重试：dev server 端口抖动 / 刚重启时（-102 CONNECTION_REFUSED、-105 NAME_NOT_RESOLVED），
      // 有限次退避重试，避免主窗口永久停在加载态。仅限开发模式（外层已是 !app.isPackaged）。
      const shouldRetry = isMainFrame && (errorCode === -102 || errorCode === -105) && devServerLoadRetries < DEV_SERVER_LOAD_MAX_RETRIES
      if (!shouldRetry) return
      devServerLoadRetries += 1
      const delay = 500 * devServerLoadRetries
      console.warn(`[renderer] dev server 未就绪，${delay}ms 后重试第 ${devServerLoadRetries}/${DEV_SERVER_LOAD_MAX_RETRIES} 次`)
      setTimeout(() => {
        if (createdWindow && !createdWindow.isDestroyed()) loadRenderer()
      }, delay)
    })
    createdWindow.webContents.on('render-process-gone', (_event, details) => {
      console.error(`[renderer:process-gone] reason=${details.reason} exitCode=${details.exitCode}`)
    })
  }
  // 原生 traffic lights 不支持调整尺寸，改由 renderer 中的可控按钮替代。
  if (isMac) createdWindow.setWindowButtonVisibility(false)
  // Windows 开发运行时的 Electron 壳不会稳定继承 BrowserWindow 构造参数中的图标；
  // 显式设置一次，确保任务栏窗口图标使用当前资源文件。
  if (process.platform === 'win32' && iconPath) {
    createdWindow.setIcon(iconPath)
    // 任务栏按钮图标 = 进程身份（AUMID）决定，不随 WM_SETICON。
    // appIconPath 故意指向 exe 而不是散装 .ico：Shell 会长期引用这个路径，
    // 指向 resources/app-icon.ico 会让下一次升级覆盖安装时文件被占用。
    if (app.isPackaged) {
      createdWindow.setAppDetails({
        appId: 'com.profer.app',
        appIconPath: process.execPath,
      })
    }
  }
  installWindowsZoomInFallback(createdWindow)
  installMacTrafficLightZoomSync(createdWindow)
  updateWindowFrameAppearance(createdWindow)

  // 主窗口隐藏加载 renderer；独立 splash 窗口覆盖整个初始化阶段，避免导航替换掉启动画面。
  const isDev = !app.isPackaged
  const rendererUrl = isDev ? VITE_DEV_SERVER_URL : null
  const rendererFile = join(__dirname, 'renderer', 'index.html')
  let splashStartedAt = Date.now()
  let splashShown = false
  let rendererReady = false
  let showTimer: ReturnType<typeof setTimeout> | null = null
  // 冷启动目标显示器的完整工作区；主窗口首次显示前同步到此区域，避免旧 bounds 闪现。
  let startupDisplayWorkArea: { x: number; y: number; width: number; height: number } | null = null
  // Ctrl/Cmd+R 热刷新时置 true：刷新只重载 renderer，不应改变窗口几何状态（修复刷新后被强制最大化）
  let isRefreshReload = false
  // 刷新前是否处于全屏：Windows 上全屏窗口 hide/show 会退出全屏导致位置/尺寸偏移，show 前需恢复
  let refreshWasFullScreen = false
  // 刷新前是否处于最大化（无边框最大化视觉上等同全屏，splash 也应按整个显示器处理）
  let refreshWasMaximized = false

  const showWhenReady = (): void => {
    if (!rendererReady || !splashShown || createdWindow?.isDestroyed()) return
    if (showTimer) clearTimeout(showTimer)
    const remaining = Math.max(0, STARTUP_SPLASH_MIN_MS - (Date.now() - splashStartedAt))
    showTimer = setTimeout(() => {
      // 冷启动时主窗口按「上次退出的状态」呈现，不再无条件最大化：
      // 用户明确要求「上次怎么退出这次就还在哪里」。
      // 注意：savedState 是 createWindow 时读的快照，整次启动内不会变；
      // 热刷新（isRefreshReload）走 refreshWasMaximized / refreshWasFullScreen 分支。
      const restoreFullScreen = !isRefreshReload && savedState?.isFullScreen === true
      const restoreMaximized = !isRefreshReload
        && savedState?.isMaximized === true
        && !restoreFullScreen

      if (!isRefreshReload && createdWindow && startupDisplayWorkArea && restoreFullScreen) {
        // 全屏恢复必须让窗口先覆盖完整工作区，否则会在普通尺寸上 setFullScreen，
        // 页面内容容器跟着从左上角扩展，出现顶边对齐、底边/右侧偏移的现象。
        createdWindow.setBounds(startupDisplayWorkArea)
      }
      if (process.platform === 'darwin' && app.dock) app.dock.show()
      // 全屏刷新：窗口可见前先恢复全屏。若先以普通尺寸 show 再 setFullScreen，窗口从左上角
      // 扩展到全屏，页面内组件（初始化动画等）容器会随之在底边/右侧偏移（顶边/左侧不动）。
      // 隐藏窗口上 setFullScreen 在 Windows 有效，主窗口 show 时直接就是全屏，无扩展过程。
      if (isRefreshReload && refreshWasFullScreen) createdWindow?.setFullScreen(true)
      if (restoreFullScreen) createdWindow?.setFullScreen(true)

      // renderer 已经 ready：先显示主窗口（保持隐藏阶段已设好的尺寸/全屏状态），
      // 再同步原生最大化，最后淡出并关闭 Splash。
      createdWindow?.showInactive()
      // 仅当上次退出时确实是最大化才最大化；普通窗口保持 savedState 的 bounds。
      if (!isRefreshReload && restoreMaximized && createdWindow && !createdWindow.isMaximized()) {
        createdWindow.maximize()
      }
      // 交接：先让 splash 淡出再关窗，避免窗口消失瞬间露出桌面。
      // 淡出期间主窗口已经在后面完整可见，视觉上是同一张纸铺开。
      const splashWindow = startupSplashWindow
      startupSplashWindow = null
      console.info('[启动] 交接', {
        elapsedMs: Date.now() - splashStartedAt,
        restoreFullScreen,
        restoreMaximized,
        isRefreshReload,
        savedState: savedState ? { isMaximized: savedState.isMaximized, isFullScreen: savedState.isFullScreen } : null,
      })
      if (splashWindow && !splashWindow.isDestroyed()) {
        splashWindow.webContents.executeJavaScript(
          "document.querySelector('.sheet')?.classList.add('fading')",
        ).catch(() => {
          // 页面已不可用（关闭中/导航中）时忽略，直接走下面的关窗
        })
        setTimeout(() => {
          if (!splashWindow.isDestroyed()) splashWindow.close()
        }, STARTUP_SPLASH_FADE_OUT_MS)
      }
      // 兜底：隐藏窗口阶段 setFullScreen 未生效时（个别平台），show 后立即再恢复一次全屏
      if (isRefreshReload && refreshWasFullScreen && createdWindow && !createdWindow.isFullScreen()) {
        createdWindow.setFullScreen(true)
      }
    }, remaining)
  }

  setRendererReadyHandler((sender) => {
    // 只有主窗口的首次 ready 才驱动启动闪屏/最大化；
    // 次级窗口也会发送同一个信号，不能让它重复 show/maximize 主窗口。
    if (!createdWindow || createdWindow.isDestroyed() || sender !== createdWindow.webContents) return
    rendererReady = true
    showWhenReady()
  })

  const createSplashWindow = (splashBounds?: { width: number; height: number; x: number; y: number }): void => {
    if (startupSplashWindow && !startupSplashWindow.isDestroyed()) startupSplashWindow.close()
    // 以保存位置/刷新前窗口选择目标显示器，但冷启动 Splash 始终使用该屏工作区的四分之一尺寸并居中。
    const displayTarget = splashBounds
      ? { x: splashBounds.x, y: splashBounds.y, width: splashBounds.width, height: splashBounds.height }
      : savedState
        ? { x: savedState.x, y: savedState.y, width: savedState.width, height: savedState.height }
        : screen.getPrimaryDisplay().workArea
    const display = screen.getDisplayMatching(displayTarget)
    startupDisplayWorkArea = { ...display.workArea }
    const bounds = createCenteredStartupSplashBounds(display.workArea)
    const minWidth = Math.min(800, bounds.width)
    const minHeight = Math.min(600, bounds.height)
    startupSplashWindow = new BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      minWidth,
      minHeight,
      frame: false,
      resizable: true,
      movable: true,
      show: false,
      // 与暖纸页面的中位纸色一致：首帧未画出来前露出这一层，视觉上就是同一张纸。
      // 旧值 #f4f4f2 / #101010 与暖纸（#f6f4ee）偏差很小但仍能看出色差，这里对齐。
      backgroundColor: resolveStartupSplashDark() ? '#101114' : '#f6f4ee',
      // 首帧信号靠页面内的 requestAnimationFrame 循环发出。窗口在 show 之前是隐藏的，
      // 默认的后台节流会把隐藏窗口的 rAF 降频甚至暂停，那样信号永远到不了、只能等兜底超时。
      // 这里显式关掉节流，保证首帧能在窗口显示前画完并回报。
      webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
    })
    const splashWindow = startupSplashWindow
    splashWindow.setMenuBarVisibility(false)
    // 主窗口完成首次最大化前保持 Splash 置顶，避免 showInactive / maximize 的异步重绘露出空白主窗口。
    splashWindow.setAlwaysOnTop(true, 'floating')

    // 首帧信号：暖纸是纯 CSS 绘制，通常一帧内就绪；但仍等页面主动回报再 show，
    // 避免 did-finish-load 与首次合成之间的纯色帧。信号缺失时由兜底定时器强制显示，
    // 否则 splashShown 一直为 false 会把主窗口的 showWhenReady 一起卡死。
    let splashRevealed = false
    let revealFallback: ReturnType<typeof setTimeout> | null = null
    const revealSplash = (): void => {
      if (splashRevealed || splashWindow.isDestroyed()) return
      splashRevealed = true
      if (revealFallback) {
        clearTimeout(revealFallback)
        revealFallback = null
      }
      splashShown = true
      splashWindow.show()
      showWhenReady()
    }
    revealFallback = setTimeout(revealSplash, SPLASH_REVEAL_FALLBACK_MS)
    splashWindow.webContents.on('page-title-updated', (_event, title) => {
      if (title === SPLASH_READY_TITLE) revealSplash()
    })
    splashWindow.webContents.once('did-finish-load', () => {
      // 首帧可能在 load 完成前就已提交，此时 page-title-updated 已经错过，补一次状态检查。
      if (splashWindow.webContents.getTitle() === SPLASH_READY_TITLE) revealSplash()
    })
    void splashWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(createStartupSplashHtml(resolveStartupSplashDark()))}`)
  }

  /**
   * dev 下先等 dev server 端口就绪，再导航；避免 loadURL 早于 Vite 监听导致 ERR_CONNECTION_REFUSED。
   * 端口已就绪（热刷新场景）时探测一次即返回，无额外延迟。
   */
  const waitForDevServerReady = async (): Promise<void> => {
    if (!rendererUrl) return
    let target: URL
    try {
      target = new URL(rendererUrl)
    } catch {
      return
    }
    const port = Number(target.port)
    if (!port) return
    const deadline = Date.now() + DEV_SERVER_READY_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (!createdWindow || createdWindow.isDestroyed()) return
      if (await probeDevServerPort(target.hostname, port)) return
      await new Promise((resolve) => setTimeout(resolve, DEV_SERVER_READY_POLL_MS))
    }
    console.warn(`[renderer] dev server 在 ${DEV_SERVER_READY_TIMEOUT_MS}ms 内未就绪，仍尝试加载: ${rendererUrl}`)
  }

  const loadRenderer = (): void => {
    if (!rendererUrl) {
      void createdWindow?.loadFile(rendererFile)
      return
    }
    void (async () => {
      await waitForDevServerReady()
      if (createdWindow && !createdWindow.isDestroyed()) void createdWindow.loadURL(rendererUrl)
    })()
  }

  const replayStartupSplash = (): void => {
    if (!createdWindow || createdWindow.isDestroyed()) return
    if (showTimer) clearTimeout(showTimer)
    // 标记为热刷新，showWhenReady 据此跳过恢复最大化，保持刷新前窗口状态
    isRefreshReload = true
    // 在 hide 之前记录窗口状态，show 前恢复（全屏 hide/show 会丢失全屏状态）
    refreshWasFullScreen = createdWindow.isFullScreen()
    refreshWasMaximized = createdWindow.isMaximized()
    splashStartedAt = Date.now()
    // 热刷新不再创建覆盖整个窗口的独立 splash。独立窗口一旦与 renderer-ready 通知竞态，
    // 就会一直压在主窗口上，表现为浏览器标签栏和其他页面全部无法点击。
    // 刷新期间保持主窗口可见，只隐藏原生网页 View，待新 renderer 重新发布布局即可恢复。
    splashShown = true
    rendererReady = false
    browserWindows.forWindow(createdWindow.webContents).hideAll()
    pluginViewManager.hideAll()
    if (startupSplashWindow && !startupSplashWindow.isDestroyed()) startupSplashWindow.close()
    startupSplashWindow = null
    createdWindow.show()
    loadRenderer()
  }

  createdWindow.webContents.on('before-input-event', (event, input) => {
    if (event.defaultPrevented || input.isComposing || input.isAutoRepeat) return
    const isRefresh = input.type === 'keyDown' && input.key.toLowerCase() === 'r' && (input.control || input.meta) && !input.alt
    if (!isRefresh) return
    event.preventDefault()
    replayStartupSplash()
  })

  createSplashWindow()
  loadRenderer()

  // 持久化窗口大小和位置（防抖 500ms，避免频繁写入）
  let windowStateSaveTimer: ReturnType<typeof setTimeout> | null = null
  const scheduleWindowStateSave = (): void => {
    if (windowStateSaveTimer) clearTimeout(windowStateSaveTimer)
    windowStateSaveTimer = setTimeout(() => {
      windowStateSaveTimer = null
      if (getMainWindow() === createdWindow) saveMainWindowState()
    }, 500)
  }
  createdWindow.on('resize', scheduleWindowStateSave)
  createdWindow.on('move', scheduleWindowStateSave)
  const notifyMaximizeChanged = (): void => {
    if (!createdWindow || createdWindow.isDestroyed()) return
    createdWindow.webContents.send(IPC_CHANNELS.WINDOW_MAXIMIZE_CHANGED, createdWindow.isMaximized())
  }
  createdWindow.on('maximize', notifyMaximizeChanged)
  createdWindow.on('unmaximize', notifyMaximizeChanged)
  createdWindow.on('restore', notifyMaximizeChanged)
  if (process.platform === 'darwin') {
    const notifyFullScreenChanged = (): void => {
      if (!createdWindow || createdWindow.isDestroyed()) return
      createdWindow.webContents.send('window:full-screen-changed', createdWindow.isFullScreen())
    }
    createdWindow.on('enter-full-screen', notifyFullScreenChanged)
    createdWindow.on('leave-full-screen', notifyFullScreenChanged)
  }
  // 将 file:// 或 Windows 绝对路径转为系统路径
  const toSystemPath = (u: string): string | null => {
    if (u.startsWith('file:///')) {
      // Windows: file:///C:/... → C:/... ; Unix: file:///home/... → /home/...
      return process.platform === 'win32'
        ? decodeURIComponent(u.slice(8).replace(/\//g, '\\'))
        : decodeURIComponent(u.slice(7))
    }
    if (/^[A-Za-z]:[\\/]/.test(u)) return u.replace(/\//g, '\\')
    if (u.startsWith('/')) return u
    return null
  }

  // 内联可视化只能运行 srcDoc；阻止脚本 location 导航，不外发生成页面的 URL。
  createdWindow.webContents.on('will-frame-navigate', (event) => {
    if (!event.isMainFrame && (event.frame?.url === 'about:srcdoc' || event.frame?.name.startsWith('profer-visualization:'))) event.preventDefault()
  })

  // 拦截页面内导航，外部链接用系统浏览器打开，防止 Electron 窗口被覆盖
  createdWindow.webContents.on('will-navigate', (event, url) => {
    // 允许开发模式下的 Vite HMR 热重载
    if (isDev && url.startsWith('http://localhost:')) return
    event.preventDefault()
    if (url.startsWith('http://') || url.startsWith('https://')) {
      shell.openExternal(url)
    } else {
      const sysPath = toSystemPath(url)
      if (sysPath) shell.openPath(sysPath)
    }
  })

  // 拦截 window.open / target="_blank" 链接
  createdWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      shell.openExternal(url)
    } else {
      const sysPath = toSystemPath(url)
      if (sysPath) shell.openPath(sysPath)
    }
    return { action: 'deny' }
  })

  createdWindow.on('closed', () => {
    if (windowStateSaveTimer) clearTimeout(windowStateSaveTimer)
  })
  mainWindow = createdWindow

  setMainWindow(createdWindow)
  pluginViewManager.setOwnerWindow(createdWindow)
}

function sendToMainWindow(channel: string, data?: unknown): void {
  showAndFocusMainWindow()

  const win = mainWindow
  if (!win || win.isDestroyed()) return

  const send = (): void => {
    if (!win.isDestroyed()) {
      win.webContents.send(channel, data)
    }
  }

  if (win.webContents.isLoading()) {
    win.webContents.once('did-finish-load', send)
  } else {
    send()
  }
}

app.whenReady().then(bootstrap).then(() => {
  // 引导完成（Core 目标服务可用）后才处理配对深链。macOS 冷启动时 `open-url` 会早于 ready
  // 触发，直接配对会对着尚未初始化的服务失败；早到的链接先排队，这里统一补放。
  pairLinkReady = true
  const pending = [readCorePairLinkFromArgv(process.argv), ...pendingPairLinks]
  pendingPairLinks.length = 0
  for (const link of new Set(pending)) if (link) dispatchCorePairLink(link)
}).catch(handleBootstrapFailure)

/** 引导完成前收到的配对深链；完成后再处理。 */
let pairLinkReady = false
const pendingPairLinks: string[] = []

/** 配对深链：解析失败只记录；配对仍走既有 pin/一次性 token/期限校验。 */
function dispatchCorePairLink(url: string): void {
  if (!pairLinkReady) { pendingPairLinks.push(url); return }
  void (async () => {
    // 先校验再弹确认：非 core-pair 的 profer:// 链接不应触发「是否切换内核」的安全提示，
    // 失效/用过的邀请也要给用户明确反馈，而不是只写控制台。
    const decoded = decodeCorePairLink(url)
    if ('reason' in decoded) {
      console.warn('[Core] 配对深链无效：', decoded.reason)
      await showPairLinkDialog({ type: 'warning', title: '配对链接无效', message: '无法使用该配对链接', detail: decoded.reason })
      return
    }
    // 配对 = 把后续会话数据发往对方 Core。首次接入（还没有远程目标）可直接进行；
    // 已有其它内核时必须由用户在系统对话框里确认，拒绝外部链接静默换目标。
    if (!shouldAutoSelectPairLink(listCoreTargets())) {
      const response = await showPairLinkDialog({
        type: 'warning',
        title: '配对 Core',
        message: '是否配对并切换到新的内核？',
        detail: '配对后，后续会话、消息与附件会发送到该内核。只在信任链接来源时继续。',
        buttons: ['配对并切换', '取消'],
        defaultId: 1,
        cancelId: 1,
      })
      if (response !== 0) { console.info('[Core] 用户取消配对深链'); return }
    }
    try {
      const result = await handleCorePairLink(url, invitation => pairAndSelectCoreInvitation(invitation))
      if (result.status === 'paired') console.info('[Core] 已通过配对深链接入内核：', result.invitation.coreId)
    } catch (error) {
      console.error('[Core] 配对深链失败：', error)
      await showPairLinkDialog({
        type: 'error', title: '配对失败', message: '未能配对到该内核',
        detail: error instanceof Error ? error.message : String(error),
      })
    }
  })().catch(error => console.error('[Core] 配对深链处理异常：', error))
}

/** 配对深链相关的系统对话框；没有可用窗口时退回无父窗口版本。 */
async function showPairLinkDialog(options: { type: 'warning' | 'error'; title: string; message: string; detail?: string; buttons?: string[]; defaultId?: number; cancelId?: number }): Promise<number> {
  const parent = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows().find(window => !window.isDestroyed())
  const messageBoxOptions = { ...options, buttons: options.buttons ?? ['知道了'], defaultId: options.defaultId ?? 0, cancelId: options.cancelId, noLink: true }
  const answer = parent ? await dialog.showMessageBox(parent, messageBoxOptions) : await dialog.showMessageBox(messageBoxOptions)
  return answer.response
}

/**
 * 启动主流程。所有非关键步骤用 safeRun / safeAwait 隔离，
 * 单点失败不应阻止窗口和托盘的创建（用户至少要能看到界面）。
 */
async function bootstrap(): Promise<void> {
  // ─── 第一梯队：必须在窗口显示前完成的关键路径 ───

  // Electron 不会自动提供文本右键菜单；先注册监听，确保主窗口和后续子窗口都能使用。
  installTextContextMenus((contents, params, owner) => {
    // 拆窗后每个窗口有自己的控制器；保存菜单按内容所属窗口的宿主判定，拿不到宿主就不提供。
    const host = owner && browserWindows.has(owner.webContents) ? browserWindows.forWindow(owner.webContents) : undefined
    return host?.buildLinkSaveMenuItem(contents, params, owner)
  })

  // 初始化 Profer 版本号（供 User-Agent 等全局标识使用）
  setProferVersion(app.getVersion())

  // 注册自定义协议 profer-file:// 用于内联预览本地文件。
  // 协议只接受主进程签发的 opaque token，不解析 renderer 提供的绝对路径。
  protocol.handle('profer-file', handleProferFileRequest)

  // 注册皮肤 assets 协议 profer-skin://<skinId>/assets/<file>。
  // 仅允许皮肤目录内 assets/ 图片，skinId 走 kebab-case 白名单，防目录穿越。
  protocol.handle('profer-skin', handleProferSkinRequest)

  // 初始化运行时环境（Shell 环境 + Bun + Git 检测）
  // 热启动时从磁盘缓存恢复，耗时 < 10ms
  await safeAwait('initializeRuntime', () => initializeRuntime())

  // 空闲 MCP 连接回收：长时间不用的子进程自动关闭，避免「改了配置还在用旧进程」和进程堆积。
  // 重复调用幂等；定时器已 unref，不影响应用退出。
  safeRun('startMcpConnectionReaper', () => startMcpConnectionReaper())

  // 从旧数据目录迁移（已结束：存量数据早于 2026-11-03 完成迁移）
  safeRun('initializeAgentRunLedger', initializeAgentRunLedger)

  // Create application menu
  const menu = createApplicationMenu()
  Menu.setApplicationMenu(menu)
  // 独立会话窗口创建/关闭/标题变化时重建 Window 菜单，保证最小化后仍能从菜单恢复。
  const refreshWindowMenu = (): void => {
    Menu.setApplicationMenu(createApplicationMenu())
    if (process.platform === 'darwin' && app.dock) {
      const sessions = getSessionWindowSummaries()
      app.dock.setMenu(Menu.buildFromTemplate([
        { label: '显示主窗口', click: () => showAndFocusMainWindow() },
        ...sessions.map((session) => ({
          label: `${session.title}${session.minimized ? '（已最小化）' : ''}`,
          click: () => { focusSessionWindow(session.id) },
        })),
      ]))
    }
  }
  setMainAppWindowsChangedHandler(() => {
    browserWindows.reconcileSessions()
    refreshWindowMenu()
  })
  refreshWindowMenu()

  // 仅注入全局 Skill 的 bundle 来源；真正的 seed/迁移必须在窗口创建后执行。
  // Agent 首次运行前仍会通过 prepareRuntimeSkills / AgentOrchestrator 的幂等 ready gate 保证一致性。
  const bundledGlobalSkillsDir = app.isPackaged
    ? join(process.resourcesPath, 'default-skills')
    : join(__dirname, '../default-skills')
  configureGlobalSkillSystem(bundledGlobalSkillsDir)

  // 回退服务必须在 IPC handler 注册前完成装配；R0 只提供 Claude conversation。
  setAgentRewindService(createElectronAgentRewindService())

  // 开发版调试通道（仅 loopback、仅 dev、随机 token）：让自动化脚本能跑「真实回退」这类
  // 只有主进程才看得见效果的操作，不必靠点界面。打包版不启动。
  safeRun('startDebugChannel', () => {
    startDebugChannel()
  })

  // 默认新核先冻结旧 writer；显式 legacy 启动已在 bootstrap 取得同根锁。
  if (isLocalCoreEnabled()) {
    const { claimWorkspaceIndexForCore } = await import('./lib/agent-workspace-manager')
    const { claimAutomationsForCore } = await import('./lib/automation-manager')
    claimWorkspaceIndexForCore()
    claimAutomationsForCore()
  }

  // Register IPC handlers
  registerIpcHandlers()
  registerPluginIpcHandlers()

  if (isLocalCoreEnabled()) {
    configureLocalCoreRetry(startLocalCore)

    // 与 Profer 一同启动；是否共享由独立的连接开关控制。
    void safeAwait('startLocalCore', async () => {
      try { await startLocalCore() }
      catch (error) {
        writeStartupProbe(STARTUP_STAGE_CORE_FAILED)
        logLifecycle('core.start-failed', { error: error instanceof Error ? error.message : String(error) })
        updateLocalCoreStatus('failed', error instanceof Error ? error.message : String(error))
        throw error
      }
    })
  }

  // 远程服务（remote-service）：显式启动参数 PROFER_REMOTE=1 兼容保留；
  // 设置页开启「启用移动端连接」后，下次启动自动恢复监听（正式版与开发版一致）。
  // 开发版默认端口 7789、正式版 7788，端口已隔离，dev 与打包版并存不会互相抢占。
  void safeAwait('startRemoteService', async () => {
    if (getSettings().pocketModeEnabled === true) {
      await setRemoteServiceEnabled(true)
    } else {
      await startRemoteService()
    }
  })

  // Agent Fabric 本地服务：仅显式启用时启动（PROFER_AGENT_FABRIC=1 或 agent-fabric.json），
  // 只监听 127.0.0.1，向已配对本地调用方（如 Hermes）暴露统一任务协议。
  safeRun('startAgentFabricService', () => {
    void startAgentFabricService()
  })

  // Set dock icon on macOS
  if (process.platform === 'darwin' && app.dock) {
    await app.dock.show()
    const { resolveAppIconPath } = require('./ipc')
    const settings = getSettings()
    const variantId = settings.appIconVariant
    const dockIconPath = resolveAppIconPath(variantId ?? 'default')
    if (dockIconPath && existsSync(dockIconPath)) {
      app.dock.setIcon(dockIconPath)
    }
  }

  // ─── 窗口 + 托盘：用户看到界面的临界点 ───
  createWindow()

  // Skill / 预设迁移可能涉及目录扫描、复制和原子替换；必须在主窗口实际显示后才开始，
  // 避免与 Renderer 首屏加载竞争。首次 Agent 运行前的幂等 ready gate 仍会兜底一致性。
  mainWindow?.once('show', () => {
    setTimeout(() => {
      // 必须先完成全局能力迁移，再运行旧 default-skills 的 seed：seed 可能在
      // 缺少旧基线时替换 legacy master，导致 B1/B2 无法用旧 master 识别。
      safeRun('ensureGlobalSkillSystemReady', ensureGlobalSkillSystemReady)
      safeRun('ensurePresetSystemReady', ensurePresetSystemReady)
      safeRun('seedDefaultSkills', seedDefaultSkills)
    }, 0)
  })

  // 开发态由裸 electron.exe 承载；维护 .dev AUMID 的专属 Shell 快捷方式，
  // 防止它注册为 Electron 或污染正式 Profer 的任务栏身份。
  safeRun('maintainDevShellShortcut', maintainDevShellShortcut)
  createTray({
    showMainWindow: showAndFocusMainWindow,
    openAgentSession: (sessionId, title) => {
      sendToMainWindow(TRAY_IPC_CHANNELS.OPEN_AGENT_SESSION, { sessionId, title })
    },
    createChatSession: () => {
      sendToMainWindow(TRAY_IPC_CHANNELS.CREATE_SESSION, { mode: 'chat' })
    },
    createAgentSession: () => {
      sendToMainWindow(TRAY_IPC_CHANNELS.CREATE_SESSION, { mode: 'agent' })
    },
  })

  // Shadow Git 启动对账：只处理已经有底座的工作区，增量采集，纯旁路。
  // 延迟到窗口显示后再跑，避免和首屏、技能迁移抢磁盘与 CPU。
  setTimeout(() => {
    void safeAwait('reconcileWorkspaceShadowOnStartup', () => reconcileWorkspaceShadowOnStartup())
  }, SHADOW_RECONCILE_DELAY_MS)

  // 会话内核 / 原生 transcript 一致性对账：只读、只记日志。
  // 历史上可能已经存在「Claude 历史 + Pi 文件」这类混血会话，发送入口只能阻止新的，
  // 已存在的数据必须被看见而不能被"自愈"——修哪一侧是用户决策。
  setTimeout(() => {
    void safeAwait('runStartupAgentTranscriptAudit', () => runStartupAgentTranscriptAudit())
  }, SHADOW_RECONCILE_DELAY_MS + 5_000)

  // ─── 第二梯队：窗口已显示，以下任务延迟到空闲时执行 ───

  // 应用开机自启动设置：确保与实际系统状态同步
  safeRun('applyAutoLaunch', () => {
    // macOS 登录项以系统为准，避免启动时重新启用用户在系统设置中关闭的项。
    if (process.platform === 'darwin') {
      const enabled = app.getLoginItemSettings().openAtLogin
      updateSettings({ autoLaunch: enabled })
      console.log(`[启动] 同步 macOS 登录项状态: ${enabled ? '已开启' : '已关闭'}`)
      return
    }
    const settings = getSettings()
    const enabled = settings.autoLaunch === true
    app.setLoginItemSettings({ openAtLogin: enabled })
    console.log(`[启动] 开机自启动: ${enabled ? '已开启' : '已关闭'}`)
  })

  // 启动工作区文件监听
  if (mainWindow) {
    safeRun('startWorkspaceWatcher', () => startWorkspaceWatcher(mainWindow!))
  }

  // 启动 Chat 工具配置文件监听
  safeRun('startChatToolsWatcher', startChatToolsWatcher)

  // 预创建快速任务窗口（隐藏状态，首次唤起秒开）——默认关闭，仅在设置开启时预创建
  if (getSettings().quickTaskEnabled === true) {
    safeRun('createQuickTaskWindow', createQuickTaskWindow)
  }
  if (getSettings().voiceDictation?.enabled === true) {
    safeRun('createVoiceDictationWindow', createVoiceDictationWindow)
  }

  // 飞书实时同步开启时，默认阻止系统自动休眠
  safeRun('syncFeishuSyncSleepBlocker', () => syncFeishuSyncSleepBlocker(getSettings()))

  // 注册全局快捷键（快速任务仅在设置开启时注册）
  safeRun('registerGlobalShortcut:quick-task', () =>
    registerGlobalShortcut('quick-task', () => {
      if (getSettings().quickTaskEnabled !== true) return
      toggleQuickTaskWindow()
    }),
  )
  safeRun('registerGlobalShortcut:show-main-window', () =>
    registerGlobalShortcut('show-main-window', showAndFocusMainWindow),
  )
  safeRun('registerGlobalShortcut:voice-dictation', () =>
    registerGlobalShortcut('voice-dictation', () => {
      toggleVoiceDictationWindow({ targetIsProfer: mainWindow?.isFocused() === true })
    }),
  )

  // Bridge 启动延后到下一个事件循环，让窗口先完成渲染
  setTimeout(() => {
    safeRun('startAllBridges', () => { startAllBridges().catch(() => {}) })
    safeRun('startBridgeSelfHealing', startBridgeSelfHealing)
    safeRun('startScheduler', startScheduler)
    safeRun('startPlanningReminderScheduler', startPlanningReminderScheduler)
    if (mainWindow) {
      safeRun('initAutoUpdater', () => initAutoUpdater(mainWindow!))
    }
  }, 0)

  // 启动时恢复账号会话：先检查已登录，否则用 refreshToken 尝试恢复
  // 账号能力经发行版契约获取：开源版 restoreSession 恒为 false，不碰任何账号代码。
  safeRun('restoreAccountSession', async () => {
    const { editionProviders } = require('./lib/edition') as typeof import('./lib/edition')

    const restored = await editionProviders.account.restoreSession()
    if (restored) {
      editionProviders.account.scheduleAutoRefresh()
    }
  })

  app.on('activate', () => {
    if (shouldSuppressVoiceDictationActivate()) {
      return
    }

    // 直接检查 mainWindow 引用，避免 getAllWindows() 包含 DevTools 等其他窗口导致误判
    if (!mainWindow || mainWindow.isDestroyed()) {
      createWindow()
    } else {
      // 窗口已存在但可能被隐藏（macOS 关闭按钮 = hide），重新显示
      showAndFocusMainWindow()
    }
  })

  // 休眠恢复：系统唤醒后重建网络连接，必要时用 refreshToken 恢复会话
  powerMonitor.on('resume', () => {
    console.log('[系统] 从休眠恢复，重建连接...')
    safeRun('resume:refreshAccountSession', async () => {
      const { editionProviders } = require('./lib/edition') as typeof import('./lib/edition')
      await editionProviders.account.restoreSession()
    })
    safeRun('resume:channelsSync', () => {
      const { editionProviders } = require('./lib/edition') as typeof import('./lib/edition')
      const auth = editionProviders.account.getSessionSnapshot()
      if (auth) {
        const { channelStore } = require('./lib/channel-manager')
        // 开源版没有 syncFromServer（缺省），直接跳过。
        editionProviders.channels.syncFromServer?.(channelStore, auth.baseUrl, auth.token)?.catch(() => {})
      }
    })
  })

  powerMonitor.on('lock-screen', () => {
    console.log('[系统] 屏幕已锁定')
  })
}

/** 同步启动钩子隔离：单点失败仅记录日志，不阻断启动链。 */
function safeRun(name: string, fn: () => void): void {
  try {
    fn()
  } catch (err) {
    console.error(`[启动] ${name} 失败（已隔离）:`, err)
  }
}

/** 异步启动钩子隔离：同 safeRun，但适用于返回 Promise 的钩子。 */
async function safeAwait(name: string, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn()
  } catch (err) {
    console.error(`[启动] ${name} 失败（已隔离）:`, err)
  }
}

/**
 * whenReady 顶层兜底：理论上 bootstrap 内的 safeRun/safeAwait 已经把所有可预期
 * 异常隔离掉了，能走到这里说明出了 bootstrap 本身控制流的意外（极端情况），
 * 此时仍尝试创建一个降级窗口，让用户至少能看到界面、复制日志、提交反馈。
 */
function handleBootstrapFailure(err: unknown): void {
  console.error('[启动] bootstrap 致命错误，进入降级模式:', err)
  writeStartupProbe(STARTUP_STAGE_BOOTSTRAP_FAILED, {
    error: err instanceof Error ? err.message.split('\n')[0] : String(err),
  })

  try {
    const message = err instanceof Error ? (err.stack ?? err.message) : String(err)
    dialog.showErrorBox(
      'Profer 启动遇到错误',
      `部分功能可能不可用：\n\n${message}\n\n` +
        `日志位置：${app.getPath('logs')}\n\n` +
        `常见原因与排查：\n` +
        `1. 旧版 Profer 进程未退出（终端运行 killall Profer 后重试）\n` +
        `2. ~/.profer/ 配置损坏（重命名 ~/.profer 后重启）\n` +
        `3. 系统 Keychain 无法解密保存的凭证（删除 ~/.profer/feishu.json 等后重新登录）\n\n` +
        `如需协助请到 GitHub Issues 反馈。`,
    )
  } catch {
    /* dialog 也失败，无能为力 */
  }

  try {
    registerIpcHandlers()
    registerPluginIpcHandlers()
    createWindow()
  } catch (fallbackErr) {
    console.error('[启动] 降级窗口创建也失败:', fallbackErr)
  }
}

app.on('window-all-closed', () => {
  // 非 macOS：关闭所有窗口时退出应用
  // macOS：保持应用运行（可通过 tray 或 Dock 重新打开）
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

let localCoreLifecycle: LocalCoreLifecycle | null = null
let stopLocalCoreResourceSync: (() => void) | undefined
let localCoreAutoRestartTimer: ReturnType<typeof setTimeout> | undefined
let localCoreAutoRestartAttempts = 0
const LOCAL_CORE_AUTO_RESTART_LIMIT = 3

/**
 * 本机内核异常退出时自动重启，而不是让页面永久停在“未连接”。
 * 只在本机自有 Core 上生效；连接失败/锁冲突也按有限次数退避重试，避免无限拉起。
 */
function scheduleLocalCoreAutoRestart(reason: string): void {
  if (localCoreAutoRestartTimer || localCoreAutoRestartAttempts >= LOCAL_CORE_AUTO_RESTART_LIMIT || isIndependentLocalCore()) return
  localCoreAutoRestartAttempts += 1
  const delay = 1000 * 2 ** (localCoreAutoRestartAttempts - 1)
  console.warn(`[Core] 本机内核中断（${reason}），${delay}ms 后自动重启（${localCoreAutoRestartAttempts}/${LOCAL_CORE_AUTO_RESTART_LIMIT}）`)
  localCoreAutoRestartTimer = setTimeout(() => {
    localCoreAutoRestartTimer = undefined
    void retryLocalCore().catch(error => console.error('[Core] 本机内核自动重启失败:', error))
  }, delay)
  localCoreAutoRestartTimer.unref?.()
}

async function startLocalCore(): Promise<void> {
  if (!isLocalCoreEnabled() || remoteExitPending || remoteExitComplete) return
  void activateSavedCoreTarget().catch(error => console.error('[Core] 无法读取启动内核配置:', error))
  stopLocalCoreResourceSync?.()
  stopLocalCoreResourceSync = undefined
  await localCoreLifecycle?.stop()
  clearLocalCoreTargetClient()
  detachLocalCoreClient()
  const { setLocalCoreStartFailure } = await import('./lib/core-local-bridge')
  setLocalCoreStartFailure(null)
  updateLocalCoreStatus('starting')
  const { claimWorkspaceIndexForCore } = await import('./lib/agent-workspace-manager')
  claimWorkspaceIndexForCore()
  const { claimAutomationsForCore } = await import('./lib/automation-manager')
  claimAutomationsForCore()
  if (remoteExitPending || remoteExitComplete) return
  const lifecycle = localCoreLifecycle = new LocalCoreLifecycle({
    independent: isIndependentLocalCore(),
    configDir: getConfigDir(),
    workspaceRoot: getWorkspacesRootPath(),
    resourcesPath: process.resourcesPath,
    packaged: app.isPackaged,
    bunCommand: process.env.PROFER_BUN_PATH ?? getRuntimeStatus()?.bun?.path ?? undefined,
    // 凭据在每次发送时由桌面解析，经已鉴权请求传递；不冻结启动时快照。
    onOutput: line => { if (line) console.log(`[Core] ${line}`) },
    // 生命周期 ready 仅表示握手完成；资源同步与 target 接线完成后才向 UI 报 ready。
    onStatus: (status, error) => {
      if (status === 'ready') {
        localCoreAutoRestartAttempts = 0
        if (localCoreAutoRestartTimer) { clearTimeout(localCoreAutoRestartTimer); localCoreAutoRestartTimer = undefined }
        return
      }
      updateLocalCoreStatus(status === 'error' ? 'failed' : status, error)
      if (status === 'error' || status === 'stopped') clearLocalCoreTargetClient()
      else publishCoreTargetsSnapshot()
      if (status === 'error') scheduleLocalCoreAutoRestart(error ?? 'unknown')
    },
  })
  const { setLocalCorePublisher } = await import('./lib/core-local-bridge')
  setLocalCorePublisher((channel, payload) => { for (const window of BrowserWindow.getAllWindows()) if (!window.isDestroyed() && windowUsesLocalCore(window.webContents.id)) window.webContents.send(channel, payload) })
  // Core 会话的桌面镜像（飞书群 + 流式卡片）：Core 事件不经过 agentEventBus，由两个 Core 桥转发到这里。
  const { registerCoreSessionMirror } = await import('./lib/core-session-mirror')
  registerCoreSessionMirror({
    ensure: session => feishuBridgeManager.ensureSessionMirror(session),
    start: session => feishuBridgeManager.startSessionMirrorRun(session),
    stop: sessionId => feishuBridgeManager.stopSessionMirrorRun(sessionId),
    payload: (sessionId, payload) => feishuBridgeManager.handleHostAgentPayload(sessionId, payload as import('@profer/shared').AgentStreamPayload),
  })
  let started: Awaited<ReturnType<typeof lifecycle.start>>
  try {
    started = await lifecycle.start()
  } catch (error) {
    const { setLocalCoreStartFailure } = await import('./lib/core-local-bridge')
    setLocalCoreStartFailure(error instanceof Error ? error.message : String(error))
    throw error
  }
  try {
    if (!isIndependentLocalCore()) {
      const localResources = await import('./lib/core-local-resources')
      await localResources.syncLocalCoreChannels(started.client)
      stopLocalCoreResourceSync = localResources.maintainLocalCoreChannels(started.client)
    }
    const identity = await started.client.identity()
    if (remoteExitPending || remoteExitComplete) { stopLocalCoreResourceSync?.(); stopLocalCoreResourceSync = undefined; return }
    setLocalCoreClient(started.client, identity)
    // 本机 owner 接线完成后恢复账号；启动早期的恢复可能尚无 Core。
    safeRun('core:restoreAccountSession', async () => {
      const { editionProviders } = require('./lib/edition') as typeof import('./lib/edition')
      await editionProviders.account.restoreSession()
    })
    await transferLegacySessionDeletions(started.client)
    updateLocalCoreStatus('running')
    writeStartupProbe(STARTUP_STAGE_CORE_READY)
    publishCoreTargetsSnapshot()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    stopLocalCoreResourceSync?.()
    stopLocalCoreResourceSync = undefined
    await lifecycle.stop()
    updateLocalCoreStatus('failed', message)
    detachLocalCoreClient()
    throw error
  }
}

async function transferLegacySessionDeletions(client: import('./lib/core-client').CoreClient): Promise<void> {
  let requests: SessionDeletionRequest[]
  try { requests = listSessionDeletionRequestsForTransfer() }
  catch (error) { console.error('[Core] 历史删除队列未能安全读取，未交接：', error); return }
  if (!requests.length) return
  const acknowledged: SessionDeletionRequest[] = []
  for (const request of requests) {
    try {
      // 不预读可见列表：Core已接管/完成后会隐藏会话，重复交接必须仍可按源ID取回ACK。
      const result = await client.importLegacyDeletion({ sourceRequestId: request.id, sessionId: request.sessionId,
        sessionIds: request.sessionIds, workspaceId: request.workspaceId, requestedAt: request.requestedAt, reason: request.reason })
      if (!result.requestId || result.sessionIds.length !== request.sessionIds.length || result.sessionIds.some((id, index) => id !== request.sessionIds[index])) throw new Error('Core确认快照与原请求不一致')
      acknowledged.push(request)
    } catch (error) { console.error(`[Core] 历史删除请求${request.id}未确认，旧队列保留：`, error) }
  }
  try { acknowledgeTransferredSessionDeletions(acknowledged) }
  catch (error) { console.error('[Core] Core已接管但旧队列未能安全出队，下次启动幂等重试：', error) }
}

let remoteExitComplete = false
let remoteExitPending = false
let persistenceExitComplete = false
let persistenceExitPending = false
app.on('before-quit', (event) => {
  if (!remoteExitComplete) {
    event.preventDefault()
    // 清理进行中时再次点退出直接吞掉：重复调用 stopRemoteService() 会排队，反而更慢。
    if (remoteExitPending) return
    remoteExitPending = true
    const timeoutMs = resolveQuitCleanupTimeoutMs()
    stopLocalCoreResourceSync?.()
    stopLocalCoreResourceSync = undefined
    // SSH 环境的端口转发是桌面侧子进程；退出前必须显式释放（远端 Core 保持 detached 运行）。
    try { stopAllSshEnvironments() } catch (error) { console.warn('[退出] SSH 环境转发释放失败：', error) }
    const cleanup = Promise.all([
      awaitQuitCleanup(stopRemoteService(), timeoutMs),
      awaitQuitCleanup(localCoreLifecycle?.quit(timeoutMs).finally(() => detachLocalCoreClient()) ?? Promise.resolve(), timeoutMs),
    ])
    void cleanup.then(([remote, core]) => {
      remoteExitPending = false
      remoteExitComplete = true
      for (const [service, result] of [['远控服务', remote], ['本机 Core', core]] as const) {
        if (result.outcome === 'completed') continue
        console.error(`[退出] ${service}清理未完成（${result.outcome}，${result.elapsedMs}ms）：${result.error ?? '超过预算'}；继续退出`)
      }
      logLifecycle('quit.remote-cleanup', { ...remote, timeoutMs })
      logLifecycle('quit.core-cleanup', { ...core, timeoutMs })
      app.quit()
    })
    return
  }
  if (!persistenceExitComplete) {
    event.preventDefault()
    if (persistenceExitPending) return
    persistenceExitPending = true
    const timeoutMs = 1_500
    const flushPromise = Promise.resolve().then(async () => {
      // 无论 Core 已停止还是仍独立运行，桌面不得重新刷回旧队列。
      if (localCoreOwnsBusinessData()) return
      const flushed = await flushSDKMessagePersistence(timeoutMs)
      if (!flushed) throw new Error('超过退出 flush 预算')
      await flushAgentContextUsageWrites()
    })
    void awaitQuitCleanup(flushPromise, timeoutMs).then((result) => {
      persistenceExitPending = false
      persistenceExitComplete = true
      if (result.outcome !== 'completed') console.error(`[退出] 会话持久化 flush 未完成 (${result.outcome})，继续退出`)
      app.quit()
    })
    return
  }
  // 标记正在退出，让 close 事件不再阻止关闭
  setQuitting()
  logLifecycle('quit.cleanup-start', {})

  // 中止所有活跃的 Goal、Agent 和 Chat 子进程
  stopAllGoalsForProcessExit()
  stopAllAgents()
  void disposePiMcpConnections()
  disposeLarkCliService()
  disposeLarkMcpService()
  browserWindows.dispose()
  pluginViewManager.dispose()
  pluginFloatingWindowManager.dispose()
  disposeAgentPreviewRenderer()
  stopAllGenerations()
  // 最后兜底：扫描并强杀所有孤儿 claude-agent-sdk 子进程（Issue #357）
  // 针对 pidMap 未覆盖、dispose 漏杀等极端场景，确保不遗留残留进程
  killOrphanedClaudeSubprocesses()
  // 清理自动更新定时器
  cleanupUpdater()
  // 停止工作区文件监听
  stopWorkspaceWatcher()
  // 停止 Chat 工具配置文件监听
  stopChatToolsWatcher()
  // 停止所有 Bridge
  stopBridgeSelfHealing()
  stopAllBridges()
  // 停止定时任务调度器
  stopScheduler()
  // 停止任务/日程提醒调度器
  stopPlanningReminderScheduler()
  // 销毁规划窗口
  destroyPlanningWindow()
  // 远控 HTTP 和 owned FRP 已在退出门禁中等待清理完成。
  // 停止 Agent Fabric 本地服务
  void stopAgentFabricService()
  // 释放飞书同步防休眠
  stopFeishuSyncSleepBlocker()
  // 注销全局快捷键
  unregisterAllGlobalShortcuts()
  // 销毁快速任务窗口
  destroyQuickTaskWindow()
  destroyVoiceDictationWindow()
  // Clean up system tray before quitting
  destroyTray()
})
