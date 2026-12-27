import { app } from 'electron'
import { initializeRuntime } from './runtime-init'

// 清理本地环境中的 ANTHROPIC_* 变量，防止干扰应用的认证流程
// Electron 桌面应用通过渠道系统管理 API Key，不应受终端环境变量影响
// 注意：此操作必须在 initializeRuntime()（loadShellEnv）之前执行
for (const key of Object.keys(process.env)) {
  if (key.startsWith('ANTHROPIC_')) {
    delete process.env[key]
  }
}

// 取得单实例和存储锁后先发起 Windows 探测，与其余业务模块加载重叠。
// bootstrap 仍复用并等待同一个任务；不向后挪动检测和就绪判断。
export const windowsStartupRuntime = process.platform === 'win32' && app.isPackaged
  ? initializeRuntime()
  : undefined
windowsStartupRuntime?.catch(() => { /* 由 bootstrap 的 safeAwait 统一记录错误 */ })
