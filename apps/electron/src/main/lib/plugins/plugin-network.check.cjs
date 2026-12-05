const { build } = require('esbuild')
const { spawnSync } = require('node:child_process')

// 只替换外部边界；地址分类、请求校验以及 fetchSchema 均使用生产实现。
async function bundle() {
  const fixtures = {
    'node:dns/promises': 'export const lookup = async () => globalThis.fixtureAddresses',
    './plugin-permissions': `export function assertPluginOrigin(id, origin) {
      if (origin !== 'https://example.com') throw Error('未授权域名')
    }`,
    './plugin-credentials': `export function pluginCredentialHeader() { throw Error('不应读取凭据') }`,
    'node:https': `export function request() { throw Error('不应建立连接') }`,
  }
  const result = await build({
    absWorkingDir: __dirname, entryPoints: ['plugin-network.cases.cjs'], bundle: true,
    platform: 'node', format: 'cjs', write: false,
    plugins: [{ name: 'local-fixtures', setup(build) {
      build.onResolve({ filter: /^(node:dns\/promises|node:https|\.\/plugin-(permissions|credentials))$/ },
        ({ path }) => ({ path, namespace: 'fixture' }))
      build.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path }) => ({ contents: fixtures[path] }))
    } }],
  })
  return result.outputFiles[0].text
}
module.exports = { bundle }
if (require.main === module) bundle().then(input => {
  const child = spawnSync(process.execPath, ['--input-type=commonjs', '-'], { input, stdio: ['pipe', 'inherit', 'inherit'] })
  if (child.error) throw child.error
  process.exitCode = child.status ?? 1
})
