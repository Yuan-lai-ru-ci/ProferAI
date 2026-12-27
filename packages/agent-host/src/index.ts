/**
 * @profer/agent-host —— 可编程入口的「运行服务」包。
 *
 * 导出面很小，只有两件事：
 * 1. 类型契约（ports.ts）：宿主依赖注入的端口 + 公共 run / result / event 形状。
 * 2. `createRunService(ports)`（run-operation.ts）：app.runs 的实现。
 *
 * 边界：不引入 provider SDK、Electron、网络服务；只依赖 `@profer/agent-runtime` 与
 * `@profer/shared` 的类型 / 持久化契约。真实 runtime 操作全部由宿主通过端口注入。
 */

export * from './ports'
export { AgentHostRunStartError, createRunService, isValidAnswer, turnMessageText } from './run-operation'
export type { CreateRunServiceOptions } from './run-operation'

export type * from './terminal'
export { terminalCatalog, terminalSelection } from './terminal-catalog'
