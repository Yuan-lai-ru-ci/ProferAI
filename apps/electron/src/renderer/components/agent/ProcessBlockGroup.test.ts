import { describe, expect, test } from 'bun:test'
import * as React from 'react'
import { ProcessBlockGroup, buildAssistantTurnRenderItems, buildProcessGroupSummary, buildProcessGroupToolNames } from './ProcessBlockGroup'
import { applyRenderWindow } from './render-window'
import type { SDKContentBlock } from '@profer/shared'

const tool = (id: string, name = 'Read'): SDKContentBlock => ({
  type: 'tool_use',
  id,
  name,
  input: {},
})

const thinking = (text = '分析中'): SDKContentBlock => ({
  type: 'thinking',
  thinking: text,
})

const text = (value: string): SDKContentBlock => ({
  type: 'text',
  text: value,
})

describe('Agent 过程块折叠分组', () => {
  test('given continuous thinking and tools before final text when grouping then folds them into one process group', () => {
    const items = buildAssistantTurnRenderItems([
      thinking(),
      tool('tool-1'),
      tool('tool-2'),
      text('最终输出'),
    ])

    expect(items).toHaveLength(2)
    expect(items[0]?.type).toBe('process-group')
    expect(items[1]?.type).toBe('block')
    if (items[0]?.type === 'process-group') {
      expect(items[0].items.map((item) => item.index)).toEqual([0, 1, 2])
    }
  })

  test('given intermediate text between tool runs when grouping then folds it into the process group', () => {
    const items = buildAssistantTurnRenderItems([
      tool('tool-1'),
      text('中间说明'),
      tool('tool-2'),
      text('最终输出'),
    ])

    // 过程说明属于过程：只有尾部「最终输出」外置，中间说明随工具一起折叠。
    expect(items.map((item) => item.type)).toEqual(['process-group', 'block'])
    if (items[0]?.type === 'process-group') {
      expect(items[0].items.map((item) => item.index)).toEqual([0, 1, 2])
    }
    if (items[1]?.type === 'block') {
      expect(items[1].item.index).toBe(3)
    }
  })

  test('given streaming turn with pending tool when grouping then surfaces text as visible feedback', () => {
    const items = buildAssistantTurnRenderItems([
      tool('tool-1'),
      text('可能还是中间说明'),
    ], { isStreaming: true })

    // 运行中把助手文字外置为可见反馈，只有工具留在过程组；完成后中间文字再收拢。
    expect(items.map((item) => item.type)).toEqual(['process-group', 'block'])
    if (items[0]?.type === 'process-group') {
      expect(items[0].items.map((item) => item.index)).toEqual([0])
    }
    if (items[1]?.type === 'block') {
      expect(items[1].item.index).toBe(1)
    }
  })

  test('given streaming turn with completed tools before trailing text when grouping then keeps final output outside process group', () => {
    const items = buildAssistantTurnRenderItems([
      tool('tool-1'),
      text('最终输出'),
    ], { isStreaming: true, completedToolResultIds: new Set(['tool-1']) })

    expect(items.map((item) => item.type)).toEqual(['process-group', 'block'])
    if (items[0]?.type === 'process-group') {
      expect(items[0].items.map((item) => item.index)).toEqual([0])
    }
    if (items[1]?.type === 'block') {
      expect(items[1].item.index).toBe(1)
    }
  })

  test('given keep expanded after complete when grouping then still keeps final output outside process group', () => {
    const items = buildAssistantTurnRenderItems([
      tool('tool-1'),
      text('最终输出'),
    ])

    expect(items.map((item) => item.type)).toEqual(['process-group', 'block'])
    expect(items[0]?.type).toBe('process-group')
    if (items[0]?.type === 'process-group') {
      expect(items[0].items.map((item) => item.index)).toEqual([0])
    }
  })

  test('given pure text streaming turn when grouping then keeps text as normal output', () => {
    const items = buildAssistantTurnRenderItems([
      text('普通回答'),
    ], { isStreaming: true })

    expect(items).toHaveLength(1)
    expect(items[0]?.type).toBe('block')
  })

  test('given process only turn when grouping then folds the whole turn', () => {
    const items = buildAssistantTurnRenderItems([
      thinking(),
      tool('tool-1'),
    ])

    expect(items).toHaveLength(1)
    expect(items[0]?.type).toBe('process-group')
    if (items[0]?.type === 'process-group') {
      expect(items[0].items.map((item) => item.index)).toEqual([0, 1])
    }
  })

  test('given streaming turn with only thinking before text when grouping then surfaces text and keeps thinking folded', () => {
    // 运行中文字可见；思考留在过程组。完成后文字是收尾正文，结构保持不变。
    const streaming = buildAssistantTurnRenderItems([
      thinking(),
      text('暂时的回答片段'),
    ], { isStreaming: true })

    expect(streaming.map((item) => item.type)).toEqual(['process-group', 'block'])
    if (streaming[0]?.type === 'process-group') {
      expect(streaming[0].items.map((item) => item.index)).toEqual([0])
    }

    const completed = buildAssistantTurnRenderItems([
      thinking(),
      text('暂时的回答片段'),
    ])
    expect(completed.map((item) => item.type)).toEqual(['process-group', 'block'])
  })

  test('given streaming multi-tool turn with only the last result pending when grouping then keeps final text outside process group', () => {
    const items = buildAssistantTurnRenderItems([
      tool('tool-1'),
      tool('tool-2'),
      tool('tool-3'),
      text('最终回复'),
    ], { isStreaming: true, completedToolResultIds: new Set(['tool-1', 'tool-2']) })

    // 前置工具都已出结果，最后一个工具在途时模型已开始收尾输出。
    expect(items.map((item) => item.type)).toEqual(['process-group', 'block'])
    if (items[0]?.type === 'process-group') {
      expect(items[0].items.map((item) => item.index)).toEqual([0, 1, 2])
    }
    if (items[1]?.type === 'block') {
      expect(items[1].item.index).toBe(3)
    }
  })

  test('given intermediate narration between tool steps during streaming when grouping then surfaces it between process groups', () => {
    // 运行中文字外置（可见反馈），过程被文字切成前后两个过程组；完成后文字再收拢。
    const items = buildAssistantTurnRenderItems([
      tool('tool-1'),
      text('可能的中间说明'),
      tool('tool-2'),
    ], { isStreaming: true })

    expect(items.map((item) => item.type)).toEqual(['process-group', 'block', 'process-group'])
    if (items[0]?.type === 'process-group') {
      expect(items[0].items.map((item) => item.index)).toEqual([0])
    }
    if (items[1]?.type === 'block') {
      expect(items[1].item.index).toBe(1)
    }
    if (items[2]?.type === 'process-group') {
      expect(items[2].items.map((item) => item.index)).toEqual([2])
    }

    // 完成后（未处于运行中）文字收拢回过程组。
    const completed = buildAssistantTurnRenderItems([
      tool('tool-1'),
      text('可能的中间说明'),
      tool('tool-2'),
    ])
    expect(completed.map((item) => item.type)).toEqual(['process-group'])
  })

  test('given final answer followed by a trailing thinking block when grouping then keeps the answer outside the process group', () => {
    // 真实流式数据里同一条 assistant 消息可能是 [text, thinking]（reasoning 晚于正文到达）。
    // 正文按原顺序展示，末尾思考单独成组。
    const items = buildAssistantTurnRenderItems([
      text('这是最终回复'),
      thinking('收尾思考'),
    ])

    expect(items.map((item) => item.type)).toEqual(['block', 'process-group'])
    if (items[0]?.type === 'block') {
      expect(items[0].item.index).toBe(0)
    }
    if (items[1]?.type === 'process-group') {
      expect(items[1].items.map((item) => item.index)).toEqual([1])
    }
  })

  test('given final answer between steps and a trailing thinking block when grouping then renders the answer in place', () => {
    const items = buildAssistantTurnRenderItems([
      thinking('开工思考'),
      text('最终回复'),
      thinking('收尾思考'),
    ])

    expect(items.map((item) => item.type)).toEqual(['process-group', 'block', 'process-group'])
    if (items[0]?.type === 'process-group') {
      expect(items[0].items.map((item) => item.index)).toEqual([0])
    }
    if (items[1]?.type === 'block') {
      expect(items[1].item.index).toBe(1)
    }
    if (items[2]?.type === 'process-group') {
      expect(items[2].items.map((item) => item.index)).toEqual([2])
    }
  })

  test('given intermediate text with later tools and a trailing thinking block when grouping then folds it into the process group', () => {
    // 正文之后还有工具调用：这段 text 是给工具看的中间说明，随过程折叠。
    const items = buildAssistantTurnRenderItems([
      text('中间说明'),
      thinking('中间思考'),
      tool('tool-1'),
      thinking('还在干活'),
    ])

    expect(items.map((item) => item.type)).toEqual(['process-group'])
    if (items[0]?.type === 'process-group') {
      expect(items[0].items.map((item) => item.index)).toEqual([0, 1, 2, 3])
    }
  })

  test('given 任务工具 when grouping then 不进过程组，由顶部任务进度卡常驻展示', () => {
    const items = buildAssistantTurnRenderItems([
      tool('task-1', 'TaskCreate'),
      tool('task-2', 'TaskUpdate'),
      tool('work-1', 'Read'),
      text('最终输出'),
    ])

    expect(items.map((item) => item.type)).toEqual(['process-group', 'block'])
    const processGroup = items[0]
    if (processGroup?.type === 'process-group') {
      // 任务工具不参与过程折叠，也不计入「N 次工具调用」。
      expect(processGroup.items.map((item) => (item.block as { name?: string }).name)).toEqual(['Read'])
    }
  })

  test('given 只有任务工具 when grouping then 不生成过程组（卡片仍由 turn 顶部渲染）', () => {
    const items = buildAssistantTurnRenderItems([
      tool('task-1', 'TaskCreate'),
      tool('task-2', 'TaskUpdate'),
    ])

    expect(items).toEqual([])
  })

  test('given trailing thinking before final answer when grouping then folds thinking and keeps answer outside', () => {
    const items = buildAssistantTurnRenderItems([
      tool('tool-1'),
      thinking('收尾思考'),
      text('最终回复'),
    ])

    expect(items.map((item) => item.type)).toEqual(['process-group', 'block'])
    if (items[0]?.type === 'process-group') {
      expect(items[0].items.map((item) => item.index)).toEqual([0, 1])
    }
    if (items[1]?.type === 'block') {
      expect(items[1].item.index).toBe(2)
    }
  })

  test('given multi-block pure text answer when grouping then renders all text blocks as normal output', () => {
    const items = buildAssistantTurnRenderItems([
      text('第一段'),
      text('第二段'),
    ])

    expect(items.map((item) => item.type)).toEqual(['block', 'block'])
  })

  test('given repeated tools when building capability icons then returns unique tool names in order', () => {
    const toolNames = buildProcessGroupToolNames([
      tool('tool-1', 'Grep'),
      thinking(),
      tool('tool-2', 'Read'),
      tool('tool-3', 'Grep'),
      tool('tool-4', 'Bash'),
    ])

    expect(toolNames).toEqual(['Grep', 'Read', 'Bash'])
  })

  test('given 只含思考的过程组 when 生成摘要 then 标为思考而非「消息」', () => {
    expect(buildProcessGroupSummary([thinking()])).toBe('执行过程：1 段思考')
    expect(buildProcessGroupSummary([thinking(), thinking('补充')])).toBe('执行过程：2 段思考')
  })

  test('given 思考、工具与中间说明混排 when 生成摘要 then 三类分别计数且顺序固定', () => {
    expect(buildProcessGroupSummary([
      thinking(),
      tool('tool-1'),
      text('中间说明'),
      // Goal 内部状态工具不算普通工具过程（唯一被排除的工具名）。
      tool('tool-2', 'update_goal'),
    ])).toBe('执行过程：1 次工具调用，1 段思考，1 条消息')
  })
})

