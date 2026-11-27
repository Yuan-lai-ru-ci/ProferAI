import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { syncDirectoryBestEffortSync } from './atomic-write'

export type RetentionOwner = {
  kind: 'agent' | 'chat'; id: string
  /** Captured when a fork pins data before publishing its session index entry. */
  provisionalRoute?: { storageLayout: 'managed' | 'project'; workspaceId?: string }
}
export interface RetentionToken { readonly id: string }
export interface RetentionLease { readonly token: RetentionToken; release(): void }
export class RetentionError extends Error {
  constructor(readonly code: 'BUSY' | 'INVALID_TOKEN' | 'UNREGISTERED_WRITER' | 'PIN_BLOCKED' | 'REFERENCED' | 'INCOMPLETE' | 'CONFLICT', detail = '') {
    super(`${code}${detail ? `: ${detail}` : ''}`); this.name = 'RetentionError'
  }
}
export type RetentionCoordinator = ReturnType<typeof createRetentionCoordinator>

/** 同步准入只负责本宿主；跨 worker/进程由 host admission 与持久 pin 接线。 */
export function createRetentionCoordinator(expectedWriters: readonly string[]) {
  const expected = new Set(expectedWriters), registered = new Set<string>()
  const writers = new Map<RetentionToken, string>()
  let exclusive: RetentionToken | undefined
  let epoch = 0
  const assertWriter = (token: RetentionToken, writerId?: string): void => {
    if (!writers.has(token) || (writerId !== undefined && writers.get(token) !== writerId)) throw new RetentionError('INVALID_TOKEN')
  }
  function lease(writerId?: string): RetentionLease {
    const token = Object.freeze({ id: randomUUID() })
    if (writerId !== undefined) { writers.set(token, writerId); epoch++ }
    else exclusive = token
    let released = false
    return { token, release() {
      if (released) return
      released = true
      if (writerId !== undefined) { writers.delete(token); epoch++ }
      else if (exclusive === token) exclusive = undefined
    } }
  }
  return {
    registerWriter(writerId: string): void {
      if (!expected.has(writerId)) throw new RetentionError('UNREGISTERED_WRITER', writerId)
      registered.add(writerId)
    },
    enterWriter(writerId: string, parent?: RetentionToken): RetentionLease {
      if (exclusive) throw new RetentionError('BUSY')
      if (!registered.has(writerId)) throw new RetentionError('UNREGISTERED_WRITER', writerId)
      if (parent !== undefined) assertWriter(parent)
      return lease(writerId)
    },
    enterExclusive(): RetentionLease {
      if (exclusive || writers.size) throw new RetentionError('BUSY')
      return lease()
    },
    assertWriter,
    assertExclusive(token: RetentionToken): void { if (!exclusive || token !== exclusive) throw new RetentionError('INVALID_TOKEN', '需要所属独占token') },
    snapshot() { return { epoch, activeWriters: writers.size, exclusive: exclusive !== undefined, missingWriters: [...expected].filter(id => !registered.has(id)).sort() } },
  }
}

export interface RetentionObjectRef { objectId: string; path: string; sha256?: string; bytes?: number }
export interface RetentionPin {
  version: 1; pinId: string; owner: RetentionOwner; writerId: string
  objects: RetentionObjectRef[]; state: 'pending' | 'transferred'
  evidence?: { sourceId: string; revision: string }
}
export type RetentionPinStore = ReturnType<typeof createRetentionPinStore>
export interface RetentionWriteContext { retentionToken?: RetentionToken }
export interface CoreRetentionWritePorts {
  coordinator: RetentionCoordinator; pins: RetentionPinStore; writerId: string; token?: RetentionToken
}
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
function validObject(value: unknown): value is RetentionObjectRef {
  const object = value as RetentionObjectRef | null
  return !!object && typeof object.objectId === 'string' && !!object.objectId && typeof object.path === 'string' && !!object.path
    && (object.sha256 === undefined || /^[0-9a-f]{64}$/.test(object.sha256))
    && (object.bytes === undefined || (Number.isSafeInteger(object.bytes) && object.bytes >= 0))
}
function validOwner(value: unknown): value is RetentionOwner {
  const owner = value as RetentionOwner | null
  return !!owner && ['agent', 'chat'].includes(owner.kind) && typeof owner.id === 'string' && !!owner.id
}
function validEvidence(value: unknown): value is { sourceId: string; revision: string } {
  const evidence = value as { sourceId: string; revision: string } | null
  return !!evidence && typeof evidence.sourceId === 'string' && !!evidence.sourceId && typeof evidence.revision === 'string' && !!evidence.revision
}

