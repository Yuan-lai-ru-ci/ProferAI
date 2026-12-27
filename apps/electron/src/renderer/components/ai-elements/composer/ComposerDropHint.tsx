import * as React from 'react'

interface ComposerDropHintProps {
  label: string
}

/**
 * 输入卡片拖放悬停提示胶囊。
 *
 * 仅在 dragover 期间浮于卡片中央，pointer-events-none 确保不会打断编辑器原生落点检测；
 * 使用高对比 text-foreground + bg-surface-raised/95，兼容浅色、深色及全部皮肤（terminal-dark 自动直角化）。
 */
export function ComposerDropHint({ label }: ComposerDropHintProps): React.ReactElement {
  return (
    <div
      data-composer-drop-hint="true"
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center rounded-[inherit]"
    >
      <div className="inline-flex items-center gap-2 rounded-full border border-primary/35 bg-surface-raised/95 px-3 py-1 text-[12px] font-medium leading-none text-foreground shadow-sm backdrop-blur-sm">
        <span className="size-1.5 rounded-full bg-primary" />
        <span>{label}</span>
      </div>
    </div>
  )
}
