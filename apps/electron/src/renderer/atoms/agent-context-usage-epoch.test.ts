import { expect, test } from 'bun:test'
import { createStore } from 'jotai'
import { agentSessionContextUsageEpochAtomFamily, agentStreamingStatesAtom, applyAgentEvent, type AgentStreamState } from './agent-atoms'

const initial = (): AgentStreamState => ({ running: true, content: '', toolActivities: [] })
test('usage boundary watermark survives session stream cleanup/reset and stays per-store/per-session', () => {
  const store = createStore(); const other = createStore()
  const epoch = agentSessionContextUsageEpochAtomFamily('s')
  const write = (state: AgentStreamState) => store.set(agentStreamingStatesAtom, new Map([['s', state]]))
  write(initial())
  write(applyAgentEvent(store.get(agentStreamingStatesAtom).get('s')!, { type: 'compact_complete' }))
  expect(store.get(epoch)).toBe(1)
  store.set(agentStreamingStatesAtom, new Map())
  expect(store.get(epoch)).toBe(1)
  write(initial())
  expect(store.get(agentStreamingStatesAtom).get('s')?.contextUsageEpoch).toBe(1)
  write(applyAgentEvent(store.get(agentStreamingStatesAtom).get('s')!, { type: 'compact_complete' }))
  expect(store.get(epoch)).toBe(2)
  expect(store.get(agentSessionContextUsageEpochAtomFamily('other'))).toBe(0)
  expect(other.get(epoch)).toBe(0)
})

test('a boundary received after stream deletion advances retained watermark before any re-render', () => {
  const store = createStore(); const epoch = agentSessionContextUsageEpochAtomFamily('s')
  store.set(agentStreamingStatesAtom, new Map([['s', applyAgentEvent(initial(), { type: 'compact_complete' })]]))
  expect(store.get(epoch)).toBe(1)
  store.set(agentStreamingStatesAtom, new Map())
  // Production listener processes control events with a fresh fallback state when session map is empty.
  store.set(agentStreamingStatesAtom, previous => new Map(previous).set('s', applyAgentEvent(previous.get('s') ?? initial(), { type: 'compact_complete' })))
  expect(store.get(epoch)).toBe(2)
  store.set(agentStreamingStatesAtom, new Map())
  store.set(agentStreamingStatesAtom, new Map([['s', initial()]]))
  expect(store.get(epoch)).toBe(2)
  expect(store.get(agentStreamingStatesAtom).get('s')?.contextUsageEpoch).toBe(2)
})
