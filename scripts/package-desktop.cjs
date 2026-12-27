const { createInterface } = require('node:readline')
const os = require('node:os')
const { verifyWindows } = require('./verify-windows-artifacts-portable.cjs')
const { digest, openCache, read, write } = require('./desktop-artifact-cache.cjs')
const fs = require('node:fs')
const path = require('node:path')
const { randomBytes, createHash } = require('node:crypto')
const { execFileSync, spawn } = require('node:child_process')
const { parseArgs } = require('node:util')

const root = path.resolve(__dirname, '..')
const worker = 'package-desktop-host.cjs'
const { cleanStaging } = require('./package-desktop-host.cjs')

function options(args) {
  const { values } = parseArgs({ args, options: { fresh: { type: 'boolean' }, host: { type: 'string' }, output: { type: 'string' }, 'startup-budget-ms': { type: 'string' } } })
  if (!values.host || !/^[\w][\w.@-]*$/.test(values.host) || !path.isAbsolute(values.output || '')) {
    throw new Error('用法: bun run dist:desktop --host <SSH 主机> --output <新批次绝对路径> [--fresh] [--startup-budget-ms <毫秒>]')
  }
  const budget = values['startup-budget-ms']
  if (budget !== undefined && !/^[1-9]\d{0,5}$/.test(budget)) throw new Error('--startup-budget-ms 必须是 1–999999 的整数')
  return { ...values, ...(budget !== undefined && { startupBudgetMs: Number(budget) }) }
}

function checkAssets(dir, platform, edition, version, signing) {
  const commercial = edition === 'commercial'
  const product = commercial ? 'Profer-Commercial' : 'Profer'
  const arm = `${product}-${version}-arm64`
  const withMap = name => [name, `${name}.blockmap`]
  const expected = platform === 'mac'
    ? ['latest-mac.yml', ...withMap(`${arm}.dmg`), ...withMap(`${arm}${commercial ? '' : '-mac'}.zip`)]
    : ['latest.yml', 'packaged-pi-probe.out.log', ...withMap(`${product}-Setup-${version}.exe`)]
  if (platform === 'windows' && signing === 'authenticode') expected.push('latest.yml.sig')
  const files = fs.readdirSync(dir)
  for (const name of expected) {
    const file = path.join(dir, name)
    if (!files.includes(name)) throw new Error(`缺少 ${file}`)
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || !stat.size) throw new Error(`无效资产 ${file}`)
  }
  if (files.length !== expected.length) throw new Error(`${dir} 多余资产: ${files.filter(f => !expected.includes(f))}`)
  return expected
}

async function verifyMac(dir, names, version) {
  // 只解析 electron-builder 生成的 files 列表，不能把顶层 sha512 当成第二项。
  const text = fs.readFileSync(path.join(dir, 'latest-mac.yml'), 'utf8').replaceAll('\r\n', '\n')
  const list = /^files:\n((?: +[^\n]+(?:\n|$))+)/m.exec(text)?.[1] || ''
  const entries = list.split(/^  - /m).slice(1)
  if (/^version: (\S+)$/m.exec(text)?.[1] !== version || entries.length !== 2) {
    throw new Error(`${dir}/latest-mac.yml 版本或 files 数量不符`)
  }
  const hashes = {}
  for (const name of names) {
    const entry = entries.find(item => item.startsWith(`url: ${name}\n`))
    if (!entry) throw new Error(`latest-mac.yml 缺少 url: ${name}`)
    const file = path.join(dir, name)
    if (Number(/^    size: (\d+)$/m.exec(entry)?.[1]) !== fs.statSync(file).size) {
      throw new Error(`${file} size 不匹配`)
    }
    const hash = createHash('sha512')
    for await (const chunk of fs.createReadStream(file, { highWaterMark: 1024 * 1024 })) hash.update(chunk)
    hashes[name] = hash.digest('base64')
    if (hashes[name] !== /^    sha512: (\S+)$/m.exec(entry)?.[1]) {
      throw new Error(`${file} SHA-512 不匹配`)
    }
  }
  return hashes
}

