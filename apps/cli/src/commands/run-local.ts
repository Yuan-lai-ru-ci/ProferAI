/**
 * 单次 SDK 执行。默认路径与 TUI 共用目录，支持 --continue；显式 --local 只用指定根。
 * stdout 仅输出结果；诊断走 stderr。停止或失败返回 1，SIGINT 返回 130。
 */
import { stripVTControlCharacters } from 'node:util'
import { randomUUID } from 'node:crypto'
import type { ProferApp } from '@profer/sdk'
import { openLocalApp } from '../programmatic-config'
import { startupDirectory } from '../startup-directory'
import { boolFlag, strFlag } from '../args'
import { emitJson, emitText, EXIT_ERROR, EXIT_OK, info, UsageError } from '../output'
import type { CommandContext } from '../registry'
import { listSessions } from '../sessions'
import { assertRunnableHistory } from './run-core'

export type LocalFormat = 'text' | 'json' | 'stream-json'

/** 本路径的交互等待上限：审批 / 问答无处理方时由宿主自己停，这里只兜底防悬挂。 */
const INTERACTION_TIMEOUT_MS = 60_000

const terminalText = (text: string) => stripVTControlCharacters(text).replace(/[\x00-\x08\x0B-\x1F\x7F-\x9F]/g, '')

/** 与独立 TUI 共用目录语义；明确指定的工作区不可回落。 */
async function pickWorkspace(app: ProferApp, flags: CommandContext['args']['flags']) {
  const ref = strFlag(flags, 'workspace')
  if (!ref) return (await app.workspaces.resolveDirectory(startupDirectory())).id
  const workspaces = await app.workspaces.list()
  const found = workspaces.find(item => item.id === ref) ?? workspaces.find(item => item.slug === ref)
  if (!found) throw new Error(`找不到指定的工作区：${ref}`)
  return found.id
}

/**
 * 解析本轮目标会话：
 * - `--resume ID` 续接已有会话（只接受能读到的会话）。
 * - `--continue` 取当前工作区最近一条未归档、非草稿会话（只在默认无 owner 路径开放）。
 *   工作区用与新建会话同一份归属规则，所以同一目录下能续上刚建的那个会话。
 * - 否则按工作区选择在新会话里跑一轮。
 */
async function resolveSession(app: ProferApp, flags: CommandContext['args']['flags'], configDir: string, allowContinue: boolean): Promise<string> {
  const resume = strFlag(flags, 'resume')
  if (resume) {
    const existing = await app.sessions.get(resume)
    if (!existing) throw new Error(`找不到会话：${resume}`)
    if (flags.workspace && existing.workspaceId !== await pickWorkspace(app, flags)) throw new Error('会话不属于指定工作区')
    assertRunnableHistory(existing)
    return existing.id
  }
  if (allowContinue && boolFlag(flags, 'continue')) {
    const workspaceId = await pickWorkspace(app, flags)
    const latest = listSessions({ configDir })
      .find(item => item.workspaceId === workspaceId && !item.archived && !item.draft)
    if (!latest) throw new Error('当前工作区没有可续接的会话')
    assertRunnableHistory(latest)
    return latest.id
  }
  const workspaceId = await pickWorkspace(app, flags)
  const channelId = strFlag(flags, 'channel')
  const modelId = strFlag(flags, 'model')
  const created = await app.sessions.create({
    workspaceId, storageLayout: 'managed',
    ...(channelId ? { channelId } : {}),
    ...(modelId ? { modelId } : {}),
  })
  return created.id
}

