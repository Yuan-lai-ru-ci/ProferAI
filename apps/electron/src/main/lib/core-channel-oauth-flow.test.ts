import { expect, test } from 'bun:test'
import { bindCoreChannelOAuth } from './core-channel-oauth-flow'

test('desktop callback does not write through a switched Core', async () => {
  let resolveBrowser!: (value: string) => void
  let started!: () => void
  const browserStarted = new Promise<void>(resolve => { started = resolve })
  const browser = new Promise<string>(resolve => { resolveBrowser = resolve })
  const destinations: string[] = []
  let active = 'owner-a'
  const login = bindCoreChannelOAuth({
    assertCurrent() { if (active !== 'owner-a') throw new Error('target switched') },
    validateChannel: async () => {},
    login: () => { started(); return browser },
    write: async value => { destinations.push(active); return value },
  })
  await browserStarted
  active = 'owner-b'
  resolveBrowser('fixture')
  await expect(login).rejects.toThrow('target switched')
  expect(destinations).toEqual([])
})
