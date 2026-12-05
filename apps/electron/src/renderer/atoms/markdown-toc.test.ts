import { describe, expect, test } from 'bun:test'
import { createStore } from 'jotai'
import { markdownTocOpenAtom } from './markdown-toc'

describe('Markdown 预览目录侧栏默认状态', () => {
  test('新会话打开 md 文件时目录默认折叠，正文先占满宽度', () => {
    const store = createStore()
    expect(store.get(markdownTocOpenAtom)).toBe(false)
  })

  test('用户手动展开后本次运行内保持展开', () => {
    const store = createStore()
    store.set(markdownTocOpenAtom, true)
    expect(store.get(markdownTocOpenAtom)).toBe(true)
  })
})
