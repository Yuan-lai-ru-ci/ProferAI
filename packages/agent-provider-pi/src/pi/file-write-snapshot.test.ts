import { describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { diffSnapshots, snapshotTree, startBashChipObservation } from './file-write-snapshot'

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'profer-snapshot-'))
}

describe('snapshotTree', () => {
  test('records file metadata and skips heavy directories', async () => {
    const dir = tempDir()
    try {
      writeFileSync(join(dir, 'a.md'), 'a')
      mkdirSync(join(dir, 'node_modules'))
      writeFileSync(join(dir, 'node_modules', 'ignored.js'), 'x')

      const snapshot = await snapshotTree(dir)

      expect(snapshot).not.toBeNull()
      expect(snapshot!.has(join(dir, 'a.md'))).toBe(true)
      expect(snapshot!.has(join(dir, 'node_modules', 'ignored.js'))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('walks nested directories', async () => {
    const dir = tempDir()
    try {
      mkdirSync(join(dir, 'src', 'deep'), { recursive: true })
      writeFileSync(join(dir, 'src', 'deep', 'b.ts'), 'b')

      const snapshot = await snapshotTree(dir)

      expect(snapshot!.has(join(dir, 'src', 'deep', 'b.ts'))).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('returns null when the file budget is exceeded', async () => {
    const dir = tempDir()
    try {
      for (let index = 0; index < 5; index += 1) writeFileSync(join(dir, `f${index}.txt`), 'x')

      expect(await snapshotTree(dir, { maxFiles: 2 })).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('diffSnapshots', () => {
  test('reports added, modified, and deleted files', () => {
    const before = new Map([
      ['/repo/keep.ts', { mtimeMs: 1, size: 1 }],
      ['/repo/changed.ts', { mtimeMs: 1, size: 1 }],
      ['/repo/deleted.ts', { mtimeMs: 1, size: 1 }],
    ])
    const after = new Map([
      ['/repo/keep.ts', { mtimeMs: 1, size: 1 }],
      ['/repo/changed.ts', { mtimeMs: 2, size: 3 }],
      ['/repo/added.ts', { mtimeMs: 1, size: 1 }],
    ])

    expect(diffSnapshots(before, after).sort()).toEqual(['/repo/added.ts', '/repo/changed.ts', '/repo/deleted.ts'])
  })

  test('reports nothing when metadata is unchanged', () => {
    const snapshot = new Map([['/repo/a.ts', { mtimeMs: 1, size: 1 }]])

    expect(diffSnapshots(snapshot, snapshot)).toEqual([])
  })
})

describe('startBashChipObservation', () => {
  test('observes quoted cd and absolute targets without scanning unrelated grants or Shadow cwd', async () => {
    const root = tempDir()
    try {
      const cwd = join(root, 'cwd')
      const repo = join(root, 'other repo')
      const target = join(root, 'outputs', 'new.md')
      for (const dir of [cwd, repo]) mkdirSync(dir)
      const changed = join(repo, 'changed.ts')
      writeFileSync(changed, 'a')
      const finish = await startBashChipObservation(`cd -- '${repo}' && tool >"${target}"`, cwd, [root], true)
      writeFileSync(changed, 'abc')
      mkdirSync(join(root, 'outputs'))
      writeFileSync(target, 'added')
      writeFileSync(join(root, 'unrelated'), 'x')
      writeFileSync(join(cwd, 'shadow'), 'x')
      expect((await finish()).sort()).toEqual([changed, target].sort())
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  test('a deep subtree does not invalidate sibling changes; reads and deletions produce no chips', async () => {
    const cwd = tempDir()
    try {
      const deep = join(cwd, 'a/'.repeat(14))
      mkdirSync(deep, { recursive: true })
      const old = join(cwd, 'old')
      writeFileSync(old, 'x')
      expect(await snapshotTree(cwd, { captureContent: true })).toBeNull()
      expect(await (await startBashChipObservation('cat old', cwd, []))()).toEqual([])
      const finish = await startBashChipObservation('tool', cwd, [])
      rmSync(old)
      writeFileSync(join(cwd, 'new'), 'x')
      writeFileSync(join(deep, 'nested'), 'x')
      expect((await finish()).sort()).toEqual([join(deep, 'nested'), join(cwd, 'new')].sort())
    } finally { rmSync(cwd, { recursive: true, force: true }) }
  })

  test('rejects sibling prefixes, symlink traversal, replaced directories and explicit build paths', async () => {
    const root = tempDir()
    try {
      const cwd = join(root, 'work')
      const outside = join(root, 'work-other')
      const swapped = join(cwd, 'swapped')
      const dist = join(cwd, 'dist')
      for (const dir of [cwd, outside, swapped, dist]) mkdirSync(dir)
      symlinkSync(outside, join(cwd, 'link'), 'junction')
      const finish = await startBashChipObservation(`cd ${outside} && cd ${cwd}/link && cd ${swapped} && touch ${dist}/x`, cwd, [])
      rmSync(swapped, { recursive: true })
      symlinkSync(outside, swapped, 'junction')
      writeFileSync(join(outside, 'x'), 'x')
      writeFileSync(join(dist, 'x'), 'x')
      expect(await finish()).toEqual([])
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})
