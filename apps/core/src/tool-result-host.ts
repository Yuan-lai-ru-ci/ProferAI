import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { PiToolResultPersistPort } from '@profer/agent-provider-pi'
import type { CoreRetentionWritePorts, RetentionWriteContext } from '../../../packages/session-store/src/retention-coordinator'
import { hostKey } from './process-host'

export interface CoreToolResultPersistPort extends PiToolResultPersistPort {
  persist(input: Parameters<PiToolResultPersistPort['persist']>[0], context?: RetentionWriteContext): { path: string } | null
}

/** 内容身份/宿主根授权和pin先于业务写；不把path返回视为跨session读取授权。 */
export function createCoreToolResultPersist(dataDir: string, retention?: CoreRetentionWritePorts): CoreToolResultPersistPort {
  const root = resolve(dataDir)
  function check(path: string): void {
    const rel = relative(root, path)
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error('tool result路径越界')
    let cursor = root
    for (const part of rel.split(sep)) {
      cursor = join(cursor, part)
      if (existsSync(cursor) && lstatSync(cursor).isSymbolicLink()) throw new Error('tool result路径包含符号链接')
    }
    if (existsSync(path)) {
      const realRel = relative(realpathSync(root), realpathSync(path))
      if (!realRel || realRel === '..' || realRel.startsWith(`..${sep}`) || isAbsolute(realRel)) throw new Error('tool result真实路径越界')
    }
  }
  return {
    persist({ sessionId, toolCallId, text, isJson }, context) {
      const lease = retention?.coordinator.enterWriter(retention.writerId, context?.retentionToken ?? retention.token)
      try {
        const dir = join(root, 'tool-results', hostKey(sessionId))
        const hash = createHash('sha256').update(text).digest('hex')
        const path = join(dir, `${hostKey(toolCallId)}-${hash}.${isJson ? 'json' : 'txt'}`)
        check(path)
        if (retention && lease) retention.pins.create({ owner: { kind: 'agent', id: sessionId }, writerId: retention.writerId,
          objects: [{ objectId: path, path, sha256: hash, bytes: Buffer.byteLength(text) }] }, lease.token)
        mkdirSync(dir, { recursive: true }); check(path)
        if (!existsSync(path)) {
          const temporary = `${path}.${randomUUID()}.tmp`
          const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600)
          try { writeFileSync(fd, text, 'utf8'); fsyncSync(fd) } finally { closeSync(fd) }
          check(path); renameSync(temporary, path)
        }
        check(path)
        if (!lstatSync(path).isFile()) throw new Error('tool result不是普通文件')
        const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
        try { if (createHash('sha256').update(readFileSync(fd)).digest('hex') !== hash) throw new Error('tool result内容身份不匹配') } finally { closeSync(fd) }
        return { path }
      } finally { lease?.release() }
    },
  }
}
