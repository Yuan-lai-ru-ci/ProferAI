import { expect, test } from 'bun:test'
import { terminalSelection } from './terminal-catalog'
import type { TerminalCatalog } from './terminal'

const catalog = (overrides: Partial<TerminalCatalog> = {}): TerminalCatalog => ({
  presets: [], skills: [], mcp: [], models: [{ channelId: 'c1', channelName: 'C1', modelId: 'm1', name: 'M1' }],
  thinking: { level: null, options: ['off', 'low', 'high'] },
  permission: { mode: 'auto', options: ['plan', 'auto', 'bypassPermissions'] },
  ...overrides,
})

test('思考档位选择只接受目录里声明的值，null 表示跟随默认', () => {
  expect(terminalSelection(catalog(), { openAIThinkingLevel: 'high' })).toEqual({ openAIThinkingLevel: 'high' })
  expect(terminalSelection(catalog(), { openAIThinkingLevel: null })).toEqual({ openAIThinkingLevel: null })
  expect(() => terminalSelection(catalog(), { openAIThinkingLevel: 'xhigh' })).toThrow('选项已失效')
  expect(() => terminalSelection(catalog({ thinking: { level: null, options: [] } }), { openAIThinkingLevel: 'low' })).toThrow('选项已失效')
})

test('会话标题：裁掉首尾空白后非空且不超 200 字才接受', () => {
  expect(terminalSelection(catalog(), { title: '  发布前自检  ' })).toEqual({ title: '发布前自检' })
  expect(() => terminalSelection(catalog(), { title: '   ' })).toThrow('选项已失效')
  expect(() => terminalSelection(catalog(), { title: '字'.repeat(201) })).toThrow('选项已失效')
  expect(terminalSelection(catalog(), { title: '字'.repeat(200) })).toEqual({ title: '字'.repeat(200) })
})

test('权限模式：只接受目录里允许的档位（受预设/父级上限约束）', () => {
  expect(terminalSelection(catalog(), { permissionMode: 'bypassPermissions' })).toEqual({ permissionMode: 'bypassPermissions' })
  expect(() => terminalSelection(catalog({ permission: { mode: 'auto', options: ['plan', 'auto'] } }), { permissionMode: 'bypassPermissions' }))
    .toThrow('不允许此模式')
  expect(terminalSelection(catalog({ permission: { mode: undefined, options: ['plan', 'auto'] } }), { permissionMode: 'plan' })).toEqual({ permissionMode: 'plan' })
})

test('既有预设与模型选择语义不变', () => {
  expect(terminalSelection(catalog(), { channelId: 'c1', modelId: 'm1' })).toEqual({ channelId: 'c1', modelId: 'm1' })
  expect(() => terminalSelection(catalog(), { channelId: 'c1', modelId: 'missing' })).toThrow('选项已失效')
})
