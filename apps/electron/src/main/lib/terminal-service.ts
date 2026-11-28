/**
 * Terminal Service — 终端 Tab 的主进程门面。
 *
 * 契约：
 * - 每个终端归属一个 Agent 会话与一个发起窗口（WebContents）。输出只回发给发起窗口，
 *   避免多窗口下把某个窗口的终端内容投递到别的窗口。
 * - terminalId 由 Renderer 生成；主进程只在创建时记住所有权，后续操作校验存在性。
 * - 关闭窗口/会话/应用都要回收 PTY，因此这里统一提供 killTerminalsByOwner / stopAllTerminals。
 */

import { app, webContents, type WebContents } from 'electron'
import {
  isValidTerminalId,
  TERMINAL_IPC_CHANNELS,
  type TerminalCreateInput,
  type TerminalExitEvent,
  type TerminalInput,
  type TerminalOutputEvent,
  type TerminalResizeInput,
  type TerminalSnapshot,
  type TerminalState,
} from '@profer/shared'
import { resolveTerminalCwd } from './terminal-cwd'
import { terminalRuntimeClient } from './terminal-runtime-client'
import {
  appendTerminalOutput,
  createTerminalOutputBuffer,
  type TerminalOutputBuffer,
} from './terminal-output-buffer'

/** 回放缓冲上限：约等于 xterm 5000 行 scrollback 的量级。 */
const MAX_REPLAY_CHARS = 1_000_000

interface ManagedTerminal {
  state: TerminalState
  sessionId: string
  ownerWebContentsId: number
}

const terminals = new Map<string, ManagedTerminal>()
const buffers = new Map<string, TerminalOutputBuffer>()
const sessionTerminals = new Map<string, Set<string>>()
/** 已挂过 destroyed 监听的发起窗口，避免每个终端重复注册。 */
const watchedOwners = new Set<number>()
let initialized = false

function initialize(): void {
  if (initialized) return
  initialized = true
  terminalRuntimeClient.onOutput((event) => {
    if (!terminals.has(event.terminalId)) return
    appendBuffer(event)
    sendToOwner(event.terminalId, TERMINAL_IPC_CHANNELS.OUTPUT, event)
  })
  terminalRuntimeClient.onExit((event) => {
    appendExit(event)
  })
  // 应用退出时不让 shell 变成孤儿进程；Electron 自身也会带走 utilityProcess。
  app.on('will-quit', () => { void stopAllTerminals() })
  terminalRuntimeClient.onDown(() => {
    // 运行时整体不可用：让每个终端的视图都收到退出事件，避免停在「假活」界面。
    for (const [terminalId, managed] of terminals) {
      managed.state = { ...managed.state, pid: 0 }
      buffers.delete(terminalId)
      sendToOwner(terminalId, TERMINAL_IPC_CHANNELS.EXIT, { terminalId, exitCode: -1 } satisfies TerminalExitEvent)
    }
    terminals.clear()
    sessionTerminals.clear()
  })
}

export async function createTerminal(input: TerminalCreateInput, sender: WebContents): Promise<TerminalState> {
  initialize()
  validateCreateInput(input)
  const existing = terminals.get(input.terminalId)
  if (existing) return existing.state

  const cwd = resolveTerminalCwd(input.cwd)
  buffers.set(input.terminalId, createTerminalOutputBuffer())

  let state: TerminalState
  try {
    state = await terminalRuntimeClient.create({ ...input, cwd })
  } catch (error) {
    buffers.delete(input.terminalId)
    throw error
  }

  terminals.set(input.terminalId, { state, sessionId: input.sessionId, ownerWebContentsId: sender.id })
  watchOwnerWindow(sender)
  const owned = sessionTerminals.get(input.sessionId) ?? new Set<string>()
  owned.add(input.terminalId)
  sessionTerminals.set(input.sessionId, owned)
  return state
}

