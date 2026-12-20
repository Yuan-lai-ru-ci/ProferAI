import * as React from 'react'
import { startVisibleInterval } from '@/lib/visible-interval'

/**
 * 在组件内启动可见性感知的周期回调（性能 P1-2）。
 *
 * 语义与 `useEffect(() => { const t = setInterval(cb, ms); return () => clearInterval(t) }, deps)` 相同，
 * 仅增加「页面隐藏时暂停、恢复可见后重新计时、隐藏期间不补跑」的门控。
 * 适用于纯视觉/倒计时类刷新；会影响正确性或后端状态的轮询请直接使用 setInterval。
 *
 * @param callback 每次 tick 调用的回调（可随渲染变化，内部始终调用最新值）
 * @param intervalMs 周期（毫秒）；传 `null` 或 `<= 0` 时不启动
 * @param enabled 是否启用（可选，默认启用）；用于按需开启/关闭定时器
 */
export function useVisibleInterval(
  callback: () => void,
  intervalMs: number | null,
  enabled = true,
): void {
  const callbackRef = React.useRef(callback)
  callbackRef.current = callback
  const active = enabled && intervalMs !== null && intervalMs > 0

  React.useEffect(() => {
    if (!active) return
    return startVisibleInterval(() => callbackRef.current(), intervalMs as number)
  }, [active, intervalMs])
}
