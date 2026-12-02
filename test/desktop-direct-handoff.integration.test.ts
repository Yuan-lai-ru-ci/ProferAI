import { expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SDKMessage } from '../packages/shared/src'

// Two successive writers, not two live runtimes: create the previous desktop Core's
// managed/project layouts, shut it down, then use the actual local desktop store.
test('desktop direct opens managed and project histories from the former bundled Core without rewriting the transcript', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'profer-desktop-handoff-'))
  const root = join(sandbox, 'config')
  const project = join(sandbox, 'project')
  const env = { PROFER_CONFIG_DIR: root, PROFER_DEV: '1', HOME: sandbox, USERPROFILE: sandbox }
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  Object.assign(process.env, env)
  try {
    mkdirSync(root); mkdirSync(project)
    const { createCoreAgentRuntime } = await import('../apps/core/src/runtime')
    const { acquireCoreExecutionLock } = await import('../packages/session-store/src/execution-lock')
    const config = { host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'agent-workspaces'), desktopWorkspaceIndexPath: join(root, 'agent-workspaces.json'), desktopWorkspaceIndexWritable: true, mockAgent: true }
    const release = acquireCoreExecutionLock(root)
    const sessions: { id: string; workspaceId: string; title: string; transcript: string; bytes: Buffer }[] = []
    try {
      const core = createCoreAgentRuntime(config)
      try {
        const managed = core.workspaces.createManaged('Managed project')
        const bound = core.workspaces.bindProject({ rootPath: project }).workspace
        for (const ws of [managed, bound]) {
          const title = `Before upgrade: ${ws.name}`
          const { id } = core.sessions.create({ title, workspaceId: ws.id, runtime: 'pi' })
          core.sessions.appendMessages(id, [{ type: 'assistant', message: { content: [{ type: 'text', text: title }] } } as SDKMessage])
          const transcript = ws.id === managed.id ? join(root, 'agent-sessions', `${id}.jsonl`) : join(project, '.profer', 'sessions', id, 'messages.jsonl')
          sessions.push({ id, workspaceId: ws.id, title, transcript, bytes: readFileSync(transcript) })
        }
        expect(() => acquireCoreExecutionLock(root)).toThrow()
      } finally { await core.shutdown() }
    } finally { release() }
    const releaseDesktop = acquireCoreExecutionLock(root)
    try {
      const desktop = await import('../apps/electron/src/main/lib/agent-session-manager')
      for (const s of sessions) {
        expect(desktop.getAgentSessionMeta(s.id)).toMatchObject({ workspaceId: s.workspaceId, title: s.title })
        expect(desktop.getAgentSessionSDKMessages(s.id)).toMatchObject([{ message: { content: [{ type: 'text', text: s.title }] } }])
        desktop.updateAgentSessionMeta(s.id, { title: `After upgrade: ${s.id}` })
        expect(desktop.getAgentSessionMeta(s.id)?.title).toBe(`After upgrade: ${s.id}`)
        expect(readFileSync(s.transcript).equals(s.bytes)).toBe(true)
      }
    } finally { releaseDesktop() }
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value
    }
    rmSync(sandbox, { recursive: true, force: true })
  }
})
