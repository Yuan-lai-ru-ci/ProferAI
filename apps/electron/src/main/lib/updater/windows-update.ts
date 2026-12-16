import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readFile, readdir } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'

const REQUIRED_FILES = [
  'Profer.exe',
  'Uninstall Profer.exe',
  'resources/app.asar',
  'resources/app-update.yml',
  'resources/bin/Profer.Update.exe',
  'resources/bin/profer-core.exe',
  'resources/bin/core.js',
] as const

export interface WindowsStageManifest {
  format: 1
  version: string
  edition: 'oss' | 'commercial'
  files: Array<{ path: string; size: number }>
}

export function hasStageMarker(header: Buffer): boolean {
  const marker = Buffer.from('ProferStage\0', 'utf16le')
  let offset = 0
  while ((offset = header.indexOf(marker, offset)) >= 0) {
    const value = header.subarray(offset + marker.length, offset + marker.length + 4)
    if (value.equals(Buffer.from('1\0', 'utf16le'))) return true
    offset += marker.length
  }
  return false
}

export async function sha512Base64(path: string): Promise<string> {
  const hash = createHash('sha512')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('base64')
}

export async function verifyStagedUpdate(root: string, expected: { version: string; edition: string }): Promise<void> {
  const manifestPath = join(root, 'resources', 'profer-stage.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as WindowsStageManifest
  if (manifest.format !== 1 || manifest.version !== expected.version || manifest.edition !== expected.edition || !['oss', 'commercial'].includes(manifest.edition)) {
    throw new Error('预安装版本或发行版不匹配')
  }
  if (!Array.isArray(manifest.files)) throw new Error('预安装清单无效')

  const expectedFiles = new Map<string, number>()
  for (const entry of manifest.files) {
    if (typeof entry.path !== 'string' || entry.path.includes('\\') || entry.path.startsWith('/') || entry.path.split('/').some(part => !part || part === '.' || part === '..') || !Number.isSafeInteger(entry.size) || entry.size < 0 || expectedFiles.has(entry.path)) {
      throw new Error('预安装清单包含非法条目')
    }
    expectedFiles.set(entry.path, entry.size)
  }
  for (const path of REQUIRED_FILES) if (!expectedFiles.has(path)) throw new Error(`预安装清单缺少 ${path}`)

  const actualFiles: string[] = []
  async function walk(directory: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isSymbolicLink()) throw new Error('预安装目录不能包含符号链接')
      if (entry.isDirectory()) await walk(path)
      else if (entry.isFile()) actualFiles.push(relative(root, path).split(sep).join('/'))
      else throw new Error('预安装目录包含非普通文件')
    }
  }
  await walk(root)
  if (actualFiles.length !== expectedFiles.size) throw new Error('预安装文件数量与清单不匹配')
  for (const path of actualFiles) {
    const size = expectedFiles.get(path)
    if (size === undefined) throw new Error(`预安装目录包含未登记文件: ${path}`)
    const stat = await lstat(join(root, ...path.split('/')))
    if (!stat.isFile() || stat.size !== size) throw new Error(`预安装文件大小不匹配: ${path}`)
  }
}

export function isReadyPath(installDir: string, readyFile: string): boolean {
  const expectedPrefix = `${installDir}.update-`
  if (!readyFile.startsWith(expectedPrefix)) return false
  const suffix = readyFile.slice(expectedPrefix.length)
  return /^[a-f0-9]{32}[\\/]ready$/.test(suffix)
}
