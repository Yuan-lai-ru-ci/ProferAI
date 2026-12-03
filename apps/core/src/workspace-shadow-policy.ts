import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentWorkspace } from '@profer/shared'
import { deriveAttachedRootId, isWithinPath, normalizeShadowRoots, workspaceShadowExclusions, type ShadowRoot } from '@profer/session-store'
import type { CoreConfig } from './config'

/** 工作区 shadow 采集的主根；缺省 storageMode 一律按 managed，rootPath 缺失时按工作区 slug 解析。 */
export function coreWorkspacePrimaryRoot(config: CoreConfig, workspace: AgentWorkspace): string {
  return realpathSync(workspace.storageMode === 'project' ? workspace.rootPath! : join(config.workspaceRoot, workspace.slug))
}

/**
 * 工作区附加目录配置（`config.json`）的真实位置。
 *
 * 必须与 `project-context` 读取附加目录的位置保持唯一同源：
 * - project：`<项目根>/.profer/config.json`
 * - managed：`<工作区根>/config.json`
 *
 * 曾经的写法是 managed 走 `<configDir>/workspaces/<slug>/config.json`——这个文件根本不存在，
 * 于是 agent 能写附加目录、shadow 却不采它：文件改动既不会产生回退证据，
 * 写入还会在 `scope()` 处被判成「越出授权根」并记成 partial。
 */
export function coreWorkspaceSettingsPath(workspace: AgentWorkspace, primary: string): string {
  return workspace.storageMode === 'project' ? join(primary, '.profer', 'config.json') : join(primary, 'config.json')
}

/**
 * 工作区 shadow 的根集合：主根 + 会话级/工作区级附加目录。
 *
 * 采集（`rewind-runtime`）与回退校验（`native-operations`）必须用**同一个**函数，
 * 否则记录里的 rootPath 会与回退时允许的根不一致，`native-shadow-restore` 会直接拒掉整轮回退。
 */
export function coreWorkspaceShadowRoots(
  config: CoreConfig,
  workspace: AgentWorkspace,
  sessionAttachedDirectories: readonly string[] = [],
): ShadowRoot[] {
  const primary = coreWorkspacePrimaryRoot(config, workspace)
  const attached = [...sessionAttachedDirectories]
  const settingsPath = coreWorkspaceSettingsPath(workspace, primary)
  if (existsSync(settingsPath)) {
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as { attachedDirectories?: unknown }
    if (Array.isArray(settings.attachedDirectories)) {
      attached.push(...settings.attachedDirectories.filter((path): path is string => typeof path === 'string'))
    }
  }
  return normalizeShadowRoots([
    { rootId: workspace.id, rootPath: primary, kind: workspace.storageMode === 'project' ? 'project' : 'managed' },
    ...attached.filter(path => existsSync(path)).map(path => {
      const canonical = realpathSync(path)
      return { rootId: deriveAttachedRootId(canonical), rootPath: canonical, kind: 'attached' as const }
    }),
  ])
}

/**
 * Core 侧工作区 shadow 的排除集合（按根计算）。
 *
 * 与桌面共用 `workspaceShadowExclusions`，并只在配置根不属于主根时才排除整个配置根：
 * managed 工作区通常位于配置根内，整根排除会让 shadow 永远采不到任何文件。
 * 传入 `root` 时按该根的路径与类型求值，附加根也会排除构建产物。
 */
export function coreWorkspaceShadowExcludes(input: {
  configDir: string
  primary: string
  storageMode: AgentWorkspace['storageMode']
  shadowDir: string
  root?: ShadowRoot
}): string[] {
  const storageMode = input.storageMode === 'project' ? 'project' : 'managed'
  const rootPath = input.root?.rootPath ?? input.primary
  return [
    input.shadowDir,
    ...workspaceShadowExclusions({
      storageMode,
      rootPath,
      ...(input.root ? { kind: input.root.kind } : {}),
    }),
    ...(isWithinPath(input.configDir, rootPath) ? [] : [input.configDir]),
  ]
}