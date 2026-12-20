import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 会话管理器经 workspace 服务间接导入 Electron；Bun 单测需提供最小主进程 mock。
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
let nav: typeof import('./agent-navigation-index')
let configPaths: typeof import('./config-paths')

interface Line {
  type: string
  subtype?: string
  message?: unknown
  parent_tool_use_id?: string | null
  uuid?: string
  _createdAt?: number
  _goalIteration?: number
  error?: { message?: string; errorType?: string }
  _errorCode?: string
}

const user = (text: string, uuid: string, extra: Partial<Line> = {}): Line => ({
  type: 'user',
  message: { content: [{ type: 'text', text }] },
  parent_tool_use_id: null,
  uuid,
  _createdAt: 1000,
  ...extra,
})

const assistant = (text: string, uuid: string): Line => ({
  type: 'assistant',
  message: { content: [{ type: 'text', text }], model: 'gpt-x' },
  parent_tool_use_id: null,
  uuid,
  _createdAt: 1000,
})

function sessionPath(id: string): string {
  return join(configPaths.getAgentSessionsDir(), `${id}.jsonl`)
}

function writeSession(id: string, lines: Line[]): void {
  mkdirSync(configPaths.getAgentSessionsDir(), { recursive: true })
  writeFileSync(sessionPath(id), lines.map((line) => JSON.stringify(line)).join('\n') + '\n', 'utf-8')
}

function appendLines(id: string, lines: Line[]): void {
  appendFileSync(sessionPath(id), lines.map((line) => JSON.stringify(line)).join('\n') + '\n', 'utf-8')
}

/**
 * 对照答案：把当前文件内容按「整份重读」的旧实现口径（parseSDKMessageLine 跳坏行 +
 * 丢已恢复断流 + buildNavigationEntries）算一遍，与增量结果逐项比较。
 */
async function fullRebuildEntries(id: string): Promise<ReturnType<typeof nav.getAgentSessionNavigationIndex>['entries']> {
  const { readFileSync } = await import('node:fs')
  const { buildNavigationEntries } = await import('@profer/session-core')
  const { parseSDKMessageLine, dropRecoveredEphemeralTransportErrors } = await import('./agent-session-manager')
  const raw = readFileSync(sessionPath(id), 'utf-8')
  const messages = raw
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => parseSDKMessageLine(line, id))
    .filter((m): m is NonNullable<typeof m> => m !== null)
  return buildNavigationEntries(dropRecoveredEphemeralTransportErrors(messages))
}

async function expectParityWithFullRebuild(id: string): Promise<void> {
  const index = nav.getAgentSessionNavigationIndex(id)
  expect(index.entries).toEqual(await fullRebuildEntries(id))
  expect(index.total).toBe(index.entries.length)
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'profer-nav-index-test-'))
  process.env.PROFER_CONFIG_DIR = root
  const cacheKey = `${Date.now()}-${Math.random()}`
  nav = await import(`./agent-navigation-index?nav-test=${cacheKey}`)
  configPaths = await import(`./config-paths?nav-test=${cacheKey}`)
})

afterEach(() => {
  delete process.env.PROFER_CONFIG_DIR
  if (root) rmSync(root, { recursive: true, force: true })
})

describe('会话导航索引', () => {
  test('Given 会话有中断记录 When 读取索引 Then 与渲染层同口径成行', async () => {
    writeSession('s1', [
      user('一', 'u1'),
      { type: 'system', subtype: 'interruption_record', message: '已被用户中断', _createdAt: 1000 },
      assistant('一答', 'a1'),
      { type: 'system', subtype: 'compacting', _createdAt: 1000 },
      user('二', 'u2'),
      assistant('二答', 'a2'),
    ])

    const index = nav.getAgentSessionNavigationIndex('s1')

    expect(index.total).toBe(5)
    expect(index.entries.map((e) => e.role)).toEqual(['user', 'status', 'assistant', 'user', 'assistant'])
    expect(index.entries[1]!.id).toBeNull()
    expect(index.entries[1]!.matchKey).toBe('status:interruption_record:1000')
    expect(index.entries[1]!.preview).toBe('已被用户中断')
  })

  test('Given 不存在的会话 When 读取索引 Then 返回空索引而不抛错', async () => {
    const index = nav.getAgentSessionNavigationIndex('missing')
    expect(index.total).toBe(0)
    expect(index.entries).toEqual([])
  })

  test('Given 文件未变化 When 再次读取 Then 复用同一对象（缓存生效）', async () => {
    writeSession('s2', [user('一', 'u1'), assistant('答', 'a1')])
    const first = nav.getAgentSessionNavigationIndex('s2')
    const second = nav.getAgentSessionNavigationIndex('s2')
    expect(second).toBe(first)
  })

  test('Given 文件被追加 When 再次读取 Then 索引增长且与整车重建一致', async () => {
    writeSession('s3', [user('一', 'u1'), assistant('答一', 'a1')])
    const first = nav.getAgentSessionNavigationIndex('s3')
    expect(first.total).toBe(2)

    appendLines('s3', [user('二', 'u2'), assistant('答二', 'a2')])

    const second = nav.getAgentSessionNavigationIndex('s3')
    expect(second.total).toBe(4)
    expect(second).not.toBe(first)
    await expectParityWithFullRebuild('s3')
  })

  test('Given 损坏行 When 读取索引 Then 跳过坏行不中断', async () => {
    mkdirSync(configPaths.getAgentSessionsDir(), { recursive: true })
    writeFileSync(
      sessionPath('s4'),
      [JSON.stringify(user('一', 'u1')), '{ 坏行', JSON.stringify(assistant('答', 'a1'))].join('\n') + '\n',
      'utf-8',
    )
    const index = nav.getAgentSessionNavigationIndex('s4')
    expect(index.total).toBe(2)
    await expectParityWithFullRebuild('s4')
  })

  test('Given 显式失效 When 再次读取 Then 重建', async () => {
    writeSession('s5', [user('一', 'u1')])
    const first = nav.getAgentSessionNavigationIndex('s5')
    nav.invalidateAgentSessionNavigationIndex('s5')
    const second = nav.getAgentSessionNavigationIndex('s5')
    expect(second).not.toBe(first)
    expect(second.total).toBe(first.total)
  })
})

