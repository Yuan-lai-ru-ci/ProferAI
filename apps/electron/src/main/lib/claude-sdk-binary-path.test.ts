import { describe, expect, test } from 'bun:test'
import { resolveCoreBundledClaudeCliPath } from './claude-sdk-binary-path'

describe('resolveCoreBundledClaudeCliPath', () => {
  test('macOS arm64 指向 Core Resources/bin 的共享副本', () => {
    expect(resolveCoreBundledClaudeCliPath({ resourcesPath: '/Applications/Profer.app/Contents/Resources', platform: 'darwin', arch: 'arm64' }))
      .toBe('/Applications/Profer.app/Contents/Resources/bin/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude')
  })

  test('Windows x64 使用 claude.exe', () => {
    expect(resolveCoreBundledClaudeCliPath({ resourcesPath: 'C:\\Profer\\resources', platform: 'win32', arch: 'x64' }))
      .toContain('claude-agent-sdk-win32-x64')
    expect(resolveCoreBundledClaudeCliPath({ resourcesPath: 'C:\\Profer\\resources', platform: 'win32', arch: 'x64' }))
      .toEndWith('claude.exe')
  })

  test('Linux x64 使用 claude', () => {
    expect(resolveCoreBundledClaudeCliPath({ resourcesPath: '/opt/profer/resources', platform: 'linux', arch: 'x64' }))
      .toBe('/opt/profer/resources/bin/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude')
  })
})
