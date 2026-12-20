import { createFileWriteChipLedger } from '@profer/agent-runtime'

export { createFileWriteChipLedger, type FileWriteChipFact } from '@profer/agent-runtime'

/** 桌面准备阶段和 Provider 出口共用；独立 Core 按运行单独建立。 */
export const fileWriteChips = createFileWriteChipLedger()
