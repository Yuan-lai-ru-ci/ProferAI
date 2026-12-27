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
  list(): {
    currentId?: string
    targets: Array<{ id: string; coreId?: string; endpoints?: Array<{ id: string; label?: string }>; selectedEndpointId?: string }>
  }
  addTarget(input: { name: string; baseUrl: string; token: string; label: string }): Promise<{ id: string }>
  saveEndpoint(targetId: string, input: { endpointId?: string; label: string; baseUrl: string; token: string; plainOwnerEndpoint?: boolean }): Promise<unknown>
  selectTarget(targetId: string, options?: { remember?: boolean }): Promise<unknown>
  selectEndpoint(targetId: string, endpointId: string): Promise<unknown>
  removeEndpoint(targetId: string, endpointId: string): Promise<unknown>
  /** 绑定失败时撤销本次新增的临时 target；未提供时只回滚线路。 */
  removeTarget?(targetId: string): Promise<unknown>
}

export function sshEndpointLabel(environmentId: string): string {
  return `ssh:${environmentId}`
}

/**
 * 绑定失败回滚：恢复原选中线路/原目标，并撤掉本次新增的 ssh 临时线路，
 * 让旧可用连接继续生效（不把失败的新线路留在持久化选择里）。
 * 单项回滚失败不吞原错误。
 */
async function rollbackBinding(
  ports: SshTargetPorts,
  targetId: string,
  plan: { previousEndpointId?: string; addedEndpointId?: string; previousTargetId?: string; endpointSelected: boolean },
): Promise<void> {
  if (plan.endpointSelected && plan.previousEndpointId) {
    await ports.selectEndpoint(targetId, plan.previousEndpointId).catch(() => undefined)
  }
  if (plan.addedEndpointId) {
    await ports.removeEndpoint(targetId, plan.addedEndpointId).catch(() => undefined)
  }
  if (plan.previousTargetId && plan.previousTargetId !== targetId) {
    await ports.selectTarget(plan.previousTargetId, { remember: false }).catch(() => undefined)
  }
}

export async function attachSshTarget(
  environment: { id: string; name: string },
  endpoint: SshTargetEndpoint,
  ports: SshTargetPorts,
): Promise<string> {
  const label = sshEndpointLabel(environment.id)
  const snapshot = ports.list()
  const existing = snapshot.targets.find(target => target.id !== 'local' && target.coreId === endpoint.coreId)
  if (!existing) {
    const target = await ports.addTarget({ name: environment.name, baseUrl: endpoint.baseUrl, token: endpoint.token, label })
    try {
      // SSH 是临时 loopback 线路：不写 preferredId，退出后重启不会对着死端口重连。
      await ports.selectTarget(target.id, { remember: false })
    } catch (error) {
      // 新 target 切不过去：撤销本次新增，避免留下指向失效回环端口的临时目标。
      await ports.removeTarget?.(target.id).catch(() => undefined)
      throw error
    }
    return target.id
  }
  const previousTargetId = snapshot.currentId
  const previousEndpointId = existing.selectedEndpointId
  const known = existing.endpoints?.find(item => item.label === label)
  // SSH 是 owner 直连：明示不继承配对 pin（继承会把 http 线路强校验为 https 而失败）。
  await ports.saveEndpoint(existing.id, { ...(known ? { endpointId: known.id } : {}), label, baseUrl: endpoint.baseUrl, token: endpoint.token, plainOwnerEndpoint: true })
  const fresh = ports.list().targets.find(target => target.id === existing.id)
  const bound = fresh?.endpoints?.find(item => item.label === label)
  let endpointSelected = false
  try {
    // 先把新线路设为选中再切 target：selectTarget 会按当前选中线路连接，
    // 旧线路（LAN/旧 SSH 端口）不可达时会把刚建好的健康线路误判为打开失败。
    if (bound) { await ports.selectEndpoint(existing.id, bound.id); endpointSelected = true }
    await ports.selectTarget(existing.id, { remember: false })
  } catch (error) {
    await rollbackBinding(ports, existing.id, {
      ...(previousEndpointId ? { previousEndpointId } : {}),
      ...(known ? {} : { addedEndpointId: bound?.id }),
      ...(previousTargetId ? { previousTargetId } : {}),
      endpointSelected,
    })
    throw error
  }
  return existing.id
}
