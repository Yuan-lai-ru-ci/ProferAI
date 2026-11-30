import { expect, test } from 'bun:test'
import { attachSshTarget, sshEndpointLabel, type SshTargetPorts } from './ssh-target-binding'

interface FakeState {
  targets: Array<{ id: string; coreId: string; endpoints: Array<{ id: string; label?: string; baseUrl: string }>; selectedEndpointId?: string }>
}

function portsFixture(state: FakeState) {
  const calls: string[] = []
  const ports: SshTargetPorts = {
    list: () => state,
    addTarget: async input => {
      calls.push(`add:${input.label}`)
      state.targets.push({ id: 't-new', coreId: 'core-1', endpoints: [{ id: 'e-new', label: input.label, baseUrl: input.baseUrl }], selectedEndpointId: 'e-new' })
      return { id: 't-new' }
    },
    saveEndpoint: async (targetId, input) => {
      calls.push(`save:${targetId}:${input.endpointId ?? 'new'}`)
      const target = state.targets.find(item => item.id === targetId)!
      if (input.endpointId) {
        const endpoint = target.endpoints.find(item => item.id === input.endpointId)!
        endpoint.baseUrl = input.baseUrl
      } else {
        target.endpoints.push({ id: 'e-added', label: input.label, baseUrl: input.baseUrl })
      }
    },
    selectTarget: async (targetId, options) => { calls.push(`selectTarget:${targetId}:${options?.remember === false ? 'ephemeral' : 'remember'}`) },
    selectEndpoint: async (targetId, endpointId) => {
      calls.push(`selectEndpoint:${targetId}:${endpointId}`)
      state.targets.find(item => item.id === targetId)!.selectedEndpointId = endpointId
    },
    removeEndpoint: async (targetId, endpointId) => {
      calls.push(`removeEndpoint:${targetId}:${endpointId}`)
      const target = state.targets.find(item => item.id === targetId)!
      target.endpoints = target.endpoints.filter(item => item.id !== endpointId)
    },
  }
  return { ports, calls }
}

test('新 Core：新增 target 并按 ssh 标签建线路', async () => {
  const state: FakeState = { targets: [] }
  const { ports, calls } = portsFixture(state)
  const targetId = await attachSshTarget({ id: 'env-1', name: '构建机' }, { coreId: 'core-1', baseUrl: 'http://127.0.0.1:41000', token: 't' }, ports)
  expect(targetId).toBe('t-new')
  expect(calls).toEqual([`add:${sshEndpointLabel('env-1')}`, 'selectTarget:t-new:ephemeral'])
})

test('同一 Core 已存在：原地更新既有 ssh 线路并切换选中', async () => {
  const state: FakeState = { targets: [{ id: 't1', coreId: 'core-1', selectedEndpointId: 'e1', endpoints: [
    { id: 'e1', label: '默认地址', baseUrl: 'https://lan' },
    { id: 'e2', label: sshEndpointLabel('env-1'), baseUrl: 'http://127.0.0.1:39999' },
  ] }] }
  const { ports, calls } = portsFixture(state)
  const targetId = await attachSshTarget({ id: 'env-1', name: '构建机' }, { coreId: 'core-1', baseUrl: 'http://127.0.0.1:41000', token: 't' }, ports)
  expect(targetId).toBe('t1')
  expect(calls).toEqual(['save:t1:e2', 'selectEndpoint:t1:e2', 'selectTarget:t1:ephemeral'])
  expect(state.targets[0]?.endpoints[1]?.baseUrl).toBe('http://127.0.0.1:41000')
})

test('同一 Core 但尚无 ssh 线路：追加新线路并切换选中', async () => {
  const state: FakeState = { targets: [{ id: 't1', coreId: 'core-1', selectedEndpointId: 'e1', endpoints: [
    { id: 'e1', label: '默认地址', baseUrl: 'https://lan' },
  ] }] }
  const { ports, calls } = portsFixture(state)
  await attachSshTarget({ id: 'env-9', name: '构建机' }, { coreId: 'core-1', baseUrl: 'http://127.0.0.1:42000', token: 't' }, ports)
  expect(calls).toEqual(['save:t1:new', 'selectEndpoint:t1:e-added', 'selectTarget:t1:ephemeral'])
})