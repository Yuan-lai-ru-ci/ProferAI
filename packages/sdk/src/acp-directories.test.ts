import { test, expect } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { authorizeDirectories, directoryCandidates } from './acp-directories'

test('目录逐项同意、拒绝、真实路径复核和取消后撤销', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'acp-dir-')))
  const [p, a, b] = [join(home, 'P'), join(home, 'A'), join(home, 'B')] as const
  const controller = new AbortController()
  try {
    for (const dir of [p, a, b]) { mkdirSync(dir); writeFileSync(join(dir, 'file'), dir) }
    symlinkSync(b, join(a, 'link'), 'dir')
    symlinkSync(join(b, 'missing'), join(a, 'dangling'))
    const requests: string[] = []
    const approve = async (title: string) => { requests.push(title); return title.endsWith(a) }
    const mainOnly = await authorizeDirectories(p, [], approve, controller.signal)
    expect(mainOnly.target('file', false)).toBe(join(p, 'file'))
    expect(() => mainOnly.target(join(a, 'file'), false)).toThrow()
    expect(requests).toHaveLength(0)
    expect(directoryCandidates(p, [a, a, b, p])).toEqual([a, b])
    expect(() => directoryCandidates(p, ['relative'])).toThrow()
    expect(() => directoryCandidates(p, [join(b, 'file')])).toThrow()
    const access = await authorizeDirectories(p, [a, b], approve, controller.signal)
    expect(access.additional).toEqual([a])
    expect(requests).toHaveLength(2)
    expect(access.target('file', false)).toBe(join(p, 'file'))
    expect(access.target(join(a, 'new', 'file'), true)).toBe(join(a, 'new', 'file'))
    expect(() => access.target(join(b, 'file'), false)).toThrow()
    expect(() => access.target(join(a, 'link', 'file'), false)).toThrow()
    expect(() => access.target(join(a, 'link', 'new'), true)).toThrow()
    expect(() => access.target(join(a, 'dangling'), true)).toThrow()
    const denied = await authorizeDirectories(p, [a], async () => false, controller.signal)
    expect(denied.additional).toEqual([])
    expect(() => denied.target(join(a, 'file'), false)).toThrow()
    controller.abort()
    expect(() => access.target('file', false)).toThrow()
  } finally { rmSync(home, { recursive: true, force: true }) }
})
