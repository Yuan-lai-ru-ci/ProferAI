/**
 * 会话存储写入观测（P0 指标化）。
 *
 * 宿主用它统计每次会话状态变化的写放大（字节数/文件数/耗时），
 * 不参与业务判定。观测回调抛错必须被写入路径吞掉，不能影响持久化。
 */
export interface SessionStoreWriteSample {
  kind:
    | 'session-index'
    | 'session-index-recover'
    | 'pi-state'
    | 'project-index'
    | 'project-sidecar'
  bytes: number
  files: number
  ms: number
}

export type SessionStoreWriteObserver = (sample: SessionStoreWriteSample) => void

/** 观测失败不能改变持久化结果；调用方无需自行 try/catch。 */
export function notifySessionStoreWrite(observer: SessionStoreWriteObserver | undefined, sample: SessionStoreWriteSample): void {
  if (!observer) return
  try { observer(sample) } catch { /* 指标失败不影响写入 */ }
}