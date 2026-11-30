/**
 * 把 SSH 转发得到的 Core 端点绑定到 target 层（P5）。
 *
 * 纯编排 + 注入端口，便于单测；默认实现走 core-target-service。
 * 同一 Core 的 SSH 环境端点在 target 上以 `ssh:<environmentId>` 标签复用，避免每次打开
 * 都新增一条线路；本地端口变化时原地更新该端点。
 */
export interface SshTargetEndpoint {
  coreId: string
  baseUrl: string
  token: string
}

export interface SshTargetPorts {
  list(): { targets: Array<{ id: string; coreId?: string; endpoints?: Array<{ id: string; label?: string }>; selectedEndpointId?: string }> }
  addTarget(input: { name: string; baseUrl: string; token: string; label: string }): Promise<{ id: string }>
  saveEndpoint(targetId: string, input: { endpointId?: string; label: string; baseUrl: string; token: string; plainOwnerEndpoint?: boolean }): Promise<unknown>
  selectTarget(targetId: string): Promise<unknown>
  selectEndpoint(targetId: string, endpointId: string): Promise<unknown>
}

export function sshEndpointLabel(environmentId: string): string {
  return `ssh:${environmentId}`
}

export async function attachSshTarget(
  environment: { id: string; name: string },
  endpoint: SshTargetEndpoint,
  ports: SshTargetPorts,
): Promise<string> {
  const label = sshEndpointLabel(environment.id)
  const snapshot = ports.list()
  const existing = snapshot.targets.find(target => target.coreId === endpoint.coreId)
  if (!existing) {
    const target = await ports.addTarget({ name: environment.name, baseUrl: endpoint.baseUrl, token: endpoint.token, label })
    await ports.selectTarget(target.id)
    return target.id
  }
  const known = existing.endpoints?.find(item => item.label === label)
  // SSH 是 owner 直连：明示不继承配对 pin（继承会把 http 线路强校验为 https 而失败）。
  await ports.saveEndpoint(existing.id, { ...(known ? { endpointId: known.id } : {}), label, baseUrl: endpoint.baseUrl, token: endpoint.token, plainOwnerEndpoint: true })
  await ports.selectTarget(existing.id)
  const fresh = ports.list().targets.find(target => target.id === existing.id)
  const bound = fresh?.endpoints?.find(item => item.label === label)
  if (bound && fresh?.selectedEndpointId !== bound.id) await ports.selectEndpoint(existing.id, bound.id)
  return existing.id
}