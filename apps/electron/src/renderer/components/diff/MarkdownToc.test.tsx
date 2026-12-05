import * as React from 'react'
import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { TooltipProvider } from '@profer/ui/primitives/tooltip'
import { MarkdownToc, MarkdownTocExpandButton } from './MarkdownToc'

const emptyContainer = { current: null }

describe('Markdown 目录侧栏折叠态', () => {
  test('折叠时不渲染目录侧栏，只留展开入口', () => {
    const html = renderToStaticMarkup(
      <TooltipProvider>
        <MarkdownToc
          containerRef={emptyContainer}
          contentKey="collapsed"
          enabled={false}
          onOpenChange={() => {}}
        />
        <MarkdownTocExpandButton onOpen={() => {}} />
      </TooltipProvider>,
    )
    expect(html).not.toContain('aria-label="文档目录"')
    expect(html).not.toContain('收起目录')
    expect(html).toContain('aria-label="展开目录"')
  })

  test('展开时目录侧栏带「收起目录」入口，可用于再次折叠', () => {
    const html = renderToStaticMarkup(
      <TooltipProvider>
        <MarkdownToc
          containerRef={emptyContainer}
          contentKey="expanded"
          enabled
          onOpenChange={() => {}}
        />
      </TooltipProvider>,
    )
    expect(html).toContain('aria-label="文档目录"')
    expect(html).toContain('aria-label="收起目录"')
  })
})
