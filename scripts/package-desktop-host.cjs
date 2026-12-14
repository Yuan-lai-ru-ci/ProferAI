// Copied into the batch directory; must run with Node before dependencies exist.
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const { join } = require('node:path')
const { performance } = require('node:perf_hooks')

function checks(win, edition) {
  const commercial = edition === 'commercial'
  if (!win) return [[commercial ? 'dist:mac-commercial' : 'dist:mac']]
  return [
    [commercial ? 'dist:win-commercial' : 'dist:win-github'],
    ['verify:release-assets', '--edition', edition],
    ['verify:packaged-core', '--target', edition],
    ['verify:packaged-pi-runtime', '--edition', edition],
    ['verify:startup'],
  ]
}

function assets(dir, win) {
  const entries = fs.readdirSync(dir)
  const names = []
  for (const ext of win ? ['.exe'] : ['.dmg', '.zip']) {
    const matches = entries.filter(name => name.endsWith(ext))
    if (matches.length !== 1) throw new Error(`${dir}: expected one ${ext}, found ${matches.length}`)
    names.push(matches[0], `${matches[0]}.blockmap`)
  }
  if (win) names.push('latest.yml', 'packaged-pi-probe.out.log')
  else names.push('latest-mac.yml')
  for (const name of names) {
    const file = join(dir, name)
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || !stat.size) throw new Error(`Invalid asset: ${file}`)
  }
  return names
}

function run(command, args, cwd, env, log) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', log, log], windowsHide: true })
    child.once('error', reject)
    child.once('close', (code, signal) => code === 0
      ? resolve()
      : reject(new Error(`${command} ${args.join(' ')} failed (${signal ?? code})`)))
  })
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
  const prepared = ['oss', 'commercial'].map(edition => {
    const repo = join(root, edition)
    const app = join(repo, 'apps', 'electron')
    const output = edition === 'oss' ? 'out' : 'out-commercial'
    const env = { ...process.env, PROFER_ELECTRON_OUTPUT_DIR: output }
    if (win) {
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
  await Promise.all(prepared.map(({ edition, repo, env }) => stage(edition, 'extract', log =>
    run(tar, ['-xf', join(root, 'source.tar')], repo, env, log),
  )))
  for (const { edition, repo, app, env } of prepared) {
    const version = JSON.parse(fs.readFileSync(join(app, 'package.json'), 'utf8')).version
    if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Expected stable version: ${version}`)
    await stage(edition, 'install', log => run('bun', ['install', '--frozen-lockfile'], repo, env, log))
  }

  const prepareBuild = async ({ edition, app, env }) => {
    if (!win) return
    const target = edition === 'oss' ? 'build:github' : 'build:commercial'
    await stage(edition, 'compile', log => run('bun', ['run', target], app, env, log))
    await stage(edition, 'sync:runtime-deps', log => run('bun', ['run', 'sync:runtime-deps'], app, env, log))
    await stage(edition, 'ensure:node-pty-helper', log => run('bun', ['run', 'ensure:node-pty-helper'], app, env, log))
  }
  await Promise.all(prepared.map(prepareBuild))

  const packageEdition = async ({ edition, app, output, env }) => {
    if (win) {
      const args = edition === 'oss'
        ? ['--win', '--x64', '--publish', 'never']
        : ['--win', '--x64', '--config', 'electron-builder.commercial.yml', '--publish', 'never']
      const packageEnv = { ...env, ELECTRON_BUILDER_COMPRESSION_LEVEL: '1' }
      await stage(edition, 'electron-builder', log => run('node', ['scripts/run-electron-builder.cjs', ...args], app, packageEnv, log))
      const builderOutput = join(app, output)
      if (edition === 'commercial') {
        const installer = fs.readdirSync(builderOutput).find(name => name.startsWith('Profer-Commercial-Setup-') && name.endsWith('.exe'))
        env.PROFER_ELECTRON_OUTPUT_DIR = output
        env.PROFER_INSTALLER_PREFIX = 'Profer-Commercial-Setup'
        if (!installer) throw new Error(`缺少商业版 Windows 安装包: ${builderOutput}`)
        await stage(edition, 'verify:release-assets', log => run('node', ['scripts/verify-release-assets.cjs', '--edition', 'commercial', '--unsigned'], app, env, log))
      } else {
        await stage(edition, 'verify:release-assets', log => run('bun', ['run', 'verify:release-assets:unsigned'], app, env, log))
      }
    for (const name of ['verify:packaged-core', 'verify:packaged-pi-runtime']) {
      const args = name === 'verify:packaged-core' ? ['run', name, '--target', edition] : ['run', name]
      await stage(edition, name, log => run('bun', args, app, env, log))
    }
    await stage(edition, 'verify:startup', log => run('bun', ['run', 'verify:startup', '--app', join(output, 'win-unpacked', 'Profer.exe')], app, env, log))
    } else {
      const script = edition === 'oss' ? 'dist:mac' : 'dist:mac-commercial'
      await stage(edition, script, log => run('bun', ['run', script], app, env, log))
    }
    await stage(edition, 'collect', log => {
      const names = assets(join(app, output), win)
      const dest = join(result, edition)
      fs.mkdirSync(dest)
      for (const name of names) {
        fs.copyFileSync(join(app, output, name), join(dest, name), fs.constants.COPYFILE_FICLONE)
        fs.writeSync(log, `${name}\n`)
      }
    })
  }
  // Windows 两版目录、TEMP 与产物各自隔离，并行打包缩短总耗时；macOS 保留顺序执行，避免 DMG 卷名冲突。
  if (win) await Promise.all(prepared.map(packageEdition))
  else for (const item of prepared) await packageEdition(item)
  fs.writeFileSync(join(result, 'timings.json'), JSON.stringify(timings, null, 2) + '\n')
}

module.exports = { checks, assets }
if (require.main === module) main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
