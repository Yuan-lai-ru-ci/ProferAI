import { describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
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
  test('只读命令不观察：命令执行期间别处改动的文件不会算到它头上', async () => {
    const cwd = tempDir()
    try {
      const read = join(cwd, 'a.ts')
      writeFileSync(read, 'a')
      for (const command of [`cat ${read}`, 'rg pattern .', 'git status', 'git diff --stat', 'ls -la', "sed -n '1,5p' a.ts", 'bun test']) {
        const finish = await startBashChipObservation(command, cwd, [])
        writeFileSync(read, `changed by someone else ${command}`)
        writeFileSync(join(cwd, 'other.ts'), `new ${command}`)
        expect(await finish()).toEqual([])
      }
    } finally { rmSync(cwd, { recursive: true, force: true }) }
  })

  test('重定向只观察明确目标，同目录里并发改动的文件不算', async () => {
    const cwd = tempDir()
    try {
      const notes = join(cwd, 'notes.md')
      const sibling = join(cwd, 'sibling.ts')
      writeFileSync(notes, 'a')
      writeFileSync(sibling, 'a')
      const finish = await startBashChipObservation('echo more >> notes.md', cwd, [])
      writeFileSync(notes, 'a more')
      writeFileSync(sibling, 'concurrently edited')
      expect(await finish()).toEqual([notes])
    } finally { rmSync(cwd, { recursive: true, force: true }) }
  })

  test('只改 mtime 不改内容（touch）不产生改动 chip；新建文件算改动', async () => {
    const cwd = tempDir()
    try {
      const existing = join(cwd, 'keep.md')
      writeFileSync(existing, 'same')
      const finish = await startBashChipObservation('touch keep.md new.md', cwd, [])
      utimesSync(existing, new Date(), new Date(Date.now() + 5000))
      writeFileSync(join(cwd, 'new.md'), 'created')
      expect(await finish()).toEqual([join(cwd, 'new.md')])
    } finally { rmSync(cwd, { recursive: true, force: true }) }
  })

  test('heredoc 正文不当作命令解析；cd 与绝对目标按写入口径生效', async () => {
    const root = tempDir()
    try {
      const cwd = join(root, 'cwd')
      const repo = join(root, 'other repo')
      const target = join(root, 'outputs', 'new.md')
      for (const dir of [cwd, repo]) mkdirSync(dir)
      const changed = join(repo, 'changed.ts')
      writeFileSync(changed, 'a')
      const finish = await startBashChipObservation(
        `cd -- '${repo}' && cat > "${target}" <<'EOF'\n> ${changed}\nEOF`, cwd, [root], true)
      writeFileSync(changed, 'abc')
      mkdirSync(join(root, 'outputs'))
      writeFileSync(target, 'added')
      writeFileSync(join(root, 'unrelated'), 'x')
      writeFileSync(join(cwd, 'shadow'), 'x')
      expect(await finish()).toEqual([target])
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  test('有写入意图但无可解析目标的命令回退到目录观察；深层子树不影响兄弟目录', async () => {
    const cwd = tempDir()
    try {
      const deep = join(cwd, 'a/'.repeat(14))
      mkdirSync(deep, { recursive: true })
      const old = join(cwd, 'old')
      writeFileSync(old, 'x')
      expect(await snapshotTree(cwd, { captureContent: true })).toBeNull()
      const finish = await startBashChipObservation('git stash pop', cwd, [])
      rmSync(old)
      writeFileSync(join(cwd, 'new'), 'x')
      writeFileSync(join(deep, 'nested'), 'x')
      expect((await finish()).sort()).toEqual([join(deep, 'nested'), join(cwd, 'new')].sort())
    } finally { rmSync(cwd, { recursive: true, force: true }) }
  })

  test('显式目录目标（mkdir / cp 到新目录）下的新建文件算改动', async () => {
    const cwd = tempDir()
    try {
      const finish = await startBashChipObservation('mkdir -p reports && cp a.txt reports/', cwd, [])
      mkdirSync(join(cwd, 'reports'))
      writeFileSync(join(cwd, 'reports', 'a.txt'), 'copied')
      expect(await finish()).toEqual([join(cwd, 'reports', 'a.txt')])
    } finally { rmSync(cwd, { recursive: true, force: true }) }
  })

  test('cp -r 到新目录：目录里的文件算新建', async () => {
    const cwd = tempDir()
    try {
      const finish = await startBashChipObservation('cp -r src snapshot', cwd, [])
      mkdirSync(join(cwd, 'snapshot'))
      writeFileSync(join(cwd, 'snapshot', 'a.ts'), 'x')
      expect(await finish()).toEqual([join(cwd, 'snapshot', 'a.ts')])
    } finally { rmSync(cwd, { recursive: true, force: true }) }
  })

  test('拒绝符号链接逃逸、被替换目录和显式构建目录', async () => {
    const root = tempDir()
    try {
      const cwd = join(root, 'work')
      const outside = join(root, 'work-other')
      const swapped = join(cwd, 'swapped')
      const dist = join(cwd, 'dist')
      for (const dir of [cwd, outside, swapped, dist]) mkdirSync(dir)
      symlinkSync(outside, join(cwd, 'link'), 'junction')
      const finish = await startBashChipObservation(`cd ${cwd}/link && git stash pop && touch ${dist}/x`, cwd, [])
      rmSync(swapped, { recursive: true, force: true })
      symlinkSync(outside, swapped, 'junction')
      writeFileSync(join(outside, 'x'), 'x')
      writeFileSync(join(dist, 'x'), 'x')
      expect(await finish()).toEqual([])
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})