function checkTime(seconds) {
  if (seconds > 1200) throw new Error(`打包回传校验超出 1200 秒：${seconds} 秒`)
}

const editions = ['oss', 'commercial']
const platforms = ['mac', 'windows']
const ssh = ['-T', '-o', 'BatchMode=yes']
const cmd = '/mnt/c/Windows/System32/cmd.exe /d /c'
const namesFor = (dir, { platform, edition, version, signing }) => checkAssets(dir, platform, edition, version, signing)

// 复用验包时得到的大文件摘要，避免再读几 GB。清单也覆盖 blockmap、元数据和探针日志。
async function verifyTarget(dir, target) {
  const names = namesFor(dir, target)
  const hashes = {}
  if (target.platform === 'mac') {
    Object.assign(hashes, await verifyMac(dir, names.filter(name => /\.(dmg|zip)$/.test(name)), target.version))
  } else {
    const exe = names.find(name => name.endsWith('.exe'))
    hashes[exe] = await verifyWindows(dir, {
      expectedVersion: target.version, expectedName: exe, unsignedRelease: target.signing !== 'authenticode', log: () => {},
    })
  }
  return Object.fromEntries(names.map(name => {
    const file = path.join(dir, name)
    const sha512 = hashes[name] ?? createHash('sha512').update(fs.readFileSync(file)).digest('base64')
    return [name, { size: fs.statSync(file).size, sha512 }]
  }))
}

function run(cwd, command, args, onReady, onRenderer) {
  const log = path.join(cwd, 'dispatch.log')
  return new Promise((resolve, reject) => {
    const fd = fs.openSync(log, 'a')
    let child
    try {
      child = spawn(command, args, { cwd, stdio: ['ignore', onReady ? 'pipe' : fd, fd], env: { ...process.env, COPYFILE_DISABLE: '1' } })
    } finally {
      fs.closeSync(fd)
    }
    child.once('error', reject)
    if (onReady) {
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
      lines.on('line', line => {
        fs.appendFileSync(log, line + '\n')
        const match = /^PROFER_READY:(oss|commercial)$/.exec(line)
        if (match) onReady(match[1])
        const renderer = /^PROFER_RENDERER:(oss|commercial)$/.exec(line)
        if (renderer) onRenderer?.(renderer[1])
      })
    }
    child.once('close', (code, signal) => code === 0 ? resolve() : reject(new Error(`${command} 退出 ${signal || code}，见 ${log}`)))
  })
}

function toolchains(host) {
  const output = (command, args) => execFileSync(command, args, { encoding: 'utf8' }).trim()
  const mac = [process.platform, process.arch, process.version, os.release(), output('bun', ['--version']), output('xcrun', ['swiftc', '--version'])]
  const query = `cd /mnt/d && ${cmd} node -p "JSON.stringify([process.platform,process.arch,process.version,require('os').release()])" && ${cmd} bun --version`
  const [node, bun] = output('ssh', [...ssh, host, query]).split(/\r?\n/)
  const win = JSON.parse(node)
  if (win[0] !== 'win32' || win[1] !== 'x64' || !/^\d+\.\d+\.\d+/.test(bun)) throw new Error('Windows 构建宿主或工具版本无效')
  return { mac, windows: [host, ...win, bun] }
}

// 首版按完整提交失效。身份中还包括实际从工作树加载的编排脚本，不以版本号猜测源码是否相同。
function inputs(host) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  const commit = git('rev-parse', '--verify', 'HEAD')
  const source = file => git('show', `${commit}:${file}`)
  const version = JSON.parse(source('apps/electron/package.json')).version
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('仅支持稳定版')
  const coreVersion = JSON.parse(source('apps/core/package.json')).version
  if (source('apps/core/src/index.ts').match(/const VERSION = '([^']+)'/)?.[1] !== coreVersion) throw new Error('Core /identity 版本不一致')
  const scripts = [worker, 'package-desktop.cjs', 'desktop-artifact-cache.cjs', 'verify-windows-artifacts-portable.cjs']
    .map(file => digest(fs.readFileSync(path.join(__dirname, file))))
  return { commit, version, scripts, tools: toolchains(host), cacheDir: git('rev-parse', '--path-format=absolute', '--git-path', 'profer-desktop-v1') }
}

