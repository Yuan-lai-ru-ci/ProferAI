import { createInterface } from 'node:readline'
import { PROVIDER_CAPABILITIES, PROVIDER_DEFAULT_URLS, PROVIDER_LABELS, type ChannelModel, type ProviderType } from '@profer/shared'
import { channelInput, fetchCatalog, manualProvider, validateBaseUrl, type ChannelSetup } from '../channel-input'
import { showDeviceCode } from '../device-code'
import { readApiKey } from '../read-api-key'
import { errStyle, info, UsageError } from '../output'

const providers = (Object.keys(PROVIDER_CAPABILITIES) as ProviderType[])
  .filter(p => PROVIDER_CAPABILITIES[p].supportsPi && PROVIDER_CAPABILITIES[p].catalogKind !== 'oauth-builtin')
const cancelled = () => new Error('已取消配置。重新运行 profer tui 即可继续。')

/** 一次只打开一个 readline；密钥步骤独占输入，普通问题与历史均拿不到密钥。 */
async function ask(label: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true, historySize: 0 })
  const close = () => rl.close()
  try {
    return await new Promise<string>((resolve, reject) => {
      rl.once('close', () => reject(cancelled()))
      rl.once('SIGINT', close)
      signal.addEventListener('abort', close, { once: true })
      rl.question(label, text => resolve(text.trim()))
    })
  } finally { signal.removeEventListener('abort', close); rl.close() }
}

async function askAddress(current: string, signal: AbortSignal) {
  while (true) {
    const address = await ask(`服务地址${current ? ` [${current}]` : ''}：`, signal) || current
    try { validateBaseUrl(address); return address }
    catch { info('请填写完整的 HTTP(S) 服务地址，不含密钥、查询参数或片段。') }
  }
}

function stepBanner(step: 1 | 2 | 3) {
  const labels = ['1 供应商', '2 连接', '3 模型'] as const
  return labels.map((label, idx) => {
    const n = idx + 1
    if (n < step) return errStyle.accent(`✓ ${label}`)
    if (n === step) return errStyle.bold(errStyle.accent(`● ${label}`))
    return errStyle.dim(`○ ${label}`)
  }).join(errStyle.gray('  ───  '))
}

async function chooseModel(models: ChannelModel[], signal: AbortSignal) {
  const pageSize = 10
  let page = 0
  while (true) {
    const start = page * pageSize
    const totalPages = Math.max(1, Math.ceil(models.length / pageSize))
    info(errStyle.gray(`  第 ${page + 1}/${totalPages} 页 · 共 ${models.length} 个模型`))
    models.slice(start, start + pageSize).forEach(({ id }, index) => {
      const idx = String(start + index + 1).padStart(2, ' ')
      info(`  ${errStyle.cyan(idx + '.')} ${id}`)
    })
    const more = models.length > pageSize ? '，n/p 翻页' : ''
    const answer = await ask(`${errStyle.bold('模型编号或 ID')}${more} ${errStyle.dim(`[${start + 1}]`)}：`, signal)
    if (more && answer === 'n' && start + pageSize < models.length) { page++; continue }
    if (more && answer === 'p' && page) { page--; continue }
    const selected = models.find(m => m.id === answer) ?? models[answer ? Number(answer) - 1 : start]
    if (selected) return selected.id
    info(errStyle.yellow('  · 模型目录中没有这一项，请重新选择。'))
  }
}

