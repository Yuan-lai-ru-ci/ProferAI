/**
 * Environment 纯校验规则（无 Electron 依赖，便于单元测试与主进程/表单共用契约）。
 */
import { randomUUID } from 'node:crypto'
import type {
  EnvironmentCreateInput, EnvironmentKind, EnvironmentLifecycle, EnvironmentUpdateInput, ProferEnvironment,
} from '@profer/shared'

const MAX_NAME = 80
const MAX_FOLDERS = 20
const MAX_FOLDER_LENGTH = 1_024
const MAX_ENV_VARS = 32
const MAX_ENV_KEY = 64
const MAX_ENV_VALUE = 4_096
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/
const SSH_HOST_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@-]*$/
/** 文件夹必须是绝对路径：POSIX `/…`、Windows 盘符 `C:\…`/`C:/…`、UNC `\\server\share`，或 `~/…`。 */
const ABSOLUTE_FOLDER_PATTERN = /^(?:\/|~\/|[A-Za-z]:[\\/]|\\\\[^\\/])/

export interface EnvironmentTargetContext {
  localTargetId: string
  targetIds: Set<string>
}

function normalizeName(value: string): string {
  const name = value.trim()
  if (!name || name.length > MAX_NAME) throw new Error('环境名称需为 1-80 个字符')
  return name
}

function normalizeFolders(input: string[] | undefined): string[] {
  const folders = [...new Set((input ?? []).map(folder => folder.trim()).filter(Boolean))]
  if (folders.length > MAX_FOLDERS) throw new Error(`文件夹最多 ${MAX_FOLDERS} 个`)
  for (const folder of folders) {
    if (folder.length > MAX_FOLDER_LENGTH || !ABSOLUTE_FOLDER_PATTERN.test(folder)) {
      throw new Error(`文件夹必须是绝对路径或 ~/ 开头: ${folder}`)
    }
  }
  return folders
}

function normalizeEnvVars(input: Record<string, string> | undefined): Record<string, string> {
  const entries = Object.entries(input ?? {})
  if (entries.length > MAX_ENV_VARS) throw new Error(`环境变量最多 ${MAX_ENV_VARS} 个`)
  const envVars: Record<string, string> = {}
  for (const [key, value] of entries) {
    if (!ENV_KEY_PATTERN.test(key) || key.length > MAX_ENV_KEY) throw new Error(`环境变量名无效: ${key}`)
    if (typeof value !== 'string' || value.length > MAX_ENV_VALUE) throw new Error(`环境变量值无效: ${key}`)
    envVars[key] = value
  }
  return envVars
}

function normalizeLifecycle(kind: EnvironmentKind, value: EnvironmentLifecycle | undefined): EnvironmentLifecycle {
  if (value !== undefined && value !== 'app' && value !== 'detached') throw new Error('环境生命周期无效')
  // 本机由桌面直接运行，永远随桌面退出；只有独立 Core（paired/ssh）才可能常驻。
  if (kind === 'local') return 'app'
  return value ?? 'detached'
}

function normalizeKind(value: string): EnvironmentKind {
  if (value !== 'local' && value !== 'paired' && value !== 'ssh') throw new Error('环境类型无效')
  return value
}

export function normalizeEnvironmentCreate(input: EnvironmentCreateInput, context: EnvironmentTargetContext, now = Date.now()): ProferEnvironment {
  const kind = normalizeKind(input.kind)
  const name = normalizeName(input.name)
  let targetId: string | undefined
  let sshHost: string | undefined
  if (kind === 'local') {
    targetId = context.localTargetId
  } else if (kind === 'paired') {
    if (!input.targetId || !context.targetIds.has(input.targetId) || input.targetId === context.localTargetId) throw new Error('请选择已配对的远程内核')
    targetId = input.targetId
  } else {
    sshHost = (input.sshHost ?? '').trim()
    if (!sshHost || sshHost.length > 200 || !SSH_HOST_PATTERN.test(sshHost)) throw new Error('SSH 主机名无效')
  }
  return {
    id: `env-${randomUUID()}`,
    name,
    kind,
    ...(targetId ? { targetId } : {}),
    ...(sshHost ? { sshHost } : {}),
    folders: normalizeFolders(input.folders),
    ...(input.worktreeDefault !== undefined ? { worktreeDefault: input.worktreeDefault === true } : {}),
    envVars: normalizeEnvVars(input.envVars),
    lifecycle: normalizeLifecycle(kind, input.lifecycle),
    createdAt: now,
    updatedAt: now,
  }
}

export function normalizeEnvironmentUpdate(current: ProferEnvironment, input: EnvironmentUpdateInput, context: EnvironmentTargetContext, now = Date.now()): ProferEnvironment {
  if (input.targetId !== undefined) {
    if (current.kind !== 'paired') throw new Error('只有配对环境可以更换关联内核')
    if (!context.targetIds.has(input.targetId) || input.targetId === context.localTargetId) throw new Error('请选择已配对的远程内核')
  }
  if (input.sshHost !== undefined) {
    if (current.kind !== 'ssh') throw new Error('只有 SSH 环境可以修改主机')
    const sshHost = input.sshHost.trim()
    if (!sshHost || sshHost.length > 200 || !SSH_HOST_PATTERN.test(sshHost)) throw new Error('SSH 主机名无效')
  }
  return {
    ...current,
    ...(input.name !== undefined ? { name: normalizeName(input.name) } : {}),
    ...(input.targetId !== undefined ? { targetId: input.targetId } : {}),
    ...(input.sshHost !== undefined ? { sshHost: input.sshHost.trim() } : {}),
    ...(input.folders !== undefined ? { folders: normalizeFolders(input.folders) } : {}),
    ...(input.worktreeDefault !== undefined ? { worktreeDefault: input.worktreeDefault === true } : {}),
    ...(input.envVars !== undefined ? { envVars: normalizeEnvVars(input.envVars) } : {}),
    ...(input.lifecycle !== undefined ? { lifecycle: normalizeLifecycle(current.kind, input.lifecycle) } : {}),
    updatedAt: now,
  }
}