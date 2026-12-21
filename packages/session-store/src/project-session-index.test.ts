import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mirrorProjectSessionIndexes, restoreProjectSessionIndexes } from './project-session-index'
import type { SessionStoreWriteSample } from './write-observer'
import type { AgentSessionMeta, AgentWorkspace } from '@profer/shared'

test('项目镜像创建子目录期间根被删除，不递归重建项目', () => {
  const temporary = mkdtempSync(join(tmpdir(), 'profer-project-mirror-'))
  const root = join(temporary, 'project')
  mkdirSync(root)
  let reads = 0
  const workspace = { id: 'project', storageMode: 'project', get rootPath() {
    // usable 校验后、实际镜像前模拟用户移除项目。
    if (++reads === 4) rmSync(root, { recursive: true })
    return root
  } } as AgentWorkspace
  try {
    expect(() => mirrorProjectSessionIndexes({ version: 1, sessions: [] }, [workspace])).toThrow()
    expect(existsSync(root)).toBe(false)
  } finally { rmSync(temporary, { recursive: true, force: true }) }
})

test('项目镜像写盘回报 project-sidecar 与 project-index 字节数', () => {
  const temporary = mkdtempSync(join(tmpdir(), 'profer-project-observe-'))
  const root = join(temporary, 'project')
  mkdirSync(root)
  const workspace = { id: 'project', storageMode: 'project', rootPath: root } as AgentWorkspace
  const samples: SessionStoreWriteSample[] = []
  try {
    mirrorProjectSessionIndexes({
      version: 1,
      sessions: [{ id: 's1', title: 's1', createdAt: 1, updatedAt: 1, workspaceId: 'project', storageLayout: 'project' }],
    }, [workspace], () => new Set(), sample => samples.push(sample))
    expect(samples.map(sample => sample.kind)).toContain('project-sidecar')
    expect(samples.map(sample => sample.kind)).toContain('project-index')
    expect(samples.every(sample => sample.bytes > 0 && sample.files === 1)).toBe(true)
  } finally { rmSync(temporary, { recursive: true, force: true }) }
})

/** 真实 Pi harness 事件（与 packages/agent-provider-pi/src/harness/types.ts 对齐）。 */
function realEvent(sessionId: string, overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    eventId: 'e1',
    timestamp: 1,
    sessionId,
    goalId: 'g1',
    type: 'goal_created',
    payload: { policy: { governorMode: 'shadow', permissionMode: 'auto', maxFocusChars: 2000 } },
    ...overrides,
  }
}

