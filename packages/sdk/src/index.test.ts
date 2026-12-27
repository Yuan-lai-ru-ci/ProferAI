/**
 * SDK 薄封装的离线用例（护栏与投影，不启动真实 runtime）。
 *
 * - 由 createProfer 直接注入假宿主，不污染公共模块，
 *   假宿主形状与 A3 的返回值一致：**直接返回 app**（含 `workspaces/sessions/runs/close`），
 *   没有 `runs.shutdown()`，`result()` 已是统一结构（不抛错）。
 * - 只验证 SDK 自己负责的部分：mode/configDir 护栏、实例关闭语义、参数校验、
 *   `result()` 原样透传（失败态是结构、不是异常）。
 * - 真实 Pi 场景见 `programmatic-host.integration.test.ts`（非 mock）。
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// ---------------------------------------------------------------------------
// 假宿主：形状对齐 A3 的 openProgrammaticHost 返回值（直接返回 app）。
// ---------------------------------------------------------------------------

const hostLog: string[] = []
let hostCloses = 0
let hostScenario: 'ok' | 'run_failed' = 'ok'

function fakeApp() {
  const workspace = { id: 'ws-1', name: 'demo', slug: 'demo', createdAt: 1, updatedAt: 2 }
  const session = { id: 'sess-1', title: 'demo session', workspaceId: 'ws-1' }
  const runs = new Map<string, unknown>()
  let runCounter = 0

  function createRun() {
    const runId = `run-${++runCounter}`
    let answered = false
    const events = (async function* () {
      yield { type: 'run_queued', sessionId: 'sess-1', runId, seq: 1 }
      if (hostScenario === 'run_failed') {
        yield { type: 'run_finished', sessionId: 'sess-1', runId, seq: 2, data: { status: 'failed' } }
        return
      }
      yield { type: 'message', sessionId: 'sess-1', runId, seq: 2 }
      yield { type: 'run_finished', sessionId: 'sess-1', runId, seq: 3, data: { status: 'completed' } }
    })()
    const handle = {
      runId,
      sessionId: 'sess-1',
      events,
      respond: async () => (answered ? false : ((answered = true), true)),
      cancel: async () => undefined,
      result: async () => hostScenario === 'run_failed'
        ? { sessionId: 'sess-1', runId, status: 'failed', text: '', error: 'model unavailable' }
        : { sessionId: 'sess-1', runId, status: 'completed', text: 'ok' },
    }
    runs.set(runId, handle)
    return handle
  }

  return {
    workspaces: {
      list: async () => { hostLog.push('workspaces.list'); return [workspace] },
      createManaged: async (name: string) => {
        hostLog.push(`workspaces.createManaged:${name}`)
        return { ...workspace, id: `ws-${name}`, name, slug: name }
      },
    },
    sessions: {
      create: async (input: any) => {
        hostLog.push(`sessions.create:${input.workspaceId}`)
        return { ...session, ...input }
      },
      get: async (id: string) => (id === 'sess-1' ? session : undefined),
      messages: async (id: string) => { hostLog.push(`sessions.messages:${id}`); return [{ type: 'assistant' }] },
    },
    runs: {
      start: async (input: any) => {
        hostLog.push(`runs.start:${input.sessionId}:${input.requestId}`)
        return createRun()
      },
      get: (runId: string) => runs.get(runId),
    },
    close: async () => { hostCloses += 1 },
  }
}

import { createProfer, ProferSdkError, createRequestId, type ProferApp } from './api'

const Profer = createProfer(async options => {
  hostLog.push(`open:${options.configDir}:${options.interactive === true ? 'interactive' : 'headless'}`)
  return fakeApp() as unknown as ProferApp
})

let root = ''
function tempConfigDir(): string {
  root = mkdtempSync(join(tmpdir(), 'profer-sdk-'))
  return root
}
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true })
  root = ''
  hostLog.length = 0
  hostCloses = 0
  hostScenario = 'ok'
})

// ---------------------------------------------------------------------------

describe('Profer.open 实例入口', () => {
  test('Given 缺 configDir 或 mode 非 local When open Then 明确拒绝且不触达宿主', async () => {
    await expect(Profer.open({ mode: 'local', configDir: '' }))
      .rejects.toMatchObject({ code: 'config_dir_required' })
    await expect(Reflect.apply(Profer.open, Profer, [{ mode: 'remote', configDir: '/tmp/x' }]))
      .rejects.toMatchObject({ code: 'unsupported_mode' })
    expect(hostLog).toEqual([])
  })

  test('Given 合法 mode+configDir When open Then 只把 configDir 传给宿主，默认不声明交互', async () => {
    const dir = tempConfigDir()
    const app = await Profer.open({ mode: 'local', configDir: dir })
    expect(hostLog).toContain(`open:${dir}:headless`)
    await app.close()
  })

  test('Given close After When 再调用 Then 拒绝新工作；重复 close 共享同一等待且只关一次', async () => {
    const app = await Profer.open({ mode: 'local', configDir: tempConfigDir() })
    const first = app.close()
    const second = app.close()
    expect(first).toBe(second)
    await first
    expect(hostCloses).toBe(1)
    await expect(app.workspaces.list()).rejects.toMatchObject({ code: 'instance_closed' })
    await expect(app.sessions.get('sess-1')).rejects.toMatchObject({ code: 'instance_closed' })
  })
})

describe('工作区与会话', () => {
  test('Given 空实例 When createManaged Then 返回 AgentWorkspace', async () => {
    const app = await Profer.open({ mode: 'local', configDir: tempConfigDir() })
    const ws = await app.workspaces.createManaged('demo')
    expect(ws.id).toBe('ws-demo')
    expect(ws.slug).toBe('demo')
    expect(hostLog).toContain('workspaces.createManaged:demo')
    await app.close()
  })

  test('Given createManaged 名称为空 Then 明确拒绝', async () => {
    const app = await Profer.open({ mode: 'local', configDir: tempConfigDir() })
    await expect(app.workspaces.createManaged('  ')).rejects.toMatchObject({ code: 'invalid_workspace_name' })
    await app.close()
  })

  test('Given 会话输入 When sessions.create Then 原样交给宿主（含预设引用）', async () => {
    const app = await Profer.open({ mode: 'local', configDir: tempConfigDir() })
    const presetReference = { presetId: 'standard', presetScope: 'builtin-meta' as const }
    const session = await app.sessions.create({ workspaceId: 'ws-demo', presetReference, title: 'demo' })
    expect(session.presetReference).toEqual(presetReference)
    expect(await app.sessions.get('sess-1')).toBeDefined()
    expect(await app.sessions.get('missing')).toBeUndefined()
    expect(await app.sessions.messages('sess-1')).toHaveLength(1)
    await app.close()
  })

  test('Given 缺 workspaceId When sessions.create Then 拒绝', async () => {
    const app = await Profer.open({ mode: 'local', configDir: tempConfigDir() })
    await expect(Reflect.apply(app.sessions.create, app.sessions, [{}])).rejects.toMatchObject({ code: 'workspace_required' })
    await app.close()
  })
})

describe('运行与交互', () => {
  test('Given 两轮调用 Then 每轮独立 run、同 session，事件与终态文本可达', async () => {
    const app = await Profer.open({ mode: 'local', configDir: tempConfigDir() })
    const session = await app.sessions.create({ workspaceId: 'ws-demo' })

    const first = await app.runs.start({ sessionId: session.id, prompt: '读取', requestId: createRequestId() })
    const events: string[] = []
    for await (const event of first.events) events.push(event.type)
    const one = await first.result()
    const two = await (await app.runs.start({ sessionId: session.id, prompt: '追问', requestId: createRequestId() })).result()

    expect(events).toEqual(['run_queued', 'message', 'run_finished'])
    expect(one.status).toBe('completed')
    expect(one.text).toBe('ok')
    expect(two.sessionId).toBe(one.sessionId)
    expect(two.runId).not.toBe(one.runId)
    await app.close()
  })

  test('Given 运行失败 When result() Then 返回统一结构（不抛）', async () => {
    hostScenario = 'run_failed'
    const app = await Profer.open({ mode: 'local', configDir: tempConfigDir() })
    const run = await app.runs.start({ sessionId: 'sess-1', prompt: 'p', requestId: createRequestId() })
    const result = await run.result()
    expect(result.status).toBe('failed')
    expect(result.error).toContain('model unavailable')
    await app.close()
  })

  test('Given 缺 requestId When runs.start Then 拒绝（请求标识不能由用户输入自述）', async () => {
    const app = await Profer.open({ mode: 'local', configDir: tempConfigDir() })
    await expect(app.runs.start({ sessionId: 'sess-1', prompt: 'p', requestId: '' }))
      .rejects.toMatchObject({ code: 'request_id_required' })
    await app.close()
  })

  test('Given 交互请求 When respond Then 透传 boolean，重复回应为 false', async () => {
    const app = await Profer.open({ mode: 'local', configDir: tempConfigDir(), interactive: true })
    const run = await app.runs.start({ sessionId: 'sess-1', prompt: 'p', requestId: createRequestId() })
    expect(await run.respond('req-1', { decision: 'deny' })).toBe(true)
    expect(await run.respond('req-1', { decision: 'deny' })).toBe(false)
    await app.close()
  })

  test('Given get(runId) When 存在/不存在 Then 分别返回句柄与 undefined', async () => {
    const app = await Profer.open({ mode: 'local', configDir: tempConfigDir() })
    const started = await app.runs.start({ sessionId: 'sess-1', prompt: 'p', requestId: createRequestId() })
    expect((await app.runs.get(started.runId))!.runId).toBe(started.runId)
    expect(await app.runs.get('nope')).toBeUndefined()
    await app.close()
  })

  test('Given cancel Then 透传并等待（幂等）', async () => {
    const app = await Profer.open({ mode: 'local', configDir: tempConfigDir() })
    const run = await app.runs.start({ sessionId: 'sess-1', prompt: 'p', requestId: createRequestId() })
    await run.cancel()
    await run.cancel()
    await app.close()
  })
})

describe('createRequestId', () => {
  test('Given 两次调用 When 生成 requestId Then 互不相同且非空', () => {
    const a = createRequestId()
    const b = createRequestId()
    expect(a.length).toBeGreaterThan(10)
    expect(a).not.toBe(b)
  })
})

describe('ProferSdkError', () => {
  test('Given 构造 Then 是带 code 的 Error', () => {
    const error = new ProferSdkError('x', 'msg') as InstanceType<typeof ProferSdkError>
    expect(error.code).toBe('x')
    expect(error.message).toBe('msg')
  })
})
