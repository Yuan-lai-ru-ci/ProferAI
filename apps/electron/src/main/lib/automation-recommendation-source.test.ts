import { expect, test } from 'bun:test'
import type { Automation } from '@profer/shared'
import { collectRecommendationAutomations } from './automation-recommendation-source'

const task = { id: 'automation-a', name: 'A' } as Automation

test('Core 接管时推荐刷新读取 Core 任务，不触碰桌面旧账本', async () => {
  const collected = await collectRecommendationAutomations({
    route: async () => ({ result: [task] }),
    legacy: () => { throw new Error('桌面旧账本已冻结，不应读取') },
  })
  expect(collected).toEqual([task])
})

test('旧桌面链仅在 route 返回 null 时读桌面账本', async () => {
  const collected = await collectRecommendationAutomations({
    route: async () => null,
    legacy: () => [task],
  })
  expect(collected).toEqual([task])
})

test('Core 返回非数组列表时明确失败，不静默刷新空推荐', async () => {
  await expect(collectRecommendationAutomations({
    route: async () => ({ result: { invalid: true } }),
    legacy: () => [],
  })).rejects.toThrow('Automation列表响应无效')
})