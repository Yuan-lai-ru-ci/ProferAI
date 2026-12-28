#!/usr/bin/env bun
/**
 * Profer CLI 发行包：在 build-programmatic 独立产物外再附安装说明，打成按平台命名的归档。
 *
 * 产物（--out 目录）：
 *   profer-cli-<version>-<target>.tar.gz   macOS / Linux
 *   profer-cli-<version>-<target>.zip      Windows
 *
 * 归档顶层目录与归档同名（去掉扩展名），解压后执行 install.sh / install.ps1 即可安装，
 * 不需要预装 Bun。原生目标默认把归档解压到临时目录、实际执行安装脚本并核对
 * `profer --version`；跨平台目标跳过安装验证（只能在本机执行）。
 * 多平台归档的 SHA256SUMS 与 manifest 由 assemble-release.ts 汇总生成。
 *
 * 用法：bun apps/cli/scripts/package-release.ts --out <目录> [--target <platform>-<arch>[-musl]] [--edition oss|commercial] [--no-verify]
 */
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { version as packageVersion } from '../package.json'
import { assertSafeOutput, buildProgrammaticCli, parseBuildTarget, programmaticBuildPlan } from './build-programmatic'

/** 发行归档覆盖的目标（与 .github/workflows/cli-matrix.yml 的构建矩阵一致）。 */
export const RELEASE_TARGETS = [
  'darwin-arm64',
  'darwin-x64',
  'linux-x64',
  'linux-arm64',
  'linux-x64-musl',
  'win32-x64',
] as const

export type ReleaseEdition = 'oss' | 'commercial'

export interface PackagedRelease {
  version: string
  edition: ReleaseEdition
  target: string
  baseName: string
  archive: string
  sha256: string
  size: number
  verified: 'installed' | 'skipped-cross-target' | 'skipped-flag'
}

export function releaseBaseName(version: string, target: string): string {
  return `profer-cli-${version}-${target}`
}

export function releaseArchiveName(version: string, target: string): string {
  return `${releaseBaseName(version, target)}${target.startsWith('win32-') ? '.zip' : '.tar.gz'}`
}

export function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

export function releaseReadme(version: string, target: string): string {
  const win = target.startsWith('win32-')
  const install = win
    ? 'powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1'
    : 'sh install.sh'
  const direct = win ? '.\\profer.exe --help' : './profer --help'
  return `# Profer CLI ${version}（${target}）

在解压后的目录执行安装脚本即可，不需要预装 Bun：

\`\`\`
${install}
\`\`\`

安装脚本把 CLI 放到当前用户目录，并在用户级位置提供 \`profer\` 命令；已被其他程序占用的同名命令不会被覆盖。

也可以先不安装，直接运行：

\`\`\`
${direct}
\`\`\`
`
}

function windowsBsdtar(): string {
  return join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
}

/** 归档命令：macOS/Linux 用 tar.gz；Windows 用系统自带 bsdtar 的 zip 支持。 */
export function archiveCommand(archivePath: string, parentDir: string, dirName: string): string[] {
  if (process.platform === 'win32') return [windowsBsdtar(), '-a', '-cf', archivePath, '-C', parentDir, dirName]
  return ['tar', '-czf', archivePath, '-C', parentDir, dirName]
}

export function extractCommand(archivePath: string, destDir: string): string[] {
  if (process.platform === 'win32') return [windowsBsdtar(), '-xf', archivePath, '-C', destDir]
  return ['tar', '-xzf', archivePath, '-C', destDir]
}

function runOrThrow(cmd: string[], options: { env?: Record<string, string | undefined> } = {}): string {
  const child = Bun.spawnSync(cmd, { env: options.env ?? process.env, stdout: 'pipe', stderr: 'pipe' })
  if (child.exitCode !== 0) {
    throw new Error(`命令失败（exit ${child.exitCode}）: ${cmd.join(' ')}\n${child.stderr.toString()}${child.stdout.toString()}`)
  }
  return child.stdout.toString()
}

