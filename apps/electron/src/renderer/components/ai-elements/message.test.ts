import { describe, expect, test } from 'bun:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import Markdown from 'react-markdown'
import { localFileUrlToPath, markdownHrefToLocalPath, mentionUrlTransform, parseTableChildren, rowsToMarkdown, rowsToTsv } from './message'

describe('localFileUrlToPath', () => {
  test('normalizes a Windows file URL to an absolute Windows path', () => {
    expect(localFileUrlToPath('file:///C:/Users/alice/Documents/report%20final.md'))
      .toBe('C:/Users/alice/Documents/report final.md')
  })

  test('preserves an absolute Unix file path', () => {
    expect(localFileUrlToPath('file:///tmp/profer/report.md')).toBe('/tmp/profer/report.md')
  })

  test('allows localhost but rejects remote-host file URLs', () => {
    expect(localFileUrlToPath('file://localhost/C:/workspace/readme.md'))
      .toBe('C:/workspace/readme.md')
    expect(localFileUrlToPath('file://server/share/secret.md')).toBeNull()
  })

  test('rejects non-file URLs', () => {
    expect(localFileUrlToPath('https://example.com/report.md')).toBeNull()
  })
})

// 回归：react-markdown/mdast 会把链接目标按 URI 规范化（非 ASCII → percent-encode），
// 旧实现直接把编码串当文件路径去预览，结果预览 Tab 只能显示「文件不存在或无法读取」。
describe('markdownHrefToLocalPath', () => {
  test('decodes the percent-encoded absolute path mdast produces for a Chinese file name', () => {
    expect(markdownHrefToLocalPath('/Users/mac/.profer/agent-workspaces/profer/workspace-files/deliverables/profer-strategy-2026-12-26/Profer%E4%BA%94%E5%B9%B4%E9%80%89%E6%8B%A9.html'))
      .toBe('/Users/mac/.profer/agent-workspaces/profer/workspace-files/deliverables/profer-strategy-2026-12-26/Profer五年选择.html')
  })

  test('decodes relative paths (with %20) and keeps them relative', () => {
    expect(markdownHrefToLocalPath('./%E5%90%AF%E5%8A%A8%20Profer%20TUI.command')).toBe('./启动 Profer TUI.command')
    expect(markdownHrefToLocalPath('docs/report%20final.md')).toBe('docs/report final.md')
    expect(markdownHrefToLocalPath('report.html')).toBe('report.html')
  })

  test('covers file:// URLs, Windows drive paths and ~/ paths', () => {
    expect(markdownHrefToLocalPath('file:///Users/mac/a%20b.html')).toBe('/Users/mac/a b.html')
    expect(markdownHrefToLocalPath('C:/Users/alice/%E6%8A%A5%E5%91%8A.html')).toBe('C:/Users/alice/报告.html')
    expect(markdownHrefToLocalPath('~/notes/%E8%AE%B0%E5%BD%95.md')).toBe('~/notes/记录.md')
  })

  test('drops the #fragment and rejects links that are not local files', () => {
    expect(markdownHrefToLocalPath('/tmp/report.md#L12')).toBe('/tmp/report.md')
    expect(markdownHrefToLocalPath('#section')).toBeNull()
    expect(markdownHrefToLocalPath('https://example.com/a.html')).toBeNull()
    expect(markdownHrefToLocalPath('mailto:a@b.com')).toBeNull()
    expect(markdownHrefToLocalPath('mention://file/abc')).toBeNull()
    expect(markdownHrefToLocalPath('')).toBeNull()
  })

  test('keeps a malformed percent sequence as-is instead of throwing', () => {
    expect(markdownHrefToLocalPath('/tmp/100% done.md')).toBe('/tmp/100% done.md')
  })
})

describe('mentionUrlTransform', () => {
  test('lets Windows drive paths through instead of clearing them as an unknown scheme', () => {
    expect(mentionUrlTransform('C:\\Users\\alice\\报告.html')).toBe('C:\\Users\\alice\\报告.html')
    expect(mentionUrlTransform('C:/Users/alice/report.html')).toBe('C:/Users/alice/report.html')
  })

  test('keeps local file links and rejects unsafe schemes', () => {
    expect(mentionUrlTransform('/Users/mac/报告.html')).toBe('/Users/mac/报告.html')
    expect(mentionUrlTransform('file:///Users/mac/a%20b.html')).toBe('file:///Users/mac/a%20b.html')
    expect(mentionUrlTransform('mention://file/abc')).toBe('mention://file/abc')
    expect(mentionUrlTransform('javascript:alert(1)')).toBe('')
  })
})

