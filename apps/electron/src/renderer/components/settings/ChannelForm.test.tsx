import { afterEach, describe, expect, mock, test } from 'bun:test'
import * as React from 'react'
import * as jsxRuntime from 'react/jsx-runtime'
import * as jsxDevRuntime from 'react/jsx-dev-runtime'
import { createStore } from 'jotai/vanilla'
import { Provider } from 'jotai'
import type { Channel, ChannelCreateInput, ChannelUpdateInput, FetchModelsResult } from '@profer/shared'
import { channelFormControllerAtom, channelFormDirtyAtom } from '../../atoms/settings-tab'
import { createReactTestHost, recordJsxElement, setElectronApi } from './ChannelFormTestHost'

mock.module('../../lib/model-logo', () => ({ getProviderLogo: () => '' }))

/**
 * 真实 React 渲染宿主：ChannelForm 使用真实 Jotai hooks，旧的假 dispatcher 无法运行。
 * 这里把 JSX 运行时包一层，记录每次渲染产生的 React 元素，测试继续按元素 props 断言。
 */
type JsxLike = (...args: unknown[]) => unknown
function recordingJsx(original: JsxLike): JsxLike {
  const wrapped: JsxLike = (...args) => {
    const element = original(...args)
    recordJsxElement(element)
    return element
  }
  return wrapped
}
mock.module('react/jsx-runtime', () => ({
  ...jsxRuntime,
  jsx: recordingJsx(jsxRuntime.jsx as unknown as JsxLike),
  jsxs: recordingJsx(jsxRuntime.jsxs as unknown as JsxLike),
}))
mock.module('react/jsx-dev-runtime', () => ({
  ...jsxDevRuntime,
  jsxDEV: recordingJsx(jsxDevRuntime.jsxDEV as unknown as JsxLike),
}))

type MockProps = Record<string, unknown> & { children?: React.ReactNode }
const withoutProps = (props: Record<string, unknown>, omitted: readonly string[]): Record<string, unknown> => {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(props)) {
    if (!omitted.includes(key)) result[key] = value
  }
  return result
}
/** 用 DOM 桩替换 Shadcn/Radix 原语；测试只关心元素 props，不关心视觉实现。 */
const domComponent = (tag: string, omitted: readonly string[] = []) =>
  function MockDomComponent({ children, ...props }: MockProps): React.ReactElement {
    return React.createElement(tag, withoutProps(props, omitted), children)
  }
const PassThrough = ({ children }: MockProps): React.ReactNode => children
mock.module('@profer/ui/primitives/button', () => ({ Button: domComponent('button', ['variant', 'size', 'asChild']) }))
mock.module('@profer/ui/primitives/input', () => ({ Input: domComponent('input') }))
mock.module('@profer/ui/primitives/separator', () => ({ Separator: domComponent('div') }))
mock.module('@/components/ai-elements/scroll-region', () => ({ ScrollRegion: domComponent('div') }))
mock.module('@profer/ui/primitives/collapsible', () => ({
  Collapsible: PassThrough,
  CollapsibleTrigger: PassThrough,
  CollapsibleContent: PassThrough,
}))
mock.module('@profer/ui/primitives/alert-dialog', () => ({
  AlertDialog: PassThrough,
  AlertDialogContent: domComponent('div'),
  AlertDialogHeader: domComponent('div'),
  AlertDialogTitle: domComponent('div'),
  AlertDialogDescription: domComponent('div'),
  AlertDialogFooter: domComponent('div'),
  AlertDialogAction: domComponent('button'),
  AlertDialogCancel: domComponent('button'),
}))
mock.module('@profer/ui/primitives/switch', () => ({
  Switch: ({ checked, onCheckedChange, ...props }: MockProps) => React.createElement('button', {
    ...withoutProps(props, ['checked', 'onCheckedChange']),
    role: 'switch',
    'aria-checked': Boolean(checked),
    onClick: () => (onCheckedChange as ((value: boolean) => void) | undefined)?.(!checked),
  }),
}))
const SelectValueContext = React.createContext<string | undefined>(undefined)
mock.module('@profer/ui/primitives/select', () => ({
  Select: ({ value, children }: MockProps) => React.createElement(SelectValueContext.Provider, { value: value as string | undefined }, children),
  SelectTrigger: domComponent('div'),
  SelectValue: ({ children, placeholder }: MockProps) => React.createElement(
    'span',
    null,
    (children as React.ReactNode) ?? (placeholder as React.ReactNode),
  ),
  SelectContent: domComponent('div'),
  SelectItem: domComponent('div'),
}))
mock.module('sonner', () => ({ Toaster: () => null, toast: { error() {}, success() {}, warning() {}, info() {} } }))

const store = createStore()
const { ChannelForm } = await import('./ChannelForm')

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

const fixture: Channel = {
  id: 'fixture-channel', name: 'Fixture', provider: 'openai', baseUrl: 'https://fixture.invalid/v1',
  apiKey: 'encrypted-fixture', enabled: true, agentRuntimes: ['pi'],
  models: [{ id: 'fixture-model', name: 'Fixture model', enabled: true, source: 'manual' }],
  createdAt: 1, updatedAt: 1,
}

function mount(channel: Channel | null = fixture, overrides: Record<string, unknown> = {}) {
  const updates: ChannelUpdateInput[] = []
  const creates: ChannelCreateInput[] = []
  const saved: Channel[] = []
  const api = {
    decryptApiKey: async () => 'fixture-key',
    updateChannel: async (_id: string, patch: ChannelUpdateInput) => { updates.push(patch); return { ...fixture, ...patch } },
    createChannel: async (input: ChannelCreateInput) => { creates.push(input); return { ...fixture, ...input } },
    fetchModels: async () => ({ success: true, message: 'fixture-discovery', models: [] }),
    testChannelDirect: async () => ({ success: true, message: 'fixture-test' }),
    cancelChannelRequest: async () => {},
    listCodexModels: async () => [{ id: 'gpt-6-astra', name: 'Fixture Astra', enabled: false, source: 'fetched' }],
    loginCodexOAuth: async () => ({ ...fixture, provider: 'openai-codex' }),
    cancelCodexOAuthLogin: async () => {},
    ...overrides,
  }
  setElectronApi(api)
  const host = createReactTestHost()
  // 每次 render 都创建新的根元素：React 对同一个元素引用会跳过子组件重渲染，
  // 而原隔离宿主每次都会重新执行组件，这里保持相同语义。
  const renderElement = () => React.createElement(
    Provider,
    { store },
    React.createElement(ChannelForm, {
      channel,
      onSaved: (next?: Channel) => { if (next) saved.push(next); else saved.push(fixture) },
      onCancel: () => {},
    }),
  )
  const render = () => { host.render(renderElement()) }
  const elements = (): React.ReactElement<Record<string, unknown>>[] => host.elements()
  const field = (label: string) => elements().find((item) => item.props.label === label)!.props
  const click = (label: string) => {
    const element = elements().find((item) => item.props['aria-label'] === label)
    return (element!.props.onClick as () => Promise<void>)()
  }
  render()
  return { render, elements, field, click, updates, creates, saved, dispose() { host.unmount() } }
}

const mounted: Array<ReturnType<typeof mount>> = []
const setup = (...args: Parameters<typeof mount>) => { const result = mount(...args); mounted.push(result); return result }
const tick = async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve() }
afterEach(() => { mounted.splice(0).forEach((form) => form.dispose()); store.set(channelFormDirtyAtom, false); store.set(channelFormControllerAtom, null) })