describe('项目会话索引恢复：旧 v1 校验与 Pi 归属证据（真实布局）', () => {
  function project(id = 'project') {
    const temporary = mkdtempSync(join(tmpdir(), 'profer-project-restore-'))
    const root = join(temporary, 'project')
    mkdirSync(root)
    return { temporary, root, workspace: { id, storageMode: 'project', rootPath: root } as AgentWorkspace }
  }
  function sidecar(root: string, id: string, body: Record<string, unknown>) {
    const dir = join(root, '.profer', 'sessions', id)
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'session.json')
    writeFileSync(file, JSON.stringify({ id, title: id, createdAt: 1, updatedAt: 1, ...body }))
  }
  /** 真实布局：`<root>/.profer/sessions/<id>/<id>-pi-harness.jsonl`（对照 paths.ts:92）。 */
  function harness(root: string, id: string, sessionId: string, line: string = JSON.stringify(realEvent(sessionId)) + '\n') {
    const dir = join(root, '.profer', 'sessions', id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${id}-pi-harness.jsonl`), line)
  }

  test('缺标记且无证据：保留缺省，不推断成 Pi 或 Claude', () => {
    const { temporary, root, workspace } = project()
    try {
      sidecar(root, 'unknown-1', { sdkSessionId: 'sdk-x' })
      const index = { version: 1, sessions: [] as AgentSessionMeta[] }
      expect(restoreProjectSessionIndexes(index, [workspace])).toBe(true)
      expect(index.sessions[0]?.agentRuntime).toBeUndefined()
      expect(Object.prototype.hasOwnProperty.call(index.sessions[0]!, 'agentRuntime')).toBe(false)
    } finally { rmSync(temporary, { recursive: true, force: true }) }
  })

  test('缺标记 + 自己数据目录下的真实 harness 事件精确归属：判 Pi', () => {
    const { temporary, root, workspace } = project()
    try {
      sidecar(root, 'pi-1', {})
      harness(root, 'pi-1', 'pi-1')
      const index = { version: 1, sessions: [] as AgentSessionMeta[] }
      restoreProjectSessionIndexes(index, [workspace])
      expect(index.sessions[0]?.agentRuntime).toBe('pi')
    } finally { rmSync(temporary, { recursive: true, force: true }) }
  })

  test('不再扫描用户项目的 pi-sessions：项目根的 pi-sessions 原生文件不能作证', () => {
    const { temporary, root, workspace } = project()
    try {
      sidecar(root, 'native-only', { sdkSessionId: 'sess-native' })
      const dir = join(root, 'pi-sessions')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'any-name.jsonl'), JSON.stringify({ type: 'session', version: 3, id: 'sess-native', timestamp: new Date(0).toISOString(), cwd: root }) + '\n')
      const index = { version: 1, sessions: [] as AgentSessionMeta[] }
      restoreProjectSessionIndexes(index, [workspace])
      expect(index.sessions[0]?.agentRuntime).toBeUndefined()
    } finally { rmSync(temporary, { recursive: true, force: true }) }
  })

  test('不再扫描 blobs：旧的 .profer/blobs 下同名 harness 不能作证', () => {
    const { temporary, root, workspace } = project()
    try {
      sidecar(root, 'blobs-only', {})
      const dir = join(root, '.profer', 'blobs')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'blobs-only-pi-harness.jsonl'), JSON.stringify(realEvent('blobs-only')) + '\n')
      const index = { version: 1, sessions: [] as AgentSessionMeta[] }
      restoreProjectSessionIndexes(index, [workspace])
      expect(index.sessions[0]?.agentRuntime).toBeUndefined()
    } finally { rmSync(temporary, { recursive: true, force: true }) }
  })

  test('别的会话的 harness 文件不能作证', () => {
    const { temporary, root, workspace } = project()
    try {
      sidecar(root, 'foreign', {})
      harness(root, 'foreign', 'another-session')
      const index = { version: 1, sessions: [] as AgentSessionMeta[] }
      restoreProjectSessionIndexes(index, [workspace])
      expect(index.sessions[0]?.agentRuntime).toBeUndefined()
    } finally { rmSync(temporary, { recursive: true, force: true }) }
  })

  test('空文件 / 损坏行 / 非法 version / 非法 type 都不能作证', () => {
    const { temporary, root, workspace } = project()
    try {
      const cases: Array<[string, string]> = [
        ['empty', ''],
        ['broken', '{not json\n'],
        ['bad-version', JSON.stringify(realEvent('bad-version', { version: 2 })) + '\n'],
        ['bad-type', JSON.stringify(realEvent('bad-type', { type: 'run_started' })) + '\n'],
        ['no-payload', JSON.stringify(realEvent('no-payload', { payload: undefined })) + '\n'],
        ['bad-session-type', JSON.stringify(realEvent('bad-session-type', { sessionId: 42 })) + '\n'],
      ]
      for (const [id, line] of cases) {
        sidecar(root, id, {})
        harness(root, id, id, line)
      }
      const index = { version: 1, sessions: [] as AgentSessionMeta[] }
      restoreProjectSessionIndexes(index, [workspace])
      for (const [id] of cases) {
        expect(index.sessions.find(item => item.id === id)?.agentRuntime).toBeUndefined()
      }
    } finally { rmSync(temporary, { recursive: true, force: true }) }
  })

  test('harness 是 symlink（哪怕指向根内合法文件）都不能作证', () => {
    const { temporary, root, workspace } = project()
    try {
      sidecar(root, 'link-1', {})
      harness(root, 'link-1', 'link-1')
      const dir = join(root, '.profer', 'sessions', 'link-1')
      // 移到别处并用 symlink 指回来
      const target = join(dir, 'link-1-pi-harness.jsonl')
      const moved = join(temporary, 'moved.jsonl')
      writeFileSync(moved, JSON.stringify(realEvent('link-1')) + '\n')
      rmSync(target)
      symlinkSync(moved, target)
      const index = { version: 1, sessions: [] as AgentSessionMeta[] }
      restoreProjectSessionIndexes(index, [workspace])
      expect(index.sessions[0]?.agentRuntime).toBeUndefined()
    } finally { rmSync(temporary, { recursive: true, force: true }) }
  })

  test('harness symlink 指向项目根外：同样不能作证', () => {
    const { temporary, root, workspace } = project()
    const external = mkdtempSync(join(tmpdir(), 'profer-external-'))
    try {
      sidecar(root, 'link-2', {})
      const dir = join(root, '.profer', 'sessions', 'link-2')
      mkdirSync(dir, { recursive: true })
      const outside = join(external, 'outside.jsonl')
      writeFileSync(outside, JSON.stringify(realEvent('link-2')) + '\n')
      symlinkSync(outside, join(dir, 'link-2-pi-harness.jsonl'))
      const index = { version: 1, sessions: [] as AgentSessionMeta[] }
      restoreProjectSessionIndexes(index, [workspace])
      expect(index.sessions[0]?.agentRuntime).toBeUndefined()
    } finally {
      rmSync(external, { recursive: true, force: true })
      rmSync(temporary, { recursive: true, force: true })
    }
  })

  test('显式 claude 原样保留，即使存在 Pi 证据也不改绑', () => {
    const { temporary, root, workspace } = project()
    try {
      sidecar(root, 'claude-1', { agentRuntime: 'claude' })
      harness(root, 'claude-1', 'claude-1')
      const index = { version: 1, sessions: [] as AgentSessionMeta[] }
      restoreProjectSessionIndexes(index, [workspace])
      expect(index.sessions[0]?.agentRuntime).toBe('claude')
    } finally { rmSync(temporary, { recursive: true, force: true }) }
  })

  test('显式 pi 原样保留', () => {
    const { temporary, root, workspace } = project()
    try {
      sidecar(root, 'pi-explicit', { agentRuntime: 'pi' })
      const index = { version: 1, sessions: [] as AgentSessionMeta[] }
      restoreProjectSessionIndexes(index, [workspace])
      expect(index.sessions[0]?.agentRuntime).toBe('pi')
    } finally { rmSync(temporary, { recursive: true, force: true }) }
  })

  test('项目侧 v1 的非法 runtime 类型/未知值条目被拒绝，不进入索引也不被猜成 Pi', () => {
    const { temporary, root, workspace } = project()
    try {
      sidecar(root, 'bad-1', { agentRuntime: 42 })
      sidecar(root, 'bad-2', { agentRuntime: 'legacy-engine' })
      sidecar(root, 'ok-1', { agentRuntime: 'claude' })
      const index = { version: 1, sessions: [] as AgentSessionMeta[] }
      restoreProjectSessionIndexes(index, [workspace])
      expect(index.sessions.map(item => item.id)).toEqual(['ok-1'])
      expect(index.sessions[0]?.agentRuntime).toBe('claude')
    } finally { rmSync(temporary, { recursive: true, force: true }) }
  })

  test('真实 pi-harness 事件夹具：goal_created 事件结构被接受', () => {
    const { temporary, root, workspace } = project()
    try {
      sidecar(root, 'goal-1', {})
      harness(root, 'goal-1', 'goal-1', JSON.stringify(realEvent('goal-1')) + '\n' + JSON.stringify(realEvent('goal-1', { eventId: 'e2', type: 'goal_paused', payload: { reason: 'user' } })) + '\n')
      const index = { version: 1, sessions: [] as AgentSessionMeta[] }
      restoreProjectSessionIndexes(index, [workspace])
      expect(index.sessions[0]?.agentRuntime).toBe('pi')
    } finally { rmSync(temporary, { recursive: true, force: true }) }
  })
})
