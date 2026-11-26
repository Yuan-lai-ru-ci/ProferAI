import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

// 注入路由快照，执行生产 helper；不导入 target service 或初始化用户目录。
const source = readFileSync(new URL('./core-maintenance-scope.ts', import.meta.url), 'utf8')
  .replace(/^import .*\n/gm, '').replace('export function', 'function')
const script = new Bun.Transpiler({ loader: 'ts' }).transformSync(source)
function fixture() {
  const state = { currentId: 'local', generation: 3 }
  const capture = new Function('listCoreTargets', `${script}; return captureCoreMaintenanceScope`)(() => ({ ...state })) as
    (args: unknown[]) => { args: unknown[]; assertCurrent: () => void }
  return { state, capture }
}

test('maintenance scope 格式不合法明确拒绝，而不是降为 legacy 无 scope', () => {
  const f = fixture()
  for (const scope of [null, undefined, {}, 'local', { targetId: 'local' },
    { targetId: 'local', generation: NaN }, { targetId: 'local', generation: Infinity },
    { targetId: 'local', generation: -1 }, { targetId: 'local', generation: 0.5 }]) {
    expect(() => f.capture([{ __proferCoreResourceScope: scope }])).toThrow('scope 无效')
  }
})

test('scope 验证目标和代次，strip 不修改输入业务参数与原数组', () => {
  const f = fixture()
  for (const scope of [{ targetId: 'remote-old', generation: 2 }, { targetId: 'local', generation: 2 }]) {
    expect(() => f.capture(['value', { __proferCoreResourceScope: scope }])).toThrow('Core 已切换')
  }
  const raw = ['value', undefined, { __proferCoreResourceScope: { targetId: 'local', generation: 3 } }]
  const scoped = f.capture(raw)
  expect(scoped.args).toEqual(['value', undefined])
  expect(raw).toHaveLength(3)
  scoped.assertCurrent()
  f.state.generation += 1
  expect(scoped.assertCurrent).toThrow('Core 已切换')
})

test('旧 legacy 无 scope 兼容但也捕获代次，切离再切回不可复活', () => {
  const f = fixture()
  const business = { path: '/fixture' }
  const scoped = f.capture([business])
  expect(scoped.args).toEqual([business])
  expect(scoped.args[0]).toBe(business)
  f.state.generation += 2
  expect(scoped.assertCurrent).toThrow('Core 已切换')
})
