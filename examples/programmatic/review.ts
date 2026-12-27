/**
 * Profer 可编程入口 —— 外部审查程序样例（SDK 版）。
 *
 * 只用**公开入口**（`@profer/sdk`）：打开本地实例 → 建工作区 → 建会话
 * → 两轮追问 → 正确收尾。全程不启动 Electron，也不拉起 Core 服务。
 *
 * 跑法（在仓库根）：
 *
 *   PROFER_CORE_CHANNELS_JSON='[...]' \
 *     bun run examples/programmatic/review.ts --config-dir ./ci-state
 *
 * 说明：
 * - `--config-dir` 是**必填**的隔离配置根；根下会自动生成 `agent-workspaces/`
 *   与 `agent-workspaces.json`（与独立本地布局一致）。样例绝不碰桌面的默认目录。
 * - 模型渠道从**环境变量**显式读入（`PROFER_CORE_CHANNELS_JSON`）。样例不打印、
 *   不落盘任何凭据；只把解析后的渠道数组交给 `Profer.open`。
 * - 预设是**可选**的：默认用宿主的内置默认预设，不传 `presetReference`。
 *   要指定时加 `--preset <预设 id>`（内置预设作用域 `builtin-meta`）。
 * - 交互请求一律拒绝（不授予任何写权限，也不自动批准计划）。
 */

import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Profer, createRequestId } from '@profer/sdk'
import type { CoreChannelConfig, PresetReference, RunAnswer } from '@profer/sdk'

// ---------------------------------------------------------------------------
// 参数与配置
// ---------------------------------------------------------------------------

function readFlag(argv: string[], name: string): string | undefined {
  const prefix = `--${name}=`
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg.startsWith(prefix)) return arg.slice(prefix.length)
    if (arg === `--${name}`) return argv[i + 1]
  }
  return undefined
}

const argv = process.argv.slice(2)
const configDir = readFlag(argv, 'config-dir')
if (!configDir) {
  console.error('用法：bun run examples/programmatic/review.ts --config-dir <隔离配置根> [--preset <内置预设 id>]')
  process.exit(2)
}
const resolvedConfigDir = resolve(configDir)

/** 可选的内置预设引用（不传则用宿主默认预设，不要求任何自定义预设）。 */
const presetId = readFlag(argv, 'preset')
const PRESET_REFERENCE: PresetReference | undefined = presetId
  ? { presetId, presetScope: 'builtin-meta' }
  : undefined

/** 从环境读渠道（显式注入，不落盘、不打印；SDK 自己不读环境变量）。 */
function channelsFromEnv(): CoreChannelConfig[] | undefined {
  const raw = process.env.PROFER_CORE_CHANNELS_JSON
  if (!raw) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error('PROFER_CORE_CHANNELS_JSON 不是合法 JSON')
  }
  if (!Array.isArray(parsed)) throw new Error('PROFER_CORE_CHANNELS_JSON 必须是数组')
  return parsed as CoreChannelConfig[]
}

const REVIEW_PROMPT_1 = '读取当前工作区里 marker.txt 的内容，用一句话概括它。'
const REVIEW_PROMPT_2 = '刚才你读到的内容是什么？请原样引用。'

// ---------------------------------------------------------------------------
// 交互应答（样例显式打开交互能力；不授予任何权限）
// ---------------------------------------------------------------------------

/**
 * 交互请求的回应形状由类型决定（不支持永久授权）：
 * - permission_request → { decision: 'allow' | 'deny' }
 * - ask_user_request   → { answers: Record<string, string> }
 * - exit_plan_mode_request → { approved: boolean }
 *
 * 样例一概「拒绝」：不授予任何写权限，也不自动批准计划。
 */
function denyAnswer(type: string): RunAnswer {
  if (type === 'permission_request') return { decision: 'deny' }
  if (type === 'ask_user_request') return { answers: {} }
  return { approved: false }
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

export async function main(): Promise<void> {
  const channels = channelsFromEnv()
  console.log(`[配置根] ${resolvedConfigDir}（${existsSync(resolvedConfigDir) ? '已存在' : '将初始化'}）`)

  const app = await Profer.open({
    mode: 'local',
    configDir: resolvedConfigDir,
    channels,
    interactive: true,
    interactionTimeoutMs: 30_000,
  })

  try {
    // 1) 工作区
    const workspace = await app.workspaces.createManaged('review-demo')
    console.log(`[工作区] ${workspace.name} (${workspace.id})`)

    // 审查程序的「待审文件」：managed 工作区目录是 agent-workspaces/<slug>/。
    // 先写入一个带随机标识的 marker，下一轮让模型回忆它（验两轮上下文续接）。
    const marker = `review-marker-${Math.random().toString(36).slice(2, 10)}`
    await writeFile(join(resolvedConfigDir, 'agent-workspaces', workspace.slug, 'marker.txt'), marker)
    console.log(`[待审文件] marker.txt`)

    // 2) 会话（预设可选；默认不传 presetReference，用宿主内置默认预设）
    const session = await app.sessions.create({
      workspaceId: workspace.id,
      ...(PRESET_REFERENCE ? { presetReference: PRESET_REFERENCE } : {}),
      title: '代码审查样例',
    })
    console.log(`[会话] ${session.id} 预设=${PRESET_REFERENCE?.presetId ?? '默认'}`)

    // 3) 两轮追问：同一会话，不同 run
    for (const [index, prompt] of [REVIEW_PROMPT_1, REVIEW_PROMPT_2].entries()) {
      const run = await app.runs.start({
        sessionId: session.id,
        prompt,
        // 调用请求标识由**本程序**生成，不用用户输入自述身份。
        requestId: createRequestId(),
      })

      const seen: string[] = []
      for await (const event of run.events) {
        seen.push(event.type)
        if ((event.type === 'permission_request' || event.type === 'ask_user_request'
          || event.type === 'exit_plan_mode_request') && event.requestId) {
          await run.respond(event.requestId, denyAnswer(event.type))
        }
      }

      // result() 不抛错：失败态是 { status: 'failed', error } 的统一结构。
      const result = await run.result()
      if (result.status !== 'completed') {
        console.error(`[第 ${index + 1} 轮] run=${run.runId} status=${result.status} error=${result.error ?? ''}`)
        process.exitCode = 1
        continue
      }

      console.log(`[第 ${index + 1} 轮] run=${run.runId} status=${result.status} 事件=${seen.join(',')}`)
      console.log(`[第 ${index + 1} 轮] 回复：${result.text}`)
    }

    // 4) 会话历史可读（两轮都在同一 session 下）
    const messages = await app.sessions.messages(session.id)
    console.log(`[会话历史] ${messages.length} 条消息`)

    const finalSession = await app.sessions.get(session.id)
    console.log(`[会话状态] ${finalSession ? '存在' : '缺失'}`)
  } finally {
    // 5) 正确收尾：关闭实例（幂等；宿主自行做 shutdown/放锁，SDK 不再二次关闭）。
    await app.close()
    console.log('[已关闭]')
  }
}

if (import.meta.main) await main()
