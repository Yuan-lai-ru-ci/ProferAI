import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { AgentRunLedger, type AgentRuntimeRunLedgerPort } from '@profer/agent-runtime'
import { createFileRunLedgerPort } from '@profer/session-store'
import { withFileLock } from '@profer/user-memory'

/** 同步事务内重读并提交；不得持有文件写锁等待用户、工具或模型。 */
export function transaction<T>(dir: string, resource: string, change: () => T): T {
  return withFileLock(join(dir, `.${resource}.lock`), change, { pollMs: 5 })
}

/** 长操作按资源占位，不按经过时长推断持有者失效。 */
function tryClaim(dir: string, resource: string) {
  const root = join(dir, '.active')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const name = createHash('sha256').update(resource).digest('hex')
  const path = join(root, name)
  return transaction(root, name, () => {
    if (existsSync(path)) {
      const pid = Number(readFileSync(path, 'utf8'))
      if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('运行中的资源记录损坏')
      try { process.kill(pid, 0); return }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
    }
    writeFileSync(path, String(process.pid), { mode: 0o600 })
    return () => transaction(root, name, () => unlinkSync(path))
  })
}

export async function withSession<T>(dir: string, id: string, action: () => Promise<T>): Promise<T> {
  const release = tryClaim(dir, `session:${id}`)
  if (!release) throw new Error('此会话正在另一个窗口执行，请稍后再试或新建会话')
  try { return await action() } finally { release() }
}

export async function withRefresh<T>(dir: string, id: string, action: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + 60_000
  for (;;) {
    const release = tryClaim(dir, `oauth:${id}`)
    if (release) {
      try { return await action() } finally { release() }
    }
    if (Date.now() >= deadline) throw new Error('等待渠道刷新超时，请重试')
    await delay(50)
  }
}

export function sharedLedger(dir: string) {
  const ledger = new AgentRunLedger(createFileRunLedgerPort(join(dir, 'core-agent-runs.json')))
  const write = <T>(fn: () => T) => transaction(dir, 'runs', fn)
  return {
    begin: (...args) => write(() => ledger.begin(...args)),
    start: (...args) => write(() => ledger.start(...args)),
    finish: (...args) => write(() => ledger.finish(...args)),
    wait: (...args) => write(() => ledger.wait(...args)),
    resume: (...args) => write(() => ledger.resume(...args)),
    attachInput: (...args) => write(() => ledger.attachInput(...args)),
    findByTrigger: (id: string) => ledger.findByTrigger(id),
  } satisfies AgentRuntimeRunLedgerPort & Pick<AgentRunLedger, 'findByTrigger'>
}
