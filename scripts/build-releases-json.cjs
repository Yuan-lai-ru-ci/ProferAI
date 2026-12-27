#!/usr/bin/env node
/**
 * 生成并（可选）发布商业版版本历史数据源 releases.json。
 *
 * 背景：打包后的商业版（build target = commercial）不走 GitHub API，而是从
 * `PROFER_UPDATE_FEED_URL`（默认 https://updates.profer.cn/）下取 releases.json，
 * 见 apps/electron/src/main/ipc.ts 的 fetchServerReleases()。该文件此前没有生成脚本，
 * 服务器上长期缺失（404）导致商业版「版本历史」为空。
 *
 * 数据来源：GitHub Releases（与 oss 版列表保持同一事实来源），草稿剔除、预发布保留
 * 并带上 prerelease 标记，按发布时间倒序。
 *
 * 用法：
 *   node scripts/build-releases-json.cjs                 # 只生成到 release-notes/releases.json
 *   node scripts/build-releases-json.cjs --out /tmp/x.json
 *   node scripts/build-releases-json.cjs --upload        # 生成后上传到两台更新服务器
 *   node scripts/build-releases-json.cjs --upload --verify-only
 *
 * 环境变量（与 scripts/push-release.cjs 保持一致）：
 *   PROFER_UPDATE_SSH_HOST / _USER / _PORT / PROFER_UPDATE_DIR        新机（updates.profer.cn）
 *   PROFER_UPDATE_LEGACY_SSH_HOST / _USER / _PORT / PROFER_UPDATE_LEGACY_DIR  旧机
 *   PROFER_UPDATE_SKIP_LEGACY=1                                       只写新机
 */
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
// 与 scripts/push-release.cjs 的 Windows 用法保持一致：发布脚本可能在 Windows(Git Bash) 或
// macOS/Linux 上执行，ssh/scp/curl 通过显式 bash 调用，避免平台默认 shell 的解释差异。
const BASH = process.env.PROFER_BASH || (process.platform === 'win32' ? 'C:/Program Files/Git/usr/bin/bash.exe' : '/bin/bash');
const args = process.argv.slice(2);
const UPLOAD = args.includes('--upload');
const VERIFY_ONLY = args.includes('--verify-only');
const outIndex = args.indexOf('--out');
const OUT_FILE = path.resolve(outIndex >= 0 ? args[outIndex + 1] : path.join(ROOT, 'release-notes/releases.json'));
const LIMIT_INDEX = args.indexOf('--limit');
const LIMIT = LIMIT_INDEX >= 0 ? Number(args[LIMIT_INDEX + 1]) : 100;

const GH_REPO = 'Yuan-lai-ru-ci/ProferAI';
const FILE_NAME = 'releases.json';

function requireEnv(name, hint) {
  const value = (process.env[name] || '').trim();
  if (!value) throw new Error(`缺少环境变量 ${name}：${hint}`);
  return value;
}

function assertSafeTarget(target) {
  if (!/^[A-Za-z0-9.-]+$/.test(target.host)) throw new Error(`更新源主机非法: ${target.host}`);
  if (!/^[A-Za-z0-9._-]+$/.test(target.user)) throw new Error(`更新源用户非法: ${target.user}`);
  if (!/^\d{2,5}$/.test(String(target.port))) throw new Error(`更新源端口非法: ${target.port}`);
  if (!/^[A-Za-z0-9._/-]+$/.test(target.dir)) throw new Error(`更新源目录非法: ${target.dir}`);
  return target;
}

let targetsCache = null;
/** 生产主机信息只来自环境变量；只在需上传/校验时才解析，纯生成不要求配置。 */
function getTargets() {
  if (targetsCache) return targetsCache;
  const targets = [assertSafeTarget({
    label: '新机',
    host: requireEnv('PROFER_UPDATE_SSH_HOST', '国内更新源主机'),
    user: requireEnv('PROFER_UPDATE_SSH_USER', '国内更新源 SSH 用户'),
    port: process.env.PROFER_UPDATE_SSH_PORT || '22',
    dir: process.env.PROFER_UPDATE_DIR || '/var/www/updates.profer.cn',
    url: 'https://updates.profer.cn/releases.json',
  })];
  if (process.env.PROFER_UPDATE_SKIP_LEGACY !== '1') {
    targets.push(assertSafeTarget({
      label: '旧机',
      host: requireEnv('PROFER_UPDATE_LEGACY_SSH_HOST', '旧更新源主机；已退役可设 PROFER_UPDATE_SKIP_LEGACY=1'),
      user: requireEnv('PROFER_UPDATE_LEGACY_SSH_USER', '旧更新源 SSH 用户'),
      port: process.env.PROFER_UPDATE_LEGACY_SSH_PORT || '22',
      dir: process.env.PROFER_UPDATE_LEGACY_DIR || '/usr/share/nginx/html/profer-updates',
      url: 'https://profer.cn/profer-updates/releases.json',
    }));
  }
  targetsCache = targets;
  return targets;
}

/**
 * 只保留客户端类型契约需要的字段，避免把 GitHub 的噪音字段搬上服务器。
 * 字段集合与 packages/shared 的 GitHubRelease 对齐。
 */
function toClientRelease(release) {
  return {
    id: release.id,
    tag_name: release.tag_name,
    name: release.name ?? release.tag_name,
    body: release.body ?? '',
    draft: false,
    prerelease: Boolean(release.prerelease),
    created_at: release.created_at,
    published_at: release.published_at ?? release.created_at,
    html_url: release.html_url ?? `https://github.com/${GH_REPO}/releases/tag/${release.tag_name}`,
  };
}

