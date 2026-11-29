#!/usr/bin/env bun
/** 原生宿主构建；整个输出目录必须一起复制，不能只取可执行文件。 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { buildWindowsOwnerHelper, OWNER_HELPER } from './windows-owner-build'
import { syncRuntimeDeps } from '../../electron/scripts/sync-runtime-deps'

const coreDir = resolve(import.meta.dir, '..')
const repoRoot = resolve(coreDir, '../..')
const marker = 'core-runtime.json'
// BUN_BE_BUN 仅用于启动磁盘 bundle，不能传给随后执行的 Bun 编译 CLI。
export const CORE_RUNTIME_BANNER = 'delete process.env.BUN_BE_BUN;'
export function coreBuildDefines(edition: 'oss' | 'commercial') {
  return { __PROFER_BUILD_TARGET__: JSON.stringify(edition) }
}
export function coreBuildPlan(output: string, platform: string = process.platform, arch: string = process.arch, edition: 'oss' | 'commercial' = 'commercial') {
  if (!['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64', 'win32-x64', 'win32-arm64'].includes(`${platform}-${arch}`)) throw new Error(`不支持的平台: ${platform}-${arch}`)
  if (platform === 'win32' && arch !== 'x64') throw new Error(`Windows Core helper 尚未验证支持架构: ${arch}`)
  const outDir = resolve(output)
  if (outDir === repoRoot || repoRoot.startsWith(outDir + sep) || (outDir.startsWith(repoRoot + sep) && !outDir.startsWith(join(coreDir, 'dist') + sep) && outDir !== join(coreDir, 'dist'))) throw new Error('拒绝覆盖仓库源目录')
  // zod 必须 external：MCP SDK 顶层就调用 z.custom()，把 zod 和它一起打进同一个 bundle 会让
  // classic 模块的类在初始化前被引用（TypeError: undefined is not a constructor），成品 Core 起不来。
  // 运行时从 node_modules 解析，保证只有一份 ESM 实例。
  const external = ['@anthropic-ai/claude-agent-sdk', '@anthropic-ai/sdk', '@earendil-works/pi-coding-agent', '@earendil-works/pi-agent-core', '@earendil-works/pi-ai', 'zod', 'zod/*']
  return { outDir, executable: join(outDir, platform === 'win32' ? 'profer-core.exe' : 'profer-core'), nativeClaudePackage: `@anthropic-ai/claude-agent-sdk-${platform}-${arch}`, external, platform, arch, edition }
}

export async function buildCoreRuntime(output = join(coreDir, 'dist'), edition: 'oss' | 'commercial' = 'commercial') {
  const plan = coreBuildPlan(output, process.platform, process.arch, edition)
  if (existsSync(plan.outDir) && readdirSync(plan.outDir).length && !existsSync(join(plan.outDir, marker))) throw new Error('拒绝覆盖现有非 Core 构建目录')
  mkdirSync(plan.outDir, { recursive: true })
  if (plan.platform === 'win32') buildWindowsOwnerHelper(plan.outDir, join(repoRoot, 'packages/session-store/native/windows'), plan.arch)
  const bundled = await Bun.build({ entrypoints: [join(coreDir, 'src/index.ts')], outdir: plan.outDir, naming: 'core.js', target: 'bun', external: plan.external, banner: CORE_RUNTIME_BANNER, define: coreBuildDefines(edition), minify: { syntax: true, whitespace: false, identifiers: false } })
  if (!bundled.success) throw new AggregateError(bundled.logs, 'Core bundle 失败')
  const result = await Bun.build({ entrypoints: [join(import.meta.dir, 'compiled-launcher.ts')], target: 'bun', compile: { outfile: plan.executable } })
  if (!result.success) throw new AggregateError(result.logs, 'Core 编译失败')
  const deps = syncRuntimeDeps({ targetNodeModules: join(plan.outDir, 'node_modules'), cleanTarget: true, externalRuntimePackages: [...plan.external.filter(name => !name.includes('*')), plan.nativeClaudePackage] })
  // Linux 的 glibc 与 musl 平台包会同时被安装；发行目标是 Ubuntu glibc，删除 musl 变体避免 Core 运行目录里多带一份约 300MB 的二进制。
  if (plan.platform === 'linux') {
    rmSync(join(plan.outDir, 'node_modules', '@anthropic-ai', `claude-agent-sdk-linux-${plan.arch}-musl`), { recursive: true, force: true })
  }
  const native = join(plan.outDir, 'node_modules', plan.nativeClaudePackage, process.platform === 'win32' ? 'claude.exe' : 'claude')
  if (!existsSync(native)) throw new Error(`缺少 Claude native: ${native}`)
  if (process.platform === 'darwin') {
    for (const args of [['--force', '--sign', '-', plan.executable], ['--verify', '--strict', plan.executable]]) {
      const signed = Bun.spawnSync(['/usr/bin/codesign', ...args])
      if (signed.exitCode !== 0) throw new Error(signed.stderr.toString())
    }
  }
  const coreVersion = JSON.parse(readFileSync(join(coreDir, 'package.json'), 'utf8')).version as string
  const versionSource = readFileSync(join(coreDir, 'src/index.ts'), 'utf8')
  const versionMatch = versionSource.match(/const VERSION = '([^']+)'/)
  if (!versionMatch || versionMatch[1] !== coreVersion) throw new Error(`Core /identity 版本与 package.json 不一致: ${versionMatch?.[1] ?? '(缺失)'} vs ${coreVersion}`)
  cpSync(join(coreDir, 'resources', 'HEADLESS-README.md'), join(plan.outDir, 'README.md'))
  cpSync(join(coreDir, 'resources', 'profer-core.service.example'), join(plan.outDir, 'profer-core.service.example'))
  cpSync(join(repoRoot, 'LICENSE'), join(plan.outDir, 'LICENSE'))
  // 无头 Core 必须自带内置 Skill 模板：桌面不在场时也要能播种 global-skills/builtin。
  cpSync(join(repoRoot, 'apps/electron/default-skills'), join(plan.outDir, 'default-skills'), { recursive: true })
  writeFileSync(join(plan.outDir, marker), JSON.stringify({ format: 1, edition, ...(plan.platform === 'win32' ? { ownerHelper: OWNER_HELPER } : {}), coreVersion, platform: plan.platform, arch: plan.arch, bun: Bun.version, executable: 'profer-core' + (process.platform === 'win32' ? '.exe' : ''), copiedPackages: deps.copiedPackageCount }, null, 2) + '\n')
  return plan
}

export function archiveLinuxRuntime(output: string, archive: string) {
  if (process.platform !== 'linux') throw new Error('Linux tar.gz 必须在 Linux 原生构建宿主生成')
  const plan = coreBuildPlan(output)
  if (!existsSync(join(plan.outDir, marker))) throw new Error('缺少 Core 构建清单')
  const target = resolve(archive)
  if (target.startsWith(plan.outDir + sep)) throw new Error('归档不能位于运行目录内')
  mkdirSync(dirname(target), { recursive: true })
  const result = Bun.spawnSync(['tar', '-czf', target, '-C', plan.outDir, '.'])
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  return target
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const value = (flag: string) => { const index = args.indexOf(flag); if (index < 0) return undefined; const next = args[index + 1]; if (!next || next.startsWith('--')) throw new Error(`缺少 ${flag} 参数`); return next }
  const target = value('--target') ?? 'commercial'
  if (target !== 'oss' && target !== 'commercial') throw new Error('--target 只能为 oss 或 commercial')
  const plan = await buildCoreRuntime(value('--out'), target)
  const archive = value('--tar-gz')
  if (archive) archiveLinuxRuntime(plan.outDir, archive)
  console.log(`[Core build] ${plan.outDir}`)
}
