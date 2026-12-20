import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

const scriptPath = new URL('../../../resources/pen-ocr/PenOcr.ps1', import.meta.url)

describe('Windows 手写 OCR 脚本契约', () => {
  test('带 UTF-8 BOM，避免 Windows PowerShell 5.1 按 ANSI 解码导致解析失败', () => {
    const bytes = readFileSync(scriptPath)
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
  })

  test('MaxImageDimension 走静态属性（实例访问在 PowerShell 投影里为 null）', () => {
    const source = readFileSync(scriptPath, 'utf8')
    expect(source).toContain('[Windows.Media.Ocr.OcrEngine]::MaxImageDimension')
    expect(source).not.toMatch(/\$engine\.MaxImageDimension/)
  })
})
