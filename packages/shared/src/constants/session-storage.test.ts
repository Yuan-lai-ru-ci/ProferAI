import { test, expect } from 'bun:test'
import { parseSessionBlobPath, validateSessionBlobRefs, readSessionBlobRefs } from './session-storage'
const ref = { path: 'message.content[0].text', hash: `sha256:${'a'.repeat(64)}`, chars: 4, bytes: 4 }
test('strict validation distinguishes malformed presence from absent refs while loose reader stays compatible', () => {
  expect(validateSessionBlobRefs({})).toEqual({ ok: true, refs: [] })
  for (const value of [null, {}, 'broken', [null], [{ ...ref, hash: '../outside' }], [{ ...ref, chars: -1 }], [{ ...ref, bytes: Infinity }]]) expect(validateSessionBlobRefs({ _proferBlobs: value }).ok).toBe(false)
  expect(JSON.stringify(readSessionBlobRefs({ _proferBlobs: [{ path: 'x', hash: 'legacy' }] }))).toBe('[{"path":"x","hash":"legacy"}]')
  expect(validateSessionBlobRefs({ _proferBlobs: [ref] }).ok).toBe(true)
})
test('path grammar fully consumes input, rejects prototype/control/ambiguous syntax and overlapping targets', () => {
  expect(parseSessionBlobPath('message.content[0].text')).toEqual(['message', 'content', '0', 'text'])
  expect(parseSessionBlobPath('message.content.0.text')).toEqual(['message', 'content', '0', 'text'])
  for (const path of ['', '.x', '/x', 'C:x', 'a..b', 'a[00]', 'a[0]bad', 'a.__proto__.x', 'constructor.x', 'x.prototype', 'a\0b', 'a[-1]', '_proferBlobs']) {
    expect(validateSessionBlobRefs({ _proferBlobs: [{ ...ref, path }] }).ok).toBe(false)
  }
  expect(validateSessionBlobRefs({ _proferBlobs: [ref, { ...ref, path: 'message.content.0.text' }] }).ok).toBe(false)
  expect(validateSessionBlobRefs({ _proferBlobs: [ref, { ...ref, path: 'message.content' }] }).ok).toBe(false)
})
