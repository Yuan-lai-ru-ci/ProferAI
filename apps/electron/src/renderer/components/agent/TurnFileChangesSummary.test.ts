import { describe, expect, test } from 'bun:test'
import type { SDKMessage } from '@profer/shared'
import { buildTurnFileNameMap, collectAuthoritativeFileChanges, collectModifiedFilePaths, delegatedFilePaths, resolveVisibleFileChanges } from './TurnFileChangesSummary'

function toolUse(id: string, name: string, input: Record<string, unknown>): SDKMessage {
  return {
    type: 'assistant',
    message: {
      content: [{ type: 'tool_use', id, name, input }],
    },
  } as unknown as SDKMessage
}

function failedToolResult(toolUseId: string): SDKMessage {
  return {
    type: 'user',
    message: {
      content: [{ type: 'tool_result', tool_use_id: toolUseId, is_error: true, content: 'failed' }],
    },
  } as unknown as SDKMessage
}

function toolResultWithChanges(
  toolUseId: string,
  changes: Array<{ path: string; source: 'write' | 'edit' | 'bash' }>,
): SDKMessage {
  return {
    type: 'user',
    message: {
      content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'ok', proferFileChanges: changes }],
    },
  } as unknown as SDKMessage
}

describe('buildTurnFileNameMap', () => {
  test('maps a file read in the current turn to its absolute path', () => {
    const result = buildTurnFileNameMap([
      toolUse('read-1', 'Read', { file_path: 'D:\\profer\\workspace-files\\.context\\user-profile.md' }),
    ])

    expect(result.get('user-profile.md')).toBe('D:\\profer\\workspace-files\\.context\\user-profile.md')
  })

  test('preserves a line-number compatible source path after a Write', () => {
    const result = buildTurnFileNameMap([
      toolUse('write-1', 'Write', { file_path: '/tmp/project/src/settings.ts', content: 'export {}' }),
    ])

    expect(result.get('settings.ts')).toBe('/tmp/project/src/settings.ts')
  })

  test('does not map an ambiguous filename from different directories', () => {
    const result = buildTurnFileNameMap([
      toolUse('read-1', 'Read', { file_path: '/tmp/project-a/config.json' }),
      toolUse('read-2', 'Read', { file_path: '/tmp/project-b/config.json' }),
    ])

    expect(result.has('config.json')).toBe(false)
  })

  test('maps a lowercase Pi read to its absolute path for inline filename resolution', () => {
    const result = buildTurnFileNameMap([
      toolUse('read-1', 'read', { path: '/tmp/project/src/pi-settings.ts' }),
    ])

    expect(result.get('pi-settings.ts')).toBe('/tmp/project/src/pi-settings.ts')
  })

  test('does not map a file whose tool call failed', () => {
    const result = buildTurnFileNameMap([
      toolUse('read-1', 'Read', { file_path: '/tmp/project/missing.md' }),
      failedToolResult('read-1'),
    ])

    expect(result.has('missing.md')).toBe(false)
  })
})

describe('collectAuthoritativeFileChanges', () => {
  test('reads the main-process ledger from tool_result blocks in order', () => {
    const result = collectAuthoritativeFileChanges([
      toolResultWithChanges('write-1', [{ path: '/repo/a.ts', source: 'write' }]),
      toolResultWithChanges('bash-1', [
        { path: '/repo/b.ts', source: 'bash' },
        { path: '/repo/a.ts', source: 'bash' },
      ]),
    ])

    expect(result).toEqual(['/repo/a.ts', '/repo/b.ts'])
  })

  test('reads detached background facts from a system notice for live and persisted turns', () => {
    const notice = { type: 'system', subtype: 'background_task_notice', proferFileChanges: [{ path: '/repo/generated/report.md', source: 'bash' }] } as unknown as SDKMessage
    expect(collectAuthoritativeFileChanges([notice])).toEqual(['/repo/generated/report.md'])
    expect(collectModifiedFilePaths([notice])).toEqual(['/repo/generated/report.md'])
  })

  test('ignores turns without ledger data', () => {
    expect(collectAuthoritativeFileChanges([toolUse('write-1', 'write', { path: '/repo/a.ts' })])).toEqual([])
  })
})

