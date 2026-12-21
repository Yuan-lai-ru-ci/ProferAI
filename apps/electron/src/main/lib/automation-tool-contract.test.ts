import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const source = readFileSync(resolve(import.meta.dir, '../../../../../packages/agent-provider-pi/src/automation-tools.ts'), 'utf8')

describe('Automation dispatch tool parity', () => {
  test('Pi builtin schemas expose create/update boundSessionId', () => {
    expect(source.match(/boundSessionId:/g)?.length).toBeGreaterThanOrEqual(4)
    expect(source).toContain('promptAuthor: { type: \'agent\', id: ctx.sessionId }')
  })

  test('model-supplied tool parameters never set trusted TaskOrigin or TaskAuthorization', () => {
    expect(source).not.toContain('taskOrigin: args.')
    expect(source).not.toContain('taskAuthorization: args.')
    expect(source).toContain('promptAuthor: { type: \'agent\', id: ctx.sessionId }')
  })
})
