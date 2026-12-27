import { afterAll, beforeAll, expect, test } from 'bun:test'
import { ProcessTerminal, TuiAltScreen, visibleWidth } from '@earendil-works/pi-tui'
import type { TerminalHost, TerminalWorkspace } from '@profer/agent-host'
import type { AgentSessionMeta } from '@profer/shared'
import { createComposer, createInputEditor } from './composer'
import { highlightCode, highlightDiffLine, looksLikeDiff } from './highlight'
import { brandMark, card, closestCommand, contextMeter, detectColorMode, fgStyle, relativeTime, surfaceLine, themeSwatches, timeGreeting } from './palette'
import { createPicker } from './picker'
import { isSystemRoot } from './source'
import { formatHelpCard, formatHotkeysCard, formatRequestCard, formatStatusCard, plain, setTheme, Transcript, welcome } from './view'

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

test('语法高亮器覆盖 TS / JSON / Diff 且不丢失原文字符', () => {
  const ts = highlightCode('export const count = 42 // 注释\nreturn "ok"', 'ts')
  expect(ts).toHaveLength(2)
  expect(plain(ts[0]!)).toBe('export const count = 42 // 注释')
  expect(ts[0]).toContain('\x1b[')
  expect(plain(ts[1]!)).toBe('return "ok"')

  const json = highlightCode('{"name": "profer", "enabled": true}', 'json')
  expect(plain(json[0]!)).toBe('{"name": "profer", "enabled": true}')
  expect(json[0]).toContain('\x1b[')

  const diffLines = ['@@ -1,2 +1,2 @@', '-old', '+new']
  expect(looksLikeDiff(diffLines)).toBe(true)
  expect(looksLikeDiff(['plain line 1', 'plain line 2'])).toBe(false)
  expect(plain(highlightDiffLine('+added'))).toBe('+added')
  expect(highlightDiffLine('+added')).toContain('\x1b[')
  expect(highlightDiffLine('-removed')).not.toBe(highlightDiffLine('+added'))
})

test('palette 辅助函数：进度条、相对时间、命令纠错、卡片宽度严格不溢出', () => {
  expect(plain(contextMeter(0.5, 6))).toBe('▰▰▰▱▱▱')
  expect(plain(contextMeter(0, 6))).toBe('▱▱▱▱▱▱')
  expect(contextMeter(0.95, 6)).not.toBe(contextMeter(0.2, 6))

  const now = new Date('2026-12-26T04:00:00+08:00').getTime()
  expect(relativeTime(now - 10_000, now)).toBe('刚刚')
  expect(relativeTime(now - 15 * 60_000, now)).toBe('15 分钟前')
  expect(relativeTime(now - 2 * 3600_000, now)).toContain('今天')
  expect(relativeTime(now - 24 * 3600_000, now)).toContain('昨天')

  expect(closestCommand('/resum', ['/resume', '/sessions', '/model'])).toBe('/resume')
  expect(closestCommand('/mdoel', ['/resume', '/sessions', '/model'])).toBe('/model')
  expect(closestCommand('/zzzzzzzzzz', ['/resume', '/model'])).toBeUndefined()

  for (const width of [24, 48, 80]) {
    const box = card(width, ['中文与 English 混排', '第二行'], { title: '标题', titleRight: '右标' })
    expect(box.every(line => visibleWidth(line) <= width)).toBe(true)
    expect(visibleWidth(surfaceLine(width, '内容', 'surfaceBg'))).toBe(width)
  }
})

test('分组卡片（帮助、快捷键、状态、请求）在窄屏与宽屏下均不溢出且主题可切换', () => {
  try {
    for (const theme of ['dark', 'light'] as const) {
      setTheme(theme)
      for (const width of [36, 60, 80, 120]) {
        expect(formatHelpCard(width, '续接提示').every(line => visibleWidth(line) <= width)).toBe(true)
        expect(formatHotkeysCard(width).every(line => visibleWidth(line) <= width)).toBe(true)
        expect(formatStatusCard(width, '会话状态', [{ label: '模型', value: 'deepseek-flash' }]).every(line => visibleWidth(line) <= width)).toBe(true)
        expect(formatRequestCard(width, '权限审批 · Bash', ['允许本次 Bash？', 'command: ls'], ['n 拒绝', 'y 仅允许一次']).every(line => visibleWidth(line) <= width)).toBe(true)
      }
    }
  } finally {
    setTheme('dark')
  }
})

