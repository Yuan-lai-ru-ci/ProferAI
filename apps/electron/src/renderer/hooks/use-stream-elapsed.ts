import * as React from 'react'

/**
 * 流式进行中的秒级计时。
 *
 * running 为 true 时从首次激活开始计时；ticking 控制是否每秒触发重渲染
 *（比如展开明细时不需要刷新数字）。running 结束后归零，下一轮流式重新开始。
 */
export function useStreamElapsed(running: boolean, ticking = running): number {
  const startRef = React.useRef<number | null>(null)
  const [tick, setTick] = React.useState(0)

  React.useEffect(() => {
    startRef.current = running ? (startRef.current ?? Date.now()) : null
  }, [running])

  React.useEffect(() => {
    if (!running || !ticking) return
    const timer = window.setTimeout(() => setTick(value => value + 1), 1000)
    return () => window.clearTimeout(timer)
  }, [running, ticking, tick])

  if (startRef.current === null) return 0
  return Math.max(0, Math.floor((Date.now() - startRef.current) / 1000))
}
