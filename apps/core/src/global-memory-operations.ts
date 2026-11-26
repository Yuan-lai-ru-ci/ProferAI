import type { GlobalMemorySummary, SkillFileContent, SkillFileNode } from '@profer/shared'
import {
  deleteGlobalMemoryFile,
  getGlobalMemorySummary,
  listGlobalMemoryFiles,
  readGlobalMemoryFile,
  searchGlobalMemory,
  writeGlobalMemoryFile,
} from '../../../packages/user-memory/src/index'
import type { CoreResourceOperationContext } from './resource-paths'

export const CORE_GLOBAL_MEMORY_OPERATIONS = [
  'getGlobalMemorySummary', 'listGlobalMemoryFiles', 'readGlobalMemoryFile',
  'writeGlobalMemoryFile', 'deleteGlobalMemoryFile', 'searchGlobalMemory',
] as const

function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`INVALID_DOMAIN_REQUEST:${label}不能为空`)
  return value
}

/** 记忆包的校验异常都是用户可纠正的输入问题；转成专用前缀，由领域错误投影成 400。 */
function asInvalid(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error)
  return new Error(`GLOBAL_MEMORY_INVALID:${message || '全局记忆操作失败'}`)
}

/** 全局用户记忆：直接复用 @profer/user-memory，路径/锁/大小校验与其他宿主完全一致。 */
export function executeCoreGlobalMemoryOperation(context: CoreResourceOperationContext, operation: string, args: unknown[]): unknown {
  const configDir = context.config.configDir
  try {
    switch (operation) {
      case 'getGlobalMemorySummary': return getGlobalMemorySummary(configDir) satisfies GlobalMemorySummary
      case 'listGlobalMemoryFiles': return listGlobalMemoryFiles(configDir) satisfies SkillFileNode[]
      case 'readGlobalMemoryFile': return readGlobalMemoryFile(configDir, text(args[0], '记忆文件路径')) satisfies SkillFileContent
      case 'writeGlobalMemoryFile': return void writeGlobalMemoryFile(configDir, text(args[0], '记忆文件路径'), text(args[1], '记忆内容'))
      case 'deleteGlobalMemoryFile': return void deleteGlobalMemoryFile(configDir, text(args[0], '记忆文件路径'))
      case 'searchGlobalMemory': {
        const topK = args[1] === undefined ? 10 : args[1]
        if (typeof topK !== 'number' || !Number.isSafeInteger(topK) || topK < 1 || topK > 50) throw new Error('INVALID_DOMAIN_REQUEST:搜索条数无效')
        return searchGlobalMemory(configDir, text(args[0], '搜索词'), topK)
      }
      default: throw new Error('UNSUPPORTED_DOMAIN_OPERATION')
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    if (message.startsWith('INVALID_DOMAIN_REQUEST:') || message === 'UNSUPPORTED_DOMAIN_OPERATION') throw error
    throw asInvalid(error)
  }
}
