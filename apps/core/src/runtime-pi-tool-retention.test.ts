import { expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ModelRuntime, createScriptedTransport, type ScriptedTransport } from '../../../packages/agent-provider-pi/test/pi-scripted-transport'
import { createCoreAgentRuntime } from './runtime'

const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const channel = { id: 'offline-pi', name: 'offline fixture', provider: 'anthropic' as const, apiKey: 'synthetic-only', baseUrl: 'https://invalid.example' }

test('createCoreAgentRuntime persists Pi tool results with retention pins across restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'core-pi-tool-retention-'))
  const prototype = ModelRuntime.prototype as unknown as Record<string, unknown>
  const originalStream = prototype.stream
  const originalSimple = prototype.streamSimple
  const contents = Array.from({ length: 5 }, (_, index) => `${String(index)}${'x'.repeat(50_100)}`)
  let transport: ScriptedTransport = createScriptedTransport([
    ...contents.map((_, index) => ({ toolCall: { id: `read-${index}`, name: 'read', arguments: { path: `tool-result-${index}.txt` } } })),
    { textChunks: ['first pass complete'] },
  ])
  const seenContexts: string[] = []
  const stream: ScriptedTransport['streamSimple'] = (model, context, options) => {
    seenContexts.push(JSON.stringify(context))
    return transport.streamSimple(model, context, options)
  }
  prototype.stream = stream
  prototype.streamSimple = stream
  let runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'), channels: [channel] })
  try {
    const workspace = runtime.workspaces.createManaged('pi-tool-retention')
    const session = runtime.sessions.create({ title: 'tool result retention', runtime: 'pi', channelId: channel.id, modelId: 'claude-sonnet-4-5', workspaceId: workspace.id })
    const cwd = runtime.createQuery(session, '').cwd!
    for (const [index, content] of contents.entries()) await writeFile(join(cwd, `tool-result-${index}.txt`), content)

    expect(await runtime.coordinator.run(runtime.createQuery(session, 'Read the five fixture files')).promise).toEqual({ status: 'completed' })
    expect(transport.calls).toHaveLength(6)

    const pinPath = join(root, 'retention', 'retention-pins.json')
    const persistedPins = JSON.parse(await readFile(pinPath, 'utf8')).pins as Array<{
      writerId: string; pinId: string; owner: { kind: string; id: string }; state: string; objects: Array<{ path: string; sha256: string; bytes: number }>
    }>
    const toolPins = persistedPins.filter(pin => pin.writerId === 'core-tool-result')
    expect(toolPins.length).toBeGreaterThan(0)
    expect(toolPins.every(pin => pin.owner.kind === 'agent' && pin.owner.id === runtime.sessions.getMeta(session.id)?.sdkSessionId && pin.state === 'pending')).toBe(true)
    const saved = toolPins.flatMap(pin => pin.objects)
    expect(saved.length).toBeGreaterThan(0)
    for (const object of saved) {
      const text = await readFile(object.path, 'utf8')
      expect(text.length).toBe(object.bytes)
      expect(hash(text)).toBe(object.sha256)
      expect(text).toMatch(/^\d/)
    }

    await runtime.shutdown()
    runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'), channels: [channel] })
    const restored = runtime.sessions.getMeta(session.id)
    expect(restored).toBeDefined()
    transport = createScriptedTransport([{ textChunks: ['restart verified'] }])
    expect(await runtime.coordinator.run(runtime.createQuery(restored!, 'Continue after Core restart')).promise).toEqual({ status: 'completed' })
    expect(transport.calls).toHaveLength(1)
    const sentContext = seenContexts.at(-1) ?? ''
    expect(sentContext).toContain('[Profer context budget: 完整输出')
    for (const object of saved) expect(sentContext).toContain(JSON.stringify(object.path).slice(1, -1))
    const afterRestartPins = JSON.parse(await readFile(pinPath, 'utf8')).pins as Array<{ pinId: string }>
    for (const pin of toolPins) expect(afterRestartPins.some(restoredPin => restoredPin.pinId === pin.pinId)).toBe(true)
  } finally {
    await runtime.shutdown()
    prototype.stream = originalStream
    prototype.streamSimple = originalSimple
    transport.releasePending()
    await rm(root, { recursive: true, force: true })
  }
})
