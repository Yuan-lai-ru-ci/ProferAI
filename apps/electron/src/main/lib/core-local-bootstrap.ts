import { acquireCoreExecutionLock } from '@profer/session-store/execution-lock'
import { getConfigDir } from './config-root'
import { app } from 'electron'
import { isQuitRequest } from './app-quit-command'
import { getDevInstanceId, readUserDataDirSwitch, resolveDevAppName, resolveDevUserDataPath } from './dev-instance'

// 单实例检查先于业务模块初始化；执行存储锁由桌面主进程持有。
if (!app.isPackaged) app.setName(resolveDevAppName())
app.setPath('userData', readUserDataDirSwitch(process.argv) ?? resolveDevUserDataPath(app.getPath('appData'), app.isPackaged, process.env))
const instance = getDevInstanceId()
if (instance) console.log(`[启动] 开发隔离实例: ${instance}，userData=${app.getPath('userData')}`)

// 重复启动必须立即结束模块求值，不能只 app.quit 后继续执行业务 import。
if (!app.requestSingleInstanceLock() || isQuitRequest(process.argv)) app.exit(0)

// 桌面主进程直接持有本地业务存储；不再启动子 Core 或管道传输。
const release = acquireCoreExecutionLock(getConfigDir())
app.on('will-quit', release)
