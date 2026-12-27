/**
 * 统一输出与退出码约定。
 *
 * 设计目标：CLI 主要消费者是「上下文有限的 Agent」。因此：
 *   - 机器可读结果走 stdout（--json 时为单个 JSON）
 *   - 人读日志 / 进度 / 错误走 stderr，绝不污染 stdout 的数据
 *   - 退出码：0 成功，1 运行期错误（找不到会话等），2 用法错误（参数非法）
 */

export const EXIT_OK = 0
export const EXIT_ERROR = 1
export const EXIT_USAGE = 2

export function shouldColor(stream: NodeJS.WriteStream): boolean {
  if (process.env.FORCE_COLOR && process.env.FORCE_COLOR !== '0') return true
  if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== '') return false
  return Boolean(stream.isTTY)
}

function makeStyler(stream: NodeJS.WriteStream) {
  const wrap = (open: string, close: string) => (text: string) => shouldColor(stream) && text ? `\x1b[${open}m${text}\x1b[${close}m` : text
  return {
    bold: wrap('1', '22'),
    dim: wrap('2', '22'),
    accent: wrap('32', '39'),
    cyan: wrap('36', '39'),
    yellow: wrap('33', '39'),
    magenta: wrap('35', '39'),
    red: wrap('31', '39'),
    gray: wrap('90', '39'),
  }
}

/** TTY 感知的 stdout 样式（管道 / --json / NO_COLOR 自动退化为纯文本）。 */
export const cliStyle = makeStyler(process.stdout)
/** TTY 感知的 stderr 样式（帮助页、提示、向导与错误使用）。 */
export const errStyle = makeStyler(process.stderr)

/** 写一行人读信息到 stderr。 */
export function info(msg: string): void {
  process.stderr.write(msg + '\n')
}

/** 写错误到 stderr（带 error: 前缀）。 */
export function errorLine(msg: string): void {
  process.stderr.write(`${errStyle.red(errStyle.bold('error:'))} ${msg}\n`)
}

/** 输出机器可读 JSON 到 stdout。 */
export function emitJson(data: unknown): void {
  process.stdout.write(JSON.stringify(data, null, 2) + '\n')
}

/** 输出纯文本到 stdout（不加额外换行外的内容）。 */
export function emitText(text: string): void {
  process.stdout.write(text.endsWith('\n') ? text : text + '\n')
}

/** 命令处理函数约定的返回：退出码。 */
export type CommandExit = number

/** 抛出此错误表示用法错误（参数非法），主入口据此返回 EXIT_USAGE。 */
export class UsageError extends Error {}

/**
 * 诊断输出隔离（本地 run --local 与 rpc 共用）。
 *
 * 背景：这两条路径会把 Pi SDK 等第三方库拉进同一进程，库代码会用 `console.log`
 * 在 stdout 上打日志，污染可解析的 stdout（json / stream-json / rpc 协议帧）。
 * 这里把 console 的四个诊断方法改道 → stderr。
 *
 * 只动 console，**不动 `process.stdout.write`**：结果输出（emitJson / emitText /
 * stream-json）与 rpc 协议帧都直接走 `process.stdout.write`，不能被动改道。
 *   - console.log/info/warn/error（含库内 console 输出） → stderr
 *   - 我们自己的 stdout 结果 / 协议帧 → stdout
 *
 * 在真正进入这两条路径前安装（见 index.ts）。幂等；其它命令不调用它，行为不变。
 */
let diagnosticsInstalled = false
export function installDiagnosticsToStderr(): void {
  if (diagnosticsInstalled) return
  diagnosticsInstalled = true
  const write = (...args: unknown[]) => {
    let text = ''
    for (let index = 0; index < args.length; index += 1) {
      if (index > 0) text += ' '
      const item = args[index]
      if (typeof item === 'string') text += item
      else if (item instanceof Error) text += item.stack ?? item.message
      else {
        try { text += JSON.stringify(item) } catch { text += String(item) }
      }
    }
    process.stderr.write(text + '\n')
  }
  console.log = write
  console.info = write
  console.warn = write
  console.error = write
}
