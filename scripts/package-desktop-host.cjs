// Copied into the batch directory; must run with Node before dependencies exist.
const { spawn } = require('node:child_process')
const { createHash } = require('node:crypto')
const { createInterface } = require('node:readline')
const fs = require('node:fs')
const { join } = require('node:path')
const { performance } = require('node:perf_hooks')

function parseStartupBudget(args, win) {
  if (args.at(-2) !== '--startup-budget-ms') return undefined
  const raw = args.pop()
  args.pop()
  const ms = Number(raw)
  if (!win || !Number.isSafeInteger(ms) || ms < 1 || ms > 999999) throw new Error('无效的 Windows 启动预算')
  return ms
}

function parseEditions(args) {
  if (!args.length) return ['oss', 'commercial']
  const list = args[1]?.split(',') ?? []
  if (args.length !== 2 || args[0] !== '--editions' || new Set(list).size !== list.length ||
      !list.length || !list.every(item => item === 'oss' || item === 'commercial')) throw new Error('无效的打包目标')
  return list
}

function serialQueue() {
  let tail = Promise.resolve()
  return action => {
    const current = tail.then(action)
    tail = current.catch(() => {})
    return current
  }
}

// 安装保持串行；只有支持隔离挂载点的 Mac 才允许并行制盘，Windows 的启动计时独占，不让两个 GUI 争用启动资源。
async function pipeline(items, win, { extract, install, compile, pack }) {
  const installer = serialQueue()
  const disk = serialQueue()
  const startup = serialQueue()
  const jobs = items.map(async item => {
    await extract(item)
    await installer(() => install(item))
    await compile(item)
    if (win || item.isolatedDmg) return pack(item, startup)
    return disk(() => pack(item))
  })
  const errors = (await Promise.allSettled(jobs)).filter(result => result.status === 'rejected')
  if (errors.length) throw new Error(errors.map(error => error.reason.message).join('\n'))
}

function assets(dir, win, signed = false) {
  const entries = fs.readdirSync(dir)
  const names = []
  for (const ext of win ? ['.exe'] : ['.dmg', '.zip']) {
    const matches = entries.filter(name => name.endsWith(ext))
    if (matches.length !== 1) throw new Error(`${dir}: expected one ${ext}, found ${matches.length}`)
    names.push(matches[0], `${matches[0]}.blockmap`)
  }
  if (win) names.push('latest.yml', 'packaged-pi-probe.out.log')
  else names.push('latest-mac.yml')
  if (win && signed) names.push('latest.yml.sig')
  for (const name of names) {
    const file = join(dir, name)
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || !stat.size) throw new Error(`Invalid asset: ${file}`)
  }
  return names
}

// 只有同一源码快照的同版静态文件可共享。清单使用相对 POSIX 路径，拒绝链接和原生二进制。
function rendererDigest(dir) {
  const hash = createHash('sha256')
  function visit(base, prefix) {
    for (const name of fs.readdirSync(base).sort()) {
      const file = join(base, name)
      const stat = fs.lstatSync(file)
      if (stat.isDirectory()) visit(file, `${prefix}${name}/`)
      else {
        if (!stat.isFile() || /\.(node|dll|exe|dylib|so)$/i.test(name)) throw new Error(`非静态 Renderer 资源: ${file}`)
        hash.update(JSON.stringify([prefix + name, stat.size])).update(fs.readFileSync(file))
      }
    }
  }
  visit(dir, '')
  return hash.digest('hex')
}

function validateRenderer(manifest, edition, source, dir) {
  if (manifest.edition !== edition || manifest.source !== source || manifest.sha256 !== rendererDigest(dir)) {
    throw new Error(`Renderer 来源、版别或内容不匹配: ${edition}`)
  }
}

