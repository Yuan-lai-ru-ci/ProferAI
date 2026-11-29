/**
 * 文件预览能力表 —— **单一真源**。
 *
 * 背景：这条链在迁移到 Core 后出现了 8 份各自维护的扩展名清单
 * （renderer 的 OFV / 面板 / 不支持集合、DiffTabContent 的本地 Set、file-path-chip、
 * FilePreviewDialog、preview-inspection 的 kindFromPath、core 的 .pptx 硬编码、
 * chat 的附件白名单）。它们已经漂移，同一个 `.doc` 在不同入口得到不同答案。
 *
 * 本表只回答三类事实，**不做任何路径 / 授权 / 宿主判定**：
 * 1. `human`   —— 用户界面怎么渲染（DiffTabContent 的唯一依据）；
 * 2. `agentInspect` —— Agent 能否用 `inspect_preview` 检视（content / visual / both / null）；
 * 3. `agentOpen` / `hostReadyReceipt` —— Agent 能否主动把文件开到用户面前，
 *    以及打开后是否需要 viewer 的 ready 回执（当前只有 PPTX 走 silurus 正式预览契约）。
 *
 * 为什么不放路径判定：远端 Core 只把**内容**交给桌面（桌面暂存成临时文件），
 * 原路径在渲染层并不存在；授权必须留在各端自己的 root 校验里。
 *
 * 纯数据 + 纯函数：不得 import node / electron / React，Core 与 Renderer 共用。
 */
import type { AgentPreviewFileKind } from '../types/agent-preview'

/** 人类界面的渲染方式。`none` = 明确不支持。 */
export type HumanPreviewRenderer =
  | 'markdown'
  | 'html'
  | 'pdf'
  | 'docx-silurus'
  | 'xlsx-silurus'
  | 'pptx-silurus'
  | 'image'
  | 'ofv'
  | 'text'
  | 'none'

export type PreviewFidelity = 'full' | 'degraded' | 'none'
export type PreviewAgentInspect = 'content' | 'visual' | 'both' | null

export interface PreviewCapability {
  /** 小写扩展名，含点 */
  ext: string
  /** Agent 侧检视分类（沿用既有 AgentPreviewFileKind，避免第二套枚举） */
  kind: AgentPreviewFileKind
  human: HumanPreviewRenderer
  /** 是否由 Open File Viewer 承接（human === 'ofv' 的派生依据） */
  ofvCapable: boolean
  fidelity: PreviewFidelity
  agentInspect: PreviewAgentInspect
  agentOpen: boolean
  /** 打开后是否必须等待 viewer ready 回执（PPTX 正式预览契约） */
  hostReadyReceipt: boolean
  /** 面板内可直接编辑 */
  editable?: boolean
  /** 统一话术：模型与用户看到同一句 */
  reason?: string
}

const LEGACY_OFFICE_REASON = '旧版二进制 Office 格式只能降级预览（抽取文本/基础排版）；需要保真请转存为 .docx/.xlsx/.pptx。'
const UNSUPPORTED_BINARY_REASON = '该格式没有可用的渲染器，浏览器内无法有意义地预览。'
const OFV_ONLY_REASON = '该格式由长尾预览器承接，排版与交互可能不完整。'

interface Spec {
  exts: readonly string[]
  kind: AgentPreviewFileKind
  human: HumanPreviewRenderer
  fidelity: PreviewFidelity
  agentInspect: PreviewAgentInspect
  agentOpen?: boolean
  hostReadyReceipt?: boolean
  editable?: boolean
  reason?: string
}

/**
 * 表格顺序即优先级：同一扩展名重复时**先出现的为准**，并由 `duplicateCatalogExtensions()` 在测试里拦住。
 *
 * 关于 `.psd/.ai/.zip/.mp4/.ttf/.wasm/.db` 这类"注释里说交给 OFV"的格式：
 * 现状是 `DiffTabContent` 的 `isUnsupported` 在渲染链与 load() 里都先于 `isOfvBacked` 短路，
 * 所以它们**实际永远显示"不支持"**。本表按**事实**登记为 `none`，不再宣称 OFV 承接；
 * 把 OFV 真接上（需要同时改渲染链与 load 两处短路）是独立决策，不在本次范围。
 */
