// 本文件验收旧桌面 writer；新核默认与归属保护由 Core 专项测试覆盖。
process.env.PROFER_LOCAL_CORE_MODE = 'legacy'

/**
 * P0-5a：
 * - a1：getAgentSessionSDKMessages 分页模式从文件尾倒读，只解析窗口内的行；
 * - a3：listAgentSessions 按「索引引用 + includeArchived + 待删除集合引用」缓存过滤+排序结果。
 *
 * 分页输出逐项与「整份读入参照实现」(referencePage) 对比，参照实现就是旧代码逻辑。
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SDKMessage, SDKUserMessage } from '@profer/shared'
import { isUserInputMessage } from '@profer/session-core'
import { countJsonlNonEmptyLines } from './session-jsonl-tail'

mock.module('electron', () => ({
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => undefined },
  app: { getPath: () => '', isPackaged: false },
  clipboard: { readText: () => '', writeText: () => undefined },
  dialog: {},
  nativeImage: {},
  nativeTheme: {},
  Notification: class {},
  powerMonitor: {},
  powerSaveBlocker: {},
  safeStorage: {},
  screen: {},
  shell: {},
  systemPreferences: {},
}))

let root = ''
let sessions: typeof import('./agent-session-manager')
let configPaths: typeof import('./config-paths')
let deletionQueue: typeof import('./agent-session-deletion-queue')

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'profer-tail-pagination-test-'))
  process.env.PROFER_CONFIG_DIR = root
  const cacheKey = `${Date.now()}-${Math.random()}`
  sessions = await import(`./agent-session-manager?tail-pagination-test=${cacheKey}`)
  configPaths = await import(`./config-paths?tail-pagination-test=${cacheKey}`)
  // 删除队列必须是 manager 内部同一模块实例（不得带 query key），否则 pendingIds 不是同一份。
  deletionQueue = await import('./agent-session-deletion-queue')
})

afterEach(() => {
  delete process.env.PROFER_CONFIG_DIR
  if (root) rmSync(root, { recursive: true, force: true })
})

let seq = 0
function nextId(): string {
  seq += 1
  return `sess-tail-${seq}`
}

function writeSessionFile(id: string, raw: string): void {
  writeFileSync(configPaths.getAgentSessionMessagesPath(id), raw, 'utf-8')
}

function userInput(text: string): SDKMessage {
  return {
    type: 'user',
    message: { content: [{ type: 'text', text }] },
    parent_tool_use_id: null,
  } as SDKMessage
}

function toolResult(text: string): SDKMessage {
  return {
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: text }] },
    parent_tool_use_id: 'tool-1',
  } as SDKMessage
}

function assistant(text: string): SDKMessage {
  return {
    type: 'assistant',
    message: { content: [{ type: 'text', text }] },
    parent_tool_use_id: null,
  } as SDKMessage
}

/** 旧实现的原样逻辑：整份读入 + split，作为分页结果的标准答案。 */
function referencePage(raw: string, opts: { tail?: number; turns?: number; before?: number }): {
  messages: SDKMessage[]
  total: number
  startIndex: number
  endIndex: number
  hasMore: boolean
} {
  const lines = raw.split('\n').filter((line) => line.trim())
  const total = lines.length
  const before = opts.before !== undefined ? Math.max(0, Math.min(opts.before, total)) : total
  let startLine = Math.max(0, before - (opts.tail ?? sessions.DESKTOP_AGENT_PAGE_SIZE))
  if (opts.turns !== undefined) {
    let remaining = Math.max(1, Math.min(20, Math.floor(opts.turns)))
    startLine = 0
    for (let i = before - 1; i >= 0; i--) {
      const parsed = sessions.parseSDKMessageLine(lines[i]!, 'ref')
      if (parsed && parsed.type === 'user' && isUserInputMessage(parsed as SDKUserMessage)) {
        remaining -= 1
        if (remaining === 0) { startLine = i; break }
      }
    }
  }
  const messages: SDKMessage[] = []
  for (let i = startLine; i < before; i++) {
    const parsed = sessions.parseSDKMessageLine(lines[i]!, 'ref')
    if (parsed) messages.push(parsed)
  }
  return {
    messages: sessions.dropRecoveredEphemeralTransportErrors(messages),
    total,
    startIndex: startLine,
    endIndex: before - 1,
    hasMore: startLine > 0,
  }
}

