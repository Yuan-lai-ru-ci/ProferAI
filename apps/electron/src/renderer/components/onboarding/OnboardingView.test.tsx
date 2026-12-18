import * as React from 'react'
import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { Provider, createStore } from 'jotai'
import { themeModeAtom } from '@/atoms/theme'
import { OnboardingView } from './OnboardingView'
import { samples, sampleInstruction } from './refraction/samples'
import { ResultGlass, Stationery } from './refraction/materials'

function renderWelcome(mode: 'light' | 'dark', replay = false) {
  const store = createStore()
  store.set(themeModeAtom, mode)
  return renderToStaticMarkup(
    <Provider store={store}>
      <OnboardingView onComplete={() => { throw new Error('渲染不应完成引导') }} persistCompletion={!replay} />
    </Provider>,
  )
}

describe('首次引导 · 折光', () => {
  test('首次显示随应用明暗，主操作和所有示例在首屏，不要求先做配置', () => {
    for (const mode of ['light', 'dark'] as const) {
      const html = renderWelcome(mode)
      expect(html).toContain(`data-theme="${mode}"`)
      expect(html).toContain('直接开始')
      expect(html).toContain('看看能做什么')
      expect(html).toContain('导入配置')
      expect(html).toContain('示例原文')
      expect(html).toContain('会议待办')
      expect(html.match(/role="checkbox"/g)).toHaveLength(3)
      expect(html.match(/role="radio"/g)).toHaveLength(4)
      expect(html).not.toContain('<iframe')
      // 卡片装饰层已预渲染；分段透镜恢复原版 WebGL 画布，不再用轻量替身。
      expect(html.match(/<canvas/g)).toHaveLength(1)
      expect(html).toContain('class="baked-glass"')
    }
  })

  test('每种主题和示例只取对应的三张装饰层，文字和控件仍由页面渲染', () => {
    for (const theme of ['light', 'dark']) {
      for (const sample of samples) {
        const props = { sample, dark: theme === 'dark' }
        const html = renderToStaticMarkup(<><Stationery {...props} /><ResultGlass {...props} /></>)
        for (const layer of ['paper', 'sleeve', 'glass']) {
          expect(html).toContain(`${theme}_${sample.value}_${layer}.webp`)
        }
        expect(html.match(/alt=""/g)).toHaveLength(3)
        expect(html).not.toContain(sample.title)
      }
    }
  })

  test('设置中重播时提供返回入口，不把示例写进当前会话', () => {
    const html = renderWelcome('dark', true)
    expect(html).toContain('结束重播')
    expect(html).toContain('会议记录')
  })

  test('示例草稿只包含纸张上给出的要求和材料，提醒不拼接空标题', () => {
    const [meeting, mail, report, reminder] = samples
    expect(sampleInstruction(meeting)).toBe('列出待办、负责人和截止日期。\n\n会议记录：\n林岚：首批样品我来确认，周三给结果。\n李可：那我周四更新产品文案。\n陈远：好，周五我来发布新版页面。')
    expect(sampleInstruction(mail)).toContain('原定周三寄出，得改到周五。')
    expect(sampleInstruction(report)).toContain('下周打算收集首轮试用反馈。')
    expect(sampleInstruction(reminder)).toBe('每周五下午四点，提醒我写周报。')
  })
})
