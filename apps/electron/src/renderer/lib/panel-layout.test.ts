import { describe, expect, test } from 'bun:test'
import {
  CONVERSATION_MIN_WIDTH,
  FILE_PANEL_MIN_WIDTH,
  SIDEBAR_WIDTH,
  GAP_BUFFER,
  HYSTERESIS,
  PANE_SPLIT_GAP,
  computeVisibility,
  equalSplitRightPanelWidth,
  layoutNeed,
  mainAreaNeed,
  initialRightPanelWidth,
  rightPanelWidthBudget,
  type PanelLayoutState,
  type PanelVisibility,
} from './panel-layout'
import { GROUP_SPLIT_GAP } from '@/atoms/tab-group-atoms'

const full: PanelLayoutState = { sidebar: true, filePanel: true, mainPaneCount: 1 }
const fpOnly: PanelLayoutState = { sidebar: false, filePanel: true, mainPaneCount: 1 }
const none: PanelLayoutState = { sidebar: false, filePanel: false, mainPaneCount: 1 }

const hidden: PanelVisibility = { filePanel: false }
const shown: PanelVisibility = { filePanel: true }

describe('layoutNeed 各组合', () => {
  test('given sidebar and file panel open when computing need then returns 1036', () => {
    expect(layoutNeed(full)).toBe(
      CONVERSATION_MIN_WIDTH + SIDEBAR_WIDTH + FILE_PANEL_MIN_WIDTH + GAP_BUFFER,
    )
    expect(layoutNeed(full)).toBe(1036)
  })

  test('given conversation only when computing need then returns 436', () => {
    expect(layoutNeed(none)).toBe(CONVERSATION_MIN_WIDTH + GAP_BUFFER)
    expect(layoutNeed(none)).toBe(436)
  })

  test('given file panel only when computing need then returns 736', () => {
    expect(layoutNeed(fpOnly)).toBe(736)
  })
})

describe('computeVisibility 可见性判定', () => {
  test('given wide window over full layout then file panel visible', () => {
    const vis = computeVisibility(1400, full, shown)
    expect(vis).toEqual({ filePanel: true })
  })

  test('given previously hidden then hysteresis band applies', () => {
    // 从不可见恢复：需 1036+50=1086 才显示
    expect(computeVisibility(1085, full, hidden).filePanel).toBe(false)
    expect(computeVisibility(1086, full, hidden).filePanel).toBe(true)
  })

  test('given narrow window then file panel hidden', () => {
    const vis = computeVisibility(700, full, hidden)
    expect(vis).toEqual({ filePanel: false })
  })

  test('given no file panel intent then file panel stays hidden', () => {
    const vis = computeVisibility(1400, { ...full, filePanel: false }, shown)
    expect(vis.filePanel).toBe(false)
  })

  test('given sidebar expanded then thresholds are raised accordingly', () => {
    // 左侧栏展开（300）时，文件面板从不可见恢复需 436+300+300+50 = 1086
    const vis = computeVisibility(1086, full, hidden)
    expect(vis.filePanel).toBe(true)
    expect(computeVisibility(1085, full, hidden).filePanel).toBe(false)
  })
})

// ===== 主区栏数（组合 tab） =====

describe('mainAreaNeed 按主区栏数计算', () => {
  test('given单栏 then returns CONVERSATION_MIN_WIDTH', () => {
    expect(mainAreaNeed(1)).toBe(CONVERSATION_MIN_WIDTH)
    expect(mainAreaNeed(1)).toBe(420)
  })

  test('given两栏（组合）then adds pane split gap', () => {
    expect(mainAreaNeed(2)).toBe(CONVERSATION_MIN_WIDTH * 2 + PANE_SPLIT_GAP)
    expect(mainAreaNeed(2)).toBe(848)
  })

  test('given 非法栏数 then falls back to at least one pane', () => {
    expect(mainAreaNeed(0)).toBe(CONVERSATION_MIN_WIDTH)
    expect(mainAreaNeed(-3)).toBe(CONVERSATION_MIN_WIDTH)
    expect(mainAreaNeed(1.7)).toBe(CONVERSATION_MIN_WIDTH)
  })

  test('given pane split gap then matches group atoms (防止只改一边)', () => {
    expect(PANE_SPLIT_GAP).toBe(GROUP_SPLIT_GAP)
  })
})

describe('rightPanelWidthBudget 与显隐预算同源', () => {
  test('given 分屏两栏 then 右栏上限为窗口减去两栏最小宽', () => {
    // 1600 − 左栏 300 − 848 − 边距 16 = 436
    expect(rightPanelWidthBudget(1600, 300, 2, 16)).toBe(436)
  })

  test('given 单栏 then 上限多出一栏 + 分栏缝', () => {
    expect(rightPanelWidthBudget(1600, 300, 1, 16)).toBe(864)
    expect(rightPanelWidthBudget(1600, 300, 1, 16) - rightPanelWidthBudget(1600, 300, 2, 16))
      .toBe(CONVERSATION_MIN_WIDTH + PANE_SPLIT_GAP)
  })

  test('given 窗口不足 then 预算可为负，由调用方保底到面板最小宽', () => {
    expect(rightPanelWidthBudget(700, 300, 2, 16)).toBeLessThan(0)
  })
})

