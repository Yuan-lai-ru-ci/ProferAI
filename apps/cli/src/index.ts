#!/usr/bin/env bun
/**
 * profer — Profer 命令行工具入口。
 *
 * 用法：
 *   profer <command> [subcommand] [args] [--flags]
 *   profer session list|info|outline|search|export ...
 *   profer profile show|get|set|context|search ...
 *
 * 全局 flag：
 *   --json            输出机器可读 JSON
 *   --config-dir DIR  指定 Profer 配置目录（默认 ~/.profer，PROFER_DEV=1 → ~/.profer-dev）
 *   --dev             使用 ~/.profer-dev
 *
 * 设计：命令注册表驱动（registry.ts）。`session` 与 `profile` 是命名空间，
 * 其下的命令各自在 commands/ 注册。扩面只加文件。
 */
import { version } from '../package.json'
import { CORE_EXECUTOR_ENV_FLAG } from '@profer/shared'
import { parseArgs, boolFlag, strFlag } from './args'
import { getCommand, commandsInNamespace } from './registry'
import { EXIT_OK, EXIT_USAGE, EXIT_ERROR, UsageError, errStyle, errorLine, info, emitText, installDiagnosticsToStderr } from './output'
import { visibleWidth } from '@earendil-works/pi-tui'
import type { PathOptions } from './paths'

// 注册命令（import 即注册）
import './commands/list'
import './commands/info'
import './commands/outline'
import './commands/search'
import './commands/export'
import './commands/profile'
import './commands/run'
import './commands/core'
import './commands/serve'
import './commands/channel'
import './commands/rpc'
import './commands/acp'
import './commands/auth'
import './commands/tui'

/** 已知命名空间。`session` 的命令历史上注册为顶层名，查找时会回落到顶层。 */
const NAMESPACES = ['session', 'profile', 'core', 'channel'] as const

function padVisible(text: string, target: number): string {
  return text + ' '.repeat(Math.max(0, target - visibleWidth(text)))
}

function formatUsage(usage: string): string {
  const parts = usage.split(' ')
  if (!parts.length) return usage
  const styled: string[] = []
  let pastFlags = false
  for (const [i, part] of parts.entries()) {
    if (part.startsWith('-') || part.startsWith('[')) pastFlags = true
    if (!pastFlags && i < 2 && !part.startsWith('<') && part !== '|') styled.push(errStyle.accent(part))
    else if (part.startsWith('--') || part.startsWith('-')) styled.push(errStyle.cyan(part))
    else styled.push(errStyle.dim(part))
  }
  return styled.join(' ')
}

function printSection(title: string, commands: ReturnType<typeof commandsInNamespace>): void {
  if (commands.length === 0) return
  const cols = process.stderr.columns || 88
  const usageCol = Math.min(42, Math.max(26, cols - 44))
  info(errStyle.bold(title))
  for (const c of commands) {
    const rawLen = visibleWidth(c.usage)
    if (rawLen <= usageCol - 2) {
      info(`  ${padVisible(formatUsage(c.usage), usageCol)}${errStyle.dim(c.summary)}`)
    } else {
      info(`  ${formatUsage(c.usage)}`)
      info(`  ${' '.repeat(Math.min(usageCol, 6))}${errStyle.dim(c.summary)}`)
    }
  }
  info('')
}

function printHelp(): void {
  const cols = Math.min(process.stderr.columns || 84, 84)
  info('')
  info(`${errStyle.accent(errStyle.bold('◆ profer'))}  ${errStyle.dim(`v${version}`)}  ${errStyle.gray('—')}  Profer 命令行与交互终端`)
  info(errStyle.gray('─'.repeat(Math.max(24, cols))))
  info('')
  info(`${errStyle.bold('用法')}  ${errStyle.accent('profer')} ${errStyle.dim('[namespace] <command> [args] [--flags]')}`)
  info('')
  info(errStyle.bold('快速开始'))
  info(`  ${padVisible(errStyle.accent('profer'), 28)}${errStyle.dim('打开交互终端（默认共享本机桌面会话）')}`)
  info(`  ${padVisible(`${errStyle.accent('profer')} ${errStyle.cyan('-c')}`, 28)}${errStyle.dim('续接当前工作区最近一条会话')}`)
  info(`  ${padVisible(`${errStyle.accent('profer')} ${errStyle.cyan('-r')}`, 28)}${errStyle.dim('打开历史会话选择器（Ctrl+A 切全部）')}`)
  info(`  ${padVisible(`${errStyle.accent('profer')} ${errStyle.cyan('tui --demo')}`, 28)}${errStyle.dim('启动离线演示终端（无需配置 API Key）')}`)
  info('')
  printSection('会话（渐进式读取）', commandsInNamespace('session'))
  printSection('用户画像（跨工作区，无需 UI）', commandsInNamespace('profile'))
  printSection('常驻服务管理（兼容旧 Core）', commandsInNamespace('core'))
  printSection('模型配置', commandsInNamespace('channel'))
  const topLevel = commandsInNamespace(undefined)
  if (topLevel.length > 0) printSection('其它', topLevel)
  info(`${errStyle.bold('全局选项')}  ${['--help', '--version', '--json', '--config-dir DIR', '--dev'].map(f => errStyle.cyan(f)).join('  ')}`)
  info('')
  info(`${errStyle.gray('提示')}  ${errStyle.dim('渐进式读取：先 info/outline 看结构 → search 定位 → export --turns 取片段')}`)
  info(`      ${errStyle.dim('画像注入：profer profile context 输出可直接拼进 system prompt 的画像块')}`)
  info('')
}

