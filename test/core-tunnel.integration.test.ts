import { test } from 'bun:test'
import { runNodeScenario } from './run-node-scenario'

test('真实TCP隧道保留TLS身份完成邀请配对、HTTP/WS及重连，错pin不消费', () => runNodeScenario(new URL('./core-tunnel.cases.mts', import.meta.url)), 35_000)
