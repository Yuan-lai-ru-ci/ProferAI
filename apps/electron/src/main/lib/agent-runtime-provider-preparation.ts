import { isSessionRecoveryFile, type ShadowEditFact } from './workspace-shadow-edits'
import type {
  AgentRuntimePreparedContext,
  AgentRuntimeProviderQueryPreparationPort,
  AgentRuntimeQuery,
} from '@profer/agent-runtime'
import { homedir } from 'node:os'
import { isInternalChipPath, canonicalAgentToolName, assertPiExecution, resolvePiThinkingLevel, type ProferPermissionMode } from '@profer/shared'
import { getAgentSessionMeta } from './agent-session-manager'
import { getSettings } from './settings-service'
import { getVisibleChannelById } from './channel-manager'
import { resolveHostAgentRuntimeEnv } from './agent-runtime-env-host'
import { getPiTranscriptDirForSession, getSdkConfigDir } from './config-paths'
import { collectPolicyDisallowedTools, readAgentRuntimePolicySnapshot, resolveProviderPermissionMode, stripAgentRuntimePolicyFromProviderInput } from './agent-runtime-policy-snapshot'
import { getAgentWorkspace } from './agent-workspace-manager'
import { resolveAgentSessionWriteLayout } from './agent-session-manager'
import { buildRuntimeTurnPrompt, type RuntimeTurnPrompt } from './agent-runtime-turn-prompt'
import { fileWriteChips } from './agent-file-write-chips'
import { isPathInsideDirectory } from './agent-directory-utils'
import type { ShadowEvidenceLedger } from './workspace-shadow-write-evidence'

/**
 * 本轮系统提示词的最终取值。
 *
 * 优先级刻意把**装配结果**放在 `prepared` 之前：`prepared.systemPrompt` 目前只承载工作区 profile
 * 正文（`createAgentQueryPreparationPort` 由 `projectInstructions` 拼成），那是装配输入的一部分，
 * 不是完整提示词。若让它优先，新链就永远拿不到核心规则 / 工具指南 / 预设段。
 */
function promptFromPrepared(
  input: AgentRuntimeQuery,
  prepared: AgentRuntimePreparedContext,
  assembled?: RuntimeTurnPrompt,
): string | { type: 'preset'; preset: 'claude_code'; append?: string } {
  return assembled?.systemPrompt
    ?? prepared.systemPrompt
    ?? prepared.resources?.systemPrompt
    ?? input.prompt
}

/**
 * 交给 provider 的权限模式。
 *
 * 只认两处来源：宿主挂载的有效策略快照（已收敛预设上限与合法覆盖），或调用方显式给出的
 * 合法覆盖。两者都没有时返回 undefined —— 这里刻意不再回落 `auto`：
 * 猜一个默认值会让「同一份策略」在不同入口下给出不同工具放行口径，属于 G4 的根因。
 * 策略快照的挂载责任在宿主入口（见 agent-runtime-policy-snapshot.ts 的接线说明）。
 */
function permissionModeFromInput(input: AgentRuntimeQuery): ProferPermissionMode | undefined {
  return resolveProviderPermissionMode(input.providerInput)
}

/** 工具装配 context 里宿主已解析的工作区 slug（`buildRuntimeHeadlessRunContext` 写入）。 */
function workspaceSlugFromQuery(input: AgentRuntimeQuery): string | undefined {
  const assembly = input.deferredToolAssemblyContext as { workspaceSlug?: unknown } | undefined
  if (typeof assembly?.workspaceSlug === 'string' && assembly.workspaceSlug) return assembly.workspaceSlug
  return input.workspaceId ? getAgentWorkspace(input.workspaceId)?.slug : undefined
}

/**
 * 新链 provider preparation 的宿主环境解析依赖。
 *
 * `resolveRuntimeEnv` 可注入：测试用 fixture 直接验证「新链把 runtimeEnv 传给 Pi provider」
 * 而不真的去启动登录 shell 采快照；生产不传时用同一条宿主实现。
 */
export interface ElectronProviderQueryPreparationOptions {
  resolveRuntimeEnv?: typeof resolveHostAgentRuntimeEnv
}

