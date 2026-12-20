/**
 * 手写笔识别 —— 把笔迹变成文字
 *
 * 两条链路：
 * - macOS 27+：CoreHandwriting 在线笔迹识别（resources/bin/pen-ink），直接吃笔迹点列，
 *   与系统手写输入同一套离线引擎；速度与准确率都高于图片 OCR
 * - 兜底：macOS Vision（resources/bin/pen-ocr，图片 OCR）/ Windows Windows.Media.Ocr（PenOcr.ps1）
 *
 * 调用点只有 recognizeHandwriting 一处，将来换模型也只改这里。
 */

import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { app, ipcMain } from 'electron'

/** 笔迹点列：每一笔是 [x, y] 点列（CSS px） */
export type InkStrokePayload = number[][][]

export interface PenRecognizeInput {
  /** 兜底用：墨迹渲染出的 PNG dataURL */
  image?: string
  /** 首选：笔迹点列（macOS 在线笔迹识别直接使用） */
  strokes?: InkStrokePayload
}

export interface PenOcrResult {
  /** 识别出的文本；失败时为空串 */
  text: string
  /** 失败原因，供渲染进程决定提示文案 */
  error?: 'unsupported-platform' | 'helper-missing' | 'recognize-failed' | 'ink-unavailable'
  /** 实际使用的识别引擎，供诊断 */
  engine?: 'ink' | 'vision' | 'winrt'
}

/** CoreHandwriting 识别语言与模式：中文简体和带语言模型的最隹结果 */
const INK_LOCALE = 'zh-Hans-CN'
const INK_MODE = '4'

const PNG_DATA_URL_PREFIX = /^data:image\/png;base64,/

/** 开发态取 app 目录，打包态取 resourcesPath */
function resolveBundledResource(...segments: string[]): string | undefined {
  const candidates = [
    join(app.getAppPath(), 'resources', ...segments),
    app.isPackaged ? join(process.resourcesPath, ...segments) : '',
  ].filter((candidate): candidate is string => candidate.length > 0)
  return candidates.find((candidate) => existsSync(candidate))
}

function runCommand(command: string, args: string[], timeout: number): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (error, _stdout, stderr) => {
      if (!error) {
        resolve()
        return
      }
      const message = typeof stderr === 'string' && stderr.trim().length > 0 ? stderr.trim() : error.message
      const wrapped = new Error(message) as NodeJS.ErrnoException
      // 保留 errno：调用方要靠 ENOENT 判断「powershell 不在 PATH」
      wrapped.code = (error as NodeJS.ErrnoException).code
      reject(wrapped)
    })
  })
}

/** macOS：调用随包的 Vision 小工具 */
async function recognizeOnMac(imagePath: string): Promise<string> {
  const helper = resolveBundledResource('bin', 'pen-ocr')
  if (!helper) throw new Error('pen-ocr helper missing')

  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(helper, [imagePath], { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 }, (error, out, err) => {
      if (error) {
        reject(new Error(typeof err === 'string' && err.length > 0 ? err : error.message))
        return
      }
      resolve(out)
    })
  })
  return stdout.trim()
}

/**
 * Windows：Windows.Media.Ocr。
 *
 * 结果写临时文件而不是读 stdout —— PowerShell 5.1 在重定向时的编码不可控，
 * 中文很容易变乱码。
 */
async function recognizeOnWindows(imagePath: string, workDir: string): Promise<string> {
  const script = resolveBundledResource('pen-ocr', 'PenOcr.ps1')
  if (!script) throw new Error('PenOcr.ps1 missing')

  const outFile = join(workDir, 'ocr.txt')
  const args = [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    script,
    '-Path',
    imagePath,
    '-OutFile',
    outFile,
  ]

  try {
    await runCommand('powershell.exe', args, 20_000)
  } catch (error) {
    // 少数环境 PATH 里没有 powershell.exe，回退到系统绝对路径
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !process.env.SystemRoot) throw error
    const absolute = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    await runCommand(absolute, args, 20_000)
  }

  if (!existsSync(outFile)) return ''
  return (await readFile(outFile, 'utf8')).trim()
}

interface InkHelperResult {
  /** helper 真实运行并给出了结果（即使文本为空） */
  ran: boolean
  text: string
}

/**
 * 调用 macOS CoreHandwriting 在线笔迹识别 helper。
 * helper 不可用（旧系统 / 未编译 / 异常）时返回 ran=false，由调用方回退到图片 OCR。
 */
