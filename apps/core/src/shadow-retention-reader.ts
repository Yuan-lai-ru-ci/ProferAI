import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { assertResourcePath } from './resource-paths'

const MAX_OBJECTS = 20_000
const MAX_EXPANDED = 64 * 1024 * 1024
/** Read-only enumeration of every local loose/packed object, including unreachable objects retained for recovery. */
export function readCoreShadowObjects(repo: string, visit: (text: string) => void): void {
  const assertTree = (path: string, depth = 0) => {
    if (depth > 20) throw new Error('SHADOW_OBJECT_TREE_TOO_DEEP')
    const stat = lstatSync(assertResourcePath(path))
    if (stat.isDirectory()) { for (const entry of readdirSync(path)) assertTree(join(path, entry), depth + 1); return }
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('SHADOW_OBJECT_TREE_UNSAFE')
  }
  assertTree(repo)
  for (const name of ['commondir', 'objects/info/alternates', 'objects/info/http-alternates', 'shallow']) {
    if (existsSync(join(repo, name))) throw new Error('SHADOW_EXTERNAL_OBJECT_STORE')
  }
  const marker = JSON.parse(readFileSync(join(repo, 'profer-shadow-repo.json'), 'utf8')) as { schemaVersion?: unknown }
  if (marker.schemaVersion !== 1) throw new Error('SHADOW_REPO_FORMAT_UNSUPPORTED')
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  const git = (args: string[], input?: string) => execFileSync('git', ['--no-optional-locks', '--no-replace-objects', '--git-dir', repo, ...args], {
    input, maxBuffer: MAX_EXPANDED + 2 * 1024 * 1024, timeout: 8_000, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' },
  })
  const keys = git(['config', '--file', join(repo, 'config'), '--no-includes', '--null', '--name-only', '--list']).toString('utf8').split('\0')
  // Git for Windows initializes bare repositories with core.symlinks=false; accept only that value.
  if (keys.includes('core.symlinks') && git(['config', '--file', join(repo, 'config'), '--no-includes', '--get-all', 'core.symlinks']).toString('utf8').trim() !== 'false') throw new Error('SHADOW_REPO_CONFIG_UNSUPPORTED')
  if (keys.some(key => key && !['core.symlinks', 'core.repositoryformatversion', 'core.filemode', 'core.bare', 'core.ignorecase', 'core.precomposeunicode', 'core.excludesfile', 'core.autocrlf', 'core.safecrlf', 'core.longpaths', 'gc.auto', 'extensions.objectformat'].includes(key))) throw new Error('SHADOW_REPO_CONFIG_UNSUPPORTED')
  const rows = git(['cat-file', '--batch-all-objects', '--batch-check=%(objectname) %(objecttype) %(objectsize)']).toString('ascii').trim().split('\n').filter(Boolean)
  if (rows.length > MAX_OBJECTS) throw new Error('SHADOW_OBJECT_COUNT_LIMIT')
  let bytes = 0
  const blobs: Array<{ id: string; size: number }> = []
  for (const row of rows) {
    const match = /^([a-f0-9]{40}|[a-f0-9]{64}) (blob|tree|commit|tag) ([0-9]+)$/.exec(row)
    if (!match) throw new Error('SHADOW_OBJECT_METADATA_INVALID')
    const size = Number(match[3])
    if (!Number.isSafeInteger(size)) throw new Error('SHADOW_OBJECT_SIZE_LIMIT')
    bytes += size
    if (bytes > MAX_EXPANDED) throw new Error('SHADOW_EXPANDED_SIZE_LIMIT')
    if (match[2] === 'blob') blobs.push({ id: match[1]!, size })
  }
  if (!blobs.length) return
  const raw = git(['cat-file', '--batch'], blobs.map(item => `${item.id}\n`).join(''))
  let offset = 0
  for (const { id, size } of blobs) {
    const end = raw.indexOf(10, offset)
    if (end === -1 || raw.subarray(offset, end).toString('ascii') !== `${id} blob ${size}` || raw[end + 1 + size] !== 10) throw new Error('SHADOW_OBJECT_BATCH_INVALID')
    const data = raw.subarray(end + 1, end + 1 + size)
    const text = data.toString('utf8')
    if (!Buffer.from(text).equals(data) || text.includes('\0')) throw new Error('SHADOW_OPAQUE_BLOB')
    visit(text)
    offset = end + size + 2
  }
  if (offset !== raw.length) throw new Error('SHADOW_OBJECT_BATCH_INVALID')
}