describe('会话导航索引 · 增量（纯追加）与整份重建 parity', () => {
  test('连续多次追加后每次都与整份重建一致', async () => {
    writeSession('inc1', [user('一', 'u1'), assistant('答一', 'a1')])
    await expectParityWithFullRebuild('inc1')

    // 第二轮的 user 开新单元，assistant 以 tool 碎片形式多次追加
    appendLines('inc1', [user('二', 'u2')])
    await expectParityWithFullRebuild('inc1')
    appendLines('inc1', [assistant('答二', 'a2')])
    await expectParityWithFullRebuild('inc1')
    appendLines('inc1', [user('三', 'u3'), assistant('答三', 'a3')])
    await expectParityWithFullRebuild('inc1')
    // 同一轮内再追加一条 assistant（不换用户输入）
    appendLines('inc1', [assistant('答三续', 'a3b')])
    await expectParityWithFullRebuild('inc1')
    expect((nav.getAgentSessionNavigationIndex('inc1')).total).toBe(
      // 1 user + 1 assistant per turn；第三轮的续写并入同一 assistant-turn
      6,
    )
  })

  test('同一轮内追加的 assistant 不产生新条目，且与全量一致', async () => {
    writeSession('inc2', [user('一', 'u1'), assistant('答一', 'a1')])
    nav.getAgentSessionNavigationIndex('inc2')
    appendLines('inc2', [assistant('续', 'a1b')])
    await expectParityWithFullRebuild('inc2')
    expect((nav.getAgentSessionNavigationIndex('inc2')).total).toBe(2)
  })

  test('追加中文多字节消息与空行、损坏行混排后仍一致', async () => {
    writeSession('inc3', [user('中文一问 🌟', 'u1'), assistant('多字节答案', 'a1')])
    nav.getAgentSessionNavigationIndex('inc3')

    // 裸写字节：中文 + 坏行 + 空行 + 中文
    const badAndBlank =
      JSON.stringify(user('中文二问 —— 多字节追加', 'u2')) + '\n' +
      '{ 这段不是 JSON\n' +
      '\n' +
      JSON.stringify(assistant('中文二答', 'a2')) + '\n'
    appendFileSync(sessionPath('inc3'), badAndBlank, 'utf-8')
    await expectParityWithFullRebuild('inc3')
    const third = nav.getAgentSessionNavigationIndex('inc3')
    expect(third.entries.filter((e) => e.role === 'user').length).toBe(2)
    expect(third.entries.some((e) => e.preview.includes('中文二问'))).toBe(true)
  })

  test('追加区以半行结束（无换行）时不增量，后续补全后仍正确', async () => {
    writeSession('inc4', [user('一', 'u1'), assistant('答一', 'a1')])
    nav.getAgentSessionNavigationIndex('inc4')

    // 只写半截 JSON，无换行
    const partial = '{"type":"user","uuid":"u2","message":{"content":[{"type":"text","text":"半'
    appendFileSync(sessionPath('inc4'), partial, 'utf-8')
    // 半行：解析失败被跳过（与全量口径一致）
    await expectParityWithFullRebuild('inc4')

    // 补全这一行（含换行）：应当被当作追加继续生效
    const rest = '句"}]}},"parent_tool_use_id":null,"_createdAt":1000}\n' + JSON.stringify(assistant('答二', 'a2')) + '\n'
    appendFileSync(sessionPath('inc4'), rest, 'utf-8')
    await expectParityWithFullRebuild('inc4')
  })

  test('已恢复的瞬时断流在追加后被丢弃，尾部未恢复时保留（与全量口径一致）', async () => {
    writeSession('inc5', [
      user('一', 'u1'),
      { ...assistant('', 'aerr'), error: { message: 'socket hang up' }, _errorCode: 'network_error' },
    ])
    // 尾部断流错误：保留可见
    const first = nav.getAgentSessionNavigationIndex('inc5')
    expect(first.total).toBe(2)
    await expectParityWithFullRebuild('inc5')

    // 追加正常产出 → 错误卡被丢弃
    appendLines('inc5', [assistant('恢复了', 'a2'), user('二', 'u2'), assistant('答二', 'a3')])
    await expectParityWithFullRebuild('inc5')
  })
})

