import { expect, test } from 'bun:test'
import { probeVersion, windowsPathExe } from './runtime-tool-probe'
import { dirname, join } from 'node:path'

test('版本探测只读取真实进程输出，找不到命令时返回 null', async () => {
  const [ok, missing] = await Promise.all([probeVersion(process.execPath), probeVersion(join(dirname(process.execPath), 'not-a-profer-tool'))])
  expect(ok).toBe(Bun.version)
  expect(missing).toBeNull()
})

test('Windows 快速路径不把空条目、相对路径当作可执行文件目录', () => {
  expect(windowsPathExe('bun', ';.;;bin;')).toBeUndefined()
  if (process.platform === 'win32') expect(windowsPathExe('bun', dirname(process.execPath))).toBe(process.execPath)
})

test('桌面启动先清理渠道环境，再探测工具；非渠道变量不受影响', async () => {
  const channel = 'ANTHROPIC_PROFER_STARTUP_TEST'
  const saved = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('ANTHROPIC_')))
  const original = process.env.PROFER_RUNTIME_TEST_KEEP
  try {
    process.env[channel] = 'test'
    process.env.PROFER_RUNTIME_TEST_KEEP = 'keep'
    await import('./windows-startup-env')
    expect(process.env[channel]).toBeUndefined()
    expect(process.env.PROFER_RUNTIME_TEST_KEEP).toBe('keep')
  } finally {
    delete process.env[channel]
    Object.assign(process.env, saved)
    if (original === undefined) delete process.env.PROFER_RUNTIME_TEST_KEEP
    else process.env.PROFER_RUNTIME_TEST_KEEP = original
  }
})
