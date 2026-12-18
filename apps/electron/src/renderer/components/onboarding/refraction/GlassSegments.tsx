import * as React from 'react'
import { GlassLens } from '@/components/onboarding/refraction/materials'

interface SegmentProps<T extends string> {
  label: string
  className: 'examples' | 'guide-tabs'
  options: readonly { value: T; label: string; icon?: React.ReactNode }[]
  value: T
  onChange: (value: T) => void
}

/** 透镜只负责过渡；选择、键盘和焦点在没有 WebGL 的桌面上也完全可用。 */
export function GlassSegments<T extends string>({ label, className, options, value, onChange }: SegmentProps<T>) {
  function move(event: React.KeyboardEvent<HTMLButtonElement>, index: number) {
    const count = options.length
    const offset = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[event.key]
    const target = event.key === 'Home' ? 0 : event.key === 'End' ? count - 1
      : offset ? (index + count + offset) % count : -1
    const option = options[target]
    if (!option) return
    event.preventDefault()
    event.stopPropagation()
    onChange(option.value)
    event.currentTarget.parentElement?.querySelectorAll('button')[target]?.focus()
  }

  return (
    <div role="radiogroup" aria-label={label} data-glass-host="" className={className}>
      <GlassLens value={value} orientation="horizontal" />
      {options.map((option, index) => {
        const active = option.value === value
        return (
          <button key={option.value} type="button" role="radio" aria-checked={active}
            tabIndex={active ? 0 : -1} onKeyDown={event => move(event, index)} onClick={() => onChange(option.value)}>
            {active && <span aria-hidden="true" data-glass-highlight="" />}
            {option.icon && <span>{option.icon}</span>}
            <span>{option.label}</span>
          </button>
        )
      })}
    </div>
  )
}
