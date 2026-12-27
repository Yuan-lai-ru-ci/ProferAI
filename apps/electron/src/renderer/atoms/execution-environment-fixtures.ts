/**
 * D 包测试夹具：与 A 约定的 EnvironmentListSnapshot 对齐（四份状态）。
 * 仅用于测试；生产代码不导入此文件。
 */
import type { EnvironmentListSnapshot, ProferEnvironment } from '@profer/shared'

export const localEnvironment: ProferEnvironment = {
  id: 'env-local',
  name: '这台电脑',
  kind: 'local',
  targetId: 'local',
  folders: [],
  envVars: {},
  lifecycle: 'app',
  createdAt: 1,
  updatedAt: 1,
}

export const pairedEnvironment: ProferEnvironment = {
  id: 'env-paired',
  name: '公司工作站',
  kind: 'paired',
  targetId: 'target-paired',
  folders: ['/home/me/projects'],
  envVars: {},
  lifecycle: 'detached',
  createdAt: 2,
  updatedAt: 2,
}

export const sshEnvironment: ProferEnvironment = {
  id: 'env-wsl',
  name: 'Windows 开发机（WSL）',
  kind: 'ssh',
  sshHost: 'windows-wsl',
  folders: [],
  envVars: {},
  lifecycle: 'detached',
  createdAt: 3,
  updatedAt: 3,
}

/** ① 只有本机：首次启动（尚未迁移过远端环境）。 */
export const onlyLocalFixture: EnvironmentListSnapshot = {
  environments: [localEnvironment],
  currentId: localEnvironment.id,
  revision: 1,
  states: { [localEnvironment.id]: { status: 'connected' } },
}

/** ② 已配对 + SSH，当前选择 SSH 且已连接。 */
export const pairedAndSshOnSshFixture: EnvironmentListSnapshot = {
  environments: [localEnvironment, pairedEnvironment, sshEnvironment],
  currentId: sshEnvironment.id,
  revision: 2,
  states: {
    [localEnvironment.id]: { status: 'connected' },
    [pairedEnvironment.id]: { status: 'connected' },
    [sshEnvironment.id]: { status: 'connected' },
  },
}

/** ③ 当前 SSH 断线且最近一次重试失败（带可展示原因，不含线路细节）。 */
export const sshDisconnectedFixture: EnvironmentListSnapshot = {
  environments: [localEnvironment, pairedEnvironment, sshEnvironment],
  currentId: sshEnvironment.id,
  revision: 5,
  states: {
    [localEnvironment.id]: { status: 'connected' },
    [pairedEnvironment.id]: { status: 'disconnected' },
    [sshEnvironment.id]: { status: 'error', error: 'SSH 连接未完成：远端转发端口不可用' },
  },
}

/** ④ 删光环境：没有当前环境，仍需能显式回到本机。 */
export const emptyFixture: EnvironmentListSnapshot = {
  environments: [],
  revision: 9,
  states: {},
}
