import type { AgentSessionMeta } from '@profer/shared'

/**
 * 会话列表 / 快照的传输投影。
 *
 * `piEntryBindings` 与 `piFileCheckpoints` 在磁盘上已被拆到旁路 Pi 状态文件（本机实测约 23MB），
 * 但读取索引时会并回每个会话的 meta。若列表与快照原样下发，每次侧栏刷新、每次重连都要
 * 传输二十多 MB 并整份反序列化，桌面端会明显变慢。桌面侧的列表投影本就裁掉这两个字段，
 * 回退点查询改走 `native_operation: has_pi_fork`，因此传输层可以安全剔除。
 */
export function projectSessionForTransport(meta: AgentSessionMeta): AgentSessionMeta {
  if (meta.piEntryBindings === undefined && meta.piFileCheckpoints === undefined) return meta
  const { piEntryBindings: _entryBindings, piFileCheckpoints: _fileCheckpoints, ...light } = meta
  return light
}

/**
 * 合并 Pi entry 绑定。
 *
 * Provider 的 `onPiEntryBindings` 是**增量**上报（只含上次扫描游标之后的新 assistant 消息），
 * 而 `updateMeta` 是浅合并。直接把增量当整份写入，会把此前的绑定全部覆盖掉，
 * 表现为「只能回退最近几轮」：目标消息的 entry 锚点没了，Pi 对话回退会以
 * `recovery-required` 失败。因此宿主侧必须先与当前映射合并。
 *
 * 同 key 以新值为准（重新生成的 assistant 消息会拿到新 entry id）。
 */
export function mergePiEntryBindings(
  current: Record<string, string> | undefined,
  incoming: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!incoming) return current
  if (!current) return { ...incoming }
  return { ...current, ...incoming }
}
