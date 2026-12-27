import { describe, expect, test } from 'bun:test'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseCoreConfig } from './config'

describe('parseCoreConfig', () => {
  test('uses safe local defaults', () => {
    expect(parseCoreConfig({ env: {}, homeDir: '/home/tester' })).toEqual({
      host: '127.0.0.1',
      port: 7788,
      configDir: resolve('/home/tester/.profer'),
      workspaceRoot: resolve('/home/tester/.profer/workspaces'),
      profile: 'independent',
    })
  })

  test('CLI flags override environment variables', () => {
    expect(parseCoreConfig({
      argv: ['--listen', '0.0.0.0:9000', '--config-dir=/srv/profer'],
      env: { PROFER_CORE_LISTEN: '127.0.0.1:7000', PROFER_CONFIG_DIR: '/tmp/profer' },
      homeDir: '/home/tester',
    })).toEqual({ host: '0.0.0.0', port: 9000, configDir: resolve('/srv/profer'), workspaceRoot: resolve('/srv/profer/workspaces'), profile: 'independent' })
  })

  test('profile：默认 independent，仅显式选择 embedded；常驻 owner 始终 independent', () => {
    expect(parseCoreConfig({ env: {}, homeDir: '/home/tester' }).profile).toBe('independent')
    expect(parseCoreConfig({ env: { PROFER_CORE_PROFILE: 'embedded' }, homeDir: '/home/tester' }).profile).toBe('embedded')
    expect(parseCoreConfig({ env: { PROFER_CORE_PROFILE: 'embedded' }, argv: ['--desktop-independent'], homeDir: '/home/tester' }).profile).toBe('independent')
    expect(parseCoreConfig({ env: { PROFER_CORE_PROFILE: 'independent' }, homeDir: '/home/tester' }).profile).toBe('independent')
    expect(() => parseCoreConfig({ env: { PROFER_CORE_PROFILE: 'other' }, homeDir: '/home/tester' })).toThrow('PROFER_CORE_PROFILE')
  })

  test.each(['PROFER_CORE_DESKTOP_PARENT_PIPE', 'PROFER_CORE_DESKTOP_PIPE'])('%s fails closed instead of starting a standalone listener', flag => {
    expect(() => parseCoreConfig({ argv: [], env: { [flag]: '1' }, homeDir: '/home/tester' })).toThrow('桌面管道')
  })

  test('embedded 自动化调度：默认关闭，PROFER_CORE_EMBEDDED_AUTOMATION=1 显式开启', () => {
    expect(parseCoreConfig({ env: { PROFER_CORE_PROFILE: 'embedded' }, homeDir: '/home/tester' }).automationScheduling).toBeUndefined()
    expect(parseCoreConfig({ env: { PROFER_CORE_PROFILE: 'embedded', PROFER_CORE_EMBEDDED_AUTOMATION: '1' }, homeDir: '/home/tester' }).automationScheduling).toBe(true)
    expect(parseCoreConfig({ env: { PROFER_CORE_EMBEDDED_AUTOMATION: '0' }, homeDir: '/home/tester' }).automationScheduling).toBeUndefined()
  })

  test('显式解析桌面只读索引路径，默认不启用', () => {
    expect(parseCoreConfig({ env: {}, homeDir: '/home/tester' }).desktopWorkspaceIndexPath).toBeUndefined()
    expect(parseCoreConfig({ env: { PROFER_CORE_DESKTOP_WORKSPACE_INDEX: '/desktop/agent-workspaces.json' } }).desktopWorkspaceIndexPath)
      .toBe(resolve('/desktop/agent-workspaces.json'))
  })

  test('解析本机Core的显式桌面v4索引写权限，默认仍只读', () => {
    expect(parseCoreConfig({ env: { PROFER_CORE_DESKTOP_WORKSPACE_INDEX: '/desktop/agent-workspaces.json' } }).desktopWorkspaceIndexWritable).toBeUndefined()
    expect(parseCoreConfig({ env: { PROFER_CORE_DESKTOP_WORKSPACE_INDEX: '/desktop/agent-workspaces.json', PROFER_CORE_DESKTOP_WORKSPACE_INDEX_WRITABLE: '1' } }))
      .toMatchObject({ desktopWorkspaceIndexPath: resolve('/desktop/agent-workspaces.json'), desktopWorkspaceIndexWritable: true })
  })

  test('显式渠道配置只保留与 Agent 地址匹配的确认，不自动批准旧地址', () => {
    const channel = { provider: 'anthropic', baseUrl: 'https://chat.invalid', agentBaseUrl: 'https://agent.invalid' }
    const env = { PROFER_CORE_CHANNELS_JSON: JSON.stringify([
      channel, { ...channel, confirmedPiAgentBaseUrl: channel.agentBaseUrl },
      { ...channel, confirmedPiAgentBaseUrl: 'https://obsolete.invalid' },
    ]) }
    expect(parseCoreConfig({ env }).channels?.map(item => item.confirmedPiAgentBaseUrl))
      .toEqual([undefined, channel.agentBaseUrl, undefined])
  })

  test('parses configured Pi channels', () => {
    expect(parseCoreConfig({
      env: {
        PROFER_CORE_CHANNELS_JSON: JSON.stringify([{ id: 'deepseek', name: 'DeepSeek', provider: 'deepseek', apiKey: 'secret', baseUrl: 'https://example.test' }]),
      },
      homeDir: '/home/tester',
    }).channels).toEqual([{ id: 'deepseek', name: 'DeepSeek', provider: 'deepseek', apiKey: 'secret', baseUrl: 'https://example.test' }])
  })

  test('外部 PDF 解析器只通过显式配置启用，默认交给内置解析器', () => {
    expect(parseCoreConfig({ env: {}, homeDir: '/home/tester' }).pdfTextExecutable).toBeUndefined()
    expect(parseCoreConfig({ env: { PROFER_CORE_PDF_TEXT_EXECUTABLE: ' /opt/homebrew/bin/pdftotext ' } }).pdfTextExecutable).toBe('/opt/homebrew/bin/pdftotext')
  })

  test('rejects invalid ports and hosts', () => {
    expect(parseCoreConfig({ argv: ['--mock-agent', '--listen', '127.0.0.1:0'] }).port).toBe(0)
    expect(() => parseCoreConfig({ argv: ['--mock-agent', '--listen', '0.0.0.0:0'] })).toThrow('invalid listen port')
    expect(() => parseCoreConfig({ argv: ['--listen', '127.0.0.1:0'] })).toThrow('invalid listen port')
    expect(() => parseCoreConfig({ argv: ['--listen', 'bad host:7788'] })).toThrow('invalid listen host')
  })

  test('falls back to the current user home when no home override is supplied', () => {
    expect(parseCoreConfig({ env: {} }).configDir).toBe(resolve(join(homedir(), '.profer')))
    expect(parseCoreConfig({ env: {} }).workspaceRoot).toBe(resolve(join(homedir(), '.profer', 'workspaces')))
  })
})
