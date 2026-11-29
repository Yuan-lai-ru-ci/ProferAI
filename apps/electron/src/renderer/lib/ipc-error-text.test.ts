import { expect, test } from 'bun:test'
import { toIpcErrorText } from './ipc-error-text'

test('剥掉 Electron IPC 包装与 CoreClientError 类名前缀', () => {
  expect(toIpcErrorText(
    new Error("Error invoking remote method 'agent:create-session': CoreClientError: Core工作区没有可用预设；请先创建或启用预设"),
    '创建会话失败',
  )).toBe('Core工作区没有可用预设；请先创建或启用预设')
  expect(toIpcErrorText(new Error("Error invoking remote method 'agent:create-project-workspace': Error: 该文件夹已绑定为项目「demo」"), 'x'))
    .toBe('该文件夹已绑定为项目「demo」')
})

test('未包装的错误原样保留；空文案回退', () => {
  expect(toIpcErrorText(new Error('核心未连接'), '创建会话失败')).toBe('核心未连接')
  expect(toIpcErrorText('预设不存在', '创建会话失败')).toBe('预设不存在')
  expect(toIpcErrorText(new Error('   '), '创建会话失败')).toBe('创建会话失败')
  expect(toIpcErrorText(undefined, '创建会话失败')).toBe('创建会话失败')
})
