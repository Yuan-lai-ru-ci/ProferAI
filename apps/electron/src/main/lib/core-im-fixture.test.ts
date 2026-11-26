import { expect, test } from 'bun:test'
import { executeCoreIMCommand } from './core-im-commands'
import { runBoundCoreIMMessage, type CoreIMRunClient } from './core-im-run'
import type { CoreAgentEvent, CoreClient } from './core-client'
import type { BridgeChatBinding } from './bridge-command-handler'

test('bot projects Core catalogs and retains the selected Core session and model', async () => {
  let session = { id: 'session-a', title: 'Core session', workspaceId: 'ws-a', channelId: 'ch-a', modelId: 'old', agentRuntime: 'pi', revision: 4 }
  const client: Parameters<typeof executeCoreIMCommand>[0] = {
    listSessions: async () => [session, { ...session, id: 'draft', draft: true }],
    listWorkspaces: async () => [{ id: 'ws-a', name: 'Core workspace', slug: 'core' } as Awaited<ReturnType<CoreClient['listWorkspaces']>>[number]],
    listChannels: async () => [{ id: 'ch-a', name: 'Core channel', provider: 'xai', agentRuntimes: ['pi'], models: [{ id: 'new', name: 'New model', enabled: true }] }],
    getSessionDetail: async id => { expect(id).toBe(session.id); return { active: false, session } },
    searchFiles: async id => { expect(id).toBe(session.id); return { entries: [], total: 1, sessionEntries: [{ name: 'owned.md', path: 'owned.md', type: 'file', source: 'session' }], workspaceEntries: [] } },
    updateSessionMeta: async (id, patch) => { expect(id).toBe(session.id); expect(patch.expectedRevision).toBe(4); session = { ...session, modelId: patch.modelId!, revision: 5 }; return session },
  }
  let binding: BridgeChatBinding | undefined
  let core = 'owning-core', workspace = ''
  const ports: Parameters<typeof executeCoreIMCommand>[4] = {
    async assertCore(expected) { if (expected && expected !== core) throw new Error('owner switched'); return core },
    bind(meta, coreId) { binding = { chatId: 'bot-room', sessionId: meta.id, workspaceId: meta.workspaceId!, channelId: meta.channelId!, modelId: meta.modelId, coreId } },
    switchWorkspace(id) { workspace = id },
  }
  const bot = (command: string, arg = '') => executeCoreIMCommand(client, command, arg, binding, ports)
  expect(await bot('/list')).toBe('1. Core session [session-]')
  await bot('/switch', '1')
  expect(binding?.coreId).toBe('owning-core')
  expect(await bot('/model', '1 1')).toContain('New model')
  expect(binding?.modelId).toBe('new')
  expect(await bot('/now')).toContain('owned.md')
  await bot('/workspace', 'core')
  expect(workspace).toBe('ws-a')
  core = 'other-core'
  await expect(bot('/now')).rejects.toThrow('owner switched')
})

test('bot ignores other sessions, provider results and foreign runs; one terminal wins', async () => {
  let observer: ((frame: CoreAgentEvent) => void) | undefined
  const ids: (string | undefined)[] = [], projected: string[] = []
  const client: CoreIMRunClient = {
    identity: async () => ({ coreId: 'owner', protocolVersion: 1, version: 'fixture', capabilities: [] }),
    connect: async () => {},
    addEventListener(listener) { observer = listener; return () => { observer = undefined } },
    async sendMessage(sessionId, _prompt, options, current) {
      current?.()
      const triggerId = options!.context!.trigger.id
      const event = (type: string, runId: string, trigger = triggerId) => ({ kind: 'profer_event', event: { type, runId, triggerId: trigger, outcomeStatus: 'completed' } })
      const frame = (payload: unknown, id = sessionId) => observer?.({ kind: 'agent_event', sessionId: id, payload })
      const msg = (type: string, runId: string) => ({ kind: 'sdk_message', message: { type }, runId })
      frame(event('runtime_started', 'foreign'), 'wrong-session')
      frame(event('runtime_started', 'mine'))
      frame(event('runtime_started', 'conflicting-run'))
      frame(msg('assistant', 'foreign'))
      frame(msg('assistant', 'mine'))
      frame(msg('result', 'mine'))
      frame(event('run_completed', 'mine', 'wrong-trigger'))
      frame(event('run_completed', 'foreign'))
      expect(projected).toEqual(['assistant'])
      frame(event('run_completed', 'mine'))
      frame(event('run_completed', 'mine'))
      return { accepted: true, sessionId }
    },
  }
  await runBoundCoreIMMessage(client, { sessionId: 'session', prompt: 'fixture', rawUserMessage: 'fixture', source: 'feishu', expectedCoreId: 'owner', onPayload(p) { if (p.kind === 'sdk_message') projected.push(p.message.type) } }, () => true, id => ids.push(id))
  expect(projected).toEqual(['assistant', 'result'])
  expect(ids).toEqual(['mine', undefined])
  expect(observer).toBeUndefined()
})