function windowsTransport(host, remote, mac, dir, fresh, signed, startupBudgetMs) {
  // remote 只由本次随机 ID 生成，edition 只接受已计划的两个枚举值。
  const pipe = (script, command) => run(dir, '/bin/bash', ['-o', 'pipefail', '-c', script, 'dist', host, command, mac, worker])
  const remoteRun = (command, onReady) => run(dir, 'ssh', [...ssh, host, command], onReady)
  return {
    upload: () => pipe('tar -C "$3" -cf - source.tar "$4" | ssh -T -o BatchMode=yes "$1" "$2"', `mkdir ${remote} && cd ${remote} && tar -xf -`),
    build: (missing, ready) => remoteRun(`cd ${remote} && exec ${cmd} node ${worker} --editions ${missing.join(',')}${fresh ? ' --fresh' : ''}${signed ? ' --signed' : ''}${startupBudgetMs ? ` --startup-budget-ms ${startupBudgetMs}` : ''}`, ready),
    renderer: edition => {
      const name = `renderer-${edition}`
      const command = `cd ${remote} && mkdir .${name} && tar -C .${name} -xf - && mv .${name} ${name}`
      return pipe(`tar -C "$3/host/${edition}/apps/electron" -cf - renderer.json dist/renderer | ssh -T -o BatchMode=yes "$1" "$2"`, command)
    },
    receive: file => pipe('ssh -T -o BatchMode=yes "$1" "$2" | tar -xf -', `cd ${remote} && tar -cf - result/${file}`),
    diagnostics: () => pipe('ssh -T -o BatchMode=yes "$1" "$2" | tar -xf -',
      `cd ${remote} && tar -cf - -- *.log`),
    cleanup: () => remoteRun(`rm -rf -- ${remote}`),
  }
}

// host 逐版发布已通过原生检查的结果。每个目标独立验收，另一版失败不丢弃已通过的工作。
async function dispatch({ missing, build, accept }) {
  const pending = new Map()
  const errors = []
  function ready(edition) {
    if (!missing.includes(edition) || pending.has(edition)) {
      errors.push(`意外的就绪事件 ${edition}`)
      return
    }
    pending.set(edition, accept(edition).catch(error => errors.push(`${edition}: ${error.message}`)))
  }
  try {
    await build(missing, ready)
  } catch (error) {
    errors.push(error.message)
  }
  await Promise.all(pending.values())
  for (const edition of missing) if (!pending.has(edition)) errors.push(`缺少就绪事件 ${edition}`)
  if (errors.length) throw new Error(errors.join('\n'))
}

