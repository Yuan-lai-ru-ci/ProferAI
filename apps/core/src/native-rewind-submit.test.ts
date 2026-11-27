import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CoreRewindRecoverySummary, PrepareRewindPlanResult, RewindResult, SubmitAfterRewindResult } from '@profer/shared'
import { createCoreAgentRuntime } from './runtime'

test('Core rewind records undo, and rewind_submit claims one replacement run with the edited draft', async () => {
  const root = mkdtempSync(join(tmpdir(), 'core-rewind-submit-'))
  const runtime = createCoreAgentRuntime({ configDir: root, workspaceRoot: join(root, 'workspaces'), host: '127.0.0.1', port: 0, mockAgent: true })
  try {
    const session = runtime.sessions.create({ title: 'Fixture', runtime: 'pi', workspaceId: runtime.workspaces.createManaged('fixture').id })
    runtime.sessions.appendMessages(session.id, [{ type: 'user', uuid: 'original', session_id: session.id,
      parent_tool_use_id: null, message: { role: 'user', content: 'original fixture' } }])
    const call = (op: string, input: Record<string, unknown> = {}) => runtime.nativeOperations.operation(session.id, op, input)
    const rewind = async () => {
      const { plan } = await call('rewind_prepare', { target: { kind: 'session-start' }, mode: 'conversation' }) as PrepareRewindPlanResult
      const result = await call('rewind_execute', { planId: plan.planId, expectedRevision: plan.revision }) as RewindResult
      expect(result.status).toBe('committed')
      expect(runtime.sessions.readMessages(session.id)).toHaveLength(0)
      return result
    }
    const first = await rewind()
    const records = await call('rewind_recoveries') as CoreRewindRecoverySummary[]
    expect(records).toContainEqual(expect.objectContaining({ recoveryId: first.recoveryId, undoable: true }))
    const undone = await call('rewind_undo', { recoveryId: first.recoveryId, expectedRevision: first.revision }) as RewindResult
    expect(undone.status).toBe('committed')
    expect(runtime.sessions.readMessages(session.id)).toHaveLength(1)
    const second = await rewind()
    const args = { planId: second.planId, recoveryId: second.recoveryId, requestId: 'request', submissionId: 'replacement', draftId: 'original', editedText: 'edited fixture' }
    const missing = await call('rewind_submit', { ...args, statusOnly: true }) as SubmitAfterRewindResult
    expect(missing.status).toBe('failed')
    expect(runtime.listRuns()).toHaveLength(0)
    const receipt = await call('rewind_submit', args) as SubmitAfterRewindResult
    expect(receipt.status).toBe('accepted')
    const replayed = await call('rewind_submit', { ...args, statusOnly: true })
    expect(replayed).toEqual(receipt)
    expect(runtime.listRuns().map(run => run.id)).toEqual(['replacement'])
    await expect(call('rewind_submit', { ...args, editedText: 'different fixture' })).rejects.toThrow('绑定不同内容')
  } finally {
    await runtime.shutdown()
    rmSync(root, { recursive: true, force: true })
  }
})
