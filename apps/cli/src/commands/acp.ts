import { register, UsageError } from '../registry'
import { strFlag } from '../args'
import { EXIT_OK, info } from '../output'
import { cliChannelDir, standaloneConfigDir } from '../paths'

const usage = 'acp [--config-dir DIR] [--channel ID] [--model MODEL]'
register({
  name: 'acp', usage,
  summary: '编辑器 ACP v1 接入（stdio，默认使用独立会话根 ~/.profer-tui，不暴露桌面历史）',
  async run({ args, pathOpts }) {
    if (args.flags.help === true || args.positionals[0] === '-h') {
      info(`用法: profer ${usage}\n使用 profer tui 或 profer auth login 配置模型。ACP 由编辑器启动，stdout 仅发送协议帧。\n支持纯图片和图文混合输入，请选择支持视觉的模型。\n客户端 MCP 和额外目录逐轮分别审批，拒绝后仍可对话。相对路径以 cwd 为准。\n普通文件工具检查授权目录；终端命令沿用原权限规则，不提供操作系统级沙箱。`)
      return EXIT_OK
    }
    if (args.positionals.length) throw new UsageError('acp 不接受位置参数')
    for (const [flag, value] of Object.entries(args.flags)) {
      if (!['config-dir', 'channel', 'model'].includes(flag) || typeof value !== 'string' || !value.trim()) throw new UsageError(`不支持或缺值的参数 --${flag}`)
    }
    // 会话根永远独立（默认 ~/.profer-tui）；渠道与偏好与 TUI/auth 共用同一份位置判定。
    const configDir = standaloneConfigDir(pathOpts)
    const channelDir = cliChannelDir(pathOpts)
    const { serveAcp } = await import('../acp')
    await serveAcp(configDir, { channelId: strFlag(args.flags, 'channel'), modelId: strFlag(args.flags, 'model') }, channelDir)
    return EXIT_OK
  },
})
