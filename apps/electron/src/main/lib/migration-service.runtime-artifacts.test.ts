// 本文件验收旧桌面 writer；新核默认与归属保护由 Core 专项测试覆盖。
process.env.PROFER_LOCAL_CORE_MODE = 'legacy'

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import AdmZip from 'adm-zip'
import { AgentExecutionRejectedError } from '@profer/shared'
import { createAgentSession, updateAgentSessionMeta } from './agent-session-manager'
import { createAgentWorkspace, listAgentWorkspaces } from './agent-workspace-manager'
import {
  __testRewriteRuntimeCwd,
  __testSdkProjectKey,
  exportDataV2,
  parseImportFile,
} from './migration-service'
import {
  getAgentSessionMessagesPath,
  getAgentSessionsIndexPath,
  getSdkConfigDir,
} from './config-paths'

const originalConfigDir = process.env.PROFER_CONFIG_DIR
let root = ''
let secondaryRoot = ''

interface RuntimeArtifactsManifestView {
  claudeProjects: Array<{ sessionId: string; runtime?: string }>
  piSessions: Array<{ sessionId: string; runtime?: string }>
}

interface ImportedSessionView {
  id: string
  title?: string
  agentRuntime?: string
  piSessionFile?: string
  workspaceId?: string
  sdkSessionId?: string
}

