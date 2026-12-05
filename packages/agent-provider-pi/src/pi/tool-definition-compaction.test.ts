import { describe, expect, test } from 'bun:test'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { compactPiToolDefinition } from './tool-definition-compaction'

function tool(name: string, description: string): ToolDefinition {
  return { name, description, parameters: { type: 'object', properties: {} } } as unknown as ToolDefinition
}

describe('tool definition compaction', () => {
  test('send_local_image 的压缩描述保留「不展示给用户 + 正文 Markdown 展示」契约', () => {
    const compacted = compactPiToolDefinition(tool('send_local_image', 'long original description'))

    expect(compacted.description).toContain('不展示给用户')
    expect(compacted.description).toContain('Markdown')
    expect(compacted.description).toContain('Read')
  })

  test('未知工具保持原描述', () => {
    const original = tool('custom_tool', 'keep me')
    expect(compactPiToolDefinition(original)).toBe(original)
  })
})