describe('ChannelForm 真实事件与退出控制器接线（隔离 hook 宿主）', () => {
  function newCodexForm(overrides: Record<string, unknown> = {}) {
    const form = setup(null, overrides)
    ;(form.field('供应商类型').onValueChange as (value: string) => void)('openai-codex')
    form.render()
    return form
  }
  function selectAstra(form: ReturnType<typeof mount>) {
    const row = form.elements().find((element) => element.key === 'gpt-6-astra' && typeof element.props.onClick === 'function')!
    ;(row.props.onClick as () => void)()
    form.render()
  }
  function button(form: ReturnType<typeof mount>, label: string) {
    return form.elements().find((element) => typeof element.props.onClick === 'function' && JSON.stringify(element.props.children)?.includes(label))!
  }

  test('F22：旧 claude 专属渠道不再自动获得资格，不显示旧双模式，也不再请求 runtime=claude', async () => {
    const requests: unknown[] = []
    const tests: unknown[] = []
    const channel: Channel = {
      ...fixture,
      provider: 'custom',
      baseUrl: '',
      agentBaseUrl: 'https://relay.example.com',
      agentRuntimes: ['claude'],
      models: [],
    }
    const form = setup(channel, {
      fetchModels: async (input: unknown) => {
        requests.push(input)
        return { success: true, message: 'fixture-discovery', models: [] } satisfies FetchModelsResult
      },
      testChannelDirect: async (input: unknown) => { tests.push(input); return { success: true, message: 'fixture-test' } },
    })
    await tick(); form.render()

    // 旧引擎选择/徽章与「用于 Agent」开关都已移除：配置并启用即同时用于 Chat 与 Agent。
    expect(form.elements().some((element) => ['Pi 模式', 'Claude 模式', '用于 Agent', '启用实验性 Agent'].includes(String(element.props.label)))).toBe(false)
    // custom 的真实协议是 openai-completions：只显示 Chat 地址，不显示仅 Anthropic 协议才有的独立 Agent 地址。
    expect(form.elements().some((element) => element.props.label === '独立 Agent 地址（Anthropic 协议）')).toBe(false)
    // 主地址为空且非 Anthropic 协议：不自动发送任何探测请求。
    expect(requests).toHaveLength(0)
    expect(tests).toHaveLength(0)
    const discoveryButton = form.elements().find((element) => typeof element.props.onClick === 'function' && JSON.stringify(element.props.children)?.includes('从供应商获取'))!
    expect(discoveryButton.props.disabled).toBe(true)
    // 没有任何旧确认/旧引擎请求：不会出现 runtime=claude。
    expect(JSON.stringify(requests)).not.toContain('claude')
  })

  test('P0-1：用于 Agent 的 Anthropic 协议渠道由独立 Agent 地址支撑测试与发现，两地址按真实协议分别显示', async () => {
    const requests: unknown[] = []
    const tests: unknown[] = []
    const channel: Channel = {
      ...fixture,
      provider: 'anthropic-compatible',
      baseUrl: 'https://chat.example.com/v1',
      agentBaseUrl: 'https://relay.example.com',
      agentRuntimes: ['pi'],
      confirmedPiAgentBaseUrl: 'https://relay.example.com',
      models: [],
    }
    const form = setup(channel, {
      fetchModels: async (input: unknown) => {
        requests.push(input)
        return { success: true, message: 'fixture-discovery', models: [] } satisfies FetchModelsResult
      },
      testChannelDirect: async (input: unknown) => { tests.push(input); return { success: true, message: 'fixture-test' } },
    })
    await tick(); form.render()

    // Chat 主地址与 Anthropic 协议的独立 Agent 地址各按真实协议显示，不再叫「OpenAI 端点」。
    const chatField = form.field('Chat 地址（Anthropic 协议）')
    expect(chatField.value).toBe('https://chat.example.com/v1')
    const agentField = form.field('独立 Agent 地址（Anthropic 协议）')
    expect(agentField.value).toBe('https://relay.example.com')
    expect(String(agentField.description)).toContain('预览：https://relay.example.com/v1/messages；已按协议根地址补全 /v1/messages')

    // /anthropic 路径必须按 SDK 语义补 /v1/messages，不能只补 /messages。
    ;(agentField.onChange as (value: string) => void)('https://relay.example.com/anthropic')
    form.render()
    expect(String(form.field('独立 Agent 地址（Anthropic 协议）').description)).toContain('预览：https://relay.example.com/anthropic/v1/messages；已按协议根地址补全 /v1/messages')
    ;(form.field('独立 Agent 地址（Anthropic 协议）').onChange as (value: string) => void)('https://relay.example.com')
    form.render()
    // 换过 B 后旧确认失效：重新确认后才会向新 B 探测。
    await (button(form, '仅将此地址用于 Agent').props.onClick as () => Promise<void>)()
    await tick(); form.render()

    const discoveryButton = form.elements().find((element) => typeof element.props.onClick === 'function' && JSON.stringify(element.props.children)?.includes('从供应商获取'))!
    expect(discoveryButton.props.disabled).toBe(false)
    ;(discoveryButton.props.onClick as () => void)()
    await tick()
    expect(requests[0]).toMatchObject({ runtime: 'pi', agentBaseUrl: 'https://relay.example.com' })

    const testButton = form.elements().find((element) => typeof element.props.onClick === 'function' && JSON.stringify(element.props.children)?.includes('测试连接'))!
    expect(testButton.props.disabled).toBe(false)
    await (testButton.props.onClick as () => Promise<void>)()
    await tick()
    expect(tests).toHaveLength(1)
    expect(tests[0]).toMatchObject({ runtime: 'pi', agentBaseUrl: 'https://relay.example.com' })
  })

  test('P0-1：混合记录（pi+claude）只按 Pi 执行，不再并行发送 runtime=claude', async () => {
    const requests: unknown[] = []
    const tests: unknown[] = []
    const channel: Channel = {
      ...fixture,
      provider: 'anthropic-compatible',
      baseUrl: 'https://chat.example.com/v1',
      agentBaseUrl: 'https://relay.example.com',
      agentRuntimes: ['pi', 'claude'],
      confirmedPiAgentBaseUrl: 'https://relay.example.com',
      models: [],
    }
    const form = setup(channel, {
      fetchModels: async (input: unknown) => {
        requests.push(input)
        return { success: true, message: 'fixture-discovery', models: [] } satisfies FetchModelsResult
      },
      testChannelDirect: async (input: unknown) => { tests.push(input); return { success: true, message: 'fixture-test' } },
    })
    await tick(); form.render()

    const discoveryButton = form.elements().find((element) => typeof element.props.onClick === 'function' && JSON.stringify(element.props.children)?.includes('从供应商获取'))!
    ;(discoveryButton.props.onClick as () => void)()
    await tick()
    expect(requests[0]).toMatchObject({ runtime: 'pi', agentBaseUrl: 'https://relay.example.com' })

    const testButton = form.elements().find((element) => typeof element.props.onClick === 'function' && JSON.stringify(element.props.children)?.includes('测试连接'))!
    await (testButton.props.onClick as () => Promise<void>)()
    await tick()
    // 只发一次，且只请求 Pi：未确认的 runtime=claude 不再发出。
    expect(tests).toHaveLength(1)
    expect(tests[0]).toMatchObject({ runtime: 'pi', agentBaseUrl: 'https://relay.example.com' })
    expect(JSON.stringify([requests, tests])).not.toContain('"claude"')
  })

  test('P0-1：Anthropic 协议的独立 Agent 地址未确认前不发凭据（发现/测试只打主地址，不自动向 B 转发）', async () => {
    const requests: unknown[] = []
    const tests: unknown[] = []
    const channel: Channel = {
      ...fixture,
      provider: 'anthropic',
      baseUrl: 'https://chat.example.com',
      agentBaseUrl: 'https://relay.example.com',
      agentRuntimes: ['pi'],
      models: [],
    }
    const form = setup(channel, {
      fetchModels: async (input: unknown) => {
        requests.push(input)
        return { success: true, message: 'fixture-discovery', models: [] } satisfies FetchModelsResult
      },
      testChannelDirect: async (input: unknown) => { tests.push(input); return { success: true, message: 'fixture-test' } },
      decryptApiKey: async () => 'fixture-key',
    })
    await tick(); form.render()
    await new Promise((resolve) => setTimeout(resolve, 60))
    await tick(); form.render()

    // 未确认：不自动发现 B，也不向 B 发送测试。
    expect(requests.filter((input) => (input as { agentBaseUrl?: string }).agentBaseUrl === 'https://relay.example.com')).toHaveLength(0)
    const discoveryButton = form.elements().find((element) => typeof element.props.onClick === 'function' && JSON.stringify(element.props.children)?.includes('从供应商获取'))!
    expect(discoveryButton.props.disabled).toBe(true)
    const testButton = form.elements().find((element) => typeof element.props.onClick === 'function' && JSON.stringify(element.props.children)?.includes('测试连接'))!
    await (testButton.props.onClick as () => Promise<void>)()
    await tick()
    expect(tests.filter((input) => (input as { agentBaseUrl?: string }).agentBaseUrl === 'https://relay.example.com')).toHaveLength(0)
    for (const input of tests) {
      expect((input as { agentBaseUrl?: string }).agentBaseUrl).toBeUndefined()
      expect((input as { runtime?: string }).runtime).toBeUndefined()
      expect((input as { baseUrl: string }).baseUrl).toBe('https://chat.example.com')
    }
    // 确认入口明确展示确切 B。
    const confirmControl = form.elements().find((element) => element.props.role === 'alert' && JSON.stringify(element.props.children)?.includes('https://relay.example.com'))
    expect(confirmControl).toBeDefined()
  })

  test('P0-1：非 Anthropic 协议渠道缺少主地址时仍要求主地址', async () => {
    const channel: Channel = {
      ...fixture,
      provider: 'openai',
      baseUrl: '',
      agentBaseUrl: 'https://relay.example.com',
      agentRuntimes: ['pi'],
      models: [],
    }
    const form = setup(channel)
    await tick(); form.render()

    expect(form.elements().some((element) => element.props.label === '用于 Agent')).toBe(false)
    const discoveryButton = form.elements().find((element) => typeof element.props.onClick === 'function' && JSON.stringify(element.props.children)?.includes('从供应商获取'))!
    const testButton = form.elements().find((element) => typeof element.props.onClick === 'function' && JSON.stringify(element.props.children)?.includes('测试连接'))!
    expect(discoveryButton.props.disabled).toBe(true)
    expect(testButton.props.disabled).toBe(true)
    // 非 Anthropic 协议不显示独立 Agent 地址字段，避免用户误以为它能替代主地址。
    expect(form.elements().some((element) => element.props.label === '独立 Agent 地址（Anthropic 协议）')).toBe(false)
  })

  test('P1-6：先改独立 Agent 地址再改主地址时，旧派生值不被当作显式 Agent 入口保存', async () => {
    const channel: Channel = {
      ...fixture,
      provider: 'anthropic',
      baseUrl: 'https://gateway.example.com',
      // 老版本 normalize 把推导值写回了 agentBaseUrl；表单编辑过它就更容易被当成显式值。
      agentBaseUrl: 'https://gateway.example.com',
      agentRuntimes: ['pi'],
    }
    const form = setup(channel)
    await tick(); form.render()
    ;(form.field('独立 Agent 地址（Anthropic 协议）').onChange as (value: string) => void)('https://gateway.example.com/')
    form.render()
    ;(form.field('Chat 地址（Anthropic 协议）').onChange as (value: string) => void)('https://relay.example.com')
    form.render()

    expect(form.field('独立 Agent 地址（Anthropic 协议）').value).toBe('')
    expect(await store.get(channelFormControllerAtom)!.flush()).toBe(true)
    const patch = form.updates.at(-1) ?? {}
    expect(patch.baseUrl).toBe('https://relay.example.com')
    expect('agentBaseUrl' in patch).toBe(false)
  })

  test('P1-6：用户填了与旧推导不同的独立 Agent 地址时，改主地址仍保留该显式值', async () => {
    const channel: Channel = {
      ...fixture,
      provider: 'anthropic',
      baseUrl: 'https://gateway.example.com',
      agentBaseUrl: '',
      agentRuntimes: ['pi'],
    }
    const form = setup(channel)
    await tick(); form.render()
    ;(form.field('独立 Agent 地址（Anthropic 协议）').onChange as (value: string) => void)('https://relay.example.com/anthropic')
    form.render()
    ;(form.field('Chat 地址（Anthropic 协议）').onChange as (value: string) => void)('https://other.example.com')
    form.render()

    expect(form.field('独立 Agent 地址（Anthropic 协议）').value).toBe('https://relay.example.com/anthropic')
    expect(await store.get(channelFormControllerAtom)!.flush()).toBe(true)
    const patch = form.updates.at(-1) ?? {}
    expect(patch.baseUrl).toBe('https://other.example.com')
    expect(patch.agentBaseUrl).toBe('https://relay.example.com/anthropic')
  })

  test('P1-6：编辑已有渠道的显式 Agent 入口，只改主地址时仍保留', async () => {
    const channel: Channel = {
      ...fixture,
      provider: 'anthropic',
      baseUrl: 'https://gateway.example.com',
      agentBaseUrl: 'https://relay.example.com/anthropic',
      agentRuntimes: ['pi'],
    }
    const form = setup(channel)
    await tick(); form.render()
    ;(form.field('Chat 地址（Anthropic 协议）').onChange as (value: string) => void)('https://other.example.com')
    form.render()

    // 初始持久值本来就不同于主地址的推导值，属于显式覆盖；改主地址不能把它清掉。
    expect(form.field('独立 Agent 地址（Anthropic 协议）').value).toBe('https://relay.example.com/anthropic')
    expect(await store.get(channelFormControllerAtom)!.flush()).toBe(true)
    const patch = form.updates.at(-1) ?? {}
    expect(patch.baseUrl).toBe('https://other.example.com')
    // 值没变，增量补丁不需要重复携带；关键是它没有被清空。
    expect(patch.agentBaseUrl).toBeUndefined()
  })

  test('F21：地址形态与渠道协议错配时预览明确提示', () => {
    const cases: Array<[string, string, string, string]> = [
      ['anthropic-compatible', 'Chat 地址（Anthropic 协议）', 'https://fixture.invalid/v1', '/v1/messages 结尾'],
      ['openai', 'Chat 地址', 'https://fixture.invalid/v1/responses', '检测到 Responses 端点，将按 Responses 协议请求'],
      ['openai', 'Chat 地址', 'https://fixture.invalid/v1/messages', '请改用「Anthropic 兼容格式」'],
      ['openai-responses', 'Chat 地址', 'https://fixture.invalid/v1/chat/completions', '不要填写 Chat Completions 端点'],
      ['google', 'Chat 地址', 'https://fixture.invalid/v1/chat/completions', 'Gemini 渠道应填协议根地址'],
      ['custom', 'Chat 地址', 'https://fixture.invalid/v1', '已按协议根地址补全'],
    ]
    for (const [provider, label, url, expected] of cases) {
      const form = setup(null)
      ;(form.field('供应商类型').onValueChange as (value: string) => void)(provider)
      form.render()
      ;(form.field(label).onChange as (value: string) => void)(url)
      form.render()
      expect(String(form.field(label).description)).toContain(expected)
    }
  })

  test('F21：custom 填官方厂商端点时预览跟随原生协议', () => {
    // Chat 适配器已按官方端点切原生协议（见 core 的 getAdapter），预览必须显示真实请求地址，
    // 不能再把并不存在的 /chat/completions 展示给用户。
    const cases: Array<[string, string]> = [
      ['https://api.anthropic.com', 'https://api.anthropic.com/v1/messages'],
      ['https://generativelanguage.googleapis.com', '/v1beta/models/'],
      // 中转站不受影响：仍按 OpenAI 兼容协议补全 /chat/completions
      ['https://anthropic-relay.example.com/v1', 'https://anthropic-relay.example.com/v1/chat/completions'],
    ]
    for (const [url, expected] of cases) {
      const form = setup(null)
      ;(form.field('供应商类型').onValueChange as (value: string) => void)('custom')
      form.render()
      ;(form.field('Chat 地址').onChange as (value: string) => void)(url)
      form.render()
      expect(String(form.field('Chat 地址').description)).toContain(expected)
    }
  })

  test('xAI OAuth 新建读取本地目录，取消失败无普通 create，重试与重复点击只创建一次', async () => {
    const pending = deferred<Channel>()
    let attempts = 0
    let cancels = 0
    const inputs: unknown[] = []
    const form = setup(null, {
      listXaiModels: async () => [{ id: 'fixture-grok', name: 'Fixture Grok', enabled: false, source: 'fetched' }],
      loginXaiOAuth: (input: unknown) => {
        inputs.push(input)
        return ++attempts === 1 ? pending.promise : Promise.resolve({ ...fixture, provider: 'xai', credentialMode: 'oauth' })
      },
      cancelXaiOAuthLogin: async () => { cancels += 1; pending.reject(new Error('fixture-xai-cancelled')) },
    })
    ;(form.field('供应商类型').onValueChange as (value: string) => void)('xai')
    form.render()
    ;(form.field('xAI 认证方式').onValueChange as (value: string) => void)('oauth')
    form.render()
    await tick(); form.render()
    const row = form.elements().find((element) => element.key === 'fixture-grok' && typeof element.props.onClick === 'function')!
    ;(row.props.onClick as () => void)()
    form.render()
    // 旧双模式与「用于 Agent」/实验开关已移除：配置并启用即用于 Agent。
    expect(form.elements().some((element) => ['Claude 模式', '用于 Agent', '启用实验性 Agent'].includes(String(element.props.label)))).toBe(false)
    expect(form.elements().some((element) => element.props.id === 'channel-api-key')).toBe(false)
    const controller = store.get(channelFormControllerAtom)!
    const first = controller.flush()
    const duplicate = controller.flush()
    form.render()
    expect(inputs).toHaveLength(1)
    expect(inputs[0]).not.toHaveProperty('agentRuntimes')
    expect(inputs[0]).not.toHaveProperty('agentExperimentalEnabled')
    expect(inputs[0]).not.toHaveProperty('apiKey')
    expect(inputs[0]).not.toHaveProperty('provider')
    expect(form.creates).toHaveLength(0)
    await (button(form, '取消授权').props.onClick as () => Promise<void>)()
    expect(await first).toBe(false)
    expect(await duplicate).toBe(false)
    form.render()
    expect(cancels).toBe(1)
    expect(form.elements().some((element) => element.props.role === 'alert' && element.props.children === 'fixture-xai-cancelled')).toBe(true)
    const retryController = store.get(channelFormControllerAtom)!
    expect(await retryController.flush()).toBe(true)
    expect(await retryController.flush()).toBe(true)
    expect(inputs).toHaveLength(2)
    expect(form.creates).toHaveLength(0)
  })

  test('xAI 渠道没有「用于 Agent」/实验开关，普通编辑不写旧勾选字段', async () => {
    const form = setup({ ...fixture, provider: 'xai', credentialMode: 'api-key', agentExperimentalEnabled: false, agentRuntimes: [] })
    expect(form.elements().some((element) => ['用于 Agent', '启用实验性 Agent', 'Claude 模式'].includes(String(element.props.label)))).toBe(false)
    ;(form.field('供应商名称').onChange as (value: string) => void)('xAI renamed')
    form.render()
    expect(await store.get(channelFormControllerAtom)!.flush()).toBe(true)
    expect(form.updates[0]).toEqual({ name: 'xAI renamed' })
    expect(form.updates[0]).not.toHaveProperty('agentRuntimes')
    expect(form.updates[0]).not.toHaveProperty('agentExperimentalEnabled')
  })

  test('xAI API Key 渠道可切换 Chat Completions 协议，预览与落盘同步', async () => {
    const form = setup({ ...fixture, provider: 'xai', credentialMode: 'api-key', agentRuntimes: ['pi'] })
    expect(form.field('API 协议').value).toBe('responses')
    ;(form.field('API 协议').onValueChange as (value: string) => void)('chat-completions')
    form.render()
    ;(form.field('Chat 地址').onChange as (value: string) => void)('https://relay.example.com/v1')
    form.render()
    expect(String(form.field('Chat 地址').description)).toContain('https://relay.example.com/v1/chat/completions')
    expect(await store.get(channelFormControllerAtom)!.flush()).toBe(true)
    expect(form.updates[0]).toMatchObject({ apiProtocol: 'chat-completions' })
  })

  test('新建 Codex 读取本地目录、无需 Key/端点；重复保存只发一次授权 IPC', async () => {
    const authorized = deferred<Channel>()
    const inputs: unknown[] = []
    const form = newCodexForm({ loginCodexOAuth: (input: unknown) => { inputs.push(input); return authorized.promise } })
    await tick(); form.render()
    selectAstra(form)
    expect(form.elements().some((element) => element.props.id === 'channel-api-key')).toBe(false)
    expect(button(form, '登录并创建').props.disabled).toBe(false)
    const controller = store.get(channelFormControllerAtom)!
    const first = controller.flush()
    const second = controller.flush()
    form.render()
    expect(store.get(channelFormControllerAtom)!.busy).toBe(true)
    expect(inputs).toHaveLength(1)
    expect(inputs[0]).toMatchObject({ baseUrl: '', name: 'ChatGPT 订阅 (Codex)', models: [{ id: 'gpt-6-astra', enabled: true }] })
    expect(inputs[0]).not.toHaveProperty('apiKey')
    expect(inputs[0]).not.toHaveProperty('provider')
    expect(form.creates).toHaveLength(0)
    authorized.resolve({ ...fixture, provider: 'openai-codex' })
    expect(await first).toBe(true)
    expect(await second).toBe(true)
    expect(await controller.flush()).toBe(true)
    expect(inputs).toHaveLength(1)
  })

  test('新建 Codex 授权失败/取消不调用普通 create；保留表单后可重试', async () => {
    const pending = deferred<Channel>()
    let attempts = 0
    let cancellations = 0
    const form = newCodexForm({
      loginCodexOAuth: () => ++attempts === 1 ? pending.promise : Promise.resolve({ ...fixture, provider: 'openai-codex' }),
      cancelCodexOAuthLogin: async () => { cancellations += 1; pending.reject(new Error('fixture-login-cancelled')) },
    })
    await tick(); form.render(); selectAstra(form)
    const first = store.get(channelFormControllerAtom)!.flush()
    form.render()
    await (button(form, '取消授权').props.onClick as () => Promise<void>)()
    expect(await first).toBe(false)
    form.render()
    expect(cancellations).toBe(1)
    expect(form.creates).toHaveLength(0)
    expect(form.elements().some((element) => element.props.role === 'alert' && element.props.children === 'fixture-login-cancelled')).toBe(true)
    expect(await store.get(channelFormControllerAtom)!.flush()).toBe(true)
    expect(attempts).toBe(2)
    expect(form.creates).toHaveLength(0)
  })

  test('已有 Codex 重新授权使用渠道 ID，取消后仍可重新授权且不更新普通 Key', async () => {
    const pending = deferred<Channel>()
    const ids: string[] = []
    const form = setup({ ...fixture, provider: 'openai-codex' }, {
      loginCodexOAuth: (id: string) => { ids.push(id); return ids.length === 1 ? pending.promise : Promise.resolve({ ...fixture, provider: 'openai-codex' }) },
      cancelCodexOAuthLogin: async () => { pending.reject(new Error('fixture-reauth-cancelled')) },
    })
    const first = (button(form, '重新授权 ChatGPT').props.onClick as () => Promise<void>)()
    form.render()
    await (button(form, '取消授权').props.onClick as () => Promise<void>)()
    await first; form.render()
    await (button(form, '重新授权 ChatGPT').props.onClick as () => Promise<void>)()
    expect(ids).toEqual([fixture.id, fixture.id])
    expect(form.updates.every((patch) => patch.apiKey === undefined)).toBe(true)
    expect(form.creates).toHaveLength(0)
  })

  test('Codex 目录失败提供显式重试且不清空已有模型', async () => {
    let calls = 0
    const form = setup({ ...fixture, provider: 'openai-codex' }, { listCodexModels: async () => { if (++calls === 1) throw new Error('fixture-catalog-failure'); return [] } })
    await tick(); form.render()
    expect(JSON.stringify(form.elements().map((element) => element.props.children))).toContain('Codex 模型目录读取失败')
    await (button(form, '读取 Codex 目录').props.onClick as () => Promise<void>)()
    form.render()
    expect(calls).toBe(2)
    expect(await store.get(channelFormControllerAtom)!.flush()).toBe(true)
    expect(form.updates.every((patch) => !patch.models || patch.models.some((model) => model.id === 'fixture-model'))).toBe(true)
  })

  for (const oldFirst of [true, false]) {
    test(`配置 A/B 发现${oldFirst ? '旧先回' : '新先回'}时只保存新配置的模型`, async () => {
      const old = deferred<FetchModelsResult>()
      const current = deferred<FetchModelsResult>()
      const form = setup(fixture, { fetchModels: (input: { baseUrl: string }) => input.baseUrl === fixture.baseUrl ? old.promise : current.promise })
      await tick(); form.render()
      const fetchButton = () => form.elements().find((element) => typeof element.props.onClick === 'function' && JSON.stringify(element.props.children)?.includes('从供应商获取'))!
      ;(fetchButton().props.onClick as () => void)()
      ;(form.field('Chat 地址').onChange as (value: string) => void)('https://new-fixture.invalid/v1')
      form.render()
      ;(fetchButton().props.onClick as () => void)()
      const stale: FetchModelsResult = { success: true, message: 'stale-discovery', models: [{ id: 'stale-model', name: 'Stale', enabled: true }] }
      const fresh: FetchModelsResult = { success: true, message: 'current-discovery', models: [{ id: 'current-model', name: 'Current', enabled: true }] }
      if (oldFirst) {
        old.resolve(stale); await tick(); form.render()
        current.resolve(fresh)
      } else {
        current.resolve(fresh); await tick(); form.render()
        old.resolve(stale)
      }
      await tick(); form.render()
      expect(await store.get(channelFormControllerAtom)!.flush()).toBe(true)
      expect(form.updates[0]?.models?.map((model) => model.id)).toContain('current-model')
      expect(form.updates[0]?.models?.map((model) => model.id)).not.toContain('stale-model')
      expect(form.updates[0]?.baseUrl).toBe('https://new-fixture.invalid/v1')
    })
  }

  test('API Key 切 OAuth 但未授权时保持 dirty，离开保存不伪称成功', async () => {
    const form = setup({ ...fixture, provider: 'xai', credentialMode: 'api-key' })
    await tick(); form.render()
    ;(form.field('xAI 认证方式').onValueChange as (value: string) => void)('oauth')
    form.render()
    expect(store.get(channelFormDirtyAtom)).toBe(true)
    expect(await store.get(channelFormControllerAtom)!.flush()).toBe(false)
    expect(form.updates).toHaveLength(0)
  })

  test('600ms 防抖定时自动保存最新草稿，不在挂载/解密时写入', async () => {
    const form = setup()
    await tick(); form.render()
    expect(form.updates).toEqual([])
    ;(form.field('供应商名称').onChange as (value: string) => void)('Debounced')
    form.render()
    await new Promise<void>((resolve) => setTimeout(resolve, 650))
    form.render()
    expect(form.updates).toEqual([{ name: 'Debounced' }])
    expect(store.get(channelFormDirtyAtom)).toBe(false)
    expect(await store.get(channelFormControllerAtom)!.flush()).toBe(true)
    expect(form.updates).toHaveLength(1)
  })

  test('明确丢弃取消未发送防抖草稿，卸载不会另发保存', async () => {
    const form = setup()
    ;(form.field('供应商名称').onChange as (value: string) => void)('Discard me')
    form.render()
    expect(store.get(channelFormDirtyAtom)).toBe(true)
    await store.get(channelFormControllerAtom)!.discard()
    form.dispose()
    await tick()
    expect(form.updates).toHaveLength(0)
  })

  test('主动替换 Key 后只改名称不再次重传该 Key', async () => {
    const form = setup()
    await tick(); form.render()
    const input = form.elements().find((element) => element.props.id === 'channel-api-key')!
    ;(input.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: 'replacement-fixture-key' } })
    form.render()
    await store.get(channelFormControllerAtom)!.flush()
    form.render()
    ;(form.field('供应商名称').onChange as (value: string) => void)('After replacement')
    form.render()
    await store.get(channelFormControllerAtom)!.flush()
    form.render()
    expect(form.updates).toEqual([{ apiKey: 'replacement-fixture-key' }, { name: 'After replacement' }])
  })

  test('防抖到期前立即返回会等待最新草稿 IPC，普通字段不回传未修改 Key', async () => {
    const response = deferred<Channel>()
    const patches: ChannelUpdateInput[] = []
    const form = setup(fixture, { updateChannel: (_id: string, patch: ChannelUpdateInput) => { patches.push(patch); return response.promise } })
    await tick(); form.render()
    ;(form.field('供应商名称').onChange as (value: string) => void)('Latest')
    form.render()
    expect(store.get(channelFormDirtyAtom)).toBe(true)
    const back = form.click('返回渠道列表')
    expect(form.saved).toHaveLength(0)
    expect(patches).toEqual([{ name: 'Latest' }])
    response.resolve({ ...fixture, name: 'Latest' })
    await back; form.render()
    expect(form.saved).toHaveLength(1)
    expect(store.get(channelFormDirtyAtom)).toBe(false)
  })

  test('失败保留 dirty，设置退出控制器可重试并等待成功', async () => {
    let attempts = 0
    const form = setup(fixture, { updateChannel: async (_id: string, patch: ChannelUpdateInput) => { if (++attempts === 1) throw new Error('fixture-save-failure'); return { ...fixture, ...patch } } })
    ;(form.field('供应商名称').onChange as (value: string) => void)('Retry')
    form.render()
    expect(await store.get(channelFormControllerAtom)!.flush()).toBe(false)
    form.render()
    expect(store.get(channelFormDirtyAtom)).toBe(true)
    expect(await store.get(channelFormControllerAtom)!.flush()).toBe(true)
    form.render()
    expect(store.get(channelFormDirtyAtom)).toBe(false)
    expect(attempts).toBe(2)
  })

  test('慢解密不会覆盖新输入；初始化期间普通字段修改也能保存', async () => {
    const key = deferred<string>()
    const form = setup(fixture, { decryptApiKey: () => key.promise })
    const input = form.elements().find((element) => element.props.id === 'channel-api-key')!
    ;(input.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: 'new-fixture-key' } })
    ;(form.field('供应商名称').onChange as (value: string) => void)('Before-load')
    form.render()
    key.resolve('old-fixture-key'); await tick(); form.render()
    expect(form.elements().find((element) => element.props.id === 'channel-api-key')!.props.value).toBe('new-fixture-key')
    expect(await store.get(channelFormControllerAtom)!.flush()).toBe(true)
    expect(form.updates).toEqual([{ name: 'Before-load', apiKey: 'new-fixture-key' }])
  })

  test('Codex OAuth 不解密、不进入普通 Key 框、不随名称更新回传', async () => {
    let decrypts = 0
    const form = setup({ ...fixture, provider: 'openai-codex' }, { decryptApiKey: async () => { decrypts += 1; return 'fixture-oauth-json' } })
    expect(decrypts).toBe(0)
    expect(form.elements().some((element) => element.props.id === 'channel-api-key')).toBe(false)
    ;(form.field('供应商名称').onChange as (value: string) => void)('Rename-oauth')
    form.render()
    await store.get(channelFormControllerAtom)!.flush()
    expect(form.updates).toEqual([{ name: 'Rename-oauth' }])
  })

  test('切供应商清 Key，旧模型发现和测试结果不会污染新配置', async () => {
    const discovery = deferred<FetchModelsResult>()
    const connection = deferred<{ success: boolean; message: string }>()
    const form = setup(fixture, { fetchModels: () => discovery.promise, testChannelDirect: () => connection.promise })
    await tick(); form.render()
    const discoveryButton = form.elements().find((element) => typeof element.props.onClick === 'function' && JSON.stringify(element.props.children)?.includes('从供应商获取'))!
    ;(discoveryButton.props.onClick as () => void)()
    const testButton = form.elements().find((element) => typeof element.props.onClick === 'function' && JSON.stringify(element.props.children)?.includes('测试连接'))!
    const testRequest = (testButton.props.onClick as () => Promise<void>)()
    ;(form.field('供应商类型').onValueChange as (value: string) => void)('google')
    form.render()
    discovery.resolve({ success: true, message: 'stale-discovery', models: [{ id: 'stale-model', name: 'Stale', enabled: true }] })
    connection.resolve({ success: true, message: 'stale-test' })
    await testRequest; await tick(); form.render()
    expect(form.elements().find((element) => element.props.id === 'channel-api-key')!.props.value).toBe('')
    expect(JSON.stringify(form.elements().map((element) => element.props.children))).not.toContain('stale-')
    expect(await store.get(channelFormControllerAtom)!.flush()).toBe(false)
    expect(form.updates).toHaveLength(0)
  })

  test('所有创建入口共用模型校验，创建 payload 不再携带旧 Agent 勾选字段', async () => {
    const form = setup(null)
    ;(form.field('供应商名称').onChange as (value: string) => void)('Create')
    const keyInput = form.elements().find((element) => element.props.id === 'channel-api-key')!
    ;(keyInput.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: 'fixture-key' } })
    form.render()
    expect(await store.get(channelFormControllerAtom)!.flush()).toBe(false)
    expect(form.creates).toHaveLength(0)
    const modelInput = form.elements().find((element) => String(element.props.placeholder).startsWith('模型 ID'))!
    ;(modelInput.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: 'fixture-model' } })
    form.render()
    const add = form.elements().find((element) => element.props.disabled === false && element.props.className === 'h-8 w-8 flex-shrink-0')!
    ;(add.props.onClick as () => void)()
    form.render()
    // 新建不再有旧引擎/Agent 开关，payload 不写 agentRuntimes / agentExperimentalEnabled。
    expect(form.elements().some((element) => ['Claude 模式', '用于 Agent', '启用实验性 Agent'].includes(String(element.props.label)))).toBe(false)
    expect(await store.get(channelFormControllerAtom)!.flush()).toBe(true)
    expect(form.creates).toHaveLength(1)
    expect(form.creates[0]).toMatchObject({ name: 'Create', provider: 'anthropic', enabled: true })
    expect(form.creates[0]).not.toHaveProperty('agentRuntimes')
    expect(form.creates[0]).not.toHaveProperty('agentExperimentalEnabled')
  })

  test('F14：测试只发一次、使用当前 ID，主动取消晚到成功不污染，可重试', async () => {
    const pending = deferred<{ success: boolean; message: string }>()
    const requests: Array<{ requestId: string; runtime?: string }> = []
    const cancellations: string[] = []
    let retry = false
    // 旧挂起测试夹具：pi+claude 混合记录只按 Pi 执行（不请求 claude）。
    const form = setup({ ...fixture, agentRuntimes: ['pi', 'claude'] }, {
      testChannelDirect: (input: { requestId: string; runtime?: string }) => {
        requests.push(input)
        return retry ? Promise.resolve({ success: true, message: 'fixture-retry' }) : pending.promise
      },
      cancelChannelRequest: async (id: string) => { cancellations.push(id) },
    })
    await tick(); form.render()
    const first = (button(form, '测试连接').props.onClick as () => Promise<void>)()
    form.render()
    expect(requests).toHaveLength(1)
    expect(requests[0]!.runtime).toBeUndefined()
    ;(button(form, '取消测试').props.onClick as () => void)()
    form.render()
    expect(cancellations).toEqual(requests.map((request) => request.requestId))
    pending.resolve({ success: true, message: 'late-fixture' })
    await first; form.render()
    expect(form.elements().some((element) => element.props.children === 'late-fixture')).toBe(false)
    expect(form.elements().some((element) => element.props.children === '测试已取消')).toBe(true)
    retry = true
    await (button(form, '测试连接').props.onClick as () => Promise<void>)()
    form.render()
    expect(requests).toHaveLength(2)
    expect(new Set(requests.map((request) => request.requestId)).size).toBe(2)
  })

  test.each(['endpoint', 'credential', 'model', 'agentEndpoint', 'discard', 'unmount'])('F14：测试挂起时 %s 主动取消', async (change) => {
    const pending = deferred<{ success: boolean; message: string }>()
    const ids: string[] = []
    const cancellations: string[] = []
    // Anthropic 协议渠道 + Anthropic 协议的 Pi 消费独立 Agent 地址；已确认同址-不适用：此处主地址同 B。
    const form = setup({ ...fixture, provider: 'anthropic', baseUrl: 'https://fixture.invalid', agentRuntimes: ['pi'] }, {
      testChannelDirect: (input: { requestId: string }) => { ids.push(input.requestId); return pending.promise },
      cancelChannelRequest: async (id: string) => { cancellations.push(id) },
    })
    await tick(); form.render()
    const first = (button(form, '测试连接').props.onClick as () => Promise<void>)()
    form.render()
    if (change === 'endpoint') (form.field('Chat 地址（Anthropic 协议）').onChange as (value: string) => void)('https://next.invalid')
    if (change === 'credential') {
      const key = form.elements().find((element) => element.props.id === 'channel-api-key')!
      ;(key.props.onChange as (event: unknown) => void)({ target: { value: 'next-fixture-key' } })
    }
    if (change === 'model') {
      const row = form.elements().find((element) => element.props.title === '取消启用')!
      ;(row.props.onClick as () => void)()
    }
    if (change === 'agentEndpoint') (form.field('独立 Agent 地址（Anthropic 协议）').onChange as (value: string) => void)('https://next.invalid/anthropic')
    if (change === 'discard') await store.get(channelFormControllerAtom)!.discard()
    if (change === 'unmount') form.dispose()
    else form.render()
    expect(cancellations).toEqual(ids)
    expect(ids).toHaveLength(1)
    pending.resolve({ success: true, message: 'late-fixture' })
    await first
    if (change !== 'unmount') {
      form.render()
      expect(form.elements().some((element) => element.props.children === 'late-fixture')).toBe(false)
    }
  })

  test('F14：发现取消/重试/卸载发送当前 ID，旧响应保留手工模型', async () => {
    const pending = deferred<FetchModelsResult>()
    const requests: string[] = []
    const cancellations: string[] = []
    const form = setup(fixture, {
      fetchModels: (input: { requestId: string }) => { requests.push(input.requestId); return pending.promise },
      cancelChannelRequest: async (id: string) => { cancellations.push(id) },
    })
    await tick(); form.render()
    const first = (button(form, '从供应商获取').props.onClick as () => Promise<void>)()
    form.render()
    ;(button(form, '取消获取').props.onClick as () => void)()
    form.render()
    expect(cancellations).toEqual(requests)
    pending.resolve({ success: true, message: 'late-fixture', models: [{ id: 'late-model', name: 'Late', enabled: true }] })
    await first; form.render()
    expect(form.elements().some((element) => element.key === 'late-model')).toBe(false)
    expect(form.elements().some((element) => element.key === 'fixture-model')).toBe(true)
    const second = (button(form, '从供应商获取').props.onClick as () => Promise<void>)()
    form.render(); form.dispose()
    await second
    expect(requests).toHaveLength(2)
    expect(new Set(requests).size).toBe(2)
    expect(cancellations).toEqual(requests)
  })

  test('F14：测试 IPC 异常显示失败且旧轮清理不影响新轮', async () => {
    const pending = deferred<{ success: boolean; message: string }>()
    const requests: string[] = []
    let fail = true
    const form = setup({ ...fixture }, {
      testChannelDirect: (input: { requestId: string }) => {
        requests.push(input.requestId)
        return fail ? Promise.reject(new Error('fixture-ipc-failure')) : pending.promise
      },
    })
    await tick(); form.render()
    await (button(form, '测试连接').props.onClick as () => Promise<void>)()
    form.render()
    // 单次测试异常：只发一次请求，不并发多内核，提示失败。
    expect(requests).toHaveLength(1)
    expect(form.elements().some((element) => element.props.children === '测试请求失败')).toBe(true)
    pending.resolve({ success: true, message: 'late-fixture' })
    await tick(); form.render()
    expect(form.elements().some((element) => element.props.children === 'late-fixture')).toBe(false)
  })

  test('确认：Core 旧 A≠B 的 Anthropic Agent 必须先明确确认 B，确认前不写确认字段也不发凭据', async () => {
    const updates: ChannelUpdateInput[] = []
    const tests: unknown[] = []
    const requests: unknown[] = []
    const channel: Channel = {
      ...fixture,
      id: 'dual-channel', name: 'Dual', provider: 'anthropic',
      baseUrl: 'https://chat.example.com', agentBaseUrl: 'https://relay.example.com',
      agentRuntimes: ['pi'], models: [],
    }
    const form = setup(channel, {
      updateChannel: async (_id: string, patch: ChannelUpdateInput) => { updates.push(patch); return { ...channel, ...patch } },
      testChannelDirect: async (input: unknown) => { tests.push(input); return { success: true, message: 'fixture-test' } },
      fetchModels: async (input: unknown) => { requests.push(input); return { success: true, message: 'fixture-discovery', models: [] } satisfies FetchModelsResult },
      decryptApiKey: async () => 'fixture-key',
    })
    await tick(); form.render()
    await new Promise((resolve) => setTimeout(resolve, 60)); await tick(); form.render()

    // 确认前：不自动发现、不向 B 发测试、未写确认字段。
    expect(updates).toHaveLength(0)
    expect(requests).toHaveLength(0)
    expect(tests).toHaveLength(0)
    // 单独操作展示确切 B。
    const confirmGroup = form.elements().find((element) => element.props.role === 'alert' && JSON.stringify(element.props.children)?.includes('https://relay.example.com'))
    expect(confirmGroup).toBeDefined()
    const confirmButton = form.elements().find((element) => typeof element.props.onClick === 'function' && JSON.stringify(element.props.children)?.includes('仅将此地址用于 Agent'))!
    expect(confirmButton.props.disabled).toBe(false)
    // 未编辑的用户字段（baseUrl、name、models）不在确认补丁里。
    await (confirmButton.props.onClick as () => Promise<void>)()
    await tick(); form.render(); await tick(); form.render()
    expect(updates).toHaveLength(1)
    expect(updates[0]).toMatchObject({ agentBaseUrl: 'https://relay.example.com', confirmedPiAgentBaseUrl: 'https://relay.example.com' })
    expect(updates[0]!.baseUrl).toBeUndefined()
    expect(updates[0]!.name).toBeUndefined()
    expect(updates[0]!.models).toBeUndefined()
    await (button(form, '测试连接').props.onClick as () => Promise<void>)()
    expect(tests.at(-1)).toMatchObject({ runtime: 'pi', agentBaseUrl: channel.agentBaseUrl, confirmedPiAgentBaseUrl: channel.agentBaseUrl })
    // 换 B 后旧确认失效：改 B 再保存，不再带旧确认。
    updates.length = 0
    ;(form.field('独立 Agent 地址（Anthropic 协议）').onChange as (value: string) => void)('https://other.example.com')
    form.render()
    expect(await store.get(channelFormControllerAtom)!.flush()).toBe(true)
    form.render()
    const changePatch = updates.at(-1) ?? {}
    expect(changePatch.agentBaseUrl).toBe('https://other.example.com')
    expect(changePatch.confirmedPiAgentBaseUrl).toBeUndefined()
    expect(form.elements().some((element) => typeof element.props.onClick === 'function' && JSON.stringify(element.props.children)?.includes('仅将此地址用于 Agent'))).toBe(true)
  })

  test('确认：编辑已确认渠道只改普通字段时，不自动重发确认字段', async () => {
    const updates: ChannelUpdateInput[] = []
    const channel: Channel = {
      ...fixture,
      id: 'confirmed-channel', name: 'Confirmed', provider: 'anthropic',
      baseUrl: 'https://chat.example.com', agentBaseUrl: 'https://relay.example.com',
      confirmedPiAgentBaseUrl: 'https://relay.example.com',
      agentRuntimes: ['pi'],
    }
    const form = setup(channel, {
      updateChannel: async (_id: string, patch: ChannelUpdateInput) => { updates.push(patch); return { ...channel, ...patch } },
    })
    await tick(); form.render()
    ;(form.field('供应商名称').onChange as (value: string) => void)('Renamed')
    form.render()
    expect(await store.get(channelFormControllerAtom)!.flush()).toBe(true)
    expect(updates.at(-1)).toEqual({ name: 'Renamed' })
  })

  test('确认：同址的普通 Anthropic 渠道无需确认，可直接发现/测试', async () => {
    const channel: Channel = {
      ...fixture,
      id: 'same-site', name: 'Same site', provider: 'anthropic',
      baseUrl: 'https://same.example.com', agentRuntimes: ['pi'], models: [],
    }
    const requests: unknown[] = []
    const form = setup(channel, {
      fetchModels: async (input: unknown) => { requests.push(input); return { success: true, message: 'fixture-discovery', models: [] } satisfies FetchModelsResult },
      decryptApiKey: async () => 'fixture-key',
    })
    await tick(); form.render()
    expect(form.elements().some((element) => element.props.label === '确认 Agent 地址')).toBe(false)
    const discoveryButton = form.elements().find((element) => typeof element.props.onClick === 'function' && JSON.stringify(element.props.children)?.includes('从供应商获取'))!
    expect(discoveryButton.props.disabled).toBe(false)
    ;(discoveryButton.props.onClick as () => void)()
    await tick()
    expect(requests[0]).toMatchObject({ runtime: 'pi', agentBaseUrl: 'https://same.example.com' })
  })

  test('缺省/关闭/混合：不再有 Agent 开关，保存只写用户实际改动的字段，不写回旧勾选', async () => {
    const updates: ChannelUpdateInput[] = []
    // 缺省字段（老配置）：不显示任何 Agent 开关，普通编辑只写改动字段。
    const missing: Channel = { ...fixture, id: 'missing', name: 'Missing', provider: 'deepseek', agentRuntimes: undefined }
    const form1 = setup(missing, { updateChannel: async (_id: string, patch: ChannelUpdateInput) => { updates.push(patch); return { ...missing, ...patch } } })
    await tick(); form1.render()
    expect(form1.elements().some((element) => element.props.label === '用于 Agent')).toBe(false)
    ;(form1.field('供应商名称').onChange as (value: string) => void)('Renamed')
    form1.render()
    expect(await store.get(channelFormControllerAtom)!.flush()).toBe(true)
    expect(updates.at(-1)).toEqual({ name: 'Renamed' })
    // 显式关闭（[]）与混合（pi+claude）：同样不显示开关，普通编辑不改写旧原值。
    const closed: Channel = { ...fixture, id: 'closed', name: 'Closed', provider: 'deepseek', agentRuntimes: [] }
    const form2 = setup(closed)
    await tick(); form2.render()
    expect(form2.elements().some((element) => element.props.label === '用于 Agent')).toBe(false)
    ;(form2.field('供应商名称').onChange as (value: string) => void)('Closed renamed')
    form2.render()
    expect(await store.get(channelFormControllerAtom)!.flush()).toBe(true)
    expect(form2.updates.at(-1)).toEqual({ name: 'Closed renamed' })
    const mixed: Channel = { ...fixture, id: 'mixed', name: 'Mixed', provider: 'deepseek', agentRuntimes: ['pi', 'claude'] }
    const form3 = setup(mixed)
    await tick(); form3.render()
    expect(form3.elements().some((element) => element.props.label === '用于 Agent')).toBe(false)
    ;(form3.field('供应商名称').onChange as (value: string) => void)('Mixed renamed')
    form3.render()
    expect(await store.get(channelFormControllerAtom)!.flush()).toBe(true)
    const mixedPatch = form3.updates.at(-1) ?? {}
    expect(mixedPatch.name).toBe('Mixed renamed')
    expect(mixedPatch.agentRuntimes).toBeUndefined()
  })

  test('Ollama 本地地址无需 Key 也能测试与发现（保持原行为）', async () => {
    const requests: unknown[] = []
    const tests: unknown[] = []
    const channel: Channel = { ...fixture, id: 'ollama', name: 'Ollama', provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', agentRuntimes: ['pi'], models: [] }
    const form = setup(channel, {
      fetchModels: async (input: unknown) => { requests.push(input); return { success: true, message: 'fixture-discovery', models: [] } satisfies FetchModelsResult },
      testChannelDirect: async (input: unknown) => { tests.push(input); return { success: true, message: 'fixture-test' } },
    })
    await tick(); form.render()
    expect(form.elements().some((element) => element.props.label === '用于 Agent')).toBe(false)
    const discoveryButton = form.elements().find((element) => typeof element.props.onClick === 'function' && JSON.stringify(element.props.children)?.includes('读取本机模型'))!
    expect(discoveryButton.props.disabled).toBe(false)
    const testButton = form.elements().find((element) => typeof element.props.onClick === 'function' && JSON.stringify(element.props.children)?.includes('测试连接'))!
    expect(testButton.props.disabled).toBe(false)
    await (testButton.props.onClick as () => Promise<void>)()
    await tick()
    expect(tests[0]).toMatchObject({ provider: 'ollama', baseUrl: 'http://127.0.0.1:11434' })
  })

  test('旧引擎渠道不再显示任何 Agent 开关，普通编辑不写回旧勾选', async () => {
    const channel: Channel = {
      ...fixture,
      id: 'legacy', name: 'Legacy', provider: 'anthropic',
      baseUrl: 'https://legacy.example.com', agentRuntimes: ['claude'], models: [],
    }
    const form = setup(channel)
    await tick(); form.render()
    expect(form.elements().some((element) => ['Pi 模式', 'Claude 模式', '用于 Agent', '启用实验性 Agent'].includes(String(element.props.label)))).toBe(false)
    expect(form.field('独立 Agent 地址（Anthropic 协议）').value).toBe('')
    ;(form.field('供应商名称').onChange as (value: string) => void)('Legacy renamed')
    form.render()
    expect(await store.get(channelFormControllerAtom)!.flush()).toBe(true)
    expect(form.updates.at(-1)).toEqual({ name: 'Legacy renamed' })
  })

  test('F20：纯 Chat 配置不把直接 URL 测试伪装成 Pi SDK 测试', async () => {
    const requests: Array<{ runtime?: string; baseUrl: string; requestId: string }> = []
    const form = setup({ ...fixture, agentRuntimes: [], baseUrl: 'https://fixture.invalid/v1?route=fixture' }, {
      testChannelDirect: async (input: { runtime?: string; baseUrl: string; requestId: string }) => { requests.push(input); return { success: true, message: 'fixture-chat' } },
    })
    await tick(); form.render()
    await (button(form, '测试连接').props.onClick as () => Promise<void>)()
    expect(requests).toHaveLength(1)
    expect(requests[0]!.runtime).toBeUndefined()
    expect(requests[0]!.baseUrl).toContain('?route=fixture')
    expect(requests[0]!.requestId).toMatch(/-chat$/)
  })
})
