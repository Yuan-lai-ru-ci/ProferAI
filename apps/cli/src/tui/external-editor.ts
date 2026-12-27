/**
 * Ctrl+G 外部编辑器：把当前输入内容写进临时 Markdown 文件，交给用户配置的编辑器修改，
 * 编辑器正常退出后把内容读回输入框。
 *
 * 对齐 pi CLI / Claude Code 的 Ctrl+G 行为：
 * - 编辑器命令取 `$VISUAL` / `$EDITOR`，缺省 vi（Windows notepad）。
 * - 用 spawn 异步启动并继承 stdio，不用 spawnSync（避免占住 stdin 与终端竞争）。
 * - 临时目录在 finally 里清理；失败只返回信息，不抛异常打断 TUI。
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export type ExternalEditorResult = { status: 'complete'; content: string } | { status: 'failed'; message: string }

export function editorCommand(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const configured = env.VISUAL?.trim() || env.EDITOR?.trim()
  if (configured) return configured
  return platform === 'win32' ? 'notepad' : 'vi'
}

/**
 * 解析编辑器命令字符串（支持单双引号；POSIX 下保留反斜杠转义，Windows 下保留路径反斜杠）。
 */
export function parseEditorCommand(command: string, platform: NodeJS.Platform = process.platform): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  let inToken = false
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!
    if (quote) {
      if (ch === quote) {
        quote = null
      } else if (ch === '\\' && i + 1 < command.length && (platform !== 'win32' || command[i + 1] === '"' || command[i + 1] === '\\')) {
        if (quote === '"') current += command[++i]!
        else current += ch
      } else {
        current += ch
      }
      continue
    }
    if (/\s/.test(ch)) {
      if (inToken) { tokens.push(current); current = ''; inToken = false }
      continue
    }
    inToken = true
    if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '\\' && platform !== 'win32' && i + 1 < command.length) {
      current += command[++i]!
    } else {
      current += ch
    }
  }
  if (inToken) tokens.push(current)
  return tokens
}

function quoteWindowsArg(arg: string): string {
  if (!arg) return '""'
  if (!/[\s"&|<>^()]/.test(arg)) return arg
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`
}

function needsWindowsShell(editor: string): boolean {
  if (/\.(cmd|bat)$/i.test(editor)) return true
  if (editor.includes('\\') || editor.includes('/')) return false
  if (/\.(exe|com)$/i.test(editor)) return false
  return editor.toLowerCase() !== 'notepad'
}

export async function editInExternalEditor(options: {
  command: string
  content: string
  /** 供测试注入；默认使用 child_process.spawn。 */
  spawnFn?: typeof spawn
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
}): Promise<ExternalEditorResult> {
  const spawnFn = options.spawnFn ?? spawn
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  let directory: string | undefined
  try {
    directory = mkdtempSync(join(tmpdir(), 'profer-editor-'))
    const filePath = join(directory, 'prompt.md')
    writeFileSync(filePath, options.content, 'utf8')
    const [editor, ...editorArgs] = parseEditorCommand(options.command, platform)
    if (!editor) return { status: 'failed', message: '未配置外部编辑器（设置 VISUAL 或 EDITOR）' }
    const exit = await new Promise<number | NodeJS.Signals | null>((resolve) => {
      const child = platform === 'win32' && needsWindowsShell(editor)
        ? spawnFn(
            env.ComSpec || 'cmd.exe',
            ['/d', '/s', '/c', `"${[editor, ...editorArgs, filePath].map(quoteWindowsArg).join(' ')}"`],
            { stdio: 'inherit', windowsVerbatimArguments: true },
          )
        : spawnFn(editor, [...editorArgs, filePath], { stdio: 'inherit' })
      child.on('error', () => resolve(null))
      child.on('close', (code, signal) => resolve(code ?? signal))
    })
    if (exit === null) return { status: 'failed', message: `无法启动外部编辑器：${options.command}` }
    if (exit !== 0) return { status: 'failed', message: `外部编辑器异常退出（${exit}），输入未修改` }
    const content = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/\n$/, '')
    return { status: 'complete', content }
  } catch (error) {
    return { status: 'failed', message: `外部编辑器失败：${error instanceof Error ? error.message : String(error)}` }
  } finally {
    try { if (directory) rmSync(directory, { recursive: true, force: true }) } catch { /* 清理失败不影响输入 */ }
  }
}
