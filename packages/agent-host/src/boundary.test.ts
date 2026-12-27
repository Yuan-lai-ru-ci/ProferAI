/**
 * 包边界守卫：agent-host 只能依赖 @profer/agent-runtime / @profer/shared 的契约，
 * 不得引入 provider SDK、Electron 或 @profer/core（会带上 Claude SDK peer）。
 * 这是与 packages/agent-runtime/test/isolation/dependency-graph.ts 同一套拒绝清单的
 * 轻量版本，放在本包内自洽运行，不依赖别包测试夹具。
 */

import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const DENIED = [
  /^@earendil-works\//,
  /^@anthropic-ai\//,
  /^@modelcontextprotocol\//,
  /^typebox$/,
  /^electron(\/|$)/,
  /^@profer\/core(\/|$)/,
]

const SRC = join(import.meta.dir)

function sourceFiles(): string[] {
  return readdirSync(SRC).filter(name => name.endsWith('.ts') && !name.endsWith('.test.ts')).map(name => join(SRC, name))
}

describe('@profer/agent-host 边界', () => {
  test('源码不引入 provider SDK / Electron / @profer/core', () => {
    const offenders: string[] = []
    for (const file of sourceFiles()) {
      const text = readFileSync(file, 'utf8')
      const specifiers = [...text.matchAll(/from\s+['"]([^'"]+)['"]/g)].map(m => m[1]!)
      for (const specifier of specifiers) {
        if (DENIED.some(pattern => pattern.test(specifier))) offenders.push(`${file} -> ${specifier}`)
      }
    }
    expect(offenders).toEqual([])
  })

  test('源码只依赖工作区内的下层包与相对模块', () => {
    const specifiers = new Set<string>()
    for (const file of sourceFiles()) {
      const text = readFileSync(file, 'utf8')
      for (const match of text.matchAll(/from\s+['"]([^'"]+)['"]/g)) specifiers.add(match[1]!)
    }
    const allowed = new Set(['@profer/agent-runtime', '@profer/shared'])
    const unexpected = [...specifiers].filter(s => !s.startsWith('.') && !allowed.has(s))
    expect(unexpected).toEqual([])
  })
})
