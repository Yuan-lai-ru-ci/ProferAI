import { dirname, join } from 'node:path'

// 用随附的 Bun 解释器加载同目录依赖；禁止缺包时自动安装。
const child = Bun.spawn([process.execPath, '--no-install', join(dirname(process.execPath), 'programmatic.js'), ...process.argv.slice(2)], {
  env: { ...process.env, BUN_BE_BUN: '1' }, stdin: 'inherit', stdout: 'inherit', stderr: 'inherit',
})
if (process.platform === 'win32') {
  // Windows 控制台 Ctrl+C 会自动投递给同控制台子进程；父启动器仅等待子进程自行收尾释放写锁。
  process.on('SIGINT', () => {})
} else {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => child.kill(signal))
}
process.exitCode = await child.exited
