import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Profer, { Profer as named } from '@profer/sdk'
import { openTerminal, Profer as embedded } from '@profer/sdk/embedded'
import { readChannelStore } from '@profer/session-store/channel-store'
import manifest from '../package.json'

test('默认导出和子路径使用同一独立实现，SDK 不依赖守护进程包', () => {
  expect(Profer).toBe(named)
  expect(named).toBe(embedded)
  expect(manifest.dependencies).not.toHaveProperty('@profer/core-daemon')
})

test('终端渠道轮换保留模型和地址，不向列表暴露密钥，关闭后新值持久化', async () => {
  const configDir = await mkdtemp(join(tmpdir(), 'sdk-channel-'))
  const baseUrl = 'http://127.0.0.1:1'
  const models = [{ id: 'fixture', name: 'fixture', enabled: true }]
  try {
    const host = await openTerminal({ configDir })
    try {
      const id = await host.channels.add({ provider: 'deepseek', baseUrl, models, name: 'test', apiKey: 'old-value', enabled: true })
      await expect(host.channels.rotate(id, '  ')).rejects.toThrow()
      await expect(host.channels.rotate('absent', 'another')).rejects.toThrow()
      expect(readChannelStore(configDir)).toMatchObject([{ id, apiKey: 'old-value' }])
      await host.channels.rotate(id, 'new-value')
      const list = await host.channels.list()
      expect(list[0]).toMatchObject({ id, baseUrl, models })
      expect(list[0]).not.toHaveProperty('apiKey')
    } finally { await host.close() }
    expect(readChannelStore(configDir)).toMatchObject([{ baseUrl, models, apiKey: 'new-value' }])
  } finally { await rm(configDir, { recursive: true, force: true }) }
})


test('新会话使用可用偏好，显式单参不拼接偏好，旧会话保持原模型', async () => {
  const configDir = await mkdtemp(join(tmpdir(), 'sdk-preferred-'))
  const base = { provider: 'deepseek' as const, apiKey: 'unused', name: '同名渠道' }
  const flash = { channelId: 'second', modelId: 'flash' }
  const first = { channelId: 'first', modelId: 'chat' }
  let pref = flash
  try {
    const app = await Profer.open({ mode: 'local', configDir, preferredModel: () => pref, channels: [
      { ...base, id: 'first', models: [{ id: 'chat', name: 'Chat', enabled: true }] },
      { ...base, id: 'second', models: [{ id: 'flash', name: 'Flash', enabled: true }, { id: 'off', name: 'Off', enabled: false }] },
      { ...base, id: 'manual' },
      { ...base, id: 'disabled', enabled: false, models: [{ id: 'flash', name: 'Flash', enabled: true }] },
    ] })
    try {
      const { id: workspaceId } = await app.workspaces.createManaged('fixture')
      const create = (input: { channelId?: string; modelId?: string } = {}) => app.sessions.create({ workspaceId, ...input })
      const saved = await create()
      expect(saved).toMatchObject(flash)
      expect(await create({ channelId: 'first' })).toMatchObject(first)
      expect(await create({ modelId: 'chat' })).toMatchObject(first)
      await expect(create({ channelId: 'missing' })).rejects.toThrow()
      await expect(create({ channelId: 'second', modelId: 'off' })).rejects.toThrow()
      expect(await create({ modelId: 'custom' })).toMatchObject({ channelId: 'manual', modelId: 'custom' })
      for (const stale of [{ ...flash, modelId: 'off' }, { ...flash, channelId: 'disabled' }, { ...flash, channelId: 'manual' }]) {
        pref = stale
        expect(await create()).toMatchObject(first)
      }
      expect(await app.sessions.get(saved.id)).toMatchObject(flash)
    } finally { await app.close() }
  } finally { await rm(configDir, { recursive: true, force: true }) }
})

test('未配置目录允许明确指定模型，拒绝已禁用渠道，旧内核字段不影响资格', async () => {
  const configDir = await mkdtemp(join(tmpdir(), 'sdk-select-'))
  const base = { provider: 'anthropic' as const, apiKey: 'unused', name: 'fixture' }
  try {
    const app = await Profer.open({ mode: 'local', configDir, channels: [
      { ...base, id: 'restricted', enabled: false, models: [{ id: 'test', name: 'test', enabled: true }] },
      { ...base, id: 'manual', agentRuntimes: ['claude'] },
    ] })
    try {
      const { id: workspaceId } = await app.workspaces.createManaged('fixture')
      await expect(app.sessions.create({ workspaceId, channelId: 'restricted' })).rejects.toThrow()
      expect(await app.sessions.create({ workspaceId, channelId: 'manual', modelId: 'test' })).toMatchObject({ modelId: 'test' })
    } finally { await app.close() }
  } finally { await rm(configDir, { recursive: true, force: true }) }
})

test('独立 ACP 实例显式复用渠道而不从渠道目录读取或创建会话', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sdk-channel-root-'))
  const configDir = join(root, 'editor'), channelDir = join(root, 'tui')
  try {
    const tui = await openTerminal({ configDir: channelDir })
    const model = { id: 'chosen', name: 'Chosen', enabled: true }
    const channelId = await tui.channels.add({ provider: 'deepseek', name: 'shared', baseUrl: 'http://127.0.0.1:1', enabled: true, apiKey: 'fixture', models: [model] })
    const desk = await tui.workspaces.resolveDirectory()
    const other = await tui.sessions.create({ workspaceId: desk.id })
    await tui.close()
    const app = await Profer.open({ mode: 'local', configDir, channelDir })
    try {
      const ws = await app.workspaces.resolveDirectory()
      expect(await app.sessions.get(other.id)).toBeUndefined()
      expect(await app.sessions.create({ workspaceId: ws.id })).toMatchObject({ channelId, modelId: model.id })
      expect(readChannelStore(configDir)).toEqual([])
    } finally { await app.close() }
  } finally { await rm(root, { recursive: true, force: true }) }
})
