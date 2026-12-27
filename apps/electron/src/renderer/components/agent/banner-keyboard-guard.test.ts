import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { hasOpenModalDialog } from '@/lib/navigation-controller'

function mockDoc(matched: boolean): Pick<Document, 'querySelector'> {
  return {
    querySelector: (selector: string) => {
      if (matched) {
        expect(selector).toContain('[role="dialog"][data-state="open"]')
        expect(selector).toContain('[role="alertdialog"][data-state="open"]')
        expect(selector).toContain('[role="dialog"]:not([data-state])')
        return {} as Element
      }
      return null
    },
  }
}

describe('hasOpenModalDialog', () => {
  test('存在打开的 Dialog/AlertDialog 时返回 true，否则返回 false', () => {
    expect(hasOpenModalDialog(mockDoc(true))).toBe(true)
    expect(hasOpenModalDialog(mockDoc(false))).toBe(false)
  })
})

describe('Agent 交互横幅键盘与布局安全契约', () => {
  const dir = import.meta.dir
  const read = (name: string) => readFileSync(resolve(dir, name), 'utf8')

  test('PermissionBanner 禁止危险操作响应裸 Enter，并守卫输入法/修饰键/弹窗', () => {
    const src = read('PermissionBanner.tsx')
    expect(src).toContain('if (!request || isDangerous) return')
    expect(src).toContain('e.isComposing || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey')
    expect(src).toContain('hasOpenModalDialog(document)')
    expect(src).toContain('aria-label="关闭并终止 Agent"')
    expect(src).toContain('toast.error(')
    expect(src).toContain('危险操作请点击按钮确认')
  })

  test('ExitPlanModeBanner 与 AskUserBanner 守卫输入法/修饰键/弹窗并补齐终止 aria-label', () => {
    for (const file of ['ExitPlanModeBanner.tsx', 'AskUserBanner.tsx']) {
      const src = read(file)
      expect(src).toContain('e.isComposing || e.metaKey || e.ctrlKey || e.altKey || hasOpenModalDialog(document)')
      expect(src).toContain('aria-label="关闭并终止 Agent"')
    }
    const planSrc = read('ExitPlanModeBanner.tsx')
    expect(planSrc).not.toContain('SDK 自动审批器')
    expect(planSrc).toContain('toast.error(')
    const askSrc = read('AskUserBanner.tsx')
    expect(askSrc).toContain('role="tablist"')
    expect(askSrc).toContain('role="tab"')
    expect(askSrc).toContain('aria-selected={isActive}')
  })

  test('AgentView 互斥挂载交互横幅，且回退重发草稿条位于主容器内', () => {
    const src = read('AgentView.tsx')
    expect(src).toContain("activeBanner === 'permission'")
    expect(src).toContain("activeBanner === 'ask-user'")
    expect(src).toContain("activeBanner === 'exit-plan'")
    expect(src).toContain("activeBanner === 'goal-proposal'")
    expect(src).toContain('aria-label="忽略建议"')
    // 回退重发草稿条应在 </SentWorkContext.Provider> 之前（主容器内）
    const rewindIdx = src.indexOf('rewindResend && rewindResend.input.sessionId === sessionId')
    const providerCloseIdx = src.indexOf('</SentWorkContext.Provider>')
    expect(rewindIdx).toBeGreaterThan(0)
    expect(rewindIdx).toBeLessThan(providerCloseIdx)
    // 回退记录面板已移除
    expect(src).not.toContain('RewindRecoveryPanel')
    expect(src).not.toContain('listRewindRecoveries')
    expect(src).not.toContain('undoRewind')
  })
})
