import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FileWriteFact, PiFileMutationEvidence, PiFileVersion } from '@profer/agent-provider-pi'
import { createAcpFileRecorder, rewindAcpFiles } from './acp-file-rewind'

const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'acp-file-rewind-')))
  const configDir = join(root, 'config')
  const cwd = join(root, 'project')
  mkdirSync(configDir)
  mkdirSync(cwd)
  return {
    root,
    configDir,
    cwd,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

function manifestPath(configDir: string, sessionId: string, userUuid: string) {
  return join(configDir, 'acp-file-rewind', sha(sessionId), 'turns', `${sha(userUuid)}.json`)
}

function blobPath(configDir: string, sessionId: string, content: string) {
  return join(configDir, 'acp-file-rewind', sha(sessionId), 'blobs', sha(content))
}

function versionFor(content: string | null, mode = 0o644): PiFileVersion {
  if (content === null) return { kind: 'absent', revision: 'absent' }
  const bytes = Buffer.from(content)
  return {
    kind: 'file' as const,
    revision: `sha256:${sha(bytes)}`,
    sha256: sha(bytes),
    size: bytes.byteLength,
    mode: 0o100000 | mode,
  }
}

function mutation(
  path: string,
  before: string | null,
  after: string | null,
  toolCallId = 'tool-1',
  overrides: Partial<PiFileMutationEvidence> = {},
): PiFileMutationEvidence {
  return {
    path,
    source: 'edit',
    toolCallId,
    before: versionFor(before),
    after: versionFor(after),
    ...(before !== null ? { beforeContent: new Uint8Array(Buffer.from(before)) } : {}),
    ...(after !== null ? { afterContent: new Uint8Array(Buffer.from(after)) } : {}),
    evidence: 'controlled-write',
    status: 'complete',
    completedAt: Date.now(),
    ...overrides,
  }
}

describe('ACP 主 cwd 逐轮文件回退', () => {
  test('恢复修改、删除新建文件并重建被删文件，提交发生在文件恢复之后', async () => {
    const f = fixture()
    try {
      const modified = join(f.cwd, 'a.txt')
      const created = join(f.cwd, 'new.txt')
      const deleted = join(f.cwd, 'old.txt')
      writeFileSync(modified, 'before', 'utf-8')
      chmodSync(modified, 0o644)
      writeFileSync(deleted, 'gone', 'utf-8')
      chmodSync(deleted, 0o644)
      const recorder = createAcpFileRecorder(f.configDir, 'session-1', f.cwd, 'user-1')

      writeFileSync(modified, 'after', 'utf-8')
      recorder.observe(mutation(modified, 'before', 'after', 'call-1'))
      writeFileSync(created, 'fresh', 'utf-8')
      recorder.observe(mutation(created, null, 'fresh', 'call-2', { source: 'write' }))
      unlinkSync(deleted)
      recorder.observe(mutation(deleted, 'gone', null, 'call-3'))

      let committed = 0
      const result = await rewindAcpFiles(f.configDir, 'session-1', f.cwd, ['user-1'], true, async () => {
        committed += 1
        expect(readFileSync(modified, 'utf-8')).toBe('before')
        expect(existsSync(created)).toBe(false)
        expect(readFileSync(deleted, 'utf-8')).toBe('gone')
        return 42
      })
      expect(result).toBe(42)
      expect(committed).toBe(1)
      expect(readFileSync(modified, 'utf-8')).toBe('before')
      expect(existsSync(created)).toBe(false)
      expect(readFileSync(deleted, 'utf-8')).toBe('gone')
      expect(existsSync(manifestPath(f.configDir, 'session-1', 'user-1'))).toBe(false)
    } finally { f.cleanup() }
  })

  test('多轮同路径按逆序恢复，部分回退保留其余轮次备份', async () => {
    const f = fixture()
    try {
      const file = join(f.cwd, 'chain.txt')
      writeFileSync(file, 'zero', 'utf-8')
      chmodSync(file, 0o644)
      const first = createAcpFileRecorder(f.configDir, 'session-2', f.cwd, 'user-1')
      writeFileSync(file, 'one', 'utf-8')
      first.observe(mutation(file, 'zero', 'one', 'call-1'))
      const second = createAcpFileRecorder(f.configDir, 'session-2', f.cwd, 'user-2')
      writeFileSync(file, 'two', 'utf-8')
      second.observe(mutation(file, 'one', 'two', 'call-2'))

      await rewindAcpFiles(f.configDir, 'session-2', f.cwd, ['user-2'], true, async () => 'ok')
      expect(readFileSync(file, 'utf-8')).toBe('one')
      expect(existsSync(manifestPath(f.configDir, 'session-2', 'user-1'))).toBe(true)
      expect(existsSync(manifestPath(f.configDir, 'session-2', 'user-2'))).toBe(false)

      await rewindAcpFiles(f.configDir, 'session-2', f.cwd, ['user-1'], true, async () => 'ok')
      expect(readFileSync(file, 'utf-8')).toBe('zero')
      expect(existsSync(manifestPath(f.configDir, 'session-2', 'user-1'))).toBe(false)
    } finally { f.cleanup() }
  })

  test('两轮一起回退按新到旧还原到最早写前状态', async () => {
    const f = fixture()
    try {
      const file = join(f.cwd, 'both.txt')
      writeFileSync(file, 'start', 'utf-8')
      chmodSync(file, 0o644)
      const first = createAcpFileRecorder(f.configDir, 'session-3', f.cwd, 'u1')
      writeFileSync(file, 'middle', 'utf-8')
      first.observe(mutation(file, 'start', 'middle', 'c1'))
      const second = createAcpFileRecorder(f.configDir, 'session-3', f.cwd, 'u2')
      writeFileSync(file, 'end', 'utf-8')
      second.observe(mutation(file, 'middle', 'end', 'c2'))

      await rewindAcpFiles(f.configDir, 'session-3', f.cwd, ['u1', 'u2'], true, async () => undefined)
      expect(readFileSync(file, 'utf-8')).toBe('start')
    } finally { f.cleanup() }
  })

  test('同一轮多次写同一文件只保留最早写前与最新写后', async () => {
    const f = fixture()
    try {
      const file = join(f.cwd, 'twice.txt')
      writeFileSync(file, 'v0', 'utf-8')
      chmodSync(file, 0o644)
      const recorder = createAcpFileRecorder(f.configDir, 'session-4', f.cwd, 'u1')
      writeFileSync(file, 'v1', 'utf-8')
      recorder.observe(mutation(file, 'v0', 'v1', 'c1'))
      writeFileSync(file, 'v2', 'utf-8')
      recorder.observe(mutation(file, 'v1', 'v2', 'c2'))

      await rewindAcpFiles(f.configDir, 'session-4', f.cwd, ['u1'], true, async () => undefined)
      expect(readFileSync(file, 'utf-8')).toBe('v0')
    } finally { f.cleanup() }
  })

  test('同一轮写入链不连续时安全拒绝且不提交', async () => {
    const f = fixture()
    try {
      const file = join(f.cwd, 'broken-chain.txt')
      writeFileSync(file, 'v1', 'utf-8')
      const recorder = createAcpFileRecorder(f.configDir, 'session-5', f.cwd, 'u1')
      writeFileSync(file, 'v2', 'utf-8')
      recorder.observe(mutation(file, 'v0', 'v1', 'c1'))
      recorder.observe(mutation(file, 'other', 'v2', 'c2'))
      let committed = false
      await expect(rewindAcpFiles(f.configDir, 'session-5', f.cwd, ['u1'], true, async () => {
        committed = true
      })).rejects.toThrow('无法安全回退')
      expect(committed).toBe(false)
      expect(readFileSync(file, 'utf-8')).toBe('v2')
    } finally { f.cleanup() }
  })

  test('后续用户修改文件时拒绝覆盖且预检失败不改任何文件', async () => {
    const f = fixture()
    try {
      const a = join(f.cwd, 'a.txt')
      const b = join(f.cwd, 'b.txt')
      writeFileSync(a, 'a0', 'utf-8')
      writeFileSync(b, 'b0', 'utf-8')
      const recorder = createAcpFileRecorder(f.configDir, 'session-6', f.cwd, 'u1')
      writeFileSync(a, 'a1', 'utf-8')
      recorder.observe(mutation(a, 'a0', 'a1', 'c1'))
      writeFileSync(b, 'b1', 'utf-8')
      recorder.observe(mutation(b, 'b0', 'b1', 'c2'))
      writeFileSync(b, 'user-edit', 'utf-8')

      let committed = false
      await expect(rewindAcpFiles(f.configDir, 'session-6', f.cwd, ['u1'], true, async () => {
        committed = true
      })).rejects.toThrow('无法安全恢复')
      expect(committed).toBe(false)
      expect(readFileSync(a, 'utf-8')).toBe('a1')
      expect(readFileSync(b, 'utf-8')).toBe('user-edit')
      expect(existsSync(manifestPath(f.configDir, 'session-6', 'u1'))).toBe(true)

      writeFileSync(b, 'b1', 'utf-8')
      await rewindAcpFiles(f.configDir, 'session-6', f.cwd, ['u1'], true, async () => 'retried')
      expect(readFileSync(a, 'utf-8')).toBe('a0')
      expect(readFileSync(b, 'utf-8')).toBe('b0')
      expect(existsSync(manifestPath(f.configDir, 'session-6', 'u1'))).toBe(false)
    } finally { f.cleanup() }
  })

  test('恢复文件权限位，后续改权限也会被判定为修改', async () => {
    const f = fixture()
    try {
      const file = join(f.cwd, 'mode.txt')
      writeFileSync(file, 'before', 'utf-8')
      chmodSync(file, 0o751)
      const recorder = createAcpFileRecorder(f.configDir, 'session-7', f.cwd, 'u1')
      writeFileSync(file, 'after', 'utf-8')
      chmodSync(file, 0o640)
      const evidence = mutation(file, 'before', 'after', 'c1')
      evidence.before = versionFor('before', 0o751)
      evidence.after = versionFor('after', 0o640)
      recorder.observe(evidence)

      chmodSync(file, 0o600)
      await expect(rewindAcpFiles(f.configDir, 'session-7', f.cwd, ['u1'], true, async () => 'no'))
        .rejects.toThrow('无法安全恢复')
      chmodSync(file, 0o640)
      await rewindAcpFiles(f.configDir, 'session-7', f.cwd, ['u1'], true, async () => 'yes')
      expect(readFileSync(file, 'utf-8')).toBe('before')
      expect(lstatSync(file).mode & 0o7777).toBe(0o751)
    } finally { f.cleanup() }
  })

  test('目标或父路径出现软链接时记录阻断并拒绝恢复，不碰目录外文件', async () => {
    const f = fixture()
    try {
      const outside = join(f.root, 'outside.txt')
      writeFileSync(outside, 'secret', 'utf-8')
      const file = join(f.cwd, 'a.txt')
      writeFileSync(file, 'before', 'utf-8')
      const recorder = createAcpFileRecorder(f.configDir, 'session-8', f.cwd, 'u1')
      writeFileSync(file, 'after', 'utf-8')
      recorder.observe(mutation(file, 'before', 'after', 'c1'))
      unlinkSync(file)
      symlinkSync(outside, file)

      let committed = false
      await expect(rewindAcpFiles(f.configDir, 'session-8', f.cwd, ['u1'], true, async () => {
        committed = true
      })).rejects.toThrow('软链接')
      expect(committed).toBe(false)
      expect(lstatSync(file).isSymbolicLink()).toBe(true)
      expect(readFileSync(outside, 'utf-8')).toBe('secret')

      const linkDir = join(f.cwd, 'link-dir')
      symlinkSync(f.root, linkDir)
      const recorder2 = createAcpFileRecorder(f.configDir, 'session-8b', f.cwd, 'u2')
      recorder2.observe(mutation(join(linkDir, 'outside.txt'), 'secret', 'changed', 'c2'))
      await expect(rewindAcpFiles(f.configDir, 'session-8b', f.cwd, ['u2'], true, async () => 'no'))
        .rejects.toThrow('无法安全回退')
      expect(readFileSync(outside, 'utf-8')).toBe('secret')
    } finally { f.cleanup() }
  })

  test('越出主 cwd 的写入被阻断并拒绝恢复', async () => {
    const f = fixture()
    try {
      const outside = join(f.root, 'outside.txt')
      writeFileSync(outside, 'outside', 'utf-8')
      const recorder = createAcpFileRecorder(f.configDir, 'session-9', f.cwd, 'u1')
      recorder.observe(mutation(join(f.cwd, '..', 'outside.txt'), 'outside', 'changed', 'c1'))
      let committed = false
      await expect(rewindAcpFiles(f.configDir, 'session-9', f.cwd, ['u1'], true, async () => {
        committed = true
      })).rejects.toThrow('无法安全回退')
      expect(committed).toBe(false)
      expect(readFileSync(outside, 'utf-8')).toBe('outside')
    } finally { f.cleanup() }
  })

  test('缺少备份内容、备份损坏、清单损坏都安全拒绝', async () => {
    const f = fixture()
    try {
      const file = join(f.cwd, 'a.txt')
      writeFileSync(file, 'before', 'utf-8')
      const recorder = createAcpFileRecorder(f.configDir, 'session-10', f.cwd, 'u1')
      writeFileSync(file, 'after', 'utf-8')
      recorder.observe(mutation(file, 'before', 'after', 'c1'))

      const beforeBlob = blobPath(f.configDir, 'session-10', 'before')
      writeFileSync(beforeBlob, 'tampered', 'utf-8')
      await expect(rewindAcpFiles(f.configDir, 'session-10', f.cwd, ['u1'], true, async () => 'no'))
        .rejects.toThrow('备份')
      expect(readFileSync(file, 'utf-8')).toBe('after')

      unlinkSync(beforeBlob)
      await expect(rewindAcpFiles(f.configDir, 'session-10', f.cwd, ['u1'], true, async () => 'no'))
        .rejects.toThrow('备份')

      writeFileSync(manifestPath(f.configDir, 'session-10', 'u1'), '{broken', 'utf-8')
      await expect(rewindAcpFiles(f.configDir, 'session-10', f.cwd, ['u1'], true, async () => 'no'))
        .rejects.toThrow('备份清单损坏')

      const record = {
        version: 1,
        userUuid: 'u1',
        cwd: f.cwd,
        createdAt: 1,
        updatedAt: 1,
        entries: [{
          relativePath: '../outside.txt',
          status: 'recorded',
          before: { kind: 'absent' },
          after: { kind: 'absent' },
          toolCallIds: ['c1'],
          sources: ['edit'],
          updatedAt: 1,
        }],
        blocked: [],
      }
      writeFileSync(manifestPath(f.configDir, 'session-10', 'u1'), JSON.stringify(record), 'utf-8')
      await expect(rewindAcpFiles(f.configDir, 'session-10', f.cwd, ['u1'], true, async () => 'no'))
        .rejects.toThrow('路径无效')
    } finally { f.cleanup() }
  })

  test('未备份或不受支持的事实阻断恢复，受控事实补齐同一工具调用后可恢复', async () => {
    const f = fixture()
    try {
      const file = join(f.cwd, 'a.txt')
      writeFileSync(file, 'before', 'utf-8')
      const blocked = createAcpFileRecorder(f.configDir, 'session-11', f.cwd, 'u1')
      blocked.observe(mutation(file, 'before', 'after', 'c1', { status: 'unsupported', reason: '采集失败' }))
      await expect(rewindAcpFiles(f.configDir, 'session-11', f.cwd, ['u1'], true, async () => 'no'))
        .rejects.toThrow('无法安全回退')

      const light = createAcpFileRecorder(f.configDir, 'session-11', f.cwd, 'u2')
      const fact: FileWriteFact = { path: file, source: 'edit' }
      light.observe('c2', fact)
      await expect(rewindAcpFiles(f.configDir, 'session-11', f.cwd, ['u2'], true, async () => 'no'))
        .rejects.toThrow('无法安全回退')

      writeFileSync(file, 'after', 'utf-8')
      light.observe('c2', mutation(file, 'before', 'after', 'c2'))
      await rewindAcpFiles(f.configDir, 'session-11', f.cwd, ['u2'], true, async () => 'ok')
      expect(readFileSync(file, 'utf-8')).toBe('before')
    } finally { f.cleanup() }
  })

  test('commit 失败时回滚已恢复的文件并保留备份以便重试', async () => {
    const f = fixture()
    try {
      const modified = join(f.cwd, 'a.txt')
      const created = join(f.cwd, 'new.txt')
      const deleted = join(f.cwd, 'old.txt')
      writeFileSync(modified, 'before', 'utf-8')
      writeFileSync(deleted, 'old', 'utf-8')
      const recorder = createAcpFileRecorder(f.configDir, 'session-12', f.cwd, 'u1')
      writeFileSync(modified, 'after', 'utf-8')
      recorder.observe(mutation(modified, 'before', 'after', 'c1'))
      writeFileSync(created, 'fresh', 'utf-8')
      recorder.observe(mutation(created, null, 'fresh', 'c2'))
      unlinkSync(deleted)
      recorder.observe(mutation(deleted, 'old', null, 'c3'))

      await expect(rewindAcpFiles(f.configDir, 'session-12', f.cwd, ['u1'], true, async () => {
        throw new Error('commit failed')
      })).rejects.toThrow('commit failed')
      expect(readFileSync(modified, 'utf-8')).toBe('after')
      expect(readFileSync(created, 'utf-8')).toBe('fresh')
      expect(existsSync(deleted)).toBe(false)
      expect(existsSync(manifestPath(f.configDir, 'session-12', 'u1'))).toBe(true)

      await rewindAcpFiles(f.configDir, 'session-12', f.cwd, ['u1'], true, async () => 'ok')
      expect(readFileSync(modified, 'utf-8')).toBe('before')
      expect(existsSync(created)).toBe(false)
      expect(readFileSync(deleted, 'utf-8')).toBe('old')
    } finally { f.cleanup() }
  })

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('恢复中途写入失败时回滚先前已恢复的文件', async () => {
    const f = fixture()
    try {
      const first = join(f.cwd, 'a.txt')
      const lockedDir = join(f.cwd, 'locked')
      const second = join(lockedDir, 'b.txt')
      mkdirSync(lockedDir)
      writeFileSync(first, 'a-before', 'utf-8')
      writeFileSync(second, 'b-before', 'utf-8')
      const recorder = createAcpFileRecorder(f.configDir, 'session-13', f.cwd, 'u1')
      writeFileSync(first, 'a-after', 'utf-8')
      recorder.observe(mutation(first, 'a-before', 'a-after', 'c1'))
      writeFileSync(second, 'b-after', 'utf-8')
      recorder.observe(mutation(second, 'b-before', 'b-after', 'c2'))
      chmodSync(lockedDir, 0o500)

      let committed = false
      try {
        await expect(rewindAcpFiles(f.configDir, 'session-13', f.cwd, ['u1'], true, async () => {
          committed = true
        })).rejects.toThrow()
      } finally {
        chmodSync(lockedDir, 0o700)
      }
      expect(committed).toBe(false)
      expect(readFileSync(first, 'utf-8')).toBe('a-after')
      expect(readFileSync(second, 'utf-8')).toBe('b-after')
      expect(existsSync(manifestPath(f.configDir, 'session-13', 'u1'))).toBe(true)

      await rewindAcpFiles(f.configDir, 'session-13', f.cwd, ['u1'], true, async () => 'ok')
      expect(readFileSync(first, 'utf-8')).toBe('a-before')
      expect(readFileSync(second, 'utf-8')).toBe('b-before')
    } finally { f.cleanup() }
  })

  test('restoreFiles=false 只提交历史并清理备份，不碰文件', async () => {
    const f = fixture()
    try {
      const file = join(f.cwd, 'a.txt')
      writeFileSync(file, 'before', 'utf-8')
      const recorder = createAcpFileRecorder(f.configDir, 'session-14', f.cwd, 'u1')
      writeFileSync(file, 'after', 'utf-8')
      recorder.observe(mutation(file, 'before', 'after', 'c1'))
      recorder.observe('c2', { path: file, source: 'bash' })

      let committed = false
      await rewindAcpFiles(f.configDir, 'session-14', f.cwd, ['u1'], false, async () => {
        committed = true
        return 'done'
      })
      expect(committed).toBe(true)
      expect(readFileSync(file, 'utf-8')).toBe('after')
      expect(existsSync(manifestPath(f.configDir, 'session-14', 'u1'))).toBe(false)
      expect(existsSync(blobPath(f.configDir, 'session-14', 'before'))).toBe(false)
      expect(existsSync(blobPath(f.configDir, 'session-14', 'after'))).toBe(false)
    } finally { f.cleanup() }
  })

  test('观察顺序与轻量事实边界：先写后补齐可恢复，仅轻量事实被阻断', async () => {
    const f = fixture()
    try {
      const file = join(f.cwd, 'a.txt')
      writeFileSync(file, 'before', 'utf-8')
      const recorder = createAcpFileRecorder(f.configDir, 'session-15', f.cwd, 'u1')
      writeFileSync(file, 'after', 'utf-8')
      recorder.observe('call-1', mutation(file, 'before', 'after', 'call-1'))
      recorder.observe('call-1', { path: file, source: 'edit' })
      await rewindAcpFiles(f.configDir, 'session-15', f.cwd, ['u1'], true, async () => 'ok')
      expect(readFileSync(file, 'utf-8')).toBe('before')
    } finally { f.cleanup() }
  })

  test('重复创建同一轮记录器被拒绝，未知用户 UUID 直接提交且重复 UUID 被拒绝', async () => {
    const f = fixture()
    try {
      const file = join(f.cwd, 'a.txt')
      writeFileSync(file, 'x', 'utf-8')
      createAcpFileRecorder(f.configDir, 'session-16', f.cwd, 'u1')
      expect(() => createAcpFileRecorder(f.configDir, 'session-16', f.cwd, 'u1')).toThrow('已存在')
      await expect(rewindAcpFiles(f.configDir, 'session-16', f.cwd, ['u1', 'u1'], true, async () => 'no'))
        .rejects.toThrow('重复')
      const result = await rewindAcpFiles(f.configDir, 'session-16', f.cwd, ['unknown-user'], true, async () => 'ok')
      expect(result).toBe('ok')
      expect(readFileSync(file, 'utf-8')).toBe('x')
      expect(existsSync(manifestPath(f.configDir, 'session-16', 'u1'))).toBe(true)
    } finally { f.cleanup() }
  })

  test('回退备份目录出现软链接时拒绝读取且不碰文件', async () => {
    const f = fixture()
    try {
      const file = join(f.cwd, 'a.txt')
      writeFileSync(file, 'before', 'utf-8')
      const recorder = createAcpFileRecorder(f.configDir, 'session-17', f.cwd, 'u1')
      writeFileSync(file, 'after', 'utf-8')
      recorder.observe(mutation(file, 'before', 'after', 'c1'))
      const sessionDir = join(f.configDir, 'acp-file-rewind', sha('session-17'))
      const moved = join(f.root, 'moved-turns')
      mkdirSync(moved)
      rmSync(join(sessionDir, 'turns'), { recursive: true, force: true })
      symlinkSync(moved, join(sessionDir, 'turns'))
      await expect(rewindAcpFiles(f.configDir, 'session-17', f.cwd, ['u1'], true, async () => 'no'))
        .rejects.toThrow('安全的目录')
      expect(readFileSync(file, 'utf-8')).toBe('after')
    } finally { f.cleanup() }
  })
})
