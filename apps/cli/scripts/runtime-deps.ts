#!/usr/bin/env bun
/**
 * CLI 成品运行时的第三方依赖闭包。
 *
 * 与桌面/Core 打包无关：只按 package.json 的 dependencies 与 optionalDependencies
 * 从仓库依赖存储（Bun 隔离布局）解析并复制，不使用版本层、Windows 暂存或归档缓存。
 * 产物自包含：构建计划声明的 external 包及其传递依赖都落在 <out>/node_modules，
 * 缺必需依赖直接失败，复制完成后用 verifyRuntimeClosure 再按产物内部解析核对一次。
 */
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'

const repoRoot = resolve(import.meta.dir, '../../..')

export interface RuntimeClosureOptions {
  /** 需要随产物携带的顶层包名（来自构建计划的 external，不含通配）。 */
  packages: readonly string[]
  targetNodeModules: string
  /** 默认取仓库的 Bun 隔离存储 .bun/node_modules，其次仓库 node_modules。 */
  sourceNodeModules?: string
  cleanTarget?: boolean
}

export interface RuntimeClosureManifest {
  /** 相对 targetNodeModules 的包路径 → 名称与版本；'shared' 或 'beta/node_modules/shared'。 */
  packages: Record<string, { name: string; version: string }>
  /** 使用方相对包路径（'.' 为产物顶层）→ 依赖名 → 实际解析到的相对包路径。 */
  resolutions: Record<string, Record<string, string>>
}

export interface RuntimeClosureResult {
  copiedPackageCount: number
  copiedPackages: string[]
  skippedOptionalPackages: string[]
  manifest: RuntimeClosureManifest
}

interface PackageJson {
  name?: string
  version?: string
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
}

interface ClosureContext {
  /** 解析依赖的候选根目录，按顺序尝试。 */
  candidates: string[]
  targetNodeModules: string
  /** 相对包路径 → 来源目录。 */
  sources: Map<string, string>
  /** 顶层包名 → 来源目录，用于判断能否继续提升同一版本。 */
  topSources: Map<string, string>
  manifest: RuntimeClosureManifest
  skippedOptionalPackages: string[]
}

/** 禁止随产物分发的退役引擎包。 */
const RETIRED_PACKAGE = /^(?:@profer\/agent-provider-claude|@anthropic-ai\/claude-(?:agent-sdk|code)(?:-.*)?|claude-code(?:-.*)?)$/

function defaultSourceNodeModules(): string {
  const repoNodeModules = join(repoRoot, 'node_modules')
  const virtual = join(repoNodeModules, '.bun', 'node_modules')
  return existsSync(virtual) ? virtual : repoNodeModules
}

function packageDir(nodeModules: string, name: string): string {
  return join(nodeModules, ...name.split('/'))
}

function resolveInNodeModules(nodeModules: string, name: string): string | undefined {
  const dir = packageDir(nodeModules, name)
  return existsSync(join(dir, 'package.json')) ? realpathSync(dir) : undefined
}

