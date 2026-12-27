import type { ChannelAccess, ChannelSummary } from './channel-access'
import type { existingCore } from './local-core'

export function ownerChannels(core: NonNullable<Awaited<ReturnType<typeof existingCore>>>): ChannelAccess {
  return {
    async list() { return (await core.json<{ channels: ChannelSummary[] }>('/channels')).channels },
    async add(input) { return (await core.json<{ id: string }>('/channels', input)).id },
    async rotate(id, apiKey) {
      await core.request(`/channels/${encodeURIComponent(id)}`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ apiKey }), signal: AbortSignal.timeout(5000),
      })
    },
    discover(input, signal) {
      const timeout = AbortSignal.timeout(18000)
      return core.json('/channels/discover', input, signal ? AbortSignal.any([timeout, signal]) : timeout)
    },
  }
}