describe('equalSplitRightPanelWidth 浏览器自动展示时与对话区等宽', () => {
  test('given 宽窗口单栏 then 右栏取卡片一半且不超过预算', () => {
    // 1600 − 左栏 300 − 卡片留白 12 − 分隔线 1 = 1287；一半四舍五入 644
    expect(equalSplitRightPanelWidth(1600, 300, 1)).toBe(644)
    // 预算上限 1600 − 300 − 420 − 16 = 864，等宽目标在预算内
    expect(equalSplitRightPanelWidth(1600, 300, 1)).toBeLessThan(rightPanelWidthBudget(1600, 300, 1, GAP_BUFFER))
  })

  test('given 组合两栏 then 先保住主区最小宽，右栏只拿到预算上限', () => {
    // 1600 − 300 − 848 − 16 = 436 < 等宽目标 644
    expect(equalSplitRightPanelWidth(1600, 300, 2)).toBe(436)
  })

  test('given 小窗口 then 不低于右栏最小宽', () => {
    // 等宽目标 ≈ 294，但预算只剩 164；两侧都保底到面板最小宽 300
    expect(equalSplitRightPanelWidth(900, 300, 1)).toBe(FILE_PANEL_MIN_WIDTH)
    expect(equalSplitRightPanelWidth(0, 300, 1)).toBe(FILE_PANEL_MIN_WIDTH)
  })

  test('given 绝对上限 then 不超过 1200', () => {
    expect(equalSplitRightPanelWidth(4000, 0, 1)).toBe(1200)
  })
})

describe('组合状态下的宽度预算', () => {
  const groupNoSidebar: PanelLayoutState = { sidebar: false, filePanel: true, mainPaneCount: 2 }
  const groupWithSidebar: PanelLayoutState = { sidebar: true, filePanel: true, mainPaneCount: 2 }

  test('given 组合 + 文件面板 when 1400px then file panel 不再被判「宽度够」', () => {
    // 组合（2 栏）+ 文件面板：848 + 16 + 300 = 1164（已可见时沿用它保持）
    expect(layoutNeed(groupNoSidebar)).toBe(1164)
    expect(computeVisibility(1400, groupNoSidebar, shown).filePanel).toBe(true)
    // 单栏时同一窗口只需 736，两者差异正是被修掉的那个缺陷
    expect(layoutNeed(fpOnly)).toBe(736)
  })

  test('given 组合 + 左栏 + 文件面板 when 1400px then file panel 让位', () => {
    // 848 + 300 + 16 + 300 = 1464 > 1400 → 收起
    expect(layoutNeed(groupWithSidebar)).toBe(1464)
    expect(computeVisibility(1400, groupWithSidebar, shown).filePanel).toBe(false)
    expect(computeVisibility(1464, groupWithSidebar, shown).filePanel).toBe(true)
  })

  test('given 组合 + 左栏 + 文件面板 when 从不可见恢复 then 需叠加滞后带', () => {
    expect(computeVisibility(1463, groupWithSidebar, hidden).filePanel).toBe(false)
    expect(computeVisibility(1514, groupWithSidebar, hidden).filePanel).toBe(true)
  })

  test('given 同一窗口在组合解散后 then 文件面板恢复可见（阈值回落）', () => {
    // 组合时 1400 不够；解散回单栏后 1400 ≥ 1036 → 可见（隐藏态需 +50）
    expect(computeVisibility(1400, groupWithSidebar, hidden).filePanel).toBe(false)
    expect(computeVisibility(1400, full, hidden).filePanel).toBe(true)
  })
})

describe('computeVisibility 滞后带（防抖动）', () => {
  test('given window oscillating around threshold then each switches only once', () => {
    const layout: PanelLayoutState = { sidebar: false, filePanel: true, mainPaneCount: 1 }
    // 从不可见打开，需要 736+50=786
    expect(computeVisibility(785, layout, hidden).filePanel).toBe(false)
    expect(computeVisibility(786, layout, hidden).filePanel).toBe(true)
    // 已可见后缩回，736 以下才收起
    expect(computeVisibility(737, layout, shown).filePanel).toBe(true)
    expect(computeVisibility(735, layout, shown).filePanel).toBe(false)
  })

  test('given hysteresis constant then is 50', () => {
    expect(HYSTERESIS).toBe(50)
  })
})


test('旧版默认宽度和自动写回的最小宽度升级为 520，保留其它自定义宽度', () => {
  expect(initialRightPanelWidth(280)).toBe(520)
  expect(initialRightPanelWidth(300)).toBe(520)
  expect(initialRightPanelWidth(380)).toBe(380)
  expect(initialRightPanelWidth(720)).toBe(720)
})
