export interface LightTerminalTheme {
  brightYellow: string
}

/** 将当前皮肤的 warning 前景色映射到 PowerShell 的 ANSI 亮黄色命令色。 */
export function resolveLightTerminalTheme(
  warningForeground: string,
  fallback: string,
): LightTerminalTheme {
  const token = warningForeground.trim()
  if (!token) return { brightYellow: fallback }
  const color = /^(?:#|rgba?\(|hsla?\()/i.test(token) ? token : `hsl(${token})`
  return { brightYellow: color }
}
