/**
 * GPU 降级看门狗（P1-5）的契约：
 *
 * - 只对 GPU 进程的「非正常退出」反应，其他子进程（Utility/Zygote/Sandbox helper）不能误报；
 * - 同一次运行只提示用户一次，但每次崩溃都要留下日志；
 * - 提示优先走桌面通知，通知不可用/失败时退化为系统对话框；
 * - 监听器与提示的任何失败都不能把主进程带崩。
 */
import { describe, expect, test } from 'bun:test'

import {
  GPU_WATCHDOG_BODY,
  GPU_WATCHDOG_LOG_EVENT,
  GPU_WATCHDOG_TITLE,
  createGpuWatchdog,
  describeGpuProcessCrash,
  installGpuWatchdog,
} from './gpu-watchdog'

describe('GPU 崩溃判别', () => {
  test('GPU 进程崩溃（crashed / killed / oom 等）被识别', () => {
    expect(describeGpuProcessCrash({ type: 'GPU', reason: 'crashed', exitCode: 0 })).toEqual({ reason: 'crashed', exitCode: 0 })
    expect(describeGpuProcessCrash({ type: 'GPU', reason: 'oom', exitCode: -9 })).toEqual({ reason: 'oom', exitCode: -9 })
    // 大小写差异不能漏判
    expect(describeGpuProcessCrash({ type: 'gpu', reason: 'killed' })?.reason).toBe('killed')
  })

  test('非 GPU 子进程退出不处理', () => {
    expect(describeGpuProcessCrash({ type: 'Utility', reason: 'crashed' })).toBeNull()
    expect(describeGpuProcessCrash({ type: 'Zygote', reason: 'crashed' })).toBeNull()
    expect(describeGpuProcessCrash({ type: 'Sandbox helper', reason: 'crashed' })).toBeNull()
    expect(describeGpuProcessCrash({ type: 'Renderer', reason: 'crashed' })).toBeNull()
  })

  test('正常退出（clean-exit）不算崩溃', () => {
    expect(describeGpuProcessCrash({ type: 'GPU', reason: 'clean-exit', exitCode: 0 })).toBeNull()
  })

  test('缺失字段不抛异常：reason 缺省为 unknown，exitCode 缺省为 null', () => {
    expect(describeGpuProcessCrash({ type: 'GPU' })).toEqual({ reason: 'unknown', exitCode: null })
    expect(describeGpuProcessCrash({})).toBeNull()
    expect(describeGpuProcessCrash(null)).toBeNull()
    expect(describeGpuProcessCrash(undefined)).toBeNull()
    // 非数字 exitCode 当作缺失，不把 NaN 写进日志
    expect(describeGpuProcessCrash({ type: 'GPU', reason: 'crashed', exitCode: Number.NaN })?.exitCode).toBeNull()
  })
})

