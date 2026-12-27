const { lstatSync, readFileSync, readdirSync, unlinkSync } = require('node:fs')
const { extname, join } = require('node:path')

const REMOVABLE_EXTENSIONS = new Set(['.d.ts', '.d.cts', '.d.mts'])

/** Remove declarations and source maps from the copied Windows Core runtime only. */
function pruneWindowsRuntimeMetadata(rootDir) {
  let removed = 0

  function visit(directory) {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name)
      const stat = lstatSync(path)
      if (stat.isSymbolicLink()) continue
      if (stat.isDirectory()) {
        visit(path)
        continue
      }
      if (!stat.isFile()) continue

      if (isWindowsRuntimeMetadata(path, name)) {
        unlinkSync(path)
        removed += 1
      }
    }
  }

  visit(rootDir)
  return removed
}

// 打包暂存前与最终 afterPack 共用同一判定，避免先写入数千份声明文件再删除。
function isWindowsRuntimeMetadata(path, name) {
  const extension = name.endsWith('.d.ts') ? '.d.ts'
    : name.endsWith('.d.cts') ? '.d.cts'
      : name.endsWith('.d.mts') ? '.d.mts' : ''
  const removableMap = extname(name) === '.map' && isSourceMap(path)
  return REMOVABLE_EXTENSIONS.has(extension) || removableMap
}

function isSourceMap(path) {
  try {
    const map = JSON.parse(readFileSync(path, 'utf8'))
    return map.version === 3 && Array.isArray(map.sources) && typeof map.mappings === 'string'
  } catch {
    return false
  }
}

/**
 * electron-builder afterPack hook — 给 Windows exe 打 Profer 图标 + 版本信息，
 * 并裁剪 Windows 安装包内 Core 副本的声明文件和 source map。
 */
const { execFileSync } = require('node:child_process')
const { existsSync } = require('node:fs')
const { join: joinPath } = require('node:path')

function findRcedit() {
  const projDir = joinPath(__dirname, '..')
  const npmRcedit = joinPath(projDir, '..', '..', 'node_modules', 'rcedit', 'bin', 'rcedit-x64.exe')
  if (existsSync(npmRcedit)) return npmRcedit
  const { readdirSync } = require('node:fs')
  const { tmpdir } = require('node:os')
  const cacheDir = joinPath(tmpdir(), '..', '..', 'Local', 'electron-builder', 'Cache', 'winCodeSign')
  for (const dir of readdirSync(cacheDir, { encoding: 'utf8' })) {
    const p = joinPath(cacheDir, dir, 'rcedit-x64.exe')
    if (existsSync(p)) return p
  }
  throw new Error('rcedit-x64.exe not found')
}

/** 校验 ICO 文件头是合法的 Windows 图标（00 00 01 00）。 */
function isValidIco(filePath) {
  try {
    const buf = readFileSync(filePath)
    return (
      buf.length > 6 &&
      buf[0] === 0x00 &&
      buf[1] === 0x00 &&
      buf[2] === 0x01 &&
      buf[3] === 0x00 &&
      buf[4] > 0
    )
  } catch {
    return false
  }
}

function readExeVersionInfo(exePath) {
  const ps = execFileSync(
    'powershell',
    [
      '-NoProfile',
      '-Command',
      `$vi=(Get-Item '${exePath}').VersionInfo; "$($vi.ProductName)|$($vi.FileDescription)|$($vi.CompanyName)"`,
    ],
    { encoding: 'utf8' },
  )
  return ps.trim()
}

async function afterPack(context) {
  if (context.electronPlatformName !== 'win32') return

  const coreRuntime = join(context.appOutDir, 'resources', 'bin', 'node_modules')
  try {
    if (lstatSync(coreRuntime).isDirectory() && !lstatSync(coreRuntime).isSymbolicLink()) {
      const removed = pruneWindowsRuntimeMetadata(coreRuntime)
      console.log(`  [afterPack] Removed ${removed} declaration/source-map files from Windows Core runtime copy`)
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err
  }

  const exePath = join(context.appOutDir, 'Profer.exe')
  const icoPath = join(context.packager.projectDir, 'resources', 'icon.ico')
  if (!existsSync(exePath) || !existsSync(icoPath)) {
    throw new Error(
      `[afterPack] 缺少图标目标：exe=${existsSync(exePath)}，ico=${existsSync(icoPath)}。` +
        '请确认 out 目录已生成 Profer.exe 且 resources/icon.ico 存在。',
    )
  }
  if (!isValidIco(icoPath)) {
    throw new Error(`[afterPack] resources/icon.ico 不是合法的 Windows 图标文件（应 00 00 01 00 头）。`)
  }

  try {
    const rcedit = findRcedit()
    execFileSync(rcedit, [
      exePath,
      '--set-icon', icoPath,
      '--set-version-string', 'ProductName', 'Profer',
      '--set-version-string', 'FileDescription', 'Profer',
      '--set-version-string', 'CompanyName', 'Profer Team',
    ], { stdio: 'ignore' })
  } catch (err) {
    throw new Error(`[afterPack] rcedit 打图标失败，打包已中断（避免图标回退为 electron 默认）: ${err.message || err}`)
  }

  try {
    const written = readExeVersionInfo(exePath)
    const expected = 'Profer|Profer|Profer Team'
    if (written !== expected) {
      throw new Error(`exe 版本信息回读校验失败（期望 ${expected}，实际 ${written || '(无法读取)'}）`)
    }
    console.log('  [afterPack] Profer icon + metadata patched & verified')
  } catch (err) {
    console.warn(`  [afterPack] 版本信息回读校验被跳过（不影响图标）：${err?.message || err}`)
  }
}

module.exports = afterPack
module.exports.pruneWindowsRuntimeMetadata = pruneWindowsRuntimeMetadata
module.exports.isWindowsRuntimeMetadata = isWindowsRuntimeMetadata
