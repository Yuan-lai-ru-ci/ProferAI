import { expect, test } from 'bun:test'
import { waitForCoreStartupSettled, type CoreStartupSnapshotLike } from './core-startup-gate'

function probe(initial: CoreStartupSnapshotLike, onChange?: (listener: (snapshot: CoreStartupSnapshotLike) => void) => () => void) {
  return {
    listCoreTargets: async () => initial,
    onCoreTargetChanged: onChange ?? (() => () => {}),
  }
}

test('远程目标 restoring 期间等待广播；已就绪目标立即放行', async () => {
  let emit: ((snapshot: CoreStartupSnapshotLike) => void) | undefined
  let unsubscribed = false
  const waiting = probe({ startup: 'restoring', currentId: 'remote' }, listener => {
    emit = listener
    return () => { unsubscribed = true }
  })
  let released = false
  const pending = waitForCoreStartupSettled(waiting, { pollMs: 60_000, timeoutMs: 5_000 }).then(() => { released = true })
  await Bun.sleep(10)
  expect(released).toBe(false)
  emit?.({ startup: undefined, currentId: 'remote' })
  await pending
  expect(released).toBe(true)
  expect(unsubscribed).toBe(true)

  let immediate = false
  await waitForCoreStartupSettled(probe({ startup: 'offline' }), { pollMs: 60_000, timeoutMs: 5_000 }).then(() => { immediate = true })
  expect(immediate).toBe(true)
})

test('本机内核启动中不阻塞首屏', async () => {
  const startedAt = Date.now()
  await waitForCoreStartupSettled(probe({ startup: 'restoring', currentId: 'local' }), { pollMs: 60_000, timeoutMs: 5_000 })
  expect(Date.now() - startedAt).toBeLessThan(200)
})

test('没有广播时由轮询发现失败，最终也会超时放行', async () => {
  let current: CoreStartupSnapshotLike = { startup: 'restoring', currentId: 'remote' }
  const polling = { listCoreTargets: async () => current, onCoreTargetChanged: () => () => {} }
  const startedAt = Date.now()
  setTimeout(() => { current = { startup: undefined, currentId: 'remote' } }, 20)
  await waitForCoreStartupSettled(polling, { pollMs: 10, timeoutMs: 2_000 })
  expect(Date.now() - startedAt).toBeLessThan(1_000)

  await waitForCoreStartupSettled(probe({ startup: 'restoring', currentId: 'remote' }), { pollMs: 60_000, timeoutMs: 30 })
})

test('读取目标瞬时报错时继续轮询，不提前放行', async () => {
  let calls = 0
  const flaky = {
    listCoreTargets: async (): Promise<CoreStartupSnapshotLike> => {
      calls += 1
      if (calls < 3) throw new Error('main ipc not ready')
      return { startup: undefined }
    },
    onCoreTargetChanged: () => () => {},
  }
  await waitForCoreStartupSettled(flaky, { pollMs: 5, timeoutMs: 1_000 })
  expect(calls).toBeGreaterThanOrEqual(3)
})

test('中止信号会立即释放门禁，不保留监听', async () => {
  let unsubscribed = false
  const controller = new AbortController()
  const pending = waitForCoreStartupSettled(probe({ startup: 'restoring' }, () => () => { unsubscribed = true }), {
    pollMs: 60_000, timeoutMs: 5_000, signal: controller.signal,
  })
  controller.abort()
  await pending
  expect(unsubscribed).toBe(true)
})