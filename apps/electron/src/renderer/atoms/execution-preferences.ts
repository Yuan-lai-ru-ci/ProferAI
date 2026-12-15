import { atom } from 'jotai'
import type { GlobalExecutionPreferencesSnapshot, WorkspaceExecutionPreferences } from '@profer/shared'
import { coreCatalogRevisionAtom, coreTargetsAtom } from './core-target-atoms'

export const executionScopeAtom = atom(get => {
  const { currentId, generation } = get(coreTargetsAtom)
  return JSON.stringify([currentId, generation])
})

type State = { scope: string; revision: number; snapshot?: GlobalExecutionPreferencesSnapshot; error?: string }
const stateAtom = atom<State | undefined>(undefined)
export const executionStateAtom = atom(get => {
  const state = get(stateAtom)
  return state?.scope === get(executionScopeAtom) ? state : undefined
})
export const loadExecutionAtom = atom(null, async (get, set, retry = false) => {
  const revision = get(coreCatalogRevisionAtom)
  const current = get(executionStateAtom)
  if (!retry && current?.revision === revision) return
  // 其他窗口更新后由工作区广播触发刷新，保留显示中的快照，避免表单重置。
  const pending = { scope: get(executionScopeAtom), revision, snapshot: current?.snapshot }
  set(stateAtom, pending)
  try {
    const snapshot = await window.electronAPI.getGlobalExecutionPreferences()
    if (get(executionStateAtom) === pending) set(acceptExecutionAtom, pending.scope, snapshot)
  } catch (error) {
    if (get(executionStateAtom) === pending) set(stateAtom, { scope: pending.scope, revision, error: error instanceof Error ? error.message : '读取执行偏好失败' })
  }
})
export const acceptExecutionAtom = atom(null, (get, set, scope: string, snapshot: GlobalExecutionPreferencesSnapshot) => {
  if (scope === get(executionScopeAtom) && snapshot.updatedAt >= (get(executionStateAtom)?.snapshot?.updatedAt ?? 0)) {
    set(stateAtom, { scope, revision: get(coreCatalogRevisionAtom), snapshot })
  }
})

export function patchPreferences(prefs: WorkspaceExecutionPreferences, patch: WorkspaceExecutionPreferences) {
  const next = { ...prefs, ...patch }
  for (const key of Object.keys(next) as (keyof WorkspaceExecutionPreferences)[]) {
    if (next[key] === undefined) delete next[key]
  }
  return next
}
