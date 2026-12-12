/**
 * Token-gated local file protocol support for inline previews.
 *
 * The renderer never receives raw profer-file:// absolute paths. Main process
 * code registers an already-authorized file or directory and gets back an
 * opaque URL that the protocol handler can resolve.
 */

import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { net } from 'electron'
import { isPathInsideRoot } from './preview-path-policy'

type RegisteredEntry = {
  root: string
  isDirectory: boolean
  createdAt: number
}

const registeredEntries = new Map<string, RegisteredEntry>()
const ENTRY_TTL_MS = 60 * 60 * 1000
const MAX_ENTRIES = 500

function pruneEntries(): void {
  const now = Date.now()
  for (const [token, entry] of registeredEntries) {
    if (now - entry.createdAt > ENTRY_TTL_MS) {
      registeredEntries.delete(token)
    }
  }

  while (registeredEntries.size > MAX_ENTRIES) {
    const oldest = registeredEntries.keys().next().value
    if (!oldest) break
    registeredEntries.delete(oldest)
  }
}

function realpathExisting(path: string): string {
  const resolved = realpathSync(resolve(path))
  if (!existsSync(resolved)) {
    throw new Error(`文件不存在: ${path}`)
  }
  return resolved
}

function registerEntry(path: string, isDirectory: boolean): string {
  pruneEntries()
  const root = realpathExisting(path)
  const st = statSync(root)
  if (isDirectory && !st.isDirectory()) {
    throw new Error(`不是目录: ${path}`)
  }
  if (!isDirectory && !st.isFile()) {
    throw new Error(`不是文件: ${path}`)
  }

  const token = randomUUID()
  registeredEntries.set(token, { root, isDirectory, createdAt: Date.now() })
  return `profer-file://${token}`
}

export function registerProferFilePath(path: string): string {
  return registerEntry(path, false)
}

/**
 * 把主进程自己签发的 profer-file URL 反解为受控文件路径。
 *
 * 只接受单文件 token：未注册、已过期或指向目录 token 都返回 null。
 * 用于“预览图导出”（复制到剪贴板 / 另存为）这类不能依赖附件安全根的场景：
 * 渲染层拿到 URL 本就可以 fetch 这张图，导出不扩大权限。
 */
export function resolveRegisteredProferFileUrlPath(url: string): string | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  if (parsed.protocol !== 'profer-file:') return null
  const entry = registeredEntries.get(parsed.hostname)
  if (!entry || entry.isDirectory) return null
  return entry.root
}

export function registerProferDirectoryPath(path: string): string {
  return registerEntry(path, true)
}

export function handleProferFileRequest(request: Request): Promise<Response> | Response {
  let url: URL
  try {
    url = new URL(request.url)
  } catch {
    return new Response('Bad Request', { status: 400 })
  }

  const token = url.hostname
  const entry = registeredEntries.get(token)
  if (!entry) {
    return new Response('Not Found', { status: 404 })
  }

  let target = entry.root
  if (entry.isDirectory) {
    const relativePath = decodeURIComponent(url.pathname.replace(/^\/+/, ''))
    try {
      target = realpathSync(resolve(entry.root, relativePath))
    } catch {
      return new Response('Not Found', { status: 404 })
    }
    // 目录 token 下的相对路径必须仍落在注册根内（共用实现已处理 Windows 大小写不敏感）
    if (!isPathInsideRoot(target, entry.root)) {
      return new Response('Forbidden', { status: 403 })
    }
  } else if (url.pathname && url.pathname !== '/') {
    return new Response('Not Found', { status: 404 })
  }

  return net.fetch(pathToFileURL(target).toString())
}
