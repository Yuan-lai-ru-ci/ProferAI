import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

export const runToolProbe = promisify(execFile)

// 已合并注册表的 Windows PATH 是首选来源，不为每个工具额外拉起 cmd / where。
// 没有命中 .exe 时仍由原探测器处理 shim、注册表及自定义安装位置。
export function windowsPathExe(tool: 'node' | 'bun' | 'git', path = process.env.PATH): string | undefined {
  if (process.platform !== 'win32') return
  for (const entry of (path ?? '').split(';')) {
    const dir = entry.trim().replace(/^"(.*)"$/, '$1')
    if (!isAbsolute(dir)) continue
    const exe = join(dir, `${tool}.exe`)
    if (existsSync(exe)) return exe
    if (['cmd', 'bat', 'com'].some(ext => existsSync(join(dir, `${tool}.${ext}`)))) return
  }
}

export async function probeVersion(file: string): Promise<string | null> {
  try {
    const { stdout } = await runToolProbe(file, ['--version'], { windowsHide: true, encoding: 'utf8', timeout: 5000 })
    return stdout.trim() || null
  } catch {
    return null
  }
}
