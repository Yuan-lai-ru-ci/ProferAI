import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const ipcSource = readFileSync(resolve(import.meta.dir, 'ipc.ts'), 'utf8')

describe('默认 App 图标探测（结构回归）', () => {
  test('macOS 不给 app.getFileIcon 传 large：Electron 43 上会 SIGTRAP 崩主进程', () => {
    const calls = ipcSource.match(/await app\.getFileIcon\([^)]*\)/g) ?? []
    expect(calls.length).toBeGreaterThan(0)
    for (const call of calls) {
      // macOS 的默认 App 可能是没有 .icns 的 bundle（`.dmg` → DiskImageMounter），
      // sips 取不到图标就会落到这里；`large` 在 Electron 43 / macOS 27 上实测必崩。
      expect(call).not.toMatch(/\{\s*size:\s*'large'\s*\}/)
    }
    expect(ipcSource).toContain("await app.getFileIcon(appPath, { size: process.platform === 'darwin' ? 'normal' : 'large' })")
  })
})