test('展开工具详情时跳过与单行摘要完全重复的回显', () => {
  const view = new Transcript(false, () => 30)
  view.user('读取缺失文件')
  view.message({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { path: 'missing.md' } }] } })
  view.message({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'ENOENT: no such file' }] } })
  view.toggleTools()
  const rendered = view.render(90).map(plain).join('\n')
  expect(rendered.match(/ENOENT: no such file/g)).toHaveLength(1)
})

test('Composer 支持多行引导线、状态边框色且边框与输入区右对齐', () => {
  const ui = new TuiAltScreen(new ProcessTerminal(), true)
  const editor = createInputEditor(ui, () => false)
  let tone: 'accent' | 'amber' = 'accent'
  const composer = createComposer(editor, () => '输入任务', { borderTone: () => tone, rightHint: () => '推理 high' })

  const empty = composer.render(80)
  expect(visibleWidth(empty[0]!)).toBe(visibleWidth(empty[empty.length - 1]!))
  expect(empty.every(line => visibleWidth(line) <= 80)).toBe(true)
  expect(plain(empty[0]!)).toContain('推理 high')

  tone = 'amber'
  editor.setText('第一行\n第二行')
  const multi = composer.render(80)
  expect(plain(multi[0]!)).toContain('2 行')
  expect(plain(multi[1]!)).toContain('› 第一行')
  expect(plain(multi[2]!)).toContain('│ 第二行')
  expect(multi[0]).not.toBe(empty[0])
  expect(multi.every(line => visibleWidth(line) <= 80)).toBe(true)
})

test('Picker 对清空全部对话做二次确认，对可逆切换（如思考档位）一步生效', async () => {
  const spaces: TerminalWorkspace[] = [{ id: 'w1', slug: 'main', name: '主工作区' }]
  const session: AgentSessionMeta = { id: 's1', title: '测试会话', workspaceId: 'w1', createdAt: 1, updatedAt: 2 }
  const configured: unknown[] = []
  let rewound = 0
  const notes: string[] = []
  const host = {
    workspaces: { list: async () => spaces },
    sessions: {
      list: async () => [session],
      get: async () => session,
      messages: async () => [],
      catalog: async () => ({
        presets: [],
        models: [],
        skills: [],
        mcp: [],
        permission: { mode: 'auto', options: ['auto', 'plan'] },
        thinking: { options: ['off', 'high'] },
      }),
      configure: async (_id: string, change: unknown) => { configured.push(change); return session },
      rewind: async () => { rewound++; return { remainingMessages: 0 } },
    },
  } as unknown as TerminalHost
  const picker = createPicker(host, {
    current: () => session,
    load: async () => {},
    insert: () => {},
    note: text => notes.push(text),
    render: () => {},
  })

  await picker.open('/thinking')
  picker.key('\x1b[B') // off
  picker.key('\r')
  await Bun.sleep(10)
  expect(configured).toEqual([{ openAIThinkingLevel: 'off' }])
  expect(picker.visible).toBe(false)
  expect(notes.some(n => n.includes('已切换为'))).toBe(true)

  await picker.open('/rewind')
  picker.key('\r') // 选中「清空整个对话」
  await Bun.sleep(10)
  expect(rewound).toBe(0)
  expect(picker.render(90, 24).map(plain).join('\n')).toContain('确认清空整个对话')
  picker.key('\x1b[B') // 选到「确认清空全部历史」
  picker.key('\r')
  await Bun.sleep(10)
  expect(rewound).toBe(1)
  expect(picker.visible).toBe(false)
})

