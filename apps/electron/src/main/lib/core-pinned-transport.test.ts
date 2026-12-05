import { test } from 'bun:test'
import { runNodeScenario } from '../../../../../test/run-node-scenario'

test('Electron Node 客户端验证 HTTPS 与 WSS 的配对身份', () => {
  runNodeScenario(new URL('./core-pinned-transport.cases.mts', import.meta.url))
}, 30_000)
