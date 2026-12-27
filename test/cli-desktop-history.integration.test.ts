import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openTerminal } from '../packages/sdk/src/embedded'
import { resolvePiTranscriptPath } from '../apps/electron/src/main/lib/pi-session-files'
import { createScriptedTransport, ModelRuntime } from '../packages/agent-provider-pi/test/pi-scripted-transport'
import { createSessionStorePaths, createSyncSessionMessageStore, createSyncSessionIndexStore } from '../packages/session-store/src'

// 仅替换模型传输。用桌面实际的 transcript 解析器和索引验证 CLI 写入，续接时保留原始 ID 与目录。
for (const layout of ['managed', 'project'] as const) {
  test.skipIf(process.platform === 'win32')(`终端与桌面历史往返 · ${layout}`, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'profer-shared-history-')))
    const configDir = join(root, 'profile'), project = join(root, 'project')
    mkdirSync(project)
    const transport = createScriptedTransport([{ textChunks: ['first-answer'] }, { textChunks: ['second-answer'] }])
    const proto = ModelRuntime.prototype as unknown as Record<string, unknown>
    const { stream, streamSimple } = proto
    const contexts: string[] = []
    const open = () => openTerminal({ configDir, channels: [{ id: 'test', name: 'local', provider: 'anthropic', apiKey: 'unused', baseUrl: 'http://127.0.0.1:1', models: [{ id: 'claude-sonnet-4-5', name: 'local', enabled: true }] }] })
    try {
      proto.stream = proto.streamSimple = (...args: Parameters<typeof transport.streamSimple>) => {
        contexts.push(JSON.stringify(args[1])); return transport.streamSimple(...args)
      }
      const host = await open()
      const first = await (async () => {
        try {
          const workspace = await host.workspaces.resolveDirectory(project)
          const session = await host.sessions.create({ workspaceId: workspace.id, ...(layout === 'managed' ? { storageLayout: 'managed' as const } : {}) })
          const run = await host.runs.start({ sessionId: session.id, requestId: crypto.randomUUID(), prompt: 'first-turn' })
          expect(await run.result()).toMatchObject({ status: 'completed' })
          return session
        } finally { await host.close() }
      })()
      const paths = createSessionStorePaths(configDir)
      const index = createSyncSessionIndexStore(() => paths.sessionsIndex)
      const meta = index.get(first.id)!
      const rootDir = layout === 'project' ? join(project, '.profer', 'sessions', first.id, 'pi') : join(configDir, 'sdk-config', 'sessions', 'pi')
      expect(meta.piSessionFile).toBeTruthy()
      expect(resolvePiTranscriptPath(meta.sdkSessionId!, meta.piSessionFile, { rootDir })).toBe(meta.piSessionFile)
      const before = readFileSync(meta.piSessionFile!, 'utf8')
      if (layout === 'project') {
        // 即使中央库存在同 ID 的其他 transcript，也不得串到项目会话。
        const other = join(configDir, 'pi-sessions'); mkdirSync(other, { recursive: true })
        writeFileSync(join(other, 'other.jsonl'), before.split('\n')[0]! + '\n')
      }
      const next = await open()
      try {
        const run = await next.runs.start({ sessionId: first.id, requestId: crypto.randomUUID(), prompt: 'second-turn' })
        expect(await run.result()).toMatchObject({ status: 'completed' })
      } finally { await next.close() }
      expect(contexts[1]).toContain('first-answer')
      expect(index.list()).toHaveLength(1)
      expect(index.get(first.id)?.sdkSessionId).toEqual(meta.sdkSessionId)
      const after = readFileSync(meta.piSessionFile!, 'utf8')
      expect(after.startsWith(before)).toBe(true)
      expect(after).toContain('second-answer')
      expect(createSyncSessionMessageStore(() => paths).read(first.id).filter(m => m.type === 'assistant')).toHaveLength(2)
    } finally {
      Object.assign(proto, { stream, streamSimple }); transport.releasePending()
      rmSync(root, { recursive: true, force: true })
    }
  }, 20000)
}
