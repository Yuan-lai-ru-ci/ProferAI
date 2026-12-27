import { errStyle, info } from './output'

export function showDeviceCode(url: string, code: string) {
  const line = errStyle.gray('─'.repeat(52))
  info('')
  info(`${errStyle.accent(errStyle.bold('◆ 设备码登录'))}`)
  info(line)
  info(`  ${errStyle.dim('打开地址')}  ${errStyle.cyan(url)}`)
  info(`  ${errStyle.dim('一次设备码')}  ${errStyle.bold(errStyle.accent(code))}`)
  info(line)
  info(errStyle.dim('  仅在官方页面输入，不要分享此码。正在等待授权，Ctrl+C 取消。'))
  info('')
}
