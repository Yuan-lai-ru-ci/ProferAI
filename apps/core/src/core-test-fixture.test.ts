import { expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { createCoreTestFixture } from './core-test-fixture'
import { parseCoreConfig } from './config'

// Synthetic inputs only: never load host credentials or point a child at a real workspace index.
const hostile = {
  PATH: ['/fake/mise/shims', '/usr/bin', '/bin'].join(delimiter),
  HOME: '/fake/user-home', USERPROFILE: '/fake/user-profile',
  XDG_CONFIG_HOME: '/fake/config', XDG_DATA_HOME: '/fake/data', XDG_CACHE_HOME: '/fake/cache', XDG_STATE_HOME: '/fake/state', XDG_RUNTIME_DIR: '/fake/runtime',
  PROFER_CORE_DESKTOP_WORKSPACE_INDEX: '/fake/live-workspaces.json', PROFER_CORE_DESKTOP_WORKSPACE_INDEX_WRITABLE: '1',
  PROFER_CORE_DESKTOP_PARENT_PIPE: '1', PROFER_CORE_RUNTIME_DIR: '/fake/live-runtime', PROFER_CONFIG_DIR: '/fake/live-config',
  PROFER_CORE_CHANNELS_JSON: '[{"provider":"anthropic","apiKey":"fake-only"}]',
  PROFER_NEW_HOST_SETTING: 'fake-only', ANTHROPIC_API_KEY: 'fake-only', CLAUDE_CONFIG_DIR: '/fake/claude',
  OPENAI_API_KEY: 'fake-only', PI_CODING_AGENT_DIR: '/fake/pi', profer_lowercase_setting: 'fake-only',
  GOOGLE_API_KEY: 'fake-only', NODE_OPTIONS: '--require=/fake/preload', BUN_OPTIONS: '--preload=/fake/preload',
}

test('Given 伪造桌面索引与模型环境 When 创建fixture Then 不继承宿主能力且HOME和Bun PATH隔离', () => {
  const fixture = createCoreTestFixture('core-env-regression-', hostile)
  try {
    const env = fixture.env({ PROFER_CORE_API_KEY: 'fixture-key', PROFER_CORE_CHANNELS_JSON: '[]' })
    for (const key of Object.keys(hostile).filter(key => !['PATH', 'HOME', 'USERPROFILE'].includes(key) && !key.startsWith('XDG_') && key !== 'PROFER_CORE_CHANNELS_JSON')) {
      expect(env[key]).toBeUndefined()
    }
    expect(env.PROFER_CORE_API_KEY).toBe('fixture-key')
    expect(env.PROFER_CORE_CHANNELS_JSON).toBe('[]')
    const config = parseCoreConfig({ argv: ['--config-dir', fixture.root], env })
    expect(config.desktopWorkspaceIndexPath).toBeUndefined()
    expect(config.desktopWorkspaceIndexWritable).toBeUndefined()
    expect(config.channels).toBeUndefined()
    expect(config.mockAgent).toBe(true)
    expect(env.HOME).toBe(join(fixture.root, 'home'))
    expect(env.USERPROFILE).toBe(env.HOME)
    for (const key of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR', 'TMPDIR', 'TMP', 'TEMP']) {
      expect(env[key]?.startsWith(`${fixture.root}/`) || env[key]?.startsWith(`${fixture.root}\\`)).toBe(true)
      expect(existsSync(env[key]!)).toBe(true)
    }
    expect(env.PATH?.split(delimiter)[0]).toBe(dirname(process.execPath))
    expect(env.PATH?.split(delimiter).slice(1)).toEqual(hostile.PATH.split(delimiter))
    expect(hostile.HOME).toBe('/fake/user-home')
    env.HOME = '/fake/mutated-copy'
    expect(fixture.env().HOME).toBe(join(fixture.root, 'home'))
  } finally { fixture.cleanup() }
  expect(existsSync(fixture.root)).toBe(false)
  fixture.cleanup()
})

test('Given 恶意继承环境 When 真子进程启动 Then 只观察隔离目录和显式mock配置', async () => {
  const fixture = createCoreTestFixture('core-env-child-', hostile)
  const source = `import { homedir } from 'node:os'; const safe = process.env.HOME === ${JSON.stringify(join(fixture.root, 'home'))} && homedir() === process.env.HOME && !process.env.PROFER_CORE_DESKTOP_WORKSPACE_INDEX && !process.env.ANTHROPIC_API_KEY && !process.env.CLAUDE_CONFIG_DIR && process.env.PROFER_CORE_MOCK_AGENT === '1'; process.exit(safe ? 0 : 17)`
  const child = Bun.spawn([process.execPath, '--no-env-file', '-e', source], { cwd: fixture.root, env: fixture.env({ PROFER_CORE_MOCK_AGENT: '1', PROFER_CORE_CHANNELS_JSON: '[]' }), stdout: 'ignore', stderr: 'ignore' })
  try { expect(await child.exited).toBe(0) }
  finally {
    if (child.exitCode === null) { child.kill('SIGKILL'); await child.exited }
    fixture.cleanup()
  }
})
