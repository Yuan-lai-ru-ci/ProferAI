import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readLocalCoreOwner } from '@profer/session-store/execution-lock'
import { connectLocalCore } from '../local-core'

const entry = process.env.PROFER_CLI_TEST_BINARY
  ? [process.env.PROFER_CLI_TEST_BINARY]
  : [process.execPath, '--no-env-file', join(import.meta.dir, '../index.ts')]

function cli(home: string, ...args: string[]) {
  return Bun.spawn([...entry, ...args], {
    cwd: home, env: { HOME: home, PATH: '', PROFER_CORE_MOCK_AGENT: '1' },
    stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: 20_000,
  })
}

test('serve 帮助不启动宿主；拒绝无效参数及对外监听', async () => {
  const home = mkdtempSync(join(tmpdir(), 'profer-serve-help-'))
  try {
    const help = cli(home, 'serve', '--help')
    expect(await help.exited).toBe(0)
    expect(await help.stdout.text()).toContain('profer serve')
    for (const args of [['--listen', '0.0.0.0:8080'], ['--config-dir'], ['--port', '1234']]) {
      const bad = cli(home, 'serve', ...args)
      expect(await bad.exited).toBe(2)
    }
    expect(existsSync(join(home, '.profer'))).toBe(false)
  } finally { rmSync(home, { recursive: true, force: true }) }
}, 15_000)

test.skipIf(process.platform === 'win32')('serve 不需要外部 Core，复用旧客户端，拒绝同根写入并在停服后可重启', async () => {
  const home = mkdtempSync(join(tmpdir(), 'profer-serve-'))
  const configDir = join(home, 'data dir')
  let coreId: string | undefined
  try {
    for (const stop of ['command', 'signal']) {
      const child = cli(home, 'serve', '--config-dir', configDir, '--listen', '127.0.0.1:0')
      const out = child.stdout.text()
      const err = child.stderr.text()
      try {
        const deadline = Date.now() + 10_000
        while (!existsSync(join(configDir, '.core-owner.json')) && child.exitCode === null && Date.now() < deadline) await Bun.sleep(25)
        if (child.exitCode !== null) throw new Error(`服务提前退出：${await err}`)
        const owner = readLocalCoreOwner(configDir)
        const { identity } = await connectLocalCore({ configDir })
        expect(identity.coreId).toBe(coreId ?? owner.coreId)
        coreId = identity.coreId
        expect(owner.port).toBeGreaterThan(0)
        if (stop === 'command') {
          const status = cli(home, 'core', 'status', '--config-dir', configDir, '--json')
          expect(await status.exited).toBe(0)
          expect(JSON.parse(await status.stdout.text())).toMatchObject({ status: 'running', coreId })
          const second = cli(home, 'serve', '--config-dir', configDir)
          expect(await second.exited).toBe(1)
          expect(readLocalCoreOwner(configDir).pid).toBe(owner.pid)
          const shutdown = cli(home, 'core', 'stop', '--config-dir', configDir)
          expect(await shutdown.exited).toBe(0)
        } else child.kill('SIGTERM')
        expect(await child.exited).toBe(0)
        expect(existsSync(join(configDir, '.core-owner.json'))).toBe(false)
        expect(existsSync(join(configDir, '.core-execution-lock'))).toBe(false)
        expect(((await out) + (await err)).includes(owner.token)).toBe(false)
      } finally {
        if (child.exitCode === null) child.kill('SIGTERM')
        await child.exited
      }
    }
  } finally { rmSync(home, { recursive: true, force: true }) }
}, 45_000)