export async function writeTerminal(input: TerminalInput): Promise<void> {
  if (!terminals.has(input.terminalId)) throw new Error('终端不存在')
  await terminalRuntimeClient.input(input)
}

export async function resizeTerminal(input: TerminalResizeInput): Promise<void> {
  if (!terminals.has(input.terminalId)) return
  await terminalRuntimeClient.resize(input)
}

export function killTerminal(terminalId: string): void {
  if (!terminals.has(terminalId)) return
  // 真实回收由运行时 onExit 回调完成，这里只下指令，保证 exit 事件仍会送达视图。
  terminalRuntimeClient.kill(terminalId)
}

/** 关闭某个 Agent 会话的全部终端（删除会话、归档、会话回收时调用）。 */
export function killTerminalsBySession(sessionId: string): void {
  const owned = sessionTerminals.get(sessionId)
  if (!owned) return
  for (const terminalId of [...owned]) killTerminal(terminalId)
}

/** 关闭某个窗口打开的终端（窗口关闭时调用）。 */
export function killTerminalsByOwner(ownerWebContentsId: number): void {
  for (const [terminalId, managed] of terminals) {
    if (managed.ownerWebContentsId === ownerWebContentsId) killTerminal(terminalId)
  }
}

/** 渲染进程重载后用它把仍在运行的终端挂回工作页（Cmd+R / 刷新不应丢终端）。 */
export function listTerminalsForOwner(ownerWebContentsId: number): TerminalState[] {
  return [...terminals.values()]
    .filter(managed => managed.ownerWebContentsId === ownerWebContentsId)
    .map(managed => managed.state)
}

export function getTerminalSnapshot(terminalId: string): TerminalSnapshot {
  const managed = terminals.get(terminalId)
  if (!managed) throw new Error('终端不存在')
  const buffer = buffers.get(terminalId) ?? createTerminalOutputBuffer()
  return { state: managed.state, output: buffer.output, sequence: buffer.sequence }
}

export async function stopAllTerminals(): Promise<void> {
  terminals.clear()
  buffers.clear()
  sessionTerminals.clear()
  await terminalRuntimeClient.stop()
}

/** 窗口销毁即回收它打开的终端，避免留下看不到、关不掉的 shell 进程。 */
function watchOwnerWindow(owner: WebContents): void {
  if (watchedOwners.has(owner.id)) return
  watchedOwners.add(owner.id)
  owner.once('destroyed', () => {
    watchedOwners.delete(owner.id)
    killTerminalsByOwner(owner.id)
  })
}

function appendBuffer(event: TerminalOutputEvent): void {
  const current = buffers.get(event.terminalId) ?? createTerminalOutputBuffer()
  buffers.set(event.terminalId, appendTerminalOutput(current, event, MAX_REPLAY_CHARS))
}

function appendExit(event: TerminalExitEvent): void {
  // 视图需要知道退出码，因此在清理元数据之前先投递事件。
  sendToOwner(event.terminalId, TERMINAL_IPC_CHANNELS.EXIT, event)
  const managed = terminals.get(event.terminalId)
  terminals.delete(event.terminalId)
  buffers.delete(event.terminalId)
  if (!managed) return
  const owned = sessionTerminals.get(managed.sessionId)
  owned?.delete(event.terminalId)
  if (owned && owned.size === 0) sessionTerminals.delete(managed.sessionId)
}

function sendToOwner(terminalId: string, channel: string, payload: unknown): void {
  const managed = terminals.get(terminalId)
  const owner = managed ? webContents.fromId(managed.ownerWebContentsId) : null
  if (!owner || owner.isDestroyed()) return
  owner.send(channel, payload)
}

function validateCreateInput(input: TerminalCreateInput): void {
  if (!isValidTerminalId(input?.terminalId)) throw new Error('终端 ID 无效')
  if (typeof input.sessionId !== 'string' || !input.sessionId) throw new Error('终端缺少所属会话')
  if (typeof input.cols !== 'number' || typeof input.rows !== 'number') throw new Error('终端尺寸无效')
}