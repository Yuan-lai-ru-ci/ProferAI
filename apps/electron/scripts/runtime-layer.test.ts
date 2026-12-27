import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, statSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
const { layerKey, layerStore } = require('./runtime-layer.cjs')

test('依赖层区分宿主 ABI、外部依赖和 Core/Electron 目标', () => {
  const repo = resolve(import.meta.dir, '../../..')
  const key = (kind: string, dep: string, abi: number) => layerKey(repo, kind, [dep], ['win32', 'x64', abi])
  const expected = key('core', 'zod', 1)
  expect(key('core', 'zod', 1)).toBe(expected)
  expect(key('electron', 'zod', 1)).not.toBe(expected)
  expect(key('core', 'xyz', 1)).not.toBe(expected)
  expect(key('core', 'zod', 2)).not.toBe(expected)
})

test('依赖归档恢复为可写独立副本；损坏、脏目录和键不符不复用', () => {
  const root = mkdtempSync(join(tmpdir(), 'profer-deps-test-'))
  try {
    const store = layerStore(root, 'test', 'tar')
    const src = join(root, 'src'), out = join(root, 'node_modules')
    mkdirSync(src); mkdirSync(out)
    writeFileSync(join(src, 'module.js'), 'original')
    const result = { packages: ['pkg'], optional: [] }
    expect(store.restore(out)).toBeNull()
    store.save(src, result)
    expect(store.restore(out)).toEqual(result)
    expect(readFileSync(join(out, 'module.js'), 'utf8')).toBe('original')
    writeFileSync(join(out, 'module.js'), 'updated')
    expect(readFileSync(join(src, 'module.js'), 'utf8')).toBe('original')
    expect(() => store.restore(out)).toThrow('空暂存')
    rmSync(join(out, 'module.js'))
    const receipt = join(root, 'test', 'receipt.json')
    const raw = readFileSync(receipt, 'utf8')
    writeFileSync(receipt, raw.replace('test', 'wrong'))
    expect(() => store.restore(out)).toThrow('摘要')
    writeFileSync(receipt, raw)
    writeFileSync(join(root, 'test', 'deps.tar'), 'bad')
    expect(() => store.restore(out)).toThrow('摘要')
    store.save(src, result)
    expect(store.restore(out)).toEqual(result)
  } finally { rmSync(root, { recursive: true, force: true }) }
})


test('依赖层超限淘汰旧键，跳过单个超大包，不动其他目录或正在写入的归档', () => {
  const root = mkdtempSync(join(tmpdir(), 'runtime-layer-limit-'))
  try {
    const [first, second, third] = ['1', '2', '3'].map(x => x.repeat(64))
    const src = join(root, 'fixture')
    mkdirSync(src)
    mkdirSync(join(root, '.new-other'))
    writeFileSync(join(src, 'a.js'), 'example')
    layerStore(root, first, 'tar').save(src, {})
    const limit = statSync(join(root, first!, 'deps.tar')).size
    layerStore(root, second, 'tar', limit).save(src, {})
    layerStore(root, third, 'tar', 1).save(src, {})
    expect(existsSync(join(root, first!))).toBe(false)
    expect(existsSync(join(root, second!, 'deps.tar'))).toBe(true)
    expect(existsSync(join(root, third!))).toBe(false)
    expect(existsSync(join(root, '.new-other'))).toBe(true)
    expect(existsSync(join(src, 'a.js'))).toBe(true)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