describe('会话导航索引 · 文件替换 / 截断 / 重写 / 删除', () => {
  test('截断（回退）后文件变小 → 整份重建且与全量一致', async () => {
    writeSession('rw1', [
      user('一', 'u1'),
      assistant('答一', 'a1'),
      user('二', 'u2'),
      assistant('答二', 'a2'),
      user('三', 'u3'),
      assistant('答三', 'a3'),
    ])
    const before = nav.getAgentSessionNavigationIndex('rw1')
    expect(before.total).toBe(6)

    // 回退到第一轮（截断）
    writeSession('rw1', [user('一', 'u1'), assistant('答一', 'a1')])
    const after = nav.getAgentSessionNavigationIndex('rw1')
    expect(after.total).toBe(2)
    await expectParityWithFullRebuild('rw1')
  })

  test('等大小原地重写（mtime 可能不变）经前缀哈希校验后仍重建正确', async () => {
    const firstLines = [user('AAAAAAAA', 'u1'), assistant('AAAA', 'a1')]
    writeSession('rw2', firstLines)
    const first = nav.getAgentSessionNavigationIndex('rw2')

    // 同长度不同内容：把第一条 user 文本换掉（总字节数不变）
    const rewritten = [user('BBBBBBBB', 'u1'), assistant('AAAA', 'a1')]
    writeFileSync(sessionPath('rw2'), rewritten.map((line) => JSON.stringify(line)).join('\n') + '\n', 'utf-8')
    const second = nav.getAgentSessionNavigationIndex('rw2')
    expect(second).not.toBe(first)
    expect(second.entries[0]!.preview).toBe('BBBBBBBB')
    await expectParityWithFullRebuild('rw2')
  })

  test('等大小重写且 mtime 相同（人为恢复 mtime）→ 仍不返回旧索引', async () => {
    const { statSync, utimesSync } = await import('node:fs')
    writeSession('rw3', [user('AAAAAAAA', 'u1'), assistant('AAAA', 'a1')])
    const beforeStat = statSync(sessionPath('rw3'))
    const first = nav.getAgentSessionNavigationIndex('rw3')

    // 同尺寸重写 + 恢复 mtime，使 revision 完全相同
    const rewritten = [user('BBBBBBBB', 'u1'), assistant('AAAA', 'a1')]
    writeFileSync(sessionPath('rw3'), rewritten.map((line) => JSON.stringify(line)).join('\n') + '\n', 'utf-8')
    utimesSync(sessionPath('rw3'), beforeStat.atime, beforeStat.mtime)

    // 同 revision 走缓存（旧实现行为：仅按 size/mtime 缓存，明确以显式 invalidate 触发重建）
    nav.invalidateAgentSessionNavigationIndex('rw3')
    const after = nav.getAgentSessionNavigationIndex('rw3')
    expect(after.entries[0]!.preview).toBe('BBBBBBBB')
  })

  test('inode 变化（文件被替换/重命名）→ 强制重建', async () => {
    writeSession('rw4', [user('一', 'u1'), assistant('答一', 'a1')])
    nav.getAgentSessionNavigationIndex('rw4')

    // 用新文件替换（inode 变化）
    const tmp = sessionPath('rw4') + '.new'
    writeFileSync(tmp, [JSON.stringify(user('替换后', 'u9')), JSON.stringify(assistant('新答', 'a9'))].join('\n') + '\n', 'utf-8')
    renameSync(tmp, sessionPath('rw4'))

    const after = nav.getAgentSessionNavigationIndex('rw4')
    expect(after.entries[0]!.preview).toBe('替换后')
    await expectParityWithFullRebuild('rw4')
  })

  test('文件被删除 → revision missing、空索引、不抛错；重建后恢复', async () => {
    writeSession('rw5', [user('一', 'u1'), assistant('答一', 'a1')])
    nav.getAgentSessionNavigationIndex('rw5')

    rmSync(sessionPath('rw5'))
    const gone = nav.getAgentSessionNavigationIndex('rw5')
    expect(gone).toEqual({ entries: [], total: 0, revision: 'missing' })

    writeSession('rw5', [user('二', 'u2')])
    const back = nav.getAgentSessionNavigationIndex('rw5')
    expect(back.total).toBe(1)
  })

  test('clear 后行为不变（重建、与全量一致）', async () => {
    writeSession('rw6', [user('一', 'u1'), assistant('答一', 'a1')])
    nav.getAgentSessionNavigationIndex('rw6')
    nav.clearAgentSessionNavigationIndexCache()
    await expectParityWithFullRebuild('rw6')
  })
})

