import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { version as packageVersion } from '../package.json'
import { assembleRelease, targetParts } from './assemble-release'
import {
  archiveCommand,
  assertArchiveEntries,
  packageRelease,
  RELEASE_TARGETS,
  releaseArchiveName,
  releaseBaseName,
  releaseReadme,
  sha256File,
} from './package-release'

const posix = test.skipIf(process.platform === 'win32')
const temp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix))

describe('CLI 发行包命名与说明', () => {
  test('归档名带版本与平台，Windows 用 zip、其余用 tar.gz', () => {
    expect(releaseArchiveName('0.1.5', 'darwin-arm64')).toBe('profer-cli-0.1.5-darwin-arm64.tar.gz')
    expect(releaseArchiveName('0.1.5', 'linux-x64-musl')).toBe('profer-cli-0.1.5-linux-x64-musl.tar.gz')
    expect(releaseArchiveName('0.1.5', 'win32-x64')).toBe('profer-cli-0.1.5-win32-x64.zip')
    expect(releaseBaseName('0.1.5', 'darwin-x64')).toBe('profer-cli-0.1.5-darwin-x64')
    expect(RELEASE_TARGETS).toContain('linux-arm64')
  })

  test('安装说明按平台给出对应命令', () => {
    const mac = releaseReadme('0.1.5', 'darwin-arm64')
    expect(mac).toContain('sh install.sh')
    expect(mac).toContain('./profer --help')
    const win = releaseReadme('0.1.5', 'win32-x64')
    expect(win).toContain('install.ps1')
    expect(win).toContain('.\\profer.exe --help')
    expect(win).not.toContain('sh install.sh')
  })

  test('目标拆分覆盖 musl 与 win32', () => {
    expect(targetParts('darwin-arm64')).toEqual({ platform: 'darwin', arch: 'arm64' })
    expect(targetParts('linux-x64-musl')).toEqual({ platform: 'linux', arch: 'x64', libc: 'musl' })
    expect(targetParts('win32-x64')).toEqual({ platform: 'win32', arch: 'x64' })
    expect(() => targetParts('freebsd-x64')).toThrow(/无法解析目标/)
  })

  posix('归档命令和文件清单能识别缺文件的空壳包', () => {
    const root = temp('profer-cli-archive-')
    try {
      const base = releaseBaseName('0.1.5', 'darwin-arm64')
      const dir = join(root, base)
      mkdirSync(join(dir, 'node_modules'), { recursive: true })
      for (const file of ['programmatic.js', 'programmatic-runtime.json', 'README.md', 'install.sh', 'profer']) {
        writeFileSync(join(dir, file), 'x')
      }
      const archive = join(root, releaseArchiveName('0.1.5', 'darwin-arm64'))
      const tar = Bun.spawnSync(archiveCommand(archive, root, base), { env: { ...process.env, COPYFILE_DISABLE: '1' } })
      expect(tar.exitCode).toBe(0)
      expect(() => assertArchiveEntries(archive, base, 'darwin')).not.toThrow()
      rmSync(join(dir, 'install.sh'))
      const broken = join(root, `${base}.tar.gz`)
      expect(Bun.spawnSync(['tar', '-czf', broken, '-C', root, base]).exitCode).toBe(0)
      expect(() => assertArchiveEntries(broken, base, 'darwin')).toThrow(/install\.sh/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('发行包汇总清单', () => {
  const version = '0.1.5'
  const digest = (content: string) => createHash('sha256').update(content).digest('hex')

  test('生成 SHA256SUMS 与 manifest，可处理嵌套下载目录并归拢到输出根', () => {
    const root = temp('profer-cli-assemble-')
    try {
      const downloaded = join(root, 'downloaded')
      const nested = join(downloaded, 'profer-cli-win32-x64')
      mkdirSync(nested, { recursive: true })
      const winFile = releaseArchiveName(version, 'win32-x64')
      const macFile = releaseArchiveName(version, 'darwin-arm64')
      writeFileSync(join(downloaded, macFile), 'mac-archive-bytes')
      writeFileSync(join(nested, winFile), 'win-archive-bytes')

      const out = join(root, 'release')
      const result = assembleRelease({ dir: join(root, 'downloaded'), version, edition: 'oss', commit: 'abc123', out })
      // 归档平铺到 --out 根目录（由 --dir 根与嵌套目录发现）。
      expect(existsSync(join(out, macFile))).toBe(true)
      expect(existsSync(join(out, winFile))).toBe(true)

      const manifest = result.manifest
      expect(manifest).toMatchObject({ kind: 'profer-cli-release', version, edition: 'oss', commit: 'abc123' })
      // 按固定平台顺序排列：darwin-arm64 在 win32-x64 之前。
      expect(manifest.targets.map(asset => asset.target)).toEqual(['darwin-arm64', 'win32-x64'])
      expect(manifest.targets[0]).toMatchObject({
        platform: 'darwin',
        arch: 'arm64',
        file: macFile,
        size: 'mac-archive-bytes'.length,
        sha256: digest('mac-archive-bytes'),
      })
      expect(manifest.targets[1]).toMatchObject({ platform: 'win32', arch: 'x64', sha256: digest('win-archive-bytes') })

      const checksums = readFileSync(result.checksumsPath, 'utf8').trimEnd().split('\n')
      expect(checksums).toEqual([
        `${digest('mac-archive-bytes')}  ${macFile}`,
        `${digest('win-archive-bytes')}  ${winFile}`,
      ])
      expect(JSON.parse(readFileSync(result.manifestPath, 'utf8'))).toEqual(manifest)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('没有归档、重复归档都会拒绝汇总', () => {
    const root = temp('profer-cli-assemble-empty-')
    try {
      expect(() => assembleRelease({ dir: root })).toThrow(/没有找到/)
      const a = join(root, 'a')
      const b = join(root, 'b')
      mkdirSync(a)
      mkdirSync(b)
      const file = releaseArchiveName(packageVersion, 'darwin-arm64')
      writeFileSync(join(a, file), '1')
      writeFileSync(join(b, file), '2')
      expect(() => assembleRelease({ dir: root, version: packageVersion })).toThrow(/重复的 darwin-arm64 归档/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

// 真实打包较重（编译启动器 + 复制依赖闭包），默认跳过；设置 PROFER_PROGRAMMATIC_E2E=1 运行。
test.skipIf(process.env.PROFER_PROGRAMMATIC_E2E !== '1')('原生目标打包后解压安装并核对版本，归档可被 SHA256 复核', async () => {
  const root = temp('profer-cli-release-e2e-')
  try {
    const result = await packageRelease({ out: join(root, 'release') })
    expect(result.target).toBe(`${process.platform}-${process.arch}`)
    expect(result.verified).toBe('installed')
    expect(result.size).toBeGreaterThan(1_000_000)
    expect(sha256File(result.archive)).toBe(result.sha256)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 300_000)
