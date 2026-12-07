import { expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentRuntimeQuery } from '@profer/agent-runtime'
import type { PrepareRewindPlanResult, RewindResult } from '@profer/shared'
import { readShadowTurnAttributions } from '@profer/session-store'
import { createCoreAgentRuntime } from './runtime'
import { createCoreRewindRuntime } from './rewind-runtime'
import { coreWorkspacePrimaryRoot } from './workspace-shadow-policy'

function query(turnId: string): AgentRuntimeQuery {
  return { runtime: 'pi', prompt: turnId, context: { trigger: { id: turnId } } } as AgentRuntimeQuery
}

test('Core native-operations restores Pi Shadow turns, preserves concurrent edits, exposes history, and ignores empty records', async () => {
  const root = mkdtempSync(join(tmpdir(), 'core-shadow-rewind-e2e-'))
  const config = { configDir: root, workspaceRoot: join(root, 'workspaces'), host: '127.0.0.1', port: 0, mockAgent: true }
  const runtime = createCoreAgentRuntime(config)
  try {
    const workspace = runtime.workspaces.createManaged('shadow e2e')
    const session = runtime.sessions.create({ title: 'Shadow e2e', runtime: 'pi', workspaceId: workspace.id })
    const nominalWorkdir = coreWorkspacePrimaryRoot(config, workspace)
    mkdirSync(nominalWorkdir, { recursive: true })
    const workdir = realpathSync(nominalWorkdir)
    const file = join(workdir, 'document.bin')
    const legacy = join(workdir, 'legacy.bin')
    const unchanged = join(workdir, 'unchanged.bin')
    const initial = Buffer.from([0, 1, 2, 255, 10])
    const middle = Buffer.from('middle')
    const agentWrite = Buffer.from([255, 3, 0, 128, 42])
    const second = join(workdir, 'second.bin')
    const secondBefore = Buffer.from([11, 12, 13, 14])
    const secondAfter = Buffer.from([21, 22, 23, 24])
    const userEdit = Buffer.from([9, 8, 7, 6])
    writeFileSync(file, initial)
    writeFileSync(legacy, 'legacy-before')
    writeFileSync(unchanged, 'untouched')
    writeFileSync(second, secondBefore)
    runtime.sessions.appendMessages(session.id, [
      { type: 'user', uuid: 'turn-1', session_id: session.id, parent_tool_use_id: null, message: { role: 'user', content: 'first' } },
      { type: 'assistant', uuid: 'assistant-1', session_id: session.id, parent_tool_use_id: null, message: { role: 'assistant', content: 'done' } },
      { type: 'user', uuid: 'turn-2', session_id: session.id, parent_tool_use_id: null, message: { role: 'user', content: 'second' } },
      { type: 'assistant', uuid: 'assistant-2', session_id: session.id, parent_tool_use_id: null, message: { role: 'assistant', content: 'done' } },
    ])
    const evidence = createCoreRewindRuntime(config, runtime)
    const captureTurn = async (turnId: string, mutations: Array<{ path: string; before: Uint8Array; after: Uint8Array }>) => {
      const prepared = await evidence.prepareRun(session, query(turnId), workdir)
      for (const mutation of mutations) {
        await prepared.pi.onFileMutation?.({ path: mutation.path, source: 'write', toolCallId: `tool-${turnId}-${mutation.path}`,
          before: { kind: 'file', revision: `before-${turnId}-${mutation.path}`, sha256: 'before', size: mutation.before.byteLength },
          after: { kind: 'file', revision: `after-${turnId}-${mutation.path}`, sha256: 'after', size: mutation.after.byteLength },
          beforeContent: mutation.before, afterContent: mutation.after, evidence: 'controlled-write', status: 'complete', completedAt: Date.now() })
        writeFileSync(mutation.path, mutation.after)
      }
      await prepared.finalize()
    }
    await captureTurn('turn-1', [{ path: file, before: initial, after: middle }])
    await captureTurn('turn-2', [{ path: file, before: middle, after: agentWrite }, { path: second, before: secondBefore, after: secondAfter }])

    const shadowDir = join(root, 'workspace-shadow', workspace.id)
    const attributions = readShadowTurnAttributions(shadowDir, { sessionId: session.id })
    expect(attributions.map(record => record.turnId)).toEqual(['turn-1', 'turn-2'])
    expect(attributions.map(record => record.changes.map(change => change.path))).toEqual([['document.bin'], ['document.bin', 'second.bin']])

    // Legacy checkpoint metadata exists, but native-operations must use Shadow for new-turn file history.
    runtime.sessions.updateMeta(session.id, { piFileCheckpoints: { 'old-entry': 'legacy-checkpoint' } })
    writeFileSync(legacy, 'legacy-after')
    // A concurrent user edit diverges from recorded after bytes and must be preserved.
    writeFileSync(file, userEdit)
    const call = (op: string, input: Record<string, unknown> = {}) => runtime.nativeOperations.operation(session.id, op, input)
    expect(await call('rewind_recoveries')).toEqual([])
    const { plan } = await call('rewind_prepare', { target: { kind: 'message', messageUuid: 'assistant-1' }, mode: 'both' }) as PrepareRewindPlanResult
    expect(plan.shadowTurns).toEqual(['turn-2'])
    expect(plan.files?.map(item => item.path)).toContain(file)
    const result = await call('rewind_execute', { planId: plan.planId, expectedRevision: plan.revision }) as RewindResult
    expect(result.status).toBe('committed')
    expect(readFileSync(file)).toEqual(userEdit)
    expect(readFileSync(second)).toEqual(secondBefore)
    expect(readFileSync(legacy, 'utf8')).toBe('legacy-after')
    expect(readFileSync(unchanged, 'utf8')).toBe('untouched')
    expect(await call('rewind_recoveries')).toContainEqual(expect.objectContaining({ recoveryId: result.recoveryId, undoable: false }))

    const emptySession = runtime.sessions.create({ title: 'Empty history', runtime: 'pi', workspaceId: workspace.id })
    runtime.sessions.appendMessages(emptySession.id, [
      { type: 'user', uuid: 'empty-turn', session_id: emptySession.id, parent_tool_use_id: null, message: { role: 'user', content: 'no writes' } },
      { type: 'assistant', uuid: 'empty-assistant', session_id: emptySession.id, parent_tool_use_id: null, message: { role: 'assistant', content: 'done' } },
    ])
    runtime.sessions.updateMeta(emptySession.id, { piFileCheckpoints: { 'empty-entry': 'old-format-checkpoint' } })
    const emptyCall = (op: string, input: Record<string, unknown> = {}) => runtime.nativeOperations.operation(emptySession.id, op, input)
    await expect(emptyCall('rewind_prepare', { target: { kind: 'session-start' }, mode: 'both' })).rejects.toThrow()
    expect(await emptyCall('rewind_recoveries')).toEqual([])
  } finally {
    await runtime.shutdown()
    rmSync(root, { recursive: true, force: true })
  }
})
