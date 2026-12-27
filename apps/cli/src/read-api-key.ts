import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { errStyle, UsageError } from './output'

const MAX_KEY_BYTES = 8192

export async function readApiKey(signal?: AbortSignal): Promise<string> {
  let raw = ''
  if (process.stdin.isTTY) {
    // readline 接管 TTY 的回显与恢复；输入字符只写到丢弃输出，不进终端或日志。
    const sink = new Writable({ write(_chunk, _encoding, done) { done() } })
    const input = createInterface({ input: process.stdin, output: sink, terminal: true })
    try {
      process.stderr.write(`${errStyle.bold('API Key（输入隐藏）')}：`)
      raw = await new Promise<string>((resolve, reject) => {
        input.once('close', () => reject(new Error('已取消配置')))
        input.once('SIGINT', () => input.close())
        input.question('', { signal }, resolve)
        if (signal) {
          const cancel = () => input.close()
          signal.addEventListener('abort', cancel, { once: true })
          input.once('close', () => signal.removeEventListener('abort', cancel))
        }
      })
    } finally { input.close(); sink.end(); process.stderr.write('\n') }
  } else {
    let bytes = 0
    const chunks: Buffer[] = []
    for await (const chunk of process.stdin) {
      const buffer = Buffer.from(chunk)
      bytes += buffer.length
      if (bytes > MAX_KEY_BYTES) throw new UsageError('API Key 输入过长')
      chunks.push(buffer)
    }
    raw = Buffer.concat(chunks).toString('utf8')
  }
  const key = raw.trim()
  if (!key || /[\r\n\x00]/.test(key) || Buffer.byteLength(key) > MAX_KEY_BYTES) throw new UsageError('请通过标准输入提供一行 API Key，不要把密钥写入命令参数')
  // 旧 Codex/xAI OAuth 在渠道存储里是 JSON 对象，不把它当作一行 API Key 导入。
  if (key.startsWith('{')) {
    throw new UsageError('此命令只支持 API Key，不接收 OAuth 凭据')
  }
  return key
}
