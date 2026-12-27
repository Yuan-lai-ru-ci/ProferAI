/** 只装载终端命令，避免完整 CLI 中 run/rpc 的兼容实现进入独立产物。 */
import { boolFlag, parseArgs, strFlag } from '../args'
import { getCommand } from '../registry'
import { errorLine, EXIT_ERROR, EXIT_USAGE, info, UsageError } from '../output'
import '../commands/tui'

const command = getCommand('tui')!
const argv = process.argv.slice(2)
if (argv[0] === 'tui') argv.shift()
if (argv.includes('--help') || argv.includes('-h')) {
  info(`Profer · 本地 SDK\n${command.summary}\n用法：profer ${command.usage}`)
} else {
  const args = parseArgs(argv, { aliases: { '-c': '--continue', '-r': '--resume' }, booleans: ['demo', 'desktop', 'dev', 'isolated', 'continue'] })
  const pathOpts = { configDir: strFlag(args.flags, 'config-dir'), dev: boolFlag(args.flags, 'dev') }
  try { process.exitCode = await command.run({ args, pathOpts, json: false }) }
  catch (error) {
    errorLine(error instanceof Error ? error.message : String(error))
    process.exitCode = error instanceof UsageError ? EXIT_USAGE : EXIT_ERROR
  }
}
