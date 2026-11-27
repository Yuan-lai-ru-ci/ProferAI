import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { listCoreAutomationFeishuDestinations, projectAutomationNotificationOutbox, validateCoreAutomationNotificationTargets } from './automation-notification-host'
import { persistCoreOAuthRefresh, writeCoreOAuthChannel } from './channel-oauth'
import { createCoreChatAttachmentParser } from './chat-attachment-parser'
import type { CoreChannelConfig } from './config'

const paths: string[] = []
afterEach(() => { for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true }) })
test('Feishu directory projects only enabled secret-free destinations belonging to this Core', () => {
  const first = mkdtempSync(join(tmpdir(), 'feishu-a-')), second = mkdtempSync(join(tmpdir(), 'feishu-b-'))
  paths.push(first, second)
  writeFileSync(join(first, 'automation-notifications.json'), JSON.stringify({ version: 1, bots: [
    { id: 'first', enabled: true, appId: 'fixture-id', appSecret: 'fixture-secret', destinations: [{ chatId: 'chat', chatType: 'group', groupName: 'Team' }] },
    { id: 'disabled', enabled: false, appId: 'fixture-id', appSecret: 'fixture-secret', destinations: [{ chatId: 'chat' }] },
  ] }))
  const target = { type: 'feishu', enabled: true, trigger: 'always', botId: 'first', chatId: 'chat' }
  expect(listCoreAutomationFeishuDestinations(first)).toEqual([{ botId: 'first', chatId: 'chat', chatType: 'group', groupName: 'Team' }])
  expect(() => validateCoreAutomationNotificationTargets(first, [target])).not.toThrow()
  expect(() => validateCoreAutomationNotificationTargets(first, [{ ...target, botId: 'disabled' }])).toThrow()
  expect(() => validateCoreAutomationNotificationTargets(second, [target])).toThrow()
})

test('non-empty public notification outbox omits private automation, run and target data', () => {
  const row = { id: 'retry-me', status: 'uncertain' as const, error: 'unknown', automation: { name: 'Reminder', prompt: 'private prompt' },
    run: { summary: 'private summary' }, target: { chatId: 'private destination' } }
  expect(projectAutomationNotificationOutbox([row])).toEqual([{ id: 'retry-me', automationName: 'Reminder', status: 'uncertain', error: 'unknown' }])
})

test('Core OAuth writes only provider-specific credentials and does not return them', () => {
  let stored: CoreChannelConfig | undefined
  const port = { listChannelConfigs: () => stored ? [stored] : [],
    createChannel: (input: Omit<CoreChannelConfig, 'id'>) => (stored = { ...input, id: 'new' }),
    updateChannel: (_id: string, patch: Partial<CoreChannelConfig>) => (stored = { ...stored!, ...patch }),
  }
  const credentials = { access: 'fixture-access', refresh: 'fixture-refresh', expires: 20000 }
  const safe = writeCoreOAuthChannel(port, { provider: 'xai', channel: { name: 'Test', models: [{ id: 'fixture', name: 'Fixture', enabled: true }] }, credentials })
  expect(stored?.xaiOAuthCredentials).toEqual(credentials)
  expect(safe).not.toHaveProperty('xaiOAuthCredentials')
  expect(() => writeCoreOAuthChannel(port, { provider: 'openai-codex', channelId: 'new', credentials })).toThrow()
  writeCoreOAuthChannel(port, { provider: 'xai', channelId: 'new', credentials: { ...credentials, access: 'updated' } })
  expect(stored?.xaiOAuthCredentials?.access).toBe('updated')
})

test('RTF parsing reads through the authorized attachment port', async () => {
  const parser = createCoreChatAttachmentParser({ readBase64(path) {
    if (path !== 'fixture.rtf') throw new Error('not owned')
    return Buffer.from(String.raw`{\rtf1 First\par second}`).toString('base64')
  } })
  expect(await parser('fixture.rtf')).toBe('First\nsecond')
  await expect(parser('/private/file.rtf')).rejects.toThrow('not owned')
})

test('Core OAuth refresh preserves a newer browser reauthorization', () => {
  const initial = { access: 'initial-fixture', refresh: 'refresh-fixture', expires: 20000 }
  let stored: CoreChannelConfig = { id: 'channel-a', name: 'Fixture', provider: 'xai', apiKey: '', credentialMode: 'oauth', xaiOAuthCredentials: initial }
  const port = { listChannelConfigs: () => [stored], updateChannel: (_id: string, patch: Partial<CoreChannelConfig>) => (stored = { ...stored, ...patch }) }
  const rotated = { ...initial, refresh: 'rotated-fixture' }
  expect(persistCoreOAuthRefresh(port, 'channel-a', 'xai', initial, rotated)).toBe(true)
  const reauthorized = { ...initial, refresh: 'reauth-fixture' }
  stored = { ...stored, xaiOAuthCredentials: reauthorized }
  expect(persistCoreOAuthRefresh(port, 'channel-a', 'xai', rotated, initial)).toBe(false)
  expect(stored.xaiOAuthCredentials).toEqual(reauthorized)
  expect(persistCoreOAuthRefresh(port, 'channel-a', 'openai-codex', reauthorized, initial)).toBe(false)
})
