/**
 * 本地终端 Tab 的跨进程数据契约。
 *
 * Renderer 只能传递 cwd 与尺寸，不能指定任意可执行文件；具体 shell 由主进程的
 * Terminal Runtime 按平台解析（macOS/Linux 用 $SHELL，Windows 用系统 PowerShell）。
 */

export const TERMINAL_IPC_CHANNELS = {
  CREATE: 'terminal:create',
  INPUT: 'terminal:input',
  RESIZE: 'terminal:resize',
  KILL: 'terminal:kill',
  SNAPSHOT: 'terminal:snapshot',
  LIST: 'terminal:list',
  OUTPUT: 'terminal:output',
  EXIT: 'terminal:exit',
} as const

export interface TerminalCreateInput {
  terminalId: string
  /** 终端所属 Agent 会话；主进程据此在会话删除时回收 PTY。 */
  sessionId: string
  /** 初始工作目录；不合法时主进程回落到用户 home。 */
  cwd?: string
  cols: number
  rows: number
}

export interface TerminalInput {
  terminalId: string
  data: string
}

export interface TerminalResizeInput {
  terminalId: string
  cols: number
  rows: number
}

export interface TerminalState {
  terminalId: string
  /** 终端所属 Agent 会话：渲染进程重载后靠它把终端挂回会话的工作页。 */
  sessionId: string
  title: string
  cwd: string
  pid: number
}

export interface TerminalOutputEvent {
  terminalId: string
  /** 单终端单调递增；视图重挂载时据此丢弃回放缓冲里已渲染过的部分。 */
  sequence: number
  data: string
}

/** 终端视图重挂载时的受控恢复材料；output 是有限滚动缓冲。 */
export interface TerminalSnapshot {
  state: TerminalState
  output: string
  sequence: number
}

export interface TerminalExitEvent {
  terminalId: string
  exitCode: number
  signal?: number
}

/** 终端 ID 由 Renderer 生成（UUID），主进程只做格式校验。 */
export function isValidTerminalId(terminalId: unknown): terminalId is string {
  return typeof terminalId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(terminalId)
}