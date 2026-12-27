import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyAtCompletion, atPrefixAt, createAtCompletionProvider, createInputCompletion, listWorkspaceEntries } from './completion'
import { CURSOR_MARKER, ProcessTerminal, TuiAltScreen } from '@earendil-works/pi-tui'
import { createComposer, createInputEditor } from './composer'
import { helpItems } from './view'

test('@ 前缀识别只在 token 边界开始', () => {
  expect(atPrefixAt('看看 @')).toBe('')
  expect(atPrefixAt('看看 @brief')).toBe('brief')
  expect(atPrefixAt('email me@example.com')).toBeUndefined()
  expect(atPrefixAt('没有引用')).toBeUndefined()
})

test('路径补全按目录浅层遍历并跳过 node_modules', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tui-complete-'))
  try {
    mkdirSync(join(root, 'src'), { recursive: true })
    mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(join(root, 'brief.md'), 'x')
    writeFileSync(join(root, 'src', 'main.ts'), 'x')
    writeFileSync(join(root, 'node_modules', 'pkg', 'index.js'), 'x')
    const entries = listWorkspaceEntries(root)
    const paths = entries.map(e => e.path)
    expect(paths).toContain('brief.md')
    expect(paths).toContain('src')
    expect(paths).toContain('src/main.ts')
    expect(paths).not.toContain('node_modules')
    const provider = createAtCompletionProvider({ cwd: root })
    const signal = new AbortController().signal
    const result = await provider.getSuggestions(['看看 @brief'], 0, 9, { signal })
    expect(result?.items.map(i => i.value)).toEqual(['brief.md'])
    const dir = await provider.getSuggestions(['@src'], 0, 4, { signal })
    expect(dir?.items.map(i => i.value)).toContain('src/')
    expect((await provider.getSuggestions(['@src/'], 0, 5, { signal }))?.items.map(i => i.value)).toEqual(['src/main.ts'])
    expect(await provider.getSuggestions(['plain text'], 0, 10, { signal })).toBeNull()
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('应用补全只替换当前 @token，保留前后文', () => {
  const result = applyAtCompletion(['先看 @bri 然后继续'], 0, 7, 'brief.md')
  expect(result.lines[0]).toBe('先看 @brief.md 然后继续')
  expect(result.cursorCol).toBe(12)
})

test('命令仅在首行起始补全，保留光标后的参数和下一行', async () => {
  const provider = createInputCompletion(helpItems, () => false)
  const signal = new AbortController().signal
  expect((await provider.getSuggestions(['/'], 0, 1, { signal }))?.items.length).toBeGreaterThan(1)
  const lines = ['/he 参数', '第二行']
  const result = await provider.getSuggestions(lines, 0, 3, { signal })
  expect(result?.items[0]?.value).toBe('/help')
  expect(provider.applyCompletion(lines, 0, 3, result!.items[0]!, result!.prefix)).toEqual({ lines: ['/help 参数', '第二行'], cursorLine: 0, cursorCol: 5 })
  expect(await provider.getSuggestions(['文字', '/he'], 1, 3, { signal })).toBeNull()
})

test('真实 Editor：空输入有 IME 锚点；快速 Tab 不发送，中文中间插入、换行和粘贴只提交一次', async () => {
  const ui = new TuiAltScreen(new ProcessTerminal(), true)
  const editor = createInputEditor(ui, () => false)
  ui.setFocus(editor)
  const composer = createComposer(editor, () => '输入任务')
  const sent: string[] = []
  editor.onSubmit = text => sent.push(text)
  expect(composer.render(80)[1]).toContain(CURSOR_MARKER)
  expect(composer.render(80)[1]).not.toContain('输入任务')
  expect(composer.render(80).join('')).toContain('输入任务')
  editor.handleInput('中文')
  editor.handleInput('\x1b[D')
  expect(composer.render(80)[1]).toContain('中' + CURSOR_MARKER + '文')
  expect(composer.render(80).join('')).not.toContain('输入任务')
  editor.setText('')
  expect(composer.render(80).join('')).toContain('输入任务')
  for (const c of '/he\t') editor.handleInput(c)
  await Bun.sleep(10)
  expect(editor.getText()).toBe('/help')
  expect(sent).toEqual([])
  editor.handleInput('\r')
  editor.handleInput('甲丙')
  editor.handleInput('\x1b[D')
  editor.handleInput('乙')
  editor.handleInput('\x05')
  editor.handleInput('\n')
  editor.handleInput('\x1b[200~第二行\r\n第三行\x1b[201~')
  expect(editor.getExpandedText()).toBe('甲乙丙\n第二行\n第三行')
  editor.handleInput('\r')
  expect(sent).toEqual(['/help', '甲乙丙\n第二行\n第三行'])
})


test('菜单上下选择，Enter 接受不执行，历史和空闲编辑可用', async () => {
  const ui = new TuiAltScreen(new ProcessTerminal(), true)
  const editor = createInputEditor(ui, () => false)
  ui.setFocus(editor)
  const sent: string[] = []
  editor.onSubmit = value => sent.push(value)
  editor.handleInput('/')
  await Bun.sleep(10)
  expect(editor.isShowingAutocomplete()).toBe(true)
  editor.handleInput('\x1b[B')
  editor.handleInput('\r')
  expect(editor.getText()).toBe('/sessions')
  expect(sent).toEqual([])
  editor.setText('')
  editor.addToHistory('历史输入')
  editor.handleInput('\x1b[A')
  expect(editor.getText()).toBe('历史输入')
})