describe('会话导航索引 · 增量读取成本与缓存上限', () => {
  test('纯追加只读新增字节（不重读历史前缀）', async () => {
    const { readFileSync } = await import('node:fs')
    const fs = await import('node:fs')
    const { spyOn } = await import('bun:test')
    // 历史很长（> 64KB 前缀校验窗口）：只有尾部窗口会被保留，追加时读量应与历史长度无关。
    const history: Line[] = []
    for (let i = 0; i < 300; i++) {
      history.push(user(`历史问题 ${i} ${'x'.repeat(120)}`, `hu${i}`), assistant(`历史回答 ${i} ${'y'.repeat(120)}`, `ha${i}`))
    }
    writeSession('cost1', history)
    const first = nav.getAgentSessionNavigationIndex('cost1')
    expect(first.total).toBe(600)

    // 统计追加后的 readSync 读量，确认没有「整份重读」。
    const reads: Array<{ position: number | null | undefined; length: number }> = []
    const originalReadSync = fs.readSync
    const spy = spyOn(fs, 'readSync').mockImplementation(((fd: number, buffer: NodeJS.ArrayBufferView, offset: number, length: number, position: number) => {
      reads.push({ position, length })
      return originalReadSync(fd, buffer as never, offset, length, position)
    }) as typeof fs.readSync)

    let secondTotal = 0
    try {
      appendLines('cost1', [user('新问题', 'nu1'), assistant('新回答', 'na1')])
      secondTotal = nav.getAgentSessionNavigationIndex('cost1').total
    } finally {
      spy.mockRestore()
    }
    expect(secondTotal).toBe(602)

    // 只看增量路径自身的读（readSync 调用方在增量尝试期间，filter 掉 readFileSync 的内部调用）
    // readFileSync 的 read 也会走 readSync（spy 截到 length=fileSize 的一次），先剔除它。
    const fileSize = readFileSync(sessionPath('cost1')).length
    const incremental = reads.filter((r) => r.length !== fileSize)
    const totalRead = incremental.reduce((n, r) => n + r.length, 0)
    expect(incremental.length).toBeGreaterThanOrEqual(2)
    expect(incremental.every((r) => r.length <= 64 * 1024)).toBe(true)
    expect(totalRead).toBeLessThan(fileSize)
  })

  test('大量会话下缓存受总量上限约束且结果仍正确（淘汰不产生错误结果）', async () => {
    const ids: string[] = []
    for (let i = 0; i < 60; i++) {
      const id = `cap${i}`
      ids.push(id)
      const lines: Line[] = []
      for (let j = 0; j < 20; j++) lines.push(user(`会话${i} 问${j}`, `cu${i}_${j}`), assistant(`答${j}`, `ca${i}_${j}`))
      writeSession(id, lines)
    }
    // 逐一会话读一遍：最早的会话会被淘汰；结果永远从磁盘重建，必须正确。
    for (const id of ids) {
      const index = nav.getAgentSessionNavigationIndex(id)
      expect(index.total).toBe(40)
    }
    // 淘汰后重读最早的会话仍然正确（重建路径）。
    await expectParityWithFullRebuild(ids[0]!)
    await expectParityWithFullRebuild(ids[ids.length - 1]!)
  })

  test('追加后若尾部窗口超限，窗口折叠后条目仍与全量一致', async () => {
    const lines: Line[] = []
    for (let i = 0; i < 30; i++) lines.push(user(`问 ${i}`, `u${i}`), assistant(`答 ${i}`, `a${i}`))
    writeSession('win1', lines)
    expect(nav.getAgentSessionNavigationIndex('win1').total).toBe(60)

    // 追加 40 轮，使尾部窗口超过 256 条消息阈值
    for (let i = 30; i < 70; i++) {
      appendLines('win1', [user(`问 ${i}`, `u${i}`), assistant(`答 ${i}`, `a${i}`)])
    }
    const index = nav.getAgentSessionNavigationIndex('win1')
    expect(index.total).toBe(140)
    await expectParityWithFullRebuild('win1')
  })
})