const SPECS: readonly Spec[] = [
  // ===== 面板内原生渲染（silurus / 专用渲染器）=====
  { exts: ['.md', '.markdown'], kind: 'markdown', human: 'markdown', fidelity: 'full', agentInspect: 'both' },
  { exts: ['.html', '.htm'], kind: 'html', human: 'html', fidelity: 'full', agentInspect: 'both' },
  { exts: ['.pdf'], kind: 'pdf', human: 'pdf', fidelity: 'full', agentInspect: 'both' },
  { exts: ['.docx'], kind: 'document', human: 'docx-silurus', fidelity: 'full', agentInspect: 'both', agentOpen: true },
  { exts: ['.xlsx'], kind: 'spreadsheet', human: 'xlsx-silurus', fidelity: 'full', agentInspect: 'both', agentOpen: true },
  // PPTX 是唯一有"正式预览回执"契约的格式：open 后必须等 viewer ready，inspect 走同一 viewer。
  { exts: ['.pptx'], kind: 'presentation', human: 'pptx-silurus', fidelity: 'full', agentInspect: null, agentOpen: true, hostReadyReceipt: true },

  // ===== 静态图（Chromium <img> 自己能解）=====
  { exts: ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.ico', '.avif', '.apng', '.jfif', '.pjpe', '.pjpeg'],
    kind: 'image', human: 'image', fidelity: 'full', agentInspect: 'both', agentOpen: true },

  // ===== 纯文本 / 代码 =====
  { exts: ['.txt', '.text', '.log'], kind: 'text', human: 'text', fidelity: 'full', agentInspect: 'content', agentOpen: true, editable: true },
  { exts: ['.json', '.jsonc', '.json5', '.xml', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.env',
    '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.py', '.rb', '.go', '.rs', '.java', '.kt', '.swift',
    '.c', '.h', '.cpp', '.hpp', '.cs', '.css', '.scss', '.less', '.sh', '.bash', '.zsh', '.fish', '.bat',
    '.sql', '.graphql', '.diff', '.patch'],
    kind: 'text', human: 'text', fidelity: 'full', agentInspect: 'content', agentOpen: true },
  { exts: ['.csv', '.tsv'], kind: 'text', human: 'text', fidelity: 'full', agentInspect: 'both', agentOpen: true },

  // ===== 旧版 Office：降级预览（OFV legacy 解析），Agent 不检视 =====
  { exts: ['.doc', '.xls', '.ppt'], kind: 'unknown', human: 'ofv', fidelity: 'degraded', agentInspect: null,
    agentOpen: true, reason: LEGACY_OFFICE_REASON },
  { exts: ['.docm', '.dot', '.dotm', '.dotx', '.xlsb', '.xlsm', '.xlt', '.xltm', '.xltx',
    '.potx', '.potm', '.pps', '.ppsx', '.ppsm', '.pptm', '.odt', '.ods', '.odp', '.fodt', '.fods', '.fodp',
    '.rtf', '.wps', '.et', '.dps', '.numbers', '.key'],
    kind: 'unknown', human: 'ofv', fidelity: 'degraded', agentInspect: null, agentOpen: true, reason: LEGACY_OFFICE_REASON },

  // ===== 长尾格式（OFV 插件）=====
  { exts: ['.epub', '.ofd', '.xps', '.oxps', '.eml', '.msg', '.mbox', '.xmind',
    '.tif', '.tiff', '.heic', '.heif', '.jxl', '.cur',
    '.eps', '.ps', '.psb', '.parquet', '.avro', '.webarchive', '.eot',
    '.stl', '.ply', '.3mf', '.usd', '.usda', '.usdc', '.usdz'],
    kind: 'unknown', human: 'ofv', fidelity: 'degraded', agentInspect: null, agentOpen: true, reason: OFV_ONLY_REASON },

  // ===== 明确不支持（含注释曾宣称交给 OFV、实际被短路的一批）=====
  { exts: ['.exe', '.dll', '.so', '.dylib', '.bin', '.com', '.pkg', '.dmg', '.iso', '.deb', '.rpm', '.apk', '.ipa', '.msi',
    '.zip', '.7z', '.rar', '.tar', '.gz', '.bz2', '.xz', '.zst', '.tgz', '.tbz2', '.txz', '.tlz', '.lz', '.lzma', '.lzo',
    '.ttf', '.otf', '.woff', '.woff2',
    '.wasm', '.class', '.pyc', '.pyo', '.o', '.a', '.lib', '.obj',
    '.db', '.sqlite', '.sqlite3', '.mdb', '.accdb',
    '.dat', '.data', '.raw', '.pak',
    '.mp3', '.wav', '.aac', '.flac', '.ogg', '.mp4', '.avi', '.mov', '.mkv', '.wmv', '.flv', '.webm',
    '.psd', '.ai', '.sketch', '.fig', '.blend', '.max', '.3ds', '.fbx', '.glb', '.gltf'],
    kind: 'unknown', human: 'none', fidelity: 'none', agentInspect: null, agentOpen: false, reason: UNSUPPORTED_BINARY_REASON },
]

