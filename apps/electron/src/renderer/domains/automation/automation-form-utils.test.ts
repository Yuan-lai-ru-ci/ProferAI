import { describe, expect, test } from 'bun:test'
import type { FeishuChatBinding } from '@profer/shared'
import { createEmptyDraft, type AutomationDraft } from './automation-draft'
import {
  applyExecutionDefaults,
  canPersistDraft,
  createFeishuTarget,
  draftToCreateInput,
  draftToUpdateInput,
  formatFeishuBinding,
  getDraftSignature,
  getFeishuBindingValue,
  getFeishuTarget,
  isReadyToRun,
  listMissingFields,
} from './automation-form-utils'

const binding: FeishuChatBinding = {
  botId: 'bot-123456789',
  chatId: 'chat-1',
  userId: 'user-1',
  sessionId: 'session-1',
  workspaceId: 'workspace-1',
  channelId: 'channel-1',
  chatType: 'group',
  groupName: '研发群',
  createdAt: 1,
}

function completeDraft(): AutomationDraft {
  return {
    ...createEmptyDraft(),
    id: 'automation-1',
    name: '  每日检查  ',
    prompt: '  检查 issue  ',
    channelId: 'channel-1',
    modelId: 'model-1',
    workspaceId: 'workspace-1',
    notificationTargets: [createFeishuTarget(binding)],
    sourceSessionId: 'source-1',
    boundSessionId: 'bound-1',
    bindToSession: true,
    active: true,
  }
}

test('新建时模型与会话策略独立继承，异步更新不覆盖用户选择、既有任务或绑定', () => {
  const prefs = { automationModel: { channelId: 'a', modelId: 'm' }, automationSession: 'reuse' } as const
  const draft = createEmptyDraft()
  expect(applyExecutionDefaults(draft, prefs)).toMatchObject({ ...prefs.automationModel, modelPolicy: 'workspace', sessionMode: 'reuse' })
  const fixed = { ...draft, channelId: 'b', modelId: 'n', modelPolicy: 'fixed' as const }
  expect(applyExecutionDefaults(fixed, prefs)).toMatchObject({ channelId: 'b', modelId: 'n', sessionMode: 'reuse' })
  const manual = { ...draft, sessionMode: 'fresh' as const, sessionModeSelected: true }
  expect(applyExecutionDefaults(manual, prefs)).toMatchObject({ ...prefs.automationModel, sessionMode: 'fresh' })
  expect(draftToCreateInput(manual)).not.toHaveProperty('sessionModeSelected')
  const existing = { ...fixed, id: 'saved' }
  expect(applyExecutionDefaults(existing, prefs)).toBe(existing)
  const bound = completeDraft()
  expect(applyExecutionDefaults(bound, prefs)).toBe(bound)
})

test('草稿保存与运行判定只要求名称、描述、模型和工作区', () => {
  const draft = createEmptyDraft()
  expect(canPersistDraft(draft)).toBe(false)
  expect(listMissingFields(draft)).toEqual(['任务名称', '任务描述', '模型', '工作区'])
  expect(isReadyToRun({ ...draft, name: '任务', prompt: '执行', channelId: 'channel', workspaceId: 'workspace' })).toBe(true)
})

test('缺失字段按表单提示顺序返回且 trim 后判定', () => {
  const draft = { ...createEmptyDraft(), name: ' 任务 ', prompt: ' ', channelId: '', workspaceId: undefined }
  expect(listMissingFields(draft)).toEqual(['任务描述', '模型', '工作区'])
})

test('创建和更新 payload 保留字段并 trim 文本', () => {
  const draft = completeDraft()
  expect(draftToCreateInput(draft)).toMatchObject({
    name: '每日检查', prompt: '检查 issue', channelId: 'channel-1', workspaceId: 'workspace-1',
    sourceSessionId: 'source-1', active: true,
    boundSessionId: 'bound-1',
  })
  expect(draftToCreateInput(draft)).not.toHaveProperty('id')
  expect(draftToUpdateInput(draft)).toMatchObject({ id: 'automation-1', name: '每日检查', prompt: '检查 issue', boundSessionId: 'bound-1' })
})

test('指定绑定未选择目标时不能运行，且会提示补全目标会话', () => {
  const draft = {
    ...createEmptyDraft(), name: '任务', prompt: '执行', channelId: 'channel', workspaceId: 'workspace',
    bindToSession: true,
  }
  expect(isReadyToRun(draft)).toBe(false)
  expect(listMissingFields(draft)).toContain('目标会话')
})

test('boundSessionId 随绑定开关保存或清除，且开关变化进入 signature', () => {
  const draft = { ...completeDraft(), bindToSession: true, boundSessionId: 'bound-1' }
  expect(draftToCreateInput(draft).boundSessionId).toBe('bound-1')
  expect(draftToUpdateInput({ ...draft, bindToSession: false }).boundSessionId).toBe('')
  expect(getDraftSignature({ ...draft, bindToSession: false })).not.toBe(getDraftSignature(draft))
})

test('signature 忽略名称和描述两端空格，但保留配置变化', () => {
  const first = completeDraft()
  const second = { ...first, name: '每日检查', prompt: '检查 issue' }
  expect(getDraftSignature(first)).toBe(getDraftSignature(second))
  expect(getDraftSignature({ ...first, active: false })).not.toBe(getDraftSignature(first))
})

test('飞书目标按类型读取，创建目标默认启用且通知全部结果', () => {
  const target = createFeishuTarget(binding)
  expect(target).toEqual({ type: 'feishu', enabled: true, trigger: 'always', botId: 'bot-123456789', chatId: 'chat-1' })
  expect(getFeishuTarget([target])).toEqual(target)
  expect(getFeishuTarget([{ type: 'feishu', enabled: false, trigger: 'error', botId: 'other', chatId: 'other' }])).toBeDefined()
  expect(getFeishuTarget(undefined)).toBeUndefined()
  expect(getFeishuBindingValue(binding)).toBe('bot-123456789::chat-1')
  expect(formatFeishuBinding(binding)).toBe('研发群 · bot-1234')
})

test('飞书单聊没有群名时使用稳定显示文案', () => {
  expect(formatFeishuBinding({ ...binding, chatType: 'p2p', groupName: undefined })).toBe('飞书单聊 · bot-1234')
})

test('关联 Todo 不自动落盘，明确确认后才允许创建一次性计划', async () => {
  const { createEmptyDraft } = await import('./automation-draft')
  const { canAutoSave, canPersistDraft, requiresConfirmation, draftToCreateInput } = await import('./automation-form-utils')
  const draft = { ...createEmptyDraft(), name: '关联任务', prompt: '复查', workspaceId: 'project', channelId: 'channel', modelId: 'model',
    scheduledAt: Date.now() + 60_000, scheduleType: 'once' as const, linkedTodoId: 'todo', sessionMode: 'fresh' as const }
  expect(canPersistDraft(draft)).toBe(true)
  expect(canAutoSave(draft)).toBe(false)
  expect(requiresConfirmation(draft)).toBe(true)
  expect(draftToCreateInput(draft)).toMatchObject({ linkedTodoId: 'todo', scheduledAt: draft.scheduledAt, sessionMode: 'fresh' })
})
