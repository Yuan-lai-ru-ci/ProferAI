import { describe, expect, test } from 'bun:test'
import * as React from 'react'
import type { SDKContentBlock } from '@profer/shared'
import { ProcessBlockGroup, countCompletedProcessSteps, buildProcessGroupSummary, buildProcessGroupToolNames } from './ProcessBlockGroup'
import { StreamingActivityStatus } from '../ai-elements/streaming-activity'
import { buildAssistantTurnRenderItems } from './render-block-derivation'
import { applyRenderWindow } from './render-window'

const tool = (id: string, name = 'Read'): SDKContentBlock => ({ type: 'tool_use', id, name, input: {} })
const text = (value: string): SDKContentBlock => ({ type: 'text', text: value })
const thinking = (value: string): SDKContentBlock => ({ type: 'thinking', thinking: value })

function renderWithHookDispatcher<T>(render: () => T): T {
  const internals = (React as unknown as {
    __SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED: {
      ReactCurrentDispatcher: { current: unknown }
    }
  }).__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED
  const slots: unknown[] = []
  let cursor = 0
  const dispatcher = {
    useState<State>(initial: State): [State, (action: State | ((previous: State) => State)) => void] {
      const index = cursor++
      if (!(index in slots)) slots[index] = initial
      return [slots[index] as State, (action) => {
        slots[index] = typeof action === 'function'
          ? (action as (previous: State) => State)(slots[index] as State)
          : action
      }]
    },
    useRef<Value>(initial: Value): { current: Value } {
      const index = cursor++
      if (!(index in slots)) slots[index] = { current: initial }
      return slots[index] as { current: Value }
    },
    useMemo<Value>(create: () => Value): Value { return create() },
    useEffect() {},
  }
  const previous = internals.ReactCurrentDispatcher.current
  internals.ReactCurrentDispatcher.current = dispatcher
  try {
    return render()
  } finally {
    internals.ReactCurrentDispatcher.current = previous
  }
}

describe('过程组摘要统计', () => {
  test('运行状态的已完成步数与完整折叠摘要一致，不受 20 段渲染窗口影响', () => {
    const allProcessBlocks: SDKContentBlock[] = [
      ...Array.from({ length: 88 }, (_, index) => tool(`tool-${index}`)),
      ...Array.from({ length: 58 }, (_, index) => thinking(`分析${index}`)),
    ]
    const renderItems = buildAssistantTurnRenderItems(allProcessBlocks)
    const window = applyRenderWindow(renderItems)
    const visibleProcessBlocks = window.items.flatMap(item =>
      item.type === 'process-group' ? item.items.map(entry => entry.block) : [],
    )

    expect(buildProcessGroupSummary(allProcessBlocks)).toBe('执行过程：88 次工具调用，58 段思考')
    expect(window.foldedProcessItems).toHaveLength(126)
    expect(visibleProcessBlocks).toHaveLength(20)
    // 摘要总计 146 步；当前末段思考仍在进行中，完整轮状态应显示已完成 145 步，
    // 不能只按窗口内 20 段显示 19 步。
    expect(countCompletedProcessSteps(visibleProcessBlocks, true)).toBe(19)
    expect(countCompletedProcessSteps(allProcessBlocks, true)).toBe(145)

    const tree = renderWithHookDispatcher(() => ProcessBlockGroup({
      blocks: visibleProcessBlocks,
      progressBlocks: allProcessBlocks,
      isStreaming: true,
      keepExpandedAfterComplete: false,
      children: null,
    }))
    const findStatus = (node: React.ReactNode): React.ReactElement<{ completedSteps: number }> | undefined => {
      let result: React.ReactElement<{ completedSteps: number }> | undefined
      React.Children.forEach(node, (child) => {
        if (result || !React.isValidElement<{ children?: React.ReactNode; completedSteps?: number }>(child)) return
        if (child.type === StreamingActivityStatus) {
          result = child as React.ReactElement<{ completedSteps: number }>
          return
        }
        result = findStatus(child.props.children)
      })
      return result
    }
    expect(findStatus(tree)?.props.completedSteps).toBe(145)
  })

  test('过程内容被渲染窗口折叠后，摘要仍统计完整过程块', () => {
    const allProcessBlocks = [
      ...Array.from({ length: 44 }, (_, index) => tool(`earlier-${index}`)),
      ...Array.from({ length: 21 }, (_, index) => tool(`visible-${index}`, index % 2 === 0 ? 'Read' : 'Edit')),
      ...Array.from({ length: 4 }, (_, index) => text(`消息${index}`)),
    ]
    const visibleProcessBlocks = allProcessBlocks.slice(44)

    expect(buildProcessGroupSummary(visibleProcessBlocks)).toBe('执行过程：21 次工具调用，4 条消息')
    expect(buildProcessGroupSummary(allProcessBlocks)).toBe('执行过程：65 次工具调用，4 条消息')
    expect(buildProcessGroupToolNames(allProcessBlocks)).toEqual(['Read', 'Edit'])
  })

  test('完整统计会忽略不展示的 Goal 工具，但保留思考和正文计数', () => {
    const blocks: SDKContentBlock[] = [
      tool('goal-1', 'update_goal'),
      thinking('分析'),
      text('结果'),
    ]

    expect(buildProcessGroupSummary(blocks)).toBe('执行过程：1 段思考，1 条消息')
    expect(buildProcessGroupToolNames(blocks)).toEqual([])
  })
})
