import { expect, test } from 'bun:test'
import { createStore, Provider } from 'jotai'
import { renderToStaticMarkup } from 'react-dom/server'
import type { EnvironmentListSnapshot } from '@profer/shared'
import { executionEnvironmentSnapshotAtom } from '@/atoms/execution-environment-atoms'
import { emptyFixture, pairedAndSshOnSshFixture, sshDisconnectedFixture } from '@/atoms/execution-environment-fixtures'
import { ExecutionEnvironmentsSettings } from './ExecutionEnvironmentsSettings'

function render(snapshot: EnvironmentListSnapshot) {
  const store = createStore()
  store.set(executionEnvironmentSnapshotAtom, snapshot)
  return renderToStaticMarkup(<Provider store={store}><ExecutionEnvironmentsSettings /></Provider>)
}

test('空列表仍可回到本机、配对或手动添加设备', () => {
  const html = render(emptyFixture)
  for (const text of ['回到这台电脑', '设备与授权', '配对并使用', '使用地址 + Token', '新建环境']) expect(html).toContain(text)
})
test('设置与侧栏使用同一份选择与状态，列表不展示环境变量值', () => {
  const snapshot = pairedAndSshOnSshFixture
  const html = render({ ...snapshot, environments: snapshot.environments.map(e => ({ ...e, envVars: { KEY: 'secret-value' } })) })
  expect(html.match(/>当前</g)).toHaveLength(1)
  expect(html).toContain('已连接')
  expect(html).not.toContain('secret-value')
})
test('SSH 断线保留当前标记、错误和重试入口', () => {
  const html = render(sshDisconnectedFixture)
  for (const text of ['当前', '连接失败', '远端转发端口不可用', '重试连接', '回到这台电脑']) expect(html).toContain(text)
})
