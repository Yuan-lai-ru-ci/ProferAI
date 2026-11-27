import { join, relative, resolve, sep } from 'node:path'
import { isValidProjectSessionId } from '@profer/session-store/project-session-paths'
import type { RetentionObjectRef, RetentionOwner } from '../../../packages/session-store/src/retention-coordinator'
import { hostKey } from './process-host'

export const FILE_WRITERS = { agentUpload: 'core-agent-upload', agentSessionFile: 'core-agent-session-file', chatAttachment: 'core-chat-attachment', toolResult: 'core-tool-result' } as const
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const importBatch = /^import-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

/** Validate pending paths even when an interrupted upload has only written its backup. */
export function assertOwnedFile(configDir: string, object: RetentionObjectRef, owner: RetentionOwner, writer: string): void {
  const invalid = () => { throw new Error('RETENTION_FILE_NOT_OWNED') }
  if (!isValidProjectSessionId(owner.id) || !object.sha256 || !Number.isSafeInteger(object.bytes) || object.bytes! < 0 || resolve(object.path) !== object.path) invalid()
  const parts = relative(configDir, object.path).split(sep)
  if (writer === FILE_WRITERS.chatAttachment) {
    const name = parts[2] ?? ''
    if (owner.kind !== 'chat' || !uuid.test(owner.id) || parts.length !== 3 || parts[0] !== 'attachments' || parts[1] !== owner.id
      || !uuid.test(name.replace(/\.[a-z0-9]{1,12}$/i, '')) || object.objectId !== `${owner.id}/${name}`) invalid()
    return
  }
  if (owner.kind !== 'agent' || object.objectId !== object.path) invalid()
  if (writer === FILE_WRITERS.toolResult) {
    if (parts.length !== 4 || parts[0] !== 'core-runtime' || parts[1] !== 'tool-results' || parts[2] !== hostKey(owner.id)
      || !/^[0-9a-f]{64}-[0-9a-f]{64}\.(json|txt)$/.test(parts[3]!) || parts[3]!.slice(65,129) !== object.sha256) invalid()
    return
  }
  // 会话文件导入：主文件落会话工作台根目录，保护副本按 import 批次隔离。
  if (writer === FILE_WRITERS.agentSessionFile) {
    const primary = parts.length === 3 && parts[0] === 'session-workspaces' && parts[1] === owner.id
    const backup = parts.length === 4 && parts[0] === 'agent-attachment-backups' && parts[1] === owner.id && importBatch.test(parts[2]!)
    const name = parts.at(-1)!
    if ((!primary && !backup) || !name || name === '.' || name === '..') invalid()
    return
  }
  if (writer !== FILE_WRITERS.agentUpload) invalid()
  const name = parts.at(-1)!, upload = parts.at(-2)!
  if (!uuid.test(upload) || !name || name === '..' || name === '.') invalid()
  const primary = join(configDir, 'session-workspaces', owner.id, 'attachments', upload, name)
  const backup = join(configDir, 'agent-attachment-backups', owner.id, upload, name)
  if (object.path !== primary && object.path !== backup) invalid()
}
