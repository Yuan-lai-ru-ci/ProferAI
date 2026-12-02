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