import { useAtomValue } from 'jotai'
import type { createStore } from 'jotai/vanilla'
import { coreTargetsAtom } from '@/atoms/core-target-atoms'
import type { CoreTargetsSnapshot } from '@/types/settings'

/** 等主进程确认实际路由（不放行首帧占位值）。本机直跑无需握手；远程离线不回退。 */
export function coreTargetReady(snapshot: CoreTargetsSnapshot): boolean {
  const current = snapshot.targets.find(target => target.id === snapshot.currentId)
  if (!current) return false
  if (snapshot.currentId === 'local' && current.executionOwner === 'legacy') return true
  return snapshot.startup !== 'restoring' && current.status === 'connected'
}

/**
 * 「Core 已切换」类拒绝是过期请求的正常结果，不是故障。
 *
 * 主进程按目标代次作废旧请求时会抛这些消息（维护作用域、Chat 路由、preload
 * 资源作用域各有一处），渲染层不应把它们当成错误刷控制台。
 */
export function isCoreSwitchError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '')
  return /Core\s*已切换/.test(message)
}

export function useCoreTargetReady(): boolean {
  return coreTargetReady(useAtomValue(coreTargetsAtom))
}

/** 就绪后执行一次；未就绪时等待目标快照变为可路由。返回取消函数。 */
export function runWhenCoreReady(store: ReturnType<typeof createStore>, task: () => void): () => void {
  if (coreTargetReady(store.get(coreTargetsAtom))) {
    task()
    return () => {}
  }
  let done = false
  let unsubscribe: () => void = () => {}
  unsubscribe = store.sub(coreTargetsAtom, () => {
    if (done || !coreTargetReady(store.get(coreTargetsAtom))) return
    done = true
    unsubscribe()
    task()
  })
  return () => { done = true; unsubscribe() }
}