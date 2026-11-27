import { atomWithStorage, createJSONStorage } from 'jotai/utils'

/** 主窗口继承原有持久偏好；拆窗只记自己这一扇窗口的选择，刷新不重置。 */
export function createWindowSidebarCollapsedAtom(search: string, backing?: { local?: Storage; session?: Storage }) {
  const detached = new URLSearchParams(search).get('layout') === 'detached-session'
  const storage = createJSONStorage<boolean>(() => detached
    ? (backing?.session ?? globalThis.sessionStorage)
    : (backing?.local ?? globalThis.localStorage))
  return atomWithStorage(detached ? 'profer-detached-sidebar-collapsed' : 'profer-sidebar-collapsed', detached, storage, { getOnInit: true })
}
