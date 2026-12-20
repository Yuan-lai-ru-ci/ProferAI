import { describe, expect, test } from 'bun:test'
import { isInternalChipPath } from './file-change-path'

describe('isInternalChipPath', () => {
  test('preserves ordinary delivered files inside a workbench, including dotfiles', () => {
    const root = '/home/user/.profer/sessions/s1'
    for (const name of ['report.md', 'chart.png', '.env.example']) expect(isInternalChipPath(`${root}/${name}`, root)).toBe(false)
  })
  test('hides tool work areas and project runtime internals', () => {
    const root = '/home/user/project'
    for (const name of ['.context/plan.md', '.claude/settings.json', '.runtime/session', '.git/index', '.profer/sessions/s1/messages.jsonl']) expect(isInternalChipPath(`${root}/${name}`, root)).toBe(true)
  })
  test('does not treat parent directories or similarly named paths as workbench-relative', () => {
    const root = '/home/user/.profer/session-workspaces/s1'
    expect(isInternalChipPath('/home/user/.profer/agent-workspaces/other/report.md', root)).toBe(false)
    expect(isInternalChipPath(`${root}-backup/.context/plan.md`, root)).toBe(false)
  })
  test('normalizes Windows paths and hides hidden work areas', () => {
    const root = 'C:\\Users\\user\\project'
    expect(isInternalChipPath('c:/users/user/project/.context/plan.md', root)).toBe(true)
    expect(isInternalChipPath('C:\\Users\\user\\project\\report.md', root)).toBe(false)
  })
})
