import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { registerSessionStorageLayout, unregisterSessionStorageLayout } from '@profer/session-store'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 会话管理器链路间接导入 Electron；Bun 单测需提供最小主进程 mock。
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

const MAX = 256 * 1024

let root = ''
let sessionsDir = ''
let compaction: typeof import('./agent-session-compaction')
let sessions: typeof import('./agent-session-manager')
let configPaths: typeof import('./config-paths')

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'profer-compaction-test-'))
  process.env.PROFER_CONFIG_DIR = root
  const cacheKey = `${Date.now()}-${Math.random()}`
  compaction = await import(`./agent-session-compaction?compaction-test=${cacheKey}`)
  sessions = await import(`./agent-session-manager?compaction-test=${cacheKey}`)
  configPaths = await import(`./config-paths?compaction-test=${cacheKey}`)
  sessionsDir = configPaths.getAgentSessionsDir()
  mkdirSync(sessionsDir, { recursive: true })
})

afterEach(() => {
  delete process.env.PROFER_CONFIG_DIR
  if (root) rmSync(root, { recursive: true, force: true })
})

/** 真实形态：顶层 tool_use_result 携带整页 HTML，序列化后远超上限 */
function oversizedLine(marker: string): string {
  return JSON.stringify({
    type: 'user',
    message: { content: [{ type: 'tool_result', content: [{ type: 'text', text: 'M'.repeat(400 * 1024) }] }] },
    tool_use_result: { content: [{ type: 'text', text: `${marker}${'H'.repeat(400 * 1024)}` }], isError: false },
  })
}

function smallLine(text: string): string {
  return JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
}

function writeSession(name: string, lines: string[]): string {
  const path = join(sessionsDir, name)
  writeFileSync(path, lines.join('\n') + '\n', 'utf-8')
  return path
}

const readLines = (path: string): string[] => readFileSync(path, 'utf-8').split('\n').filter(Boolean)

describe('历史会话整理 · 只动超限行', () => {
  test('Given 文件含 1 条超限行 + 若干小行 When 整理 Then 只改超限行且其余逐字节不变', async () => {
    const small1 = smallLine('第一条小消息')
    const small2 = smallLine('第二条小消息')
    const big = oversizedLine('BIG-1')
    const path = writeSession('a.jsonl', [small1, big, small2])

    const result = await compaction.compactAgentSessionStorage()

    expect(result.rewrittenFiles).toBe(1)
    expect(result.rewrittenLines).toBe(1)

    const after = readLines(path)
    expect(after).toHaveLength(3)
    expect(after[0]).toBe(small1)          // 逐字节相同
    expect(after[2]).toBe(small2)          // 逐字节相同
    expect(after[1]).not.toBe(big)         // 超限行被改写
    expect(after[1]!.length).toBeLessThanOrEqual(MAX)
    expect(after.every((line) => line.length <= MAX)).toBe(true)
  })

  test('Given 全是小行 When 整理 Then 不写任何文件、不产生备份', async () => {
    const path = writeSession('small.jsonl', [smallLine('a'), smallLine('b')])
    const before = readFileSync(path, 'utf-8')

    const result = await compaction.compactAgentSessionStorage()

    expect(result.rewrittenFiles).toBe(0)
    expect(result.rewrittenLines).toBe(0)
    expect(result.backupDir).toBeUndefined()
    expect(readFileSync(path, 'utf-8')).toBe(before)
  })

  test('Given 多次超限行 When 整理 Then 全部收敛且统计正确', async () => {
    const path = writeSession('multi.jsonl', [oversizedLine('BIG-1'), smallLine('中'), oversizedLine('BIG-2')])

    const result = await compaction.compactAgentSessionStorage()

    expect(result.rewrittenLines).toBe(2)
    expect(result.charsBefore).toBeGreaterThan(800 * 1024)
    expect(result.charsAfter).toBeLessThan(result.charsBefore)
    expect(readLines(path).every((line) => line.length <= MAX)).toBe(true)
  })
})

