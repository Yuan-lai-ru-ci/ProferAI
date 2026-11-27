import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, symlinkSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { blobPath, hashBlob, writeBlob, readBlob, writeBlobSync } from './blob-store'

test('strict hash, symlink shard/file, corrupt bytes and missing content have safe outcomes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'blob-integrity-'))
  try {
    const paths = { blobsDir: join(root, 'blobs') }, value = '原文😀', hash = hashBlob(value)
    for (const invalid of ['../outside', hash.slice(7), hash.toUpperCase(), '', 'sha256:' + 'a'.repeat(63)]) expect(() => blobPath(paths, invalid)).toThrow('INVALID_BLOB_HASH')
    expect(await readBlob(paths, hash)).toBeNull()
    const result = await writeBlob(paths, value)
    expect(result.bytes).toBe(Buffer.byteLength(value))
    expect(await readBlob(paths, hash)).toBe(value)
    writeFileSync(blobPath(paths, hash), Buffer.from([0xff, 0x80]))
    expect(await readBlob(paths, hash)).toBeNull()
    expect(() => writeBlobSync(paths, value)).toThrow('BLOB_CORRUPT')
    rmSync(paths.blobsDir, { recursive: true })
    mkdirSync(paths.blobsDir); mkdirSync(join(root, 'outside'))
    symlinkSync(join(root, 'outside'), join(paths.blobsDir, hash.slice(7, 9)))
    expect(() => blobPath(paths, hash)).toThrow('UNSAFE_BLOB_PATH')
    rmSync(paths.blobsDir, { recursive: true })
    const file = blobPath(paths, hash); mkdirSync(dirname(file), { recursive: true })
    writeFileSync(join(root, 'secret'), value); symlinkSync(join(root, 'secret'), file)
    await expect(readBlob(paths, hash)).rejects.toThrow('UNSAFE_BLOB_PATH')
  } finally { rmSync(root, { recursive: true, force: true }) }
})
