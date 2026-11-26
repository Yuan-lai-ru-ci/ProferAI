import { runBoundCoreIMMessage, type BridgeMessageInput } from './core-im-run'
import { getLocalCoreClient } from './core-local-bridge'
import { localCoreOwnsBusinessData } from './core-business-ownership'

/** A background bot belongs to the desktop-managed Core, not the Core picked in any window. */
export function getBridgeCore(required = true) {
  if (!localCoreOwnsBusinessData()) return null
  const client = getLocalCoreClient()
  if (!client && required) throw new Error('IM 桥接所属的本机 Core 未连接')
  return client
}

type BridgeCore = NonNullable<ReturnType<typeof getBridgeCore>>
const bridgeRuns = new WeakMap<BridgeCore, Map<string, string>>()
export async function stopBridgeCoreRun(client: BridgeCore, sessionId: string, coreId?: string): Promise<boolean> {
  await assertBridgeCore(client, coreId)
  const runId = bridgeRuns.get(client)?.get(sessionId)
  if (!runId) return false
  const status = await client.stop(sessionId, runId, () => {
    if (getLocalCoreClient() !== client) throw new Error('IM 桥接所属的 Core 已切换')
  })
  return status.stopped
}

export async function assertBridgeCore(client: BridgeCore, expectedId?: string): Promise<string> {
  const { coreId } = await client.identity()
  if ((expectedId && coreId !== expectedId) || getLocalCoreClient() !== client) throw new Error('IM 桥接所属的 Core 已切换，请重新绑定会话')
  return coreId
}

export async function saveBridgeCoreAttachment(client: BridgeCore, sessionId: string, filename: string, data: Buffer) {
  if (getLocalCoreClient() !== client) throw new Error('IM 桥接所属的 Core 已切换')
  return (await client.saveAttachment(sessionId, filename, data.toString('base64'))).path
}

export function runBridgeCoreMessage(client: BridgeCore, input: BridgeMessageInput): Promise<void> {
  return runBoundCoreIMMessage(client, input, () => getLocalCoreClient() === client, runId => {
    const runs = bridgeRuns.get(client) ?? new Map<string, string>()
    bridgeRuns.set(client, runs)
    if (runId) runs.set(input.sessionId, runId)
    else runs.delete(input.sessionId)
  })
}
