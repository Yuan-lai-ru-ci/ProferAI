import type { FetchModelsInput } from '@profer/shared'
import { discoverModels as discoverCoreModels } from '@profer/core/discover-models'
export { discoverCoreModels }

export async function testCoreChannel(input: FetchModelsInput, signal?: AbortSignal): Promise<{ success: boolean; message: string }> {
  const result = await discoverCoreModels(input, signal)
  return { success: result.success, message: result.success ? '模型目录连接成功' : result.message }
}
