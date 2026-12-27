import { expect, test } from 'bun:test'
import { visibleWidth } from '@earendil-works/pi-tui'
import { plain, Transcript } from './view'

function make() {
  const view = new Transcript(false, () => 30)
  const render = () => view.render(100).map(plain).join('\n')
  view.user('先聊两句')
  return { view, render }
}

test('压缩流程系统消息以分隔条与提示展示，不显示原始 subtype', () => {
  const { view, render } = make()
  view.message({ type: 'system', subtype: 'compacting' })
  expect(render()).toContain('正在压缩上下文')
  view.message({ type: 'system', subtype: 'compact_boundary', summary: '## 摘要\n- 保留了结论' })
  expect(render()).toContain('上下文已压缩')
  expect(render()).toContain('保留了结论')
  expect(render()).not.toContain('compact_boundary')
  view.message({ type: 'system', subtype: 'compact_noop', summary: '当前上下文较小，暂时无需压缩。' })
  expect(render()).toContain('暂时无需压缩')
  view.message({ type: 'system', subtype: 'compact_skipped', message: '已有压缩在进行中。' })
  expect(render()).toContain('已有压缩在进行中')
  view.message({ type: 'system', subtype: 'status', compact_result: 'failed', compact_error: '模型不可用' })
  expect(render()).toContain('压缩失败：模型不可用')
})

test('权限拒绝与无关系统消息：前者提示、后者不占屏', () => {
  const { view, render } = make()
  const before = render().length
  view.message({ type: 'system', subtype: 'init', model: 'x' })
  expect(render().length).toBe(before)
  view.message({ type: 'system', subtype: 'permission_denied', tool_name: 'Bash', decision_reason: '规则禁止' })
  expect(render()).toContain('已拒绝 Bash：规则禁止')
})

test('历史消息里的系统细分也走同一展示，且窄屏不溢出', () => {
  const view = new Transcript(false, () => 30)
  view.user('历史')
  for (const m of [
    { type: 'system', subtype: 'compacting' },
    { type: 'system', subtype: 'compact_boundary', summary: '一段比较长的摘要 '.repeat(12) },
    { type: 'system', subtype: 'compact_noop', message: '当前上下文较小，暂时无需压缩。' },
  ]) view.message(m, true)
  for (const width of [40, 60, 90]) {
    expect(view.render(width).every(line => visibleWidth(line) <= width)).toBe(true)
  }
})
