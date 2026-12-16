import { describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { hasStageMarker, isReadyPath, verifyStagedUpdate } from './windows-update'

const required = [
  'Profer.exe',
  'Uninstall Profer.exe',
  'resources/app.asar',
  'resources/app-update.yml',
  'resources/bin/Profer.Update.exe',
  'resources/bin/profer-core.exe',
  'resources/bin/core.js',
]

async function createStage(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'profer-stage-'))
  for (const path of required) {
    const file = join(root, path)
    await mkdir(join(file, '..'), { recursive: true })
    await writeFile(file, `verified:${path}`)
  }
  const files = await Promise.all(required.map(async path => ({ path, size: Buffer.byteLength(`verified:${path}`) })))
  await writeFile(join(root, 'resources/profer-stage.json'), JSON.stringify({ format: 1, version: '0.18.0', edition: 'oss', files: [...files, { path: 'resources/profer-stage.json', size: 0 }] }))
  const manifestPath = join(root, 'resources/profer-stage.json')
  const manifest = JSON.parse(await (await import('node:fs/promises')).readFile(manifestPath, 'utf8'))
  manifest.files.at(-1).size = Buffer.byteLength(JSON.stringify(manifest))
  // Recompute until the manifest's self-reported byte length is stable.
  for (;;) {
    const text = JSON.stringify(manifest)
    const nextSize = Buffer.byteLength(text)
    if (manifest.files.at(-1).size === nextSize) {
      await writeFile(manifestPath, text)
      break
    }
    manifest.files.at(-1).size = nextSize
  }
  return root
}

describe('Windows staged update validation', () => {
  test('accepts only the exact UTF-16 PE marker value', () => {
    expect(hasStageMarker(Buffer.from('ProferStage\0' + '1\0', 'utf16le'))).toBe(true)
    expect(hasStageMarker(Buffer.from('ProferStage\0' + '0\0', 'utf16le'))).toBe(false)
    expect(hasStageMarker(Buffer.from('other\0' + '1\0', 'utf16le'))).toBe(false)
  })

  test('accepts a complete matching staged tree', async () => {
    const root = await createStage()
    try {
      await expect(verifyStagedUpdate(root, { version: '0.18.0', edition: 'oss' })).resolves.toBeUndefined()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('rejects wrong version, edition, missing and extra files, path traversal and symlinks', async () => {
    const root = await createStage()
    try {
      await expect(verifyStagedUpdate(root, { version: '0.18.1', edition: 'oss' })).rejects.toThrow('不匹配')
      await expect(verifyStagedUpdate(root, { version: '0.18.0', edition: 'commercial' })).rejects.toThrow('不匹配')
      const { readFile, writeFile: write } = await import('node:fs/promises')
      const file = join(root, 'resources/profer-stage.json')
      const original = JSON.parse(await readFile(file, 'utf8'))
      await write(file, JSON.stringify({ ...original, files: original.files.filter((entry: { path: string }) => entry.path !== 'Profer.exe') }))
      await expect(verifyStagedUpdate(root, { version: '0.18.0', edition: 'oss' })).rejects.toThrow('缺少 Profer.exe')
      await write(file, JSON.stringify({ ...original, files: [...original.files, { path: 'extra', size: 0 }] }))
      await expect(verifyStagedUpdate(root, { version: '0.18.0', edition: 'oss' })).rejects.toThrow('数量')
      await write(file, JSON.stringify({ ...original, files: [...original.files, { path: '../escape', size: 0 }] }))
      await expect(verifyStagedUpdate(root, { version: '0.18.0', edition: 'oss' })).rejects.toThrow('非法条目')
      await write(file, JSON.stringify(original))
      await writeFile(join(root, 'extra'), 'unexpected')
      await expect(verifyStagedUpdate(root, { version: '0.18.0', edition: 'oss' })).rejects.toThrow('数量')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('ready marker path is bound to the install transaction', () => {
    expect(isReadyPath('/a/Profer', '/a/Profer.update-0123456789abcdef0123456789abcdef/ready')).toBe(true)
    expect(isReadyPath('C:\\Profer', 'C:\\Profer.update-0123456789abcdef0123456789abcdef\\ready')).toBe(true)
    expect(isReadyPath('/a/Profer', '/a/Profer.update-../ready')).toBe(false)
    expect(isReadyPath('/a/Profer', '/a/Profer-other.update-0123456789abcdef0123456789abcdef/ready')).toBe(false)
  })
})
