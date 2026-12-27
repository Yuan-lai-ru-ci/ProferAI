import { expect, test } from 'bun:test'
import { attachSshTarget, sshEndpointLabel, type SshTargetPorts } from './ssh-target-binding'

interface FakeState {
  currentId?: string
  targets: Array<{ id: string; coreId: string; endpoints: Array<{ id: string; label?: string; baseUrl: string }>; selectedEndpointId?: string }>
}

function portsFixture(state: FakeState, behavior: { failSelectTarget?: (targetId: string) => boolean } = {}) {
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
    selectTarget: async (targetId, options) => {
      calls.push(`selectTarget:${targetId}:${options?.remember === false ? 'ephemeral' : 'remember'}`)
      if (behavior.failSelectTarget?.(targetId)) throw new Error('连接失败')
      state.currentId = targetId
    },
    selectEndpoint: async (targetId, endpointId) => {
      calls.push(`selectEndpoint:${targetId}:${endpointId}`)
      state.targets.find(item => item.id === targetId)!.selectedEndpointId = endpointId
    },
    removeEndpoint: async (targetId, endpointId) => {
      calls.push(`removeEndpoint:${targetId}:${endpointId}`)
      const target = state.targets.find(item => item.id === targetId)!
      target.endpoints = target.endpoints.filter(item => item.id !== endpointId)
    },
    removeTarget: async targetId => {
      calls.push(`removeTarget:${targetId}`)
      state.targets = state.targets.filter(item => item.id !== targetId)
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

// --- B 包新增：绑定失败回滚、同机已有配对线路、local 排除 ---

test('新线路绑定失败：恢复原线路、撤掉新加 ssh 线路并切回原目标，最后拒绝', async () => {
  const state: FakeState = {
    currentId: 'local',
    targets: [{ id: 't1', coreId: 'core-1', selectedEndpointId: 'e-lan', endpoints: [
      { id: 'e-lan', label: '局域网', baseUrl: 'https://lan' },
    ] }],
  }
  const { ports, calls } = portsFixture(state, { failSelectTarget: targetId => targetId === 't1' })
  await expect(attachSshTarget({ id: 'env-2', name: '构建机' }, { coreId: 'core-1', baseUrl: 'http://127.0.0.1:42000', token: 't' }, ports))
    .rejects.toThrow('连接失败')
  expect(state.targets[0]?.endpoints.map(e => e.label)).toEqual(['局域网'])
  expect(state.targets[0]?.selectedEndpointId).toBe('e-lan')
  expect(state.currentId).toBe('local')
  expect(calls).toEqual([
    'save:t1:new', 'selectEndpoint:t1:e-added', 'selectTarget:t1:ephemeral',
    'selectEndpoint:t1:e-lan', 'removeEndpoint:t1:e-added', 'selectTarget:local:ephemeral',
  ])
})

test('既有 ssh 线路更新失败：只恢复原选中线路，不删除既有线路', async () => {
  const state: FakeState = {
    currentId: 't1',
    targets: [{ id: 't1', coreId: 'core-1', selectedEndpointId: 'e-lan', endpoints: [
      { id: 'e-lan', label: '局域网', baseUrl: 'https://lan' },
      { id: 'e2', label: sshEndpointLabel('env-1'), baseUrl: 'http://127.0.0.1:39999' },
    ] }],
  }
  const { ports, calls } = portsFixture(state, { failSelectTarget: targetId => targetId === 't1' })
  await expect(attachSshTarget({ id: 'env-1', name: '构建机' }, { coreId: 'core-1', baseUrl: 'http://127.0.0.1:41000', token: 't' }, ports))
    .rejects.toThrow('连接失败')
  expect(state.targets[0]?.endpoints.map(e => e.id)).toEqual(['e-lan', 'e2'])
  expect(state.targets[0]?.selectedEndpointId).toBe('e-lan')
  expect(calls).toEqual([
    'save:t1:e2', 'selectEndpoint:t1:e2', 'selectTarget:t1:ephemeral',
    'selectEndpoint:t1:e-lan',
  ])
})

test('新 target 切换失败：撤销本次新增的临时 target', async () => {
  const state: FakeState = { currentId: 'local', targets: [] }
  const { ports, calls } = portsFixture(state, { failSelectTarget: targetId => targetId === 't-new' })
  await expect(attachSshTarget({ id: 'env-1', name: '构建机' }, { coreId: 'core-1', baseUrl: 'http://127.0.0.1:41000', token: 't' }, ports))
    .rejects.toThrow('连接失败')
  expect(state.targets).toEqual([])
  expect(calls).toEqual([`add:${sshEndpointLabel('env-1')}`, 'selectTarget:t-new:ephemeral', 'removeTarget:t-new'])
})

test('同机已有配对线路：SSH 绑定不传 identityPin，保留原配对信任与线路', async () => {
  const state: FakeState = { currentId: 'local', targets: [
    { id: 't-paired', coreId: 'core-1', selectedEndpointId: 'e-pin', endpoints: [
      { id: 'e-pin', label: '局域网', baseUrl: 'https://lan' },
    ] },
  ] }
  const seen: Array<Record<string, unknown>> = []
  const { ports } = portsFixture(state)
  const originalSave = ports.saveEndpoint
  ports.saveEndpoint = async (targetId, input) => { seen.push({ ...input }); return originalSave(targetId, input) }
  const targetId = await attachSshTarget({ id: 'env-ssh', name: '构建机' }, { coreId: 'core-1', baseUrl: 'http://127.0.0.1:41000', token: 't' }, ports)
  expect(targetId).toBe('t-paired')
  expect(seen).toHaveLength(1)
  // 新 SSH 线路是 owner 直连：不继承配对 pin/bindingId，原配对线路仍在。
  expect(seen[0]?.plainOwnerEndpoint).toBe(true)
  expect('identityPin' in (seen[0] ?? {})).toBe(false)
  expect(state.targets[0]?.endpoints.map(e => e.id)).toEqual(['e-pin', 'e-added'])
  // 只选中新 SSH 线路，不写 preferred（remember:false）。
  expect(state.targets[0]?.selectedEndpointId).toBe('e-added')
  expect(state.currentId).toBe('t-paired')
})

test('coreId 与本机相同的 target 不当作既有远端匹配', async () => {
  const state: FakeState = { currentId: 'local', targets: [
    { id: 'local', coreId: 'core-1', selectedEndpointId: 'e-local', endpoints: [{ id: 'e-local', label: '默认地址', baseUrl: 'http://127.0.0.1:1' }] },
  ] }
  const { ports, calls } = portsFixture(state)
  await attachSshTarget({ id: 'env-1', name: '构建机' }, { coreId: 'core-1', baseUrl: 'http://127.0.0.1:41000', token: 't' }, ports)
  expect(calls[0]).toBe(`add:${sshEndpointLabel('env-1')}`)
  expect(state.targets.some(target => target.id === 't-new')).toBe(true)
})
