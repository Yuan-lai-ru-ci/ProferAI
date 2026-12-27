#!/usr/bin/env bun
/**
 * 可编程入口的独立 CLI 构建。
 *
 * 产物目录：out/profer（编译启动器）+ out/programmatic.js（磁盘 bundle）
 * + out/node_modules（external 依赖闭包）+ out/programmatic-runtime.json（清单）。
 *
 * 只依赖本目录（build-programmatic.ts / runtime-deps.ts / programmatic-launcher.ts）
 * 与仓库的 npm 依赖存储：不再导入 apps/core 或 apps/electron 的构建脚本，
 * 也不复制桌面/无头 Core 专属资源（如 default-skills）。
 * 入口固定 apps/cli/src/index.ts。只写 --out 指定的仓外空目录。
 *
 * 用法：bun apps/cli/scripts/build-programmatic.ts --out <dir> [--edition oss|commercial] [--target <platform>-<arch>[-musl]]
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { copyRuntimeClosure, verifyRuntimeClosure } from './runtime-deps'

const cliDir = resolve(import.meta.dir, '..')
const repoRoot = resolve(cliDir, '../..')
const marker = 'programmatic-runtime.json'

/** 磁盘 bundle 会清掉 BUN_BE_BUN，它只供启动器把编译后的可执行文件当解释器用。 */
export const PROGRAMMATIC_BANNER = 'delete process.env.BUN_BE_BUN;'

/** 发行版标识：与 Core/桌面共用编译期常量名，未定义时运行时代码按源码默认值处理。 */
export function programmaticDefines(edition: 'oss' | 'commercial') {
  return { __PROFER_BUILD_TARGET__: JSON.stringify(edition) }
}

/**
 * 必须留给运行时从 <out>/node_modules 磁盘解析的第三方包：
 * - zod：MCP SDK 顶层就调用 z.custom()，把 zod 和调用方打进同一个 bundle 会让 classic 模块
 *   在初始化前被引用，且必须只有一份 ESM 实例；
 * - @anthropic-ai/sdk 与 @earendil-works/pi-*：Pi provider 与 pi-tui 运行时按真实磁盘路径加载模型、
 *   保真 import.meta.url 与原生/WASM 资源（含各平台剪贴板与 Windows VT 输入预编译 .node），
 *   打进 bundle 会丢失这些能力；
 * - zod/* 覆盖子路径导出。
 */
export const PROGRAMMATIC_EXTERNAL: readonly string[] = [
  '@anthropic-ai/sdk',
  '@earendil-works/pi-coding-agent',
  '@earendil-works/pi-agent-core',
  '@earendil-works/pi-ai',
  '@earendil-works/pi-tui',
  'zod',
  'zod/*',
]

const SUPPORTED_TARGETS = [
  'darwin-arm64',
  'darwin-x64',
  'linux-x64',
  'linux-arm64',
  'linux-x64-musl',
  'linux-arm64-musl',
  'win32-x64',
  'win32-arm64',
] as const

export interface ProgrammaticBuildPlan {
  outDir: string
  executable: string
  external: string[]
  platform: string
  arch: string
  libc?: 'musl'
  bunTarget: `bun-${string}`
  edition: 'oss' | 'commercial'
}

export function parseBuildTarget(spec: string): { platform: string; arch: string; libc?: 'musl' } {
  const normalized = spec.trim().toLowerCase()
  const musl = normalized.endsWith('-musl')
  const base = musl ? normalized.slice(0, -5) : normalized
  const match = /^(darwin|linux|win32|windows)-([a-z0-9_]+)$/.exec(base)
  if (!match) throw new Error(`不支持的目标平台: ${spec}`)
  const platform = match[1] === 'windows' ? 'win32' : match[1]!
  const arch = match[2]!
  if (musl && platform !== 'linux') throw new Error(`musl 仅支持 linux 目标: ${spec}`)
  return musl ? { platform, arch, libc: 'musl' } : { platform, arch }
}

function toBunCompileTarget(platform: string, arch: string, libc?: 'musl'): `bun-${string}` {
  const os = platform === 'win32' ? 'windows' : platform
  return `bun-${os}-${arch}${libc === 'musl' ? '-musl' : ''}`
}

export function programmaticBuildPlan(
  output: string,
  platform: string = process.platform,
  arch: string = process.arch,
  edition: 'oss' | 'commercial' = 'commercial',
  libc?: 'musl',
): ProgrammaticBuildPlan {
  const key = `${platform}-${arch}${libc === 'musl' ? '-musl' : ''}`
  if (!(SUPPORTED_TARGETS as readonly string[]).includes(key)) throw new Error(`不支持的平台: ${key}`)
  // 与无头 Core 一致：Windows 只验证过 x64。
  if (platform === 'win32' && arch !== 'x64') throw new Error(`Windows 产物尚未验证支持架构: ${arch}`)
  const outDir = resolve(output)
  return {
    outDir,
    executable: join(outDir, platform === 'win32' ? 'profer.exe' : 'profer'),
    external: [...PROGRAMMATIC_EXTERNAL],
    platform,
    arch,
    ...(libc ? { libc } : {}),
    bunTarget: toBunCompileTarget(platform, arch, libc),
    edition,
  }
}

