import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import type { RewindFilePlanItem, RewindPlan } from '@profer/shared'
import { getRewindConfirmCopy, hasRewindFileChanges } from './RewindDialog'

// 设计 §8：降级成「只回退对话」必须静默执行——这条确认板曾被明令废弃，不能加回来。
const source = readFileSync(new URL('./RewindDialog.tsx', import.meta.url), 'utf8')

function plan(mode: RewindPlan['mode'], actions: RewindFilePlanItem['action'][]): RewindPlan {
  return {
    protocolVersion: 1,
    planId: 'plan',
    sessionId: 'session',
    mode,
    target: { kind: 'session-start' },
    runtime: 'claude',
    createdAt: 0,
    revision: { session: 0, files: 0, state: 0 },
    capability: {
      runtime: 'claude',
      supportsConversation: true,
      supportsFiles: true,
      supportsBoth: true,
      supportsUndo: true,
      supportsRefine: true,
      supportsSubmission: true,
    },
    files: actions.map((action, index) => ({
      itemId: `item-${index}`,
      path: `/workspace/${index}`,
      action,
      evidence: 'tracked-write',
    })),
  }
}

/**
 * 设计 §8 的 UI 约束在测试里表达：主路径只有一次确认，
 * 且文案里不能出现内部词汇或让用户判断冲突。
 */
describe('RewindDialog 确认文案', () => {
  test('无文件回退动作时不需要确认；keep/conflict 不会修改文件', () => {
    expect(hasRewindFileChanges(plan('both', []))).toBe(false)
    expect(hasRewindFileChanges(plan('both', ['keep', 'conflict']))).toBe(false)
    expect(hasRewindFileChanges(plan('conversation', ['restore', 'delete']))).toBe(false)
  })

  test('存在 restore/delete 文件动作时需要确认', () => {
    expect(hasRewindFileChanges(plan('both', ['restore']))).toBe(true)
    expect(hasRewindFileChanges(plan('both', ['delete']))).toBe(true)
  })

  test('只有一次确认：标题、说明、按钮，且不暴露内部词汇', () => {
    const copy = getRewindConfirmCopy('rewind')
    expect(copy.title).toBe('确认回退？')
    expect(copy.submitLabel).toBe('回退')
    const text = `${copy.title}${copy.description}${copy.submitLabel}`
    for (const forbidden of ['Shadow Git', 'shadow', 'commit', 'patch', 'uuid', 'UUID', '版本', '冲突', '只回退对话', '只恢复文件']) {
      expect(text).not.toContain(forbidden)
    }
  })

  test('说明同时交代「文件一起撤销」和「用户自己的修改保留」', () => {
    const copy = getRewindConfirmCopy('rewind')
    expect(copy.description).toContain('文件也一起撤销')
    expect(copy.description).toContain('你自己后来改过的内容会保留')
  })

  test('重新生成与重发沿用同一确认，只是按钮动词不同', () => {
    expect(getRewindConfirmCopy('regenerate')).toMatchObject({ title: '确认回退？', submitLabel: '回退并重新生成' })
    expect(getRewindConfirmCopy('edit-resend')).toMatchObject({ title: '确认回退？', submitLabel: '回退并重发' })
  })

  test('只回退对话的降级静默执行，不弹确认板', () => {
    const prepare = source.slice(source.indexOf('// 打开即准备'), source.indexOf('const execute ='))
    expect(prepare).toContain('if (!hasRewindFileChanges(prepared.plan)) executePlan(prepared.plan, true)')
    expect(source).toContain('open={open && plan !== null && hasRewindFileChanges(plan)}')
    expect(source).not.toContain('未找到可验证的文件恢复证据')
  })
})
