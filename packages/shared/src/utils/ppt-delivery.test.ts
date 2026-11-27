import { expect, test } from 'bun:test'
import { evaluatePptCapability } from './ppt-capability'
import { auditPptDelivery, planPptVisuals } from './ppt-delivery'

test('PPT 能力门禁只对明确意图开启', () => {
  expect(evaluatePptCapability({ userMessage: '帮我做一份产品汇报 PPT', active: false, hasActiveDeckProject: false }))
    .toMatchObject({ decision: 'activate', active: true })
  expect(evaluatePptCapability({ userMessage: '随便聊聊', active: true, hasActiveDeckProject: true }))
    .toMatchObject({ decision: 'stay_active', active: true })
  expect(evaluatePptCapability({ userMessage: '关闭 PPT 模式', active: true, hasActiveDeckProject: true }))
    .toMatchObject({ decision: 'deactivate', active: false })
  expect(evaluatePptCapability({ userMessage: '今天天气不错', active: false, hasActiveDeckProject: true }))
    .toMatchObject({ decision: 'inactive', active: false })
})

test('视觉计划按用途为主视觉分类', () => {
  const plan = planPptVisuals('年度复盘', [
    { title: '营收增长趋势' }, { title: '交付流程架构' }, { title: '客户案例' }, { title: '结论' },
  ])
  expect(plan.slides.map(slide => slide.heroVisual)).toEqual(['chart', 'diagram', 'real_image', 'data_typography'])
  expect(plan.slides[0]).toMatchObject({ slideNumber: 1 })
  expect(plan.slides[2]!.materialQuery).toContain('客户案例')
  expect(plan.slides[3]!.fallbackReason).toBeString()
})

function source(slides: Record<string, string>, extra: string[] = []) {
  return { filePath: '/tmp/deck.pptx', entryNames: [...Object.keys(slides), ...extra], readText: (name: string) => slides[name] ?? '' }
}

test('审计：有真实图片与原生图表的 PPT 不要求修订', () => {
  const audit = auditPptDelivery(source({ 'ppt/slides/slide1.xml': '<a:blip/><a:t>增长</a:t><c:chart/>' },
    ['ppt/media/a.png', 'ppt/charts/chart1.xml']))
  expect(audit).toMatchObject({ slideCount: 1, mediaCount: 1, chartCount: 1, needsRevision: false, reasons: [] })
  expect(audit.slides[0]).toMatchObject({ imageCount: 1, chartCount: 1 })
})

test('审计：纯形状模板、计划缺失与页数不一致都要修订', () => {
  const audit = auditPptDelivery(source({ 'ppt/slides/slide1.xml': '<p:sp/><a:t>一</a:t><a:t>二</a:t><a:t>三</a:t><a:t>四</a:t><a:t>五</a:t>' }), {
    deckIntent: 'x',
    slides: [1, 2].map(slideNumber => ({ slideNumber, slidePurpose: '客户案例', heroVisual: 'real_image' as const })),
  })
  expect(audit.needsRevision).toBe(true)
  const reasons = audit.reasons.join('|')
  expect(reasons).toContain('模板化形状输出')
  expect(reasons).toContain('视觉计划页数与实际 PPT 页数不一致')
  expect(reasons).toContain('视觉计划要求真实图片')
  expect(audit.slides[0]!.issues.length).toBeGreaterThan(0)
})

test('审计：空 PPT 直接给出无幻灯片原因', () => {
  const audit = auditPptDelivery(source({}))
  expect(audit).toMatchObject({ slideCount: 0, needsRevision: true })
  expect(audit.reasons).toContain('PPTX 中没有可审计的幻灯片')
})
