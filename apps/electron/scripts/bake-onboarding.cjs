/** 从真实设计预览的 Canvas 生成分层素材；不截图、不读取用户配置。仓库根：bun run bake:onboarding */
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const root = path.resolve(__dirname, '..')
const output = path.join(root, 'src/renderer/components/onboarding/refraction/generated')

/** 与 welcome.css 的固定入场动画同步：25 帧 × 64 ms = 1600 ms。 */
const FRAME_COUNT = 25
const FRAME_MS = 64

async function build() {
  const { build, loadConfigFromFile } = await import('vite')
  const tmp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'profer-onboarding-'))
  try {
    process.chdir(root)
    const mode = 'onboarding-live'
    const { config } = await loadConfigFromFile({ command: 'build', mode }, path.resolve('vite.config.ts'))
    config.build.outDir = path.join(tmp, 'preview')
    config.build.rollupOptions.input = path.resolve('src/renderer/onboarding-preview.html')
    await build({ ...config, mode, configFile: false, publicDir: false, logLevel: 'warn' })
    const { status, error } = spawnSync(require('electron'), [__filename, tmp], {
      stdio: 'inherit', timeout: 180000,
    })
    if (error || status !== 0) throw error ?? new Error(`素材导出失败 (${status})`)
    // 先在临时目录完成全部主题，缺任何一层都不触碰现有素材。
    fs.cpSync(path.join(tmp, 'generated'), output, { recursive: true })
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

// 在隔离预览页执行：点击示例，等待字体、图片和实时玻璃就绪。
async function prepareSample(index) {
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
  document.querySelectorAll('.examples [role=radio]')[index].click()
  await frame()
  await frame()
  await document.fonts.ready
  await Promise.all([...document.querySelectorAll('.scene img')].map(img => img.decode()))
  const stage = document.querySelector('.stage')
  const card = stage.querySelector('.result-card')
  for (let i = 0; !card.hasAttribute('data-glass-ready') && i < 180; i++) await frame()
  for (let i = 0; !stage.getAnimations({ subtree: true }).length && i < 60; i++) await frame()
  if (!card.hasAttribute('data-glass-ready')) throw new Error('未生成玻璃层，请检查 WebGL2 硬件加速')
  return stage.dataset.topic
}

// 固定 CSS 动画时间，让实时玻璃按同一时刻重绘，只取玻璃 Canvas 的裁切结果。
async function captureFrame(index, frameMs) {
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const stage = document.querySelector('.stage')
  const card = stage.querySelector('.result-card')
  for (const animation of stage.getAnimations({ subtree: true })) {
    animation.pause()
    animation.currentTime = index * frameMs
  }
  card.dispatchEvent(new Event('glass-measure'))
  // 引擎会以 120 ms 为间隔刷新背景快照；多等一轮，确保玻璃读到的就是当前动画帧。
  await wait(155)
  await frame()
  const source = card.querySelector('canvas')
  const box = card.getBoundingClientRect()
  const layer = source.getBoundingClientRect()
  const scale = source.width / layer.width
  const glass = document.createElement('canvas')
  glass.width = Math.round(card.offsetWidth * scale)
  glass.height = Math.round(card.offsetHeight * scale)
  // 引擎为光晕/弹簧预留了超出边框的透明区。按卡片外框裁切，不包含 DOM 文字。
  glass.getContext('2d').drawImage(source, Math.round((box.x - layer.x) * scale),
    Math.round((box.y - layer.y) * scale), glass.width, glass.height, 0, 0, glass.width, glass.height)
  return glass.toDataURL('image/png').split(',')[1]
}

// 纸张与封套的静态画布，和玻璃帧无关。
async function captureParts() {
  function webp(canvas) {
    const ctx = canvas.getContext('2d')
    if (!ctx.getImageData(canvas.width / 2, canvas.height / 2, 1, 1).data[3]) throw new Error('导出层为空')
    const uri = canvas.toDataURL('image/webp', 0.96)
    if (!uri.startsWith('data:image/webp;base64,')) throw new Error('WebP 编码不可用')
    return uri.split(',')[1]
  }
  const stage = document.querySelector('.stage')
  return {
    paper: webp(stage.querySelector('canvas.stationery')),
    sleeve: webp(stage.querySelector('canvas.sleeve')),
  }
}

function encode(frames, dir, id, frameRoot) {
  const frameDir = path.join(frameRoot, id)
  fs.mkdirSync(frameDir, { recursive: true })
  const files = frames.map((data, i) => {
    const file = path.join(frameDir, `f${String(i).padStart(2, '0')}.png`)
    fs.writeFileSync(file, Buffer.from(data, 'base64'))
    return file
  })
  const glass = path.join(dir, `${id}_glass.webp`)
  const still = path.join(dir, `${id}_glass_still.webp`)
  const animated = spawnSync('img2webp', ['-loop', '1', '-d', String(FRAME_MS), '-lossy', '-q', '85', '-m', '4',
    ...files, '-o', glass], { stdio: 'inherit' })
  if (animated.error || animated.status !== 0) throw animated.error ?? new Error(`img2webp 失败: ${id}`)
  const staticFrame = spawnSync('cwebp', ['-quiet', '-q', '85', files[files.length - 1], '-o', still], { stdio: 'inherit' })
  if (staticFrame.error || staticFrame.status !== 0) throw staticFrame.error ?? new Error(`cwebp 失败: ${id}`)
  return [glass, still]
}

async function bake(app, BrowserWindow) {
  const tmp = process.argv[2]
  const dir = path.join(tmp, 'generated')
  const frameRoot = path.join(tmp, 'frames')
  fs.mkdirSync(dir)
  fs.mkdirSync(frameRoot, { recursive: true })
  app.setPath('userData', tmp)
  app.commandLine.appendSwitch('force-device-scale-factor', '2')
  app.dock?.hide()
  await app.whenReady()
  const win = new BrowserWindow({ show: false, frame: false, width: 1400, height: 900,
    webPreferences: { backgroundThrottling: false } })
  const wc = win.webContents
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const imports = ['// 由 bun run bake:onboarding 生成。请修改设计源，不要手工编辑。']
  const entries = []
  let bytes = 0
  for (const theme of ['light', 'dark']) {
    await win.loadFile(path.join(tmp, 'preview/onboarding-preview.html'), { query: { theme } })
    await wait(1800)
    const count = await wc.executeJavaScript(`document.querySelectorAll('.examples [role=radio]').length`)
    if (!count) throw new Error('未找到示例')
    // 先让分段透镜完成一次切换，初始化共享玻璃引擎，避免第一次采帧被着色器编译打断。
    await wc.executeJavaScript(`document.querySelectorAll('.examples [role=radio]')[1].click()`)
    await wait(700)
    const order = [2, 3, 0, 1]
    for (const index of order) {
      const topic = await wc.executeJavaScript(`(${prepareSample.toString()})(${index})`)
      const frames = []
      for (let i = 0; i < FRAME_COUNT; i++) {
        frames.push(await wc.executeJavaScript(`(${captureFrame.toString()})(${i}, ${FRAME_MS})`))
      }
      const { paper, sleeve } = await wc.executeJavaScript(`(${captureParts.toString()})()`)
      const id = `${theme}_${topic}`
      const [glass, still] = encode(frames, dir, id, frameRoot)
      const paperBuf = Buffer.from(paper, 'base64')
      const sleeveBuf = Buffer.from(sleeve, 'base64')
      fs.writeFileSync(path.join(dir, `${id}_paper.webp`), paperBuf)
      fs.writeFileSync(path.join(dir, `${id}_sleeve.webp`), sleeveBuf)
      bytes += fs.statSync(glass).size + fs.statSync(still).size + paperBuf.length + sleeveBuf.length
      imports.push(`import ${id}_paper from './${id}_paper.webp'`,
        `import ${id}_sleeve from './${id}_sleeve.webp'`,
        `import ${id}_glass from './${id}_glass.webp'`,
        `import ${id}_glass_still from './${id}_glass_still.webp'`)
      entries.push(`  ${id}: { paper: ${id}_paper, sleeve: ${id}_sleeve, glass: ${id}_glass, glassStill: ${id}_glass_still },`)
      console.log('✓', id)
    }
  }
  fs.writeFileSync(path.join(dir, 'index.ts'), `${imports.join('\n')}\n\nexport const materials = {\n${entries.join('\n')}\n} as const\n`)
  console.log(`${entries.length} 组分层，共 ${(bytes / 1024).toFixed(1)} KiB`)
  win.destroy()
}

if (process.versions.electron) {
  const { app, BrowserWindow } = require('electron')
  bake(app, BrowserWindow).then(() => app.exit(0), error => { console.error(error); app.exit(1) })
} else {
  build().catch(error => { console.error(error); process.exitCode = 1 })
}
