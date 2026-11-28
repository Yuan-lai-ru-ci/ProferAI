#!/usr/bin/env bun
/**
 * 保证 node-pty 的 spawn-helper 有执行位。
 *
 * node-pty 1.1.0 用 N-API 预构建产物（ABI 与 Electron 43 兼容，无需 electron-rebuild），
 * 但 Bun/部分解压工具会丢失 prebuilds 里 spawn-helper 的执行位。缺执行位时 unix 终端
 * 创建一律抛 "posix_spawnp failed"，表现为「点新建终端立刻失败」。
 *
 * 该脚本在 build / dev / 打包链路里都要跑，幂等，缺文件时静默跳过。
 */

import { chmodSync, existsSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

const electronDir = resolve(import.meta.dir, '..')
const packageRoots = [
  join(electronDir, 'node_modules', 'node-pty'),
  // Bun workspace 提升后的真实位置（apps/electron/node_modules 可能只是符号链接）。
  resolve(electronDir, '..', '..', 'node_modules', 'node-pty'),
]

function restoreExecBit(helperPath: string): void {
  const mode = statSync(helperPath).mode
  if ((mode & 0o100) !== 0) return
  chmodSync(helperPath, mode | 0o100)
  console.log(`[node-pty] 已恢复 spawn-helper 执行权限：${helperPath}`)
}

let visited = 0
for (const root of packageRoots) {
  if (!existsSync(root)) continue
  visited += 1
  const candidates: string[] = [
    join(root, 'build', 'Release', 'spawn-helper'),
    join(root, 'build', 'Debug', 'spawn-helper'),
  ]
  const prebuildsDir = join(root, 'prebuilds')
  if (existsSync(prebuildsDir)) {
    for (const entry of readdirSync(prebuildsDir)) candidates.push(join(prebuildsDir, entry, 'spawn-helper'))
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) restoreExecBit(candidate)
  }
}

if (visited === 0) {
  console.warn('[node-pty] 未找到 node-pty 安装目录，跳过 spawn-helper 检查（请先执行 bun install）')
}