interface Scenario {
  name: string
  raw: string
}

const utf8Multibyte = '你好，世界！这是中文多字节消息 🌏🚀 — “引号” \t tab'

function buildLargeScenario(lines: string[], options: { crlf?: boolean; trailingNewline?: boolean } = {}): string {
  const separator = options.crlf ? '\r\n' : '\n'
  const body = lines.join(separator)
  return options.trailingNewline === false ? body : `${body}${separator}`
}

const largeLines: string[] = []
for (let i = 0; i < 400; i += 1) {
  const kind = i % 7
  if (kind === 0) largeLines.push(JSON.stringify(userInput(`用户输入 #${i} ${utf8Multibyte}`)))
  else if (kind === 1) largeLines.push(JSON.stringify(assistant(`assistant 回复 #${i}`)))
  else if (kind === 2) largeLines.push(JSON.stringify(toolResult(`tool result #${i}`)))
  else if (kind === 3) largeLines.push('') // 空行：不算非空行
  else if (kind === 4) largeLines.push('   \t  ') // 纯空白行
  else if (kind === 5) largeLines.push(`{broken json line #${i}`) // 损坏行：parse 返回 null
  else largeLines.push(JSON.stringify(userInput(`第二条用户输入 #${i}`)))
}

const scenarios: Scenario[] = [
  { name: '大文件（400+ 行、含空行/损坏行/中文多字节）', raw: buildLargeScenario(largeLines) },
  { name: '大文件 CRLF 换行', raw: buildLargeScenario(largeLines, { crlf: true }) },
  { name: '末尾无换行', raw: buildLargeScenario(largeLines, { trailingNewline: false }) },
  {
    name: 'Legacy 格式行（role 无 type）与多字节混合',
    raw: buildLargeScenario([
      JSON.stringify({ role: 'user', content: `旧格式用户 ${utf8Multibyte}`, createdAt: 1 }),
      JSON.stringify(userInput('新格式用户')),
      JSON.stringify({ role: 'assistant', content: '旧格式助手', createdAt: 2 }),
      JSON.stringify(assistant('新格式助手')),
      '',
      JSON.stringify({ role: 'status', content: '旧格式状态', createdAt: 3 }),
      JSON.stringify(userInput('最后一条用户输入')),
    ]),
  },
  {
    name: '单行无换行',
    raw: JSON.stringify(userInput('只有一行')),
  },
  {
    name: '空文件',
    raw: '',
  },
  {
    name: '只有空行与空白',
    raw: '\n\n  \n\t\n',
  },
]

const optionSets: Array<{ tail?: number; turns?: number; before?: number }> = [
  { tail: 1 },
  { tail: 60 },
  { tail: 5000 },
  { before: 0 },
  { before: 1 },
  { before: 37 },
  { before: 200 },
  { before: 200, tail: 10 },
  { before: 200, tail: 500 },
  { before: 999999 },
  { turns: 1 },
  { turns: 3 },
  { turns: 50 },
  { turns: 1, before: 120 },
  { turns: 3, before: 250 },
]