/** 不吞损坏，不过期释放；transfer 只转移到宿主已验证的权威引用。 */
export function createRetentionPinStore(options: {
  directory: string; coordinator: RetentionCoordinator
  assertOwnedObject(object: RetentionObjectRef, owner: RetentionOwner, writerId: string): void
  verifyTransfer(pin: RetentionPin, evidence: { sourceId: string; revision: string }): boolean
}) {
  const ownedObjectValidators = new Map<string, typeof options.assertOwnedObject>()
  const transferValidators = new Map<string, typeof options.verifyTransfer>()
  ownedObjectValidators.set('core-agent-payload', options.assertOwnedObject)
  transferValidators.set('core-agent-payload', options.verifyTransfer)
  const assertOwnedObject = (object: RetentionObjectRef, owner: RetentionOwner, writerId: string) => {
    const validate = ownedObjectValidators.get(writerId)
    if (validate) return validate(object, owner, writerId)
    return options.assertOwnedObject(object, owner, writerId)
  }
  const verifyTransfer = (pin: RetentionPin, evidence: { sourceId: string; revision: string }) => {
    const verify = transferValidators.get(pin.writerId)
    if (verify) return verify(pin, evidence)
    return options.verifyTransfer(pin, evidence)
  }
  const requestedRoot = resolve(options.directory)
  if (existsSync(requestedRoot) && lstatSync(requestedRoot).isSymbolicLink()) throw new RetentionError('PIN_BLOCKED', 'pin root 是符号链接')
  const canonicalTarget = (path: string): string => existsSync(path) ? realpathSync(path) : join(canonicalTarget(dirname(path)), basename(path))
  const root = canonicalTarget(requestedRoot)
  const path = join(root, 'retention-pins.json')
  const enrollment = join(root, 'retention-pins.enrolled')
  let rootIdentity = existsSync(root) ? `${lstatSync(root).dev}:${lstatSync(root).ino}` : undefined
  const checkRoot = () => {
    if (existsSync(root) && (lstatSync(root).isSymbolicLink() || !lstatSync(root).isDirectory() || realpathSync(root) !== root)) throw new RetentionError('PIN_BLOCKED', 'pin root 身份异常')
    if (existsSync(root) && rootIdentity !== undefined && `${lstatSync(root).dev}:${lstatSync(root).ino}` !== rootIdentity) throw new RetentionError('PIN_BLOCKED', 'pin root 已替换')
    if (existsSync(path) && (lstatSync(path).isSymbolicLink() || !lstatSync(path).isFile())) throw new RetentionError('PIN_BLOCKED', 'pin ledger 身份异常')
  }
  let observedLedger = existsSync(path)
  function readState(verifyTransfers: boolean): { pins: RetentionPin[]; blockers: string[]; revision: string } {
    let raw = ''
    try {
      checkRoot()
      try { raw = readFileSync(path, 'utf8') } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !observedLedger && !existsSync(enrollment)) return { pins: [], blockers: [], revision: digest('absent') }; throw error }
      observedLedger = true
      const value = JSON.parse(raw) as { version?: unknown; pins?: unknown }
      if (value?.version !== 1 || !Array.isArray(value.pins)) throw new Error('pin schema 无效')
      const ids = new Set<string>()
      for (const item of value.pins) {
        const pin = item as RetentionPin
        if (!pin || pin.version !== 1 || typeof pin.pinId !== 'string' || !pin.pinId || ids.has(pin.pinId) || !validOwner(pin.owner)
          || typeof pin.writerId !== 'string' || !pin.writerId || !Array.isArray(pin.objects) || !pin.objects.length || !pin.objects.every(validObject)
          || !['pending', 'transferred'].includes(pin.state) || (pin.state === 'transferred' && !validEvidence(pin.evidence))) throw new Error('pin 条目损坏')
        for (const object of pin.objects) assertOwnedObject(object, pin.owner, pin.writerId)
        ids.add(pin.pinId)
      }
      const recoveryBlockers: string[] = []
      for (const pin of value.pins as RetentionPin[]) if (verifyTransfers && pin.state === 'transferred') {
        try { if (verifyTransfer(structuredClone(pin), structuredClone(pin.evidence!)) !== true) recoveryBlockers.push(`pin recovery evidence missing:${pin.pinId}`) }
        catch (error) { recoveryBlockers.push(`pin recovery evidence invalid:${pin.pinId}:${String(error)}`) }
      }
      return { pins: structuredClone(value.pins as RetentionPin[]), blockers: recoveryBlockers, revision: digest(raw) }
    } catch (error) { return { pins: [], blockers: [error instanceof Error ? error.message : String(error)], revision: digest(`blocked:${raw}`) } }
  }
  const snapshot = () => readState(true) // 只读；启动恢复必须由host显式调用recoverTransfers
  const current = (verifyTransfers = true) => { const state = readState(verifyTransfers); if (state.blockers.length) throw new RetentionError('PIN_BLOCKED', state.blockers.join(';')); return state }
  function persist(pins: RetentionPin[], expected: string, validate?: () => void): void {
    checkRoot()
    if (current(false).revision !== expected) throw new RetentionError('CONFLICT', 'pin ledger 已变化')
    validate?.()
    mkdirSync(root, { recursive: true, mode: 0o700 }); checkRoot()
    rootIdentity ??= `${lstatSync(root).dev}:${lstatSync(root).ino}`
    const temporary = join(root, `retention-pins.${randomUUID()}.tmp`)
    const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600)
    let committed = false
    try {
      try { writeFileSync(fd, JSON.stringify({ version: 1, pins })); fsyncSync(fd) } finally { closeSync(fd) }
      validate?.()
      // 首次创建仅允许之前确认absent；enrollment建立后不能把初始化与ledger丢失混为一谈。
      if (expected === digest('absent') && !observedLedger) {
        if (existsSync(path) && current(false).revision !== expected) throw new RetentionError('CONFLICT', 'pin ledger 提交冲突')
      } else if (current(false).revision !== expected) throw new RetentionError('CONFLICT', 'pin ledger 提交冲突')
      renameSync(temporary, path)
      committed = true
    } finally {
      if (!committed) { try { unlinkSync(temporary) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error } }
    }
    observedLedger = true
    // ledger 先提交、enrollment 后写：反过来会在两次写入之间留下“有标记无 ledger”，
    // 让下一次启动把首次初始化误判为 ledger 丢失并永久拒绝所有 pin 写入。
    if (!existsSync(enrollment)) {
      try {
        const marker = openSync(enrollment, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600)
        try { writeFileSync(marker, '1'); fsyncSync(marker) } finally { closeSync(marker) }
      } catch {
        // ledger 已提交；enrollment 只是首次初始化标记，读取路径可从 ledger 自身证明存在。
      }
    }
    syncDirectoryBestEffortSync(root)
  }
  function verify(pin: RetentionPin, evidence: { sourceId: string; revision: string }): void {
    try {
      if (!validEvidence(evidence) || verifyTransfer(structuredClone(pin), structuredClone(evidence)) !== true) throw new Error('缺少同对象权威提交证据')
    } catch (error) { throw new RetentionError('PIN_BLOCKED', String(error)) }
  }
  function assertRetirable(pin: RetentionPin, token: RetentionToken): void {
    options.coordinator.assertWriter(token, pin.writerId)
    if (pin.state !== 'transferred' || !validEvidence(pin.evidence)) throw new RetentionError('PIN_BLOCKED', 'pending pin不能释放')
    verify(pin, pin.evidence)
    options.coordinator.assertWriter(token, pin.writerId)
  }
  return {
    registerWriter(writerId: string, validate: {
      assertOwnedObject(object: RetentionObjectRef, owner: RetentionOwner, writerId: string): void
      verifyTransfer(pin: RetentionPin, evidence: { sourceId: string; revision: string }): boolean
    }): void {
      if (!writerId || writerId === 'core-agent-payload') throw new RetentionError('UNREGISTERED_WRITER', writerId)
      ownedObjectValidators.set(writerId, validate.assertOwnedObject)
      transferValidators.set(writerId, validate.verifyTransfer)
    },
    create(input: { owner: RetentionOwner; writerId: string; objects: RetentionObjectRef[] }, token: RetentionToken): RetentionPin {
      options.coordinator.assertWriter(token, input.writerId)
      if (!validOwner(input.owner) || !input.objects.length || !input.objects.every(validObject)) throw new RetentionError('PIN_BLOCKED', 'pin 输入无效')
      for (const object of input.objects) assertOwnedObject(object, input.owner, input.writerId)
      const state = current()
      const pin: RetentionPin = { version: 1, pinId: randomUUID(), ...structuredClone(input), state: 'pending' }
      persist([...state.pins, pin], state.revision, () => options.coordinator.assertWriter(token, input.writerId))
      return structuredClone(pin)
    },
    transfer(pinId: string, evidence: { sourceId: string; revision: string }, token: RetentionToken): void {
      const state = current(), pin = state.pins.find(item => item.pinId === pinId)
      if (!pin) throw new RetentionError('PIN_BLOCKED', 'pin 不存在')
      options.coordinator.assertWriter(token, pin.writerId)
      verify(pin, evidence)
      if (pin.state === 'transferred') {
        if (JSON.stringify(pin.evidence) !== JSON.stringify(evidence)) throw new RetentionError('CONFLICT', 'pin 已转移到不同证据')
        return
      }
      pin.state = 'transferred'; pin.evidence = structuredClone(evidence)
      persist(state.pins, state.revision, () => { options.coordinator.assertWriter(token, pin.writerId); verify(pin, evidence); options.coordinator.assertWriter(token, pin.writerId) })
    },
    /** 已提交的同对象source当前仍有效才退pin；不能先删source再补证据。 */
    retireTransferred(pinId: string, token: RetentionToken): void {
      options.coordinator.assertWriter(token)
      const state = current(false), pin = state.pins.find(item => item.pinId === pinId)
      if (!pin) throw new RetentionError('PIN_BLOCKED', 'pin 不存在')
      assertRetirable(pin, token)
      persist(state.pins.filter(item => item.pinId !== pinId), state.revision, () => assertRetirable(pin, token))
    },
    /** startup由host逐writer显式reconcile；批内任一证据失败则全部不退，其他writer/pending保持原样。 */
    recoverTransfers(writerId: string, token: RetentionToken): string[] {
      options.coordinator.assertWriter(token, writerId)
      const state = current(false), selected = state.pins.filter(pin => pin.writerId === writerId && pin.state === 'transferred')
      const validate = () => { options.coordinator.assertWriter(token, writerId); for (const pin of selected) assertRetirable(pin, token) }
      validate()
      if (!selected.length) return []
      const ids = new Set(selected.map(pin => pin.pinId))
      persist(state.pins.filter(pin => !ids.has(pin.pinId)), state.revision, validate)
      return [...ids]
    },
    /** Only the owner host decides which pending draft is abandoned. Every ledger identity check is still enforced. */
    retirePendingDraft(pinId: string, writerId: string, authorize: (pin: Readonly<RetentionPin>) => boolean, token: RetentionToken): void {
      options.coordinator.assertExclusive(token)
      const state = current(), pin = state.pins.find(item => item.pinId === pinId)
      if (!pin || pin.state !== 'pending' || pin.writerId !== writerId || !authorize(structuredClone(pin))) throw new RetentionError('PIN_BLOCKED', 'draft retirement not authorized')
      persist(state.pins.filter(item => item.pinId !== pinId), state.revision, () => {
        options.coordinator.assertExclusive(token)
        if (!authorize(structuredClone(pin))) throw new RetentionError('PIN_BLOCKED', 'draft retirement intent changed')
      })
    },
    snapshot,
  }
}
