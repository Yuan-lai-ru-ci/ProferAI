/**
 * 样例的真实隔离实测（非 mock）。
 *
 * 直接跑 `examples/programmatic/review.ts` 的公开入口流程：真实
 * 独立宿主 + 真实 Pi SDK + 真实会话/工作区/预设/权限服务，
 * 只把 `ModelRuntime.streamSimple` 换成脚本化模型响应（无凭据、无网络）。
 * 配置根是临时隔离目录（测完删除），不传自定义预设（用内置默认预设）。
 */

import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ModelRuntime, createScriptedTransport, type ScriptedTurn } from '../../agent-provider-pi/test/pi-scripted-transport'

const channels = [{
  id: 'fixture',
  name: 'offline',
  provider: 'anthropic' as const,
  apiKey: 'unused',
  baseUrl: 'http://127.0.0.1:1',
  models: [{ id: 'claude-sonnet-4-5', name: 'fixture', enabled: true }],
}]

/** 把脚本化模型传输挂到真实 ModelRuntime 上（只替换模型响应，其他保持真实）。 */
function withScriptedModel(turns: ScriptedTurn[]) {
  const transport = createScriptedTransport(turns)
  const proto = ModelRuntime.prototype as unknown as Record<string, unknown>
  const { stream, streamSimple } = proto
  proto.stream = proto.streamSimple = (...args: Parameters<typeof transport.streamSimple>) =>
    transport.streamSimple(...args)
  return {
    transport,
    restore() {
      proto.stream = stream
      proto.streamSimple = streamSimple
      transport.releasePending()
    },
  }
}

test('样例真实运行：隔离配置根 + 脚本模型，两轮完成并能读回会话历史', async () => {
  const root = await mkdtemp(join(tmpdir(), 'profer-sdk-review-'))
  // 样例自己 createManaged('review-demo') 并在其 managed 目录写 marker.txt。

  const model = withScriptedModel([
    { toolCall: { id: 'read-marker', name: 'read', arguments: { path: 'marker.txt' } } },
    { textChunks: ['READ the marker'] },
    { textChunks: ['IT WAS the marker'] },
  ])
  const originalArgv = process.argv
  const originalChannels = process.env.PROFER_CORE_CHANNELS_JSON
  try {
    // 样例在模块作用域读 argv / env：先把它们就位，再动态 import 执行。
    process.argv = [...originalArgv.slice(0, 2), '--config-dir', root]
    process.env.PROFER_CORE_CHANNELS_JSON = JSON.stringify(channels)
    const { main } = await import('../../../examples/programmatic/review.ts')
    await main()

    // 样例的两轮确实把首轮读到的内容带进了下一轮上下文（不是只比模拟回复）。
    const calls = model.transport.calls
    expect(calls.length).toBeGreaterThanOrEqual(2)
    expect(JSON.stringify(calls.at(-1)?.userTexts)).toContain('marker')
  } finally {
    process.argv = originalArgv
    if (originalChannels === undefined) delete process.env.PROFER_CORE_CHANNELS_JSON
    else process.env.PROFER_CORE_CHANNELS_JSON = originalChannels
    model.restore()
    await rm(root, { recursive: true, force: true })
  }
}, 60_000)
