/**
 * GPU 降级运行期看门狗（P1-5）。
 *
 * 现状：index.ts 只在主窗口 did-finish-load 时读一次 GPU 能力表并落日志。
 * 但 GPU 进程在运行期崩溃（驱动更新、长时间视频解码、显存耗尽、系统休眠唤醒）后，
 * Chromium 会静默降级到软件合成且**不会自动恢复**：界面与流式输出掉到个位数帧率，
 * 用户只会觉得「Profer 卡了」，日志里也留不下任何痕迹。
 *
 * 这里只做三件事，不做自动重启/重建窗口（进程崩溃后重建窗口风险远大于收益）：
 *   1. 监听 child-process-gone，过滤出 GPU 进程（type === 'GPU'）；
 *   2. 写一条 lifecycle 日志（可直接在 main-lifecycle.log 里定位）；
 *   3. 对用户做一次轻量提示（桌面通知优先，不支持/被关闭时退化为系统对话框），
 *      同一次运行只提示一次，避免 GPU 进程反复崩溃把用户淹没。
 *
 * 说明：提示与日志通过 applyGpuProcessGone 一次完成，安装函数只负责接事件。
 * 这样判别、提示与去重都是可单测的纯逻辑，electron 只在安装时被用到。
 */

import { app, BrowserWindow, dialog, Notification } from 'electron'
import { logLifecycle } from './lifecycle-diagnostics'

/** child-process-gone 事件的 details 子集（Electron 的 ChildProcessGoneDetails）。 */
export interface ChildProcessGoneLike {
  type?: string
  reason?: string
  exitCode?: number
}

export interface GpuProcessCrashDetail {
  reason: string
  exitCode: number | null
}

/**
 * 是否为需要处理的 GPU 进程异常退出。
 *
 * - Electron 的 type 在子进程维度是 'GPU' / 'Utility' / 'Zygote' / 'Sandbox helper' / 'Unknown'，
 *   不区分大小写比较，避免版本之间大小写差异导致漏判；
 * - reason 为 'clean-exit' 时进程是按预期退出的（例如应用正常退出清理），不算崩溃，
 *   不提示用户。
 */
export function describeGpuProcessCrash(details: ChildProcessGoneLike | null | undefined): GpuProcessCrashDetail | null {
  if (!details || typeof details.type !== 'string') return null
  if (details.type.toLowerCase() !== 'gpu') return null
  const reason = typeof details.reason === 'string' && details.reason.length > 0 ? details.reason : 'unknown'
  if (reason === 'clean-exit') return null
  return {
    reason,
    exitCode: typeof details.exitCode === 'number' && Number.isFinite(details.exitCode) ? details.exitCode : null,
  }
}

export interface GpuWatchdogDeps {
  /** 写诊断日志；默认 logLifecycle（落 main-lifecycle.log）。 */
  log?: (event: string, detail: Record<string, unknown>) => void
  /** 桌面通知是否可用；默认 Notification.isSupported()。 */
  notificationSupported?: () => boolean
  /** 弹桌面通知；默认 new Notification(...).show()。失败时抛错，会退化为对话框。 */
  notify?: (options: { title: string; body: string }) => void
  /** 退化提示：系统对话框（非阻塞调用，调用方不 await）。默认以主窗口为父窗口弹 message box。 */
  alert?: (options: { title: string; message: string }) => void
  /** 用户是否允许桌面通知；默认 true（该提示不属于可配置的提醒，是异常告知）。 */
  notifyAllowed?: () => boolean
  /** 可注入时钟；默认 Date.now。 */
  now?: () => number
}

export interface GpuWatchdog {
  /** 处理一次子进程退出事件；返回是否向用户发出了提示（已提示过或非 GPU 崩溃返回 false）。 */
  handleChildProcessGone: (details: ChildProcessGoneLike) => boolean
  /** 是否已向用户提示过（同一次运行只提示一次）。 */
  hasNotified: () => boolean
}

