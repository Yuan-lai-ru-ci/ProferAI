import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { SDKThinkingBlock } from '@profer/shared'
import { ContentBlock } from './ContentBlock'

const thinkingBlock = (thinking: string): SDKThinkingBlock => ({ type: 'thinking', thinking })

describe('思考块渲染', () => {
  test('只有空白字符的思考块不渲染，避免出现空虚线框', () => {
    expect(renderToStaticMarkup(<ContentBlock block={thinkingBlock(' ')} allMessages={[]} />)).toBe('')
    expect(renderToStaticMarkup(<ContentBlock block={thinkingBlock('\n  \n')} allMessages={[]} />)).toBe('')
  })

  test('正常思考块只保留「思考摘要」标题，不加额外说明文案', () => {
    const html = renderToStaticMarkup(
      <ContentBlock block={thinkingBlock('先确认存储路径，再改渲染层。')} allMessages={[]} forceExpandThinking />,
    )

    expect(html).toContain('思考摘要')
    expect(html).not.toContain('本轮没有正文')
  })

  test('思考块默认折叠成一行：不强制展开时正文不进入 DOM', () => {
    const html = renderToStaticMarkup(
      <ContentBlock block={thinkingBlock('先确认存储路径，再改渲染层。')} allMessages={[]} />,
    )

    expect(html).toContain('思考摘要')
    expect(html).not.toContain('先确认存储路径')
    expect(html).toContain('aria-expanded="false"')
  })

  test('流式中尾块显示“思考中…”', () => {
    const html = renderToStaticMarkup(
      <ContentBlock block={thinkingBlock('正在推理…')} allMessages={[]} isStreaming isTailBlock />,
    )

    expect(html).toContain('思考中')
    expect(html).not.toContain('思考摘要')
  })

  test('流式中非尾块（已经写完的思考）显示“思考摘要”，不误报思考中', () => {
    const html = renderToStaticMarkup(
      <ContentBlock block={thinkingBlock('这段思考已经结束')} allMessages={[]} isStreaming isTailBlock={false} />,
    )

    expect(html).toContain('思考摘要')
    expect(html).not.toContain('思考中')
  })
})
