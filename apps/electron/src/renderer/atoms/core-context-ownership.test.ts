import { expect, test } from 'bun:test'
import { createStore } from 'jotai'
import { coreTargetsAtom, ownsCoreResources } from './core-target-atoms'

test('explicit managed Core ownership survives missing identity/capabilities during startup and disconnect', () => {
  for (const status of ['connected', 'disconnected', 'error'] as const) {
    expect(ownsCoreResources({ currentId: 'local', generation: 1, targets: [{ id: 'local', kind: 'local', name: 'Core', status, executionOwner: 'core' }] })).toBe(true)
  }
  expect(createStore().get(coreTargetsAtom).targets[0]?.executionOwner).toBeUndefined()
  expect(ownsCoreResources({ currentId: 'local', generation: 0, targets: [{ id: 'local', kind: 'local', name: 'legacy', status: 'disconnected', executionOwner: 'legacy' }] })).toBe(false)
})
