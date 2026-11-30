import { useAtomValue } from 'jotai'
import type { createStore } from 'jotai/vanilla'
import { coreTargetsAtom } from '@/atoms/core-target-atoms'
import type { CoreTargetsSnapshot } from '@/types/settings'

/**
 * 当前目标是否已经能承载路由请求。
 *
 * 启动期快照是 starting/connecting：此时渲染层发起目录/列表请求只会得到
 * 「本机Core尚未就绪」，并在主进程留下成片的 handler 错误。legacy 本机
 * （桌面执行链）不经过 Core，始终可用；远程目标只在握手完成后才可路由。
 */
export function coreTargetReady(snapshot: CoreTargetsSnapshot): boolean {
  const current = snapshot.targets.find(target => target.id === snapshot.currentId)
  // 目标列表里没有当前目标时不做阻塞：真实快照总会带上当前目标，
  // 这里只兜底旧快照/窗口交接中的过渡态。
  if (!current) return true
  return current.executionOwner === 'legacy' || current.status === 'connected'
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