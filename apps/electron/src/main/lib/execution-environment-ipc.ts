/**
 * 执行环境 IPC：环境是用户可见的执行目标；Token/pin/线路等传输细节不经过这里。
 *
 * 每个 handle 经 core-ipc-scope 包装，请求期间 currentCoreWindow() 指向调用窗口，
 * 因此 list/delete 返回的 currentId 反映该窗口自己的执行路由，而非全局偏好。
 */
import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import { EXECUTION_ENVIRONMENT_IPC_CHANNELS } from '@profer/shared'
import type { EnvironmentCreateInput, EnvironmentUpdateInput } from '@profer/shared'
import {
  createEnvironment, deleteEnvironment, listEnvironments, openEnvironment, openLocalEnvironment, updateEnvironment,
} from './execution-environment-service'

export function registerExecutionEnvironmentIpc(authorize: (event: IpcMainInvokeEvent) => void): void {
  ipcMain.handle(EXECUTION_ENVIRONMENT_IPC_CHANNELS.LIST, event => { authorize(event); return listEnvironments() })
  ipcMain.handle(EXECUTION_ENVIRONMENT_IPC_CHANNELS.CREATE, (event, input: EnvironmentCreateInput) => { authorize(event); return createEnvironment(input) })
  ipcMain.handle(EXECUTION_ENVIRONMENT_IPC_CHANNELS.UPDATE, (event, input: EnvironmentUpdateInput) => { authorize(event); return updateEnvironment(input) })
  ipcMain.handle(EXECUTION_ENVIRONMENT_IPC_CHANNELS.DELETE, (event, id: string) => { authorize(event); return deleteEnvironment(id) })
  ipcMain.handle(EXECUTION_ENVIRONMENT_IPC_CHANNELS.OPEN, (event, id: string) => { authorize(event); return openEnvironment(id) })
  ipcMain.handle(EXECUTION_ENVIRONMENT_IPC_CHANNELS.OPEN_LOCAL, event => { authorize(event); return openLocalEnvironment() })
}
