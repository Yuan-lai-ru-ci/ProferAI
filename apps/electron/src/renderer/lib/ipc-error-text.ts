/**
 * 剥离 Electron `ipcRenderer.invoke` 给主进程错误加的包装：
 * `Error invoking remote method '<channel>': [Error: ][CoreClientError: ]<主进程文案>`。
 *
 * 只剥包装，不改写文案本身；没有可用文案时返回 fallback。
 * 同一前缀的剥离写法散落在 file-browser / useProjectActions / agent-message-payload，
 * 新代码统一走这里，避免用户看到 `Error invoking remote method 'agent:xxx'` 这类实现细节。
 */
export function toIpcErrorText(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const text = raw
    .replace(/^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/, '')
    .replace(/^(?:Error:\s*)?CoreClientError:\s*/, '')
    .replace(/^Error:\s*/i, '')
    .trim()
  return text || fallback
}
