import { expect, test } from 'bun:test'
import { createStore } from 'jotai'
import { coreTargetsAtom, ownsCoreResources, ownsCoreChat } from './core-target-atoms'

test('explicit managed Core ownership survives missing identity/capabilities during startup and disconnect', () => {
  for (const status of ['connected', 'disconnected', 'error'] as const) {
    expect(ownsCoreResources({ currentId: 'local', generation: 1, targets: [{ id: 'local', kind: 'local', name: 'Core', status, executionOwner: 'core' }] })).toBe(true)
  }
  expect(createStore().get(coreTargetsAtom).targets[0]?.executionOwner).toBeUndefined()
  expect(ownsCoreResources({ currentId: 'local', generation: 0, targets: [{ id: 'local', kind: 'local', name: 'legacy', status: 'disconnected', executionOwner: 'legacy' }] })).toBe(false)
})

test('本机直跑的能力标签不会接管资源，远程即使没有能力或连接也不读桌面', () => {
  const local = { currentId: 'local', generation: 1, targets: [{ id: 'local', kind: 'local' as const, name: '本机', status: 'connected' as const, executionOwner: 'legacy' as const, capabilities: ['chat', 'resources.manage'] }] }
  expect(ownsCoreResources(local)).toBe(false)
  expect(ownsCoreChat(local)).toBe(false)
  const offline = { currentId: 'remote', generation: 2, targets: [] }
  expect(ownsCoreResources(offline)).toBe(true)
  expect(ownsCoreChat(offline)).toBe(true)
})
