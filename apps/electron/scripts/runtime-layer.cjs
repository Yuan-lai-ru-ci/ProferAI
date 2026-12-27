// 双机 Windows 暂存专用：只复用由锁文件和工具链决定的第三方运行闭包。
// Core 的 JS、原生启动器、owner、默认技能、发行版标识均由当前源码单独生成。
const fs = require('node:fs')
const { join, basename } = require('node:path')
const { createHash } = require('node:crypto')
const { execFileSync } = require('node:child_process')

function layerKey(repo, kind, packages, tools) {
  const hash = createHash('sha256').update(JSON.stringify([kind, packages, tools]))
  const files = ['bun.lock', 'bunfig.toml', 'package.json', 'apps/electron/package.json', 'apps/core/package.json',
    'apps/electron/scripts/after-pack.cjs', 'apps/electron/scripts/sync-runtime-deps.ts',
    'apps/electron/scripts/runtime-layer.cjs', 'apps/core/scripts/build-runtime.ts',
    ...fs.readdirSync(join(repo, 'patches')).sort().map(name => `patches/${name}`)]
  for (const file of files) hash.update(file).update(fs.readFileSync(join(repo, file)))
  return hash.digest('hex')
}

function checksum(file) {
  const hash = createHash('sha256')
  const buffer = Buffer.allocUnsafe(1024 * 1024)
  const fd = fs.openSync(file, 'r')
  try {
    let n
    while ((n = fs.readSync(fd, buffer, 0, buffer.length, null))) hash.update(buffer.subarray(0, n))
  } finally { fs.closeSync(fd) }
  return hash.digest('hex')
}

// 每类第三方归档最多 512 MiB。只处理本工具写入的、已提交的散列目录，
// 不动并行写入中的 .new-*、链接或其他文件。正在读取的归档被占用时由下次写入再清理。
function trimLayers(root, current, limit) {
  const entries = fs.readdirSync(root, { withFileTypes: true })
    .filter(item => item.isDirectory() && /^[a-f0-9]{64}$/.test(item.name))
    .map(item => join(root, item.name))
    .filter(dir => fs.lstatSync(join(dir, 'receipt.json'), { throwIfNoEntry: false })?.isFile())
    .map(dir => ({ dir, stat: fs.lstatSync(join(dir, 'deps.tar'), { throwIfNoEntry: false }) }))
    .filter(item => item.stat?.isFile())
    .sort((a, b) => Number(b.dir === current) - Number(a.dir === current) || b.stat.mtimeMs - a.stat.mtimeMs)
  let remaining = limit
  for (const { dir, stat } of entries) {
    if (stat.size <= remaining) remaining -= stat.size
    else fs.rmSync(dir, { recursive: true, force: true })
  }
}

function layerStore(root, key, tar, limit = 512 * 1024 ** 2) {
  const dir = join(root, key)
  const archive = join(dir, 'deps.tar')
  return {
    restore(target) {
      if (!fs.existsSync(dir)) return null
      const receipt = JSON.parse(fs.readFileSync(join(dir, 'receipt.json'), 'utf8'))
      if (receipt.key !== key || checksum(archive) !== receipt.sha256) throw new Error('依赖归档摘要不匹配')
      if (basename(target) !== 'node_modules' || fs.readdirSync(target).length) throw new Error('目标必须是空暂存目录')
      execFileSync(tar, ['-xf', archive, '-C', target])
      return receipt.result
    },
    save(target, result) {
      if (fs.existsSync(dir)) {
        const receipt = JSON.parse(fs.readFileSync(join(dir, 'receipt.json'), 'utf8'))
        if (receipt.key === key && checksum(archive) === receipt.sha256) return
        fs.rmSync(dir, { recursive: true })
      }
      fs.mkdirSync(root, { recursive: true, mode: 0o700 })
      const tmp = fs.mkdtempSync(join(root, '.new-'))
      try {
        const file = join(tmp, 'deps.tar')
        execFileSync(tar, ['-cf', file, '-C', target, '.'])
        fs.writeFileSync(join(tmp, 'receipt.json'), JSON.stringify({ key, sha256: checksum(file), result }))
        if (fs.statSync(file).size > limit) return
        if (!fs.existsSync(dir)) fs.renameSync(tmp, dir)
        trimLayers(root, dir, limit)
      } finally { fs.rmSync(tmp, { recursive: true, force: true }) }
    },
  }
}

function runtimeLayer(repo, kind, packages) {
  const root = process.env.PROFER_LAYER_DIR
  if (process.platform !== 'win32' || !root || !kind || process.env.PROFER_WINDOWS_STAGING !== '1') return null
  const key = layerKey(repo, kind, packages, [process.platform, process.arch, process.versions.bun, process.versions.modules, process.env.PROFER_HOST_NODE])
  return layerStore(join(root, kind), key, join(process.env.SystemRoot, 'System32', 'tar.exe'))
}
module.exports = { layerKey, layerStore, runtimeLayer }
