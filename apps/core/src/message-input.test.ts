import { describe, expect, test } from 'bun:test'
import { WORK_CONTRACT_KEYS } from '@profer/shared'
import { normalizeMessageIdentity, parseCoreMessageOptions } from './message-input'
import { createRuntimeQuery } from './runtime'

const credential = { apiKey: 'test-only-key', provider: 'anthropic' as const, forceBearerAuth: false }

describe('Core 单轮请求白名单', () => {
  test('仅分离了命令标识的 WS 才接收业务 requestId，保留旧回包关联和原本 uuid', () => {
    const old = { requestId: 'request', uuid: 'original' }
    expect(normalizeMessageIdentity(old, 'ws', 's')).toEqual(old)
    expect(normalizeMessageIdentity({ requestId: 'request' }, 'ws', 's')).not.toHaveProperty('uuid')
    expect(normalizeMessageIdentity({ requestId: 'turn', _cmdId: 'command' }, 'ws', 's').uuid).toBe('turn')
    expect(normalizeMessageIdentity({ requestId: 'turn' }, 'http', 's').uuid).toBe('turn')
    expect(() => normalizeMessageIdentity({ requestId: 'turn', context: userContext }, 'http', 's')).toThrow('trigger disagree')
    expect(() => normalizeMessageIdentity(old, 'http', 's')).toThrow('disagree')
    expect(() => normalizeMessageIdentity({ ...old, _cmdId: 'command' }, 'ws', 's')).toThrow('disagree')
    expect(() => normalizeMessageIdentity({ requestId: ' ' }, 'http', 's')).toThrow('invalid')
  })

  test('拒绝匿名凭据/作者声明，允许兼容的 prompt-only 请求', () => {
    expect(parseCoreMessageOptions({ prompt: 'hello' }, false)).toEqual({})
    expect(() => parseCoreMessageOptions({ credentials: credential }, false)).toThrow('authenticated_host_required')
    expect(() => parseCoreMessageOptions({ context: {} }, false)).toThrow('authenticated_host_required')
  })

  test('只接收白名单字段，拒绝无渠道凭据、无效 provider 与畸形 OAuth/身份，不回显敏感值', () => {
    expect(parseCoreMessageOptions({ channelId: 'new', credentials: credential, providerInput: { unsafe: true }, prepared: { tools: ['unsafe'] } }, true)).toEqual({
      channelId: 'new', credentials: { ...credential, baseUrl: undefined },
    })
    expect(() => parseCoreMessageOptions({ credentials: credential }, true)).toThrow('channel_required')
    expect(() => parseCoreMessageOptions({ channelId: 'new', credentials: { ...credential, provider: 'invalid-test-secret' } }, true)).toThrow('invalid credential provider')
    expect(() => parseCoreMessageOptions({ channelId: 'new', credentials: { ...credential, xaiOAuthCredentials: {} } }, true)).toThrow('invalid OAuth credentials')
    expect(() => parseCoreMessageOptions({ context: { trigger: { schemaVersion: 1, id: 't', createdAt: 1, kind: 'user_message', actor: { type: 'forged' } } } }, true)).toThrow('invalid message option type')
  })

  test('本轮覆盖历史渠道/模型，未声明来源的外部输入不能冒充当前用户', () => {
    const session = { id: 's', title: 'old', createdAt: 1, updatedAt: 1, agentRuntime: 'pi' as const, channelId: 'removed', modelId: 'old' }
    const input = parseCoreMessageOptions({ channelId: 'new', modelId: 'new-model', uuid: 'message-1', rawUserMessage: 'display', credentials: credential }, true)
    const query = createRuntimeQuery(session, 'prompt', undefined, input)
    expect(query).toMatchObject({ channelId: 'new', modelId: 'new-model', prepared: { credentials: credential }, persistedUserMessage: { uuid: 'message-1', message: { content: [{ type: 'text', text: 'display' }] } } })
    expect(query.context?.trigger.actor).toEqual({ type: 'external' })
    expect(query.context?.trigger.id).toBe('message:s:message-1')
  })
})
const userContext = { trigger: { schemaVersion: 1 as const, id: 'fixture-trigger', kind: 'user_message' as const, actor: { type: 'user' as const }, createdAt: 1 } }
  test('七项策略严格校验，限制只接受人工用户来源', () => {
    for (const key of ['skipSkillsOnce', 'skipUserMcpOnce', ...WORK_CONTRACT_KEYS]) {
      expect(parseCoreMessageOptions({ [key]: true, context: userContext }, true)).toHaveProperty(key, true)
      expect(() => parseCoreMessageOptions({ [key]: false, context: userContext }, true)).toThrow('invalid turn policy')
      expect(() => parseCoreMessageOptions({ [key]: true }, true)).toThrow('turn policy requires user message')
      expect(() => parseCoreMessageOptions({ [key]: true, context: { ...userContext, trigger: { ...userContext.trigger, kind: 'automation' } } }, true)).toThrow('turn policy requires user message')
    }
  })

describe('Core 单轮请求的显式引擎字段', () => {
  test('显式 Pi 兼容旧端并原样保留；旧引擎/未知值在任何选项处理前拒绝', () => {
    expect(parseCoreMessageOptions({ prompt: 'hello', runtime: 'pi' }, false)).toEqual({ runtime: 'pi' })
    for (const runtime of ['claude', 'unknown', null, '', 42, {}]) {
      expect(() => parseCoreMessageOptions({ prompt: 'hello', runtime }, false)).toThrow('不支持指定的执行引擎')
      // 即便同时带匿名凭据等其它非法内容，引擎拒绝也先于副作用 / 其它字段处理。
      expect(() => parseCoreMessageOptions({ credentials: credential, runtime }, false)).toThrow('不支持指定的执行引擎')
    }
  })
})
