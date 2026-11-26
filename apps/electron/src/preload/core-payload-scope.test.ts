import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { AGENT_IPC_CHANNELS, CHAT_IPC_CHANNELS } from '@profer/shared'
import { CORE_DOMAIN_CHANNELS } from '../lib/core-domain-channels'
import { CORE_PAYLOAD_CHANNELS } from '../lib/core-payload-channels'
import { CORE_MAINTENANCE_CHANNELS } from '../lib/core-maintenance-channels'

interface Snapshot { currentId: string; generation: number }
function fixture(list: () => Promise<Snapshot>, result: () => Promise<unknown> = async () => 'ok') {
  const source = readFileSync(new URL('./index.ts', import.meta.url), 'utf8')
  const helper = source.slice(source.indexOf('let resourceTarget:'), source.indexOf('\nimport type { CustomNotificationSound'))
  const methods = ['getAgentSessionSDKMessages', 'resolveAgentSessionMessagePayload'].map(name => {
    const start = source.lastIndexOf(`  ${name}: (`), end = source.indexOf('\n  },', start)
    if (start < 0 || end < start) throw new Error(`未找到真实payload preload ${name}`)
    return source.slice(start, end + 5)
  }).join('\n')
  let listener: ((_event: unknown, snapshot: Snapshot) => void) | undefined
  const calls: Array<{ channel: string; args: unknown[] }> = []
  const deps = {
    ipcRenderer: {
      on: (_channel: string, fn: typeof listener) => { listener = fn },
      invoke: async (channel: string, ...args: unknown[]) => {
        if (channel === 'target:list') return list()
        calls.push({ channel, args }); return result()
      },
    },
    CORE_TARGET_IPC_CHANNELS: { LIST: 'target:list' }, AGENT_IPC_CHANNELS,
    CORE_RESOURCE_OPERATIONS: {}, CORE_CHAT_CHANNELS: new Set(), CORE_MAINTENANCE_CHANNELS, CORE_PAYLOAD_CHANNELS,
    CHAT_IPC_CHANNELS, CORE_DOMAIN_CHANNELS,
  }
  const script = new Bun.Transpiler({ loader: 'ts' }).transformSync(`${helper}\nconst api = {${methods}}`)
  const api = new Function(...Object.keys(deps), `${script}; return api`)(...Object.values(deps)) as Record<string, (...args: unknown[]) => Promise<unknown>>
  return { calls, api, changed: (snapshot: Snapshot) => listener?.({}, snapshot) }
}

test('真实payload preload两方法捕获scope，no-options去undefined但不冒充page', async () => {
  const f = fixture(async () => ({ currentId: 'remote-a', generation: 3 }))
  const opts = { tail: 2, before: 4 }, input = { messageUuid: 'm', expectedRevision: 'a'.repeat(64) }
  await f.api.getAgentSessionSDKMessages!('s')
  await f.api.getAgentSessionSDKMessages!('s', opts)
  await f.api.resolveAgentSessionMessagePayload!('s', input)
  const envelope = { __proferCoreResourceScope: { targetId: 'remote-a', generation: 3 } }
  expect(f.calls).toEqual([
    { channel: AGENT_IPC_CHANNELS.GET_SDK_MESSAGES, args: ['s', envelope] },
    { channel: AGENT_IPC_CHANNELS.GET_SDK_MESSAGES, args: ['s', opts, envelope] },
    { channel: AGENT_IPC_CHANNELS.RESOLVE_MESSAGE_PAYLOAD, args: ['s', input, envelope] },
  ])
})

test('payload preload首次LIST迟到不重路由、不invoke；旧响应在generation变后拒绝', async () => {
  let ready!: (snapshot: Snapshot) => void
  const f = fixture(() => new Promise(resolve => { ready = resolve }))
  const pending = f.api.getAgentSessionSDKMessages!('s', { tail: 2 })
  f.changed({ currentId: 'local', generation: 4 })
  ready({ currentId: 'remote-old', generation: 3 })
  await expect(pending).rejects.toThrow('Core')
  expect(f.calls).toEqual([])
  let done!: (value: unknown) => void
  const g = fixture(async () => ({ currentId: 'remote-old', generation: 3 }), () => new Promise(resolve => { done = resolve }))
  g.changed({ currentId: 'remote-old', generation: 3 })
  const late = g.api.resolveAgentSessionMessagePayload!('s', { messageUuid: 'm', expectedRevision: 'a'.repeat(64) })
  g.changed({ currentId: 'local', generation: 4 }); done('late')
  await expect(late).rejects.toThrow('Core')
  expect(g.calls).toHaveLength(1)
  expect(g.calls[0]?.args.at(-1)).toEqual({ __proferCoreResourceScope: { targetId: 'remote-old', generation: 3 } })
})
