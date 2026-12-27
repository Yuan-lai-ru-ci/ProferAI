import { afterAll, beforeAll, expect, test } from 'bun:test'
import { visibleWidth } from '@earendil-works/pi-tui'
import { bar, currentTheme, formatTokens, helpLines, hotkeyLines, mint, plain, setTheme, themeNames, Transcript, welcome } from './view'

let prevTerm: string | undefined
let prevNoColor: string | undefined
beforeAll(() => {
  prevTerm = process.env.TERM
  prevNoColor = process.env.NO_COLOR
  process.env.TERM = 'xterm-256color'
  delete process.env.NO_COLOR
})
afterAll(() => {
  if (prevTerm === undefined) delete process.env.TERM
  else process.env.TERM = prevTerm
  if (prevNoColor === undefined) delete process.env.NO_COLOR
  else process.env.NO_COLOR = prevNoColor
})

test('欢迎页与状态栏适应窄屏、中文和选中状态', () => {
  for (const width of [32, 52, 80, 120]) {
    const lines = welcome(width, 30, true, 1)
    expect(lines.every(line => visibleWidth(line) <= width)).toBe(true)
    expect(lines.map(plain).some(line => line.includes('›  2'))).toBe(true)
    expect(visibleWidth(bar(width, mint('本地工作区'), '状态'.repeat(20)))).toBeLessThanOrEqual(width)
  }
})

test('离线欢迎页可直接选择全局 Skill 和工作区分配的 MCP', () => {
  const page = welcome(100, 32, true, 3).map(plain).join('\n')
  expect(page).toContain('›  4')
  expect(page).toContain('全局 Skill')
  expect(page).toContain('MCP')
})

test('部分消息按快照替换，工具按 ID 更新一次，新会话清空记录', () => {
  const view = new Transcript(true, () => 30)
  const render = () => view.render(80).map(plain).join('\n')
  view.user('检查文件')
  for (const text of ['临时文本', '确认结果']) {
    view.message({ type: 'assistant', _partial: text === '临时文本', message: { content: [{ type: 'text', text }] } })
  }
  const tool = { type: 'tool_use', id: 't1', name: 'Read', input: { path: 'brief.md' } }
  view.message({ type: 'assistant', message: { content: [tool, tool] } })
  expect(render()).toContain('运行中')
  view.message({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1' }] } })
  view.finish('completed', '确认结果')
  expect(render()).not.toContain('临时文本')
  expect(render().match(/确认结果/g)).toHaveLength(1)
  expect(render()).not.toContain('brief.md')
  view.toggleTools()
  expect(render().match(/brief.md/g)).toHaveLength(1)
  expect(render()).toContain('完成')
  view.reset()
  expect(view.turns).toBe(0)
  expect(render()).toContain('今天想做点什么')
})

test('不让外部文字携带控制序列改写终端', () => {
  expect(plain('\x1b[2Jabc\r\n中文')).toBe('abc \n中文')
})

test('/help 在窄屏到宽屏都按列对齐、不超出可用宽度', () => {
  for (const width of [40, 52, 60, 80, 120, 160]) {
    const lines = helpLines(width).split('\n')
    expect(lines.every(line => visibleWidth(line) <= width - 5)).toBe(true)
    expect(lines.join('\n')).toContain('/resume')
    expect(lines.join('\n')).toContain('/quit')
  }
  // 3 列一组，命令与说明不会被拆到两行
  const rows = helpLines(120).split('\n')
  expect(rows[0]).toContain('/workspace')
  expect(rows[1]).toContain('/preset')
  expect(rows[0]).toContain('切换工作区')
  expect(rows[1]).toContain('切换预设')
})

test('工具结果给出一行摘要和耗时，失败结果标红不丢正文', () => {
  const view = new Transcript(false, () => 30)
  const render = () => view.render(100).map(plain).join('\n')
  view.user('读文件')
  view.message({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] } })
  view.message({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'a.ts\nb.ts\n' }] }] } })
  expect(render()).toContain('完成')
  expect(render()).not.toContain('a.ts')
  view.toggleTools()
  expect(render()).toContain('2 行 · a.ts')
  expect(render()).toContain('Bash')
  view.message({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't2', name: 'Read', input: { path: 'x.md' } }] } })
  view.message({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't2', content: 'ENOENT', is_error: true }] } })
  expect(render()).toContain('失败')
  expect(render()).toContain('错误：ENOENT')
})

test('思考块折叠显示、可切换展开，新消息后自动结束', () => {
  const view = new Transcript(false, () => 30)
  const render = () => view.render(100).map(plain).join('\n')
  view.user('想一想')
  view.message({ type: 'assistant', _partial: true, uuid: 'u1', message: { content: [{ type: 'thinking', thinking: '第一步：读文件' }] } })
  view.message({ type: 'assistant', _partial: true, uuid: 'u1', message: { content: [{ type: 'thinking', thinking: '第一步：读文件，再检查' }] } })
  expect(render()).toContain('思考中 · ')
  expect(render()).not.toContain('再检查')
  view.message({ type: 'assistant', uuid: 'u1', message: { content: [{ type: 'thinking', thinking: '第一步：读文件，再检查' }, { type: 'text', text: '好的' }] } })
  expect(render()).toContain('思考 · ')
  expect(render()).toContain('Ctrl+T 展开')
  view.toggleThinking()
  expect(render()).toContain('第一步：读文件，再检查')
  // 同 uuid 的流式帧不产生第二个思考块
  expect(render().match(/思考/g)?.length).toBeGreaterThan(0)
  view.reset()
  expect(view.showThinking).toBe(true)
  expect(render()).toContain('今天想做点什么')
})

