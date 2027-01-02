import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RunInputBlock } from '@profer/agent-host'
import type { SDKMessage } from '@profer/shared'
import { ModelRuntime, createScriptedTransport, type ScriptedTurn } from '../../agent-provider-pi/test/pi-scripted-transport'
import { openAcp, createRequestId } from './embedded'
import {
  bindingsForBranch, findUserMessageIndex, isUserPromptMessage, isVisibleUserMessage, messageUuid,
  selectFullFork, selectPointFork, selectSideFork, textFingerprint, turnEndIndex, turnStartIndex,
  userMessageText, validateMessagePoint, type AcpMessagePoint,
} from './embedded-acp-history'

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const channels = () => [{
  id: 'fixture', name: 'offline', provider: 'anthropic' as const, apiKey: 'unused',
  baseUrl: 'http://127.0.0.1:1', models: [{ id: 'claude-sonnet-4-5', name: 'fixture', enabled: true }],
}]

function imageRef(row: SDKMessage | undefined) {
  if (row?.type !== 'user' || !row.message || typeof row.message !== 'object' || !('content' in row.message) || !Array.isArray(row.message.content)) {
    throw new Error('缺少用户图片内容')
  }
  return row.message.content.find(block => block.type === 'image')?.proferImageRef
}

const asMessage = (value: Record<string, unknown>) => value as unknown as SDKMessage

function fixtureMessages() {
  const trigger = (uuid: string, runId: string) => asMessage({
    type: 'system', subtype: 'task_trigger', uuid, message: '外部请求', _provenance: { runId },
  })
  const user = (uuid: string, text: string, runId: string, extra: Record<string, unknown> = {}) => asMessage({
    type: 'user', uuid, parent_tool_use_id: null, message: { content: [{ type: 'text', text }] }, _provenance: { runId }, ...extra,
  })
  const assistant = (uuid: string, text: string, runId: string) => asMessage({
    type: 'assistant', uuid, parent_tool_use_id: null, message: { content: [{ type: 'text', text }] }, _provenance: { runId },
  })
  const result = (uuid: string, runId: string) => asMessage({ type: 'result', subtype: 'success', uuid, _provenance: { runId } })
  const toolResult = asMessage({
    type: 'user', uuid: 'tool-result-uuid', parent_tool_use_id: null,
    message: { content: [{ type: 'tool_result', tool_use_id: 'call-1', content: 'ok' }] },
    _provenance: { runId: 'r1' },
  })
  const messages = [
    trigger('t1', 'r1'),
    user('u1', '重复问题', 'r1'),
    toolResult,
    assistant('a1', '第一次回答', 'r1'),
    result('res1', 'r1'),
    trigger('t2', 'r2'),
    user('u2', '重复问题', 'r2'),
    assistant('a2', '第二次回答', 'r2'),
    result('res2', 'r2'),
    trigger('t3', 'r3'),
    user('u3', '未完成问题', 'r3'),
  ]
  const bindings = { a1: 'entry-1', a2: 'entry-2' }
  return { messages, bindings }
}

