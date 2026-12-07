import { dirname } from 'node:path'
import { browserController } from './browser-controller'
import { compressToolImageForModel } from './agent-image-compression'
import { resolveBrowserProfileKey } from './browser-profile-policy'

/**
 * Core 浏览器工具在桌面侧的出口。
 *
 * Core 只传工具名和同一套工具参数，不传任意脚本入口；这里复用既有 `browserController`
 * 的会话隔离、风险告知、私网/下载/弹窗拦截和动作守卫，不建立第二套浏览器实现。
 */
export interface CoreBrowserHostPort {
  invoke(sessionId: string, tool: string, input: Record<string, unknown>, signal: AbortSignal): Promise<unknown>
  preview(sessionId: string, filePath: string, tabId: string | undefined, signal: AbortSignal): Promise<unknown>
}

function textArg(input: Record<string, unknown>, key: string, max: number, required = false): string | undefined {
  const value = input[key]
  if (value === undefined) {
    if (required) throw new Error(`${key} 不能为空。`)
    return undefined
  }
  if (typeof value !== 'string' || (required && value.length === 0) || value.length > max) throw new Error(`${key} 参数无效。`)
  return value
}

function numberArg(input: Record<string, unknown>, key: string, min: number, max: number, integer = false): number | undefined {
  const value = input[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw new Error(`${key} 参数无效。`)
  }
  return value
}

function enumArg<T extends string>(input: Record<string, unknown>, key: string, allowed: readonly T[]): T | undefined {
  const value = input[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !allowed.includes(value as T)) throw new Error(`${key} 参数无效。`)
  return value as T
}

function configureSession(sessionId: string): void {
  // 全局单 profile：跨会话沿用同一份登录态；allowedRoots 由具体预览调用显式给出，不覆盖既有配置。
  browserController.configureSession(sessionId, { profileKey: resolveBrowserProfileKey(), executionSource: 'user' })
}

export function createCoreBrowserHostPort(): CoreBrowserHostPort {
  return {
    async invoke(sessionId, tool, input, signal) {
      configureSession(sessionId)
      const tabId = textArg(input, 'tabId', 200)
      switch (tool) {
        case 'BrowserObserve':
          return browserController.observe(sessionId, tabId, numberArg(input, 'maxElements', 20, 400, true), signal)
        case 'BrowserNavigate': {
          const url = textArg(input, 'url', 2048, true)!
          return browserController.navigate(sessionId, url, tabId, signal)
        }
        case 'BrowserGoBack': return browserController.goBack(sessionId, tabId, signal)
        case 'BrowserGoForward': return browserController.goForward(sessionId, tabId, signal)
        case 'BrowserReload': return browserController.reload(sessionId, tabId, signal)
        case 'BrowserScroll': {
          const direction = enumArg(input, 'direction', ['up', 'down', 'left', 'right'] as const)
          return browserController.scroll(sessionId, {
            direction, amount: numberArg(input, 'amount', 1, 20_000), selector: textArg(input, 'selector', 1000),
          }, tabId, signal)
        }
        case 'BrowserExtract': {
          const mode = enumArg(input, 'mode', ['text', 'links', 'table', 'attributes'] as const)
          return browserController.extract(sessionId, {
            mode, selector: textArg(input, 'selector', 1000), waitForCount: numberArg(input, 'waitForCount', 1, 100, true), timeoutMs: numberArg(input, 'timeoutMs', 250, 30_000, true), limit: numberArg(input, 'limit', 1, 100, true),
          }, tabId, signal)
        }
        case 'BrowserWaitFor': {
          const kind = enumArg(input, 'kind', ['url', 'text', 'selector'] as const)
          if (!kind) throw new Error('kind 不能为空。')
          const value = textArg(input, 'value', 2000, true)!
          return browserController.waitFor(sessionId, { kind, value }, numberArg(input, 'timeoutMs', 250, 30_000) ?? 10_000, tabId, signal)
        }
        case 'BrowserClick': return browserController.click(sessionId, textArg(input, 'ref', 500, true)!, tabId, signal)
        case 'BrowserFill': {
          if (input.text === undefined) throw new Error('text 不能为空。')
          if (input.submit !== undefined && typeof input.submit !== 'boolean') throw new Error('submit 必须是布尔值。')
          return browserController.fill(sessionId, textArg(input, 'ref', 500, true)!, textArg(input, 'text', 100_000) ?? '', tabId, signal, typeof input.submit === 'boolean' ? input.submit : undefined, textArg(input, 'submitRef', 500))
        }
        case 'BrowserDomAction': {
          const action = enumArg(input, 'action', ['focus', 'fill', 'click', 'inspect'] as const)
          if (!action) throw new Error('action 不能为空。')
          return browserController.domAction(sessionId, {
            action, selector: textArg(input, 'selector', 1000, true)!, text: textArg(input, 'text', 10_000),
          }, tabId, signal)
        }
        case 'BrowserExecuteJavaScript': return browserController.evaluate(sessionId, textArg(input, 'script', 20_000, true)!, tabId, signal)
        case 'BrowserPress': return browserController.press(sessionId, textArg(input, 'key', 20_000, true)!, tabId, signal)
        case 'BrowserScreenshot': {
          const shot = await browserController.screenshot(sessionId, tabId, signal)
          // 与桌面 Claude 浏览器工具同一压缩档位：截图像素往往很大，原图经宿主桥跨进程传输会放大内存/链路压力。
          const image = compressToolImageForModel({ data: shot.base64, mimeType: shot.mimeType })
          return { ...shot, base64: image.data, mimeType: image.mimeType }
        }
        case 'BrowserListTabs': return browserController.listTabs(sessionId)
        case 'BrowserNewTab': return browserController.createNewTab(sessionId, textArg(input, 'url', 2048))
        case 'BrowserSelectTab': return browserController.selectAgentTab(sessionId, textArg(input, 'tabId', 200, true)!)
        case 'BrowserCloseTab': return browserController.closeAgentTab(sessionId, textArg(input, 'tabId', 200, true)!)
        default: throw new Error(`不支持的浏览器工具 ${tool}。`)
      }
    },
    async preview(sessionId, filePath, tabId, signal) {
      configureSession(sessionId)
      const baseDir = dirname(filePath)
      return browserController.previewOpen(sessionId, filePath, tabId, [baseDir], baseDir, signal)
    },
  }
}
