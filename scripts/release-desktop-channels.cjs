// 整批稳定版：GitHub 只接收 OSS；两套更新源先写私有区，校验通过后才切换元数据。
const { randomUUID, createHash } = require('node:crypto')
const fs = require('node:fs')
const { join } = require('node:path')
const { requiredMacReleaseAssetNames, requiredWindowsReleaseAssetNames } = require('./release-asset-contract.cjs')
const { parseUpdateMetadata, classifyArtifactEdition, assertFeedDirectoryMatchesEdition } = require('./update-feed-contract.cjs')
const repo = 'Yuan-lai-ru-ci/ProferAI'
const urls = ['https://updates.profer.cn/', 'https://profer.cn/profer-updates/']
const editions = ['commercial', 'oss']
const suffix = edition => edition === 'oss' ? '/oss' : ''
const hash = data => createHash('sha512').update(data).digest('base64')

function githubNames(version) {
  return [...requiredMacReleaseAssetNames(version), ...requiredWindowsReleaseAssetNames(version), 'latest.yml.sig']
}
function assertGitHub(release, expected, draft, tag) {
  if (release.tagName !== tag || release.isDraft !== draft || release.isPrerelease || release.assets.length !== expected.length) throw new Error(`GitHub ${tag} 发布状态或资产数量不符`)
  for (const file of expected) {
    const item = release.assets.find(asset => asset.name === file.name)
    if (!item || item.state !== 'uploaded' || item.size !== file.size || item.digest !== `sha256:${file.sha256}`) {
      throw new Error(`GitHub 资产未通过摘要或大小核验：${file.name}`)
    }
  }
}

function serverConfig(env) {
  const host = env.PROFER_UPDATE_SSH_HOST || '', user = env.PROFER_UPDATE_SSH_USER || ''
  const port = env.PROFER_UPDATE_SSH_PORT || '22'
  const dir = (env.PROFER_UPDATE_ROOT || '').replace(/\/+$/, '')
  if (!/^[\w][\w.-]*$/.test(host) || !/^\w[\w-]*$/.test(user) || !/^\d{1,5}$/.test(port) || Number(port) > 65535 ||
      !/^\/(?:[\w-][\w.-]*\/)+[\w-][\w.-]*$/.test(dir) || dir.endsWith('/oss') || env.PROFER_UPDATE_SKIP_LEGACY !== '1') {
    throw new Error('请指定当前更新服务器 PROFER_UPDATE_SSH_HOST / USER、商业版根目录 PROFER_UPDATE_ROOT 和 PROFER_UPDATE_SKIP_LEGACY=1')
  }
  return { address: `${user}@${host}`, port, dir }
}

// 只接受已通过 checkAssets 的清单。版本文件先于 latest*，旧 blockmap 及回滚包不动。
function switchScript(dir, staging, files, previous) {
  const baseline = ['set -eu', `cd ${staging}`]
  const checks = [], commands = []
  const flip = []
  for (const edition of editions) {
    const dest = dir + suffix(edition)
    const group = files.filter(f => f.edition === edition)
    for (const name of ['latest.yml', 'latest-mac.yml']) {
      baseline.push(`echo '${previous[edition][name]}  ${dest}/${name}' | sha512sum -c -`)
    }
    for (const file of group) {
      const src = `${edition}/${file.name}`
      checks.push(`echo '${Buffer.from(file.sha512, 'base64').toString('hex')}  ${src}' | sha512sum -c -`)
      if (!file.name.startsWith('latest')) baseline.push(`test ! -e ${dest}/${file.name}`)
    }
  }
  for (const file of files) {
    const dest = dir + suffix(file.edition)
    const src = `${file.edition}/${file.name}`
    const move = `chmod 644 ${src}\nmv -T ${src} ${dest}/${file.name}`
    if (file.name.startsWith('latest')) flip.push(move)
    else commands.push(move)
    if (file.name.endsWith('.exe')) flip.push(`ln -s ${file.name} ${file.edition}/alias\nmv -T ${file.edition}/alias ${dest}/Profer-latest.exe`)
  }
  return {
    checks: [...baseline, ...checks].join('\n'),
    activation: [...baseline, ...commands, ...flip].join('\n'),
  }
}