// 根据已提交的入口生成原生步骤。如将来出现复杂 shell 语法，回到原生完整命令。
function nativeSteps(script, renderer) {
  const parts = script.split(' && ')
  if (!parts.every(part => /^bun run [\w:-]+$/.test(part))) return null
  const names = parts.map(part => part.slice(8))
  const index = names.indexOf(renderer)
  const edition = renderer === 'build:renderer:commercial' ? 'commercial' : 'oss'
  if (index < 0 || names.lastIndexOf(renderer) !== index || names[index + 1] !== `verify:renderer-edition:${edition}`) return null
  // 先做独立的 CLI/Core 原生工作，留出两端重叠的时间；界面与其校验一同移动。
  const tail = ['build:cli', edition === 'oss' ? 'build:core' : 'build:core:commercial', 'build:pen-ocr', 'build:resources']
  if (names.slice(index + 2).join(',') === tail.join(',')) return [...names.slice(0, index), ...tail, ...names.slice(index, index + 2)]
  return names
}

// 远端清理前保留首测的数值，而非把 verify:startup 脚本总耗时当作启动耗时。
function captureStartup(timing, line) {
  const match = /关键耗时: main-loaded → desktop-runtime-ready (\d+)ms，spawn → desktop-runtime-ready (\d+)ms/.exec(line)
  if (match) {
    timing['startup:mainToReady'] = Number(match[1])
    timing['startup:spawnToReady'] = Number(match[2])
  }
  const entry = /spawn → 入口 (\d+)ms，入口 → main-loaded (\d+)ms/.exec(line)
  if (entry) {
    timing['startup:spawnToEntry'] = Number(entry[1])
    timing['startup:entryToMain'] = Number(entry[2])
  }
}

function run(command, args, cwd, env, log, progress) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', progress ? 'pipe' : log, log], windowsHide: true })
    if (progress) createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => {
      fs.writeSync(log, line + '\n')
      progress(line)
    })
    child.once('error', reject)
    child.once('close', (code, signal) => code === 0
      ? resolve()
      : reject(new Error(`${command} ${args.join(' ')} failed (${signal ?? code})`)))
  })
}

// 仅处理本批创建的暂存区；保留 result、分阶段日志和其他目录。
// Windows 由原生进程回收大量小文件，不经 WSL 跨文件系统逐个删除。
async function cleanStaging(root, editions, win) {
  const paths = ['source.tar']
  for (const edition of editions) {
    if (edition !== 'oss' && edition !== 'commercial') throw new Error('无效的清理目标')
    paths.push(edition, join('result', `.${edition}.partial`))
    if (win) paths.push(`tmp-${edition}`, `renderer-${edition}`)
  }
  const outcomes = await Promise.allSettled(paths.map(name =>
    fs.promises.rm(join(root, name), { recursive: true, force: true })))
  const errors = outcomes.filter(item => item.status === 'rejected')
  if (errors.length) throw new Error(errors.map(item => item.reason.message).join('\n'))
}

// out 与 result 都在本次隔离目录的同一卷上，移动产物而非再复制一份。
function collectAssets(out, result, edition, win, log, signed = false) {
  const names = assets(out, win, signed)
  const dest = join(result, `.${edition}.partial`)
  fs.mkdirSync(dest)
  for (const name of names) {
    fs.renameSync(join(out, name), join(dest, name))
    fs.writeSync(log, `${name}\n`)
  }
  fs.renameSync(dest, join(result, edition))
}

