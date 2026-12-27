import { readApiKey } from '../read-api-key'
export { readApiKey }
import { PROVIDER_CAPABILITIES, PROVIDER_DEFAULT_URLS, type ProviderType } from '@profer/shared'
import { strFlag, type ParsedArgs } from '../args'
import { channelInput, fetchCatalog, listChannels, manualProvider, validateBaseUrl, withChannels, type ChannelSummary } from '../channel-access'
import { cliStyle, emitJson, emitText, EXIT_OK, info, UsageError } from '../output'
import { register } from '../registry'

const summaries = {
  list: ['channel list', '只读查看可用模型渠道（不显示密钥）'],
  add: ['channel add --name NAME --provider PROVIDER --model MODEL [--base-url URL]', '在 Core 保存自带 API Key 和模型（隐藏提示或 stdin）'],
  'rotate-key': ['channel rotate-key ID', '替换指定 Core 渠道的 API Key（隐藏提示或 stdin）'],
} as const
function requiredFlag(args: ParsedArgs, flag: string): string {
  const value = strFlag(args.flags, flag)?.trim()
  if (!value) throw new UsageError(`请提供 --${flag}`)
  return value
}

function addInput(args: ParsedArgs) {
  const name = requiredFlag(args, 'name')
  const provider = requiredFlag(args, 'provider') as ProviderType
  if (!Object.hasOwn(PROVIDER_CAPABILITIES, provider)) throw new UsageError('未知模型供应商')
  if (PROVIDER_CAPABILITIES[provider].catalogKind === 'oauth-builtin') throw new UsageError('此供应商使用 OAuth，不能以 API Key 配置')
  const model = requiredFlag(args, 'model')
  const baseUrl = Object.hasOwn(args.flags, 'base-url') ? requiredFlag(args, 'base-url') : PROVIDER_DEFAULT_URLS[provider]
  validateBaseUrl(baseUrl)
  return { name, provider, baseUrl, model }
}

// 输出只选取必要字段；即使未来服务端响应扩展，也不透传凭据或可嵌入凭据的地址。
function describeChannel({ id, name, provider, models, enabled, agentRuntimes }: ChannelSummary) {
  return { id, name, provider, models: (models ?? []).map(({ id, name, enabled }) => ({ id, name, enabled })), enabled, agentRuntimes }
}

for (const name of ['list', 'add', 'rotate-key'] as const) {
  const [usage, summary] = summaries[name]
  register({ namespace: 'channel', name, summary, usage: `${usage} [--config-dir DIR] [--json]`, async run({ args, pathOpts, json }) {
    if (args.flags.help === true || args.positionals.length === 1 && args.positionals[0] === '-h') {
      emitText(`用法: profer ${usage} [--config-dir DIR] [--json]`)
      return EXIT_OK
    }
    const allowed = ['config-dir', 'dev', 'json', ...(name === 'add' ? ['name', 'provider', 'model', 'base-url'] : [])]
    if (Object.keys(args.flags).some(flag => !allowed.includes(flag))) throw new UsageError('不支持的参数；请勿把 API Key 写入命令参数')
    if (args.positionals.length !== (name === 'rotate-key' ? 1 : 0)) throw new UsageError('位置参数不正确')
    if (Object.hasOwn(args.flags, 'config-dir')) requiredFlag(args, 'config-dir')
    if (name === 'list') {
      const channels = await listChannels(pathOpts)
      if (json) emitJson(channels.map(describeChannel))
      else if (!channels.length) info('尚未配置模型渠道。')
      else for (const channel of channels) {
        const dot = channel.enabled === false ? cliStyle.gray('○') : cliStyle.accent('●')
        const models = (channel.models ?? []).map(model => model.id).join(', ')
        emitText(`${dot} ${cliStyle.cyan(channel.id)}  ${cliStyle.bold(channel.name)}  ${cliStyle.dim(`(${channel.provider})`)}  ${models}`)
      }
      return EXIT_OK
    }
    const input = name === 'add' ? addInput(args) : undefined
    return withChannels(pathOpts, async access => {
      let channel: ChannelSummary
      if (input) {
        const probe = { provider: input.provider, baseUrl: input.baseUrl, apiKey: await readApiKey() }
        const catalog = manualProvider(input.provider) ? undefined : await fetchCatalog(access, probe)
        const draft = channelInput(input.name, probe, input.model, catalog)
        const id = await access.add(draft)
        channel = { ...draft, id }
      } else {
        const selected = (await access.list()).find(item => item.id === args.positionals[0])
        if (!selected) throw new Error('Core 上没有该渠道')
        if (selected.credentialMode === 'oauth' || selected.provider === 'openai-codex') throw new UsageError('此渠道使用 OAuth，不能替换为 API Key')
        const apiKey = await readApiKey()
        if (!manualProvider(selected.provider)) {
          const { provider, baseUrl, apiProtocol, agentBaseUrl, confirmedPiAgentBaseUrl } = selected
          if (!baseUrl) throw new Error('该渠道缺少可验证的地址')
          const catalog = await fetchCatalog(access, { provider, baseUrl, apiKey, apiProtocol, agentBaseUrl, confirmedPiAgentBaseUrl })
          if (selected.models?.some(m => m.enabled && !catalog.some(row => row.id === m.id))) throw new Error('新 Key 的模型目录不包含已启用的模型，原配置未变更')
        }
        await access.rotate(selected.id, apiKey)
        channel = selected
      }
      if (json) emitJson(describeChannel(channel))
      else emitText(`${cliStyle.accent('✓')} ${input ? '已添加 Core 渠道' : '已更新 Core 渠道的 API Key'}：${cliStyle.cyan(channel.id)}`)
      return EXIT_OK
    })
  } })
}
