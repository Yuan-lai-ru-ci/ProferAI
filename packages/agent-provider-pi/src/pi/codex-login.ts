import type { CodexOAuthCredentials } from '@profer/shared'
import { createIsolatedModelRuntimeOptions } from './model-runtime-options'

/** 由用户在浏览器完成授权；不创建 Pi 全局凭据文件，也不启动浏览器。 */
export async function loginCodexDevice(show: (url: string, code: string) => void, signal?: AbortSignal): Promise<CodexOAuthCredentials> {
  const { ModelRuntime } = await import('@earendil-works/pi-coding-agent')
  const runtime = await ModelRuntime.create(createIsolatedModelRuntimeOptions())
  const credential = await runtime.login('openai-codex', 'oauth', {
    signal,
    async prompt(prompt) {
      if (prompt.type === 'select' && prompt.options.some(o => o.id === 'device_code')) return 'device_code'
      throw new Error('此版本不支持设备码授权')
    },
    notify(event) {
      if (event.type === 'device_code') show(event.verificationUri, event.userCode)
    },
  })
  if (credential.type !== 'oauth') throw new Error('未返回 Codex 授权')
  const { access, refresh, expires, accountId } = credential
  return { access, refresh, expires, ...(typeof accountId === 'string' && { accountId }) }
}