/** 执行一次本地 run：订阅事件、输出结果、返回与终态一致的退出码。 */
async function execute(app: ProferApp, sessionId: string, prompt: string, format: LocalFormat, signal: AbortSignal): Promise<number> {
  const run = await app.runs.start({ sessionId, prompt, requestId: randomUUID() })
  // SIGINT 到达时先取消在飞 run，再继续等 result() 给出真实终态（不直接断进程）。
  let cancelRequested = false
  const cancel = () => { if (!cancelRequested) { cancelRequested = true; void run.cancel().catch(() => undefined) } }
  if (signal.aborted) cancel()
  else signal.addEventListener('abort', cancel, { once: true })
  const stream = (type: string, data: object = {}) => {
    if (format === 'stream-json') process.stdout.write(JSON.stringify({ type, sessionId, runId: run.runId, ...data }) + '\n')
  }
  stream('start')
  // 一次性 CLI 无交互能力：宿主会拒绝需审批的工具，把交互事件转成可读诊断。
  let terminalError: string | undefined
  for await (const event of run.events) {
    if (event.type === 'message') {
      const message = event.data as { type?: string; message?: { content?: Array<{ type: string; text?: string }> } } | undefined
      if (message?.type !== 'assistant') continue
      const text = message.message?.content?.filter(item => item.type === 'text').map(item => item.text ?? '').join('') ?? ''
      if (!text) continue
      stream('assistant', { text })
    } else if (event.type === 'permission_request' || event.type === 'ask_user_request' || event.type === 'exit_plan_mode_request') {
      terminalError = `该轮需要用户操作（${event.type}）；当前为非交互执行，无法批准`
    } else if (event.type === 'run_finished') {
      const status = (event.data as { status?: string } | undefined)?.status
      if (status === 'failed' || status === 'stopped') terminalError = `运行已${status === 'stopped' ? '停止' : '失败'}`
    }
  }
  const result = await run.result()
  const status = result.status
  const error = result.error ?? terminalError
  if (format === 'json') emitJson({ sessionId: result.sessionId, runId: result.runId, status, text: result.text, ...(error ? { error } : {}) })
  else if (format === 'stream-json') stream('result', { status, text: result.text, ...(error ? { error } : {}) })
  else if (result.text) emitText(process.stdout.isTTY ? terminalText(result.text) : result.text)
  if (status !== 'completed') info(terminalText(error ?? `运行已${status === 'stopped' ? '停止' : '失败'}`))
  // 被 SIGINT 中止：无论终态如何都按中断退出码（130）告知调用方。
  if (signal.aborted) return 130
  return status === 'completed' ? EXIT_OK : EXIT_ERROR
}

/**
 * `run --local` 的入口：校验参数、动态加载宿主、跑一轮、按终态给退出码。
 * 参数合法性检查与 `run` 命令保持一致（由调用方在分流后立即调用）。
 */
export async function runLocal(ctx: CommandContext, format: LocalFormat, prompt: string): Promise<number> {
  const { flags } = ctx.args
  const configDir = ctx.pathOpts.configDir ?? strFlag(flags, 'config-dir')
  if (!configDir) throw new UsageError('--local 需要显式 --config-dir DIR（不隐式使用桌面默认配置目录）')
  if (prompt.trim().length === 0) throw new UsageError('--local 需要 -p 提供一次输入（例如 profer run --local --config-dir DIR -p "你好"）')
  return executeLocal(ctx, configDir, format, prompt, { allowContinue: false })
}

/**
 * 默认无 owner 的入口：会话根与渠道根都由调用方给定（与 TUI / 桌面同一份规则），
 * 不为一次 `-p` 冷启独立 Core。会话语义与 Core 路径对齐：支持 `--continue`。
 */
export async function runDefaultLocal(ctx: CommandContext, configDir: string, channelDir: string, format: LocalFormat, prompt: string): Promise<number> {
  if (prompt.trim().length === 0) throw new UsageError('请输入提示词（例如 profer -p "你好"）')
  return executeLocal(ctx, configDir, format, prompt, { allowContinue: true, channelDir })
}

/** 两条本地入口共用的执行骨架：开宿主 → 选会话 → 跑一轮 → 收尾。 */
async function executeLocal(
  ctx: CommandContext,
  configDir: string,
  format: LocalFormat,
  prompt: string,
  options: { allowContinue: boolean; channelDir?: string },
): Promise<number> {
  const { flags } = ctx.args
  const app = await openLocalApp(configDir, false, { interactionTimeoutMs: INTERACTION_TIMEOUT_MS }, options.channelDir)
  // SIGINT：转发为 run.cancel()，等待真实停止后再退出，不留孤儿执行。
  const interrupt = new AbortController()
  const onSigint = () => interrupt.abort()
  process.on('SIGINT', onSigint)
  let code: number | undefined
  let failure: unknown
  let closeFailure: unknown
  try {
    const sessionId = await resolveSession(app, flags, configDir, options.allowContinue)
    info(`会话：${sessionId}`)
    code = await execute(app, sessionId, prompt, format, interrupt.signal)
  } catch (error) {
    if (interrupt.signal.aborted) code = 130
    else failure = error
  } finally {
    process.removeListener('SIGINT', onSigint)
    // 关闭失败不能被吞掉：它意味着写锁或后台资源可能没释放，必须让调用方知道。
    try { await app.close() } catch (error) { closeFailure = error }
  }
  if (failure !== undefined) throw failure
  // 关闭失败且本趟原本算成功：把它抛出去（主入口会返回非 0 退出码）。
  if (closeFailure !== undefined && code === EXIT_OK) throw closeFailure
  if (closeFailure !== undefined) info(`关闭本地实例失败：${closeFailure instanceof Error ? closeFailure.message : String(closeFailure)}`)
  return code ?? EXIT_ERROR
}
