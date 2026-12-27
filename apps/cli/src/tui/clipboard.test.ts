import { expect, test } from 'bun:test'
import { clipboardCommands, copyToClipboard, isRemoteSession, MAX_OSC52_ENCODED_LENGTH, osc52Sequence } from './clipboard'

test('平台命令顺序：macOS pbcopy、Windows clip、Linux 按可用显示服务', () => {
  expect(clipboardCommands('darwin', {}).map(item => item.command)).toEqual(['pbcopy'])
  expect(clipboardCommands('win32', {}).map(item => item.command)).toEqual(['clip'])
  expect(clipboardCommands('linux', {}).map(item => item.command)).toEqual([])
  expect(clipboardCommands('linux', { DISPLAY: ':0' }).map(item => item.command)).toEqual(['xclip', 'xsel'])
  expect(clipboardCommands('linux', { WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' }).map(item => item.command)).toEqual(['wl-copy', 'xclip', 'xsel'])
  expect(clipboardCommands('linux', { TERMUX_VERSION: '0.118' }).map(item => item.command)[0]).toBe('termux-clipboard-set')
})

test('OSC 52 序列是 base64 负载，超长返回 undefined', () => {
  expect(osc52Sequence('你好')).toBe(`\x1b]52;c;${Buffer.from('你好', 'utf8').toString('base64')}\x07`)
  expect(osc52Sequence('a'.repeat(MAX_OSC52_ENCODED_LENGTH))).toBeUndefined()
})

test('远程会话判定只看 SSH/mosh 标记与显式开关', () => {
  expect(isRemoteSession({})).toBe(false)
  expect(isRemoteSession({ SSH_CONNECTION: '1' })).toBe(true)
  expect(isRemoteSession({ MOSH_CONNECTION: '1' })).toBe(true)
  expect(isRemoteSession({ PROFER_CLIPBOARD_OSC52: '1' })).toBe(true)
})

test('原生剪贴板失败时退回命令，命令也失败时远程走 OSC 52', async () => {
  const writes: string[] = []
  // 在任意平台验证命令和输入，不调用开发机的剪贴板。
  for (const [platform, expected] of [['darwin', 'pbcopy'], ['win32', 'clip']] as const) {
    const result = await copyToClipboard('hello', {
      platform, env: {}, native: { setText: async () => { throw new Error('no display') } },
      runCommand: async (command, args, input) => {
        expect([command, args, input]).toEqual([expected, [], 'hello'])
        return true
      },
      write: chunk => writes.push(chunk),
    })
    expect(result).toEqual({ ok: true, via: 'command', command: expected })
  }

  const remote = await copyToClipboard('hello', {
    platform: 'linux', env: { SSH_CONNECTION: '1' }, native: {},
    write: chunk => writes.push(chunk),
  })
  expect(remote).toEqual({ ok: true, via: 'osc52' })
  expect(writes[0]).toContain('\x1b]52;c;')

  // Wayland-only 且未安装 wl-copy 时，也应退回 OSC 52 而非直接报错。
  const waylandWrites: string[] = []
  const wayland = await copyToClipboard('hello', {
    platform: 'linux', env: { WAYLAND_DISPLAY: 'wayland-missing-test', PATH: '' }, native: {},
    runCommand: async command => { expect(command).toBe('wl-copy'); return false },
    write: chunk => waylandWrites.push(chunk),
  })
  expect(wayland).toEqual({ ok: true, via: 'osc52' })
  expect(waylandWrites[0]).toContain('\x1b]52;c;')

  const empty = await copyToClipboard('', { platform: 'darwin', env: {}, native: {} })
  expect(empty.ok).toBe(false)
})
