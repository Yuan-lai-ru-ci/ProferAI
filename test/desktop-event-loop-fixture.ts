import { afterAll, beforeAll } from 'bun:test'

/** Electron 的窗口保持事件循环运行；单文件测试也要满足这一前提，才能观察 unref 截止计时器。 */
export function withDesktopEventLoop(): void {
  let handle: ReturnType<typeof setInterval>
  beforeAll(() => { handle = setInterval(() => {}, 1_000) })
  afterAll(() => { clearInterval(handle) })
}
