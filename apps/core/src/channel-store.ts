import { readChannelStore, writeChannelStore } from '@profer/session-store/channel-store'
import type { CoreChannelConfig } from './config'

export const readCoreChannelStore = readChannelStore<CoreChannelConfig>
export const writeCoreChannelStore = writeChannelStore<CoreChannelConfig>
