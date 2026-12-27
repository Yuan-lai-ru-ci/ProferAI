import { expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { readFileSync, writeFileSync } from 'node:fs'
import { editInExternalEditor, editorCommand, parseEditorCommand } from './external-editor'

type SpawnCall = { command: string; args: string[]; options?: Record<string, unknown> }
function fakeSpawn(calls: SpawnCall[], behavior: (file: string) => void) {
  return ((command: string, args: string[], options?: Record<string, unknown>) => {
    const child = new EventEmitter() as EventEmitter & { kill?: () => void }
    calls.push({ command, args, options })
    const rawLast = args[args.length - 1]!
    const file = rawLast.startsWith('"') && rawLast.endsWith('"')
      ? parseEditorCommand(rawLast.slice(1, -1), 'win32').at(-1)!
      : rawLast
    queueMicrotask(() => {
      behavior(file)
      child.emit('close', 0, null)
    })
    return child
  }) as never
}

test('编辑器命令优先 VISUAL/EDITOR，缺省 vi 或 notepad', () => {
  expect(editorCommand({ VISUAL: 'code --wait', EDITOR: 'vim' })).toBe('code --wait')
  expect(editorCommand({ EDITOR: 'nano' })).toBe('nano')
  const fallback = editorCommand({})
  expect(fallback).toBe(process.platform === 'win32' ? 'notepad' : 'vi')
})

test('Ctrl+G 把输入写入临时文件，编辑器保存后读回', async () => {
  const calls: SpawnCall[] = []
  const result = await editInExternalEditor({
    command: 'code --wait',
    content: '原始输入',
    spawnFn: fakeSpawn(calls, file => {
      expect(readFileSync(file, 'utf8')).toBe('原始输入')
      writeFileSync(file, '改过的输入\r\n')
    }),
  })
  expect(result).toEqual({ status: 'complete', content: '改过的输入' })
  if (process.platform === 'win32') {
    expect(calls[0]!.args.slice(0, 3)).toEqual(['/d', '/s', '/c'])
    expect(calls[0]!.args[3]).toContain('code --wait')
    expect(calls[0]!.options?.windowsVerbatimArguments).toBe(true)
  } else {
    expect(calls[0]!.command).toBe('code')
    expect(calls[0]!.args).toEqual(['--wait', expect.any(String)])
  }
  expect(calls[0]!.args[calls[0]!.args.length - 1]).not.toBe(calls[0]!.command)
})

test('parseEditorCommand 与 Windows 含空格路径启动正确处理引号和反斜杠', async () => {
  expect(parseEditorCommand('"/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code" --wait', 'darwin')).toEqual([
    '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code',
    '--wait',
  ])
  expect(parseEditorCommand('my\\ editor --wait', 'linux')).toEqual(['my editor', '--wait'])
  expect(parseEditorCommand('"C:\\Program Files\\Microsoft VS Code\\bin\\code.cmd" --wait', 'win32')).toEqual([
    'C:\\Program Files\\Microsoft VS Code\\bin\\code.cmd',
    '--wait',
  ])

  const calls: SpawnCall[] = []
  const cmdResult = await editInExternalEditor({
    command: '"C:\\Program Files\\Microsoft VS Code\\bin\\code.cmd" --wait',
    content: 'hi',
    platform: 'win32',
    env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
    spawnFn: fakeSpawn(calls, file => writeFileSync(file, 'updated')),
  })
  expect(cmdResult).toEqual({ status: 'complete', content: 'updated' })
  expect(calls[0]!.command).toBe('C:\\Windows\\System32\\cmd.exe')
  expect(calls[0]!.args.slice(0, 3)).toEqual(['/d', '/s', '/c'])
  expect(calls[0]!.args[3]).toContain('"C:\\Program Files\\Microsoft VS Code\\bin\\code.cmd" --wait')
  expect(calls[0]!.options?.windowsVerbatimArguments).toBe(true)

  const exeCalls: SpawnCall[] = []
  await editInExternalEditor({
    command: '"C:\\Program Files\\Notepad++\\notepad++.exe" -multiInst',
    content: 'hi',
    platform: 'win32',
    spawnFn: fakeSpawn(exeCalls, file => writeFileSync(file, 'ok')),
  })
  expect(exeCalls[0]!.command).toBe('C:\\Program Files\\Notepad++\\notepad++.exe')
  expect(exeCalls[0]!.args).toEqual(['-multiInst', expect.stringContaining('prompt.md')])
  expect(exeCalls[0]!.options?.shell).toBeUndefined()
})

test('编辑器状态码非 0 时不修改输入', async () => {
  const calls: SpawnCall[] = []
  const spawn = ((_c: string, args: string[]) => {
    const child = new EventEmitter()
    calls.push({ command: 'vi', args })
    queueMicrotask(() => child.emit('close', 2, null))
    return child
  }) as never
  const result = await editInExternalEditor({ command: 'vi', content: '原样', spawnFn: spawn })
  expect(result.status).toBe('failed')
  expect(result.status === 'failed' && result.message).toContain('异常退出（2）')
})

test('编辑器无法启动时返回失败信息', async () => {
  const spawn = (() => {
    const child = new EventEmitter()
    queueMicrotask(() => child.emit('error', new Error('ENOENT')))
    return child
  }) as never
  const result = await editInExternalEditor({ command: 'missing-editor', content: 'x', spawnFn: spawn })
  expect(result.status).toBe('failed')
  expect(result.status === 'failed' && result.message).toContain('无法启动外部编辑器')
})
