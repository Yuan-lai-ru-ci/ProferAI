#!/usr/bin/env node
// 新稳定版整批入口。单平台补发仍用 push-*-release；默认只验证，绝不把演练算成上线。
const fs = require('node:fs')
const { join, resolve, relative, isAbsolute } = require('node:path')
const { parseArgs, promisify } = require('node:util')
const { performance } = require('node:perf_hooks')
const { execFile, spawn } = require('node:child_process')
const { packageDesktop, options, inputs, checkAssets } = require('./package-desktop.cjs')
const { write } = require('./desktop-artifact-cache.cjs')
const { publishChannels } = require('./release-desktop-channels.cjs')
const root = resolve(__dirname, '..')
const targets = ['mac/oss', 'mac/commercial', 'windows/oss', 'windows/commercial']
const budgetMs = 900_000

function parse(args) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    host: { type: 'string' }, output: { type: 'string' }, 'started-at': { type: 'string' }, publish: { type: 'boolean' }, fresh: { type: 'boolean' },
  } })
  const [version] = positionals
  if (positionals.length !== 1 || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error('用法: bun run release:desktop X.Y.Z --host <构建机> --output <仓库外新目录> [--fresh] [--started-at ISO时间] [--publish]')
  }
  options(['--host', values.host || '', '--output', values.output || ''])
  const rel = relative(root, values.output)
  if (!rel.startsWith('../') && !isAbsolute(rel)) throw new Error('发布目录必须在仓库外')
  const startedAt = values['started-at'] === undefined ? undefined : Date.parse(values['started-at'])
  if (startedAt !== undefined && (!Number.isFinite(startedAt) || startedAt > Date.now())) throw new Error('检验开始时间必须有效且不晚于当前时间')
  return { ...values, version, startedAt, publish: !!values.publish }
}

async function command(exe, args, opts = {}) {
  const result = await promisify(execFile)(exe, args, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, ...opts })
  return result.stdout.trim()
}

// 门禁与构建用同一个干净 HEAD。单独保存测试输出，避免长日志阻塞或超出 execFile 缓冲。
async function gates(output, name, args) {
  const file = join(output, `${name}.log`)
  const fd = fs.openSync(file, 'wx')
  try {
    await new Promise((ok, fail) => {
      const child = spawn('bun', args, { cwd: root, stdio: ['ignore', fd, fd] })
      child.once('error', fail)
      child.once('close', code => code === 0 ? ok() : fail(new Error(`${name} 不通过，见 ${file}`)))
    })
  } finally { fs.closeSync(fd) }
}

function assertReady(receipt, dir, source, signed) {
  const { platform, edition, commit, version, signing } = receipt.identity
  const id = `${platform}/${edition}`
  if (!targets.includes(id) || commit !== source.commit || version !== source.version) throw new Error(`非本次提交或版别：${id}`)
  if (signed && platform === 'windows' && signing !== 'authenticode') throw new Error('拒绝发布未签名 Windows 包')
  const names = checkAssets(dir, platform, edition, version, signing)
  if (Object.keys(receipt.files).length !== names.length || names.some(name => !receipt.files[name]?.sha512)) throw new Error(`验收凭证不完整：${id}`)
  return id
}

function assertNativeReport(report, accepted) {
  if (!report.success) throw new Error('四包未全部通过')
  for (const id of targets) {
    const [platform, edition] = id.split('/')
    const info = report.targets[id]
    const ms = report.timings[platform]?.[edition]
    if (info?.status !== 'built' || accepted.get(id) !== info.receipt || info.receipt.batch !== report.batch) throw new Error(`不是本批验收资产：${id}`)
    for (const metric of ['spawnToReady', 'mainToReady']) {
      const value = ms?.[`startup:${metric}`]
      if (!Number.isFinite(value) || value < 0 || value > 5000) throw new Error(`${id} 首次启动 ${metric} 缺失或超过 5000ms`)
    }
    if (platform === 'windows' && !['sign:update-metadata', 'verify:release-assets', 'verify:packaged-core', 'verify:packaged-pi-runtime', 'verify:startup'].every(key => Object.hasOwn(ms, key))) {
      throw new Error(`${id} 签名或原生验证记录不完整`)
    }
  }
}

async function together(actions) {
  const results = await Promise.allSettled(actions)
  const errors = results.filter(r => r.status === 'rejected').map(r => r.reason.message)
  if (errors.length) throw new Error(errors.join('\n'))
  return results.map(r => r.value)
}