/** 只允许仓库外的空目录，避免误覆盖。 */
export function assertSafeOutput(out: string, repoRootDir: string = repoRoot): string {
  const outDir = resolve(out)
  if (outDir === repoRootDir || repoRootDir.startsWith(outDir + sep)) throw new Error(`拒绝覆盖仓库根目录: ${outDir}`)
  if (outDir.startsWith(repoRootDir + sep)) throw new Error(`拒绝写入仓库源码树: ${outDir}`)
  if (existsSync(outDir)) {
    if (!statSync(outDir).isDirectory()) throw new Error(`--out 不是目录: ${outDir}`)
    if (readdirSync(outDir).length > 0) throw new Error(`拒绝覆盖已有非空目录: ${outDir}`)
  }
  return outDir
}

export async function buildProgrammaticCli(options: { out: string; edition?: 'oss' | 'commercial'; target?: string }) {
  const edition = options.edition ?? 'oss'
  const parsed = options.target ? parseBuildTarget(options.target) : { platform: process.platform, arch: process.arch }
  const plan = programmaticBuildPlan(options.out, parsed.platform, parsed.arch, edition, parsed.libc)
  const outDir = assertSafeOutput(plan.outDir)
  mkdirSync(outDir, { recursive: true })

  // 磁盘 bundle：external 留给运行时从 out/node_modules 解析。
  const bundle = join(outDir, 'programmatic.js')
  const bundled = await Bun.build({
    entrypoints: [join(cliDir, 'src/index.ts')], outdir: outDir, naming: 'programmatic.js', target: 'bun',
    external: plan.external, banner: PROGRAMMATIC_BANNER, define: programmaticDefines(edition),
  })
  if (!bundled.success) throw new AggregateError(bundled.logs, 'programmatic bundle 失败')

  // 编译启动器：随附 Bun 解释器以 BUN_BE_BUN 身份跑同目录 bundle（--no-install 禁止缺包自动安装）。
  const isCross = plan.platform !== process.platform || plan.arch !== process.arch || Boolean(plan.libc)
  const executable = join(outDir, plan.platform === 'win32' ? 'profer.exe' : 'profer')
  const compiled = await Bun.build({
    entrypoints: [join(cliDir, 'scripts/programmatic-launcher.ts')],
    target: 'bun',
    compile: isCross ? { outfile: executable, target: plan.bunTarget as never } : { outfile: executable },
  })
  if (!compiled.success) throw new AggregateError(compiled.logs, '启动器编译失败')

  // 依赖闭包：external 包及其运行时依赖都进产物目录，复制完再按产物内部解析核对一次。
  const closure = copyRuntimeClosure({
    targetNodeModules: join(outDir, 'node_modules'),
    packages: plan.external.filter(name => !name.includes('*')),
  })
  verifyRuntimeClosure(closure.manifest, join(outDir, 'node_modules'))

  if (!existsSync(bundle)) throw new Error(`bundle 未产出: ${bundle}`)
  writeFileSync(join(outDir, marker), JSON.stringify({
    format: 1, kind: 'programmatic-cli', edition, platform: `${plan.platform}-${plan.arch}`,
    ...(plan.libc ? { libc: plan.libc } : {}),
    bun: Bun.version, bundle: 'programmatic.js', executable: executable.split(sep).pop(),
    external: plan.external, copiedPackageCount: closure.copiedPackageCount,
    skippedOptionalPackages: closure.skippedOptionalPackages.length,
  }, null, 2) + '\n')
  if (plan.platform === 'win32') copyFileSync(join(import.meta.dir, 'install.ps1'), join(outDir, 'install.ps1'))
  else copyFileSync(join(import.meta.dir, 'install.sh'), join(outDir, 'install.sh'))
  return { outDir, executable, bundle, edition, platform: `${plan.platform}-${plan.arch}`, ...(plan.libc ? { libc: plan.libc } : {}), copiedPackageCount: closure.copiedPackageCount, skippedOptionalPackages: closure.skippedOptionalPackages }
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
  const edition = (value('--edition') ?? 'oss') as 'oss' | 'commercial'
  if (edition !== 'oss' && edition !== 'commercial') throw new Error('--edition 只能为 oss 或 commercial')
  const target = value('--target')
  const result = await buildProgrammaticCli({ out, edition, target })
  const skipped = result.skippedOptionalPackages.length ? `，跳过 optional ${result.skippedOptionalPackages.length} 个` : ''
  console.log(`[programmatic] ${result.outDir} → ${result.executable}（${result.platform}${result.libc ? `-${result.libc}` : ''}，依赖 ${result.copiedPackageCount} 个包${skipped}）`)
}