function writeJsonl(path: string, values: unknown[]): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${values.map((value) => JSON.stringify(value)).join('\n')}\n`, 'utf-8')
}

/** 当前版本只允许新建 Pi 会话；所有 Pi 夹具通过真实创建口产生。 */
function createSession(sdkSessionId: string): { id: string; workspaceId: string; workspaceSlug: string } {
  const suffix = sdkSessionId.replace(/[^a-z0-9]/gi, '-')
  const workspace = createAgentWorkspace(`Migration pi ${suffix}`)
  const session = createAgentSession('pi session', undefined, workspace.id, undefined, 'pi')
  updateAgentSessionMeta(session.id, { sdkSessionId })
  writeJsonl(getAgentSessionMessagesPath(session.id), [{ type: 'user', message: 'pi metadata' }])
  return { id: session.id, workspaceId: workspace.id, workspaceSlug: workspace.slug }
}

/**
 * 旧历史文件夹具：直接写索引落一条退役 Claude 记录，模拟只能看/导出、不能执行的存量历史。
 * 不能用 createAgentSession(..., 'claude') 伪造，那正是当前版本要拒绝的入口。
 */
function writeLegacyClaudeIndexEntry(input: {
  id: string
  workspaceId: string
  sdkSessionId: string
  title?: string
}): void {
  const indexPath = getAgentSessionsIndexPath()
  const current = existsSync(indexPath)
    ? JSON.parse(readFileSync(indexPath, 'utf-8')) as { version?: number; sessions: Array<Record<string, unknown>> }
    : { version: 1, sessions: [] }
  current.sessions.push({
    id: input.id,
    title: input.title ?? '旧 Claude 历史',
    workspaceId: input.workspaceId,
    agentRuntime: 'claude',
    agentRuntimeLocked: true,
    sdkSessionId: input.sdkSessionId,
    createdAt: 1,
    updatedAt: 1,
  })
  writeFileSync(indexPath, JSON.stringify(current, null, 2), 'utf-8')
  writeJsonl(getAgentSessionMessagesPath(input.id), [{ type: 'user', message: 'claude metadata' }])
}

function readIndexSessions(): ImportedSessionView[] {
  return (JSON.parse(readFileSync(getAgentSessionsIndexPath(), 'utf-8')) as { sessions: ImportedSessionView[] }).sessions
}

/** 旧 Claude 原生 transcript 不得在 sdk-config/projects 下被重建。 */
function hasClaudeProjectTranscript(sessionId: string): boolean {
  const projectsDir = join(getSdkConfigDir(), 'projects')
  if (!existsSync(projectsDir)) return false
  return readdirSync(projectsDir).some((dir) => existsSync(join(projectsDir, dir, `${sessionId}.jsonl`)))
}

afterEach(() => {
  if (originalConfigDir === undefined) delete process.env.PROFER_CONFIG_DIR
  else process.env.PROFER_CONFIG_DIR = originalConfigDir
  if (root) rmSync(root, { recursive: true, force: true })
  if (secondaryRoot) rmSync(secondaryRoot, { recursive: true, force: true })
  root = ''
  secondaryRoot = ''
})

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'profer-migration-runtime-test-'))
  process.env.PROFER_CONFIG_DIR = root
})

describe('migration runtime artifacts', () => {
  test('exports the selected Pi native transcript and records Pi metadata; legacy Claude entries are not executable', async () => {
    const pi = createSession('pi-export-id')
    const skipped = createSession('pi-not-exported')
    // 旧 Claude 历史文件夹具：记录可读、可导出，但索引里的 claude 不能经创建接口复活。
    const legacyClaudeId = 'legacy-claude-export-id'
    writeLegacyClaudeIndexEntry({
      id: legacyClaudeId,
      workspaceId: pi.workspaceId,
      sdkSessionId: 'claude-export-id',
    })

    writeJsonl(join(getSdkConfigDir(), 'sessions', 'pi', '2026-08-31_pi-export-id.jsonl'), [
      { type: 'session', id: 'pi-export-id', cwd: root },
    ])
    writeJsonl(join(getSdkConfigDir(), 'sessions', 'pi', '2026-08-31_pi-not-exported.jsonl'), [
      { type: 'session', id: 'pi-not-exported', cwd: root },
    ])

    // 新建退役引擎会话必须被拒绝，且不留下任何索引记录。
    expect(() => createAgentSession('退役引擎会话', undefined, pi.workspaceId, undefined, 'claude'))
      .toThrow(AgentExecutionRejectedError)
    expect(readIndexSessions().some((session) => session.title === '退役引擎会话')).toBe(false)

    const outputPath = join(root, 'migration.profer-backup')
    await exportDataV2({
      mode: 'personal',
      components: ['sessions'],
      workspaceSelections: [{ workspaceId: pi.workspaceId }],
      sessionIds: [pi.id, legacyClaudeId],
      outputPath,
    })

    const zip = new AdmZip(outputPath)
    const manifest = JSON.parse(zip.readAsText('manifest.json')) as { runtimeArtifacts?: RuntimeArtifactsManifestView }
    const names = zip.getEntries().map((entry) => entry.entryName)

    // 旧历史文件夹具只是可读记录：导出不会再拾取 Claude 原生级，也不冒充 Pi。
    expect(names).not.toContain('runtime/claude/claude-export-id.jsonl')
    expect(manifest.runtimeArtifacts?.claudeProjects ?? []).toEqual([])
    expect(manifest.runtimeArtifacts?.piSessions).toEqual([
      expect.objectContaining({ sessionId: 'pi-export-id', runtime: 'pi' }),
    ])
    expect(names).toContain('runtime/pi/pi-export-id.jsonl')
    expect(names).not.toContain(`sessions/agent/${skipped.id}.jsonl`)
  })

  test('imports Pi artifacts into the mapped workspace and rebinds Pi metadata; legacy Claude history stays read-only', async () => {
    const pi = createSession('pi-import-id')
    const legacyClaudeId = 'legacy-claude-import-id'
    writeLegacyClaudeIndexEntry({
      id: legacyClaudeId,
      workspaceId: pi.workspaceId,
      sdkSessionId: 'claude-import-id',
    })
    writeJsonl(join(getSdkConfigDir(), 'sessions', 'pi', '2026-08-31_pi-import-id.jsonl'), [
      { type: 'session', id: 'pi-import-id', cwd: root },
    ])

    // 旧 Claude 历史不可新建可执行会话：确认拒绝，不静默降级为 Pi。
    expect(() => createAgentSession('旧引擎新会话', undefined, pi.workspaceId, undefined, 'claude'))
      .toThrow(AgentExecutionRejectedError)

    const archivePath = join(root, 'round-trip.profer-backup')
    await exportDataV2({
      mode: 'personal',
      components: ['sessions'],
      workspaceSelections: [{ workspaceId: pi.workspaceId }],
      outputPath: archivePath,
    })

    secondaryRoot = mkdtempSync(join(tmpdir(), 'profer-migration-import-test-'))
    process.env.PROFER_CONFIG_DIR = secondaryRoot
    const preview = await parseImportFile(archivePath)
    await import('./migration-service').then(({ confirmImport }) => confirmImport({
      tempDir: preview.tempDir,
      manifest: preview.manifest,
      pathMappings: {},
    }))

    const imported = readIndexSessions()
    const importedPi = imported.find((session) => session.id === pi.id)
    const importedLegacyClaude = imported.find((session) => session.id === legacyClaudeId)
    const importedPiWorkspace = listAgentWorkspaces().find((workspace) => workspace.id === importedPi?.workspaceId)

    expect(importedPi?.agentRuntime).toBe('pi')
    expect(importedPi?.piSessionFile).toBe(join(getSdkConfigDir(), 'sessions', 'pi', 'pi-import-id.jsonl'))
    expect(existsSync(importedPi?.piSessionFile ?? '')).toBe(true)
    const importedPiTranscript = JSON.parse(readFileSync(importedPi?.piSessionFile ?? '', 'utf-8').trim()) as { cwd?: string }
    expect(importedPiTranscript.cwd).toContain(secondaryRoot)

    // 旧 Claude 历史文件夹具：导入后只保留元数据，不写 Claude 原生 transcript，也不变成 Pi 会话。
    expect(importedLegacyClaude?.agentRuntime).toBe('claude')
    expect(importedLegacyClaude?.sdkSessionId).toBe('claude-import-id')
    expect(importedLegacyClaude?.workspaceId).toBe(importedPi?.workspaceId)
    expect(importedPiWorkspace).toBeDefined()
    expect(imported.filter((session) => session.agentRuntime === 'claude')).toHaveLength(1)
    expect(hasClaudeProjectTranscript('claude-import-id')).toBe(false)
    expect(imported.some((session) => session.title === '旧引擎新会话')).toBe(false)
  })

  test('rewrites cwd on every valid runtime JSONL record without changing malformed lines', () => {
    const filePath = join(root, 'runtime.jsonl')
    writeFileSync(filePath, `${JSON.stringify({ type: 'system', cwd: 'C:/old' })}\nnot-json\n${JSON.stringify({ type: 'message', cwd: 'C:/old', text: 'x' })}\n`, 'utf-8')

    __testRewriteRuntimeCwd(filePath, 'C:/new/session')

    const lines = readFileSync(filePath, 'utf-8').trimEnd().split('\n')
    expect(JSON.parse(lines[0]!).cwd).toBe('C:/new/session')
    expect(lines[1]).toBe('not-json')
    expect(JSON.parse(lines[2]!).cwd).toBe('C:/new/session')
  })

  test('uses a stable bounded SDK project key for long paths', () => {
    const path = `C:/Users/test/${'nested/'.repeat(80)}session`
    const first = __testSdkProjectKey(path)
    const second = __testSdkProjectKey(path)

    expect(first).toBe(second)
    expect(first.length).toBeLessThanOrEqual(240)
    expect(first).toMatch(/-[0-9a-z]+$/)
  })

  test('parseImportFile exposes a runtime artifact manifest from the generated archive', async () => {
    const session = createSession('pi-preview-id')
    const piPath = join(getSdkConfigDir(), 'sessions', 'pi', '2026-08-31_pi-preview-id.jsonl')
    writeJsonl(piPath, [{ type: 'session', id: 'pi-preview-id', cwd: root }])

    const outputPath = join(root, 'preview.profer-backup')
    await exportDataV2({
      mode: 'personal',
      components: ['sessions'],
      workspaceSelections: [{ workspaceId: session.workspaceId }],
      outputPath,
    })

    const preview = await parseImportFile(outputPath)
    expect(preview.manifest.runtimeArtifacts?.piSessions).toEqual([
      expect.objectContaining({ sessionId: 'pi-preview-id', runtime: 'pi' }),
    ])
    expect(existsSync(outputPath)).toBe(true)
    expect(basename(outputPath)).toBe('preview.profer-backup')
  })
})
