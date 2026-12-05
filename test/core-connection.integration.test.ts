import { test } from 'bun:test'
import { runNodeScenario } from './run-node-scenario'

test('一次性邀请到双客户端真实 TLS/WS、任务断线恢复、附件、撤销和监听重开的完整路径', () => runNodeScenario(new URL('./core-connection.cases.mts', import.meta.url)), 35_000)
