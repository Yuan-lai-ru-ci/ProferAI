import { expect, test } from 'bun:test'
import { pickLocalCoreEnvironment } from './execution-lock'

test('中继配置（HOST/PORT/TOKEN/PUBLIC_URL）随桌面/独立 Core 透传，其他变量不泄漏', () => {
  const env = pickLocalCoreEnvironment({
    PATH: '/bin', HOME: '/home/dev',
    PROFER_CORE_RELAY_HOST: 'relay.example.com',
    PROFER_CORE_RELAY_PORT: '7000',
    PROFER_CORE_RELAY_TOKEN: 'relay-token',
    PROFER_CORE_RELAY_PUBLIC_URL: 'https://relay.example.com:8443',
    ANTHROPIC_API_KEY: 'leak-me', UNRELATED_SECRET: 'no',
  }, 'darwin', false)
  expect(env).toMatchObject({
    PROFER_CORE_RELAY_HOST: 'relay.example.com',
    PROFER_CORE_RELAY_PORT: '7000',
    PROFER_CORE_RELAY_TOKEN: 'relay-token',
    PROFER_CORE_RELAY_PUBLIC_URL: 'https://relay.example.com:8443',
  })
  expect(env.ANTHROPIC_API_KEY).toBeUndefined()
  expect(env.UNRELATED_SECRET).toBeUndefined()
})