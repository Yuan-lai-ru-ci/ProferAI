import type { openTerminal } from './embedded'
import type { ProferOpenOptions, ProferChannelConfig } from './api'
export { createRequestId, ProferSdkError } from './api'
export type * from './api'

/** 默认公共入口使用与 TUI 同一套独立宿主；不隐式启动或连接旧 Core。 */
export { Profer, default } from './embedded'

/** 旧 SDK 类型名的结构兼容别名；类型定义不加载旧 Runtime。 */
export type CoreChannelConfig = ProferChannelConfig
export type ProgrammaticHost = Awaited<ReturnType<typeof openTerminal>>
export type ProgrammaticHostOptions = Omit<ProferOpenOptions, 'mode'>
