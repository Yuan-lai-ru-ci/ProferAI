/**
 * TerminalTabContent — 单个终端工作页的 xterm 视图。
 *
 * 生命周期契约（与主进程 terminal-service 对齐）：
 * - 视图挂载不代表「新终端」：先取 snapshot 回放，再接管后续输出事件；
 * - 视图卸载不杀 PTY（切标签/移到主区都只是重新挂载），只有关闭 Tab 才 kill；
 * - PTY 在首次挂载时按实测行列创建，避免先 80×24 再重排（Windows ConPTY 会错行）；
 * - 不可见时（0×0）禁止 fit，防止把 PTY 缩成 2×1。
 */

import * as React from 'react'
import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import './terminal.css'
import { useAtomValue } from 'jotai'
import { AlertCircle, RotateCw } from 'lucide-react'
import type { TerminalExitEvent, TerminalOutputEvent, TerminalSnapshot } from '@profer/shared'
import { agentSessionPathMapAtom } from '@/atoms/agent-atoms'
import { activeSkinIdAtom, resolvedThemeAtom, skinCssAppliedRevisionAtom, whenSkinCssApplied } from '@/atoms/theme'
import { cn } from '@/lib/utils'
import { resolveLightTerminalTheme } from './terminal-theme'

export interface TerminalTabContentProps {
  terminalId: string
  sessionId: string
}

/**
 * 等宽字体链：保留系统字形的度量，仅在 Powerline 私有区字符缺字时回退到 Nerd Font。
 * Windows 的 ConPTY 会自己负责行布局，这里只是显示层。
 */
const TERMINAL_FONT_FAMILY = [
  'ui-monospace',
  'SFMono-Regular',
  'Menlo',
  'Monaco',
  'Consolas',
  '"MesloLGS NF"',
  '"JetBrainsMono Nerd Font"',
  '"FiraCode Nerd Font"',
  'monospace',
].join(', ')

/**
 * 终端不铺自己的底色：直接坐在内容区表面上，避免出现一块明显的深色/浅色底。
 * xterm 需要 allowTransparency 才会把背景当透明处理。
 */
const TRANSPARENT_BACKGROUND = 'rgba(0, 0, 0, 0)'

const DARK_THEME = {
  background: TRANSPARENT_BACKGROUND,
  foreground: '#e6e6e9',
  cursor: '#e6e6e9',
  selectionBackground: '#3f3f46',
}

const LIGHT_THEME = {
  background: TRANSPARENT_BACKGROUND,
  foreground: '#27272a',
  cursor: '#27272a',
  selectionBackground: '#d4d4d8',
}

const DEFAULT_LIGHT_COMMAND_COLOR = '#854d0e'

type TerminalStatus = 'connecting' | 'running' | 'exited' | 'error'