// 与 gh release list 同用 GraphQL 的创建时间顺序与节点 ID；每页同时取正文。
// REST 会把部分旧草稿排进首 100 条，实测会漏掉两个已发布版本。
function readPage(cursor, size) {
  const query = `query($size:Int!, $cursor:String) {
    repository(owner:"Yuan-lai-ru-ci", name:"ProferAI") {
      releases(first:$size, after:$cursor, orderBy:{field:CREATED_AT,direction:DESC}) {
        pageInfo { hasNextPage endCursor }
        nodes { id tag_name:tagName name body:description draft:isDraft prerelease:isPrerelease
          created_at:createdAt published_at:publishedAt html_url:url }
      }
    }
  }`;
  const args = ['api', 'graphql', '-f', `query=${query}`, '-F', `size=${size}`];
  if (cursor) args.push('-f', `cursor=${cursor}`);
  return JSON.parse(execFileSync('gh', args, {
    cwd: ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 45_000,
  })).data.repository.releases;
}

function fetchReleases(limit = LIMIT, pageOf = readPage) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('--limit 必须为正整数');
  const listed = [];
  let cursor;
  while (listed.length < limit) {
    const { nodes, pageInfo } = pageOf(cursor, Math.min(100, limit - listed.length));
    listed.push(...nodes);
    if (!pageInfo.hasNextPage) break;
    if (!pageInfo.endCursor || pageInfo.endCursor === cursor) throw new Error('版本历史分页未推进');
    cursor = pageInfo.endCursor;
  }
  return listed.filter(item => !item.draft).map(toClientRelease)
    .sort((a, b) => String(b.published_at).localeCompare(String(a.published_at)));
}

function uploadTo(target, localFile) {
  const sudo = target.user === 'root' ? '' : 'sudo ';
  const remoteTmp = `/tmp/${FILE_NAME}`;
  run(`scp -o StrictHostKeyChecking=yes -P ${target.port} ${JSON.stringify(localFile)} ${target.user}@${target.host}:${remoteTmp}`);
  run(`ssh -o StrictHostKeyChecking=yes -p ${target.port} ${target.user}@${target.host} ${JSON.stringify(`${sudo}mkdir -p ${target.dir} && ${sudo}cp ${remoteTmp} ${target.dir}/${FILE_NAME} && ${sudo}chmod 644 ${target.dir}/${FILE_NAME} && rm -f ${remoteTmp}`)}`);
  console.log(`  已写入 ${target.label} ${target.user}@${target.host}:${target.dir}/${FILE_NAME}`);
}

function run(command) {
  const result = spawnSync(BASH, ['-c', command], { cwd: ROOT, stdio: 'pipe', encoding: 'utf8' });
  if (result.error) throw new Error(`无法启动 ${BASH}: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(`${command} 失败 (exit ${result.status})\n${(result.stderr || '').trim()}`);
  }
  return (result.stdout || '').trim();
}

function verify(target) {
  // 远端文件 + 公网可达性都要对得上：先看服务器上的文件，再走 HTTPS 抓一次。
  const remoteSize = run(`ssh -o StrictHostKeyChecking=yes -p ${target.port} ${target.user}@${target.host} ${JSON.stringify(`stat -c %s ${target.dir}/${FILE_NAME}`)}`);
  const localSize = fs.statSync(OUT_FILE).size;
  if (Number(remoteSize) !== localSize) {
    throw new Error(`${target.label} ${FILE_NAME} 大小不一致: remote=${remoteSize} local=${localSize}`);
  }
  const url = `${target.url}?t=${Date.now()}`;
  const head = run(`curl -s -o /dev/null -w '%{http_code}' -m 20 ${JSON.stringify(url)}`);
  if (head !== '200') throw new Error(`${target.label} ${target.url} 返回 ${head}`);
  console.log(`  ${target.label} 校验通过: ${url.split('?')[0]} 200（${localSize} bytes）`);
}

module.exports = { fetchReleases };
if (require.main === module) (async () => {
  if (!VERIFY_ONLY) {
    console.log(`=== 生成 ${FILE_NAME}（来源 ${GH_REPO}）===`);
    const releases = fetchReleases();
    if (releases.length === 0) throw new Error('GitHub 未返回任何已发布 Release；拒绝写入空清单。');
    fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
    fs.writeFileSync(OUT_FILE, `${JSON.stringify(releases, null, 2)}\n`, 'utf8');
    console.log(`  写入 ${path.relative(ROOT, OUT_FILE)}：${releases.length} 条，最新 ${releases[0].tag_name}（${releases[0].published_at}）`);
  } else if (!fs.existsSync(OUT_FILE)) {
    throw new Error(`--verify-only 需要已存在的 ${OUT_FILE}`);
  }

  if (UPLOAD) {
    console.log(`=== 上传 ${FILE_NAME} ===`);
    if (!VERIFY_ONLY) for (const target of getTargets()) uploadTo(target, OUT_FILE);
  }

  // 只在真的写了服务器（上传）或显式要求校验时才验证，纯生成不该因为远端还没有文件而报错。
  if (UPLOAD || VERIFY_ONLY) {
    console.log(`=== 校验 ${FILE_NAME} ===`);
    for (const target of getTargets()) verify(target);
  }
  console.log(`${FILE_NAME} 处理完成`);
})().catch((error) => {
  console.error(`${FILE_NAME} 处理失败：${error.message}`);
  process.exit(1);
});
