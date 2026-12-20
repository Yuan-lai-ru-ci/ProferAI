const started = performance.now()
const fs = require('node:fs')
const path = require('node:path')
const { randomBytes, createHash } = require('node:crypto')
const { execFileSync, spawn } = require('node:child_process')
const { parseArgs } = require('node:util')

const root = path.resolve(__dirname, '..')
const worker = 'package-desktop-host.cjs'

function options(args) {
  const { values } = parseArgs({ args, options: { host: { type: 'string' }, output: { type: 'string' } } })
  if (!values.host || !/^[\w][\w.@-]*$/.test(values.host) || !path.isAbsolute(values.output || '')) {
    throw new Error('用法: bun run dist:desktop --host <SSH 主机> --output <新批次绝对路径>')
  }
  return values
}

function checkAssets(dir, platform, edition, version) {
  const commercial = edition === 'commercial'
  const product = commercial ? 'Profer-Commercial' : 'Profer'
  const arm = `${product}-${version}-arm64`
  const withMap = name => [name, `${name}.blockmap`]
  const expected = platform === 'mac'
    ? ['latest-mac.yml', ...withMap(`${arm}.dmg`), ...withMap(`${arm}${commercial ? '' : '-mac'}.zip`)]
    : ['latest.yml', 'packaged-pi-probe.out.log', ...withMap(`${product}-Setup-${version}.exe`)]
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
  for (const name of names) {
    const entry = entries.find(item => item.startsWith(`url: ${name}\n`))
    if (!entry) throw new Error(`latest-mac.yml 缺少 url: ${name}`)
    const file = path.join(dir, name)
    if (Number(/^    size: (\d+)$/m.exec(entry)?.[1]) !== fs.statSync(file).size) {
      throw new Error(`${file} size 不匹配`)
    }
    const hash = createHash('sha512')
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk)
    if (hash.digest('base64') !== /^    sha512: (\S+)$/m.exec(entry)?.[1]) {
      throw new Error(`${file} SHA-512 不匹配`)
    }
  }
}

function checkTime(seconds) {
  if (seconds > 1200) throw new Error(`打包回传校验超出 1200 秒：${seconds} 秒`)
}

function run(cwd, command, args) {
  const log = path.join(cwd, 'dispatch.log')
  return new Promise((resolve, reject) => {
    const fd = fs.openSync(log, 'a')
    try {
      const child = spawn(command, args, { cwd, stdio: ['ignore', fd, fd], env: { ...process.env, COPYFILE_DISABLE: '1' } })
      child.on('error', reject)
      child.on('close', (code, signal) => code === 0 ? resolve() : reject(new Error(`${command} 退出 ${signal || code}，见 ${log}`)))
    } finally {
      fs.closeSync(fd)
    }
  })
}

async function windowsBuild(mac, windows, host, remote) {
  // 仅传入受控参数；pipefail 同时检查 tar 与 SSH。构建输出与二进制回传分开。
  const pipe = (script, cmd) => run(windows, '/bin/bash', ['-o', 'pipefail', '-c', script, 'dist', host, cmd, mac, worker])
  await pipe('tar -C "$3" -cf - source.tar "$4" | ssh -T -o BatchMode=yes "$1" "$2"',
    `mkdir ${remote} && cd ${remote} && tar -xf -`)
  await run(windows, 'ssh', ['-T', '-o', 'BatchMode=yes', host,
    `cd ${remote} && exec /mnt/c/Windows/System32/cmd.exe /d /c node ${worker}`])
  await pipe('ssh -T -o BatchMode=yes "$1" "$2" | tar -xf -', `cd ${remote} && tar -cf - result`)
  // 产物已回传，删除本批次远端目录；两份 node_modules 与 out 留在 D: 盘会无限累积。
  // 失败批次不会走到这里，现场日志与中间产物保留用于排障。
  // verify:startup 刚启动过 win-unpacked 里的 Profer.exe，句柄释放有延迟，失败后重试一次。
  let cleanup = 'ok'
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await run(windows, 'ssh', ['-T', '-o', 'BatchMode=yes', host, `rm -rf ${remote}`])
      cleanup = 'ok'
      break
    } catch (error) {
      cleanup = error.message
      if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 2000))
    }
  }
  if (cleanup !== 'ok') console.warn(`远端批次目录清理失败（产物已回传，可手动删除 ${remote}）：${cleanup}`)
  return { cleanup }
}

async function main() {
  const { host, output } = options(process.argv.slice(2))
  if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('请在 macOS arm64 上运行')
  fs.mkdirSync(path.dirname(output), { recursive: true })
  fs.mkdirSync(output)
  const mac = path.join(output, 'mac')
  const windows = path.join(output, 'windows')
  const remote = `/mnt/d/pf-${randomBytes(6).toString('hex')}`
  const report = { success: false, host, remote, timings: {}, completedSeconds: {} }
  const elapsed = () => (performance.now() - started) / 1000
  try {
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
    const commit = report.commit = git('rev-parse', '--verify', 'HEAD')
    const version = report.version = JSON.parse(git('show', `${commit}:apps/electron/package.json`)).version
    console.log(`源码: git archive HEAD ${commit} (${version})，不含业务 WIP；打包脚本取自工作树。\n本机: ${output}\n远端: ${host}:${remote}`)
    if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('仅支持稳定版')
    fs.mkdirSync(mac)
    fs.mkdirSync(windows)
    fs.copyFileSync(path.join(__dirname, worker), path.join(mac, worker))
    git('archive', '--format=tar', '-o', path.join(mac, 'source.tar'), commit)
    const results = await Promise.allSettled([
      windowsBuild(mac, windows, host, remote).then(result => {
        report.completedSeconds.windows = elapsed()
        report.windowsCleanup = result.cleanup
      }),
      run(mac, process.execPath, [worker]).then(() => { report.completedSeconds.mac = elapsed() }),
    ])
    const failures = results.filter(r => r.status === 'rejected')
    if (failures.length) throw new Error(failures.map(r => r.reason.message).join('\n'))
    for (const [platform, dir] of Object.entries({ mac, windows })) {
      const result = path.join(dir, 'result')
      report.timings[platform] = JSON.parse(fs.readFileSync(path.join(result, 'timings.json'), 'utf8'))
      for (const edition of ['oss', 'commercial']) {
        const assets = path.join(result, edition)
        const expected = checkAssets(assets, platform, edition, version)
        if (platform === 'mac') {
          await verifyMac(assets, expected.filter(name => /\.(zip|dmg)$/.test(name)), version)
        } else {
          const verify = path.join(mac, edition, 'scripts/verify-windows-artifacts-portable.cjs')
          await run(windows, process.execPath, [verify, '--dir', assets, '--unsigned'])
        }
      }
    }
    report.totalSeconds = elapsed()
    checkTime(report.totalSeconds)
    report.success = true
  } catch (error) {
    report.error = error.message
    throw error
  } finally {
    report.totalSeconds ??= elapsed()
    fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n')
    console.log(`总耗时 ${report.totalSeconds.toFixed(3)} 秒，报告: ${output}/report.json`)
  }
}

module.exports = { options, checkAssets, checkTime, verifyMac }
if (require.main === module) main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
