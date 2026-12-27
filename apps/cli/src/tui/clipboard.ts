/**
 * 终端剪贴板写入（`/copy` 与 Ctrl+X）。
 *
 * 与 pi CLI 同源的能力集合，但实现保持最小：
 * 1. 原生剪贴板（pi-tui 自带 macOS/Windows/Linux-X11 预编译模块，`setText`）；
 * 2. 平台命令行（pbcopy / clip / wl-copy / xclip / xsel / termux）；
 * 3. 远程或无显示环境退回 OSC 52，由终端模拟器写本机剪贴板。
 *
 * 抽成纯函数便于单测：`clipboardCommands` 只决定用哪些命令，`emitOsc52` 只写序列。
 */
import { spawn } from 'node:child_process'
import { getNativeClipboard } from '@earendil-works/pi-tui'

/** OSC 52 承载负载过大会被终端丢弃，与 pi CLI 同一上限。 */
export const MAX_OSC52_ENCODED_LENGTH = 100_000

export type CopyResult = { ok: true; via: 'native' | 'command' | 'osc52'; command?: string } | { ok: false; message: string }

/** 远程会话（SSH / mosh / 显式开启）即使本机无原生剪贴板，也能通过 OSC 52 复制到客户端。 */
export function isRemoteSession(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.SSH_CONNECTION || env.SSH_CLIENT || env.MOSH_CONNECTION || env.PROFER_CLIPBOARD_OSC52 === '1')
}

/** 按平台列出可用的命令行剪贴板写入命令（顺序即优先级）。 */
export function clipboardCommands(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): { command: string; args: string[] }[] {
  if (platform === 'darwin') return [{ command: 'pbcopy', args: [] }]
  if (platform === 'win32') return [{ command: 'clip', args: [] }]
  const commands: { command: string; args: string[] }[] = []
  if (env.TERMUX_VERSION) commands.push({ command: 'termux-clipboard-set', args: [] })
  if (env.WAYLAND_DISPLAY) commands.push({ command: 'wl-copy', args: ['-t', 'text/plain'] })
  if (env.DISPLAY) commands.push({ command: 'xclip', args: ['-selection', 'clipboard'] }, { command: 'xsel', args: ['--clipboard', '--input'] })
  return commands
}

/** 把文本编码成 OSC 52 写入序列；超长负载返回 undefined（终端会截断）。 */
export function osc52Sequence(text: string): string | undefined {
  const encoded = Buffer.from(text, 'utf8').toString('base64')
  if (encoded.length > MAX_OSC52_ENCODED_LENGTH) return undefined
  return `\x1b]52;c;${encoded}\x07`
}

function runWithInput(command: string, args: string[], input: string, timeoutMs: number): Promise<boolean> {
  return new Promise(resolve => {
    let settled = false
    const finish = (ok: boolean) => { if (!settled) { settled = true; resolve(ok) } }
    try {
      const child = spawn(command, args, { stdio: ['pipe', 'ignore', 'ignore'] })
      const timer = setTimeout(() => { child.kill(); finish(false) }, timeoutMs)
      child.on('error', () => { clearTimeout(timer); finish(false) })
      child.on('close', code => { clearTimeout(timer); finish(code === 0) })
      child.stdin.on('error', () => finish(false))
      child.stdin.end(input, 'utf8')
    } catch { finish(false) }
  })
}

/**
 * 把文本写进剪贴板。顺序：原生模块 → 平台命令 → OSC 52（仅远程/无显示时）。
 * 返回实际生效的通道，供 TUI 提示与测试断言。
 */
export async function copyToClipboard(text: string, options: {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  write?: (sequence: string) => void
  native?: { setText?(value: string): Promise<void> } | undefined
  runCommand?: typeof runWithInput
} = {}): Promise<CopyResult> {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  if (!text) return { ok: false, message: '没有可复制的内容' }

  const native = 'native' in options ? options.native : getNativeClipboard()
  if (native?.setText) {
    try { await native.setText(text); return { ok: true, via: 'native' } } catch { /* 失败继续走命令 */ }
  }
  const run = options.runCommand ?? runWithInput
  for (const item of clipboardCommands(platform, env)) {
    if (await run(item.command, item.args, text, 5000)) return { ok: true, via: 'command', command: item.command }
  }
  // Linux 若原生模块与 wl-copy/xclip/xsel 均不可用（如 Wayland-only 未装工具或 musl），也退回 OSC 52。
  if (isRemoteSession(env) || platform === 'linux') {
    const sequence = osc52Sequence(text)
    if (sequence) {
      ;(options.write ?? (chunk => process.stdout.write(chunk)))(sequence)
      return { ok: true, via: 'osc52' }
    }
    return { ok: false, message: '文本过长，终端剪贴板（OSC 52）无法承载' }
  }
  return { ok: false, message: '没有可用的剪贴板（安装 pbcopy / clip / wl-copy / xclip 之一）' }
}
