import { describe, expect, test } from 'bun:test'
import { resolveHostBinding } from './host-availability'

/** 门禁是"结构性不给工具"的唯一依据，误判会直接让预览能力凭空消失或凭空出现。 */
describe('resolveHostBinding', () => {
  const session = (id: string, parentSessionId?: string) => (parentSessionId ? { id, parentSessionId } : { id })

  test('会话自身有在线绑定 → 返回该连接', () => {
    const bindings = new Map([['s1', 'c1']])
    expect(resolveHostBinding(session('s1'), id => bindings.get(id), () => true)).toBe('c1')
  })

  test('自带绑定优先于父会话（子会话被单独绑定到另一个壳）', () => {
    const bindings = new Map([['child', 'c2'], ['parent', 'c1']])
    expect(resolveHostBinding(session('child', 'parent'), id => bindings.get(id), () => true)).toBe('c2')
  })

  test('子会话无自带绑定 → 回落到父会话（委派会话借用父会话的壳）', () => {
    const bindings = new Map([['parent', 'c1']])
    expect(resolveHostBinding(session('child', 'parent'), id => bindings.get(id), () => true)).toBe('c1')
  })

  test('绑定已断连 → 视为无宿主（断连不回落本机执行）', () => {
    const bindings = new Map([['s1', 'c1']])
    expect(resolveHostBinding(session('s1'), id => bindings.get(id), () => false)).toBeUndefined()
  })

  test('完全没有绑定 → 无宿主（CLI / automation / 飞书 的默认情形）', () => {
    expect(resolveHostBinding(session('s1'), () => undefined, () => true)).toBeUndefined()
    expect(resolveHostBinding(session('child', 'parent'), () => undefined, () => true)).toBeUndefined()
  })
})