test('展开审批与工具详情后总行数控制在 25 行视口内，进展条可见 Ctrl+O 收起', () => {
  const view = new Transcript(true, () => 32)
  view.user('读取 brief.md，列出验收项')
  view.message({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'read', input: { path: 'brief.md' } }] } })
  view.block(
    width => formatRequestCard(width, '权限审批 · read', ['允许本次 read？', 'path: brief.md'], ['n 拒绝（默认）', 'y 仅允许一次'], 'amber'),
    () => view.showTools,
  )
  view.note('回答  ›  y', undefined, () => view.showTools)
  view.message({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: '# Profer 验收 PF-12345\n- 本地执行\n- 多轮会话\n- 关闭后释放写锁\n' }] } })
  view.message({ type: 'assistant', message: { content: [{ type: 'text', text: '已读取 **brief.md**，本次验收编号为 `PF-12345`。\n\n- 本地执行\n- 多轮会话\n- 关闭后释放写锁' }] } })
  expect(view.render(110).map(plain).join('\n')).not.toContain('回答  ›  y')
  view.toggleTools()
  const lines = view.render(110)
  const text = lines.map(plain).join('\n')
  expect(text).toContain('Ctrl+O 收起')
  expect(text).toContain('允许本次 read？')
  expect(text).toContain('回答  ›  y')
  expect(lines.length).toBeLessThanOrEqual(25)
})

test('Composer 补全弹层无缝衔接圆角面板、折叠分页计数且不溢出', async () => {
  const ui = new TuiAltScreen(new ProcessTerminal(), true)
  const editor = createInputEditor(ui, () => false)
  ui.setFocus(editor)
  const composer = createComposer(editor, () => '输入任务')
  editor.handleInput('/')
  await Bun.sleep(20)
  expect(editor.isShowingAutocomplete()).toBe(true)
  const lines = composer.render(88)
  const text = lines.map(plain).join('\n')
  expect(text).toContain('Tab 补全 · Enter 选定')
  expect(text).toContain('├─')
  expect(text).toContain('▌ /resume')
  expect(text).not.toContain('→ /resume')
  expect(text).toContain('1/25')
  expect(text).not.toContain('(1/25)')
  expect(text).toContain('╰─')
  expect(lines.every(line => visibleWidth(line) <= 88)).toBe(true)
})

test('Picker 支持 PgDn/PgUp 翻页、Ctrl+N/Ctrl+P 导航、滚动箭头与清空提示', async () => {
  const spaces: TerminalWorkspace[] = [{ id: 'w1', slug: 'main', name: '主工作区' }]
  const sessions: AgentSessionMeta[] = Array.from({ length: 16 }, (_, i) => ({
    id: `s-${String(i).padStart(2, '0')}`,
    title: `任务 ${i + 1}`,
    workspaceId: 'w1',
    createdAt: 1000 + i,
    updatedAt: 2000 + i,
  }))
  const host = {
    workspaces: { list: async () => spaces },
    sessions: { list: async () => sessions, get: async (id: string) => sessions.find(s => s.id === id) },
  } as unknown as TerminalHost
  const picker = createPicker(host, { current: () => sessions[0]!, load: async () => {}, insert: () => {}, note: () => {}, render: () => {} })
  await picker.open('/resume')
  const topView = picker.render(90, 16).map(plain).join('\n')
  expect(topView).toContain('▼')
  expect(topView).toContain('PgUp/Dn')
  picker.key('\x1b[6~') // PageDown
  const midView = picker.render(90, 16).map(plain).join('\n')
  expect(midView).toContain('▲')
  expect(midView).not.toContain('1 / 16')
  picker.key('\x0e') // Ctrl+N
  const nextView = picker.render(90, 16).map(plain).join('\n')
  expect(nextView).toContain('6 / 16')
  picker.key('\x10') // Ctrl+P
  expect(picker.render(90, 16).map(plain).join('\n')).toContain('5 / 16')
  picker.key('\x1b[5~') // PageUp
  expect(picker.render(90, 16).map(plain).join('\n')).toContain('1 / 16')
  picker.key('任务')
  expect(picker.render(90, 16).map(plain).join('\n')).toContain('Ctrl+U 清空')
})

test('主题色点包含实体字符，Markdown 任务列表渲染期美化且不改动原文与代码块', () => {
  expect(plain(themeSwatches())).toBe('● ● ● ● ●')
  const view = new Transcript(false, () => 30)
  view.user('检查清单')
  const raw = '- [x] 完成主题\n- [ ] 待验证\n\n```md\n- [ ] 保留代码块\n```'
  view.message({ type: 'assistant', message: { content: [{ type: 'text', text: raw }] } })
  const rendered = view.render(90).map(plain).join('\n')
  expect(rendered).toContain('✓ 完成主题')
  expect(rendered).toContain('□ 待验证')
  expect(rendered).toContain('- [ ] 保留代码块')
  expect(view.lastAnswer()).toBe(raw)
})

