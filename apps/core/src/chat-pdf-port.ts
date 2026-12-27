import { spawn } from 'node:child_process'
import { isAbsolute } from 'node:path'

const MAX_CONCURRENT_PDFTOTEXT = 2

/** Optional administrator-installed Poppler adapter. Never discovers Electron dependencies or interprets attachment paths. */
export function createCorePdfTextPort(executable: string) {
  if (!isAbsolute(executable) || /[\0\r\n]/.test(executable)) throw new Error('PDF 解析器须由管理员配置绝对可执行路径')
  let active = 0
  const waiters: Array<() => void> = []
  const acquire = async (): Promise<void> => {
    if (active < MAX_CONCURRENT_PDFTOTEXT) { active++; return }
    await new Promise<void>(resolve => waiters.push(resolve))
    active++
  }
  const release = (): void => {
    active = Math.max(0, active - 1)
    waiters.shift()?.()
  }
  return async (bytes: Uint8Array): Promise<string> => {
    if (bytes.length > 10 * 1024 * 1024 || Buffer.from(bytes.subarray(0, 5)).toString('ascii') !== '%PDF-') throw new Error('PDF 附件格式无效或超长')
    // 限制并发 pdftotext 子进程数，避免边缘主机并行上传 PDF 时内存/CPU 峰值打满。
    await acquire()
    try {
      return await new Promise((resolve, reject) => {
        // No shell, inherited core secrets, filenames, or network locations are passed to Poppler.
        const child = spawn(executable, ['-f', '1', '-l', '200', '-enc', 'UTF-8', '-nopgbrk', '-', '-'], { stdio: ['pipe', 'pipe', 'ignore'], env: { LANG: 'C' }, windowsHide: true })
        const chunks: Buffer[] = []
        let size = 0, failed: Error | undefined
        const cancel = (message: string) => { failed ??= new Error(message); child.kill('SIGKILL') }
        const timer = setTimeout(() => cancel('Core PDF 解析超时'), 15_000)
        child.stdout.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > 2_000_000) cancel('PDF 文本超过提取限额')
          else if (!failed) chunks.push(chunk)
        })
        child.once('error', () => { failed ??= new Error('Core PDF 解析器不可用') })
        child.stdin.on('error', () => { /* close/exit conveys the parse outcome */ })
        child.once('close', code => {
          clearTimeout(timer)
          if (failed || code !== 0) { reject(failed ?? new Error('PDF 无法解析或受密码保护')); return }
          const text = Buffer.concat(chunks).toString('utf8').trim().slice(0, 500_000)
          if (!text) reject(new Error('PDF 没有可提取的文本（不含 OCR）'))
          else resolve(text)
        })
        child.stdin.end(bytes)
      })
    } finally {
      release()
    }
  }
}
