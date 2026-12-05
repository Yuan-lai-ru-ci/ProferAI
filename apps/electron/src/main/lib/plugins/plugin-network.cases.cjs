const assert = require('node:assert/strict')
const { test } = require('node:test')
const { fetchPluginNetwork, isPublicPluginAddress } = require('./plugin-network.ts')

for (const address of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.1.1', '0.0.0.0', '::1', '::ffff:127.0.0.1', 'fe80::1', 'fc00::1', '2002:7f00:1::']) {
  test(`拒绝内网或保留 IP：${address}`, () => assert.equal(isPublicPluginAddress(address), false))
}
test('允许公共 IP', () => {
  assert.equal(isPublicPluginAddress('1.1.1.1'), true)
  assert.equal(isPublicPluginAddress('2606:4700:4700::1111'), true)
})
const fetch = input => fetchPluginNetwork('plugin', { requestId: 'request', ...input }, new AbortController().signal)
test('域名解析到内网时在发出请求前拒绝，混合地址也拒绝', async () => {
  const local = { address: '127.0.0.1', family: 4 }
  for (const addresses of [[local], [{ address: '1.1.1.1', family: 4 }, local]]) {
    globalThis.fixtureAddresses = addresses
    await assert.rejects(fetch({ url: 'https://example.com/' }), /内网/)
  }
})
test('拒绝未授权域名、URL 凭据和伪造 Host 请求头', async () => {
  await assert.rejects(fetch({ url: 'https://other.example/' }), /未授权域名/)
  await assert.rejects(fetch({ url: 'https://user:secret@example.com/' }), /凭据/)
  await assert.rejects(fetch({ url: 'https://example.com/', headers: { Host: 'localhost' } }), /请求头/)
})
