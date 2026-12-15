import { resolveExecutionPreferences } from '@profer/shared'
import { readGlobalExecutionPreferences } from '@profer/session-store'
import { getConfigDir } from './config-paths'
import type { AgentWorkspace } from '@profer/shared'

export function globalExecutionPreferences() {
  return readGlobalExecutionPreferences(getConfigDir()).preferences
}

export function effectiveExecutionPreferences(workspace?: AgentWorkspace) {
  return resolveExecutionPreferences(globalExecutionPreferences(), workspace?.executionPreferences)
}