export async function setupChannel(access: ChannelSetup) {
  const controller = new AbortController()
  const { signal } = controller
  const cancel = () => controller.abort(cancelled())
  const signals = ['SIGINT', 'SIGHUP', 'SIGTERM'] as const
  for (const name of signals) process.once(name, cancel)
  try {
    info('')
    info(`${errStyle.accent(errStyle.bold('◆ PROFER'))}  ${errStyle.gray('·')}  ${errStyle.bold('首次配置')}    ${errStyle.dim('回车使用默认值，Ctrl+C 取消')}`)
    info(errStyle.gray('─'.repeat(56)))
    info(`  ${stepBanner(1)}`)
    info('')
    info(`  ${errStyle.cyan('1.')} DeepSeek 官方    ${errStyle.cyan('2.')} OpenAI    ${errStyle.cyan('3.')} Anthropic    ${errStyle.cyan('4.')} OpenAI 兼容    ${errStyle.cyan('5.')} 更多`)
    if (access.saveCodex) info(`  ${errStyle.cyan('6.')} ChatGPT (Codex) ${errStyle.dim('· 设备码登录，无需 API Key')}`)
    info('')
    const shortcuts: ProviderType[] = ['deepseek', 'openai', 'anthropic', 'custom']
    let provider: ProviderType
    while (true) {
      const choice = await ask(`${errStyle.bold('1/3')}  供应商 ${errStyle.dim('[DeepSeek]')}：`, signal) || 'deepseek'
      if (access.saveCodex && ['6', 'codex', 'openai-codex'].includes(choice.toLowerCase())) {
        const { loginCodex } = await import('@profer/sdk/embedded')
        return await loginCodex(access.saveCodex, { show: showDeviceCode, signal })
      }
      const value = shortcuts[Number(choice) - 1] ?? providers.find(p => p === choice.toLowerCase())
      if (value) { provider = value; break }
      info(providers.map(p => `  ${errStyle.cyan(p.padEnd(16))} ${PROVIDER_LABELS[p]}`).join('\n') + '\n' + errStyle.dim('请输入左侧供应商 ID。'))
    }
    const manual = manualProvider(provider)
    let baseUrl = await askAddress(PROVIDER_DEFAULT_URLS[provider], signal)
    info('')
    info(`  ${stepBanner(2)}`)
    info(`${errStyle.bold('2/3')}  连接 ${errStyle.accent(PROVIDER_LABELS[provider])}`)
    let apiKey = ''
    let models: ChannelModel[] | undefined
    while (true) {
      if (!apiKey) {
        try { apiKey = await readApiKey(signal) }
        catch (error) {
          if (!(error instanceof UsageError)) throw error
          info(errStyle.yellow(`  · ${error.message}`)); continue
        }
      }
      signal.throwIfAborted()
      if (manual) break
      info(errStyle.dim('  正在测试连接并获取模型目录…'))
      try {
        models = await fetchCatalog(access, { provider, apiKey, baseUrl }, signal)
        if (provider === 'deepseek') models.sort((a, b) => Number(b.id === 'deepseek-flash') - Number(a.id === 'deepseek-flash'))
        info(errStyle.accent(`  ✓ 连接成功，获取到 ${models.length} 个模型。`))
        break
      } catch (error) {
        signal.throwIfAborted()
        info(errStyle.red(`  × ${error instanceof Error ? error.message : '连接失败'}`))
        const action = await ask('回车重新输入 Key，r 重试，u 修改地址，q 退出：', signal)
        if (action === 'q') throw cancelled()
        if (action === 'r') continue
        apiKey = ''
        if (action === 'u') baseUrl = await askAddress(baseUrl, signal)
      }
    }
    info('')
    info(`  ${stepBanner(3)}`)
    info(`${errStyle.bold('3/3')}  选择模型并保存`)
    let modelId = ''
    if (models) modelId = await chooseModel(models, signal)
    else {
      info(errStyle.dim('  此类服务使用手动配置，未校验模型目录。'))
      while (!modelId) modelId = await ask('模型 ID：', signal)
    }
    signal.throwIfAborted()
    const name = provider === 'deepseek' && baseUrl === PROVIDER_DEFAULT_URLS.deepseek ? 'DeepSeek 官方' : PROVIDER_LABELS[provider]
    const channelId = await access.add(channelInput(name, { provider, apiKey, baseUrl }, modelId, models))
    info('')
    info(errStyle.accent(`  ✓ 已保存 ${errStyle.bold(`${name} / ${modelId}`)}，正在进入会话…`))
    info('')
    return { channelId, modelId }
  } finally {
    for (const name of signals) process.off(name, cancel)
  }
}