async function main() {
  const win = process.platform === 'win32'
  if (!(win && process.arch === 'x64') && !(process.platform === 'darwin' && process.arch === 'arm64')) {
    throw new Error(`Unsupported host: ${process.platform}/${process.arch}`)
  }
  const root = process.cwd()
  const result = join(root, 'result')
  fs.mkdirSync(result)
  const timings = {}
  const source = createHash('sha256').update(fs.readFileSync(join(root, 'source.tar'))).digest('hex')
  const args = process.argv.slice(2)
  const signed = win && args.at(-1) === '--signed'
  if (signed) args.pop()
  const fresh = args.at(-1) === '--fresh'
  if (fresh) args.pop()
  const startupBudgetMs = parseStartupBudget(args, win)
  const prepared = parseEditions(args).map((edition, index) => {
    const repo = join(root, edition)
    const app = join(repo, 'apps', 'electron')
    const output = edition === 'oss' ? 'out' : 'out-commercial'
    const env = { ...process.env, PROFER_ELECTRON_OUTPUT_DIR: output }
    delete env.PROFER_RENDERER_DIR
    delete env.PROFER_PREPARED_RENDERER
    if (win) {
      if (signed) delete env.PROFER_UNSIGNED_RELEASE
      env.PROFER_WINDOWS_STAGING = '1'
      env.PROFER_HOST_NODE = process.version
      if (env.LOCALAPPDATA) env.PROFER_LAYER_DIR = join(env.LOCALAPPDATA, 'ProferBuild', 'layers-v1')
      env.PROFER_FRESH_LAYERS = fresh ? '1' : '0'
      env.PROFER_WRITE_LAYERS = index === 0 ? '1' : '0'
      const temp = join(root, `tmp-${edition}`)
      fs.mkdirSync(temp)
      Object.assign(env, { TEMP: temp, TMP: temp, TMPDIR: temp })
    }
    fs.mkdirSync(repo)
    return { edition, repo, app, output, env, stages: timings[edition] = {} }
  })

  async function stage(edition, name, action) {
    const start = performance.now()
    const file = join(root, `${edition}-${name.replaceAll(':', '-')}.log`)
    console.log(`[${edition}] ${name} -> ${file}`)
    const log = fs.openSync(file, 'w')
    try {
      await action(log)
    } catch (error) {
      throw new Error(`[${edition}] ${name}: ${error.message}; see ${file}`)
    } finally {
      fs.closeSync(log)
      timings[edition][name] = Math.round(performance.now() - start)
      console.log(`[${edition}] ${name}: ${timings[edition][name]} ms`)
    }
  }

  const tar = win ? join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar'
  const extract = ({ edition, repo, env }) => stage(edition, 'extract', log =>
    run(tar, ['-xf', join(root, 'source.tar')], repo, env, log))
  const install = async ({ edition, repo, app, env }) => {
    const version = JSON.parse(fs.readFileSync(join(app, 'package.json'), 'utf8')).version
    if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Expected stable version: ${version}`)
    await stage(edition, 'install', log => run('bun', ['install', '--frozen-lockfile'], repo, env, log))
  }

  const prepareBuild = async item => {
    const { edition, app, env } = item
    const renderer = edition === 'oss' ? 'build:renderer' : 'build:renderer:commercial'
    const dist = join(app, 'dist')
    const ui = join(dist, 'renderer')
    const bun = name => stage(edition, name, log => run('bun', ['run', name], app, env, log))
    if (!win) {
      // 旧快照没有预编译协议，仍走原 dist，不重复编译。
      const distSource = fs.readFileSync(join(app, 'scripts', 'dist.ts'), 'utf8')
      if (distSource.includes('PROFER_ISOLATED_DMG')) {
        item.isolatedDmg = true
        env.PROFER_ISOLATED_DMG = '1'
        env.ELECTRON_BUILDER_COMPRESSION_LEVEL = '3'
      }
      if (!distSource.includes('PROFER_PREPARED_RENDERER')) return
      await bun(renderer)
      await bun(`verify:renderer-edition:${edition}`)
      const manifest = { source, edition, sha256: rendererDigest(ui) }
      fs.writeFileSync(join(app, 'renderer.json'), JSON.stringify(manifest))
      env.PROFER_PREPARED_RENDERER = manifest.sha256
      console.log(`PROFER_RENDERER:${edition}`)
      return
    }
    const target = edition === 'oss' ? 'build:github' : 'build:commercial'
    const steps = nativeSteps(JSON.parse(fs.readFileSync(join(app, 'package.json'), 'utf8')).scripts[target], renderer)
    const incoming = join(root, `renderer-${edition}`)
    if (!steps) await bun(target)
    else for (const step of steps) {
      // 不等待传输。若此刻没有原子提交的同版目录，直接在 Windows 运行原来的 Vite 构建。
      if (step !== renderer || !fs.existsSync(incoming)) {
        await bun(step)
        continue
      }
      await stage(edition, 'renderer:import', async log => {
        const manifest = JSON.parse(fs.readFileSync(join(incoming, 'renderer.json'), 'utf8'))
        validateRenderer(manifest, edition, source, join(incoming, 'dist', 'renderer'))
        fs.renameSync(join(incoming, 'dist', 'renderer'), ui)
        await run('node', ['scripts/check-startup-budget.mjs'], app, env, log)
      })
    }
    await stage(edition, 'sync:runtime-deps', log => run('bun', ['run', 'sync:runtime-deps'], app, env, log))
    await stage(edition, 'ensure:node-pty-helper', log => run('bun', ['run', 'ensure:node-pty-helper'], app, env, log))
  }

  const packageEdition = async ({ edition, app, output, env }, startup) => {
    if (win) {
      const args = edition === 'oss'
        ? ['--win', '--x64', '--publish', 'never']
        : ['--win', '--x64', '--config', 'electron-builder.commercial.yml', '--publish', 'never']
      const packageEnv = { ...env, ELECTRON_BUILDER_COMPRESSION_LEVEL: '1' }
      await stage(edition, 'electron-builder', log => {
        const start = performance.now()
        return run('node', ['scripts/run-electron-builder.cjs', ...args], app, packageEnv, log, line => {
          // 各检查点相对 builder 启动的时间，不叠加到总耗时中。
          const phase = line.includes('[afterPack] Profer icon') ? 'assembled'
            : /target=nsis\b/.test(line) ? 'nsis' : line.includes('building block map') ? 'blockmap' : null
          if (phase) timings[edition][`builderAt:${phase}`] = Math.round(performance.now() - start)
        })
      })
      if (signed) await stage(edition, 'sign:update-metadata', log => run('bun', ['run', 'sign:update-metadata'], app, env, log))
      await stage(edition, 'verify:release-assets', log => run('node', [
        'scripts/verify-release-assets.cjs', '--edition', edition, ...(signed ? [] : ['--unsigned']),
      ], app, env, log))
      for (const name of ['verify:packaged-core', 'verify:packaged-pi-runtime']) {
        const args = name === 'verify:packaged-core' ? ['run', name, '--target', edition] : ['run', name]
        await stage(edition, name, log => run('bun', args, app, env, log))
      }
      await startup(() => stage(edition, 'verify:startup', log => run('bun', ['run', 'verify:startup', '--app', join(output, 'win-unpacked', 'Profer.exe'), ...(startupBudgetMs ? ['--max-runtime-ready-ms', String(startupBudgetMs)] : [])], app, env, log, line => captureStartup(timings[edition], line))))
    } else {
      const script = edition === 'oss' ? 'dist:mac' : 'dist:mac-commercial'
      await stage(edition, script, log => run('bun', ['run', script], app, env, log, line => captureStartup(timings[edition], line)))
    }
    await stage(edition, 'collect', log => collectAssets(join(app, output), result, edition, win, log, signed))
    console.log(`PROFER_READY:${edition}`)
  }
  try {
    await pipeline(prepared, win, { extract, install, compile: prepareBuild, pack: packageEdition })
  } finally {
    // 所有子进程已退出，验收过的资产已有独立副本。失败只保留诊断，不保留失败安装器。
    // Mac 仍可能有 Renderer 正在上传，由编排端等传输完成后清理。
    if (win) {
      try {
        await cleanStaging(root, prepared.map(item => item.edition), true)
        console.log('PROFER_STAGING_CLEANED')
      } catch (error) { console.warn(`[清理失败] ${root}: ${error.message}`) }
    }
    fs.writeFileSync(join(result, 'timings.json'), JSON.stringify(timings, null, 2) + '\n')
  }
}

module.exports = { collectAssets, cleanStaging, parseEditions, parseStartupBudget, pipeline, assets, rendererDigest, validateRenderer, nativeSteps, captureStartup }
if (require.main === module) main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
