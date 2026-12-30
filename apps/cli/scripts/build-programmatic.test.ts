import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { assertSafeOutput, parseBuildTarget, PROGRAMMATIC_BANNER, programmaticBuildPlan, programmaticDefines } from './build-programmatic'

const repoRoot = join(import.meta.dir, '../../..')

describe('build-programmatic 输出目录护栏', () => {
  test('拒绝写入仓库源码树', () => {
    expect(() => assertSafeOutput(join(repoRoot, 'apps/cli/dist'))).toThrow(/拒绝写入仓库源码树/)
  })

  test('拒绝把仓库根当输出目录', () => {
    expect(() => assertSafeOutput(repoRoot)).toThrow(/拒绝/)
  })

  test('允许仓库外的空目录', () => {
    const root = mkdtempSync(join(tmpdir(), 'profer-build-programmatic-guard-'))
    try {
      expect(assertSafeOutput(join(root, 'out'))).toBe(join(root, 'out'))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('拒绝覆盖已有非本脚本产物的非空目录', () => {
    const root = mkdtempSync(join(tmpdir(), 'profer-build-programmatic-guard-'))
    try {
      const out = join(root, 'out')
      mkdirSync(out)
      writeFileSync(join(out, 'unrelated.txt'), 'x')
      expect(() => assertSafeOutput(out)).toThrow(/拒绝覆盖已有非空目录/)
      // 上次构建的目录也不能覆盖。
      writeFileSync(join(out, 'programmatic-runtime.json'), '{}')
      expect(() => assertSafeOutput(out)).toThrow(/拒绝覆盖已有非空目录/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('build-programmatic 构建计划', () => {
  test('external 保留运行时必须磁盘解析的第三方包', () => {
    const plan = programmaticBuildPlan('/tmp/programmatic-plan', 'darwin', 'arm64')
    expect(plan.executable).toBe(join(resolve('/tmp/programmatic-plan'), 'profer'))
    for (const name of ['@anthropic-ai/sdk', '@earendil-works/pi-coding-agent', '@earendil-works/pi-agent-core', '@earendil-works/pi-ai', '@earendil-works/pi-tui', 'zod', 'zod/*']) {
      expect(plan.external).toContain(name)
    }
    expect(plan.external).not.toContain('@anthropic-ai/claude-agent-sdk')
  })

  test('平台校验、交叉目标解析与 Windows 可执行文件名', () => {
    const win = programmaticBuildPlan('/tmp/programmatic-plan', 'win32', 'x64')
    expect(win.executable).toEndWith('profer.exe')
    expect(win.bunTarget).toBe('bun-windows-x64')
    expect(() => programmaticBuildPlan('/tmp/programmatic-plan', 'win32', 'arm64')).toThrow(/尚未验证/)
    expect(() => programmaticBuildPlan('/tmp/programmatic-plan', 'linux', 'arm')).toThrow(/不支持的平台/)

    expect(parseBuildTarget('linux-x64-musl')).toEqual({ platform: 'linux', arch: 'x64', libc: 'musl' })
    expect(parseBuildTarget('windows-x64')).toEqual({ platform: 'win32', arch: 'x64' })
    expect(() => parseBuildTarget('darwin-x64-musl')).toThrow(/musl 仅支持 linux/)
    expect(programmaticBuildPlan('/tmp/programmatic-plan', 'linux', 'x64', 'oss', 'musl').bunTarget).toBe('bun-linux-x64-musl')
    expect(existsSync(join(import.meta.dir, 'install.ps1'))).toBe(true)
  })

  test('磁盘 bundle 清除解释器专用环境，子进程不继承 BUN_BE_BUN', async () => {
    const root = mkdtempSync(join(tmpdir(), 'profer-programmatic-env-'))
    try {
      const entry = join(root, 'input.ts')
      writeFileSync(entry, "console.log(process.env.BUN_BE_BUN ?? 'cleared')")
      const built = await Bun.build({ entrypoints: [entry], outdir: root, naming: 'probe.js', target: 'bun', banner: PROGRAMMATIC_BANNER })
      expect(built.success).toBe(true)
      const child = Bun.spawnSync([process.execPath, join(root, 'probe.js')], { env: { ...process.env, BUN_BE_BUN: '1' } })
      expect(child.exitCode).toBe(0)
      expect(child.stdout.toString().trim()).toBe('cleared')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test.each(['oss', 'commercial'] as const)('edition %s 实际写入 __PROFER_BUILD_TARGET__', async edition => {
    const root = mkdtempSync(join(tmpdir(), 'profer-programmatic-edition-'))
    try {
      const entry = join(root, 'input.ts')
      writeFileSync(entry, "console.log(typeof __PROFER_BUILD_TARGET__ === 'undefined' ? 'undefined' : __PROFER_BUILD_TARGET__)")
      const outdir = join(root, 'out')
      const built = await Bun.build({ entrypoints: [entry], outdir, naming: 'probe.js', target: 'bun', define: programmaticDefines(edition) })
      expect(built.success).toBe(true)
      const child = Bun.spawnSync([process.execPath, join(outdir, 'probe.js')])
      expect(child.exitCode).toBe(0)
      expect(child.stdout.toString().trim()).toBe(edition)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('build-programmatic 与 Core / 桌面构建解耦', () => {
  test('构建脚本模块图只包含 apps/cli/scripts 自己的辅助', async () => {
    const root = mkdtempSync(join(tmpdir(), 'profer-programmatic-graph-'))
    try {
      const built = await Bun.build({ entrypoints: [join(import.meta.dir, 'build-programmatic.ts')], outdir: root, target: 'bun', metafile: true })
      expect(built.success).toBe(true)
      const scriptsDir = resolve(import.meta.dir)
      const inputs = Object.keys(built.metafile!.inputs).map(path => resolve(path))
      expect(inputs.length).toBeGreaterThan(0)
      expect(inputs.filter(path => !path.startsWith(scriptsDir + sep))).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('脚本不导入 Core / 桌面构建脚本，也不引用桌面专属技能资源', () => {
    for (const file of ['build-programmatic.ts', 'runtime-deps.ts', 'programmatic-launcher.ts']) {
      const source = readFileSync(join(import.meta.dir, file), 'utf8')
      const imports = [...source.matchAll(/(?:from|import|require)\s*\(?\s*['"]([^'"]+)['"]/g)].flatMap(match => match[1] ? [match[1]] : [])
      // 相对导入只能是同目录的脚本，不能跨到 apps/core 或 apps/electron。
      expect(imports.filter(path => path.startsWith('.')).every(path => !/[\\/]/.test(path.slice(2)))).toBe(true)
      // 注释里可以说明“不再复用”，真实代码和资源名不能引用。
      const code = source.split('\n').filter(line => !/^\s*(\*|\/\/|\/\*)/.test(line)).join('\n')
      expect(code).not.toMatch(/default-skills/)
      expect(code).not.toMatch(/\.\.\/\.\.\/(core|electron)/)
    }
  })
})

// 真实产物构建较重（编译启动器 + 复制依赖闭包），默认跳过；设置 PROFER_PROGRAMMATIC_E2E=1 运行。
test.skipIf(process.env.PROFER_PROGRAMMATIC_E2E !== '1')('仓库外空目录构建产物可执行且不携带桌面专属资源', () => {
  const root = mkdtempSync(join(tmpdir(), 'profer-programmatic-e2e-'))
  try {
    const out = join(root, 'out')
    // Bun 1.3.14 按文件名搜索测试后，同进程 Bun.build 会漏解析工作区依赖。用独立进程运行真实构建入口。
    const build = Bun.spawnSync([process.execPath, join(import.meta.dir, 'build-programmatic.ts'), '--out', out, '--edition', 'oss'], { cwd: repoRoot })
    expect(build.exitCode, build.stderr.toString()).toBe(0)
    const executable = join(out, process.platform === 'win32' ? 'profer.exe' : 'profer')
    expect(existsSync(executable)).toBe(true)
    expect(existsSync(join(out, 'programmatic.js'))).toBe(true)
    expect(existsSync(join(out, 'programmatic-runtime.json'))).toBe(true)
    expect(existsSync(join(out, 'default-skills'))).toBe(false)
    // external 包与其闭包都在产物目录内。
    for (const name of ['zod', '@anthropic-ai/sdk', '@earendil-works/pi-coding-agent', '@earendil-works/pi-agent-core', '@earendil-works/pi-ai', '@earendil-works/pi-tui']) {
      expect(existsSync(join(out, 'node_modules', ...name.split('/'), 'package.json'))).toBe(true)
    }
    expect(existsSync(join(out, 'node_modules', '@earendil-works', 'pi-tui', 'native', 'win32', 'prebuilds', 'win32-x64', 'win32-platform.node'))).toBe(true)
    expect(existsSync(join(out, 'node_modules', '@earendil-works', 'pi-tui', 'native', 'darwin', 'prebuilds', 'darwin-arm64', 'darwin-platform.node'))).toBe(true)
    const marker = JSON.parse(readFileSync(join(out, 'programmatic-runtime.json'), 'utf8')) as Record<string, unknown>
    expect(marker).toMatchObject({ format: 1, kind: 'programmatic-cli', edition: 'oss', bundle: 'programmatic.js' })
    expect(marker.copiedPackageCount).toBeGreaterThan(100)
    const child = Bun.spawnSync([executable, '--help'], { cwd: root, env: { ...process.env } })
    expect(child.exitCode).toBe(0)
    // 人读帮助走 stderr（output.ts 约定），stdout 保持纯数据。
    expect(child.stderr.toString()).toContain('Profer 命令行与交互终端')
    expect(child.stdout.toString()).toBe('')
    // 与源码运行对比：产物里的渠道列表（走 external 的 zod／session-store）能真实执行。
    const configDir = join(root, 'config')
    const channels = Bun.spawnSync([executable, 'channel', 'list', '--config-dir', configDir, '--json'], { cwd: root, env: { ...process.env } })
    expect(channels.exitCode).toBe(0)
    expect(channels.stdout.toString()).toBe('[]\n')
    // 独立模式不携带桌面/无头 Core 的内置技能资源。
    expect(existsSync(join(out, 'default-skills'))).toBe(false)
    expect(existsSync(join(out, 'profer-core'))).toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 300_000)
