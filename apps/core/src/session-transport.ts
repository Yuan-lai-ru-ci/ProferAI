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
