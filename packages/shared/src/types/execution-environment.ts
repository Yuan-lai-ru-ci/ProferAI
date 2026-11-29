/**
 * 桌面执行环境（execution environment）：用户可见的执行目标对象。
 *
 * 与“环境检测”（Node.js/Git 检查，types/environment.ts）无关。
 * 会话与执行只认 environment；传输（pipe/HTTP/配对线路/隧道/中继）是内部实现。
 * P4 提供 local/paired 两档的完整生命周期；ssh 档字段预留，由 SSH 传输接入后启用。
 */
export type EnvironmentKind = 'local' | 'paired' | 'ssh'

/** 生命周期：app=随桌面退出；detached=常驻，断连续跑（独立/远程 Core）。 */
export type EnvironmentLifecycle = 'app' | 'detached'

export interface ProferEnvironment {
  id: string
  name: string
  kind: EnvironmentKind
  /** 关联的 Core target；local 固定为本机目标，paired 必填；ssh 不绑定 target。 */
  targetId?: string
  /** kind=ssh 的登录主机（~/.ssh/config 的 Host 名）。 */
  sshHost?: string
  /** 工作目录绑定（P4 仅保存；会话/执行接入在后续切片使用）。 */
  folders: string[]
  /** 每会话 git worktree 默认值。 */
  worktreeDefault?: boolean
  /** 执行进程环境变量（P4 仅保存；执行接入在后续切片注入）。 */
  envVars: Record<string, string>
  lifecycle: EnvironmentLifecycle
  createdAt: number
  updatedAt: number
}

export interface EnvironmentCreateInput {
  name: string
  kind: EnvironmentKind
  targetId?: string
  sshHost?: string
  folders?: string[]
  worktreeDefault?: boolean
  envVars?: Record<string, string>
  lifecycle?: EnvironmentLifecycle
}

export interface EnvironmentUpdateInput {
  id: string
  name?: string
  targetId?: string
  sshHost?: string
  folders?: string[]
  worktreeDefault?: boolean
  envVars?: Record<string, string>
  lifecycle?: EnvironmentLifecycle
}

export const EXECUTION_ENVIRONMENT_IPC_CHANNELS = {
  LIST: 'execution-environment:list',
  CREATE: 'execution-environment:create',
  UPDATE: 'execution-environment:update',
  DELETE: 'execution-environment:delete',
  OPEN: 'execution-environment:open',
} as const