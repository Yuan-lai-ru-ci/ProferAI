import { strFlag } from '../args'
import { emitText, EXIT_OK, UsageError } from '../output'
import { resolveConfigDir } from '../paths'
import { register } from '../registry'

const usage = 'serve [--config-dir DIR] [--listen 127.0.0.1:PORT]'

register({
  name: 'serve',
  summary: '在前台运行常驻服务（管理端口仅本机回环；支持 SSH 转发）',
  usage,
  async run({ args: { flags, positionals }, pathOpts }) {
    if (flags.help === true || (positionals.length === 1 && positionals[0] === '-h')) {
      emitText(`用法: profer ${usage}\n管理端口默认自动分配；已启用的设备共享沿用原设置。按 Ctrl+C 停止；同一配置目录可用 profer core status / stop 管理。`)
      return EXIT_OK
    }
    const unknown = Object.keys(flags).find(key => !['config-dir', 'dev', 'listen'].includes(key))
    if (unknown) throw new UsageError(`serve 不支持 --${unknown}`)
    if (positionals.length || (flags.dev !== undefined && flags.dev !== true)) throw new UsageError('serve 参数无效')
    if (flags['config-dir'] !== undefined && !pathOpts.configDir?.trim()) throw new UsageError('--config-dir 缺少目录')
    const listen = strFlag(flags, 'listen')
    if (flags.listen !== undefined && (!listen || !/^127\.0\.0\.1:\d+$/.test(listen) || Number(listen.split(':')[1]) > 65535)) {
      throw new UsageError('--listen 仅支持 127.0.0.1:端口（0–65535）')
    }
    // 进程内复用同一服务端的写锁、鉴权、调度和退出流程，不查找或拉起外部二进制。
    const { startCore } = await import('@profer/core-daemon/service')
    await startCore(['--desktop-independent', `--config-dir=${resolveConfigDir(pathOpts)}`, ...(listen ? [`--listen=${listen}`] : [])])
    return EXIT_OK
  },
})
