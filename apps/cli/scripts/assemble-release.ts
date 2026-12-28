#!/usr/bin/env bun
/**
 * 汇总多个平台的 Profer CLI 发行归档，生成发布用校验与清单：
 *   profer-cli-<version>-SHA256SUMS.txt   （sha256sum -c 兼容格式）
 *   profer-cli-<version>-manifest.json    （版本、edition、commit、各平台文件与哈希）
 * 归档会归拢到 --out（默认 --dir）根目录，上传 Release 时按扁平目录处理。
 *
 * 用法：bun apps/cli/scripts/assemble-release.ts --dir <含归档的目录>
 *        [--version <版本>] [--edition oss|commercial] [--commit <sha>] [--out <目录>]
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { version as packageVersion } from '../package.json'
import { RELEASE_TARGETS, releaseArchiveName, sha256File, type ReleaseEdition } from './package-release'

export interface ReleaseAsset {
  target: string
  platform: 'darwin' | 'linux' | 'win32'
  arch: string
  libc?: 'musl'
  file: string
  size: number
  sha256: string
}

export interface CliReleaseManifest {
  kind: 'profer-cli-release'
  version: string
  edition: ReleaseEdition
  commit: string | null
  generatedAt: string
  targets: ReleaseAsset[]
}

export function targetParts(target: string): { platform: 'darwin' | 'linux' | 'win32'; arch: string; libc?: 'musl' } {
  const [platform, arch, libc] = target.split('-')
  if ((platform !== 'darwin' && platform !== 'linux' && platform !== 'win32') || !arch) throw new Error(`无法解析目标: ${target}`)
  if (libc !== undefined && libc !== 'musl') throw new Error(`无法解析目标: ${target}`)
  return { platform, arch, ...(libc ? { libc: 'musl' as const } : {}) }
}

export interface AssembleOptions {
  dir: string
  version?: string
  edition?: ReleaseEdition
  commit?: string
  /** 清单与校验文件输出目录；默认与 --dir 相同。 */
  out?: string
  generatedAt?: string
}

export interface AssembledRelease {
  manifest: CliReleaseManifest
  manifestPath: string
  checksumsPath: string
}

export function assembleRelease(options: AssembleOptions): AssembledRelease {
  const dir = resolve(options.dir)
  if (!existsSync(dir)) throw new Error(`目录不存在: ${dir}`)
  const version = options.version ?? packageVersion
  const edition = options.edition ?? 'oss'
  const outDir = options.out ? resolve(options.out) : dir
  mkdirSync(outDir, { recursive: true })

  const found = new Map<string, string>()
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      if (!entry.isFile()) continue
      for (const target of RELEASE_TARGETS) {
        if (entry.name !== releaseArchiveName(version, target)) continue
        const existing = found.get(target)
        if (existing) throw new Error(`发现重复的 ${target} 归档: ${existing} 与 ${full}`)
        found.set(target, full)
      }
    }
  }
  walk(dir)
  if (found.size === 0) throw new Error(`没有找到 profer-cli-${version}-<target>.tar.gz|.zip 归档: ${dir}`)

  const targets: ReleaseAsset[] = RELEASE_TARGETS.filter(target => found.has(target)).map(target => {
    const source = found.get(target)!
    const file = releaseArchiveName(version, target)
    const dest = join(outDir, file)
    if (source !== dest) copyFileSync(source, dest)
    return {
      target,
      ...targetParts(target),
      file,
      size: statSync(dest).size,
      sha256: sha256File(dest),
    }
  })

  const manifest: CliReleaseManifest = {
    kind: 'profer-cli-release',
    version,
    edition,
    commit: options.commit ?? null,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    targets,
  }
  const manifestPath = join(outDir, `profer-cli-${version}-manifest.json`)
  const checksumsPath = join(outDir, `profer-cli-${version}-SHA256SUMS.txt`)
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  writeFileSync(checksumsPath, targets.map(asset => `${asset.sha256}  ${asset.file}`).join('\n') + '\n')
  return { manifest, manifestPath, checksumsPath }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const value = (flag: string): string | undefined => {
    const index = args.indexOf(flag)
    if (index < 0) return undefined
    const next = args[index + 1]
    if (!next || next.startsWith('--')) throw new Error(`缺少 ${flag} 参数`)
    return next
  }
  const dir = value('--dir')
  if (!dir) throw new Error('必须显式指定 --dir <目录>')
  const edition = (value('--edition') ?? 'oss') as ReleaseEdition
  if (edition !== 'oss' && edition !== 'commercial') throw new Error('--edition 只能为 oss 或 commercial')
  const result = assembleRelease({
    dir,
    version: value('--version'),
    edition,
    commit: value('--commit'),
    out: value('--out'),
  })
  console.log(`[cli-release] ${result.manifest.targets.length} 个归档 → ${result.checksumsPath} / ${result.manifestPath}`)
}
