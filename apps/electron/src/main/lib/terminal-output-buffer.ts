/**
 * 终端回放缓冲。
 *
 * 视图卸载不杀 PTY，切回标签时按有限缓冲回放输出。缓冲只保留末尾 maxChars 个字符，
 * sequence 始终对应最后一次接收的输出事件，Renderer 用它做去重与 ACK。
 */

import type { TerminalOutputEvent } from '@profer/shared'

export interface TerminalOutputBuffer {
  /** 当前仍保留在内存中的原始 PTY 输出。 */
  output: string
  /** 单终端最后接收的输出事件序号。 */
  sequence: number
}

export function createTerminalOutputBuffer(): TerminalOutputBuffer {
  return { output: '', sequence: 0 }
}

/** 追加一批输出并裁剪到 maxChars；保持 sequence 单调递增。 */
export function appendTerminalOutput(
  buffer: TerminalOutputBuffer,
  event: TerminalOutputEvent,
  maxChars: number,
): TerminalOutputBuffer {
  const output = `${buffer.output}${event.data}`
  return {
    output: output.length > maxChars ? output.slice(output.length - maxChars) : output,
    sequence: event.sequence,
  }
}