/** 核对归档里确实有可运行所需的顶层文件，避免打出空壳包。 */
export function assertArchiveEntries(archivePath: string, baseName: string, platform: string): void {
  const listCmd = process.platform === 'win32' ? [windowsBsdtar(), '-tf', archivePath] : ['tar', '-tzf', archivePath]
  const lines = runOrThrow(listCmd).split(/\r?\n/).map(line => line.replaceAll('\\', '/').replace(/^\.\//, '')).filter(Boolean)
  const entries = new Set(lines)
  const required = [
    'programmatic.js',
    'programmatic-runtime.json',
    'node_modules',
    'README.md',
    platform === 'win32' ? 'install.ps1' : 'install.sh',
    platform === 'win32' ? 'profer.exe' : 'profer',
  ]
  const missing = required.filter(name => !entries.has(`${baseName}/${name}`) && ![...entries].some(entry => entry.startsWith(`${baseName}/${name}/`)))
  if (missing.length) throw new Error(`归档缺少文件: ${missing.join(', ')}`)
}

function verifyInstalled(platform: string, bundleDir: string, home: string, expectedVersion: string): void {
  if (platform === 'win32') {
    const installRoot = join(home, 'cli')
    const binDir = join(home, 'bin')
    runOrThrow(['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(bundleDir, 'install.ps1'), '-InstallRoot', installRoot, '-BinDir', binDir])
    const cmd = join(binDir, 'profer.cmd')
    const output = runOrThrow(['powershell.exe', '-NoProfile', '-Command', `& '${cmd.replaceAll("'", "''")}' --version`])
    assertVersionOutput(output, expectedVersion)
    return
  }
  const bin = join(home, '.local/bin')
  const env = {
    ...process.env,
    HOME: home,
    PATH: `${bin}:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
    SHELL: '/bin/sh',
  }
  runOrThrow(['/bin/sh', join(bundleDir, 'install.sh')], { env })
  const output = runOrThrow([join(bin, 'profer'), '--version'], { env })
  assertVersionOutput(output, expectedVersion)
}

function assertVersionOutput(output: string, expectedVersion: string): void {
  const actual = output.trim()
  if (actual !== expectedVersion) throw new Error(`安装后的 profer --version 输出 ${JSON.stringify(actual)}，期望 ${expectedVersion}`)
}

export interface PackageReleaseOptions {
  out: string
  target?: string
  edition?: ReleaseEdition
  /** 默认仅原生目标执行安装验证；显式 true 时要求当前平台就是目标平台。 */
  verify?: boolean
}

export async function packageRelease(options: PackageReleaseOptions): Promise<PackagedRelease> {
  const version = packageVersion
  const edition = options.edition ?? 'oss'
  const parsed = options.target ? parseBuildTarget(options.target) : { platform: process.platform, arch: process.arch }
  const targetKey = `${parsed.platform}-${parsed.arch}${parsed.libc ? '-musl' : ''}`
  programmaticBuildPlan(join(tmpdir(), 'profer-release-plan'), parsed.platform, parsed.arch, edition, parsed.libc)

  const outDir = assertSafeOutput(resolve(options.out))
  mkdirSync(outDir, { recursive: true })

  const staging = mkdtempSync(join(tmpdir(), 'profer-cli-release-'))
  let extractDir: string | undefined
  let installHome: string | undefined
  try {
    const baseName = releaseBaseName(version, targetKey)
    const buildDir = join(staging, baseName)
    mkdirSync(buildDir)
    await buildProgrammaticCli({ out: buildDir, edition, target: options.target })
    writeFileSync(join(buildDir, 'README.md'), releaseReadme(version, targetKey))

    const archivePath = join(outDir, releaseArchiveName(version, targetKey))
    runOrThrow(archiveCommand(archivePath, staging, baseName), {
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    })
    assertArchiveEntries(archivePath, baseName, parsed.platform)

    const native = parsed.platform === process.platform && parsed.arch === process.arch && !parsed.libc
    let verified: PackagedRelease['verified'] = 'skipped-cross-target'
    if (options.verify === true && !native) throw new Error(`只有原生目标可以执行安装验证: ${targetKey}`)
    if (options.verify === false) verified = 'skipped-flag'
    else if (native) {
      extractDir = mkdtempSync(join(tmpdir(), 'profer-cli-extract-'))
      runOrThrow(extractCommand(archivePath, extractDir))
      installHome = mkdtempSync(join(tmpdir(), 'profer-cli-home-'))
      verifyInstalled(parsed.platform, join(extractDir, baseName), installHome, version)
      verified = 'installed'
    }

    return {
      version,
      edition,
      target: targetKey,
      baseName,
      archive: archivePath,
      sha256: sha256File(archivePath),
      size: statSync(archivePath).size,
      verified,
    }
  } finally {
    rmSync(staging, { recursive: true, force: true })
    if (extractDir) rmSync(extractDir, { recursive: true, force: true })
    if (installHome) rmSync(installHome, { recursive: true, force: true })
  }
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
  const out = value('--out')
  if (!out) throw new Error('必须显式指定 --out <目录>')
  const edition = (value('--edition') ?? 'oss') as ReleaseEdition
  if (edition !== 'oss' && edition !== 'commercial') throw new Error('--edition 只能为 oss 或 commercial')
  const verify = args.includes('--no-verify') ? false : undefined
  const result = await packageRelease({ out, edition, target: value('--target'), verify })
  const note = result.verified === 'installed' ? '已解压安装验证' : '未在本机验证安装（跨平台目标）'
  console.log(`[cli-release] ${result.archive}（${result.target}，${result.size} 字节，sha256 ${result.sha256}，${note}）`)
}