describe('P0-5a a1：分页倒读与参照实现逐项一致', () => {
  for (const scenario of scenarios) {
    test(`Given ${scenario.name} When 各分页参数组合 Then 输出与整份读入参照实现一致`, () => {
      const id = nextId()
      writeSessionFile(id, scenario.raw)
      for (const opts of optionSets) {
        const expected = referencePage(scenario.raw, opts)
        const actual = sessions.getAgentSessionSDKMessages(id, opts)
        expect(actual).toEqual(expected as never)
      }
    })
  }

  test('Given 超过 64KB 块大小的长行 When 分页 Then 跨块行仍能完整解析', () => {
    // 一条很长的行要跨多个 64KB 块，倒读时首块无 '\n'，需要继续向前拼接。
    const longText = '长'.repeat(50_000) // ~150KB 的 UTF-8
    const raw = [
      JSON.stringify(userInput('开头短消息')),
      JSON.stringify(assistant(longText)),
      JSON.stringify(userInput('结尾用户输入')),
    ].join('\n') + '\n'
    const id = nextId()
    writeSessionFile(id, raw)
    for (const opts of [{ tail: 1 }, { tail: 2 }, { tail: 60 }, { turns: 1 }, { turns: 2 }, { before: 2, tail: 5 }]) {
      expect(sessions.getAgentSessionSDKMessages(id, opts)).toEqual(referencePage(raw, opts) as never)
    }
    const last = sessions.getAgentSessionSDKMessages(id, { tail: 1 })
    expect(last.messages.length).toBe(1)
    expect((last.messages[0] as { message?: { content?: Array<{ text?: string }> } }).message?.content?.[0]?.text).toBe('结尾用户输入')
  })

  test('Given 多字节字符恰好被 64KB 块边界切开 When 倒读 Then 不发生乱码或行错位', () => {
    // 用重复中文填充，使某条行的 UTF-8 字节在块边界处被截断。
    const filler = '中'.repeat(11_000) // 33000 字节
    const raw = `${JSON.stringify(userInput(filler))}\n${JSON.stringify(assistant(filler))}\n${JSON.stringify(userInput('尾'))}\n`
    const id = nextId()
    writeSessionFile(id, raw)
    for (const opts of [{ tail: 60 }, { tail: 2 }, { turns: 1 }, { turns: 2 }]) {
      expect(sessions.getAgentSessionSDKMessages(id, opts)).toEqual(referencePage(raw, opts) as never)
    }
  })

  test('Given 不存在的会话文件 When 分页 Then 返回 emptyPage', () => {
    const actual = sessions.getAgentSessionSDKMessages('missing-session', { tail: 10 })
    expect(actual).toEqual({ messages: [], total: 0, startIndex: 0, endIndex: -1, hasMore: false } as never)
  })

  test('Given 无 opts When 调用 Then 保持全量模式返回完整消息数组', () => {
    const id = nextId()
    const raw = buildLargeScenario(largeLines)
    writeSessionFile(id, raw)
    const full = sessions.getAgentSessionSDKMessages(id)
    expect(Array.isArray(full)).toBe(true)
    const expected = referencePage(raw, { tail: 0 })
    // tail:0 时 startIndex=before，messages 为空；用参照逻辑自行算全量
    const lines = raw.split('\n').filter((line) => line.trim())
    const all: SDKMessage[] = []
    for (const line of lines) {
      const parsed = sessions.parseSDKMessageLine(line, 'ref')
      if (parsed) all.push(parsed)
    }
    expect(full).toEqual(sessions.dropRecoveredEphemeralTransportErrors(all))
    void expected
  })
})

describe('P0-5a a1：countJsonlNonEmptyLines 纯字节计数与 split+trim 参照一致', () => {
  const cases: Array<{ name: string; raw: string }> = [
    { name: '空文件', raw: '' },
    { name: '只有换行', raw: '\n' },
    { name: '只有多个换行', raw: '\n\n\n' },
    { name: '单行无换行', raw: 'a' },
    { name: '单行带换行', raw: 'a\n' },
    { name: '空行夹在中间', raw: 'a\n\nb\n' },
    { name: '仅空格/制表/CR 的行', raw: '   \n\t\n \t \r\n' },
    { name: 'CRLF 多行', raw: 'a\r\n\r\nb\r\n  \r\n' },
    { name: 'Unicode 空白行（U+3000 全角空格）', raw: '\u3000\n\u3000\u3000\n' },
    { name: 'Unicode 空白行（U+00A0 NBSP）', raw: '\u00a0\n\u00a0 \t\n' },
    { name: 'Unicode 空白行与普通行混合', raw: 'a\n\u3000\n\u00a0\nb\n' },
    { name: '含 Unicode 空白但确实有内容', raw: '\u3000x\n\u00a0y\n' },
    { name: '中文多字节行', raw: '中\n文\n\u3000\n' },
    { name: '末尾无换行的非空行', raw: 'a\nb' },
    { name: '末尾无换行的空白行', raw: 'a\n\u3000' },
  ]
  for (const item of cases) {
    test(`Given ${item.name} When countJsonlNonEmptyLines Then 与 split+trim 计数一致`, () => {
      const id = nextId()
      writeSessionFile(id, item.raw)
      const filePath = configPaths.getAgentSessionMessagesPath(id)
      const expected = item.raw.split('\n').filter((line) => line.trim()).length
      expect(countJsonlNonEmptyLines(filePath)).toBe(expected)
    })
  }

  test('Given 跨 64KB 块的行含 Unicode 空白或内容 When 计数 Then 与参照一致', () => {
    const long = 'x'.repeat(70_000)
    const cases = [
      `${long}\n尾\n`,
      `${long}\u3000\n尾\n`,
      `${' '.repeat(70_000)}\u3000\n尾\n`,
      `${'\u3000'.repeat(30_000)}\n尾\n`,
      `${'\u00a0'.repeat(40_000)}\u3000\n尾\n`,
    ]
    for (const raw of cases) {
      const id = nextId()
      writeSessionFile(id, raw)
      const filePath = configPaths.getAgentSessionMessagesPath(id)
      const expected = raw.split('\n').filter((line) => line.trim()).length
      expect(countJsonlNonEmptyLines(filePath)).toBe(expected)
    }
  })
})