export function TerminalTabContent({ terminalId, sessionId }: TerminalTabContentProps): React.ReactElement {
  const hostRef = React.useRef<HTMLDivElement>(null)
  const terminalRef = React.useRef<Terminal | null>(null)
  const fitAddonRef = React.useRef<FitAddon | null>(null)
  const dimsRef = React.useRef<{ cols: number; rows: number } | null>(null)
  const readyRef = React.useRef(false)
  /** StrictMode 会模拟卸载再挂载：用单调递增的 generation 区分真实关闭与这次重挂载。 */
  const generationRef = React.useRef(0)

  const theme = useAtomValue(resolvedThemeAtom)
  const skinId = useAtomValue(activeSkinIdAtom)
  const skinCssRevision = useAtomValue(skinCssAppliedRevisionAtom)
  const sessionPath = useAtomValue(agentSessionPathMapAtom).get(sessionId) ?? undefined
  const [status, setStatus] = React.useState<TerminalStatus>('connecting')
  const [exitCode, setExitCode] = React.useState<number | null>(null)
  const [errorText, setErrorText] = React.useState<string | null>(null)
  const [restartToken, setRestartToken] = React.useState(0)
  /** 主题只作为首帧初始配色；切换主题走上面的 options.theme 更新，不重建终端。 */
  const themeRef = React.useRef(theme)
  React.useEffect(() => { themeRef.current = theme }, [theme])

  // 主题切换只影响配色，不重建终端实例；皮肤 CSS 落定后重读语义色。
  React.useEffect(() => {
    let cancelled = false
    void (async () => {
      await whenSkinCssApplied(skinId)
      if (cancelled) return
      const terminal = terminalRef.current
      if (!terminal) return
      if (theme === 'dark') {
        terminal.options.theme = DARK_THEME
        return
      }
      const warningForeground = getComputedStyle(document.documentElement)
        .getPropertyValue('--warning-foreground')
      terminal.options.theme = {
        ...LIGHT_THEME,
        ...resolveLightTerminalTheme(warningForeground, DEFAULT_LIGHT_COMMAND_COLOR),
      }
    })()
    return () => { cancelled = true }
  }, [theme, skinId, skinCssRevision])

  React.useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const generation = ++generationRef.current
    const isStale = (): boolean => generationRef.current !== generation
    let disposed = false
    let lastRenderedSequence = 0
    let pendingOutput: TerminalOutputEvent[] = []
    readyRef.current = false
    setStatus('connecting')
    setExitCode(null)
    setErrorText(null)

    const terminal = new Terminal({
      cursorBlink: true,
      allowTransparency: true,
      convertEol: true,
      // ConPTY 已经负责行布局；固定这一项避免 resize/回车时与 ConPTY 重复重排导致光标上跳。
      reflowCursorLine: false,
      fontFamily: TERMINAL_FONT_FAMILY,
      fontSize: 13,
      lineHeight: 1.25,
      scrollback: 5_000,
      theme: themeRef.current === 'dark'
        ? DARK_THEME
        : {
            ...LIGHT_THEME,
            ...resolveLightTerminalTheme(
              getComputedStyle(document.documentElement).getPropertyValue('--warning-foreground'),
              DEFAULT_LIGHT_COMMAND_COLOR,
            ),
          },
    })
    const fitAddon = new FitAddon()
    terminal.loadAddon(fitAddon)
    terminal.open(host)
    terminalRef.current = terminal
    fitAddonRef.current = fitAddon

    const fit = (): void => {
      if (disposed || isStale()) return
      // 不可见的 Tab 会得到 0×0；此时 fit 会把 PTY 缩成 2×1。
      if (host.clientWidth <= 0 || host.clientHeight <= 0 || host.offsetParent === null) return
      try {
        fitAddon.fit()
      } catch {
        // 字体尚未完成测量时忽略，下一次布局变化会重新尝试。
        return
      }
      const { cols, rows } = terminal
      if (cols <= 0 || rows <= 0) return
      const previous = dimsRef.current
      if (previous && previous.cols === cols && previous.rows === rows) return
      dimsRef.current = { cols, rows }
      if (!readyRef.current) return
      void window.electronAPI.resizeTerminal({ terminalId, cols, rows }).catch(() => undefined)
    }

    const resizeObserver = new ResizeObserver(fit)
    resizeObserver.observe(host)
    fit()
    requestAnimationFrame(fit)

    const writeOutput = (event: TerminalOutputEvent): void => {
      if (disposed || isStale()) return
      // 回放与实时流可能重叠：序号不大于已渲染游标的一律丢弃。
      if (event.sequence <= lastRenderedSequence) return
      lastRenderedSequence = event.sequence
      terminal.write(event.data)
    }
    const flush = (): void => {
      if (!pendingOutput.length) return
      const queued = pendingOutput.sort((left, right) => left.sequence - right.sequence)
      pendingOutput = []
      for (const event of queued) writeOutput(event)
    }

    const offOutput = window.electronAPI.onTerminalOutput((event) => {
      if (event.terminalId !== terminalId) return
      if (!readyRef.current) {
        pendingOutput.push(event)
        return
      }
      writeOutput(event)
    })
    const offExit = window.electronAPI.onTerminalExit((event: TerminalExitEvent) => {
      if (event.terminalId !== terminalId || disposed || isStale()) return
      readyRef.current = false
      flush()
      setStatus('exited')
      setExitCode(event.exitCode)
    })
    const inputDisposable = terminal.onData((data) => {
      if (!readyRef.current) return
      void window.electronAPI.writeTerminal({ terminalId, data }).catch(() => undefined)
    })

    /** 先尝试接管既有 PTY，失败说明是首次挂载（或已退出），再创建。 */
    const attach = async (): Promise<void> => {
      let snapshot: TerminalSnapshot | null = null
      try {
        snapshot = await window.electronAPI.getTerminalSnapshot(terminalId)
      } catch {
        snapshot = null
      }
      if (disposed || isStale()) return
      if (snapshot) {
        if (snapshot.output) terminal.write(snapshot.output)
        lastRenderedSequence = snapshot.sequence
        readyRef.current = true
        setStatus('running')
        flush()
        void window.electronAPI.resizeTerminal({ terminalId, cols: terminal.cols, rows: terminal.rows }).catch(() => undefined)
        return
      }
      const { cols, rows } = dimsRef.current ?? { cols: terminal.cols, rows: terminal.rows }
      try {
        await window.electronAPI.createTerminal({ terminalId, sessionId, cwd: sessionPath, cols, rows })
        if (disposed || isStale()) return
        readyRef.current = true
        setStatus('running')
        flush()
      } catch (error) {
        if (disposed || isStale()) return
        readyRef.current = false
        setStatus('error')
        setErrorText(error instanceof Error ? error.message : String(error))
      }
    }
    void attach()

    const focusOnPointerDown = (): void => { terminal.focus() }
    host.addEventListener('pointerdown', focusOnPointerDown)

    return () => {
      disposed = true
      host.removeEventListener('pointerdown', focusOnPointerDown)
      resizeObserver.disconnect()
      offOutput()
      offExit()
      inputDisposable.dispose()
      terminal.dispose()
      terminalRef.current = null
      fitAddonRef.current = null
      readyRef.current = false
    }
    // restartToken 用于「重新启动」：同一个 Tab/terminalId 重新创建 PTY。
    // sessionPath 变化（会话目录迁移）也需要重建，才能在新目录启动。
  }, [terminalId, sessionId, sessionPath, restartToken])

  React.useEffect(() => {
    // 视图重新可见时补一次 fit：不可见期间的尺寸变化不会被 ResizeObserver 的有效回调覆盖。
    const host = hostRef.current
    const fitAddon = fitAddonRef.current
    const terminal = terminalRef.current
    if (!host || !fitAddon || !terminal) return
    if (host.clientWidth <= 0 || host.clientHeight <= 0) return
    try {
      fitAddon.fit()
      if (readyRef.current) {
        void window.electronAPI.resizeTerminal({ terminalId, cols: terminal.cols, rows: terminal.rows }).catch(() => undefined)
      }
    } catch {
      // 忽略测量失败。
    }
  }, [terminalId, status])

  const restart = (): void => {
    setExitCode(null)
    setRestartToken(token => token + 1)
  }

  return (
    <div className="relative flex h-full min-h-0 flex-col">
      <div
        ref={hostRef}
        className={cn('terminal-surface min-h-0 flex-1 overflow-hidden px-2 py-1', status === 'exited' && 'opacity-70')}
      />
      {status === 'connecting' && (
        <div className="pointer-events-none absolute inset-x-0 top-2 text-center text-[11px] text-muted-foreground">
          正在连接终端…
        </div>
      )}
      {status === 'error' && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center">
          <AlertCircle className="size-5 text-destructive" />
          <div className="text-xs text-muted-foreground">终端启动失败：{errorText ?? '未知错误'}</div>
          <button
            type="button"
            onClick={restart}
            className="inline-flex items-center gap-1.5 rounded-lg bg-foreground/[0.06] px-3 py-1.5 text-xs text-foreground transition-colors hover:bg-muted"
          >
            <RotateCw className="size-3.5" />
            重试
          </button>
        </div>
      )}
      {status === 'exited' && (
        <div className="flex shrink-0 items-center justify-between gap-3 border-t border-border/60 px-3 py-1.5 text-[11px] text-muted-foreground">
          <span>进程已退出（code {exitCode ?? '?'}）</span>
          <button
            type="button"
            onClick={restart}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-foreground transition-colors hover:bg-muted"
          >
            <RotateCw className="size-3" />
            重新启动
          </button>
        </div>
      )}
    </div>
  )
}