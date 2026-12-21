import { expect, test } from 'bun:test'

// 必须是独立入口，不能先导入 agent-service 掩盖初始化环。
test('只加载编排器不会反向创建宿主单例', async () => {
  const { AgentOrchestrator } = await import('./agent-orchestrator')
  expect(typeof AgentOrchestrator).toBe('function')
})
