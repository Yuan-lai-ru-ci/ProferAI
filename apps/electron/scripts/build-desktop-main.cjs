// 保持主进程 CJS 和现有动态 import 语义；只从入口拆出非首屏的纯第三方库。
const esbuild = require('esbuild')
const { join, resolve } = require('node:path')
const { writeFileSync } = require('node:fs')
const root = resolve(__dirname, '..')
const lazy = new Map([
  ['pdf-parse', 'pdf'],
  ['officeparser', 'office'],
  ['@larksuiteoapi/node-sdk', 'feishu'],
])

async function build(target, dir = join(root, 'dist')) {
  if (!['oss', 'commercial'].includes(target)) throw new Error('需要指定 oss 或 commercial')
  const common = { absWorkingDir: root, bundle: true, platform: 'node', format: 'cjs', minifyWhitespace: true,
    minifyIdentifiers: true, metafile: true, outdir: dir, outExtension: { '.js': '.cjs' }, external: ['electron'] }
  const stamp = 'if(process.env.PROFER_STARTUP_PROBE_FILE) console.log("[启动拆分] bundle-entry",Date.now())'
  const builds = await Promise.all([
    esbuild.build({ ...common, entryPoints: { main: 'src/main/index.ts' },
      banner: { js: stamp },
      alias: { '@profer/edition-impl': `./src/main/lib/edition/${target}.ts` },
      external: ['electron', '@earendil-works/pi-coding-agent', '@earendil-works/pi-agent-core', '@earendil-works/pi-ai'],
      define: { __PROFER_BUILD_TARGET__: JSON.stringify(target) },
      // 通过 CJS 桥调用归档内的相对路径，不靠外部 node_modules 或 Electron 的 ESM 文件 URL。
      plugins: [{ name: 'desktop-lazy-vendor', setup(api) {
        api.onResolve({ filter: /^(pdf-parse|officeparser|@larksuiteoapi\/node-sdk)$/ }, args => {
          if (args.kind !== 'dynamic-import') throw new Error(`非首屏依赖必须按需导入: ${args.path}`)
          return { path: lazy.get(args.path), namespace: 'desktop-vendor' }
        })
        api.onLoad({ filter: /.*/, namespace: 'desktop-vendor' }, args => ({
          contents: `module.exports = require('./lazy/${args.path}.cjs')`, loader: 'js',
        }))
        api.onResolve({ filter: /^\.\/lazy\//, namespace: 'desktop-vendor' }, args => ({ path: args.path, external: true }))
      } }],
    }),
    esbuild.build({ ...common, entryPoints: Object.fromEntries([...lazy].map(([name, chunk]) => [
      `lazy/${chunk}`, require.resolve(name === 'pdf-parse' ? 'pdf-parse/lib/pdf-parse.js' : name),
    ])) }),
  ])
  // 边界和 external 门禁继续检查所有输入与输出，不能只看瘦身后的入口。
  writeFileSync(join(dir, 'main.meta.json'), JSON.stringify({
    inputs: Object.assign({}, ...builds.map(build => build.metafile.inputs)),
    outputs: Object.assign({}, ...builds.map(build => build.metafile.outputs)),
  }))
}
module.exports = { build }
if (require.main === module) build(process.argv[2]).catch(error => { console.error(error); process.exitCode = 1 })
