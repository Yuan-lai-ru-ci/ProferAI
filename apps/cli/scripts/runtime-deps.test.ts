import { describe, expect, test } from 'bun:test'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { copyRuntimeClosure, verifyRuntimeClosure } from './runtime-deps'

interface PkgSpec {
  name: string
  version: string
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
}

/** 按 Bun 隔离布局构造最小依赖树：每个版本独立目录，包间通过 node_modules 下的软链选择版本。 */
function createStore(root: string) {
  const store = join(root, 'store')
  const nodeModules = join(store, 'node_modules')
  mkdirSync(nodeModules, { recursive: true })
  const packageDir = (id: string, name: string) => join(store, id, 'node_modules', ...name.split('/'))
  return {
    nodeModules,
    add(id: string, spec: PkgSpec) {
      const dir = packageDir(id, spec.name)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'package.json'), JSON.stringify(spec))
      writeFileSync(join(dir, 'index.js'), `module.exports = ${JSON.stringify(spec.version)}\n`)
    },
    linkTop(id: string, name: string) {
      mkdirSync(dirname(join(nodeModules, ...name.split('/'))), { recursive: true })
      symlinkSync(packageDir(id, name), join(nodeModules, ...name.split('/')), 'dir')
    },
    link(ownerId: string, depName: string, depId: string) {
      const from = join(store, ownerId, 'node_modules', ...depName.split('/'))
      mkdirSync(dirname(from), { recursive: true })
      symlinkSync(packageDir(depId, depName), from, 'dir')
    },
  }
}

function versionOf(dir: string): string {
  return (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { version?: string }).version ?? ''
}

function listSymlinks(dir: string): string[] {
  const offenders: string[] = []
  const stack = [dir]
  while (stack.length > 0) {
    const current = stack.pop()!
    for (const entry of readdirSync(current)) {
      const path = join(current, entry)
      if (lstatSync(path).isSymbolicLink()) { offenders.push(path); continue }
      if (lstatSync(path).isDirectory()) stack.push(path)
    }
  }
  return offenders
}

function createConflictFixture(root: string) {
  const store = createStore(root)
  store.add('alpha@1', { name: 'alpha', version: '1.0.0', dependencies: { shared: '^1' }, optionalDependencies: { 'missing-opt': '^1' } })
  store.add('shared@1', { name: 'shared', version: '1.0.0' })
  store.add('beta@1', { name: 'beta', version: '1.0.0', dependencies: { shared: '^2', gamma: '^1' } })
  store.add('shared@2', { name: 'shared', version: '2.0.0', dependencies: { leaf: '^1' } })
  store.add('leaf@1', { name: 'leaf', version: '1.0.0' })
  store.add('gamma@1', { name: 'gamma', version: '1.0.0', dependencies: { shared: '^2' } })
  for (const [id, name] of [['alpha@1', 'alpha'], ['shared@1', 'shared'], ['beta@1', 'beta']] as const) store.linkTop(id, name)
  store.link('alpha@1', 'shared', 'shared@1')
  store.link('beta@1', 'shared', 'shared@2')
  store.link('beta@1', 'gamma', 'gamma@1')
  store.link('shared@2', 'leaf', 'leaf@1')
  store.link('gamma@1', 'shared', 'shared@2')
  return store
}

