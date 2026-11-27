import { createWriteStream } from 'node:fs'
import { mkdtemp, realpath, rename, rm } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { Readable, pipeline as streamPipeline } from 'node:stream'
import { promisify } from 'node:util'
import type { BrowserLinkSaveResult } from '@profer/shared'

const pipeline = promisify(streamPipeline)
export const MAX_DOWNLOAD_BYTES = 256 * 1024 * 1024
const DOWNLOAD_TIMEOUT_MS = 120_000
const DOWNLOAD_TOO_LARGE = 'too-large'

/** Only a real, absolute HTTP(S) link from the native menu is accepted. */
export function parseBrowserDownloadLink(value: string): URL | null {
  try {
    const url = new URL(value)
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password ? url : null
  } catch { return null }
}

/** 页面脚本生成、没有网络地址可复用的下载（blob:/data:）：只能交给 Chromium 自己落盘。 */
export function isSelfContainedDownload(value: string): boolean {
  try {
    const { protocol } = new URL(value)
    return protocol === 'blob:' || protocol === 'data:'
  } catch { return false }
}

export function suggestedBrowserDownloadName(url: string, suggested = ''): string {
  const raw = suggested || new URL(url).pathname.split('/').pop() || ''
  let decoded = raw
  if (!suggested) try { decoded = decodeURIComponent(raw) } catch { /* malformed escapes remain literal */ }
  const name = (decoded.split(/[/\\]/).pop() ?? '')
    .replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, '')
    .replace(/[<>:"|?*]/gu, '_').trim().slice(0, 120).replace(/[. ]+$/u, '')
  if (!name || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(name)) return 'download'
  return name
}

export interface LinkSaveOptions {
  url: string
  pageUrl: string
  canBegin?: () => boolean
  /** Recheck the native guest and document after the dialog, before the request starts. */
  isCurrent: () => boolean
  /** A confirmed transfer can survive ordinary hiding, but not a closed guest/session. */
  isAlive: () => boolean
  signal: AbortSignal
  validate: (url: string, pageUrl: string) => Promise<void>
  choosePath: () => Promise<string | null>
  fetch: (url: string, init: RequestInit) => Promise<Response>
  start: () => void
}

async function* downloadChunks(body: ReadableStream<Uint8Array>, signal: AbortSignal): AsyncGenerator<Uint8Array> {
  const reader = body.getReader()
  let bytes = 0
  const cancel = () => { void reader.cancel().catch(() => undefined) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    while (true) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > MAX_DOWNLOAD_BYTES) throw new Error(DOWNLOAD_TOO_LARGE)
      yield value
    }
  } finally {
    signal.removeEventListener('abort', cancel)
    cancel()
    reader.releaseLock()
  }
}

/** A capability held only by one native menu entry; no IPC or browser DownloadItem can consume it. */
export function createSingleUseLinkSave(options: LinkSaveOptions): () => Promise<BrowserLinkSaveResult | null> {
  let consumed = false
  return async () => {
    if (consumed) return null
    consumed = true
    if (options.signal.aborted || !options.isCurrent() || options.canBegin?.() === false) return null
    try {
      const path = await options.choosePath()
      if (!path || !options.isCurrent() || options.signal.aborted) return { status: 'cancelled' }
      if (!isAbsolute(path)) return { status: 'failed', reason: 'save' }
      const parent = await realpath(dirname(path))
      const target = parseBrowserDownloadLink(options.url)
      const source = parseBrowserDownloadLink(options.pageUrl)
      if (!target || !source) return { status: 'failed', reason: 'policy' }
      try { await options.validate(target.href, options.pageUrl) } catch { return { status: 'failed', reason: 'policy' } }
      if (!options.isCurrent() || options.signal.aborted) return { status: 'cancelled' }
      options.start()

      const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)
      const signal = AbortSignal.any([options.signal, timeout])
      let response: Response
      try {
        response = await options.fetch(target.href, { method: 'GET', redirect: 'error',
          credentials: target.origin === source.origin ? 'include' : 'omit', cache: 'no-store', signal })
      } catch {
        return options.signal.aborted ? { status: 'cancelled' } : { status: 'failed', reason: timeout.aborted ? 'timeout' : 'request' }
      }
      let staging: string | undefined
      let reason: Extract<BrowserLinkSaveResult, { status: 'failed' }>['reason'] = 'request'
      try {
        if (!response.ok || !response.body || response.status === 206) return { status: 'failed', reason }
        if (!options.isAlive() || options.signal.aborted) return { status: 'cancelled' }
        if (Number(response.headers.get('content-length')) > MAX_DOWNLOAD_BYTES) return { status: 'failed', reason: 'too-large' }
        reason = 'save'
        staging = await mkdtemp(join(parent, '.profer-download-'))
        const temporary = join(staging, 'file')
        await pipeline(Readable.from(downloadChunks(response.body, signal)), createWriteStream(temporary, { flags: 'wx', mode: 0o600 }), { signal })
        if (!options.isAlive() || options.signal.aborted) return { status: 'cancelled' }
        signal.throwIfAborted()
        const destination = join(parent, basename(path))
        await rename(temporary, destination)
        return { status: 'saved', path }
      } catch (error) {
        if (options.signal.aborted || !options.isAlive()) return { status: 'cancelled' }
        if (timeout.aborted) return { status: 'failed', reason: 'timeout' }
        if (error instanceof Error && error.message === DOWNLOAD_TOO_LARGE) return { status: 'failed', reason: 'too-large' }
        return { status: 'failed', reason }
      } finally {
        void response.body?.cancel().catch(() => undefined)
        if (staging) await rm(staging, { recursive: true, force: true }).catch(() => undefined)
      }
    } catch {
      return options.signal.aborted ? { status: 'cancelled' } : { status: 'failed', reason: 'save' }
    }
  }
}