function resolveUpwards(fromDir: string, name: string): string | undefined {
  let current = resolve(fromDir)
  while (true) {
    // Bun 隔离布局把依赖软链放在 store/<id>/node_modules 下；当前层本身是 node_modules 时直接使用。
    const nodeModules = basename(current) === 'node_modules' ? current : join(current, 'node_modules')
    const found = resolveInNodeModules(nodeModules, name)
    if (found) return found
    const parent = dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

function resolveSource(ctx: ClosureContext, name: string, fromDir?: string): string | undefined {
  if (fromDir) {
    const found = resolveUpwards(fromDir, name)
    if (found) return found
  }
  for (const nodeModules of ctx.candidates) {
    const found = resolveInNodeModules(nodeModules, name)
    if (found) return found
  }
  return undefined
}

function readPackageJson(dir: string): PackageJson {
  return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as PackageJson
}

/** 依赖名 → 是否可选。同名时 optionalDependencies 覆盖 dependencies（与 npm 语义一致）。 */
function listDependencies(manifest: PackageJson): Array<{ name: string; optional: boolean }> {
  const optional = Object.keys(manifest.optionalDependencies ?? {})
  const required = Object.keys(manifest.dependencies ?? {}).filter(name => !optional.includes(name))
  return [
    ...required.map(name => ({ name, optional: false })),
    ...optional.map(name => ({ name, optional: true })),
  ]
}

function toPosix(path: string): string {
  return path.split(sep).join('/')
}

function absoluteTarget(ctx: ClosureContext, relativePath: string): string {
  return join(ctx.targetNodeModules, ...relativePath.split('/'))
}

/** 复制单个包到目标相对路径，并递归其依赖；已复制过的同一来源直接复用。 */
function copyPackage(ctx: ClosureContext, relativePath: string, name: string, sourceDir: string): void {
  if (RETIRED_PACKAGE.test(name)) throw new Error(`禁止打包退役引擎依赖: ${name}`)
  const existingSource = ctx.sources.get(relativePath)
  if (existingSource) {
    if (existingSource !== sourceDir) {
      throw new Error(`运行时依赖版本冲突: ${relativePath} 已复制自 ${existingSource}，又解析到 ${sourceDir}`)
    }
    return
  }
  const manifest = readPackageJson(sourceDir)
  ctx.sources.set(relativePath, sourceDir)
  ctx.manifest.packages[relativePath] = { name: manifest.name ?? name, version: manifest.version ?? '0.0.0' }

  const targetDir = absoluteTarget(ctx, relativePath)
  mkdirSync(dirname(targetDir), { recursive: true })
  rmSync(targetDir, { recursive: true, force: true })
  // 解引用软链：产物里不留绝对或相对的符号链接。
  cpSync(sourceDir, targetDir, { recursive: true, dereference: true, force: true, preserveTimestamps: true })

  for (const dependency of listDependencies(manifest)) {
    if (dependency.name === (manifest.name ?? name)) continue
    const dependencySource = resolveSource(ctx, dependency.name, sourceDir)
    if (!dependencySource) {
      if (dependency.optional) {
        ctx.skippedOptionalPackages.push(dependency.name)
        continue
      }
      throw new Error(`缺少运行时依赖: ${dependency.name}（被 ${name} 需要，来源 ${sourceDir}）`)
    }
    const topSource = ctx.topSources.get(dependency.name)
    let dependencyPath: string
    if (topSource === dependencySource) {
      // 与顶层副本同源，运行时向上解析即可命中。
      dependencyPath = dependency.name
    } else if (topSource === undefined) {
      // 首次出现：提升到顶层。
      dependencyPath = dependency.name
      ctx.topSources.set(dependency.name, dependencySource)
      ;(ctx.manifest.resolutions['.'] ??= {})[dependency.name] = dependencyPath
    } else {
      // 顶层已有不同版本：嵌套在使用方自己的 node_modules 下，保持解析结果与直接安装一致。
      dependencyPath = toPosix(join(relativePath, 'node_modules', dependency.name))
    }
    ;(ctx.manifest.resolutions[relativePath] ??= {})[dependency.name] = dependencyPath
    copyPackage(ctx, dependencyPath, dependency.name, dependencySource)
  }
}

function assertNoSymlinks(root: string): void {
  const stack = [root]
  while (stack.length > 0) {
    const current = stack.pop()!
    for (const entry of readdirSync(current)) {
      const path = join(current, entry)
      if (lstatSync(path).isSymbolicLink()) throw new Error(`产物依赖内不应存在 symlink: ${path}`)
      if (lstatSync(path).isDirectory()) stack.push(path)
    }
  }
}

function prepareTarget(targetNodeModules: string, sourceNodeModules: string, cleanTarget: boolean): void {
  if (resolve(sourceNodeModules) === resolve(targetNodeModules)) throw new Error('sourceNodeModules 与 targetNodeModules 不能相同，避免误删源依赖')
  if (basename(targetNodeModules) !== 'node_modules') throw new Error(`拒绝写入非 node_modules 目录: ${targetNodeModules}`)
  if (cleanTarget) rmSync(targetNodeModules, { recursive: true, force: true })
  mkdirSync(targetNodeModules, { recursive: true })
}

export function copyRuntimeClosure(options: RuntimeClosureOptions): RuntimeClosureResult {
  const sourceNodeModules = options.sourceNodeModules ?? defaultSourceNodeModules()
  const targetNodeModules = resolve(options.targetNodeModules)
  prepareTarget(targetNodeModules, sourceNodeModules, options.cleanTarget ?? true)

  const ctx: ClosureContext = {
    candidates: [sourceNodeModules],
    targetNodeModules,
    sources: new Map(),
    topSources: new Map(),
    manifest: { packages: {}, resolutions: { '.': {} } },
    skippedOptionalPackages: [],
  }
  for (const name of options.packages) {
    const sourceDir = resolveSource(ctx, name)
    if (!sourceDir) throw new Error(`缺少运行时依赖: ${name}`)
    ctx.topSources.set(name, sourceDir)
    ctx.manifest.resolutions['.']![name] = name
    copyPackage(ctx, name, name, sourceDir)
  }
  assertNoSymlinks(targetNodeModules)
  return {
    copiedPackageCount: ctx.sources.size,
    copiedPackages: [...ctx.sources.keys()].map(relativePath => absoluteTarget(ctx, relativePath)),
    skippedOptionalPackages: ctx.skippedOptionalPackages,
    manifest: ctx.manifest,
  }
}

/** 在产物目录内按 Node 解析顺序向上找依赖；越出产物目录的命中一律忽略。 */
function resolveInTarget(targetNodeModules: string, ownerDir: string, name: string): string | undefined {
  let current = ownerDir
  while (true) {
    const nodeModules = basename(current) === 'node_modules' ? current : join(current, 'node_modules')
    const found = resolveInNodeModules(nodeModules, name)
    if (found) return found.startsWith(targetNodeModules + sep) ? found : undefined
    if (current === targetNodeModules) return undefined
    const parent = dirname(current)
    if (parent === current || !(parent === targetNodeModules || parent.startsWith(targetNodeModules + sep))) return undefined
    current = parent
  }
}

/** 按产物内部解析再核对一遍：包存在、版本一致、每个依赖解析到的仍是构建时记录的那一份。 */
export function verifyRuntimeClosure(manifest: RuntimeClosureManifest, targetNodeModules: string): void {
  // 与 resolveInNodeModules 的 realpath 归一化保持一致（macOS /tmp → /private/tmp）。
  const target = realpathSync(resolve(targetNodeModules))
  const dirOf = (relativePath: string): string => relativePath === '.' ? target : join(target, ...relativePath.split('/'))
  for (const [relativePath, expected] of Object.entries(manifest.packages)) {
    const dir = dirOf(relativePath)
    if (!existsSync(join(dir, 'package.json'))) throw new Error(`运行时依赖缺失: ${relativePath}`)
    const actual = readPackageJson(dir).version ?? '0.0.0'
    if (actual !== expected.version) throw new Error(`运行时依赖版本不一致: ${relativePath} 期望 ${expected.version}，实际 ${actual}`)
  }
  for (const [owner, dependencies] of Object.entries(manifest.resolutions)) {
    const ownerDir = dirOf(owner)
    for (const [name, expectedPath] of Object.entries(dependencies)) {
      const resolved = resolveInTarget(target, ownerDir, name)
      const actualPath = resolved ? toPosix(resolved.slice(target.length + 1)) : undefined
      if (actualPath !== expectedPath) {
        const expectedVersion = manifest.packages[expectedPath]?.version ?? '?'
        const actualVersion = resolved ? readPackageJson(resolved).version ?? '?' : '缺失'
        throw new Error(`运行时依赖版本不一致: ${owner} 需要 ${name} → 期望 ${expectedPath}（${expectedVersion}），实际 ${actualPath ?? '未解析'}（${actualVersion}）`)
      }
    }
  }
}
