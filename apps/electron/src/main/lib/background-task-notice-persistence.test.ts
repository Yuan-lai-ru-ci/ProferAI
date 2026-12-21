/**
 * 后台命令完成通知的落盘/读回契约。
 *
 * 回归：detached 通知曾用旧 AgentMessage `role: 'status'` 落盘，读回时被
 * convertLegacyMessage 转成带 error 的 assistant 消息 → 退出码 0 的正常输出整段显示成红字。
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

mock.module('electron', () => ({
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => undefined },
  app: { getPath: () => '', isPackaged: false },
  clipboard: { readText: () => '', writeText: () => undefined },
  dialog: {},
  nativeImage: {},
  nativeTheme: {},
  Notification: class {},
  powerMonitor: {},
  powerSaveBlocker: {},
  safeStorage: {},
  screen: {},
  shell: {},
  systemPreferences: {},
}))

let root = ''
let sessions: typeof import('./agent-session-manager')

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'profer-background-notice-test-'))
  process.env.PROFER_CONFIG_DIR = root
  const cacheKey = `${Date.now()}-${Math.random()}`
  sessions = await import(`./agent-session-manager?background-notice-test=${cacheKey}`)
})

afterEach(() => {
  delete process.env.PROFER_CONFIG_DIR
  if (root) rmSync(root, { recursive: true, force: true })
})

const NOTICE_CONTENT = "python3 -c \"print('ok')\"\n退出码: 0\nok\n"

describe('后台命令通知落盘与读回', () => {
  test('Given 通知按 SDK 系统消息落盘 When 从会话文件读回 Then 仍是 background_task_notice 且不带 error', () => {
    const session = sessions.createAgentSession('后台通知')
    const notice = sessions.createBackgroundTaskNoticeMessage(NOTICE_CONTENT)
    expect(notice).toMatchObject({ type: 'system', subtype: 'background_task_notice', content: [NOTICE_CONTENT] })
    expect('role' in notice).toBe(false)
    const noticeUuid = (notice as unknown as { uuid: string }).uuid
    expect(typeof noticeUuid).toBe('string')

    sessions.appendSDKMessages(session.id, [notice])
    const readBack = sessions.getAgentSessionSDKMessages(session.id)
    expect(readBack).toHaveLength(1)
    expect(readBack[0]).toMatchObject({
      type: 'system',
      subtype: 'background_task_notice',
      uuid: noticeUuid,
      content: [NOTICE_CONTENT],
    })
    expect('error' in readBack[0]!).toBe(false)
  })

  test('Given 历史误写成 role=status 的无 errorCode 通知 When 读回 Then 归一为系统通知而不是 assistant error', () => {
    const parsed = sessions.parseSDKMessageLine(JSON.stringify({
      id: 'legacy-notice-1',
      role: 'status',
      content: NOTICE_CONTENT,
      createdAt: 123,
    }), 'sess-1')
    expect(parsed).toMatchObject({
      type: 'system',
      subtype: 'background_task_notice',
      uuid: 'legacy-notice-1',
      content: [NOTICE_CONTENT],
      _createdAt: 123,
    })
    expect('error' in parsed!).toBe(false)
  })

  test('Given 历史带 errorCode 的 status 错误卡 When 读回 Then 仍按 assistant error 渲染', () => {
    const parsed = sessions.parseSDKMessageLine(JSON.stringify({
      id: 'legacy-error-1',
      role: 'status',
      content: '执行错误: boom',
      createdAt: 456,
      errorCode: 'unknown_error',
      errorTitle: '执行错误',
      errorCanRetry: true,
    }), 'sess-2')
    expect(parsed).toMatchObject({
      type: 'assistant',
      error: { message: '执行错误: boom', errorType: 'unknown_error' },
      _errorTitle: '执行错误',
      _errorCanRetry: true,
    })
  })
})
