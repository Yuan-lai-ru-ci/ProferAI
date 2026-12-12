import { expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  registerProferDirectoryPath,
  registerProferFilePath,
  resolveRegisteredProferFileUrlPath,
} from './local-file-protocol'

function tempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)))
}

test('已注册的文件 URL 能反解为真实路径', () => {
  const dir = tempDir('profer-file-')
  const file = join(dir, 'chart.png')
  writeFileSync(file, 'png-bytes')
  const url = registerProferFilePath(file)
  expect(url.startsWith('profer-file://')).toBe(true)
  expect(resolveRegisteredProferFileUrlPath(url)).toBe(file)
})

test('未注册 token、目录 token、非 profer-file URL 都拒绝', () => {
  expect(resolveRegisteredProferFileUrlPath('profer-file://not-registered-token')).toBeNull()
  expect(resolveRegisteredProferFileUrlPath('https://example.com/a.png')).toBeNull()
  expect(resolveRegisteredProferFileUrlPath('not a url')).toBeNull()
  const dir = tempDir('profer-dir-')
  expect(resolveRegisteredProferFileUrlPath(registerProferDirectoryPath(dir))).toBeNull()
})