async function packageDesktop({ host, output, fresh, signed = false, startupBudgetMs }, services = {}) {
  const started = performance.now()
  const elapsed = () => (performance.now() - started) / 1000
  const batch = randomBytes(6).toString('hex')
  const remote = `/mnt/d/pf-${batch}`
  const report = { success: false, batch, host, remote, timings: {}, completedSeconds: {}, targets: {}, stages: {} }
  const stage = async (name, action) => {
    const at = performance.now()
    const entry = report.stages[name] = { startMs: Math.round(at - started), success: false }
    try {
      const value = await action()
      entry.success = true
      return value
    } finally {
      entry.durationMs = Math.round(performance.now() - at)
    }
  }
  fs.mkdirSync(path.dirname(output), { recursive: true })
  fs.mkdirSync(output)
  const mac = path.join(output, 'mac')
  const windows = path.join(output, 'windows')
  const transport = services.transport ?? windowsTransport(host, remote, mac, windows, fresh, signed, startupBudgetMs)
  let cache, localWork
  async function cleanLocal() {
    try {
      if (localWork) {
        await stage('mac/cleanup', () => cleanStaging(path.join(mac, 'host'), localWork, false))
        report.macCleanup = 'ok'
      }
    } catch (error) {
      report.macCleanup = error.message
      console.warn(`本地清理失败: ${mac}，${error.message}`)
    }
  }
  try {
    const { commit, version, scripts, tools, cacheDir } = await stage('preflight', () => (services.inputs ?? inputs)(host))
    Object.assign(report, { commit, version, tools, fresh: !!fresh, ...(startupBudgetMs && { windowsStartupBudgetMs: Number(startupBudgetMs) }) })
    console.log(`源码: git archive ${commit} (${version})，不含业务 WIP；编排脚本取自工作树。\n本机: ${output}`)
    // 外部签名配置不可仅凭版本识别，不缓存这类构建。
    if (!signed && !process.env.CSC_LINK && !process.env.WIN_CSC_LINK) cache = openCache(cacheDir)
    const missing = { mac: [], windows: [] }
    const targetFor = (platform, edition) => ({ commit, version, platform, edition, scripts, tools: platform === 'windows' ? [tools.windows, tools.mac] : tools.mac,
      ...(platform === 'windows' && startupBudgetMs && { startupBudgetMs: Number(startupBudgetMs) }),
      signing: platform === 'mac' ? process.env.PROFER_EXPECT_MAC_SIGNATURE_MODE || 'ad-hoc' : signed ? 'authenticode' : 'unsigned' })
    for (const platform of platforms) {
      const result = path.join(output, platform, 'result')
      fs.mkdirSync(result, { recursive: true })
      for (const edition of editions) {
        const id = `${platform}/${edition}`
        const target = targetFor(platform, edition)
        const info = report.targets[id] = { status: 'pending' }
        if (cache && !fresh) {
          try {
            const hit = await stage(`${id}/restore`, () => cache.restore(target, path.join(result, edition), namesFor, verifyTarget))
            if (hit) {
              Object.assign(info, { status: 'reused', receipt: hit, recheckedAt: new Date().toISOString() })
              continue
            }
          } catch (error) {
            info.rejected = error.message
            console.warn(`${id} 缓存未通过复验，重新构建: ${error.message}`)
          }
        }
        missing[platform].push(edition)
      }
    }
    if (missing.mac.length || missing.windows.length) {
      fs.copyFileSync(path.join(__dirname, worker), path.join(mac, worker))
      const archive = path.join(mac, 'source.tar')
      await stage('archive', () => services.archive ? services.archive(archive) :
        execFileSync('git', ['archive', '--format=tar', '-o', archive, commit], { cwd: root }))
    }
    // 共享上传的完成事件；静态目录与源码分开发送，Windows 安装和原生编译无需等待 Vite。
    const upload = missing.windows.length ? stage('windows/upload', transport.upload) : null
    const transfers = new Map()
    function sendRenderer(edition) {
      if (!transport.renderer || !missing.windows.includes(edition) || transfers.has(edition)) return
      const transfer = upload.then(() => stage(`windows/${edition}/renderer-upload`, () => transport.renderer(edition)))
        .catch(error => { report.targets[`windows/${edition}`].transferError = error.message })
      transfers.set(edition, transfer)
    }
    async function platformBuild(platform) {
      const win = platform === 'windows'
      const result = path.join(output, platform, 'result')
      const timingFile = path.join(result, 'timings.json')
      const planned = missing[platform]
      try {
        if (!planned.length) {
          write(timingFile, {})
          return
        }
        if (win) await upload
        // 本地 worker 需要尚未创建的 result 目录，已命中资产在独立目录等待合并。
        const hostDir = path.join(mac, 'host')
        if (!win) {
          fs.mkdirSync(hostDir)
          localWork = planned
          for (const file of ['source.tar', worker]) fs.copyFileSync(path.join(mac, file), path.join(hostDir, file))
        }
        const build = win ? transport.build : services.macBuild ?? ((list, ready) =>
          run(hostDir, process.execPath, [worker, '--editions', list.join(',')], ready, sendRenderer))
        try {
          await dispatch({ missing: planned, build: (list, ready) => stage(`${platform}/host`, () => build(list, ready)),
            accept: async edition => {
              const id = `${platform}/${edition}`
              const dest = path.join(result, edition)
              if (win) await stage(`${id}/download`, () => transport.receive(edition))
              else fs.renameSync(path.join(hostDir, 'result', edition), dest)
              const identity = targetFor(platform, edition)
              const files = await stage(`${id}/verify`, () => verifyTarget(dest, identity))
              const receipt = { batch, identity, files, verifiedAt: new Date().toISOString() }
              Object.assign(report.targets[id], { status: 'built', receipt })
              // 已验收的文件不在工作树内，可在宿主回收暂存时并行传输到私有暂存区。
              services.onVerified?.(receipt, dest)
              if (cache) await stage(`${id}/store`, () => cache.store(dest, receipt))
            },
          })
        } finally {
          try {
            if (win) await stage('windows/timings', () => transport.receive('timings.json'))
            else fs.renameSync(path.join(hostDir, 'result', 'timings.json'), timingFile)
          } catch (error) {
            report[`${platform}TimingError`] = error.message
          }
        }
      } finally {
        report.timings[platform] = fs.existsSync(timingFile) ? read(timingFile) : {}
        report.completedSeconds[platform] = elapsed()
      }
    }
    // Mac 原生进程退出后不会再产生新传输；等已有读者结束即可回收，不必等 Windows 制包。
    const outcomes = await Promise.allSettled(platforms.map(async platform => {
      try { await platformBuild(platform) }
      finally {
        if (platform === 'mac') {
          await Promise.all(transfers.values())
          await cleanLocal()
        }
      }
    }))
    const errors = outcomes.filter(r => r.status === 'rejected').map(r => r.reason.message)
    // 仅在确认原生任务收尾后收集日志。SSH 中断或回传失败时保留远端 result 以便恢复。
    const windowsFailed = outcomes[platforms.indexOf('windows')].status === 'rejected'
    if (windowsFailed && transport.diagnostics && !report.windowsTimingError &&
        missing.windows.every(edition => report.timings.windows?.[edition])) {
      try { await stage('windows/diagnostics', transport.diagnostics) }
      catch (error) { report.diagnosticsError = error.message }
    }
    if (missing.windows.length && !windowsFailed) {
      try {
        await stage('windows/cleanup', transport.cleanup)
        report.windowsCleanup = 'ok'
      } catch (error) {
        report.windowsCleanup = error.message
        console.warn(`远端清理失败: ${remote}，${error.message}`)
      }
    }
    if (errors.length) throw new Error(errors.join('\n'))
    checkTime(elapsed())
    report.success = true
    return report
  } catch (error) {
    report.error = error.message
    throw error
  } finally {
    try { fs.rmSync(path.join(mac, 'source.tar'), { force: true }) }
    catch (error) {
      report.macCleanup = error.message
      console.warn(`本地归档清理失败: ${mac}，${error.message}`)
    }
    try { cache?.close() } catch (error) { report.cacheCleanupError = error.message }
    report.totalSeconds = elapsed()
    write(path.join(output, 'report.json'), report)
    console.log(`总耗时 ${report.totalSeconds.toFixed(3)} 秒，报告: ${output}/report.json`)
  }
}

async function main() {
  const opts = options(process.argv.slice(2))
  if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('请在 macOS arm64 上运行')
  await packageDesktop(opts)
}

module.exports = { options, checkAssets, checkTime, verifyMac, verifyTarget, dispatch, inputs, packageDesktop }
if (require.main === module) main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
