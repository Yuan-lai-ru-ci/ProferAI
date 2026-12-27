import { expect, test } from 'bun:test'
import type { TerminalHost, TerminalWorkspace } from '@profer/agent-host'
import type { AgentSessionMeta } from '@profer/shared'
import { createPicker, scopedSessions } from './picker'
import { CURSOR_MARKER } from '@earendil-works/pi-tui'
import { plain } from './view'

const session = (id: string, workspaceId: string, updatedAt: number, extra: Partial<AgentSessionMeta> = {}): AgentSessionMeta =>
  ({ id, title: `会话 ${id}`, workspaceId, updatedAt, createdAt: updatedAt, ...extra })

/** 只实现 picker 会用到的那几个宿主方法。 */
function fixture(sessions: AgentSessionMeta[]) {
  const workspaces: TerminalWorkspace[] = [
    { id: 'w-a', slug: 'a', name: '项目 A' },
    { id: 'w-b', slug: 'b', name: '项目 B' },
  ]
  const host = {
    workspaces: { list: async () => workspaces },
    sessions: {
      list: async () => sessions,
      get: async (id: string) => sessions.find(s => s.id === id),
      create: async () => { throw new Error('测试不新建') },
    },
  } as unknown as TerminalHost
  const loaded: string[] = []
  let current = sessions[0]!
  const picker = createPicker(host, {
    current: () => current,
    load: async next => { loaded.push(next.id); current = next },
    insert: () => {},
    note: () => {},
    render: () => {},
  })
  return { picker, loaded }
}

const all: AgentSessionMeta[] = [
  session('a1', 'w-a', 5),
  session('a2', 'w-a', 4, { archived: true }),
  session('a3', 'w-a', 3, { draft: true }),
  session('b1', 'w-b', 2),
]

test('按工作区过滤并排除归档与草稿，按最近更新排序', () => {
  const rows = scopedSessions(all, 'mine', 'w-a')
  expect(rows.map(r => r.id)).toEqual(['a1'])
  expect(scopedSessions(all, 'all').map(r => r.id)).toEqual(['a1', 'b1'])
})

test('/resume 默认只看当前工作区，Ctrl+A 切到全部工作区且保留搜索词', async () => {
  const { picker } = fixture([...all])
  expect(await picker.open('/resume')).toBe(true)
  const mine = picker.render(100, 30).map(plain).join('\n')
  expect(mine).toContain('项目 A')
  expect(mine).not.toContain('会话 b1')
  expect(mine).not.toContain('会话 a2')
  expect(mine).not.toContain('会话 a3')
  expect(mine).toContain('Ctrl+A')

  picker.key('b')
  const found = picker.render(100, 30).map(plain).join('\n')
  // 当前范围之外的同宿主会话不进默认列表，但搜索能直接找到并标明来源。
  expect(found).toContain('会话 b1')
  expect(found).toContain('其他工作区')
  expect(found).not.toContain('会话 a2')
  picker.key('\x01') // Ctrl+A
  await Bun.sleep(10)
  const widened = picker.render(100, 30).map(plain).join('\n')
  expect(widened).toContain('会话 b1')
  expect(widened).toContain('b')
  expect(widened).toContain('全部工作区')

  picker.key('\x01')
  await Bun.sleep(10)
  expect(picker.render(100, 30).map(plain).join('\n')).toContain('项目 A')
  picker.close()
})

test('/sessions 始终是全量范围，且不因工作区切换串项目', async () => {
  const { picker } = fixture([...all])
  await picker.open('/sessions')
  const text = picker.render(100, 30).map(plain).join('\n')
  expect(text).toContain('会话 a1')
  expect(text).toContain('会话 b1')
  expect(text).not.toContain('Ctrl+A 搜索全部工作区')
  picker.close()

  await picker.open('/workspace')
  const spaces = picker.render(100, 30).map(plain).join('\n')
  expect(spaces).toContain('项目 B')
  picker.close()
})

test('只有会话列表响应 Ctrl+A，其它菜单不受影响', async () => {
  const { picker } = fixture([...all])
  await picker.open('/workspace')
  const before = picker.render(100, 30).map(plain).join('\n')
  picker.key('\x01')
  await Bun.sleep(10)
  expect(picker.render(100, 30).map(plain).join('\n')).toBe(before)
  picker.close()
})

test('只有新会话时仍停在当前工作区，Ctrl+A 切换后沿用原 ID', async () => {
  const { picker, loaded } = fixture([{ ...all[0]!, title: '新会话' }, ...all.slice(1)])
  await picker.open('/resume')
  expect(picker.render(100, 30).map(plain).join('\n')).not.toContain('会话 b1')
  expect(picker.render(100, 30).join('')).toContain(CURSOR_MARKER)
  picker.key('\x01')
  await Bun.sleep(10)
  expect(picker.render(100, 30).map(plain).join('\n')).toContain('会话 b1')
  picker.key('b1'); picker.key('\r')
  await Promise.resolve()
  expect(loaded).toEqual(['b1'])
})

test('复用 Pi 搜索输入：中间编辑、中文模糊匹配、Tab 切范围且保留关键词', async () => {
  const { picker } = fixture([session('a', 'w-a', 3, { title: '构建与验证' }), session('b', 'w-b', 2, { title: '其他' })])
  await picker.open('/resume')
  picker.key('构错证'); picker.key('\x1b[D'); picker.key('\x7f')
  const text = () => picker.render(98, 24).map(plain).join('\n')
  expect(text()).toContain('构建与验证')
  picker.key('\t'); await Bun.sleep(10)
  expect(text()).toContain('全部工作区')
  expect(text()).toContain('构证')
  expect(text()).not.toContain('会话 b')
})
