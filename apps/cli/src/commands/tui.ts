import { boolFlag, strFlag } from '../args'
import { register, UsageError } from '../registry'

register({
  name: 'tui',
  summary: '默认共享本机桌面会话；--isolated 使用原 ~/.profer-tui，--desktop 强制连接桌面',
  usage: 'tui [--demo | --isolated | --desktop] [--dev] [--config-dir DIR] [--workspace ID|SLUG] [-c | -r [ID]] [--channel ID] [--model MODEL]',
  async run(ctx) {
    const { flags, positionals } = ctx.args
    const demo = boolFlag(flags, 'demo')
    if (positionals.length || Object.keys(flags).some(key => !['demo', 'isolated', 'desktop', 'continue', 'dev', 'config-dir', 'workspace', 'channel', 'model', 'resume'].includes(key))) throw new UsageError('不支持的 tui 参数')
    if (demo && Object.keys(flags).some(key => key !== 'demo')) throw new UsageError('演示模式不能混用真实配置')
    for (const key of ['demo', 'isolated', 'desktop', 'continue', 'dev']) {
      if (key in flags && !boolFlag(flags, key)) throw new UsageError(`--${key} 不接受参数`)
    }
    if ('config-dir' in flags && !ctx.pathOpts.configDir?.trim()) throw new UsageError('--config-dir 缺少目录')
    if (flags.isolated && (flags.desktop || flags.dev || flags['config-dir'])) throw new UsageError('--isolated 不能与 --desktop、--dev 或 --config-dir 同用')
    if (flags.continue && 'resume' in flags) throw new UsageError('-c 与 --resume 不能同时使用')
    for (const key of ['workspace', 'channel', 'model', 'resume']) {
      if (key === 'resume' && flags.resume === true) continue
      if (key in flags && !strFlag(flags, key)?.trim()) throw new UsageError(`--${key} 缺少值`)
      if (['model', 'channel'].includes(key) && key in flags && (flags.resume || flags.continue)) throw new UsageError('续接会话沿用原模型，可用 /model 切换')
    }
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw new UsageError('tui 需要交互终端；脚本请使用 run --local -p 或 rpc')
    const { launch } = await import('../tui/app')
    await launch(ctx, demo)
    return 0
  },
})