describe('历史会话整理 · 不丢数据（本模块存在的全部意义）', () => {
  test('Given 超限行 When 整理 Then 原文可完整还原，与整理前逐字节一致', async () => {
    const line = oversizedLine('KEEP-')
    const path = writeSession('recover.jsonl', [line])

    await compaction.compactAgentSessionStorage()

    const after = readLines(path)[0]!
    expect(after.length).toBeLessThanOrEqual(MAX)

    const parsed = JSON.parse(after) as Record<string, unknown>
    expect(Array.isArray(parsed._proferBlobs)).toBe(true)

    // 关键断言：整理【没有丢数据】——还原回去必须等于整理前那一行
    const resolved = await sessions.resolveMessageBlobs(parsed as never)
    expect(JSON.stringify(resolved)).toBe(JSON.stringify(JSON.parse(line)))
  })

  test('Given 整理发生 When 看统计 Then 报出搬到独立存储的份数与字节数', async () => {
    // 同一条内容在同一行里出现两次（message.content 与顶层 tool_use_result 互为副本）
    const shared = 'M'.repeat(400 * 1024)
    const line = JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'tool_result', content: [{ type: 'text', text: shared }] }] },
      tool_use_result: { content: [{ type: 'text', text: shared }] },
    })
    writeSession('stats.jsonl', [line])

    const result = await compaction.compactAgentSessionStorage()

    expect(result.blobRefs).toBeGreaterThanOrEqual(2)   // 两处引用
    expect(result.blobCount).toBe(1)                     // 内容寻址 ⇒ 只写一份
    expect(result.blobBytes).toBeGreaterThan(0)
    // 行内降得多，但搬到独立存储的只有一份
    expect(result.charsAfter).toBeLessThan(result.charsBefore)
  })

  test('Given 预览 When 看统计 Then 也报出将要搬出的量（不写入）', async () => {
    writeSession('preview-stats.jsonl', [oversizedLine('PVE-')])
    const before = readFileSync(join(sessionsDir, 'preview-stats.jsonl'), 'utf-8')

    const preview = await compaction.previewAgentSessionCompaction()

    expect(preview.blobCount).toBeGreaterThan(0)
    expect(preview.blobBytes).toBeGreaterThan(0)
    expect(readFileSync(join(sessionsDir, 'preview-stats.jsonl'), 'utf-8')).toBe(before)
  })
})

describe('历史会话整理 · 幂等与备份', () => {
  test('Given 已整理过 When 再跑一次 Then 零改动（幂等）', async () => {
    const path = writeSession('idem.jsonl', [oversizedLine('BIG'), smallLine('小')])

    const first = await compaction.compactAgentSessionStorage()
    expect(first.rewrittenLines).toBe(1)

    const afterFirst = readFileSync(path, 'utf-8')
    const second = await compaction.compactAgentSessionStorage()

    expect(second.rewrittenFiles).toBe(0)
    expect(second.rewrittenLines).toBe(0)
    expect(readFileSync(path, 'utf-8')).toBe(afterFirst)   // 第二次完全没碰文件
  })

  test('Given 发生改写 When 检查备份 Then 备份内容等于改写前的原文', async () => {
    const original = [oversizedLine('BIG'), smallLine('小')]
    const path = writeSession('backup.jsonl', original)

    const result = await compaction.compactAgentSessionStorage()

    expect(result.backupDir).toBeDefined()
    const backupPath = join(result.backupDir!, 'backup.jsonl')
    expect(existsSync(backupPath)).toBe(true)
    expect(readFileSync(backupPath, 'utf-8')).toBe(original.join('\n') + '\n')
  })

  test('Given 整理过程 When 检查会话目录 Then 不残留临时文件', async () => {
    writeSession('tmp-check.jsonl', [oversizedLine('BIG')])

    await compaction.compactAgentSessionStorage()

    expect(readdirSync(sessionsDir).filter((n) => n.endsWith('.compact-tmp'))).toHaveLength(0)
  })
})

describe('历史会话整理 · 预览不写入', () => {
  test('Given 调用预览 When 检查磁盘 Then 文件与备份均未产生', async () => {
    const original = [oversizedLine('BIG')]
    const path = writeSession('preview.jsonl', original)

    const preview = await compaction.previewAgentSessionCompaction()

    expect(preview.rewrittenLines).toBe(1)
    expect(preview.charsBefore).toBeGreaterThan(preview.charsAfter)
    expect(readFileSync(path, 'utf-8')).toBe(original.join('\n') + '\n')   // 未改
    expect(preview.backupDir).toBeUndefined()
    expect(existsSync(join(root, 'migrations'))).toBe(false)
  })

  test('Given 预览后再执行 When 比较统计 Then 两者超限行数一致', async () => {
    writeSession('p2.jsonl', [oversizedLine('A'), oversizedLine('B')])
    const preview = await compaction.previewAgentSessionCompaction()
    const applied = await compaction.compactAgentSessionStorage()

    expect(applied.rewrittenLines).toBe(preview.rewrittenLines)
    expect(applied.charsBefore).toBe(preview.charsBefore)
  })
})