async function release(opts, api, now = () => performance.now()) {
  const started = now()
  const wallStart = Date.now()
  const priorMs = wallStart - (opts.startedAt ?? wallStart)
  const elapsed = () => priorMs + now() - started
  const report = { startedAt: new Date(wallStart - priorMs).toISOString(), priorMs, version: opts.version, mode: opts.publish ? 'publish' : 'verify',
    budgetMs, success: false, online: false, stages: {} }
  const stage = async (name, action) => {
    const startMs = elapsed()
    const entry = report.stages[name] = { startMs, success: false }
    console.log(`[${(startMs / 1000).toFixed(1)}s] ${name}`)
    try {
      const result = await action()
      entry.success = true
      return result
    } catch (error) { entry.error = error.message; throw error }
    finally { entry.durationMs = elapsed() - startMs }
  }
  fs.mkdirSync(resolve(opts.output, '..'), { recursive: true })
  fs.mkdirSync(opts.output)
  const accepted = new Map(), uploads = []
  let staging = false
  try {
    if (opts.publish && priorMs >= budgetMs) throw new Error('前序检验已耗尽 900 秒预算，未启动构建')
    const source = await stage('preflight', api.preflight)
    if (source.version !== opts.version) throw new Error('版本与源码不一致')
    report.commit = source.commit
    // 不在不同平台重复执行全仓门禁；只对隔离快照做两端原生构建。
    const checks = together([stage('typecheck', api.typecheck), stage('tests', api.tests)])
    const prepare = opts.publish ? checks.then(() => stage('private-stage', async () => {
      await api.prepare()
      staging = true
    })) : checks
    const onVerified = (receipt, dir) => {
      if (!opts.publish) return
      const id = assertReady(receipt, dir, source, true)
      if (accepted.has(id)) throw new Error(`重复验收：${id}`)
      accepted.set(id, receipt)
      // 仅传私有临时区，不创建 tag/Release、不切换更新源；回收构建目录与传输重叠。
      const transfer = prepare.then(() => stage(`stage/${id}`, () => api.upload(receipt, dir)))
      transfer.catch(() => {}) // 在下方汇合，避免某一宿主早失败时丢失原始错误。
      uploads.push(transfer)
    }
    const pack = stage('package', () => api.pack(source, onVerified))
    const [built] = await together([pack, prepare])
    if (!built?.success) throw new Error('四包未全部通过')
    if (opts.publish) {
      await together(uploads)
      assertNativeReport(built, accepted)
      await stage('recheck', () => api.recheck(source))
      if (elapsed() >= budgetMs) throw new Error('提交发布前已耗尽 900 秒预算，未创建 tag 或切换线上版本')
      // 一旦进入公开切换，不能用 900s 定时杀进程留下半发布状态。
      await api.publish(source, async (name, action) => {
        if (name === 'tag-and-draft' && elapsed() >= budgetMs) throw new Error('暂存核验后已超时，未创建 tag 或切换线上版本')
        return stage(name, action)
      })
      await stage('online-check', api.verify)
      report.onlineMs = elapsed()
      report.online = true
    }
    report.success = true
  } catch (error) { report.error = error.message; throw error }
  finally {
    await Promise.allSettled(uploads)
    if (staging) {
      try { await stage('cleanup', api.cleanup) }
      catch (error) { report.cleanupError = error.message; console.warn(`清理失败：${error.message}`) }
    }
    report.totalMs = elapsed()
    report.metBudget = report.online && report.totalMs <= budgetMs
    report.activated = { feed: !!report.stages['activate-feed']?.success, github: !!report.stages['activate-github']?.success }
    write(join(opts.output, 'release-report.json'), report)
    console.log(`${report.online ? '已上线并核验' : report.success ? '仅验包，未发布' : '未完成'}，总耗时 ${(report.totalMs / 1000).toFixed(2)}s，报告：${opts.output}/release-report.json`)
  }
  if (report.online && !report.metBudget) throw new Error('已上线并通过核验，但端到端超过 900 秒；不要重复发布')
  return report
}

module.exports = { release, parse, assertNativeReport, assertReady, together }

function production(opts) {
  const { output, version, host, publish } = opts
  const tag = `v${version}`
  const git = (...args) => command('git', args)
  const channels = publish ? publishChannels({ version, output, command, together }) : {}
  const checkSource = async source => {
    if (await git('status', '--porcelain') || await git('rev-parse', 'HEAD') !== source.commit) throw new Error('工作树不干净或提交已变化，停止发布')
    if (publish) {
      if (await git('rev-parse', '--abbrev-ref', 'HEAD') !== 'main') throw new Error('仅在 main 上正式发布')
      if (await git('tag', '--list', tag) || await git('ls-remote', '--tags', 'origin', `refs/tags/${tag}`)) throw new Error('版本 tag 已存在，请走补发流程，不覆盖')
    }
  }
  return {
    ...channels,
    preflight: async () => {
      if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('请在 macOS arm64 上运行')
      if (await git('status', '--porcelain')) throw new Error('工作树不干净；不允许把未提交的测试结果与 HEAD 混用')
      const source = inputs(host)
      if (source.version !== version || require('../apps/electron/resources/CHANGELOG.json').releases[0]?.version !== version) throw new Error('版本三件套不匹配')
      if (publish) {
        if (!fs.readFileSync(join(root, 'release-notes', `${tag}.md`), 'utf8').trim()) throw new Error('缺少发布说明')
        await command('node', ['scripts/verify-release-preflight.cjs', version, '--new-release-only'])
        await checkSource(source)
        // 仅检查 Windows 本机签名配置是否齐备，不回传或打印签名材料。
        const check = `const e=process.env;process.exit(e.CSC_LINK&&e.CSC_KEY_PASSWORD&&(e.PROFER_UPDATE_METADATA_PRIVATE_KEY||e.PROFER_UPDATE_METADATA_PRIVATE_KEY_FILE)?0:1)`
        await together([channels.preflight(), command('ssh', ['-T', '-o', 'BatchMode=yes', host,
          `cd /mnt/d && /mnt/c/Windows/System32/cmd.exe /d /c node -e "${check}"`])
          .catch(() => { throw new Error('Windows 签名环境未就绪，停止正式构建') })])
      }
      return source
    },
    recheck: checkSource,
    typecheck: () => gates(output, 'typecheck', ['run', 'typecheck']),
    tests: () => gates(output, 'tests', ['test', '--isolate', '--timeout', '30000']),
    pack: (source, onVerified) => packageDesktop({ host, output: join(output, 'packages'), fresh: opts.fresh, signed: publish },
      { inputs: () => source, onVerified }),
  }
}

if (require.main === module) {
  const opts = parse(process.argv.slice(2))
  release(opts, production(opts)).catch(error => { console.error(error.message); process.exitCode = 1 })
}
