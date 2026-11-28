import { describe, expect, test } from 'bun:test'
import { appendTerminalOutput, createTerminalOutputBuffer } from './terminal-output-buffer'
import { resolveTerminalCwd } from './terminal-cwd'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

describe('终端回放缓冲', () => {
  test('顺序追加并保留最后一批序号', () => {
    let buffer = createTerminalOutputBuffer()
    buffer = appendTerminalOutput(buffer, { terminalId: 't', sequence: 1, data: 'hello ' }, 100)
    buffer = appendTerminalOutput(buffer, { terminalId: 't', sequence: 2, data: 'world' }, 100)
    expect(buffer.output).toBe('hello world')
    expect(buffer.sequence).toBe(2)
  })

  test('超过上限只保留末尾内容，避免 cat 大文件把内存吃满', () => {
    let buffer = createTerminalOutputBuffer()
    buffer = appendTerminalOutput(buffer, { terminalId: 't', sequence: 1, data: 'a'.repeat(80) }, 100)
    buffer = appendTerminalOutput(buffer, { terminalId: 't', sequence: 2, data: 'b'.repeat(80) }, 100)
    expect(buffer.output).toHaveLength(100)
    expect(buffer.output.endsWith('b'.repeat(80))).toBe(true)
    expect(buffer.output).toBe('a'.repeat(20) + 'b'.repeat(80))
    expect(buffer.sequence).toBe(2)
  })
})

describe('终端工作目录解析', () => {
  test('目录存在时原样返回，不存在时回落到 fallback', () => {
    const dir = mkdtempSync(join(tmpdir(), 'profer-terminal-cwd-'))
    try {
      expect(resolveTerminalCwd(dir)).toBe(dir)
      expect(resolveTerminalCwd(join(dir, 'missing'), '/fallback')).toBe('/fallback')
      expect(resolveTerminalCwd(undefined, '/fallback')).toBe('/fallback')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})