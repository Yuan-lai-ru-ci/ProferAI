/**
 * 手写笔设备判定（渲染进程共用）
 *
 * 背景：Wacom 在 macOS 上常把笔报成 pointerType='mouse'，只能靠压力区分：
 * 鼠标按下时 Chromium 固定报 0.5；笔的压力会偏离 0.5，轻触时可能低到接近 0。
 *
 * 只在 pointerdown（以及已确认的笔迹绘制中）调用：鼠标 hover 的 pressure=0
 * 不参与判定，否则悬停会被误判成笔。
 */
export interface PenLikePointer {
  pointerType: string
  pressure: number
}

const MOUSE_DEFAULT_PRESSURE = 0.5
const PRESSURE_EPSILON = 0.02

export function isPenLikePointer(event: PenLikePointer): boolean {
  if (event.pointerType === 'pen') return true
  if (event.pointerType !== 'mouse') return false
  return Math.abs(event.pressure - MOUSE_DEFAULT_PRESSURE) > PRESSURE_EPSILON
}