/** Whole fixture tree: includes empty dirs, unexpected tmp/backup/config and exact file bytes. */
function snapshotTree(directory: string): Array<{ path: string; kind: string; bytes?: string }> {
  const entries: Array<{ path: string; kind: string; bytes?: string }> = []
  const visit = (parent: string, relative: string) => {
    for (const name of readdirSync(parent).sort()) {
      const path = join(parent, name)
      const key = relative ? `${relative}/${name}` : name
      const stat = lstatSync(path)
      if (stat.isSymbolicLink()) entries.push({ path: key, kind: 'symlink', bytes: readlinkSync(path) })
      else if (stat.isDirectory()) { entries.push({ path: key, kind: 'directory' }); visit(path, key) }
      else entries.push({ path: key, kind: 'file', bytes: readFileSync(path).toString('base64') })
    }
  }
  visit(directory, '')
  return entries
}

describe('preview is strictly disk readonly', () => {
  test('managed + project CRLF/original bytes, duplicate UTF8 payloads, repeat statistics and whole tree are unchanged', async () => {
    const projectRoot = join(root, 'project')
    const projectSessionId = 'a2d0b071-7db3-46d8-9d55-ab87d4668a3c'
    const dataDir = join(projectRoot, '.profer', 'sessions', projectSessionId)
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(join(root, 'agent-workspaces.json'), JSON.stringify({ version: 3, workspaces: [{ id: 'preview-project', name: 'Readonly project', slug: 'preview-project', createdAt: 1, updatedAt: 1, type: 'personal', storageMode: 'project', rootPath: projectRoot }] }))
    registerSessionStorageLayout(projectSessionId, { kind: 'project', dataDir })
    try {
      const shared = '🧪原文é'.repeat(80_000)
      const unique = '第二份🔒'.repeat(65_000)
      const small = '{ "type" : "assistant", "message" : { "content" : "small untouched" } }'
      const large = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: shared }] }, tool_use_result: { original: shared } })
      const other = JSON.stringify({ type: 'assistant', payload: unique })
      const managed = join(sessionsDir, 'managed-readonly.jsonl')
      const projectFile = join(dataDir, 'messages.jsonl')
      writeFileSync(managed, `${small}\r\n${large}\r\n${small}\r\n`)
      writeFileSync(projectFile, `${large}\r\n${other}\r\n`)
      // Snapshot AFTER imports/workspace registration/fixture setup, not before module initialization.
      const before = snapshotTree(root)
      const first = await compaction.previewAgentSessionCompaction()
      expect(snapshotTree(root)).toEqual(before)
      const second = await compaction.previewAgentSessionCompaction()
      expect(snapshotTree(root)).toEqual(before)
      expect(second).toEqual(first)
      expect(first).toMatchObject({ scannedFiles: 2, rewrittenFiles: 2, rewrittenLines: 3, failedFiles: 0, errors: [], blobRefs: 5, blobCount: 2,
        blobBytes: Buffer.byteLength(shared, 'utf8') + Buffer.byteLength(unique, 'utf8') })
      expect(first.charsBefore).toBe((large.length + 1) * 2 + other.length + 1)
      expect(first.charsAfter).toBeLessThan(first.charsBefore)
      expect(first.backupDir).toBeUndefined()
      expect(readFileSync(managed, 'utf8')).toBe(`${small}\r\n${large}\r\n${small}\r\n`)
      expect(readFileSync(projectFile, 'utf8')).toBe(`${large}\r\n${other}\r\n`)
      expect(existsSync(join(root, 'blobs'))).toBe(false)
      expect(existsSync(join(projectRoot, '.profer', 'blobs'))).toBe(false)
      // Independent identity check: two distinct payloads must not collapse under a fake constant hash.
      const firstHash = createHash('sha256').update(shared, 'utf8').digest('hex')
      const secondHash = createHash('sha256').update(unique, 'utf8').digest('hex')
      expect(firstHash).not.toBe(secondHash)
      // Existing apply fixtures separately verify production writes; this dry-run never hydrates.
    } finally { unregisterSessionStorageLayout(projectSessionId) }
  })

  test('known planned bytes match production hash dedup rather than a constant fake hash', async () => {
    const first = 'é漢字'.repeat(100_000)
    const second = 'é漢字'.repeat(100_001)
    writeFileSync(join(sessionsDir, 'hashes.jsonl'), [first, second, first].map(payload => JSON.stringify({ type: 'assistant', payload })).join('\n') + '\n')
    const before = snapshotTree(root)
    const result = await compaction.previewAgentSessionCompaction()
    expect(snapshotTree(root)).toEqual(before)
    expect(result).toMatchObject({ blobCount: 2, blobRefs: 3, blobBytes: Buffer.byteLength(first, 'utf8') + Buffer.byteLength(second, 'utf8'), failedFiles: 0 })
  })

  test('existing blob bytes and valid missing references remain untouched; preview never hydrates', async () => {
    const payload = 'existing🔎'.repeat(90_000)
    const hash = createHash('sha256').update(payload, 'utf8').digest('hex')
    const objectDir = join(root, 'blobs', hash.slice(0, 2), hash.slice(2, 4))
    mkdirSync(objectDir, { recursive: true })
    writeFileSync(join(objectDir, hash), 'existing bytes intentionally do not match the digest')
    const missingHash = 'f'.repeat(64)
    const stored = JSON.stringify({ type: 'assistant', payload: 'preview', _proferBlobs: [{ path: 'payload', hash: `sha256:${missingHash}`, bytes: 10000, chars: 10000 }] })
    writeFileSync(join(sessionsDir, 'existing.jsonl'), JSON.stringify({ type: 'assistant', payload }) + '\r\n' + stored + '\r\n')
    const before = snapshotTree(root)
    const result = await compaction.previewAgentSessionCompaction()
    expect(snapshotTree(root)).toEqual(before)
    expect(result).toMatchObject({ scannedFiles: 1, rewrittenLines: 1, blobCount: 1, blobBytes: Buffer.byteLength(payload, 'utf8'), failedFiles: 0, errors: [] })
    expect(await compaction.previewAgentSessionCompaction()).toEqual(result)
    expect(snapshotTree(root)).toEqual(before)
    // Valid reference metadata is parsed only; preview is not an object-integrity or retention scan.
  })

  for (const [name, line] of [
    ['corrupt-large', '{' + 'x'.repeat(300_000)],
    ['unknown-large', JSON.stringify(['x'.repeat(300_000)])],
    ['corrupt-small', '{broken'],
    ['unknown-small', 'null'],
    ['invalid-ref-small', JSON.stringify({ type: 'assistant', _proferBlobs: [{ path: 'payload', hash: 'invalid', bytes: 4, chars: 4 }] })],
  ] as const) {
    test(`${name}: accurate per-file error, no successful rewrite and no disk mutation`, async () => {
      writeFileSync(join(sessionsDir, `${name}.jsonl`), line + '\r\n')
      const before = snapshotTree(root)
      const result = await compaction.previewAgentSessionCompaction()
      expect(snapshotTree(root)).toEqual(before)
      expect(result).toMatchObject({ scannedFiles: 1, failedFiles: 1, rewrittenFiles: 0, rewrittenLines: 0 })
      expect(result.errors).toHaveLength(1)
      expect(result.errors[0]).toContain(name)
      expect(result.errors[0]).toMatch(/JSON|MESSAGE|PAYLOAD|REF|TARGET|格式|引用|对象|消息/)
    })
  }
})