test('/model 面板内嵌推理档位滑条，空搜索时 ←/→ 即时调节，有搜索词时让位光标编辑', async () => {
  const spaces: TerminalWorkspace[] = [{ id: 'w1', slug: 'main', name: '主工作区' }]
  let current: AgentSessionMeta = { id: 's1', title: '模型测试', workspaceId: 'w1', channelId: 'c1', modelId: 'm1', revision: 0, createdAt: 1, updatedAt: 2 }
  const changes: unknown[] = []
  const host = {
    workspaces: { list: async () => spaces },
    sessions: {
      list: async () => [current],
      get: async () => current,
      catalog: async () => ({
        presets: [],
        models: [{ channelId: 'c1', channelName: 'DeepSeek', modelId: 'm1', name: 'Flash' }],
        skills: [],
        mcp: [],
        permission: { mode: 'auto', options: ['auto', 'plan'] },
        thinking: { level: current.openAIThinkingLevel ?? null, options: ['low', 'high'] },
      }),
      configure: async (_id: string, change: Record<string, unknown>) => {
        changes.push(change)
        current = { ...current, ...change, revision: (current.revision ?? 0) + 1 } as AgentSessionMeta
        return current
      },
    },
  } as unknown as TerminalHost
  const picker = createPicker(host, {
    current: () => current,
    load: async next => { current = next },
    insert: () => {},
    note: () => {},
    render: () => {},
  })

  await picker.open('/model')
  const initial = picker.render(96, 20).map(plain).join('\n')
  expect(initial).toContain('推理')
  expect(initial).toContain('←/→ 调节')
  expect(initial).toContain('←/→')
  expect(picker.render(96, 20).every(line => visibleWidth(line) <= 96)).toBe(true)

  picker.key('\x1b[C') // Right -> low
  await Bun.sleep(15)
  expect(changes).toEqual([{ openAIThinkingLevel: 'low' }])
  expect(picker.visible).toBe(true)

  picker.key('\x1b[C') // Right -> high
  await Bun.sleep(15)
  expect(changes.at(-1)).toEqual({ openAIThinkingLevel: 'high' })

  picker.key('\x1b[C') // Already at max -> no extra call
  await Bun.sleep(15)
  expect(changes).toHaveLength(2)

  picker.key('\x1b[D') // Left -> low
  await Bun.sleep(15)
  expect(changes.at(-1)).toEqual({ openAIThinkingLevel: 'low' })

  picker.key('f') // Entering search hides ←/→ thinking hint so arrows edit search cursor
  const searching = picker.render(96, 20).map(plain).join('\n')
  expect(searching).not.toContain('←/→ 调节')
  picker.key('\x1b[D')
  await Bun.sleep(15)
  expect(changes).toHaveLength(3)

  const hotkeysText = formatHotkeysCard(96).map(plain).join('\n')
  expect(hotkeysText).toContain('循环审批模式')
  expect(hotkeysText).toContain('调节推理档位')
})