/** 未登记的扩展名视为纯文本（与 DiffTabContent 现有的"兜底文本渲染"一致）。 */
const DEFAULT_CAPABILITY: Omit<PreviewCapability, 'ext'> = Object.freeze({
  kind: 'text', human: 'text', ofvCapable: false, fidelity: 'full',
  agentInspect: 'content', agentOpen: true, hostReadyReceipt: false,
})

function materialize(spec: Spec, ext: string): PreviewCapability {
  return Object.freeze({
    ext,
    kind: spec.kind,
    human: spec.human,
    ofvCapable: spec.human === 'ofv',
    fidelity: spec.fidelity,
    agentInspect: spec.agentInspect,
    // 只要人能在界面上看到它，就允许 Agent 主动把它开给用户看；
    // `human: 'none'` 的格式不开。显式声明优先。
    agentOpen: spec.agentOpen ?? spec.human !== 'none',
    hostReadyReceipt: spec.hostReadyReceipt === true,
    ...(spec.editable ? { editable: true } : {}),
    ...(spec.reason ? { reason: spec.reason } : {}),
  })
}

const BY_EXT = new Map<string, PreviewCapability>()
for (const spec of SPECS) {
  for (const raw of spec.exts) {
    const ext = raw.toLowerCase()
    // 先到先得：重复登记是表格维护事故，测试里由 duplicateCatalogExtensions() 拦住。
    if (!BY_EXT.has(ext)) BY_EXT.set(ext, materialize(spec, ext))
  }
}

/** 全表（按登记顺序），供派生集合与快照测试使用。 */
export const PREVIEW_CATALOG: readonly PreviewCapability[] = Object.freeze([...BY_EXT.values()])

/** 取小写扩展名（含点）；无扩展名返回空串。 */
export function previewFileExtension(filePath: string): string {
  const name = filePath.split(/[\\/]/).pop() ?? ''
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot).toLowerCase() : ''
}

/** 解析一个路径的预览能力；未登记扩展名回落到"纯文本"。 */
export function resolvePreviewCapability(filePath: string): PreviewCapability {
  const ext = previewFileExtension(filePath)
  const known = ext ? BY_EXT.get(ext) : undefined
  return known ?? Object.freeze({ ext, ...DEFAULT_CAPABILITY })
}

/** 派生集合：满足条件的扩展名（含点）。给 renderer 的 OFV / 面板 / 不支持清单用。 */
export function previewExtensionsWhere(predicate: (capability: PreviewCapability) => boolean): ReadonlySet<string> {
  return new Set(PREVIEW_CATALOG.filter(predicate).map(capability => capability.ext))
}

/** 测试辅助：返回重复登记的扩展名（正常应为空）。 */
export function duplicateCatalogExtensions(): readonly string[] {
  const seen = new Set<string>()
  const duplicates = new Set<string>()
  for (const spec of SPECS) for (const raw of spec.exts) {
    const ext = raw.toLowerCase()
    if (seen.has(ext)) duplicates.add(ext)
    seen.add(ext)
  }
  return [...duplicates]
}
