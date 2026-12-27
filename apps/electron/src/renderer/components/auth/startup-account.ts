import type { BuildTarget } from '@/lib/build-target'

type AccountStatus = Awaited<ReturnType<Window['electronAPI']['auth']['getAuthStatus']>>

/** 只读身份，不取令牌。开源版返回 null，不触发账号 IPC。 */
export async function readStartupAccount(
  edition: BuildTarget,
  auth: {
    getAuthStatus: () => Promise<AccountStatus>
    getServerInfo: () => Promise<{ email: string }[]>
  },
  wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)),
): Promise<AccountStatus | null> {
  if (edition !== 'commercial') return null
  const status = await auth.getAuthStatus()
  if (status.isLoggedIn) return status

  // 主进程与首屏并发恢复过期会话。仅有历史账号时短暂复查，不让断网用户等完整网络超时。
  const servers = await auth.getServerInfo()
  if (!servers.some(server => server.email)) return status
  await wait(800)
  return auth.getAuthStatus()
}
