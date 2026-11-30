/**
 * 配对深链：profer://core-pair#<base64url(JSON)> 的识别与自动配对（P6）。
 *
 * 桌面注册自定义协议后，扫码/点击邀请链接直接进入配对，不再让用户粘贴 Token。
 * 解析与配对分离，便于单测；配对本身仍走既有 consume/PAIR 校验（pin/一次性 token/期限）。
 */
import type { CoreConnectionInvitation } from '@profer/shared'
import { decodeCoreInvitation } from './core-invitation'

export const CORE_PAIR_LINK_PREFIX = 'profer://core-pair#'

/**
 * 是否允许配对深链直接切换活跃内核。
 *
 * 任意网页/外部程序都能发起 `profer://core-pair#…`，邀请里的 pin/一次性 token 只能证明
 * 「与邀请方那个 Core 一致」，不能证明邀请方可信。若配对成功就直接 select，等于外部页面
 * 一句话就能把会话、附件、系统提示词改发到别人的 Core。因此只有从未接入任何远程内核时
 * 才允许自动切换；已有远程目标时必须由用户在系统对话框确认后才会配对并切换。
 */
export function shouldAutoSelectPairLink(targets: { targets: Array<{ kind?: string }> }): boolean {
  // 只有「从未接入任何远程内核」才允许链接配对直接切换；一旦已有远程目标，
  // 再收到链接就必须由用户确认，避免外部页面把活跃内核换走。
  return !targets.targets.some(target => target.kind !== 'local')
}

export type CorePairLinkResult =
  | { status: 'ignored' }
  | { status: 'invalid'; reason: string }
  | { status: 'paired'; invitation: CoreConnectionInvitation }

/** 从进程参数中挑选配对深链（Windows/Linux 首次启动或 second-instance）。 */
export function readCorePairLinkFromArgv(argv: readonly string[]): string | undefined {
  return argv.find(argument => typeof argument === 'string' && argument.startsWith(CORE_PAIR_LINK_PREFIX))
}

export function decodeCorePairLink(text: string): { invitation: CoreConnectionInvitation } | { reason: string } {
  const trimmed = text.trim()
  if (!trimmed.startsWith(CORE_PAIR_LINK_PREFIX)) return { reason: '不是 Profer 配对链接' }
  try {
    return { invitation: decodeCoreInvitation(trimmed) }
  } catch (error) {
    return { reason: error instanceof Error ? error.message : String(error) }
  }
}

export async function handleCorePairLink(text: string, pair: (invitation: string) => Promise<unknown>): Promise<CorePairLinkResult> {
  const trimmed = text.trim()
  if (!trimmed.startsWith(CORE_PAIR_LINK_PREFIX)) return { status: 'ignored' }
  const decoded = decodeCorePairLink(trimmed)
  if ('reason' in decoded) return { status: 'invalid', reason: decoded.reason }
  await pair(trimmed)
  return { status: 'paired', invitation: decoded.invitation }
}