import { resolve } from 'node:path'
import type {
  AgentFilePreviewInspectRequest,
  AgentFilePreviewInspectResult,
  AgentFilePreviewReport,
  AgentImageGenerationCard,
  ProferEvent,
  VisualizationRecord,
} from '@profer/shared'

/** 会话内可视化能力。 */
export interface ProductVisualizationCapability {
  /** 可视化记录存储根（旧链 `agentSessionVisualizationsDir(sessionId)`）。 */
  storageDir: string
  /** 预览授权根（旧链 `previewAllowedRoots`）。 */
  allowedRoots: readonly string[]
  /** 记录更新广播（旧链 `eventPort.emit(... visualization_updated)`）。 */
  onUpdate(record: VisualizationRecord): void
  /** 公布门禁：计划模式 / 本轮已取消（旧链 `assertCanPresentVisualization`）。 */
  assertCanPresent(): void
}

/** 会话可见文件预览能力（宿主 PreviewPort）。 */
export interface ProductFilePreviewCapability {
  /** 预览授权根（旧链 `previewAllowedRoots`）。 */
  allowedRoots: readonly string[]
  open(event: Extract<ProferEvent, { type: 'preview_requested' }>): Promise<AgentFilePreviewReport>
  inspect(request: AgentFilePreviewInspectRequest): Promise<AgentFilePreviewInspectResult>
}

/** 受工作区授权的图片输出根（旧链 `imageOutputAllowedRoots`）；本地图片输出与皮肤创作只用它。 */
export interface ProductImageOutputRootsCapability {
  allowedRoots: readonly string[]
  /**
   * 会话私有存储根（`resolveAgentSessionWriteLayout().storageDir`）。
   * 生图产物/记录与皮肤参考图的真实落点：project 下它不在 cwd 内，缺省回落到 cwd（managed 旧语义）。
   */
  storageDir?: string
}

/** AI 生图能力：可用性探测（旧链 `isAgentGptImageAvailable()`）与生成进度广播（`image_generation_updated`）。 */
export interface ProductAiImageGenerationCapability {
  /** 假值 ⇒ `agent-gpt-image` 记为 `capability-unavailable`，不注册服务器。 */
  isGptImageAvailable(): boolean | Promise<boolean>
  onGenerationUpdate(record: AgentImageGenerationCard): void
}

/** 受管浏览器能力（控制器是单例，由宿主持有；这里只给授权根）。 */
export interface ProductBrowserCapability {
  /** 浏览器授权根（旧链注入时现算的那份去重清单）。 */
  allowedRoots: readonly string[]
}

/** 可选宿主能力；未提供的能力不向 Pi 装配。 */
export interface ProductMcpHostCapabilities {
  visualization?: ProductVisualizationCapability
  'file-preview'?: ProductFilePreviewCapability
  'image-output-roots'?: ProductImageOutputRootsCapability
  'ai-image-generation'?: ProductAiImageGenerationCapability
  /** 无负载能力：宿主存在即代表本机可以用 Electron 剪贴板。 */
  clipboard?: true
  browser?: ProductBrowserCapability
  /** 无负载能力：宿主存在且驱动可用即代表本机可以操作桌面。 */
  computer?: true
}

/**
 * 授权根组合的原始输入（逐个来自旧链注入块里的局部量）。
 *
 * 目录**采集**由宿主负责（`collectAttachedDirectories` / `collectProductArtifactDirectories`）；
 * 本模块只负责把采集结果按旧链的**组合规则**拼成Pi 工具收到的根列表，
 * 这样「组合规则」可以被逐条对照（而不是把两段拼接收在各调用点里）。
 */
export interface ProductRootInputs {
  /** 会话工作目录（旧链 `agentCwd`）。 */
  agentCwd?: string
  workspaceId?: string
  workspaceSlug?: string
  /** 会话私有存储根（`resolveAgentSessionWriteLayout().storageDir`）；缺省表示按 cwd 语义处理。 */
  storageDir?: string
  /** 旧链 `collectAttachedDirectories({ extraDirs: additionalDirectories, sessionMeta, workspaceSlug })` 的结果。 */
  attachedDirectories: readonly string[]
  /** 旧链 `collectProductArtifactDirectories()` 的结果。 */
  productArtifactDirectories: readonly string[]
}

/** 旧链 `previewAllowedRoots`：会话工作目录（有工作区时）+ 附加目录 + 产品产物目录。 */
export function composePreviewAllowedRoots(input: ProductRootInputs): string[] {
  return [
    ...(input.workspaceSlug && input.agentCwd ? [input.agentCwd] : []),
    ...input.attachedDirectories,
    ...input.productArtifactDirectories,
  ]
}

/**
 * 旧链 `imageOutputAllowedRoots`：仅当有工作区且会话工作目录存在时才非空。
 *
 * 在旧链根列表之后追加会话存储根（`storageDir`）：project 下生图产物与记录都落在那里，
 * 不把它列为授权根会让「生成图 → 皮肤壁纸 / 参考图」这类后续读取被判定越权。
 * managed 下 `storageDir === agentCwd`，与已有的首根重合，数组逐字保持不变（旧行为零变化）。
 */
export function composeImageOutputAllowedRoots(input: ProductRootInputs): string[] {
  if (!input.workspaceSlug || !input.agentCwd) return []
  const roots = composePreviewAllowedRoots(input)
  const storageDir = input.storageDir?.trim()
  if (!storageDir) return roots
  const alreadyCovered = roots.some(root => resolve(root) === resolve(storageDir))
  return alreadyCovered ? roots : [...roots, storageDir]
}

/**
 * 旧链 `browserAllowedRoots`：`workspaceId ? agentCwd : undefined` 打头，其余与预览根一致，最后去重。
 *
 * 注意与预览根的区别：预览根看 `workspaceSlug`，浏览器根看 `workspaceId`，空字符串会被过滤。
 */
export function composeBrowserAllowedRoots(input: ProductRootInputs): string[] {
  return [...new Set([
    input.workspaceId ? input.agentCwd : undefined,
    ...input.attachedDirectories,
    ...input.productArtifactDirectories,
  ].filter((root): root is string => typeof root === 'string' && root.length > 0))]
}
