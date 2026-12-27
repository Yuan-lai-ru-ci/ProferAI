/**
 * 打包产物的启动探针。
 *
 * 为什么需要：0.16.27 的四套包「构建成功 + 签名正确 + 更新元数据齐全」，但主进程 bundle
 * 顶层 require 了一个纯 ESM 包，应用在加载阶段就抛 ERR_PACKAGE_PATH_NOT_EXPORTED，
 * 窗口根本没创建。现有门禁里没有任何一步真正启动过产物，于是这个版本被发了出去。
 *
 * 这里只在 `PROFER_STARTUP_PROBE_FILE` 指向一个路径时写入（发布前的启动冒烟脚本设置它），
 * 正常启动不产生任何文件。写入是同步的：崩在加载阶段时异步写盘可能来不及落盘。
 */

import { appendFileSync } from 'node:fs'
import { createConnection } from 'node:net'

export const STARTUP_PROBE_ENV = 'PROFER_STARTUP_PROBE_FILE'

/** 加载阶段已完成（bundle 的模块求值走到 index.ts 顶部）。 */
export const STARTUP_STAGE_MAIN_LOADED = 'main-loaded'
/** 主窗口对象已创建；仍需等待桌面运行时就绪才能通过启动验收。 */
export const STARTUP_STAGE_WINDOW_CREATED = 'window-created'
/** 桌面业务运行时与目标路由就绪（本机直跑或远程目标接线完成）。 */
export const STARTUP_STAGE_DESKTOP_RUNTIME_READY = 'desktop-runtime-ready'
/** bootstrap 抛错后的降级路径，不算启动成功。 */
export const STARTUP_STAGE_BOOTSTRAP_FAILED = 'bootstrap-failed'

export type StartupStage =
  | typeof STARTUP_STAGE_MAIN_LOADED
  | typeof STARTUP_STAGE_WINDOW_CREATED
  | typeof STARTUP_STAGE_DESKTOP_RUNTIME_READY
  | typeof STARTUP_STAGE_BOOTSTRAP_FAILED

export interface StartupProbeOptions {
  /** 可注入时钟（单测用）；默认 Date.now。 */
  now?: () => number
  /** 可注入写入器（单测用）；默认 appendFileSync。 */
  append?: (file: string, line: string) => void
}

/** 上一次成功写入探针的时刻（毫秒）；只在启用探针的进程内有意义。 */
let lastProbeWrittenAtMs: number | null = null

/**
 * 追加一条探针记录；任何失败都静默（观测手段不能影响启动）。
 *
 * 除 at（ISO 时间戳）外附带 elapsedMs = 距上一次探针写入的毫秒差
 * （首条记录为 null）：startup-smoke 用它把「事件循环延迟」从阶段耗时里剥离出来，
 * 只看阶段之间的真实增量；缺失或坏值时读方会退回 at 差值 / 墙钟。
 */
export function writeStartupProbe(
  stage: StartupStage,
  detail: Record<string, unknown> = {},
  options: StartupProbeOptions = {},
): void {
  const file = process.env[STARTUP_PROBE_ENV]
  if (!file) return
  try {
    const now = options.now ?? (() => Date.now())
    const nowMs = now()
    const elapsedMs = lastProbeWrittenAtMs === null ? null : Math.max(0, nowMs - lastProbeWrittenAtMs)
    const line = `${JSON.stringify({ at: new Date(nowMs).toISOString(), stage, pid: process.pid, elapsedMs, ...detail })}\n`
    if (options.append) options.append(file, line)
    else appendFileSync(file, line, 'utf8')
    lastProbeWrittenAtMs = nowMs
    // 文件保留为有序的诊断记录。独立通知只负责唤醒，乱序或重复都不会丢阶段。
    const channel = process.env.PROFER_STARTUP_PROBE_SOCKET
    if (!options.append && channel) {
      const socket = createConnection(channel)
      socket.on('error', () => socket.destroy())
      socket.end(`${process.pid}\n`)
      socket.unref()
    }
  } catch {
    /* 写不进去就算了 */
  }
}

/** 单测用：清空 elapsedMs 的计时基准。 */
export function resetStartupProbeClockForTest(): void {
  lastProbeWrittenAtMs = null
}
