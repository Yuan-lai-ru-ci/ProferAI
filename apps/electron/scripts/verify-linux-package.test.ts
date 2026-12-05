import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { assertElfX64, verifyLinuxPackageStructure, verifyLinuxPackage } from './verify-linux-package.cjs'

const roots: string[] = []
const executableFiles = new Set<string>()
// NTFS 不提供 POSIX 执行位；只替换权限来源，ELF、目录遍历和链接仍走真实文件系统。
function verifyFixture(root: string) {
  if (process.platform !== 'win32') return verifyLinuxPackageStructure(root)
  return verifyLinuxPackageStructure(root, (file: string) => {
    if (!executableFiles.has(file)) throw new Error(`缺少执行权限: ${file}`)
  })
}
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'profer-linux-fixture-'))
  roots.push(root)
  const elf = Buffer.alloc(64)
  elf.write('7f454c46', 0, 'hex')
  elf[4] = 2
  elf[5] = 1
  elf.writeUInt16LE(62, 18)
  const put = (name: string, binary = false) => {
    const file = join(root, name)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, binary ? elf : 'fixture-not-a-real-package')
    chmodSync(file, binary ? 0o755 : 0o644)
    if (binary) executableFiles.add(file)
    return file
  }
  put('profer', true)
  put('resources/bin/profer', true)
  put('resources/bin/profer-core', true)
  put('resources/bin/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude', true)
  put('resources/app.asar.unpacked/node_modules/@napi-rs/test/addon.node', true)
  put('resources/app.asar.unpacked/dist/session-persistence-worker.cjs')
  put('resources/app.asar')
  return { root, put }
}
afterEach(() => { executableFiles.clear(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

describe('Linux 包闭包结构 fixture（不执行伪造产物）', () => {
  test('Given 完整 x64 fixture Then 结构检查通过', () => {
    expect(verifyFixture(fixture().root).nativeFileCount).toBe(1)
  })
  test.each(['profer', 'resources/bin/profer', 'resources/bin/profer-core', 'resources/bin/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude', 'resources/app.asar', 'resources/app.asar.unpacked/dist/session-persistence-worker.cjs'])(
    'Given 缺少 %s Then 拒绝', (name) => {
      const { root } = fixture()
      rmSync(join(root, name))
      expect(() => verifyFixture(root)).toThrow()
    },
  )
  test('Given Electron 侧重复打包 Claude 平台二进制 Then 拒绝', () => {
    const { root, put } = fixture()
    put('resources/app.asar.unpacked/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude', true)
    expect(() => verifyFixture(root)).toThrow('重复的 Claude')
  })
  test('Given CLI 无执行权限 Then 拒绝', () => {
    const { root } = fixture()
    executableFiles.delete(join(root, 'resources/bin/profer'))
    chmodSync(join(root, 'resources/bin/profer'), 0o644)
    expect(() => verifyFixture(root)).toThrow('执行权限')
  })
  test('Given 非 ELF 或 arm64 native Then 拒绝', () => {
    const { root, put } = fixture()
    expect(() => assertElfX64(put('wrong', false))).toThrow('ELF x64')
    const file = join(root, 'resources/app.asar.unpacked/node_modules/@napi-rs/test/addon.node')
    const bytes = readFileSync(file)
    bytes.writeUInt16LE(183, 18)
    writeFileSync(file, bytes)
    expect(() => verifyFixture(root)).toThrow('ELF x64')
  })
  test('Given 缺少 Pi native 或依赖逃逸 Then 拒绝', () => {
    const { root } = fixture()
    rmSync(join(root, 'resources/app.asar.unpacked/node_modules/@napi-rs'), { recursive: true })
    expect(() => verifyFixture(root)).toThrow('Pi native')
    symlinkSync(tmpdir(), join(root, 'resources/bin/node_modules/escape'), 'junction')
    expect(() => verifyFixture(root)).toThrow('依赖逃逸')
  })
  test('Given pi-tui 多平台 prebuilds Then 只把 linux-x64 计入目标证据', () => {
    const { root, put } = fixture()
    rmSync(join(root, 'resources/app.asar.unpacked/node_modules/@napi-rs'), { recursive: true })
    const native = 'resources/app.asar.unpacked/node_modules/@earendil-works/pi-tui/native'
    for (const target of ['darwin/prebuilds/darwin-arm64', 'darwin/prebuilds/darwin-x64', 'win32/prebuilds/win32-x64', 'linux/prebuilds/linux-arm64']) {
      put(`${native}/${target}/platform.node`)
    }
    expect(() => verifyFixture(root)).toThrow('Pi native')
    const target = put(`${native}/linux/prebuilds/linux-x64/platform.node`, true)
    expect(verifyFixture(root).nativeFileCount).toBe(1)
    const bytes = readFileSync(target)
    bytes.writeUInt16LE(183, 18)
    writeFileSync(target, bytes)
    expect(() => verifyFixture(root)).toThrow('ELF x64')
  })
  test('Given 非目标 prebuild 内链接逃逸 Then 仍拒绝', () => {
    const { root, put } = fixture()
    const target = put('resources/app.asar.unpacked/node_modules/@earendil-works/pi-tui/native/darwin/prebuilds/darwin-arm64/platform.node')
    rmSync(target)
    symlinkSync(tmpdir(), target, 'junction')
    expect(() => verifyFixture(root)).toThrow('依赖逃逸')
  })
  test('Given 非 linux-x64 宿主 Then 不运行真实产物验证', () => {
    if (process.platform !== 'linux' || process.arch !== 'x64') expect(() => verifyLinuxPackage('/missing')).toThrow('linux-x64')
  })
  test('Given builder Linux 配置 Then 两种 x64 格式、可执行名及商业命名固定', () => {
    const base = readFileSync(join(import.meta.dir, '../electron-builder.yml'), 'utf8').replace(/\r\n/g, '\n').split('\nlinux:\n')[1]!.split('\nwin:')[0]!
    const builder = readFileSync(join(import.meta.dir, '../electron-builder.yml'), 'utf8')
    expect(base).toContain('executableName: profer')
    expect(base).toContain('category: Development')
    expect(base).toContain('maintainer: Profer Team <ybwwsnbb@126.com>')
    expect(JSON.parse(readFileSync(join(import.meta.dir, '../package.json'), 'utf8')).homepage).toBe('https://profer.cn')
    expect(base).toContain('target: AppImage\n      arch: [x64]')
    expect(base).toContain('target: deb\n      arch: [x64]')
    expect(builder).toContain('!node_modules/@anthropic-ai/claude-agent-sdk-darwin-*/**')
    expect(builder).toContain('!node_modules/@anthropic-ai/claude-agent-sdk-win32-*/**')
    expect(builder).toContain('!node_modules/@anthropic-ai/claude-agent-sdk-linux-*/**')
    const commercial = readFileSync(join(import.meta.dir, '../electron-builder.commercial.yml'), 'utf8').replace(/\r\n/g, '\n')
    expect(commercial).toContain('linux:\n  artifactName: Profer-Commercial-${version}-linux-${arch}.${ext}')
  })
})
