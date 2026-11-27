import * as React from 'react'
import { waitForCoreStartupSettled } from '@/lib/core-startup-gate'

/**
 * Core 启动期门禁：Core 尚未就绪时不挂载数据初始化器。
 * 首屏请求一旦在 Core 前发出，会同时产生“未连接 / 不会回退本机”的错误并丢失首轮加载；
 * 这里让它们等 Core 完成握手后再发，失败/超时仍放行，由界面展示真实错误。
 */
export function CoreStartupGate({ children }: { children: React.ReactNode }): React.ReactElement | null {
  const [ready, setReady] = React.useState(false)

  React.useEffect(() => {
    const controller = new AbortController()
    void waitForCoreStartupSettled({
      listCoreTargets: () => window.electronAPI.listCoreTargets(),
      onCoreTargetChanged: listener => window.electronAPI.onCoreTargetChanged(listener),
    }, { signal: controller.signal }).then(() => setReady(true))
    return () => controller.abort()
  }, [])

  return ready ? <>{children}</> : null
}