describe('P0-5a a3：listAgentSessions 缓存', () => {
  test('Given 新建会话 When 重复调用 listAgentSessions Then 结果反映索引变化且不互相污染', () => {
    const first = sessions.createAgentSession('缓存会话 A')
    const before = sessions.listAgentSessions(true)
    expect(before.some((item) => item.id === first.id)).toBe(true)

    const beforeCopy = [...before]
    const second = sessions.createAgentSession('缓存会话 B')
    const after = sessions.listAgentSessions(true)
    expect(after.some((item) => item.id === second.id)).toBe(true)
    // 调用方拿到的数组被原地修改，不影响后续调用结果
    before.push({ ...second, id: 'polluted' })
    const again = sessions.listAgentSessions(true)
    expect(again.some((item) => item.id === 'polluted')).toBe(false)
    expect(beforeCopy.every((item) => item.id !== second.id)).toBe(true)
  })

  test('Given 归档切换 When 调用 listAgentSessions Then 缓存立即反映', () => {
    const session = sessions.createAgentSession('归档切换')
    expect(sessions.listAgentSessions().some((item) => item.id === session.id)).toBe(true)
    sessions.updateAgentSessionMeta(session.id, { archived: true })
    expect(sessions.listAgentSessions().some((item) => item.id === session.id)).toBe(false)
    expect(sessions.listAgentSessions(true).some((item) => item.id === session.id)).toBe(true)
    sessions.updateAgentSessionMeta(session.id, { archived: false })
    expect(sessions.listAgentSessions().some((item) => item.id === session.id)).toBe(true)
  })

  test('Given 命中缓存后有待删除会话 When 入队/出队 Then 列表立即反映', () => {
    const first = sessions.createAgentSession('待删除会话 1')
    const second = sessions.createAgentSession('待删除会话 2')
    // 先暖缓存
    expect(sessions.listAgentSessions(true).map((item) => item.id)).toContain(first.id)

    deletionQueue.__setSessionDeletionQueuePathForTest(join(root, 'deletions.json'))
    deletionQueue.enqueueSessionDeletion({ sessionId: first.id, sessionIds: [first.id] })
    expect(deletionQueue.isSessionDeletionPending(first.id)).toBe(true)
    expect(sessions.listAgentSessions(true).some((item) => item.id === first.id)).toBe(false)
    expect(sessions.listAgentSessions(true).some((item) => item.id === second.id)).toBe(true)

    // 出队（删除被放弃/完成）后重新可见
    const request = deletionQueue.listSessionDeletionRequests().find((item) => item.sessionId === first.id)!
    deletionQueue.completeSessionDeletion(request.id)
    expect(sessions.listAgentSessions(true).some((item) => item.id === first.id)).toBe(true)
    deletionQueue.__setSessionDeletionQueuePathForTest(undefined)
  })
})