test('开屏 Γ+▮ 品牌徽记与 Swiss 扉页在双主题及多宽度下严格对称不溢出', () => {
  try {
    expect(timeGreeting(2)).toBe('夜深了')
    expect(timeGreeting(9)).toBe('早上好')
    expect(timeGreeting(14)).toBe('下午好')
    expect(timeGreeting(20)).toBe('晚上好')

    for (const theme of ['dark', 'light'] as const) {
      setTheme(theme)
      const mark = brandMark()
      expect(mark).toHaveLength(5)
      expect(mark.every(line => visibleWidth(line) === 10)).toBe(true)
      expect(plain(mark[0]!).startsWith('▄')).toBe(true)
      expect(plain(mark[0]!).endsWith('▄')).toBe(true)
      // 右下缺口保持真透明，Γ 与独立竖条之间存在空隙。
      expect(plain(mark[2]!)).toContain(' ')
      expect(mark[2]).toContain('\x1b[')

      for (const width of [32, 52, 60, 76, 80, 100, 120]) {
        const normal = welcome(width, 28, false, 0, {
          workspace: 'profer-main',
          model: 'deepseek-flash',
          modeLabel: '桌面共享',
          permissionLabel: '完全自动',
          permissionMode: 'bypassPermissions',
          version: '0.1.4',
          tipIndex: 0,
          hour: 2,
        })
        expect(normal.every(line => visibleWidth(line) <= width)).toBe(true)
        const normalText = normal.map(plain).join('\n')
        expect(normalText).toContain('今天想做点什么？')
        const demo = welcome(width, 28, true, 1, { version: '0.1.4', hour: 2 })
        expect(demo.every(line => visibleWidth(line) <= width)).toBe(true)
        expect(demo.map(plain).join('\n')).toContain('›  2')
      }
    }

    const desktopView = welcome(100, 28, false, 0, {
      workspace: 'profer-main',
      model: 'deepseek-flash',
      modeLabel: '桌面共享',
      permissionLabel: '逐次审批',
      permissionMode: 'auto',
      version: '0.1.4',
      userName: '林工',
      tipIndex: 1,
      hour: 9,
    }).map(plain).join('\n')
    expect(desktopView).toContain('P  R  O  F  E  R')
    expect(desktopView).toContain('林工，早上好，今天想做点什么？')
    expect(desktopView).toContain('┬')
    expect(desktopView).toContain('/resume')
    expect(desktopView).toContain('Shift+Tab')
    expect(desktopView).toContain('Shift+↑/↓')
    expect(desktopView).not.toContain('工作台概览')

    const demoView = welcome(100, 28, true, 3, { version: '0.1.4' }).map(plain).join('\n')
    expect(demoView).toContain('›  4')
    expect(demoView).toContain('全局 Skill')
    expect(demoView).toContain('MCP')
    expect(demoView).toContain('今天想做点什么？')
  } finally {
    setTheme('dark')
  }
})

test('跨平台色深探测遵循 NO_COLOR / FORCE_COLOR / TERM=dumb / WT_SESSION，系统目录识别覆盖 Windows', () => {
  expect(detectColorMode({ NO_COLOR: '1', COLORTERM: 'truecolor' })).toBe('none')
  expect(detectColorMode({ NO_COLOR: '1', FORCE_COLOR: '3' })).toBe('truecolor')
  expect(detectColorMode({ TERM: 'dumb' })).toBe('none')
  expect(detectColorMode({ WT_SESSION: 'abc' })).toBe('truecolor')
  expect(detectColorMode({ TERM_PROGRAM: 'iTerm.app' })).toBe('truecolor')
  expect(detectColorMode({ TERM_PROGRAM: 'Apple_Terminal' })).toBe('ansi256')
  expect(detectColorMode({ COLORTERM: '24bit' })).toBe('truecolor')
  expect(detectColorMode({})).toBe('ansi256')

  const prevNoColor = process.env.NO_COLOR
  const prevForceColor = process.env.FORCE_COLOR
  try {
    process.env.NO_COLOR = '1'
    delete process.env.FORCE_COLOR
    expect(fgStyle('accent')('hi')).toBe('hi')
    expect(surfaceLine(6, 'hi', 'surfaceBg')).toBe('hi    ')
    expect(brandMark().every(line => !line.includes('\x1b['))).toBe(true)
  } finally {
    if (prevNoColor === undefined) delete process.env.NO_COLOR
    else process.env.NO_COLOR = prevNoColor
    if (prevForceColor === undefined) delete process.env.FORCE_COLOR
    else process.env.FORCE_COLOR = prevForceColor
  }

  expect(isSystemRoot('/System', 'darwin')).toBe(true)
  expect(isSystemRoot('/Users/mac/profer', 'darwin')).toBe(false)
  expect(isSystemRoot('C:\\', 'win32')).toBe(true)
  expect(isSystemRoot('C:\\Windows\\System32', 'win32')).toBe(true)
  expect(isSystemRoot('c:/Program Files (x86)/', 'win32')).toBe(true)
  expect(isSystemRoot('C:\\Users\\dev\\profer', 'win32')).toBe(false)
})
