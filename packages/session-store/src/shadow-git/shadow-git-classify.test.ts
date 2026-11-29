import { describe, expect, test } from 'bun:test'
import { classifyShadowChange } from './reverse-patch'
import type { ShadowTurnChange } from './attribution'

function change(overrides: Partial<ShadowTurnChange> = {}): ShadowTurnChange {
  return {
    rootId: 'root-1',
    path: 'a.ts',
    absolutePath: '/tmp/root-1/a.ts',
    status: 'modified',
    attribution: 'confirmed',
    evidenceSeq: [1],
    ...overrides,
  }
}

const record = { partial: false }
const partialRecord = { partial: true }

describe('classifyShadowChange（计划与执行共用的记录级判定）', () => {
  test('没有受控写入证据：跳过，不撤', () => {
    expect(classifyShadowChange(record, change({ attribution: 'unconfirmed' }))).toEqual({ kind: 'skip', reason: 'unconfirmed-change' })
  })

  test('根是本轮才纳入采集：跳过，不能删整棵树', () => {
    expect(classifyShadowChange(record, change({ rootIntroduced: true }))).toEqual({ kind: 'skip', reason: 'root-introduced' })
  })

  test('采集时跳过该路径：跳过，树里的缺失不是删除证据', () => {
    expect(classifyShadowChange(record, change({ status: 'deleted', captureSkipped: 'file-too-large' })))
      .toEqual({ kind: 'skip', reason: 'capture-skipped' })
  })

  test('partial 记录下的新增：跳过，只恢复不删除', () => {
    expect(classifyShadowChange(partialRecord, change({ status: 'added' }))).toEqual({ kind: 'skip', reason: 'partial-evidence' })
  })

  test('新增但写入前已存在：保留（用户自己建的文件）', () => {
    expect(classifyShadowChange(record, change({ status: 'added', preexisting: true })))
      .toEqual({ kind: 'keep-current', reason: 'preexisting-file' })
  })

  test('新增且无前置内容：删除（撤销 agent 新建）', () => {
    expect(classifyShadowChange(record, change({ status: 'added' }))).toEqual({ kind: 'delete', reason: 'restored-verbatim' })
  })

  test('修改：交给执行阶段做文件级判定（恢复或合并）', () => {
    expect(classifyShadowChange(record, change())).toEqual({ kind: 'restore', reason: 'restored-verbatim' })
  })

  test('deleted 也先判为 restore，由执行阶段决定恢复还是放弃', () => {
    expect(classifyShadowChange(record, change({ status: 'deleted' }))).toEqual({ kind: 'restore', reason: 'restored-verbatim' })
  })

  test('规则优先级：证据 > 根 > 跳过 > partial > preexisting', () => {
    const all = change({ attribution: 'unconfirmed', rootIntroduced: true, captureSkipped: 'symlink', status: 'added', preexisting: true })
    expect(classifyShadowChange(partialRecord, all).reason).toBe('unconfirmed-change')
  })
})
