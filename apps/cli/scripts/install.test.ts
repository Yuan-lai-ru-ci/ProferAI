import { expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { version } from '../package.json'

const posix = test.skipIf(process.platform === 'win32')

posix('安装后可从其他目录直接调用，升级失败仍保留旧命令；不覆盖其他程序', () => {
  const home = mkdtempSync(join(tmpdir(), 'profer cli '))
  const bin = join(home, '.local/bin'), command = join(bin, 'profer')
  const bundle = join(home, 'bundle')
  const env = { HOME: home, PATH: `${bin}:/usr/bin:/bin`, SHELL: '/bin/zsh' }
  const run = (...args: string[]) => Bun.spawnSync(args, { cwd: home, env })
  const install = () => run('/bin/sh', join(bundle, 'install.sh'))
  try {
    mkdirSync(join(bundle, 'node_modules'), { recursive: true })
    writeFileSync(join(bundle, 'install.sh'), readFileSync(join(import.meta.dir, 'install.sh')))
    for (const f of ['programmatic.js', 'programmatic-runtime.json']) writeFileSync(join(bundle, f), '{}')
    const launcher = join(bundle, 'profer')
    const setVersion = (value: string) => writeFileSync(launcher, `#!/bin/sh\necho ${value}\n`, { mode: 0o755 })
    const current = () => run('/bin/sh', '-c', 'profer --version').stdout.toString().trim()
    setVersion('one')
    expect(install().exitCode).toBe(0)
    expect(current()).toBe('one')
    setVersion('two')
    expect(install().exitCode).toBe(0)
    expect(current()).toBe('two')
    writeFileSync(launcher, '#!/bin/sh\nexit 1\n')
    expect(install().exitCode).not.toBe(0)
    expect(current()).toBe('two')
    rmSync(command)
    setVersion('three')
    symlinkSync('/bin/echo', command)
    expect(install().exitCode).not.toBe(0)
    rmSync(command)
    writeFileSync(command, 'existing')
    expect(install().exitCode).not.toBe(0)
    expect(readFileSync(command, 'utf8')).toBe('existing')
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('版本号来自 CLI 清单，无需配置或打开会话', () => {
  const child = Bun.spawnSync([process.execPath, join(import.meta.dir, '../src/index.ts'), '--version'])
  expect(child.exitCode).toBe(0)
  expect(child.stdout.toString().trim()).toBe(version)
})
