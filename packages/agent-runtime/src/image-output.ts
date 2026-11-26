/**
 * Agent 本地图片输出（宿主无关，只依赖 node:fs/path）。
 *
 * 桌面与 Core 共用同一实现：路径授权边界是「会话工作目录 + 会话存储根 + 用户授权目录」，
 * 生成/发送的图片统一写入会话存储根的 `.context/agent-output-images`。
 */
import { randomUUID } from 'node:crypto'
import { mkdir, realpath, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'

/** 单张 Agent 本地图片的最大字节数：20 MiB。 */
export const MAX_AGENT_IMAGE_OUTPUT_SIZE = 20 * 1024 * 1024

export interface AgentImageOutputContext {
  /** 当前 Agent 会话的可写工作目录（project 下是用户项目根，只作相对路径基准与授权根）。 */
  agentCwd: string
  /**
   * 会话私有存储根（`resolveAgentSessionWriteLayout().storageDir`）。
   * 生图产物必须落在这里：project 下它不在项目内，缺省回落到 agentCwd 保持 managed/旧调用方语义。
   */
  storageDir?: string
  /** 会话中用户明确授权的附加目录。 */
  allowedRoots: string[]
}

export type AgentImageMediaType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'

export interface AgentImageOutputResult {
  image: {
    /** renderer 可通过 readAttachment() 读取的、位于当前会话目录内的绝对副本路径。 */
    localPath: string
    /** 与会话存储根（storageDir，缺省为 agentCwd）的相对路径（统一使用 /）；供 Agent 后续把生成图复制到皮肤 assets 等工作流使用。 */
    relativePath: string
    /** 兼容旧调用方的绝对路径字段；不要将其写入用户可见文本。 */
    absolutePath: string
    filename: string
    mediaType: AgentImageMediaType
  }
}

export interface AuthorizedAgentImage {
  absolutePath: string
  data: Buffer
  filename: string
  mediaType: AgentImageMediaType
}

interface DetectedImage {
  mediaType: AgentImageMediaType
  extension: '.png' | '.jpg' | '.gif' | '.webp'
}

function isWithinRoot(root: string, target: string, allowRootItself = false): boolean {
  const relation = relative(root, target)
  if (relation === '') return allowRootItself
  return !relation.startsWith('..') && !isAbsolute(relation)
}

/** 会话私有写入根：project 下在中央 storageDir，managed 下就是 cwd。 */
function sessionWriteRoot(context: AgentImageOutputContext): string {
  return context.storageDir?.trim() ? context.storageDir : context.agentCwd
}

async function realDirectory(path: string): Promise<string | undefined> {
  try {
    const resolved = await realpath(path)
    return (await stat(resolved)).isDirectory() ? resolved : undefined
  } catch { return undefined }
}

export function detectAgentImage(buffer: Buffer): DetectedImage | undefined {
  if (buffer.length >= 8
    && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
    && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a) return { mediaType: 'image/png', extension: '.png' }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return { mediaType: 'image/jpeg', extension: '.jpg' }
  if (buffer.length >= 6 && (buffer.subarray(0, 6).equals(Buffer.from('GIF87a')) || buffer.subarray(0, 6).equals(Buffer.from('GIF89a')))) return { mediaType: 'image/gif', extension: '.gif' }
  if (buffer.length >= 12 && buffer.subarray(0, 4).equals(Buffer.from('RIFF')) && buffer.subarray(8, 12).equals(Buffer.from('WEBP'))) return { mediaType: 'image/webp', extension: '.webp' }
  return undefined
}

function displayFilename(path: string, fallbackExtension: string): string {
  const name = basename(path).replace(/[\u0000-\u001f\u007f]/g, '').trim()
  return name || `image${fallbackExtension}`
}

/** Resolve and read one authorized image. This is the shared Agent path-security boundary. */
export async function readAuthorizedAgentImage(path: string, context: AgentImageOutputContext): Promise<AuthorizedAgentImage> {
  const requestedPath = path.trim()
  if (!requestedPath) throw new Error('图片路径不能为空')
  if (!context.agentCwd.trim()) throw new Error('当前会话没有可写的 Agent 工作目录')
  const requestedCandidate = isAbsolute(requestedPath) ? requestedPath : resolve(context.agentCwd, requestedPath)
  let source: string
  try { source = await realpath(resolve(requestedCandidate)) } catch { throw new Error(`图片文件不存在或无法访问: ${requestedPath}`) }
  const sourceStats = await stat(source)
  if (!sourceStats.isFile()) throw new Error('图片路径必须指向普通文件')

  const agentCwd = await realDirectory(resolve(context.agentCwd))
  if (!agentCwd) throw new Error('当前会话工作目录不存在或不可访问')
  // storageDir 是生图产物与记录的真实落点（project 下不在 cwd 内），因此也必须是合法授权根。
  const storageRoot = await realDirectory(resolve(sessionWriteRoot(context)))
  const roots = await Promise.all([agentCwd, storageRoot, ...context.allowedRoots.map((root) => realDirectory(resolve(root)))])
  const authorizedRoots = roots.filter((root): root is string => !!root)
  if (!authorizedRoots.some((root) => isWithinRoot(root, source))) throw new Error('图片路径不在当前会话或用户已授权目录内')
  if (sourceStats.size > MAX_AGENT_IMAGE_OUTPUT_SIZE) throw new Error('图片超过 20MB 大小限制，无法发送')

  const data = await readFile(source)
  if (data.length > MAX_AGENT_IMAGE_OUTPUT_SIZE) throw new Error('图片超过 20MB 大小限制，无法发送')
  const detected = detectAgentImage(data)
  if (!detected) throw new Error('不支持的图片格式；仅支持 PNG、JPEG、GIF 和 WebP')
  return { absolutePath: source, data, filename: displayFilename(source, detected.extension), mediaType: detected.mediaType }
}

/** Persist verified bytes under the current session as a renderer-safe image artifact. */
export async function writeAgentImageOutput(
  data: Buffer,
  mediaType: AgentImageMediaType,
  context: AgentImageOutputContext,
  filename?: string,
): Promise<AgentImageOutputResult> {
  if (!context.agentCwd.trim()) throw new Error('当前会话没有可写的 Agent 工作目录')
  const detected = detectAgentImage(data)
  if (!detected) throw new Error('不支持的图片格式；仅支持 PNG、JPEG、GIF 和 WebP')
  if (detected.mediaType !== mediaType) throw new Error('图片媒体类型与文件内容不一致')
  const agentCwd = await realDirectory(resolve(context.agentCwd))
  if (!agentCwd) throw new Error('当前会话工作目录不存在或不可访问')
  // 写入目标永远是会话存储根：project 下若用 cwd，生成图会落进用户仓库（违反 I3）。
  const writeRoot = await realDirectory(resolve(sessionWriteRoot(context)))
  if (!writeRoot) throw new Error('当前会话存储目录不存在或不可访问')
  const outputDir = join(writeRoot, '.context', 'agent-output-images')
  await mkdir(outputDir, { recursive: true })
  const realOutputDir = await realpath(outputDir)
  if (!isWithinRoot(writeRoot, realOutputDir)) throw new Error('图片输出目录不在当前会话工作目录内')
  const absolutePath = join(realOutputDir, `${randomUUID()}${detected.extension}`)
  await writeFile(absolutePath, data, { flag: 'wx' })
  const image = {
    localPath: absolutePath,
    relativePath: relative(writeRoot, absolutePath).split(sep).join('/'),
    absolutePath,
    filename: filename ? displayFilename(filename, detected.extension) : `generated-image${detected.extension}`,
    mediaType,
  }
  return { image }
}

/** Safely copy an existing image from one authorized location into this session output. */
export async function sendAgentLocalImage(
  input: { path: string },
  context: AgentImageOutputContext,
): Promise<AgentImageOutputResult> {
  const source = await readAuthorizedAgentImage(input.path, context)
  return writeAgentImageOutput(source.data, source.mediaType, context, source.filename)
}
