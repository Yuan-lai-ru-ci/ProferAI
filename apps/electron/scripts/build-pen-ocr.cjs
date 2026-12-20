#!/usr/bin/env node
/**
 * 编译手写笔识别小工具（macOS）。
 *
 * 产物：
 * - resources/bin/pen-ink：CoreHandwriting 在线笔迹识别（直接吃笔迹点列，速度与准确率接近系统手写）
 * - resources/bin/pen-ocr：Vision 图片 OCR（旧系统 / pen-ink 不可用时的兜底）
 *
 * 两个产物都由 electron-builder extraResources 带进 bin/。
 * 非 macOS 平台直接跳过——渲染进程在识别不可用时会回退成图片附件。
 */

const { spawnSync } = require('node:child_process')
const { existsSync, mkdirSync, statSync } = require('node:fs')
const { join } = require('node:path')

if (process.platform !== 'darwin') {
  console.log('[pen-ocr] 非 macOS 平台，跳过编译')
  process.exit(0)
}

const root = join(__dirname, '..')
const sourceDir = join(root, 'resources', 'pen-ocr')
const binDir = join(root, 'resources', 'bin')
const force = process.argv.includes('--force')

mkdirSync(binDir, { recursive: true })

// 源码没变就不重编译。
// macOS 上「新出现的未签名二进制」第一次执行会被系统安全扫描，实测要 30s 左右；
// 每次 dev 启动都重编译，就等于每次首识别都要等半分钟。
function needsBuild(source, output) {
  return force || !existsSync(output) || statSync(output).mtimeMs <= statSync(source).mtimeMs
}

function build(label, source, output, command, args) {
  if (!needsBuild(source, output)) {
    console.log(`[${label}] 已是最新，跳过编译`)
    return
  }
  const result = spawnSync(command, args, { stdio: 'inherit' })
  if (result.error) {
    console.error(`[${label}] 无法执行 ${command}（需要 Xcode Command Line Tools）:`, result.error.message)
    process.exit(1)
  }
  if (result.status !== 0) {
    console.error(`[${label}] 编译失败`)
    process.exit(result.status ?? 1)
  }
  console.log(`[${label}] built`, output)
}

const visionSource = join(sourceDir, 'PenOcr.swift')
const visionOutput = join(binDir, 'pen-ocr')
build('pen-ocr', visionSource, visionOutput, 'swiftc', [
  '-O', '-o', visionOutput, visionSource, '-framework', 'Vision', '-framework', 'AppKit',
])

const inkSource = join(sourceDir, 'PenInk.m')
const inkOutput = join(binDir, 'pen-ink')
build('pen-ink', inkSource, inkOutput, 'clang', [
  '-fobjc-arc', '-O2', '-o', inkOutput, inkSource, '-framework', 'Foundation', '-framework', 'AppKit',
])
