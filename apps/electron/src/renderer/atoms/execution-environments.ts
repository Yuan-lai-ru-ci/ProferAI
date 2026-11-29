import { atom } from 'jotai'
import type { ProferEnvironment } from '@profer/shared'

/** 执行环境列表投影（主进程为唯一权威；loaded=false 时展示加载态）。 */
export interface ExecutionEnvironmentsState {
  environments: ProferEnvironment[]
  currentId?: string
  loaded: boolean
}

export const executionEnvironmentsAtom = atom<ExecutionEnvironmentsState>({ environments: [], loaded: false })