import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { blobPath } from '../../../packages/session-store/src/blob-store'
import { createCoreAgentRuntime } from './runtime'

// Chat 新写入保持行内；但历史遗留的 pending payload pin 如果对应 blob 丢失，
// 恢复必须 fail closed，不能带着无法证明的引用继续启动。
test('runtime fails closed when a legacy pending Chat payload pin lacks its blob', async () => {
  const root = mkdtempSync(join(tmpdir(), 'runtime-chat-pin-'))
  try {
    const channel = { id: 'fixture', name: 'Fixture', provider: 'openai' as const, apiKey: 'fixture', baseUrl: 'https://fixture.invalid', models: [{ id: 'model', name: 'Model', enabled: true }] }
    const config = { configDir: root, workspaceRoot: join(root, 'workspaces'), mockAgent: true, host: '127.0.0.1', port: 0, channels: [channel] }
    const hashHex = '1'.repeat(64), hash = `sha256:${hashHex}`
    const objectPath = blobPath({ blobsDir: join(root, 'blobs') }, hash)
    const pin = {
      version: 1, pinId: 'legacy-pending', owner: { kind: 'chat', id: randomUUID() }, writerId: 'core-chat-payload',
      objects: [{ objectId: hash, path: objectPath, sha256: hashHex, bytes: 1 }], state: 'pending',
    }
    mkdirSync(join(root, 'retention'), { recursive: true })
    writeFileSync(join(root, 'retention', 'retention-pins.json'), JSON.stringify({ version: 1, pins: [pin] }))
    await expect(Promise.resolve().then(() =>
      createCoreAgentRuntime(config, { chatFetch: (async () => { throw new Error('unexpected dispatch') }) as unknown as typeof fetch }),
    )).rejects.toThrow('PIN_BLOCKED')
  } finally { rmSync(root, { recursive: true, force: true }) }
})