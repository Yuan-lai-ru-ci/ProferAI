import { strFlag } from '../args'
import { cliStyle, emitText, errStyle, info, UsageError } from '../output'
import { cliChannelDir, standaloneConfigDir } from '../paths'
import { register } from '../registry'
import { showDeviceCode } from '../device-code'

const usage = 'auth login [--model ID] | auth list | auth logout ID  [--config-dir DIR]'
register({
  name: 'auth', usage, summary: 'ChatGPT (Codex) 设备码登录、查看与本机退出',
  async run({ args, pathOpts }) {
    const [action, id] = args.positionals
    if (args.flags.help || action === '-h') {
      info(`用法：profer ${usage}\n与独立 TUI、ACP 共用配置。登录后可在 /model 中切换模型。`)
      return 0
    }
    if (!action || !['login', 'list', 'logout'].includes(action) || args.positionals.length !== (action === 'logout' ? 2 : 1)) {
      throw new UsageError('请指定 login、list 或 logout ID')
    }
    for (const [flag, value] of Object.entries(args.flags)) {
      if (!(flag === 'config-dir' || (flag === 'model' && action === 'login')) || typeof value !== 'string' || !value.trim()) throw new UsageError('参数无效，不要在命令行传入任何登录凭据')
    }
    const { openTerminal, loginCodex } = await import('@profer/sdk/embedded')
    // 会话根保持独立（默认 ~/.profer-tui）；渠道与偏好的位置与 TUI、ACP 共用同一份判定。
    const host = await openTerminal({ configDir: standaloneConfigDir(pathOpts), channelDir: cliChannelDir(pathOpts) })
    const stop = new AbortController()
    const cancel = () => stop.abort()
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
    for (const signal of signals) process.on(signal, cancel)
    try {
      if (action === 'list') {
        const channels = (await host.channels.list()).filter(c => c.provider === 'openai-codex')
        for (const c of channels) emitText(`${cliStyle.accent('●')} ${cliStyle.cyan(c.id)}  ${cliStyle.bold(c.name)}  ${cliStyle.dim(c.models?.find(m => m.enabled)?.id ?? '')}`)
        if (!channels.length) info('暂无 Codex 渠道，运行 profer auth login 登录。')
      } else if (action === 'logout') {
        await host.channels.logoutCodex(id!)
        info(`${errStyle.accent('✓')} 已移除此设备上的 Codex 渠道。`)
      } else {
        const choice = await loginCodex(host.channels.saveCodex, { signal: stop.signal, model: strFlag(args.flags, 'model'), show: showDeviceCode })
        info(`${errStyle.accent('✓')} 已登录 Codex · ${errStyle.bold(choice.modelId)}。启动：${errStyle.cyan(`profer --channel ${choice.channelId}`)}`)
      }
      return 0
    } finally {
      for (const signal of signals) process.off(signal, cancel)
      await host.close()
    }
  },
})