const RUN_ARG_OPTIONS = { aliases: { '-p': '--print', '-c': '--continue', '-r': '--resume' }, booleans: ['print', 'continue', 'json', 'dev', 'local', 'core'] }
const RUN_ENTRY_FLAGS = ['-p', '--print', '-c', '--continue', '--resume', '-r', '--workspace', '--channel', '--model', '--runtime', '--config-dir', '--dev', '--local', '--core']

async function main(): Promise<number> {
  const argv = process.argv.slice(2)
  if (argv[0] === '--version' || argv[0] === '-v') {
    emitText(version)
    return EXIT_OK
  }
  // 交互终端默认打开共享历史的 TUI。显式 run、打印与服务兼容参数仍保留旧入口。
  const tty = process.stdin.isTTY && process.stdout.isTTY
  // 兼容原 Core 的显式目录 + 长参数续接；-r 和无 ID 的 --resume 进入终端历史选择器。
  const coreResume = (argv[0] === '--resume' && !!argv[1] && !argv[1].startsWith('-') || argv[0] === '--continue')
    && argv.some(arg => /^--config-dir(?:=|$)/.test(arg)) && !argv.includes('--desktop')
  const runOnly = coreResume || argv.some(arg => /^(?:-p|--(?:print|local|core|runtime|output-format|json))(?:=|$)/.test(arg))
  if (tty && !runOnly && (argv.length === 0 || /^(?:-c|-r|--(?:channel|model|workspace|config-dir|demo|desktop|isolated|resume|continue|dev))(?:=|$)/.test(argv[0]!))) argv.unshift('tui')
  else if (RUN_ENTRY_FLAGS.some(flag => argv[0] === flag || argv[0]?.startsWith(`${flag}=`))) argv.unshift('run')
  if (argv.length === 0 || argv[0] === 'help' || argv[0] === '--help' || argv[0] === '-h') {
    printHelp()
    return EXIT_OK
  }

  // 命名空间：`profer session <cmd>` / `profer profile <cmd>`；
  // 顶层命令（`profer list`）保持兼容，因此查找时先按命名空间、再回落顶层。
  let rest = argv
  let namespace: string | undefined
  if ((NAMESPACES as readonly string[]).includes(argv[0] ?? '')) {
    namespace = argv[0]
    rest = argv.slice(1)
  }

  const cmdName = rest[0]
  if (!cmdName) {
    printHelp()
    return EXIT_USAGE
  }

  const command = namespace === 'core' || namespace === 'channel'
    ? commandsInNamespace(namespace).find(item => item.name === cmdName)
    : (namespace ? getCommand(cmdName, namespace) : undefined) ?? getCommand(cmdName)
  if (!command) {
    errorLine(namespace ? `未知命令: ${namespace} ${cmdName}` : `未知命令: ${cmdName}`)
    printHelp()
    return EXIT_USAGE
  }

  const parsed = parseArgs(rest.slice(1), cmdName === 'run' && !namespace ? RUN_ARG_OPTIONS
    : cmdName === 'tui' && !namespace ? { aliases: { '-c': '--continue', '-r': '--resume' }, booleans: ['demo', 'desktop', 'dev', 'isolated', 'continue'] } : undefined)
  const pathOpts: PathOptions = {
    configDir: strFlag(parsed.flags, 'config-dir'),
    dev: boolFlag(parsed.flags, 'dev'),
  }
  const json = boolFlag(parsed.flags, 'json')

  // 进入 SDK 后，Pi 等依赖的诊断输出不能污染机器可读的 stdout。
  if (namespace === 'channel' || (!namespace && ['run', 'rpc', 'acp'].includes(cmdName))) {
    installDiagnosticsToStderr()
  }

  try {
    return await command.run({ args: parsed, pathOpts, json })
  } catch (err) {
    if (err instanceof UsageError) {
      errorLine(err.message)
      info(`用法: profer ${command.usage}`)
      return EXIT_USAGE
    }
    errorLine(err instanceof Error ? err.message : String(err))
    return EXIT_ERROR
  }
}

// 常驻服务可选的 Pi 子进程会重新进入同一可执行文件，必须在命令分发之前接管协议流。
if (process.env[CORE_EXECUTOR_ENV_FLAG] === '1') {
  const { runPiExecutor } = await import('@profer/core-daemon/service')
  await runPiExecutor()
  process.exit(0)
} else {
  const code = await main()
  // serve 完成监听后仍由服务持有事件循环，退出交给其信号与停服处理器。
  if (code === EXIT_OK && process.argv[2] === 'serve') process.exitCode = code
  else process.exit(code)
}