describe('preview failed files never commit counters or dedup state', () => {
  for (const reverseLines of [false, true]) {
    for (const validFirst of [false, true]) {
      test(`invalid ${reverseLines ? 'before' : 'after'} large row, shared valid file ${validFirst ? 'before' : 'after'} failed file`, async () => {
        const payload = '漢😀'.repeat(100_000)
        const valid = JSON.stringify({ type: 'user', content: payload })
        const invalid = '{broken'
        const failedRows = reverseLines ? [invalid, valid] : [valid, invalid]
        const failedName = validFirst ? 'z-failed.jsonl' : 'a-failed.jsonl'
        const validName = validFirst ? 'a-valid.jsonl' : 'z-valid.jsonl'
        const failedPath = join(sessionsDir, failedName)
        writeFileSync(failedPath, failedRows.join('\r\n') + '\r\n')
        // A failed file alone contributes no successful plan, in either line order.
        const beforeFailed = snapshotTree(root)
        const failed = await compaction.previewAgentSessionCompaction()
        expect(snapshotTree(root)).toEqual(beforeFailed)
        expect(failed).toMatchObject({ scannedFiles: 1, failedFiles: 1, rewrittenFiles: 0,
          rewrittenLines: 0, charsBefore: 0, charsAfter: 0, blobRefs: 0, blobCount: 0, blobBytes: 0 })
        writeFileSync(join(sessionsDir, validName), valid + '\r\n')
        const beforeBoth = snapshotTree(root)
        const mixed = await compaction.previewAgentSessionCompaction()
        expect(snapshotTree(root)).toEqual(beforeBoth)
        expect(mixed).toMatchObject({ scannedFiles: 2, failedFiles: 1, rewrittenFiles: 1,
          rewrittenLines: 1, charsBefore: valid.length + 1, blobRefs: 1, blobCount: 1,
          blobBytes: Buffer.byteLength(payload, 'utf8') })
        // Compare actual successful-file plan, rather than a hand-maintained codec length.
        rmSync(failedPath)
        const success = await compaction.previewAgentSessionCompaction()
        expect({ ...mixed, scannedFiles: 1, failedFiles: 0, errors: [] as string[] }).toEqual(success)
        expect(await compaction.previewAgentSessionCompaction()).toEqual(success)
      })
    }
  }
})
