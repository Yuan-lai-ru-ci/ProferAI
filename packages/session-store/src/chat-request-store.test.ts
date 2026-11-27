import { afterEach, expect, test } from 'bun:test'
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonicalChatValue, chatRequestHash, createChatRequestStore, type ChatRequestRecord } from './chat-request-store'
const roots: string[]=[]
afterEach(()=>{for(const root of roots.splice(0))rmSync(root,{recursive:true,force:true})})
function fixture(){const root=mkdtempSync(join(tmpdir(),'chat-request-store-'));roots.push(root);const store=createChatRequestStore(root);const record:ChatRequestRecord={version:1,conversationId:'00000000-0000-4000-8000-000000000001',runId:'raw/request-id',fingerprint:chatRequestHash('semantic input'),phase:'prepared',acceptedAt:1,updatedAt:1,userMessageId:'stable-user',admission:{beforeActivePath:[],afterActivePath:['stable-user'],userMessage:{id:'stable-user',parentId:null,createdAt:1,role:'user',content:'body'},ownsUserNode:true,assistantMessageId:'stable-assistant',attachmentDigests:[]}};return {root,store,record,file:join(root,record.conversationId,`${chatRequestHash(record.runId)}.json`)}}
test('request key uses runId hash, canonical bytes are deterministic, terminal tombstone preserves consumed user',()=>{
 const {store,record,file}=fixture();store.write(record);expect(store.read(record.conversationId,record.runId)).toEqual(record);expect(store.list()).toEqual([record]);expect(readFileSync(file,'utf8')).toBe(canonicalChatValue(record));expect(()=>store.retireAdmission(record.conversationId,record.runId)).toThrow()
 store.write({...record,phase:'terminal',terminal:{status:'interrupted',finishedAt:2}});store.retireAdmission(record.conversationId,record.runId)
 expect(store.read(record.conversationId,record.runId)).toMatchObject({phase:'terminal',fingerprint:record.fingerprint,userMessageId:'stable-user'});expect(store.read(record.conversationId,record.runId)?.admission).toBeUndefined()
})
test('unknown/malformed/identity-mismatched records and residual temp fail closed',()=>{
 const {store,record,file}=fixture();store.write(record)
 for(const value of [{...record,version:2},{...record,conversationId:'00000000-0000-4000-8000-000000000002'},{...record,phase:'terminal',terminal:{status:'unknown'}},{...record,admission:undefined}]){
  writeFileSync(file,JSON.stringify(value));expect(()=>store.read(record.conversationId,record.runId)).toThrow();expect(()=>store.list()).toThrow()
 }
 writeFileSync(file,JSON.stringify(record));writeFileSync(`${file}.tmp`,'incomplete');expect(()=>store.list()).toThrow()
 expect(()=>store.read('../outside',record.runId)).toThrow()
})
test('canonical fingerprint ignores key order/undefined, preserves meaningful arrays and rejects unsafe values',()=>{
 expect(canonicalChatValue({b:2,a:1,missing:undefined})).toBe(canonicalChatValue({a:1,b:2}))
 expect(canonicalChatValue([1,2])).not.toBe(canonicalChatValue([2,1]))
 expect(()=>canonicalChatValue({bad:Infinity})).toThrow();expect(()=>canonicalChatValue(new Date())).toThrow();expect(()=>canonicalChatValue(JSON.parse('{"__proto__":1}'))).toThrow()
})
test('terminal identity cannot regress or change fingerprint under same runId',()=>{
 const {store,record}=fixture();store.write(record);const terminal={...record,phase:'terminal' as const,terminal:{status:'completed' as const,finishedAt:2}};store.write(terminal)
 expect(()=>store.write(record)).toThrow();expect(()=>store.write({...terminal,fingerprint:chatRequestHash('changed')})).toThrow()
 expect(store.read(record.conversationId,record.runId)?.terminal?.status).toBe('completed')
})

/** 临时夹具的目录/文件/链接快照，不跟随链接，也不承诺并发隔离。 */
function pathImage(path: string): unknown {
  const stat = lstatSync(path)
  if (stat.isSymbolicLink()) return { link: readlinkSync(path) }
  if (stat.isDirectory()) return Object.fromEntries(readdirSync(path).sort().map(name => [name, pathImage(join(path, name))]))
  return { bytes: readFileSync(path).toString('base64') }
}

for (const shape of ['file-root', 'file-parent', 'directory-record', 'directory-temp', 'dangling-root', 'dangling-parent', 'dangling-record', 'dangling-temp'] as const) {
  test(`exact WAL read拒绝非法路径${shape}，不冒充missing/不修复文件`, () => {
    const { root, store, record, file } = fixture()
    const parent = join(root, record.conversationId)
    switch (shape) {
      case 'file-root': rmSync(root, { recursive: true }); writeFileSync(root, 'invalid ledger root'); break
      case 'file-parent': writeFileSync(parent, 'invalid ledger parent'); break
      case 'directory-record': mkdirSync(file, { recursive: true }); break
      case 'directory-temp': mkdirSync(`${file}.tmp`, { recursive: true }); break
      case 'dangling-root': rmSync(root, { recursive: true }); symlinkSync(`${root}-missing`, root); break
      case 'dangling-parent': symlinkSync(join(root, 'absent-parent'), parent); break
      case 'dangling-record': mkdirSync(parent); symlinkSync(join(root, 'absent-record'), file); break
      case 'dangling-temp': mkdirSync(parent); symlinkSync(join(root, 'absent-temp'), `${file}.tmp`); break
    }
    const before = pathImage(root)
    expect(() => store.read(record.conversationId, record.runId)).toThrow()
    expect(pathImage(root)).toEqual(before)
    if (shape.endsWith('root')) {
      expect(() => store.list()).toThrow()
      expect(pathImage(root)).toEqual(before)
    }
  })
}

for (const missing of ['root', 'parent', 'record'] as const) {
  test(`exact WAL read真正缺${missing}返回missing且不建目录`, () => {
    const { root, store, record } = fixture()
    if (missing === 'root') rmSync(root, { recursive: true })
    if (missing === 'record') mkdirSync(join(root, record.conversationId))
    const before = missing === 'root' ? undefined : pathImage(root)
    expect(store.read(record.conversationId, record.runId)).toBeUndefined()
    if (missing === 'root') expect(() => lstatSync(root)).toThrow()
    else expect(pathImage(root)).toEqual(before)
  })
}

test('exact missing WAL不扫描无关损坏record；临时文件仍不可当作missing', () => {
  const { root, store, record, file } = fixture()
  mkdirSync(join(root, record.conversationId))
  writeFileSync(join(root, record.conversationId, `${chatRequestHash('unrelated')}.json`), '{broken')
  const before = pathImage(root)
  expect(store.read(record.conversationId, record.runId)).toBeUndefined()
  expect(pathImage(root)).toEqual(before)
  writeFileSync(`${file}.tmp`, 'uncommitted')
  const withTemp = pathImage(root)
  expect(() => store.read(record.conversationId, record.runId)).toThrow('Chat请求临时文件待恢复')
  expect(pathImage(root)).toEqual(withTemp)
})

test('sweepTemporary removes residual commit temps and makes the ledger readable again', () => {
  const { store, record, file } = fixture()
  store.write(record)
  writeFileSync(`${file}.tmp`, 'incomplete')
  expect(() => store.list()).toThrow()
  expect(store.sweepTemporary()).toBe(1)
  expect(store.sweepTemporary()).toBe(0)
  expect(store.list()).toEqual([record])
})
