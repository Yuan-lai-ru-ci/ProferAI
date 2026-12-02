/** 桌面主进程直接持有本地数据存储，不启动随包 Core 进程。 */
export function isLocalCoreEnabled(): boolean { return false }
/** 独立 Core 只能作为显式远程目标，绝不是 Electron 子进程。 */
export function isIndependentLocalCore(): boolean { return false }