describe('ACP 历史定位纯规则', () => {
  test('指纹是用户文本 UTF-8 的 sha256:<hex>，出现次序从 1 开始', () => {
    expect(textFingerprint('abc')).toBe(`sha256:${createHash('sha256').update('abc', 'utf8').digest('hex')}`)
    expect(textFingerprint('')).toBe('sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
    const point = validateMessagePoint({ messageFingerprint: textFingerprint('重复问题'), messageOccurrence: 1 })
    expect(point.messageOccurrence).toBe(1)
    expect(() => validateMessagePoint({ messageFingerprint: textFingerprint('x'), messageOccurrence: 0 })).toThrow('消息出现次序无效')
    expect(() => validateMessagePoint({ messageFingerprint: textFingerprint('x'), messageOccurrence: 1.5 })).toThrow('消息出现次序无效')
    expect(() => validateMessagePoint({ messageFingerprint: 'sha256:ABC', messageOccurrence: 1 })).toThrow('消息指纹无效')
    expect(() => validateMessagePoint(undefined)).toThrow('消息定位参数无效')
  })

  test('按用户文本指纹与出现次序匹配，排除工具结果消息', () => {
    const { messages } = fixtureMessages()
    const fingerprint = textFingerprint('重复问题')
    expect(findUserMessageIndex(messages, { messageFingerprint: fingerprint, messageOccurrence: 1 })).toBe(1)
    expect(findUserMessageIndex(messages, { messageFingerprint: fingerprint, messageOccurrence: 2 })).toBe(6)
    expect(() => findUserMessageIndex(messages, { messageFingerprint: fingerprint, messageOccurrence: 3 })).toThrow('找不到对应的用户消息')
    expect(() => findUserMessageIndex(messages, { messageFingerprint: textFingerprint('不存在'), messageOccurrence: 1 })).toThrow('找不到对应的用户消息')
    expect(isVisibleUserMessage(messages[2]!)).toBe(false)
    expect(isUserPromptMessage(messages[2]!)).toBe(false)
    expect(messages.filter(isUserPromptMessage).map(messageUuid)).toEqual(['u1', 'u2', 'u3'])
  })

  test('文本投影拼接文本块，图片块不参与指纹文本', () => {
    const message = asMessage({
      type: 'user', uuid: 'img-user', parent_tool_use_id: null,
      message: { content: [{ type: 'text', text: '看' }, { type: 'image', mimeType: 'image/png', proferImageRef: 'sha256:' + 'a'.repeat(64) }, { type: 'text', text: '图' }] },
    })
    expect(userMessageText(message)).toBe('看图')
    expect(textFingerprint(userMessageText(message))).toBe(textFingerprint('看图'))
  })

  test('回合起止包含同 run 的触发提示并排除下一条用户消息及其触发', () => {
    const { messages } = fixtureMessages()
    expect(turnStartIndex(messages, 1)).toBe(0)
    expect(turnStartIndex(messages, 6)).toBe(5)
    expect(turnEndIndex(messages, 1)).toBe(5)
    expect(turnEndIndex(messages, 6)).toBe(9)
  })

  test('指定消息分叉保留到该回合回复结束，按出现次序区分重复文本', () => {
    const { messages, bindings } = fixtureMessages()
    const fingerprint = textFingerprint('重复问题')
    const first = selectPointFork(messages, bindings, { messageFingerprint: fingerprint, messageOccurrence: 1 })
    expect(first.retained.map(m => (m as { uuid?: string }).uuid)).toEqual(['t1', 'u1', 'tool-result-uuid', 'a1', 'res1'])
    expect(first.anchor).toEqual({ uuid: 'a1', entryId: 'entry-1' })
    const second = selectPointFork(messages, bindings, { messageFingerprint: fingerprint, messageOccurrence: 2 })
    expect(second.retained).toHaveLength(9)
    expect(second.retained.at(-1)).toMatchObject({ uuid: 'res2' })
    expect(second.anchor).toEqual({ uuid: 'a2', entryId: 'entry-2' })
    expect(() => selectPointFork(messages, bindings, { messageFingerprint: textFingerprint('未完成问题'), messageOccurrence: 1 }))
      .toThrow('该用户消息还没有完整回复，无法分叉')
  })

  test('默认完整分叉要求最后一轮有回复；侧聊可取上一个完整回合并排除未完成尾部', () => {
    const { messages, bindings } = fixtureMessages()
    expect(() => selectFullFork(messages, bindings)).toThrow('会话有未完成的回合，无法分叉')
    const complete = messages.slice(0, 9)
    const full = selectFullFork(complete, bindings)
    expect(full.retained).toHaveLength(9)
    expect(full.anchor).toEqual({ uuid: 'a2', entryId: 'entry-2' })
    expect(selectFullFork([], bindings)).toEqual({ retained: [] })

    const side = selectSideFork(messages, bindings)
    expect(side.retained).toHaveLength(9)
    expect(side.retained.map(m => (m as { uuid?: string }).uuid)).not.toContain('u3')
    expect(side.anchor).toEqual({ uuid: 'a2', entryId: 'entry-2' })

    const sideAtFirst = selectSideFork(messages, bindings, { messageFingerprint: textFingerprint('重复问题'), messageOccurrence: 1 })
    expect(sideAtFirst.retained).toHaveLength(5)
    expect(sideAtFirst.anchor).toEqual({ uuid: 'a1', entryId: 'entry-1' })
    expect(() => selectSideFork([], bindings)).toThrow('主会话还没有完整回合，无法创建侧聊')
  })

  test('原生绑定只保留仍在分支祖先链上的 assistant 消息', () => {
    const { messages, bindings } = fixtureMessages()
    expect(bindingsForBranch(messages.slice(0, 9), bindings, new Set(['entry-2']))).toEqual({ a2: 'entry-2' })
    expect(bindingsForBranch(messages.slice(0, 5), bindings, new Set(['entry-1', 'entry-2']))).toEqual({ a1: 'entry-1' })
  })
})

interface AcpFixture {
  sdk: Awaited<ReturnType<typeof openAcp>>
  cwd: string
  config: string
  root: string
  transport: ReturnType<typeof createScriptedTransport>
}

async function withAcp(turns: ScriptedTurn[], run: (fixture: AcpFixture) => Promise<void>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'profer-acp-history-')))
  const cwd = join(root, 'project'), config = join(root, 'config')
  mkdirSync(cwd); mkdirSync(config)
  const transport = createScriptedTransport(turns)
  const proto = ModelRuntime.prototype as unknown as Record<string, unknown>
  const { stream, streamSimple } = proto
  proto.stream = proto.streamSimple = (...args: Parameters<typeof transport.streamSimple>) => {
    return transport.streamSimple(...args)
  }
  let sdk: Awaited<ReturnType<typeof openAcp>> | undefined
  try {
    sdk = await openAcp({ configDir: config, channels: channels() })
    await run({ sdk, cwd, config, root, transport })
  } finally {
    proto.stream = stream; proto.streamSimple = streamSimple
    transport.releasePending()
    if (sdk) await sdk.close()
    rmSync(root, { recursive: true, force: true })
  }
}