describe('copyRuntimeClosure 依赖闭包', () => {
  test('提升无冲突依赖，冲突版本嵌套在使用方自己的 node_modules 下', () => {
    const root = mkdtempSync(join(tmpdir(), 'profer-runtime-closure-'))
    try {
      const store = createConflictFixture(root)
      const out = join(root, 'out', 'node_modules')
      const result = copyRuntimeClosure({ targetNodeModules: out, packages: ['alpha', 'beta'], sourceNodeModules: store.nodeModules })
      // 顶层：两个入口包 + 首次解析到的版本；嵌套：beta、gamma 各自需要的 shared@2。
      expect(versionOf(join(out, 'shared'))).toBe('1.0.0')
      expect(versionOf(join(out, 'beta', 'node_modules', 'shared'))).toBe('2.0.0')
      expect(versionOf(join(out, 'gamma', 'node_modules', 'shared'))).toBe('2.0.0')
      expect(versionOf(join(out, 'leaf'))).toBe('1.0.0')
      expect(existsSync(join(out, 'missing-opt'))).toBe(false)
      expect(result.skippedOptionalPackages).toContain('missing-opt')
      // 7 = alpha/shared/beta/leaf/gamma + 两份嵌套 shared。
      expect(result.copiedPackageCount).toBe(7)
      expect(result.copiedPackages).toEqual(expect.arrayContaining([join(out, 'alpha'), join(out, 'beta', 'node_modules', 'shared')]))
      // 复制结果解引用软链，产物里不留 symlink。
      expect(listSymlinks(out)).toEqual([])
      expect(versionOf(join(out, 'alpha'))).toBe('1.0.0')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('产物被改动后 verifyRuntimeClosure 报版本不一致或缺失', () => {
    const root = mkdtempSync(join(tmpdir(), 'profer-runtime-closure-'))
    try {
      const build = (index: number) => {
        const dir = join(root, `run-${index}`)
        mkdirSync(dir)
        const store = createConflictFixture(dir)
        const out = join(dir, 'out', 'node_modules')
        return { out, result: copyRuntimeClosure({ targetNodeModules: out, packages: ['alpha', 'beta'], sourceNodeModules: store.nodeModules }) }
      }
      const first = build(1)
      expect(() => verifyRuntimeClosure(first.result.manifest, first.out)).not.toThrow()
      // 改动已复制包的版本号被发现。
      writeFileSync(join(first.out, 'shared', 'package.json'), JSON.stringify({ name: 'shared', version: '9.9.9' }))
      expect(() => verifyRuntimeClosure(first.result.manifest, first.out)).toThrow(/运行时依赖版本不一致: shared 期望 1.0.0，实际 9.9.9/)

      // 删掉嵌套副本后：完整清单直接报缺失；只按解析记录核对时能报出实际解析到了另一版本。
      const second = build(2)
      rmSync(join(second.out, 'beta', 'node_modules', 'shared'), { recursive: true, force: true })
      expect(() => verifyRuntimeClosure(second.result.manifest, second.out)).toThrow(/运行时依赖缺失: beta\/node_modules\/shared/)
      const resolutionOnly = { ...second.result.manifest, packages: { ...second.result.manifest.packages } }
      delete resolutionOnly.packages['beta/node_modules/shared']
      expect(() => verifyRuntimeClosure(resolutionOnly, second.out)).toThrow(/运行时依赖版本不一致: beta 需要 shared → 期望 beta\/node_modules\/shared（\?），实际 shared（1.0.0）/)

      const third = build(3)
      rmSync(join(third.out, 'gamma'), { recursive: true, force: true })
      expect(() => verifyRuntimeClosure(third.result.manifest, third.out)).toThrow(/运行时依赖缺失: gamma/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('缺少必需依赖时报错，可选依赖缺失只记录', () => {
    const root = mkdtempSync(join(tmpdir(), 'profer-runtime-closure-'))
    try {
      const store = createStore(root)
      store.add('broken@1', { name: 'broken', version: '1.0.0', dependencies: { absent: '^1' } })
      store.linkTop('broken@1', 'broken')
      const out = join(root, 'out', 'node_modules')
      expect(() => copyRuntimeClosure({ targetNodeModules: out, packages: ['broken'], sourceNodeModules: store.nodeModules })).toThrow(/缺少运行时依赖: absent/)
      expect(() => copyRuntimeClosure({ targetNodeModules: out, packages: ['absent'], sourceNodeModules: store.nodeModules })).toThrow(/缺少运行时依赖: absent/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('拒绝非 node_modules 目标与覆盖源依赖', () => {
    const root = mkdtempSync(join(tmpdir(), 'profer-runtime-closure-'))
    try {
      const store = createConflictFixture(root)
      expect(() => copyRuntimeClosure({ targetNodeModules: join(root, 'out'), packages: ['alpha'], sourceNodeModules: store.nodeModules })).toThrow(/node_modules/)
      expect(() => copyRuntimeClosure({ targetNodeModules: store.nodeModules, packages: ['alpha'], sourceNodeModules: store.nodeModules })).toThrow(/不能相同/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