describe('过程窗口子项身份', () => {
  test('20→21→22 段窗口前移时 wrapper 保留块 key，手动折叠状态保持', () => {
    // 受控调用真实组件，检查输出的 React element 身份和组件本地展开状态。
    // 不执行布局/折叠动画 effect，不冒充浏览器 reconciliation 验收。
    const internals = (React as unknown as {
      __SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED: {
        ReactCurrentDispatcher: { current: unknown }
      }
    }).__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED
    const slots: unknown[] = []
    let cursor = 0
    const dispatcher = {
      useState<T>(initial: T): [T, (action: T | ((previous: T) => T)) => void] {
        const index = cursor++
        if (!(index in slots)) slots[index] = initial
        return [slots[index] as T, (action) => {
          slots[index] = typeof action === 'function'
            ? (action as (previous: T) => T)(slots[index] as T)
            : action
        }]
      },
      useRef<T>(initial: T): { current: T } {
        const index = cursor++
        if (!(index in slots)) slots[index] = { current: initial }
        return slots[index] as { current: T }
      },
      useCallback<T>(callback: T): T { return callback },
      useMemo<T>(create: () => T): T { return create() },
      useEffect() {},
    }
    const render = (length: number) => {
      const blocks = Array.from({ length }, (_, index) => tool(`tool-${index}`))
      const window = applyRenderWindow(buildAssistantTurnRenderItems(blocks))
      const group = window.items.find((item) => item.type === 'process-group')
      if (!group || group.type !== 'process-group') throw new Error('缺少过程组')
      const previous = internals.ReactCurrentDispatcher.current
      internals.ReactCurrentDispatcher.current = dispatcher
      cursor = 0
      try {
        return ProcessBlockGroup({
          blocks: group.items.map((item) => item.block),
          isStreaming: true,
          // 展开基线：这段用例验证手动折叠后窗口前移仍保留折叠状态。
          keepExpandedAfterComplete: true,
          children: [
            window.foldedProcessItems.length > 0 && React.createElement('span', { key: 'folded' }),
            group.items.map((item) => React.createElement('span', { key: item.index, 'data-block': item.index })),
          ],
        })
      } finally { internals.ReactCurrentDispatcher.current = previous }
    }
    const wrappers = (node: React.ReactNode, keys = new Map<number, React.Key | null>()) => {
      React.Children.forEach(node, (child) => {
        if (!React.isValidElement<{ children?: React.ReactNode; 'data-block'?: number }>(child)) return
        const nested = child.props.children
        if (React.isValidElement<{ 'data-block'?: number }>(nested) && nested.props['data-block'] !== undefined) {
          keys.set(nested.props['data-block'], child.key)
        }
        wrappers(nested, keys)
      })
      return keys
    }
    const first = wrappers(render(20))
    const second = wrappers(render(21))
    const third = wrappers(render(22))
    for (let index = 2; index < 20; index++) {
      expect(second.get(index)).toBe(first.get(index))
      expect(third.get(index)).toBe(first.get(index))
    }
    const tree = render(22)
    const button = React.Children.toArray(tree.props.children)[0] as React.ReactElement<{ onClick: () => void }>
    button.props.onClick()
    const collapsed = render(23)
    const content = React.Children.toArray(collapsed.props.children)[1] as React.ReactElement<{ style: { opacity: number } }>
    expect(content.props.style.opacity).toBe(0)
  })
})