async function startTurn(fixture: AcpFixture, sessionId: string, prompt: string, blocks?: readonly RunInputBlock[]) {
  const current = fixture.sdk.current(sessionId, fixture.cwd)
  return fixture.sdk.start({
    sessionId, requestId: createRequestId(), prompt, ...(blocks ? { blocks } : {}),
  }, {
    cwd: fixture.cwd, servers: [], directories: [], approve: async () => false,
    expected: { channelId: current.channelId, modelId: current.modelId, permission: current.permission },
  })
}

async function turn(fixture: AcpFixture, sessionId: string, prompt: string, blocks?: readonly RunInputBlock[]) {
  const handle = await startTurn(fixture, sessionId, prompt, blocks)
  return handle.result()
}

function visibleUserTexts(messages: readonly SDKMessage[]) {
  return messages.filter(isVisibleUserMessage).map(userMessageText)
}

function point(text: string, occurrence = 1): AcpMessagePoint {
  return { messageFingerprint: textFingerprint(text), messageOccurrence: occurrence }
}

describe('ACP 历史会话接口', () => {
  test('fork 按用户文本指纹与 1-based 出现次序截取完整回合，并产出可独立续聊的会话', async () => {
    await withAcp([{ textChunks: ['answer one'] }, { textChunks: ['answer two'] }, { textChunks: ['answer three'] }, { textChunks: ['follow up'] }], async fixture => {
      const { sdk, cwd } = fixture
      const created = sdk.create(cwd, { channelId: 'fixture', modelId: 'claude-sonnet-4-5' })
      const id = created.sessionId
      expect((await turn(fixture, id, '重复问题')).status).toBe('completed')
      expect((await turn(fixture, id, '重复问题')).status).toBe('completed')
      expect((await turn(fixture, id, '另一个问题')).status).toBe('completed')
      const original = await sdk.restore(id, cwd)
      expect(visibleUserTexts(original.messages)).toEqual(['重复问题', '重复问题', '另一个问题'])
      expect(original.messages).toHaveLength(12)

      const fork2 = await sdk.fork(id, cwd, point('重复问题', 2))
      expect(fork2.sessionId).not.toBe(id)
      expect(fork2.messages).toHaveLength(8)
      expect(visibleUserTexts(fork2.messages)).toEqual(['重复问题', '重复问题'])
      expect(fork2.permission).toEqual(original.permission)
      expect((await sdk.restore(fork2.sessionId, cwd)).messages).toHaveLength(8)
      expect((await sdk.restore(id, cwd)).messages).toHaveLength(12)

      // 分叉会话可以继续聊，且不回写源会话。
      expect((await turn(fixture, fork2.sessionId, '后续问题')).text).toBe('follow up')
      expect(visibleUserTexts((await sdk.restore(fork2.sessionId, cwd)).messages)).toEqual(['重复问题', '重复问题', '后续问题'])
      expect(visibleUserTexts((await sdk.restore(id, cwd)).messages)).toEqual(['重复问题', '重复问题', '另一个问题'])

      const fork1 = await sdk.fork(id, cwd, point('重复问题', 1))
      expect(fork1.messages).toHaveLength(4)
      expect(visibleUserTexts(fork1.messages)).toEqual(['重复问题'])
      const full = await sdk.fork(id, cwd)
      expect(full.sessionId).not.toBe(id)
      expect(full.messages).toHaveLength(12)
      expect((await sdk.restore(full.sessionId, cwd)).messages).toHaveLength(12)

      await expect(sdk.fork(id, cwd, point('重复问题', 3))).rejects.toThrow('找不到对应的用户消息')
      await expect(sdk.fork(id, cwd, { messageFingerprint: textFingerprint('重复问题'), messageOccurrence: 0 })).rejects.toThrow('消息出现次序无效')
      await expect(sdk.fork(id, cwd, point('重复问题', 1), 'yes' as unknown as boolean)).rejects.toThrow('侧聊标记无效')
    })
  })

  test('rewind 从指定用户消息之前回退并切换原生分支，可续聊；回退到首条用户消息清空会话', async () => {
    await withAcp([{ textChunks: ['answer one'] }, { textChunks: ['answer two'] }, { textChunks: ['after rewind'] }, { textChunks: ['fresh start'] }], async fixture => {
      const { sdk, cwd } = fixture
      const created = sdk.create(cwd, { channelId: 'fixture', modelId: 'claude-sonnet-4-5' })
      const id = created.sessionId
      expect((await turn(fixture, id, '第一问')).status).toBe('completed')
      expect((await turn(fixture, id, '第二问')).status).toBe('completed')
      const before = await sdk.restore(id, cwd)
      expect(before.messages).toHaveLength(8)

      await expect(sdk.rewind(id, cwd, point('不存在'), false)).rejects.toThrow('找不到对应的用户消息')
      expect((await sdk.restore(id, cwd)).messages).toHaveLength(8)

      const rewound = await sdk.rewind(id, cwd, point('第二问'), false)
      expect(rewound.sessionId).toBe(id)
      expect(rewound.revision).toBe(before.revision + 1)
      expect(visibleUserTexts(rewound.messages)).toEqual(['第一问'])
      expect((await sdk.restore(id, cwd)).messages).toHaveLength(4)

      expect((await turn(fixture, id, '回退后问题')).text).toBe('after rewind')
      expect(visibleUserTexts((await sdk.restore(id, cwd)).messages)).toEqual(['第一问', '回退后问题'])

      const cleared = await sdk.rewind(id, cwd, point('第一问'), false)
      expect(cleared.messages).toEqual([])
      expect((await sdk.restore(id, cwd)).messages).toEqual([])
      expect((await turn(fixture, id, '重新开始')).text).toBe('fresh start')
      expect(visibleUserTexts((await sdk.restore(id, cwd)).messages)).toEqual(['重新开始'])
    })
  })

  test('rewind 在会话锁内通过 rewindAcpFiles 回退文件并提交历史', async () => {
    await withAcp([
      { textChunks: ['answer one'] },
      { toolCall: { id: 'read', name: 'read', arguments: { path: 'note.txt' } } },
      { toolCall: { id: 'write', name: 'write', arguments: { path: 'note.txt', content: 'after' } } },
      { textChunks: ['answer two'] }, { textChunks: ['third answer'] },
    ], async fixture => {
      const { sdk, cwd, config } = fixture
      const { sessionId: id } = sdk.create(cwd, { channelId: 'fixture', modelId: 'claude-sonnet-4-5' })
      const file = join(cwd, 'note.txt')
      writeFileSync(file, 'before', 'utf8')
      await turn(fixture, id, '第一问')
      await sdk.switchMode(id, cwd, sdk.current(id, cwd).revision, 'bypassPermissions')
      expect((await turn(fixture, id, '第二问')).status).toBe('completed')
      expect(readFileSync(file, 'utf8')).toBe('after')
      const before = await sdk.restore(id, cwd)
      const secondUuid = messageUuid(before.messages.filter(isVisibleUserMessage)[1]!)!
      const hash = (value: string) => createHash('sha256').update(value).digest('hex')
      const rewound = await sdk.rewind(id, cwd, point('第二问'), true)
      expect(readFileSync(file, 'utf8')).toBe('before')
      expect(visibleUserTexts(rewound.messages)).toEqual(['第一问'])
      expect(existsSync(join(config, 'acp-file-rewind', hash(id), 'turns', `${hash(secondUuid)}.json`))).toBe(false)
      // 关闭了文件恢复时不再改动工作区；这里保持文件在 after 后只回退对话。
      writeFileSync(file, 'after again', 'utf8')
      expect((await turn(fixture, id, '第三问')).status).toBe('completed')
      await sdk.rewind(id, cwd, point('第三问'), false)
      expect(readFileSync(file, 'utf8')).toBe('after again')
    })
  })

  test('侧聊强制只读、运行时从上一个完整回合创建，deleteSide 仅清理专属临时分支', async () => {
    await withAcp([{ textChunks: ['answer one'] }, { textChunks: ['answer two'] }, { textChunks: ['side answer'] }, { textChunks: ['pending answer'], pending: true }], async fixture => {
      const { sdk, cwd, config, transport, root } = fixture
      const created = sdk.create(cwd, { channelId: 'fixture', modelId: 'claude-sonnet-4-5' })
      const id = created.sessionId
      await turn(fixture, id, '第一问')
      await turn(fixture, id, '第二问')

      const side = await sdk.fork(id, cwd, undefined, true)
      expect(side.sessionId).not.toBe(id)
      expect(side.messages).toHaveLength(8)
      expect(side.permission).toEqual({ mode: 'plan', options: ['plan'] })
      await expect(sdk.switchMode(side.sessionId, cwd, side.revision, 'bypassPermissions')).rejects.toThrow('侧聊为只读会话，不能切换权限模式')

      const sideRun = await turn(fixture, side.sessionId, '只读问题')
      expect(sideRun.status).toBe('completed')
      const call = transport.calls.at(-1)!
      expect(call.systemPrompt).toContain('计划模式')
      expect(call.toolNames).not.toContain('write')
      expect(call.toolNames).not.toContain('edit')
      expect(call.toolNames).not.toContain('bash')
      expect(visibleUserTexts((await sdk.restore(side.sessionId, cwd)).messages)).toEqual(['第一问', '第二问', '只读问题'])

      const sidePoint = await sdk.fork(id, cwd, point('第一问'), true)
      expect(sidePoint.messages).toHaveLength(4)
      expect(sidePoint.permission).toEqual({ mode: 'plan', options: ['plan'] })

      // 主会话运行中仍可从上一个完整回合创建侧聊；未完成回合及其用户消息不进入侧聊。
      const pendingHandle = await startTurn(fixture, id, '运行中的问题')
      const deadline = Date.now() + 3000
      while (transport.calls.length < 4 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
      expect(transport.calls.length).toBe(4)
      const busySide = await sdk.fork(id, cwd, undefined, true)
      expect(busySide.messages).toHaveLength(8)
      expect(visibleUserTexts(busySide.messages)).toEqual(['第一问', '第二问'])
      transport.releasePending()
      expect(['failed', 'stopped']).toContain((await pendingHandle.result()).status)

      await expect(sdk.deleteSide(sidePoint.sessionId, root)).rejects.toThrow('无法确认 ACP 会话归属')
      const nativeBefore = readdirSync(join(config, 'pi-sessions')).filter(name => name.endsWith('.jsonl')).length
      await sdk.deleteSide(side.sessionId, cwd)
      await sdk.deleteSide(sidePoint.sessionId, cwd)
      await sdk.deleteSide(busySide.sessionId, cwd)
      const nativeAfter = readdirSync(join(config, 'pi-sessions')).filter(name => name.endsWith('.jsonl')).length
      expect(nativeAfter).toBe(nativeBefore - 3)
      await expect(sdk.restore(side.sessionId, cwd)).rejects.toThrow('找不到可用会话')
      await expect(sdk.deleteSide(id, cwd)).rejects.toThrow('只能删除侧聊临时会话')
      await expect(sdk.deleteSide('missing-side', cwd)).rejects.toThrow('找不到可用会话')
      const main = await sdk.restore(id, cwd)
      expect(visibleUserTexts(main.messages).slice(0, 2)).toEqual(['第一问', '第二问'])
    })
  })

  test('图片用户消息支持指纹定位、分叉与回退，原生绑定校验可加载 blob', async () => {
    await withAcp([{ textChunks: ['saw image'] }], async fixture => {
      const { sdk, cwd } = fixture
      const created = sdk.create(cwd, { channelId: 'fixture', modelId: 'claude-sonnet-4-5' })
      const id = created.sessionId
      const result = await turn(fixture, id, '看这张图', [
        { type: 'text', text: '看这张图' },
        { type: 'image', data: PNG, mimeType: 'image/png' },
      ])
      expect(result.status).toBe('completed')
      const restored = await sdk.restore(id, cwd)
      const ref = imageRef(restored.messages.find(isVisibleUserMessage))
      expect(ref).toMatch(/^sha256:[0-9a-f]{64}$/)

      const fork = await sdk.fork(id, cwd, point('看这张图'))
      expect(fork.messages).toHaveLength(4)
      const forkRestored = await sdk.restore(fork.sessionId, cwd)
      expect(userMessageText(forkRestored.messages.find(isVisibleUserMessage)!)).toBe('看这张图')
      expect(imageRef(forkRestored.messages.find(isVisibleUserMessage))).toBe(ref)

      const full = await sdk.fork(id, cwd)
      expect(full.messages).toHaveLength(4)
      expect((await sdk.restore(full.sessionId, cwd)).messages).toHaveLength(4)

      const cleared = await sdk.rewind(id, cwd, point('看这张图'), false)
      expect(cleared.messages).toEqual([])
      expect((await sdk.restore(id, cwd)).messages).toEqual([])
    })
  })
})
