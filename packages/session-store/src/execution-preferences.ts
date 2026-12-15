import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseGlobalExecutionPreferences, type GlobalExecutionPreferencesSnapshot } from '@profer/shared'

const filename = 'execution-preferences.json'

/** 与当前 Core 配置根绑定。只有首次使用时允许缺省，损坏的配置不能静默改走其他模型。 */
export function readGlobalExecutionPreferences(configDir: string): GlobalExecutionPreferencesSnapshot {
  let text: string
  try {
    text = readFileSync(join(configDir, filename), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { preferences: {}, updatedAt: 0 }
    throw error
  }
  const snapshot: unknown = JSON.parse(text)
  if (!snapshot || typeof snapshot !== 'object' || !('preferences' in snapshot) || !('updatedAt' in snapshot)
    || typeof snapshot.updatedAt !== 'number' || !Number.isSafeInteger(snapshot.updatedAt) || snapshot.updatedAt <= 0) {
    throw new Error('全局执行偏好文件格式无效')
  }
  return { preferences: parseGlobalExecutionPreferences(snapshot.preferences), updatedAt: snapshot.updatedAt }
}

/** 同一配置根由一个执行宿主持有写权；在该宿主内同步比较版本并原子替换。 */
export function writeGlobalExecutionPreferences(
  configDir: string, preferences: unknown, expectedUpdatedAt: number,
): GlobalExecutionPreferencesSnapshot {
  const current = readGlobalExecutionPreferences(configDir)
  if (current.updatedAt !== expectedUpdatedAt) throw new Error('全局执行偏好已更新，请刷新后重试')
  const snapshot = {
    preferences: parseGlobalExecutionPreferences(preferences),
    updatedAt: Math.max(Date.now(), current.updatedAt + 1),
  }
  mkdirSync(configDir, { recursive: true, mode: 0o700 })
  const path = join(configDir, filename)
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(temp, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
    renameSync(temp, path)
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  }
  return snapshot
}