/** 用真实的 react-markdown 解析管线拿到 <a href>，验证「解析 → 还原路径」整条链路。 */
function renderedHref(markdown: string): string | undefined {
  let href: string | undefined
  renderToStaticMarkup(React.createElement(Markdown, {
    urlTransform: mentionUrlTransform,
    components: {
      a: (props: React.AnchorHTMLAttributes<HTMLAnchorElement>) => {
        href = props.href
        return React.createElement('a', { href: props.href }, props.children)
      },
    },
  }, markdown))
  return href
}

describe('react-markdown 解析后的链接点击目标', () => {
  test('非 ASCII 路径被 mdast percent-encode 后，仍能还原成磁盘上的真实路径', () => {
    const href = renderedHref('已整理在[交互式战略报告](</Users/mac/.profer/agent-workspaces/profer/workspace-files/deliverables/profer-strategy-2026-12-26/Profer五年选择.html>)中。')
    expect(href).toBe('/Users/mac/.profer/agent-workspaces/profer/workspace-files/deliverables/profer-strategy-2026-12-26/Profer%E4%BA%94%E5%B9%B4%E9%80%89%E6%8B%A9.html')
    expect(markdownHrefToLocalPath(href!)).toBe('/Users/mac/.profer/agent-workspaces/profer/workspace-files/deliverables/profer-strategy-2026-12-26/Profer五年选择.html')
  })

  test('Windows 盘符路径和 .context/ 开头的相对路径不会被清洗或丢弃', () => {
    const windowsHref = renderedHref('[报告](C:/Users/alice/报告.html)')
    expect(windowsHref).toBe('C:/Users/alice/%E6%8A%A5%E5%91%8A.html')
    expect(markdownHrefToLocalPath(windowsHref!)).toBe('C:/Users/alice/报告.html')

    const relativeHref = renderedHref('[计划](.context/plan/2026-12-23-profer-editions.md)')
    expect(markdownHrefToLocalPath(relativeHref!)).toBe('.context/plan/2026-12-23-profer-editions.md')
  })
})

describe('parseTableChildren', () => {
  test('extracts a 2D plain-text grid from thead/tbody → tr → th/td', () => {
    const table = React.createElement('table', {
      children: [
        React.createElement('thead', {
          children: React.createElement('tr', {
            children: [
              React.createElement('th', { children: '姓名' }),
              React.createElement('th', { children: '年龄' }),
            ],
          }),
        }),
        React.createElement('tbody', {
          children: [
            React.createElement('tr', {
              children: [
                React.createElement('td', { children: '张三' }),
                React.createElement('td', { children: '28' }),
              ],
            }),
            React.createElement('tr', {
              children: [
                React.createElement('td', { children: '李四' }),
                React.createElement('td', { children: '35' }),
              ],
            }),
          ],
        }),
      ],
    })

    expect(parseTableChildren((table.props as { children?: React.ReactNode }).children)).toEqual([
      ['姓名', '年龄'],
      ['张三', '28'],
      ['李四', '35'],
    ])
  })

  test('flattens nested inline elements inside cells into plain text', () => {
    const table = React.createElement('table', {
      children: React.createElement('tbody', {
        children: React.createElement('tr', {
          children: React.createElement('td', {
            children: [
              '共 ',
              React.createElement('strong', { children: '3' }),
              ' 项',
            ],
          }),
        }),
      }),
    })

    expect(parseTableChildren((table.props as { children?: React.ReactNode }).children)).toEqual([
      ['共 3 项'],
    ])
  })
})

describe('rowsToTsv', () => {
  test('joins rows with newline and cells with tab', () => {
    expect(rowsToTsv([['姓名', '年龄'], ['张三', '28'], ['李四', '35']]))
      .toBe('姓名\t年龄\n张三\t28\n李四\t35')
  })

  test('collapses in-cell newlines to spaces so pasting stays clean', () => {
    expect(rowsToTsv([['第一行\n第二行', '值']])).toBe('第一行 第二行\t值')
  })
})

describe('rowsToMarkdown', () => {
  test('rebuilds a GFM table with header separator', () => {
    expect(rowsToMarkdown([['姓名', '年龄'], ['张三', '28'], ['李四', '35']]))
      .toBe('| 姓名 | 年龄 |\n| --- | --- |\n| 张三 | 28 |\n| 李四 | 35 |')
  })

  test('escapes pipe characters inside cells', () => {
    expect(rowsToMarkdown([['a|b', 'c']])).toBe('| a\\|b | c |\n| --- | --- |')
  })

  test('returns empty string for empty rows', () => {
    expect(rowsToMarkdown([])).toBe('')
  })
})
