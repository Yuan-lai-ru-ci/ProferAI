import { agent, methods, ndJsonStream, PROTOCOL_VERSION, RequestError, type ContentBlock } from '@agentclientprotocol/sdk'
import { createRequestId, type ProferApp } from '@profer/sdk'
import { isAbsolute } from 'node:path'
import { statSync } from 'node:fs'
import { version } from '../package.json'
import { openLocalApp } from './programmatic-config'
import { forwardTurn } from './acp-turn'

function promptText(blocks: ContentBlock[]) {
  const prompt = blocks.map(block => {
    if (block.type === 'text') return block.text
    // 资源链接只是引用，不代替实际读取授权。
    if (block.type === 'resource_link') return `\n引用资源：${block.name} <${block.uri}>\n`
    throw RequestError.invalidParams(undefined, '仅支持文本和资源链接')
  }).join('')
  if (!prompt.trim()) throw RequestError.invalidParams(undefined, '提示不能为空')
  return prompt
}

interface Turn { controller: AbortController; finished: Promise<void> }
interface Session { turn?: Turn }

/**
 * 一个 stdio 连接持有一个独立 SDK；不允许用猜测或从别处复制的 ID 访问历史。
 *
 * @param configDir 会话根：ACP 默认独立（~/.profer-tui），不读桌面历史。
 * @param model 新会话的默认渠道/模型。
 * @param channelDir 渠道与偏好位置；省略时与会话根同目录。
 */
export async function serveAcp(configDir: string, model: { channelId?: string; modelId?: string }, channelDir?: string) {
  const sessions = new Map<string, Session>()
  let opening: Promise<ProferApp> | undefined
  const { session, initialize } = methods.agent
  const app = agent({ name: 'profer' })
    .onRequest(initialize, ({ params }) => {
      if (params.protocolVersion < PROTOCOL_VERSION) throw RequestError.unsupportedProtocolVersion(params.protocolVersion, [PROTOCOL_VERSION])
      return { protocolVersion: PROTOCOL_VERSION, agentInfo: { name: 'profer', title: 'Profer', version },
        agentCapabilities: { sessionCapabilities: { close: {} } }, authMethods: [] }
    })
    .onRequest(session.new, async ({ params }) => {
      if (!isAbsolute(params.cwd) || !statSync(params.cwd, { throwIfNoEntry: false })?.isDirectory()) throw RequestError.invalidParams(undefined, 'cwd 必须是存在的绝对目录')
      if (params.mcpServers.length || params.additionalDirectories?.length || params.systemPrompt || params.configOptions?.length) {
        throw RequestError.invalidParams(undefined, '暂不支持客户端传入的 MCP、附加目录、系统提示或配置覆盖')
      }
      try {
        opening ??= openLocalApp(configDir, true, { askUser: false }, channelDir)
          .catch(error => { opening = undefined; throw error })
        const sdk = await opening
        const { id } = await sdk.sessions.createInDirectory(params.cwd, model)
        sessions.set(id, {})
        return { sessionId: id }
      } catch {
        throw RequestError.internalError(undefined, '无法创建会话，请检查项目目录和模型配置，确认没有旧 Core 独占配置根')
      }
    })
    .onRequest(session.prompt, async ({ params, client, signal }) => {
      const { sessionId } = params
      const state = sessions.get(sessionId)
      if (!state || !opening) throw RequestError.sessionNotFound(sessionId)
      if (state.turn) throw RequestError.invalidRequest(undefined, '会话已有运行中的请求')
      const prompt = promptText(params.prompt)
      const abort = new AbortController(), done = Promise.withResolvers<void>()
      state.turn = { controller: abort, finished: done.promise }
      const stop = AbortSignal.any([signal, abort.signal])
      try {
        const sdk = await opening
        if (stop.aborted) return { stopReason: 'cancelled' }
        const run = await sdk.runs.start({ sessionId, requestId: createRequestId(), prompt })
        const cancel = () => { void run.cancel() }
        if (stop.aborted) cancel()
        else stop.addEventListener('abort', cancel, { once: true })
        try { return await forwardTurn(client, run, stop) }
        catch (error) { await run.cancel(); throw error }
        finally { stop.removeEventListener('abort', cancel) }
      } finally { state.turn = undefined; done.resolve() }
    })
    .onNotification(session.cancel, ({ params }) => { sessions.get(params.sessionId)?.turn?.controller.abort() })
    .onRequest(session.close, async ({ params }) => {
      const state = sessions.get(params.sessionId)
      if (!state) throw RequestError.sessionNotFound(params.sessionId)
      sessions.delete(params.sessionId)
      state.turn?.controller.abort()
      await state.turn?.finished
      return {}
    })
  const output = new WritableStream<Uint8Array>({
    write(bytes) { return new Promise<void>((resolve, reject) => process.stdout.write(bytes, error => error ? reject(error) : resolve())) },
  })
  const connection = app.connect(ndJsonStream(output, Bun.stdin.stream()))
  const close = () => connection.close()
  process.on('SIGTERM', close).on('SIGINT', close).on('SIGHUP', close)
  try { await connection.closed }
  finally {
    for (const state of sessions.values()) state.turn?.controller.abort()
    const sdk = await opening?.catch(() => undefined)
    await sdk?.close()
    process.off('SIGTERM', close).off('SIGINT', close).off('SIGHUP', close)
  }
}
