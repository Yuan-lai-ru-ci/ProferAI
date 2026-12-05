/**
 * 桌面操作工具的参数规范化。
 *
 * 工具面对模型使用 camelCase（与 Profer 其它工具一致），上游 Cua Driver 使用 snake_case。
 * 映射只在这一层发生：工具 schema 不泄漏上游命名，上游契约变化也只改这里。
 *
 * 纯函数，不依赖 Electron，可直接单测。
 */

const PARAM_ALIAS: Record<string, string> = {
  windowId: 'window_id',
  maxElements: 'max_elements',
  maxDepth: 'max_depth',
  includeScreenshot: 'include_screenshot',
  delayMs: 'delay_ms',
}

export function normalizeComputerInput(tool: string, input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue
    out[PARAM_ALIAS[key] ?? key] = value
  }
  // run_steps 的 observe 是 get_window_state 的参数对象；工具面用 boolean 表达「要不要观察」。
  if (tool === 'ComputerAct') {
    if (out.observe === true) out.observe = {}
    else if (out.observe === false) delete out.observe
  }
  return out
}