export const GPU_WATCHDOG_LOG_EVENT = 'gpu.process-gone'
export const GPU_WATCHDOG_TITLE = '图形进程异常'
export const GPU_WATCHDOG_BODY = '图形进程异常，界面与动画可能变卡。建议重启应用恢复硬件加速。'

/**
 * 创建看门狗实例：判别 + 日志 + 一次性提示。
 *
 * 去重粒度是「实例」而不是模块级变量：每次应用启动只安装一次监听器（installGpuWatchdog），
 * 模块级变量会让单测之间互相污染。
 */
export function createGpuWatchdog(deps: GpuWatchdogDeps = {}): GpuWatchdog {
  const log = deps.log ?? logLifecycle
  const now = deps.now ?? (() => Date.now())
  const notificationSupported = deps.notificationSupported ?? (() => {
    try {
      return Notification.isSupported()
    } catch {
      return false
    }
  })
  const notifyAllowed = deps.notifyAllowed ?? (() => true)
  const notify = deps.notify ?? ((options: { title: string; body: string }) => {
    new Notification({ title: options.title, body: options.body, silent: true }).show()
  })
  const alert = deps.alert ?? ((options: { title: string; message: string }) => {
    // 非阻塞：不 await，只展示一次；没有可用窗口时退回无父窗口版本。
    const messageBoxOptions = { type: 'warning' as const, title: options.title, message: options.message, buttons: ['知道了'], defaultId: 0, noLink: true }
    let parent: BrowserWindow | null = null
    try {
      parent = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows().find(window => !window.isDestroyed()) ?? null
    } catch {
      parent = null
    }
    const pending = parent ? dialog.showMessageBox(parent, messageBoxOptions) : dialog.showMessageBox(messageBoxOptions)
    // 用户不点「知道了」也不能让 promise 变成 unhandled rejection。
    void pending.catch(() => undefined)
  })

  let notified = false

  const handleChildProcessGone = (details: ChildProcessGoneLike): boolean => {
    const crash = describeGpuProcessCrash(details)
    if (!crash) return false

    // 日志每次崩溃都写：反复崩溃的频次本身就是诊断信息。
    try {
      log(GPU_WATCHDOG_LOG_EVENT, {
        type: 'GPU',
        reason: crash.reason,
        exitCode: crash.exitCode,
        notifiedBefore: notified,
        at: new Date(now()).toISOString(),
      })
    } catch {
      /* 观测失败不影响提示 */
    }

    if (notified) return false
    notified = true

    let shown = false
    if (notifyAllowed() && notificationSupported()) {
      try {
        notify({ title: GPU_WATCHDOG_TITLE, body: GPU_WATCHDOG_BODY })
        shown = true
      } catch {
        shown = false
      }
    }
    if (!shown) {
      try {
        alert({ title: GPU_WATCHDOG_TITLE, message: GPU_WATCHDOG_BODY })
      } catch {
        /* 提示也失败时只留下日志，不阻断任何流程 */
      }
    }
    return true
  }

  return {
    handleChildProcessGone,
    hasNotified: () => notified,
  }
}

export interface InstallGpuWatchdogOptions extends GpuWatchdogDeps {
  /** 可注入 app（测试用）；默认 electron 的 app。 */
  target?: { on: (event: 'child-process-gone', listener: (event: unknown, details: ChildProcessGoneLike) => void) => unknown }
}

/**
 * 在应用启动时接入 child-process-gone 监听。返回看门狗实例（测试/退出时可查状态）。
 *
 * 监听器本身不抛异常：事件回调里任何失败都只吞掉，不能因为诊断把主进程带崩。
 */
export function installGpuWatchdog(options: InstallGpuWatchdogOptions = {}): GpuWatchdog {
  const watchdog = createGpuWatchdog(options)
  const target = options.target ?? app
  target.on('child-process-gone', (_event, details) => {
    try {
      watchdog.handleChildProcessGone(details)
    } catch (error) {
      console.warn('[图形] GPU 进程异常处理失败:', error)
    }
  })
  return watchdog
}