function publishChannels({ version, output, command, together }) {
  const tag = `v${version}`
  const { address, port, dir } = serverConfig(process.env)
  const staging = `${dir}.staging-${randomUUID()}`
  const previous = { oss: {}, commercial: {} }
  const files = []
  const strict = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=12']
  const ssh = script => command('ssh', [...strict, '-p', port, address, script], { timeout: 90_000 })
  const copy = (paths, sub = '') => command('scp', [...strict, '-P', port, ...paths, `${address}:${staging}/${sub}`], { timeout: 420_000 })
  const gh = (...args) => command('gh', ['release', ...args, '--repo', repo], { timeout: 420_000 })
  const view = async () => JSON.parse(await gh('view', tag, '--json', 'assets,isDraft,tagName,isPrerelease'))
  const git = (...args) => command('git', args, { timeout: 60_000 })
  const feeds = editions.flatMap(edition => urls.map(base => ({ edition, url: base + (edition === 'oss' ? 'oss/' : '') })))
  async function request(url, method = 'GET') {
    const res = await fetch(url, { method, signal: AbortSignal.timeout(25_000), headers: { 'Cache-Control': 'no-cache' } })
    if (res.status !== 200) throw new Error(`更新源 HTTP ${res.status}：${url}`)
    return res
  }
  async function preflight() {
    const remote = await git('remote', 'get-url', '--push', 'origin')
    if (![`https://github.com/${repo}`, `git@github.com:${repo}`].includes(remote.replace(/\.git$/, ''))) throw new Error('origin 与目标发布仓库不一致')
    await together([ssh(`set -e; test -w ${dir}; test -w ${dir}/oss; test -w ${dir}/..; command -v sha512sum; command -v flock`),
      ...feeds.flatMap(({ edition, url }) => ['latest.yml', 'latest-mac.yml'].map(async name => {
        const body = await (await request(url + name)).text()
        const old = parseUpdateMetadata(body)
        if (!/^\d+\.\d+\.\d+$/.test(old.version) || old.version.localeCompare(version, 'en', { numeric: true }) >= 0 ||
            !/^Profer-[\w.-]+\.(exe|zip)$/.test(old.fileName) || classifyArtifactEdition([old.fileName]) !== edition) {
          throw new Error(`更新源非预期版别或版本未递增：${url}${name}`)
        }
        const digest = createHash('sha512').update(body).digest('hex')
        if (previous[edition][name] && previous[edition][name] !== digest) throw new Error(`两个域名的 ${edition}/${name} 不一致`)
        previous[edition][name] = digest
        await request(url + old.fileName + '.blockmap', 'HEAD')
      }))])
  }
  async function upload(receipt, source) {
    const { edition, platform } = receipt.identity
    const names = Object.keys(receipt.files).filter(name => !name.endsWith('.log'))
    const actual = classifyArtifactEdition(names)
    if (actual !== edition) throw new Error('安装包版别不符')
    assertFeedDirectoryMatchesEdition({ edition, dir: dir + suffix(edition) })
    const group = names.map(name => ({ name, edition, path: join(source, name), ...receipt.files[name] }))
    const meta = group.find(f => f.name === (platform === 'mac' ? 'latest-mac.yml' : 'latest.yml'))
    const content = fs.readFileSync(meta.path, 'utf8')
    const installer = group.find(f => f.name.endsWith(platform === 'mac' ? '.zip' : '.exe'))
    if (parseUpdateMetadata(content).fileName !== installer.name || /^sha512: (\S+)$/m.exec(content)?.[1] !== installer.sha512) throw new Error(`${edition} 顶层更新元数据错误`)
    if (platform === 'windows') {
      const path = join(output, edition, 'latest.json')
      fs.mkdirSync(join(output, edition))
      const data = JSON.stringify({ version, installer: installer.name, size: installer.size, date: new Date().toISOString().slice(0, 10) })
      fs.writeFileSync(path, data)
      group.push({ edition, name: 'latest.json', path, size: Buffer.byteLength(data), sha512: hash(data) })
    }
    files.push(...group)
    await together([copy(group.map(f => f.path), edition + '/'), ...group.filter(f => edition === 'oss' && githubNames(version).includes(f.name)).map(async f => {
      const digest = createHash('sha256')
      for await (const bytes of fs.createReadStream(f.path)) digest.update(bytes)
      f.sha256 = digest.digest('hex')
    })])
  }
  const publicFiles = () => githubNames(version).map(name => {
    const file = files.find(f => f.edition === 'oss' && f.name === name)
    if (!file?.sha256) throw new Error(`缺少 GitHub 资产：${name}`)
    return file
  })
  async function publish(source, stage) {
    const expected = publicFiles()
    const { checks, activation } = switchScript(dir, staging, files, previous)
    // 在发布任何引用之前先核对上传完整性；切换时再在互斥区内核对线上基线。
    await stage('verify-stage', () => ssh(checks))
    await stage('tag-and-draft', async () => {
      await git('push', '--atomic', 'origin', `${source.commit}:refs/heads/main`, `${source.commit}:refs/tags/${tag}`)
      await git('tag', tag, source.commit)
      await gh('create', tag, '--draft', '--verify-tag', '--title', `Profer ${tag}`, '--notes-file', `release-notes/${tag}.md`)
    })
    await stage('github-upload', async () => {
      // 单次调用由 gh 并发上传，拒绝覆盖任何同名资产。
      await gh('upload', tag, ...expected.map(f => f.path))
      assertGitHub(await view(), expected, true, tag)
    })
    await stage('activate-feed', async () => {
      // 版本文件和元数据处于同一卷；互斥区内复核上个版本，防止两批互相覆盖。
      await ssh(`flock -n ${dir}.release.lock sh -c '${activation.replaceAll("'", "'\\''")}'`)
    })
    await stage('activate-github', () => gh('edit', tag, '--draft=false', '--latest'))
    await stage('history', async () => {
      const path = join(output, 'releases.json')
      await command('node', ['scripts/build-releases-json.cjs', '--out', path])
      if (JSON.parse(fs.readFileSync(path, 'utf8'))[0]?.tag_name !== tag) throw new Error('版本历史尚未包含本次 Release，停止覆盖')
      await copy([path])
      await ssh(`set -e; cd ${staging}; chmod 644 releases.json; mv -T releases.json ${dir}/releases.json`)
    })
  }
  async function verify() {
    await together([view().then(release => assertGitHub(release, publicFiles(), false, tag)),
      ...urls.map(async url => {
        const history = await (await request(url + 'releases.json')).json()
        if (history[0]?.tag_name !== tag) throw new Error(`版本历史未生效：${url}`)
      }),
      ...feeds.map(async ({ edition, url }) => {
        const group = files.filter(f => f.edition === edition)
        const installer = group.find(f => f.name.endsWith('.exe'))
        // 每个源限制同时请求数，大文件已在服务器全量核对，公网只查可达和长度。
        const queue = [...group, { ...installer, name: 'Profer-latest.exe' }]
        const worker = async () => {
          while (queue.length) {
            const file = queue.shift()
            const target = url + file.name
            if (file.name.startsWith('latest')) {
              const body = await (await request(target)).arrayBuffer()
              if (hash(Buffer.from(body)) !== file.sha512) throw new Error(`更新元数据未生效：${target}`)
            } else {
              const response = await request(target, 'HEAD')
              if (Number(response.headers.get('content-length')) !== file.size) throw new Error(`下载长度不符：${target}`)
            }
          }
        }
        await together([worker(), worker()])
      })])
  }
  return { preflight, prepare: () => ssh(`set -e; umask 077; mkdir ${staging}; mkdir ${staging}/oss ${staging}/commercial`),
    upload, publish, verify, cleanup: () => ssh(`rm -rf -- ${staging}`) }
}
module.exports = { githubNames, assertGitHub, serverConfig, switchScript, publishChannels }
