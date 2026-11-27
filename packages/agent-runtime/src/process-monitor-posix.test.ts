import { expect, test } from 'bun:test'
import { parsePsOutput } from './process-monitor-posix'

test('解析 C locale 的 ps lstart 为毫秒启动时间', () => {
  const [info] = parsePsOutput('  123   1 Wed Nov 25 16:40:54 2026   /usr/bin/sleep    sleep 30\n')
  expect(info).toMatchObject({ pid: 123, ppid: 1, name: '/usr/bin/sleep', cmd: 'sleep 30' })
  expect(info!.startTime).toBe(Date.parse('Wed Nov 25 16:40:54 2026'))
})

test('无法解析本地化 lstart 时不伪造启动时间', () => {
  // 非 C locale 的 lstart（如中文「三 11月/25 …」）不可靠，宁可缺省也不猜。
  const [info] = parsePsOutput('  456   1 三 11月/25 16:40:54 2026   /usr/bin/sleep    sleep 30\n')
  expect(info).toMatchObject({ pid: 456, ppid: 1 })
  expect(info!.startTime).toBeUndefined()
})
