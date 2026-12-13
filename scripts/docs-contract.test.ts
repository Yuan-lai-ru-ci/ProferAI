import { expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'

const root = resolve(import.meta.dir, '..')
const docs = join(root, 'docs')
const index = join(docs, 'README.md')
const pages = [...new Bun.Glob('**/*.md').scanSync({ cwd: docs, absolute: true })]

// 先解析 Markdown，让示例代码里的链接保持为示例，也覆盖 README 的 HTML 图片。
function localLinks(file: string): string[] {
  const html = Bun.markdown.html(readFileSync(file, 'utf8'))
  const links: string[] = []
  for (const match of html.matchAll(/<(?:a|img)\b[^>]*?\s(?:href|src)=["']([^"']+)["']/gi)) {
    const path = match[1]!.split(/[?#]/)[0]
    if (!path || /^(?:[a-z][\w+.-]*:|\/\/)/i.test(path)) continue
    links.push(resolve(dirname(file), decodeURIComponent(path)))
  }
  return links
}

test('docs 索引覆盖每一篇文档，包括保留原路径的历史记录', () => {
  const linked = new Set(localLinks(index))
  const missing = pages.filter(page => page !== index && !linked.has(page))
  expect(missing.map(page => relative(docs, page)).sort()).toEqual([])
})

test('文档和产品入口的本地链接、图片指向存在的文件或目录', () => {
  const entries = ['README.md', 'README.zh-CN.md', 'README.en.md', 'release-notes/README.md', 'apps/core/resources/HEADLESS-README.md']
  const broken: string[] = []
  for (const file of [...pages, ...entries.map(entry => join(root, entry))]) {
    for (const target of localLinks(file)) {
      if (!existsSync(target)) broken.push(`${relative(root, file)} → ${relative(root, target)}`)
    }
  }
  expect(broken).toEqual([])
})

test('归档记录开头说明归档状态', () => {
  for (const file of pages.filter(page => dirname(page) === join(docs, 'archive'))) {
    expect(readFileSync(file, 'utf8').split('\n').slice(0, 6).join('\n'), relative(root, file)).toContain('归档状态')
  }
})