describe('collectModifiedFilePaths', () => {
  test('prefers the ledger over tool_use arguments', () => {
    const result = collectModifiedFilePaths([
      toolUse('write-1', 'write', { path: '/repo/from-input.ts', content: 'a' }),
      toolResultWithChanges('write-1', [{ path: '/repo/from-ledger.ts', source: 'write' }]),
    ])

    expect(result).toEqual(['/repo/from-ledger.ts'])
  })

  test.each(['Write', 'write'])('同轮有部分账本时仍保留未覆盖的 %s/Edit 路径', (writeName) => {
    const editName = writeName === 'Write' ? 'Edit' : 'edit'
    expect(collectModifiedFilePaths([
      toolUse('write-1', writeName, { path: '/repo/input.ts' }),
      toolResultWithChanges('write-1', [{ path: '/repo/observed.ts', source: 'write' }]),
      toolUse('edit-1', editName, { path: '/repo/edited.ts' }),
      toolUse('edit-2', editName, { path: '/repo/failed.ts' }),
      failedToolResult('edit-2'),
    ])).toEqual(['/repo/observed.ts', '/repo/edited.ts'])
  })

  test('账本仅覆盖对应 tool_use_id，不覆盖同路径的其他调用', () => {
    expect(collectModifiedFilePaths([
      toolUse('write-1', 'write', { path: '/repo/input.ts' }),
      toolResultWithChanges('write-1', [{ path: '/repo/observed.ts', source: 'write' }]),
      toolUse('edit-1', 'edit', { path: '/repo/input.ts' }),
    ])).toEqual(['/repo/observed.ts', '/repo/input.ts'])
  })

  test('混合账本与回退路径按文件去重，不从 Bash 命令补路径', () => {
    expect(collectModifiedFilePaths([
      toolResultWithChanges('bash-1', [{ path: '/repo/observed.ts', source: 'bash' }]),
      toolUse('edit-1', 'Edit', { path: '/repo/observed.ts' }),
      toolUse('write-1', 'Write', { path: '/repo/other.ts' }),
      toolUse('bash-2', 'bash', { command: 'echo x > /repo/not-observed.ts' }),
    ])).toEqual(['/repo/observed.ts', '/repo/other.ts'])
  })

  test('显式空账本也覆盖对应调用，不把未发生写入的参数补成 chip', () => {
    expect(collectModifiedFilePaths([
      toolUse('write-1', 'write', { path: '/repo/not-written.ts' }),
      toolResultWithChanges('write-1', []),
      toolUse('edit-1', 'edit', { path: '/repo/edited.ts' }),
    ])).toEqual(['/repo/edited.ts'])
  })

  test('collects Pi runtime lowercase write/edit tool calls when no ledger exists', () => {
    const result = collectModifiedFilePaths([
      toolUse('write-1', 'write', { path: '/tmp/project/a.ts', content: 'a' }),
      toolUse('edit-1', 'edit', { path: '/tmp/project/b.ts', oldText: 'b', newText: 'c' }),
      toolUse('edit-2', 'edit', { path: '/tmp/project/a.ts', oldText: 'a', newText: 'b' }),
    ])

    expect(result).toEqual(['/tmp/project/a.ts', '/tmp/project/b.ts'])
  })

  test('excludes failed lowercase edit and ignores read-only tools in the changes summary', () => {
    const result = collectModifiedFilePaths([
      toolUse('read-1', 'read', { path: '/tmp/project/read.ts' }),
      toolUse('edit-1', 'edit', { path: '/tmp/project/failed.ts', oldText: 'a', newText: 'b' }),
      failedToolResult('edit-1'),
    ])

    expect(result).toEqual([])
  })

  test('never derives paths from bash command text', () => {
    const result = collectModifiedFilePaths([
      toolUse('bash-1', 'Bash', { command: `cd /repo && sed -i '' 's/a/b/' src/a.ts` }),
      toolUse('bash-2', 'Bash', { command: `curl -sS -o /dev/null -w "%{http_code}" https://example.com` }),
    ])

    expect(result).toEqual([])
  })

  test('keeps bash writes that the main process observed through snapshots', () => {
    const result = collectModifiedFilePaths([
      toolUse('bash-1', 'bash', { command: 'python3 -c "open(\'report.md\',\'w\').write(\'x\')"' }),
      toolResultWithChanges('bash-1', [{ path: '/repo/report.md', source: 'bash' }]),
    ])

    expect(result).toEqual(['/repo/report.md'])
  })
})

test('普通产物保留，内部目录隐藏；相对、绝对路径统一后去重', () => {
  expect(resolveVisibleFileChanges([
    'report.md', '/session/./report.md', 'a/../shot.png', '.context/a.md', '/session/.context/b.md',
  ], '/session', '/session')).toEqual(['/session/report.md', '/session/shot.png'])
  expect(resolveVisibleFileChanges(['src/a.ts', 'd:\\repo\\src\\A.ts'], 'D:/storage', 'D:/repo')).toEqual(['D:/repo/src/a.ts'])
  expect(resolveVisibleFileChanges(['report.md'], '/storage')).toEqual(['report.md'])
  expect(resolveVisibleFileChanges(['.context/a.md'], '/storage', '/project')).toEqual([])
})

test('current 子会话实时账本与完整重载展示相同的多文件，排除子草稿及失败写入', () => {
  const history = [toolUse('edit', 'Edit', { file_path: '/project/a.ts' }), toolUse('failed', 'write', { path: '/project/failed.ts' })]
  const live = [failedToolResult('failed'), toolResultWithChanges('edit', [
    { path: '/project/a.ts', source: 'edit' }, { path: '/project/b.ts', source: 'bash' },
    { path: '/draft/.context/temp.md', source: 'write' }, { path: '/project/a.ts', source: 'edit' },
  ])]
  const expected = ['/project/a.ts', '/project/b.ts']
  expect(delegatedFilePaths(history, live, '/draft')).toEqual(expected)
  expect(delegatedFilePaths([...history, ...live], live, '/draft')).toEqual(expected)
  expect(delegatedFilePaths([...history, ...live], [], '/draft')).toEqual(expected)
})
