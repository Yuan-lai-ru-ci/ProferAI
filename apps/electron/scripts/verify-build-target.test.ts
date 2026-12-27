/**
 * 构建期门禁的契约：主进程 CJS bundle 里出现对纯 ESM 包的顶层 require 时必须失败。
 *
 * 0.16.27 的教训是这个检查只认硬编码包名 + 精确 `require("pkg")`：
 * 换一个包、或者写成子路径（`@earendil-works/pi-ai/compat`）就漏过去了。
 * 现在改成按 metafile 的 external 列表逐个 require.resolve()，与 Electron 加载产物同一条解析路径。
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const scriptPath = join(import.meta.dir, 'verify-build-target.cjs')
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

/** 最小合法 bundle：发行版字面量 + 更新源常量都齐全。 */
function ossBundle(extra: string): string {
  return `const t = false ? "oss" : "oss";const feed = "https://updates.profer.cn/";${extra}`
}

function runVerify(args: string[]) {
  return spawnSync('node', [scriptPath, ...args], { encoding: 'utf8' })
}

function writeFixture(bundle: string, meta?: unknown): string {
  const root = mkdtempSync(join(tmpdir(), 'profer-verify-build-target-'))
  roots.push(root)
  const bundlePath = join(root, 'main.cjs')
  writeFileSync(bundlePath, bundle)
  if (meta !== undefined) writeFileSync(join(root, 'main.meta.json'), JSON.stringify(meta))
  return bundlePath
}

function metaWith(imports: { path: string; kind: string; external?: boolean }[]): unknown {
  return { outputs: { 'main.cjs': { imports } } }
}

describe('verify-build-target：发行版断言', () => {
  test.each(['@anthropic-ai/claude-agent-sdk', '@profer/agent-provider-claude/runtime'])('拒绝打包遗留的动态导入 %s', name => {
    const result = runVerify(['oss', writeFixture(ossBundle(`import('${name}')`))])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Claude Code')
  })

  test('干净的 oss bundle 通过', () => {
    const result = runVerify(['oss', writeFixture(ossBundle(''))])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('oss bundle verified')
  })

  test('商业版 bundle 混入 oss 字面量时失败', () => {
    const result = runVerify(['commercial', writeFixture(ossBundle(''))])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Commercial build target mismatch')
  })
})

describe('verify-build-target：纯 ESM 顶层 require', () => {
  test('metafile 列出 external require-call 指向纯 ESM 包时失败', () => {
    const bundlePath = writeFixture(
      ossBundle(''),
      metaWith([{ path: '@earendil-works/pi-coding-agent', kind: 'require-call', external: true }]),
    )
    const result = runVerify(['oss', bundlePath])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('@earendil-works/pi-coding-agent')
    expect(result.stderr).toContain('ERR_PACKAGE_PATH_NOT_EXPORTED')
  })

  test('子路径形式的纯 ESM 导出同样被抓到（0.16.27 的检查漏过这类）', () => {
    const bundlePath = writeFixture(
      ossBundle(''),
      metaWith([{ path: '@earendil-works/pi-ai/compat', kind: 'require-call', external: true }]),
    )
    const result = runVerify(['oss', bundlePath])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('@earendil-works/pi-ai/compat')
  })

  test('dynamic-import 不在检查范围（它不会在加载阶段炸）', () => {
    const bundlePath = writeFixture(
      ossBundle(''),
      metaWith([
        { path: '@earendil-works/pi-coding-agent', kind: 'dynamic-import', external: true },
        { path: 'electron', kind: 'require-call', external: true },
      ]),
    )
    expect(runVerify(['oss', bundlePath]).status).toBe(0)
  })

  test('metafile 缺失时退回源码扫描，仍能识别顶层 require', () => {
    const bundlePath = writeFixture(ossBundle('const sdk = require("@earendil-works/pi-coding-agent");'))
    const result = runVerify(['oss', bundlePath])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('bundle 源码扫描')
  })
})

test('按需依赖缺失和旧引擎引用不能被可选 external 规则放行', async () => {
  const { mkdirSync } = await import('node:fs')
  const { dirname } = await import('node:path')
  const path = writeFixture(ossBundle(''), metaWith([{ path: './lazy/pdf.cjs', kind: 'require-call', external: true }]))
  expect(runVerify(['oss', path]).status).not.toBe(0)
  const lazy = join(dirname(path), 'lazy')
  mkdirSync(lazy)
  writeFileSync(join(lazy, 'pdf.cjs'), "module.exports = require('@profer/agent-provider-claude')")
  expect(runVerify(['oss', path]).stderr).toContain('Claude Code')
  writeFileSync(join(lazy, 'pdf.cjs'), 'module.exports = () => 1')
  expect(runVerify(['oss', path]).status).toBe(0)
})

test('单一主入口共享运行时状态，延迟依赖单独出包并受校验', async () => {
  const { readFileSync } = await import('node:fs')
  const root = mkdtempSync(join(tmpdir(), 'desktop-win-entry-'))
  roots.push(root)
  const buildScript = join(import.meta.dir, 'build-desktop-main.cjs')
  const run = spawnSync('node', ['-e', 'require(process.argv[1]).build("oss",process.argv[2])', buildScript, root], { encoding: 'utf8' })
  expect(run.status).toBe(0)
  const meta = JSON.parse(readFileSync(join(root, 'main.meta.json'), 'utf8')) as {
    outputs: Record<string, {inputs: Record<string, unknown>}>
  }
  const keys = (file: string) => Object.keys(Object.entries(meta.outputs).find(([key]) => key.endsWith('/' + file))![1].inputs)
  for (const name of ['core-local-bootstrap', 'windows-startup-env', 'runtime-init']) {
    expect(keys('main.cjs')).toContain(`src/main/lib/${name}.ts`)
  }
  const bundle = join(root, 'main.cjs')
  expect(runVerify(['oss', bundle]).status).toBe(0)
  for (const file of ['pdf', 'office', 'feishu']) expect(keys(`lazy/${file}.cjs`).length).toBeGreaterThan(0)
  rmSync(join(root, 'lazy/office.cjs'))
  expect(runVerify(['oss', bundle]).status).not.toBe(0)
}, 30000)
