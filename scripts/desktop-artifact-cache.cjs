// 只缓存验收后的单个目标，不复用工作目录、可写硬链接或未经认证的历史批次。
const fs = require('node:fs')
const { join } = require('node:path')
const { execFileSync } = require('node:child_process')
const { createHash, randomUUID } = require('node:crypto')
const { isDeepStrictEqual } = require('node:util')

const digest = data => createHash('sha256').update(data).digest('hex')
const keyOf = identity => digest(JSON.stringify(identity))
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'))
function write(file, data) {
  const temporary = `${file}.${randomUUID()}`
  fs.writeFileSync(temporary, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  fs.renameSync(temporary, file)
}

// Clone-on-write 只用于同卷，跨卷普通复制；不以软链接或硬链接代替。
function copyAssets(src, dest, names) {
  fs.mkdirSync(dest)
  if (process.platform === 'darwin' && fs.statSync(src).dev === fs.statSync(dest).dev) {
    execFileSync('/bin/cp', ['-c', ...names.map(name => join(src, name)), dest])
  } else {
    for (const name of names) fs.copyFileSync(join(src, name), join(dest, name), fs.constants.COPYFILE_EXCL)
  }
}

function directory(file) {
  if (!fs.lstatSync(file).isDirectory()) throw new Error(`缓存目录无效: ${file}`)
}

// 仅在本机 git 私有目录下使用；构建跨进程互斥，避免边读边淘汰。
function openCache(root, limit = 3 * 1024 ** 3) {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 })
  directory(root)
  const lock = join(root, 'writer')
  try {
    fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    throw new Error(`已有打包任务占用缓存，请确认 ${lock} 中的 PID 已退出后再清理该锁`)
  }

  async function restore(target, dest, checkNames, verify) {
    const entry = join(root, keyOf(target))
    if (!fs.existsSync(entry)) return null
    const staging = `${dest}.${randomUUID()}`
    try {
      directory(entry)
      const assets = join(entry, 'assets')
      directory(assets)
      const file = join(entry, 'receipt.json')
      if (!fs.lstatSync(file).isFile()) throw new Error('验收凭证不是普通文件')
      const receipt = read(file)
      if (!isDeepStrictEqual(receipt.identity, target) || !receipt.verifiedAt || !receipt.batch) throw new Error('缓存身份或验收凭证无效')
      copyAssets(assets, staging, checkNames(assets, target))
      const actual = await verify(staging, target)
      if (!isDeepStrictEqual(receipt.files, actual)) throw new Error('文件与验收清单不一致')
      fs.renameSync(staging, dest)
      return receipt
    } finally {
      fs.rmSync(staging, { force: true, recursive: true })
    }
  }

  function store(src, receipt) {
    const entry = join(root, keyOf(receipt.identity))
    const temp = fs.mkdtempSync(join(root, '.incoming-'))
    try {
      copyAssets(src, join(temp, 'assets'), Object.keys(receipt.files))
      write(join(temp, 'receipt.json'), receipt)
      if (fs.existsSync(entry)) fs.rmSync(entry, { recursive: true })
      fs.renameSync(temp, entry)
    } finally {
      fs.rmSync(temp, { force: true, recursive: true })
    }
  }

  function close() {
    try {
      const entries = fs.readdirSync(root, { withFileTypes: true })
        .filter(item => item.isDirectory() && /^[a-f0-9]{64}$/.test(item.name))
        .map(item => join(root, item.name))
        .filter(dir => fs.existsSync(join(dir, 'receipt.json')))
        .map(dir => ({ dir, time: fs.lstatSync(dir).mtimeMs }))
        .sort((a, b) => b.time - a.time)
      let bytes = 0
      for (const { dir } of entries) {
        const assets = join(dir, 'assets')
        if (!fs.lstatSync(assets, { throwIfNoEntry: false })?.isDirectory()) continue
        for (const name of fs.readdirSync(assets)) bytes += fs.lstatSync(join(assets, name)).size
        if (bytes > limit) fs.rmSync(dir, { recursive: true })
      }
    } finally {
      fs.unlinkSync(lock)
    }
  }
  return { restore, store, close }
}

module.exports = { digest, keyOf, openCache, read, write }
