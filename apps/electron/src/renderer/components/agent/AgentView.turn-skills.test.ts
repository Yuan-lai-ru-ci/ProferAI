import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { atom, createStore } from 'jotai/vanilla'
import type { AgentSendInput, TurnResourcePolicy } from '@profer/shared'
import { hasWorkContract, WORK_CONTRACT_KEYS } from '@profer/shared'

// 沿用 AgentView.rewind-entry 的宿主方式，执行实际发送回调，不挂载整个对话视图。
const source = readFileSync(new URL('./AgentView.tsx', import.meta.url), 'utf8')
const start = source.indexOf('    const pendingResources = store.get(turnResourcesAtom)')
const end = source.indexOf('\n  }, [', start)
if (start < 0 || end < 0) throw new Error('未找到手动直发入口')
const callback = new Bun.Transpiler({ loader: 'ts' }).transformSync(`async function send(latestText: string) {${source.slice(start, end)}\n}`)
const build = new Function('env', `with (env) { ${callback}; return send }`) as (env: object) => (text: string) => Promise<void>

function fixture(busy = false, initial: TurnResourcePolicy = { skipSkillsOnce: true }, parked = false) {
  const store = createStore()
  const turnResourcesAtom = atom<TurnResourcePolicy>(initial)
  const calls: AgentSendInput[] = []
  const drafts: string[] = []
  const result = Promise.withResolvers<void>()
  const noop = () => {}
  let queued = 0
  let cleared = 0
  const send = build({
    hasWorkContract, sentWorkAtom: atom(null),
    store, turnResourcesAtom, agentStreamingStatesAtom: atom(new Map()), stoppedByUserSessionsAtom: atom(new Set()),
    setTurnResources: (change: (state: TurnResourcePolicy) => TurnResourcePolicy) => store.set(turnResourcesAtom, change),
    runtimeSwitchInFlightRef: { current: false }, parseGoalCommand: () => ({ type: 'not_goal' }),
    pendingFilesRef: { current: [] }, richTextInputRef: { current: null }, inputHtmlContent: '',
    turnSuggestion: null, suggestion: null, messagesLoaded: true, hasAvailableModel: true,
    streaming: busy, backgroundWaiting: parked, streamState: { running: busy, backgroundWaiting: parked }, attachedDirs: [], attachedFileDirectories: [],
    buildAgentMessagePayload: (rawText: string) => ({ rawText }), createAgentQueuedMessage: noop,
    setQueuePaused: noop, setQueuedMessages: () => { queued++ }, setAgentStreamErrors: noop,
    setPromptSuggestions: noop, clearTurnSuggestion: noop, consumeAgentInterruptionBlock: () => '', requestFollow: noop,
    setStreamingStates: noop, sessionId: 'fixture', agentChannelId: 'fixture', agentModelId: 'model',
    currentWorkspaceId: 'workspace', sessionAgentRuntime: 'pi', permissionMode: 'auto',
    createSentUserSDKMessage: noop, appendOptimisticPersistedMessage: noop, removeOptimisticPersistedMessage: noop,
    clearComposer: () => { cleared++ }, revealRendererDraft: noop, setInputHtmlContent: noop,
    setInputContent: (text: string) => drafts.push(text), isAgentRunAlreadyActiveError: () => true,
    toast: { info: noop, error: noop }, window: { electronAPI: {
      sendAgentMessage: (input: AgentSendInput) => { calls.push(input); return result.promise },
      queueAgentMessage: () => { queued++ },
    } },
  })
  return { send, calls, drafts, result, get queued() { return queued }, get cleared() { return cleared },
    current: () => store.get(turnResourcesAtom), select: (value: TurnResourcePolicy) => store.set(turnResourcesAtom, value) }
}

test.each(WORK_CONTRACT_KEYS)('单独设置 %s 也拦截排队且仅消费一次', async key => {
  const initial = { [key]: true } as TurnResourcePolicy
  const busy = fixture(true, initial)
  await busy.send('待发送')
  expect([busy.queued, busy.cleared, busy.calls.length]).toEqual([0, 0, 0])
  expect(busy.current()).toEqual(initial)
  const f = fixture(false, initial)
  await f.send('任务')
  expect(f.calls[0]).toMatchObject(initial)
  f.result.resolve()
  await f.send('普通消息')
  expect(f.calls[1]).not.toHaveProperty(key)
})

test('手动直发只消费一次，下一条不携带限制', async () => {
  const f = fixture()
  await f.send('第一条')
  expect(f.calls[0]).toMatchObject({ skipSkillsOnce: true, userMessage: '第一条' })
  f.result.resolve()
  await f.send('第二条')
  expect(f.calls[1]).not.toHaveProperty('skipSkillsOnce')
})

test.each([{ skipUserMcpOnce: true }, { skipUserMcpOnce: true, skipSkillsOnce: true }] as const)('用户 MCP 单选和组合仅消费一次：%j', async initial => {
  const f = fixture(false, initial)
  await f.send('#mcp:fixture')
  expect(f.calls[0]?.skipUserMcpOnce).toBe(true)
  expect(f.calls[0]?.skipSkillsOnce).toBe('skipSkillsOnce' in initial ? true : undefined)
  f.result.resolve()
  await f.send('普通消息')
  expect(f.calls[1]).not.toHaveProperty('skipUserMcpOnce')
  expect(f.calls[1]).not.toHaveProperty('skipSkillsOnce')
})

test('任务占用时保持草稿与限制，不入队', async () => {
  const f = fixture(true, { skipUserMcpOnce: true })
  await f.send('待发送')
  expect([f.queued, f.cleared, f.calls.length]).toEqual([0, 0, 0])
  expect(f.current()).toEqual({ skipUserMcpOnce: true })
})

test.each([undefined, {}, { skipUserMcpOnce: true }] as const)('直发冲突不追加，失败只恢复未被改动的选择，新选择=%j', async next => {
  const initial = { skipSkillsOnce: true, skipUserMcpOnce: true } as const
  const f = fixture(false, initial)
  await f.send('待重试')
  if (next) f.select(next)
  f.result.reject(new Error('busy'))
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(f.queued).toBe(0)
  expect(f.drafts).toEqual(['待重试'])
  expect(f.current()).toEqual(next ?? initial)
})

test('驻留会话由 SEND_MESSAGE 接管，真正运行时仍排队', async () => {
  const parked = fixture(false, {}, true)
  await parked.send('接管')
  expect(parked.calls[0]?.userMessage).toBe('接管')
  expect(parked.queued).toBe(0)
  parked.result.resolve()
  const running = fixture(true, {})
  await running.send('排队')
  expect([running.calls.length, running.queued]).toEqual([0, 1])
})
