/** 保存 provider 会话身份和对话分叉、续写所需的 Pi entry 映射。 */
import type { SessionPort } from '@profer/agent-runtime'
import type { AgentSessionMeta } from '@profer/shared'

/** provider 侧原生 ID 回调的既有签名（`AgentQueryInput`）：Pi 带 sessionFile，Claude 不带。 */
export type NativeSessionIdCallback = (sdkSessionId: string, piSessionFile?: string) => void

/** Pi entry 绑定回调的既有签名：assistant UUID → Pi entry ID。 */
export type PiEntryBindingsCallback = (bindings: Record<string, string>) => void

export interface NativeSessionPersisterOptions {
  sessions: Pick<SessionPort, 'getMeta' | 'updateMeta'>
  sessionId: string
  /** 旧路径 `input.isolatedRuntimeSession`：隔离会话只透传原生 ID，不落盘。 */
  isolatedRuntimeSession?: boolean
  /** 隔离会话的原生 ID 透传目标（旧路径 `input.onRuntimeSessionId`）。 */
  onRuntimeSessionId?: (sdkSessionId: string, piSessionFile?: string) => void
  /** 初始已捕获的 session id；旧路径用「本次 run 开始前的 existingSdkSessionId」初始化。 */
  initialSdkSessionId?: string
  logger?: { log(message: string): void; error(message: string, error: unknown): void }
}

export interface NativeSessionPersister {
  /** 挂到 provider query options 的 `onSessionId`。 */
  onSessionId: NativeSessionIdCallback
  /** 挂到 provider query options 的 `onPiEntryBindings`。 */
  onPiEntryBindings: PiEntryBindingsCallback
  /** 本次 run 内最后一次观察到的原生 session id（旧路径 `capturedSdkSessionId`）。 */
  readonly capturedSdkSessionId: string | undefined
}

const noopLogger = { log: () => {}, error: () => {} }

/**
 * 创建宿主侧原生 session 持久化器。
 *
 * 两个回调都**返回本次实际写入的补丁**（`undefined` 表示按规则无需写盘），
 * 便于直接单测「何时写 / 何时不写」，也便于宿主把补丁并入自己的批量写。
 */
export function createNativeSessionPersister(
  options: NativeSessionPersisterOptions,
): NativeSessionPersister & {
  onSessionIdPatch: (sdkSessionId: string, piSessionFile?: string) => Partial<AgentSessionMeta> | undefined
  onPiEntryBindingsPatch: (bindings: Record<string, string>) => Partial<AgentSessionMeta> | undefined
} {
  const logger = options.logger ?? noopLogger
  let captured = options.initialSdkSessionId

  const onSessionIdPatch = (
    sdkSessionId: string,
    piSessionFile?: string,
  ): Partial<AgentSessionMeta> | undefined => {
    const latest = options.sessions.getMeta(options.sessionId)
    const isNewSessionId = sdkSessionId !== captured
    // Pi 同一 artifact 的每条消息都可能回调；只有 artifact 真正更换才视为替换。
    const artifactReplaced = Boolean(piSessionFile) && latest?.piSessionFile !== piSessionFile
    captured = sdkSessionId

    if (options.isolatedRuntimeSession) {
      if (isNewSessionId) options.onRuntimeSessionId?.(sdkSessionId, piSessionFile)
      return undefined
    }
    if (!isNewSessionId && !artifactReplaced) return undefined

    return {
      sdkSessionId,
      ...(piSessionFile ? { piSessionFile } : {}),
      ...(artifactReplaced ? { piEntryBindings: {} } : {}),
    }
  }

  const onPiEntryBindingsPatch = (bindings: Record<string, string>): Partial<AgentSessionMeta> | undefined => {
    if (Object.keys(bindings).length === 0) return undefined
    const latest = options.sessions.getMeta(options.sessionId)
    return { piEntryBindings: { ...latest?.piEntryBindings, ...bindings } }
  }

  return {
    onSessionId: (sdkSessionId, piSessionFile) => {
      const patch = onSessionIdPatch(sdkSessionId, piSessionFile)
      if (!patch) return
      try {
        options.sessions.updateMeta(options.sessionId, patch)
        logger.log(`已保存 SDK session_id: ${sdkSessionId}`)
      } catch (error) {
        logger.error('保存 SDK session_id 失败:', error)
      }
    },
    onPiEntryBindings: (bindings) => {
      const patch = onPiEntryBindingsPatch(bindings)
      if (!patch) return
      try {
        options.sessions.updateMeta(options.sessionId, patch)
      } catch (error) {
        logger.error('保存 Pi entry bindings 失败:', error)
      }
    },
    onSessionIdPatch,
    onPiEntryBindingsPatch,
    get capturedSdkSessionId() {
      return captured
    },
  }
}

/**
 * 把两个回调挂到 provider query options 上。
 *
 * 新路径的 provider options 由 `providerInput`（opaque `Record<string, unknown>`）透传，
 * `provider-bridge.toProviderInput` 会原样保留未知字段，因此宿主可以这样接线而不改 provider：
 *
 * ```ts
 * const persister = createNativeSessionPersister({ sessions, sessionId })
 * const query = createElectronAgentRuntimeQuery(input, {
 *   runtime, cwd,
 *   providerInput: { ...withNativeSessionCallbacks(undefined, persister) },
 * })
 * ```
 *
 * 这里只做「合并进已有 providerInput」的纯函数，避免宿主各处重复拼装。
 */
export function withNativeSessionCallbacks<T extends Readonly<Record<string, unknown>> | undefined>(
  providerInput: T,
  persister: Pick<NativeSessionPersister, 'onSessionId' | 'onPiEntryBindings'>,
): Record<string, unknown> {
  return {
    ...(providerInput ?? {}),
    onSessionId: persister.onSessionId,
    onPiEntryBindings: persister.onPiEntryBindings,
  }
}
