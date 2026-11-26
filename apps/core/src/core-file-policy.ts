import { lstatSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export function isPathInside(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/** Resolve the nearest existing ancestor too: a missing leaf must not hide a symlink escape.
 * Dangling links and non-ENOENT filesystem failures fail closed. */
export function canonicalFilePath(input: string): string {
  const target = resolve(input)
  try {
    lstatSync(target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const parent = dirname(target)
    if (parent === target) throw error
    return join(canonicalFilePath(parent), relative(parent, target))
  }
  return realpathSync(target)
}

export type AssertFilePath = (path: string) => string