function runInkHelper(strokes: InkStrokePayload, timeout = 10_000): Promise<InkHelperResult> {
  return new Promise((resolve) => {
    if (process.platform !== 'darwin' || strokes.length === 0) {
      resolve({ ran: false, text: '' })
      return
    }
    const helper = resolveBundledResource('bin', 'pen-ink')
    if (!helper) {
      resolve({ ran: false, text: '' })
      return
    }

    let settled = false
    let stdout = ''
    const finish = (result: InkHelperResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }

    let child: ReturnType<typeof spawn>
    try {
      child = spawn(helper, [INK_LOCALE, INK_MODE], { windowsHide: true })
    } catch {
      resolve({ ran: false, text: '' })
      return
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* 已退出 */ }
      finish({ ran: false, text: '' })
    }, timeout)

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => { stdout += chunk })
    child.on('error', () => finish({ ran: false, text: '' }))
    child.on('close', () => {
      if (settled) return
      const line = stdout.trim()
      if (!line) {
        finish({ ran: false, text: '' })
        return
      }
      try {
        const parsed = JSON.parse(line) as { ok?: boolean; text?: string }
        if (parsed.ok === true && typeof parsed.text === 'string') {
          finish({ ran: true, text: parsed.text.trim() })
          return
        }
      } catch {
        // 输出不是 JSON：当作 helper 不可用
      }
      finish({ ran: false, text: '' })
    })

    try {
      child.stdin?.end(JSON.stringify({ strokes }))
    } catch {
      finish({ ran: false, text: '' })
    }
  })
}

export async function recognizeHandwriting(input: string | PenRecognizeInput): Promise<PenOcrResult> {
  const normalized: PenRecognizeInput = typeof input === 'string' ? { image: input } : input

  // 首选：在线笔迹识别（不需要把墨迹渲染成图；识别无结果时不自动回退到图片 OCR）
  if (Array.isArray(normalized.strokes) && normalized.strokes.length > 0) {
    const ink = await runInkHelper(normalized.strokes)
    if (ink.ran) return { text: ink.text, engine: 'ink' }
    // 在线笔迹 helper 不可用（旧系统/未编译）：让渲染层补墨迹图兜底
    if (!normalized.image) return { text: '', error: 'ink-unavailable' }
  }

  if (process.platform !== 'darwin' && process.platform !== 'win32') {
    return { text: '', error: 'unsupported-platform' }
  }

  const payload = (normalized.image ?? '').replace(PNG_DATA_URL_PREFIX, '')
  if (payload.length === 0) return { text: '', error: 'recognize-failed' }

  let dir: string | undefined
  try {
    dir = await mkdtemp(join(tmpdir(), 'profer-pen-ocr-'))
    const imagePath = join(dir, 'ink.png')
    await writeFile(imagePath, Buffer.from(payload, 'base64'))

    const text = process.platform === 'darwin'
      ? await recognizeOnMac(imagePath)
      : await recognizeOnWindows(imagePath, dir)

    return { text, engine: process.platform === 'darwin' ? 'vision' : 'winrt' }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error('[pen-ocr] 识别失败:', error)
    return { text: '', error: message.includes('missing') ? 'helper-missing' : 'recognize-failed' }
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

/** 1x1 透明 PNG：预热用，不关心结果 */
const WARMUP_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

/**
 * 预热识别链路。
 *
 * 新编译的二进制/首次启动的 PowerShell 第一次执行都要几秒到几十秒（系统安全扫描、
 * 运行时初始化）。在应用启动后空闲时跑一次空图，用户第一次手写就不会卡在冷启动上。
 */
function warmUpPenOcr(): void {
  if (process.platform !== 'darwin' && process.platform !== 'win32') return
  setTimeout(() => {
    void recognizeHandwriting({ image: `data:image/png;base64,${WARMUP_PNG}` }).catch(() => undefined)
    if (process.platform === 'darwin') {
      // 同时预热在线笔迹 helper：新出现的二进制/模型首次加载会被系统扫描
      void runInkHelper([[[0, 0], [12, 0], [24, 0]]], 60_000).catch(() => undefined)
    }
  }, 3000)
}

export function registerPenOcrIpc(): void {
  ipcMain.handle('pen:recognize', async (_event, input: string | PenRecognizeInput): Promise<PenOcrResult> => {
    if (typeof input !== 'string' && (typeof input !== 'object' || input === null)) {
      return { text: '', error: 'recognize-failed' }
    }
    return recognizeHandwriting(input)
  })
  warmUpPenOcr()
}
