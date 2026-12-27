import * as React from 'react'
import { AlertTriangle, RotateCw } from 'lucide-react'

interface StartupErrorBoundaryState {
  hasError: boolean
  errorMessage: string
}

/**
 * 主窗口顶层错误边界。
 *
 * 渲染树在首屏抛错时（例如懒加载模块失败或启动期异常），如果不兜底会直接停在
 * 空节点，永远不会调用 notifyRendererReady()，导致独立 Splash 窗口一直置顶播放动效。
 * 这里捕获异常后主动放行交接信号并呈现可恢复的错误页。
 */
export class StartupErrorBoundary extends React.Component<
  { children: React.ReactNode },
  StartupErrorBoundaryState
> {
  constructor(props: { children: React.ReactNode }) {
    super(props)
    this.state = { hasError: false, errorMessage: '' }
  }

  static getDerivedStateFromError(error: unknown): StartupErrorBoundaryState {
    const msg = error instanceof Error ? error.message : String(error)
    return { hasError: true, errorMessage: msg }
  }

  override componentDidCatch(error: unknown, info: React.ErrorInfo): void {
    console.error('[StartupErrorBoundary] 启动渲染异常:', error, info.componentStack)
    try {
      window.electronAPI?.notifyRendererReady?.()
    } catch {
      /* preload 不可用时由主进程超时兜底 */
    }
  }

  private handleReload = (): void => {
    window.location.reload()
  }

  override render(): React.ReactNode {
    if (this.state.hasError) {
      return (
        <div className="flex h-screen flex-col items-center justify-center gap-4 bg-background px-6 text-muted-foreground">
          <AlertTriangle className="size-10 text-destructive/60" />
          <div className="max-w-md space-y-1 text-center">
            <p className="text-sm font-medium text-foreground">Profer 界面初始化失败</p>
            <p className="break-all text-xs text-muted-foreground">
              {this.state.errorMessage || '发生了未知渲染错误'}
            </p>
          </div>
          <button
            type="button"
            onClick={this.handleReload}
            className="inline-flex items-center gap-2 rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent"
          >
            <RotateCw className="size-3.5" />
            重新加载
          </button>
        </div>
      )
    }
    return this.props.children
  }
}
