import { test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

test('在 Node 中验证插件网络边界', () => {
  execFileSync('node', [join(import.meta.dir, 'plugin-network.check.cjs')], { stdio: 'inherit' })
}, 30_000)