describe('GPU 看门狗：日志与一次性提示', () => {
  function harness(overrides: Partial<Parameters<typeof createGpuWatchdog>[0]> = {}) {
    const logs: Array<{ event: string; detail: Record<string, unknown> }> = []
    const notifications: Array<{ title: string; body: string }> = []
    const alerts: Array<{ title: string; message: string }> = []
    const watchdog = createGpuWatchdog({
      log: (event, detail) => { logs.push({ event, detail }) },
      notificationSupported: () => true,
      notify: options => { notifications.push(options) },
      alert: options => { alerts.push(options) },
      now: () => Date.parse('2026-12-20T00:00:00.000Z'),
      ...overrides,
    })
    return { watchdog, logs, notifications, alerts }
  }

  test('GPU 崩溃：写日志、弹一次通知，文案包含重启建议', () => {
    const { watchdog, logs, notifications, alerts } = harness()
    expect(watchdog.handleChildProcessGone({ type: 'GPU', reason: 'crashed', exitCode: 1 })).toBe(true)
    expect(watchdog.hasNotified()).toBe(true)
    expect(logs).toHaveLength(1)
    expect(logs[0]?.event).toBe(GPU_WATCHDOG_LOG_EVENT)
    expect(logs[0]?.detail).toMatchObject({ type: 'GPU', reason: 'crashed', exitCode: 1, notifiedBefore: false })
    expect(notifications).toEqual([{ title: GPU_WATCHDOG_TITLE, body: GPU_WATCHDOG_BODY }])
    expect(alerts).toHaveLength(0)
    expect(GPU_WATCHDOG_BODY).toContain('重启')
  })

  test('同一次运行第二次 GPU 崩溃：不再提示，但日志照写', () => {
    const { watchdog, logs, notifications, alerts } = harness()
    watchdog.handleChildProcessGone({ type: 'GPU', reason: 'crashed', exitCode: 1 })
    expect(watchdog.handleChildProcessGone({ type: 'GPU', reason: 'crashed', exitCode: 1 })).toBe(false)
    expect(watchdog.handleChildProcessGone({ type: 'GPU', reason: 'oom', exitCode: -9 })).toBe(false)

    expect(notifications).toHaveLength(1)
    expect(alerts).toHaveLength(0)
    expect(logs).toHaveLength(3)
    // 第二次起日志带上「已提示过」标记，便于判断是否同一轮反复崩溃
    expect(logs[1]?.detail.notifiedBefore).toBe(true)
    expect(logs[2]?.detail).toMatchObject({ reason: 'oom', notifiedBefore: true })
  })

  test('非 GPU 子进程与 clean-exit：不写日志、不提示', () => {
    const { watchdog, logs, notifications, alerts } = harness()
    expect(watchdog.handleChildProcessGone({ type: 'Utility', reason: 'crashed' })).toBe(false)
    expect(watchdog.handleChildProcessGone({ type: 'GPU', reason: 'clean-exit' })).toBe(false)
    expect(watchdog.hasNotified()).toBe(false)
    expect(logs).toHaveLength(0)
    expect(notifications).toHaveLength(0)
    expect(alerts).toHaveLength(0)
  })

  test('桌面通知不可用时退化为系统对话框（同样只提示一次）', () => {
    const { watchdog, logs, notifications, alerts } = harness({ notificationSupported: () => false })
    expect(watchdog.handleChildProcessGone({ type: 'GPU', reason: 'crashed' })).toBe(true)
    expect(notifications).toHaveLength(0)
    expect(alerts).toEqual([{ title: GPU_WATCHDOG_TITLE, message: GPU_WATCHDOG_BODY }])
    expect(logs).toHaveLength(1)

    watchdog.handleChildProcessGone({ type: 'GPU', reason: 'crashed' })
    expect(alerts).toHaveLength(1)
  })

  test('通知抛错时退化到对话框，不会让崩溃处理中断', () => {
    const { watchdog, alerts } = harness({
      notify: () => { throw new Error('通知进程不可用') },
    })
    expect(watchdog.handleChildProcessGone({ type: 'GPU', reason: 'crashed' })).toBe(true)
    expect(alerts).toHaveLength(1)
  })

  test('日志与提示都抛错也不向上抛（诊断不能把主进程带崩）', () => {
    const watchdog = createGpuWatchdog({
      log: () => { throw new Error('磁盘满') },
      notificationSupported: () => true,
      notify: () => { throw new Error('通知失败') },
      alert: () => { throw new Error('对话框失败') },
    })
    expect(() => watchdog.handleChildProcessGone({ type: 'GPU', reason: 'crashed' })).not.toThrow()
    // 即便展示失败也视为「已经提示过」，不会每次崩溃都反复尝试弹窗轰炸用户。
    expect(watchdog.hasNotified()).toBe(true)
  })
})

describe('GPU 看门狗：事件安装', () => {
  test("installGpuWatchdog 只监听 child-process-gone，并把事件转给看门狗", () => {
    const listeners = new Map<string, (event: unknown, details: { type?: string; reason?: string; exitCode?: number }) => void>()
    const target = {
      on: (event: 'child-process-gone', listener: (event: unknown, details: { type?: string; reason?: string; exitCode?: number }) => void) => {
        listeners.set(event, listener)
      },
    }
    const logs: string[] = []
    const alerts: Array<{ title: string; message: string }> = []
    const watchdog = installGpuWatchdog({
      target,
      log: event => { logs.push(event) },
      notificationSupported: () => false,
      alert: options => { alerts.push(options) },
    })
    expect([...listeners.keys()]).toEqual(['child-process-gone'])

    const listener = listeners.get('child-process-gone')!
    listener({}, { type: 'Utility', reason: 'crashed' })
    expect(alerts).toHaveLength(0)

    listener({}, { type: 'GPU', reason: 'crashed', exitCode: 1 })
    expect(alerts).toHaveLength(1)
    expect(watchdog.hasNotified()).toBe(true)
    expect(logs).toEqual([GPU_WATCHDOG_LOG_EVENT])

    // 重复事件不再提示
    listener({}, { type: 'GPU', reason: 'crashed', exitCode: 1 })
    expect(alerts).toHaveLength(1)
    expect(logs).toHaveLength(2)
  })
})