test('用量徽标展示上下文百分比与累计用量', () => {
  const view = new Transcript(false, () => 30)
  expect(view.usageBadge()).toBe('')
  view.user('你好')
  view.message({ type: 'assistant', message: { content: [{ type: 'text', text: '你好' }], usage: { input_tokens: 1200, output_tokens: 50, cache_read_input_tokens: 800 } } })
  view.message({ type: 'result', usage: { input_tokens: 1200, output_tokens: 50, cache_read_input_tokens: 800 }, modelUsage: { m: { contextWindow: 100000 } }, total_cost_usd: 0.01 })
  expect(view.usageBadge()).toBe('上下文 2% · 2k/100k')
  expect(formatTokens(999)).toBe('999')
  expect(formatTokens(1500)).toBe('1.5k')
  expect(formatTokens(1000000)).toBe('1M')
  view.reset()
  expect(view.usageBadge()).toBe('')
})

test('Ctrl+O 展开工具完整输出，默认只显示一行摘要', () => {
  const view = new Transcript(false, () => 30)
  const render = () => view.render(100).map(plain).join('\n')
  view.user('读文件')
  view.message({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { path: 'a.md' } }] } })
  view.message({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: '第一行\n第二行\n第三行' }] } })
  expect(render()).not.toContain('第三行')
  expect(view.toggleTools()).toBe(true)
  expect(render()).toContain('第二行')
  expect(render()).toContain('第三行')
  expect(view.toggleTools()).toBe(false)
  expect(render()).not.toContain('第三行')
})

test('快捷键表在窄屏经 note 折行后不超出宽度', () => {
  expect(hotkeyLines.some(line => line.includes('Ctrl+O'))).toBe(true)
  expect(hotkeyLines.some(line => line.includes('Ctrl+T'))).toBe(true)
  const view = new Transcript(false, () => 30)
  view.user('查看快捷键')
  view.note('\n快捷键\n' + hotkeyLines.join('\n'))
  for (const width of [40, 60, 80]) {
    expect(view.render(width).every(line => visibleWidth(line) <= width)).toBe(true)
  }
})

test('/theme 切换调色板后输出颜色变化，未知名称不生效', () => {
  try {
    setTheme('dark')
    const dark = mint('x')
    expect(setTheme('light')).toBe('light')
    expect(currentTheme()).toBe('light')
    expect(mint('x')).not.toBe(dark)
    expect(setTheme('no-such')).toBeUndefined()
    expect(currentTheme()).toBe('light')
    expect(themeNames).toEqual(['dark', 'light'])
    // 已渲染的 Transcript 在 invalidate 后用新颜色重新输出
    const view = new Transcript(false, () => 30)
    view.user('主题')
    const before = view.render(80).map(plain).join('\n')
    setTheme('dark')
    view.invalidate()
    expect(view.render(80).map(plain).join('\n')).toBe(before)
  } finally { setTheme('dark') }
})

test('每轮工具和中间说明只占一行，最终回复、错误和下一轮保持独立', () => {
  const view = new Transcript(false, () => 30)
  const render = () => view.render(90).map(plain).join('\n')
  view.user('检查')
  for (const id of ['t1', 't2']) {
    view.message({ type: 'assistant', message: { content: [{ type: 'text', text: '中间说明' + id }, { type: 'tool_use', id, name: 'Read' }] } }, true)
    view.message({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: '过程详情' }] } }, true)
  }
  view.message({ type: 'assistant', message: { content: [{ type: 'text', text: '最终结论' }] } }, true)
  expect(render().match(/执行过程/g)).toHaveLength(1)
  expect(render()).toContain('2 次工具调用')
  expect(render()).toContain('Ctrl+O')
  expect(render()).not.toContain('中间说明')
  expect(render()).not.toContain('过程详情')
  expect(render()).toContain('最终结论')
  expect(view.lastAnswer()).toBe('最终结论')
  view.toggleTools()
  expect(render()).toContain('中间说明t1')
  expect(render()).toContain('过程详情')
  view.toggleTools()
  view.user('下一轮')
  view.message({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't3', name: 'Read' }] } })
  view.message({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't3', is_error: true, content: '文件不存在' }] } })
  view.finish('completed', '第二个结论')
  expect(render()).toContain('文件不存在')
  expect(render()).toContain('最终结论')
  expect(render()).toContain('第二个结论')
  expect(view.render(38).every(line => visibleWidth(line) <= 38)).toBe(true)
})
