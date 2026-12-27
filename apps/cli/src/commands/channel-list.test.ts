import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, rmSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeChannelStore } from '@profer/session-store/channel-store'

const entry = process.env.PROFER_CLI_TEST_BINARY ? [process.env.PROFER_CLI_TEST_BINARY] : [process.execPath, '--no-env-file', join(import.meta.dir, '../index.ts')]

test('channel list 只读已保存的可用渠道，不创建宿主或补造丢失的密钥', () => {
  const root = mkdtempSync(join(tmpdir(), 'profer-channel-list-'))
  const dir = join(root, '配置 根')
  const list = () => Bun.spawnSync([...entry, 'channel', 'list', '--config-dir', dir, '--json'], { cwd: root, env: { ...process.env, HOME: root, USERPROFILE: root }, timeout: 30_000 })
  try {
    const empty = list()
    expect(empty.exitCode).toBe(0)
    expect(JSON.parse(empty.stdout.toString())).toEqual([])
    expect(existsSync(dir)).toBe(false)
    const channel = { id: 'one', name: 'fixture', provider: 'deepseek', apiKey: 'synthetic-only', baseUrl: 'http://127.0.0.1:1', models: [] }
    writeChannelStore(dir, [channel, { ...channel, id: 'two', enabled: false }])
    const saved = list()
    expect(saved.exitCode).toBe(0)
    expect(JSON.parse(saved.stdout.toString())).toEqual([{ id: 'one', name: 'fixture', provider: 'deepseek', models: [] }])
    expect(readdirSync(dir).sort()).toEqual(['channels.enc.json', 'channels.key'])
    unlinkSync(join(dir, 'channels.key'))
    const missing = list()
    expect(missing.exitCode).toBe(1)
    expect(missing.stdout.toString()).toBe('')
    expect(existsSync(join(dir, 'channels.key'))).toBe(false)
  } finally { rmSync(root, { recursive: true, force: true }) }
}, 100_000)