/** Electron 组合根的最小 provider-specific query builder；预设策略经 providerInput 传入，本函数不重新解释。 */
export function createElectronProviderQueryPreparation(
  options: ElectronProviderQueryPreparationOptions = {},
): AgentRuntimeProviderQueryPreparationPort {
  const resolveRuntimeEnv = options.resolveRuntimeEnv ?? resolveHostAgentRuntimeEnv
  return {
    async prepare(input, prepared, signal) {
      signal.throwIfAborted()
      const credentials = prepared.credentials
      if (!credentials) throw new Error('Provider query preparation requires resolved credentials')
      const permissionMode = permissionModeFromInput(input)
      // 单引擎（Pi）：Claude 引擎已退役。新链的 coordinator 已在准入处拒绝非 Pi，但本端口可能被直接调用；
      // 用同一份 `assertPiExecution` 拒绝，避免静默把 Claude 查询当 Pi 选项下去。
      assertPiExecution(input.runtime)
      // 快照不进 provider options：provider 只应看到 permissionMode 这类自己能理解的字段。
      const providerInput = stripAgentRuntimePolicyFromProviderInput(input.providerInput)
      const snapshot = readAgentRuntimePolicySnapshot(input.providerInput)
      const disallowedTools = [...new Set([
        ...((providerInput.disallowedTools as readonly string[] | undefined) ?? []),
        ...(prepared.disallowedTools ?? []),
        ...(snapshot ? collectPolicyDisallowedTools(snapshot) : []),
      ].map(canonicalAgentToolName))]
      const chipSlug = workspaceSlugFromQuery(input)
      let chipStorageDir: string | undefined
      try {
        chipStorageDir = chipSlug ? resolveAgentSessionWriteLayout(chipSlug, input.sessionId)?.storageDir : undefined
      } catch { /* chip 展示增强不能让布局缺失的查询失败，Renderer 仍会按 draftRoot 过滤 */ }
      // 观察只进入消息 chip；尤其 Bash 快照不能升级为 Shadow 或 rewind 的写入证据。
      const onFileChangeObserved = (toolCallId: string, fact: { path: string; source: string }): void => {
        if (isInternalChipPath(fact.path, chipStorageDir)) return
        fileWriteChips.record(input.sessionId, toolCallId, fact)
      }

      // Pi runtimeEnv 与旧链同源（宿主状态 / 登录 shell 快照 / 平台判定只有一份实现）：
      // 缺它时 Windows 丢失 Git Bash|WSL 选择、macOS/Linux 丢失经过存在性校验的 Bash 绝对路径。
      const runtimeEnv = await resolveRuntimeEnv({
        sessionId: input.sessionId,
        // 无 cwd 时与旧链一样用用户主目录（绝不用 process.cwd()：桌面启动目录不可预测）。
        cwd: input.cwd ?? homedir(),
      })
      // Pi 的工具在 adapter 内装配，但 shell 路径本轮已实测：用同一份事实装配提示词。
      const piTurnPrompt = buildRuntimeTurnPrompt(input, {
        ...(runtimeEnv?.shellPath ? { shellPath: runtimeEnv.shellPath } : {}),
        ...(prepared.resources?.skillCatalog ? { skillCatalog: prepared.resources.skillCatalog } : {}),
      })
      const piSystemPrompt = promptFromPrepared(input, prepared, piTurnPrompt)
      // 受控写入继续补充 Shadow 证据，chip-only 观察与它严格分离。
      const piShadowLedger = input.metadata?.shadowLedger as ShadowEvidenceLedger | undefined
      // 编辑集：受控写入的前后字节由 provider 给出，轮末直接生成 before/after 边界，
      // 不再需要每轮 walk 整个工作区（本机 4.3 万文件 ≈ 2–4s）。
      const piShadowEditSink = input.metadata?.shadowEditSink as import('./workspace-shadow-edits').ShadowEditSink | undefined
      // 思考档位：与旧链同源（会话级覆盖 priority > 全局开关/档次），并考虑当前渠道 provider。
      const thinkingMeta = getAgentSessionMeta(input.sessionId)
      const thinkingChannel = thinkingMeta?.channelId ? getVisibleChannelById(thinkingMeta.channelId) : undefined
      const thinkingSettings = getSettings()
      const thinkingLevel = resolvePiThinkingLevel(
        thinkingMeta?.openAIThinkingLevel,
        {
          agentThinking: !(thinkingSettings.agentThinking?.type === 'disabled'),
          agentEffort: thinkingMeta?.agentEffort ?? snapshot?.policy.effort ?? thinkingSettings.agentEffort,
        },
        thinkingChannel?.provider,
      )
      return {
        ...providerInput,
        thinkingLevel,
        ...(thinkingMeta?.openAIThinkingLevel != null ? { openAIThinkingLevel: thinkingMeta.openAIThinkingLevel } : {}),
        apiKey: credentials.apiKey,
        baseUrl: credentials.baseUrl,
        provider: credentials.provider,
        codexOAuthCredentials: credentials.codexOAuthCredentials,
        xaiOAuthCredentials: credentials.xaiOAuthCredentials,
        xaiCredentialMode: credentials.xaiCredentialMode,
        xaiApiProtocol: credentials.xaiApiProtocol,
        ...(permissionMode ? { permissionMode } : {}),
        systemPrompt: typeof piSystemPrompt === 'string' ? piSystemPrompt : piSystemPrompt.append ?? input.prompt,
        ...(piTurnPrompt?.taskPrompt ? { taskPrompt: piTurnPrompt.taskPrompt } : {}),
        // Pi 的工具在本 adapter 内才装配：工具名确定后用同一份 builder 重算提示词，
        // 避免提示词里描述一个本轮没有注册的工具。
        resolvePromptForTools: (toolNames: string[]) => {
          const resolved = buildRuntimeTurnPrompt(input, {
            ...(runtimeEnv?.shellPath ? { shellPath: runtimeEnv.shellPath } : {}),
            ...(prepared.resources?.skillCatalog ? { skillCatalog: prepared.resources.skillCatalog } : {}),
            toolNames,
          })
          const systemPrompt = resolved
            ? typeof resolved.systemPrompt === 'string' ? resolved.systemPrompt : resolved.systemPrompt.append ?? input.prompt
            : typeof piSystemPrompt === 'string' ? piSystemPrompt : piSystemPrompt.append ?? input.prompt
          return { systemPrompt, ...(resolved?.taskPrompt ? { taskPrompt: resolved.taskPrompt } : {}) }
        },
        ...(prepared.tools !== undefined ? { customTools: [...prepared.tools] } : {}),
        ...(prepared.mcpServers !== undefined ? { mcpServers: prepared.mcpServers } : {}),

        ...(prepared.plugins !== undefined ? { plugins: [...prepared.plugins] } : {}),
        ...(prepared.skills !== undefined ? { skills: [...prepared.skills] } : {}),
        ...(prepared.allowedTools !== undefined ? { allowedTools: [...prepared.allowedTools] } : {}),
        disallowedTools,
        ...(prepared.canUseTool ? { canUseTool: prepared.canUseTool } : {}),
        piAgentDir: getSdkConfigDir(),
        piSessionDir: getPiTranscriptDirForSession(input.sessionId),
        runtimeEnv,
        cwd: input.cwd,
        ...(input.runtimeSessionId ? { resumeSessionId: input.runtimeSessionId } : {}),
        ...(input.providerInput?.resumeSessionAt ? { resumeSessionAt: input.providerInput.resumeSessionAt } : {}),
        ...(input.additionalDirectories ? { additionalDirectories: [...input.additionalDirectories] } : {}),
        // 受控写入回调始终注册：消息气泡里的文件改动 chip 依赖它（旧链同一份事实）。
        // 草稿区（会话私有存储）不是用户要 review 的改动，chip 与归属都不该看到。
        onFileChangeObserved,
        ...(piShadowEditSink && chipStorageDir === input.cwd ? {
          onShellFileVersions: (fact: ShadowEditFact) => piShadowEditSink.record({ ...fact, observed: true }),
        } : {}),
        ...(piShadowEditSink
          ? {
              onFileMutation: (fact: import('@profer/agent-provider-pi').PiFileMutationFact) => {
                // 只有受控写入完成时才有可信的前后字节；Bash/观察类事实不进编辑集。
                if (fact.evidence !== 'controlled-write' || fact.status !== 'complete') return
                if (chipStorageDir && isPathInsideDirectory(fact.path, chipStorageDir) && !isSessionRecoveryFile(chipStorageDir, fact.path)) return
                const before = fact.before?.kind === 'file' ? fact.beforeContent : undefined
                const after = fact.after?.kind === 'file' ? fact.afterContent : undefined
                if (before === undefined && after === undefined) return
                piShadowEditSink.record({
                  path: fact.path,
                  ...(before !== undefined ? { before } : {}),
                  ...(after !== undefined ? { after } : {}),
                })
                piShadowLedger?.push({
                  toolUseId: fact.toolCallId,
                  path: fact.path,
                  source: fact.source === 'edit' ? 'edit' : fact.source === 'bash' ? 'bash' : 'write',
                  ...(fact.before ? { beforeExisted: fact.before.kind === 'file' } : {}),
                })
              },
            }
          : {}),
        onFileWrite: (toolCallId: string, fact: { path: string; source: string }) => {
          onFileChangeObserved(toolCallId, fact)
          // 展示范围扩大不改变 Shadow 的证据边界。
          if (chipStorageDir && isPathInsideDirectory(fact.path, chipStorageDir)) return
          piShadowLedger?.push({
            toolUseId: toolCallId,
            path: fact.path,
            source: fact.source === 'bash' ? 'bash' : fact.source === 'edit' ? 'edit' : 'write',
          })
        },
      }
    },
  }
}
