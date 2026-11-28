import * as React from 'react'

/**
 * 流式进行中的秒级计时。
 *
 * running 为 true 时从首次激活开始计时；ticking 控制是否每秒触发重渲染
 *（比如展开明细时不需要刷新数字）。running 结束后归零，下一轮流式重新开始。
 *
 * startedAt（绝对时间戳，epoch ms）可选：传入时优先以它为起点。切换会话会让过程块
 * 卸载/重挂载，若只依赖本地 ref 记录起点，计时会被清零重算（会话 A 已经跑了 1 分钟，
 * 切走再切回来又从 0 开始）。用本轮真正开始的时间戳（streamState.startedAt）作为起点，
 * 重挂载后仍是「now - startedAt」，读数连续。
 */
export function useStreamElapsed(running: boolean, ticking = running, startedAt?: number): number {
  const startRef = React.useRef<number | null>(null)
  const [tick, setTick] = React.useState(0)

  // 有外部绝对起点时无需本地快照；否则沿用「首次激活」兜底。
  React.useEffect(() => {
    if (startedAt != null) return
    startRef.current = running ? (startRef.current ?? Date.now()) : null
  }, [running, startedAt])

  React.useEffect(() => {
    if (!running || !ticking) return
    const timer = window.setTimeout(() => setTick(value => value + 1), 1000)
    return () => window.clearTimeout(timer)
  }, [running, ticking, tick])

  const start = startedAt ?? startRef.current
  if (!running || start == null) return 0
  return Math.max(0, Math.floor((Date.now() - start) / 1000))
}
