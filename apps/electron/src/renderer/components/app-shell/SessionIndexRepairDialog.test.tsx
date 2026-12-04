import { describe, expect, test } from 'bun:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Dialog } from '@profer/ui/primitives/dialog'
import type { SessionIndexStatus } from '@profer/shared'
import { SessionIndexRepairPanel } from './SessionIndexRepairDialog'

function render(status: SessionIndexStatus, selected?: string): string {
  return renderToStaticMarkup(
    <Dialog open>
      <SessionIndexRepairPanel
        status={status}
        selected={selected}
        busy={null}
        error={null}
        onSelect={() => {}}
        onRestore={() => {}}
        onRebuild={() => {}}
        onClose={() => {}}
      />
    </Dialog>,
  )
}

const corrupted: SessionIndexStatus = {
  status: 'corrupted',
  path: 'C:\\Users\\Administrator\\.profer\\agent-sessions.json',
  error: 'Agent 会话索引损坏且无可用备份，已阻止覆盖，请先恢复',
  backups: [
    {
      path: 'C:\\Users\\Administrator\\.profer\\agent-sessions.json.pre-snow-migration-20261117-165028.bak',
      mtimeMs: 1763369281000,
      size: 462439,
      sessions: 171,
    },
    {
      path: 'C:\\Users\\Administrator\\.profer\\agent-sessions.json.bak',
      mtimeMs: 1763400000000,
      size: 788588,
      sessions: null,
    },
  ],
}

describe('会话索引修复面板', () => {
  const legacyBackup = corrupted.backups[0]!

  test('展示损坏路径、备份候选与两条修复路径', () => {
    const html = render(corrupted, legacyBackup.path)
    expect(html).toContain('会话索引损坏')
    expect(html).toContain('agent-sessions.json')
    expect(html).toContain('171 个会话')
    expect(html).toContain('无法解析')
    expect(html).toContain('从备份恢复')
    expect(html).toContain('从消息文件重建')
    expect(html).toContain('稍后处理')
  })

  test('选中有效备份时可恢复；没有备份时只保留重建入口', () => {
    expect(render(corrupted, legacyBackup.path)).toContain('checked=""')
    const empty = render({ ...corrupted, backups: [] })
    expect(empty).toContain('没有找到备份')
    expect(empty).not.toContain('171 个会话')
  })
})
