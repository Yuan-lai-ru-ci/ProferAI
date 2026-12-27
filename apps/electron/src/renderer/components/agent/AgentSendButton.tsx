import * as React from 'react'
import { ArrowUp } from 'lucide-react'
import { isMac } from '@/lib/shortcut-registry'
import { AgentComposerToolTrigger } from '@/components/ai-elements/composer/ComposerTool'

interface AgentSendButtonProps {
  canSend: boolean
  /** true = Ctrl/Cmd+Enter 发送，false = Enter 发送 */
  sendWithCmdEnter: boolean
  onSend: () => void
}

/**
 * 输入框发送按钮。
 *
 * 采用简洁的正圆 ArrowUp 主执行锚点：顺应 24px 外框弧线，与左侧 rounded-md 的
 * ghost 辅助工具形成清晰层级，并通过 data-composer-primary-action 在 globals.css
 * 中独立覆盖圆角（terminal-dark 仍保持直角）。
 *
 * 发送快捷键（Enter / Ctrl+Enter）统一在设置页配置，此处仅通过 label / Tooltip 提示当前档位。
 */
export function AgentSendButton({
  canSend,
  sendWithCmdEnter,
  onSend,
}: AgentSendButtonProps): React.ReactElement {
  const keyLabel = `${isMac ? '⌘' : 'Ctrl'}+Enter`
  const sendLabel = sendWithCmdEnter ? `发送消息（${keyLabel}）` : '发送消息（Enter）'

  return (
    <AgentComposerToolTrigger
      label={sendLabel}
      tooltip={sendLabel}
      data-composer-primary-action="true"
      state={canSend ? 'active' : 'muted'}
      className={canSend
        ? 'size-[34px] rounded-full bg-primary text-primary-foreground shadow-[0_1px_2px_hsl(var(--primary)/0.28),inset_0_1px_0_rgb(255_255_255/0.16)] hover:bg-primary/90 hover:text-primary-foreground active:scale-[0.94] disabled:cursor-not-allowed'
        : 'size-[34px] rounded-full bg-foreground/[0.08] text-muted-foreground/75 hover:bg-foreground/[0.08] hover:text-muted-foreground/75 disabled:cursor-not-allowed disabled:opacity-80'}
      onClick={onSend}
      disabled={!canSend}
    >
      <ArrowUp className="size-[17px] stroke-[2.25]" />
    </AgentComposerToolTrigger>
  )
}
