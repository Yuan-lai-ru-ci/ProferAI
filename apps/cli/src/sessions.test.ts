import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readSessionIndex } from './sessions'

let configDir = ''

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'cli-sessions-'))
})

afterEach(() => {
  rmSync(configDir, { recursive: true, force: true })
})

function writeIndex(content: unknown): string {
  const path = join(configDir, 'agent-sessions.json')
  writeFileSync(path, JSON.stringify(content), 'utf-8')
  return path
}

describe('CLI 会话索引读取与主进程共用归一', () => {
  test('缺失 agentRuntime 保持缺省（不套默认值），未知遗留字段原样保留', () => {
    writeIndex({
      version: 1,
      sessions: [{ id: 's1', title: 't', createdAt: 1, updatedAt: 1, knowledgeReferences: [{ id: 'k' }] }],
    })
    const [session] = readSessionIndex({ configDir })
    expect(session?.agentRuntime).toBeUndefined()
    expect(Object.prototype.hasOwnProperty.call(session, 'agentRuntime')).toBe(false)
    // 知识库已整体移除：遗留字段不再解释，也不主动改写；读取方按未知字段忽略。
    expect(Object.prototype.hasOwnProperty.call(session, 'knowledgeReferences')).toBe(true)
  })

  test('显式 pi / claude 原样保留，旧未知值不被猜成 Pi', () => {
    writeIndex({
      version: 1,
      sessions: [
        { id: 'p', title: 'p', createdAt: 1, updatedAt: 1, agentRuntime: 'pi' },
        { id: 'c', title: 'c', createdAt: 1, updatedAt: 1, agentRuntime: 'claude' },
        { id: 'u', title: 'u', createdAt: 1, updatedAt: 1, agentRuntime: 'legacy' },
      ],
    })
    const sessions = readSessionIndex({ configDir })
    expect(sessions.map(item => item.agentRuntime as unknown)).toEqual(['pi', 'claude', 'legacy'])
  })

  test('CLI 只读：读取后不回写磁盘上的遗留字段', () => {
    const path = writeIndex({
      version: 1,
      sessions: [{ id: 's1', title: 't', createdAt: 1, updatedAt: 1, knowledgeReferences: [{ id: 'k' }] }],
    })
    const before = readFileSync(path, 'utf-8')
    readSessionIndex({ configDir })
    expect(readFileSync(path, 'utf-8')).toBe(before)
  })

  test('索引文件缺失或损坏时返回空列表', () => {
    expect(readSessionIndex({ configDir })).toEqual([])
    writeFileSync(join(configDir, 'agent-sessions.json'), '{not json', 'utf-8')
    expect(readSessionIndex({ configDir })).toEqual([])
  })
})
