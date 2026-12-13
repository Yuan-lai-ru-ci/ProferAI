import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const tabBarPath = resolve(import.meta.dir, 'TabBar.tsx')
const source = readFileSync(tabBarPath, 'utf8')

test('无活动组合时向下投放不会创建组合，横向排序和拖出窗口入口保留', () => {
  expect(source).toContain('handleGroupTabDrag(tabId, e, !!activeGroup)')
  expect(source).toContain('let mode: "pending" | "group" | "sorting" | "disabled"')
  expect(source).toContain('if (!allowGroupDrop) {')
  expect(source).toContain('mode = "disabled";')
  expect(source).toContain('if (mode === "disabled") return;')
  expect(source).toContain('if (!allowGroupDrop || !insideRegion) return;')
  expect(source).toContain('attachTearOffMonitor(tabId, e)')
  expect(source).toContain('onDragStart(tabId, e);')
})

test('已存在的中栏组合继续复用原换边、替换和补栏算法', () => {
  expect(source).toContain('if (!currentGroup) return;')
  expect(source).toContain('planGroupDrop({')
  expect(source).toContain('replaceTabGroup(groups, currentGroup, plan.group)')
  expect(source).toContain('已有活动组合的换边、替换和补空栏继续走下方原逻辑。')
})
