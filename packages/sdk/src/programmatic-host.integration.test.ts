/**
 * SDK 真实公开入口集成用例（非 mock）。
 *
 * - 走 `@profer/sdk` 的 `Profer.open` → `workspaces` → `sessions` → `runs` 全套公开 API。
 * - 底层是**真实**独立宿主 + 真实 Pi SDK + 真实会话/工作区/预设/权限服务；
 *   只把 `ModelRuntime.streamSimple` 换成脚本化模型响应（无凭据、无网络、无付费）。
 * - 配置根是临时隔离目录，测完删除；默认不传自定义预设（内置预设即可），
 *   不依赖任何不存在的 preset。
 */

import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile, symlink, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ModelRuntime, createScriptedTransport, type ScriptedTurn } from '../../agent-provider-pi/test/pi-scripted-transport'
import { Profer, createRequestId } from './index'

const channels = [{
  id: 'fixture',
  name: 'offline',
  provider: 'anthropic' as const,
  apiKey: 'unused',
  baseUrl: 'http://127.0.0.1:1',
  models: [{ id: 'claude-sonnet-4-5', name: 'fixture', enabled: true }],
}]

/** 只替换模型传输；工作区、会话、Pi、工具与权限服务全部用真实装配。 */
async function withSdk(turns: ScriptedTurn[], run: (ctx: { app: Awaited<ReturnType<typeof Profer.open>>; root: string; inputs: string[] }) => Promise<void>, interactive = false) {
  const root = await mkdtemp(join(tmpdir(), 'profer-sdk-real-'))
  const transport = createScriptedTransport(turns)
  const proto = ModelRuntime.prototype as unknown as Record<string, unknown>
  const { stream, streamSimple } = proto
  const inputs: string[] = []
  proto.stream = proto.streamSimple = (...args: Parameters<typeof transport.streamSimple>) => {
    inputs.push(JSON.stringify(args[1]))
    return transport.streamSimple(...args)
  }
  try {
    const app = await Profer.open({ mode: 'local', configDir: root, channels, interactive, interactionTimeoutMs: 3000 })
    try { await run({ app, root, inputs }) } finally { await app.close() }
  } finally {
    proto.stream = stream
    proto.streamSimple = streamSimple
    transport.releasePending()
    await rm(root, { recursive: true, force: true })
  }
}

test('SDK 真实入口：建工作区与会话，两轮续接同一 session（默认预设）', async () => {
  const marker = crypto.randomUUID()
  await withSdk([
    { toolCall: { id: 'read-marker', name: 'read', arguments: { path: 'marker.txt' } } },
    { textChunks: ['FIRST'] },
    { textChunks: ['SECOND'] },
  ], async ({ app, root, inputs }) => {
    const workspace = await app.workspaces.createManaged('sdk-local')
    await writeFile(join(root, 'agent-workspaces', workspace.slug, 'marker.txt'), marker)
    // 不传 presetReference：用默认内置预设，不要求任何不存在的自定义预设。
    const session = await app.sessions.create({ workspaceId: workspace.id, title: 'sdk two rounds' })

    const peer = await Profer.open({ mode: 'local', configDir: root, channels })
    try { expect((await peer.sessions.get(session.id))?.id).toBe(session.id) } finally { await peer.close() }
    const request = { sessionId: session.id, prompt: 'Read marker.txt', requestId: createRequestId() }
    const first = await app.runs.start(request)
    const events: string[] = []
    for await (const event of first.events) events.push(event.type)
    const one = await first.result()
    expect(one.status).toBe('completed')
    expect(one.text).toBe('FIRST')
    expect(events.length).toBeGreaterThan(0)

    expect((await app.runs.start(request)).runId).toBe(first.runId)
    await Promise.all([app.close(), app.close()])
    const reopened = await Profer.open({ mode: 'local', configDir: root, channels })
    try {
      await expect(reopened.runs.start(request)).rejects.toMatchObject({ code: 'request_replayed' })
      const second = await reopened.runs.start({ sessionId: session.id, prompt: 'Recall the marker', requestId: createRequestId() })
      const two = await second.result()
      expect(two.status).toBe('completed')
      expect(two.text).toBe('SECOND')
      expect(two.sessionId).toBe(session.id)
      expect(two.runId).not.toBe(one.runId)

      // 第二轮模型输入确实带了首轮读到的内容（不是只比模拟回复）。
      expect(inputs[1]).toContain(marker)
      expect(inputs[2]).toContain(marker)
      expect((await reopened.sessions.messages(session.id)).length).toBeGreaterThan(0)
      expect((await reopened.sessions.get(session.id))?.id).toBe(session.id)
      expect((await reopened.workspaces.list()).map(w => w.id)).toContain(workspace.id)
    } finally { await reopened.close() }
  })
}, 60_000)

for (const name of ['read', 'write']) {
  test(`非交互 SDK 不批准${name === 'read' ? '跨根软链接读取' : '写文件'}`, async () => {
    const marker = crypto.randomUUID()
    await withSdk([{ toolCall: { id: 'blocked', name, arguments: name === 'read'
      ? { path: 'outside' } : { path: 'inside', content: 'modified' } } }, { textChunks: ['unexpected'] }], async ({ app, root, inputs }) => {
      const ws = await app.workspaces.createManaged('guard')
      const dir = join(root, 'agent-workspaces', ws.slug)
      await writeFile(join(root, 'private'), marker)
      await symlink(join(root, 'private'), join(dir, 'outside'))
      await writeFile(join(dir, 'inside'), marker)
      const { id } = await app.sessions.create({ workspaceId: ws.id })
      const run = await app.runs.start({ sessionId: id, requestId: createRequestId(), prompt: 'tool test' })
      expect((await run.result()).status).toBe('stopped')
      expect(inputs).toHaveLength(1)
      expect(await readFile(join(dir, 'inside'), 'utf8')).toBe(marker)
    })
  })
}
