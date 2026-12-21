import { statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

/** 校验失败结果，与权限 deny 结果形状一致。 */
export interface ToolValidationFailure {
  behavior: 'deny'
  message: string
}

/** 被守卫约束的「写入且不隐式创建父目录」工具名：Claude canonical 与 Pi 原生小写名。 */
const WRITE_TARGET_TOOL_NAMES: ReadonlySet<string> = new Set(['Write', 'write'])

/** 判定工具是否受父目录前置校验约束；非写工具一律放行。 */
export function isWriteTargetGuardedTool(toolName: string): boolean {
  return WRITE_TARGET_TOOL_NAMES.has(toolName)
}

/**
 * Write 工具父目录前置校验（Electron 宿主 Node 层唯一实现）。
 *
 * 语义：Write 工具不能隐式创建父目录。Pi SDK 默认会对父目录执行 mkdir({ recursive: true })，
 * 所以必须在共享权限边界先拒绝不存在的父目录；旧引擎包自带副本用于其 SDK hook，
 * 宿主侧只引用本模块，不再从旧引擎包转发。
 *
 * 注意：该函数使用 `node:fs.statSync` 与 `process.cwd()`，**不是纯函数**，因此不放进
 * `@profer/agent-runtime` 的宿主无关契约；宿主两个 runtime 的 canUseTool 统一调用本函数。
 */
export function validateWriteTargetParent(
  input: Record<string, unknown>,
  cwd: string | undefined,
  toolName = 'Write',
): ToolValidationFailure | null {
  if (!isWriteTargetGuardedTool(toolName)) return null

  const rawPath = input.file_path ?? input.path
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null

  const targetPath = resolve(cwd ?? process.cwd(), rawPath)
  const parentPath = dirname(targetPath)
  try {
    if (statSync(parentPath).isDirectory()) return null
  } catch {
    // 统一返回“父目录不存在”，避免把 ENOENT/ENOTDIR 细节泄露给模型。
  }

  return {
    behavior: 'deny',
    message: `${toolName} target parent directory does not exist: ${parentPath}. Create the directory explicitly first, then retry the file write. Profer will not create parent directories implicitly.`,
  }
}
