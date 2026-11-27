import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createCoreChat } from './chat'
import { CHAT_IPC_CHANNELS as C, type ChatMessage } from '@profer/shared'
const roots: string[] = []
const chats: ReturnType<typeof createCoreChat>[] = []
afterEach(async () => { for (const chat of chats.splice(0)) await chat.shutdown(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function fixture() {
  const configDir = mkdtempSync(join(tmpdir(), 'chat-recovery-')); roots.push(configDir)
  let failPhase = '', failTerminalIO = false, fetches = 0, block = false
  let finish: (() => void) | undefined
  const bodies: string[] = []
  const events: Array<{channel:string;payload:Record<string,unknown>}> = []
  const channels = [{ id: 'mock', name: 'Mock', provider: 'openai' as const, baseUrl: 'https://fixture.invalid/v1', apiKey: 'fixture', models: [{id:'model',name:'Model',enabled:true}] }]
  const create = () => {
    const chat = createCoreChat({configDir,listChannels:()=>channels,emit:(_id,channel,payload)=>events.push({channel,payload:payload as Record<string,unknown>}),
      requestCheckpoint: phase => { if (phase === failPhase) throw new Error(`crash:${phase}`) },
      requestWrite: (path,bytes) => { if (failTerminalIO && JSON.parse(bytes).phase === 'terminal') throw new Error('disk full'); writeFileSync(`${path}.tmp`,bytes);renameSync(`${path}.tmp`,path) },
      fetch: (async (_url: unknown, init?: RequestInit) => { fetches++; bodies.push(String(init?.body)); return new Response(new ReadableStream({start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"reply"}}]}\n\n'))
        finish=()=>{controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));controller.close()}
        init?.signal?.addEventListener('abort',()=>controller.error(new Error('abort')),{once:true})
        if(!block)finish()
      }})) }) as typeof fetch,
    });chats.push(chat);return chat
  }
  return {create,configDir,events,channels,bodies,fail:(phase:string)=>{failPhase=phase},terminalIO:(value:boolean)=>{failTerminalIO=value},fetches:()=>fetches,block:()=>{block=true},finish:()=>finish?.()}
}
async function base(f: ReturnType<typeof fixture>) {
  const chat=f.create();const meta=await chat.operation(C.CREATE_CONVERSATION,['fixture','model','mock']) as {id:string}
  const input={conversationId:meta.id,runId:'request-1',userMessage:'question',messageHistory:[],channelId:'mock',modelId:'model'}
  return {chat,meta,input}
}
async function settle(chat:ReturnType<typeof createCoreChat>) {for(let n=0;n<100&&chat.snapshot().activeRuns.length;n++)await Bun.sleep(2);expect(chat.snapshot().activeRuns).toHaveLength(0)}

describe('durable request crash boundaries',()=>{
  for(const phase of ['prepared','branch_applied','branch_committed','running']) test(`${phase}: restart repairs only local commit, never provider replay`,async()=>{
    const f=fixture();const {chat,meta,input}=await base(f);f.fail(phase)
    await expect(chat.operation(C.SEND_MESSAGE,[input])).rejects.toThrow('crash:')
    expect(f.fetches()).toBe(0);await chat.shutdown();f.fail('')
    const restored=f.create();const record=restored.requestStatus(meta.id,input.runId)!
    expect(record.phase).toBe('terminal');expect(record.terminal?.status).toBe('interrupted')
    await restored.operation(C.SEND_MESSAGE,[input]);expect(f.fetches()).toBe(0)
    const messages=await restored.operation(C.GET_BRANCH,[meta.id]) as ChatMessage[]
    expect(messages.filter(m=>m.role==='user')).toHaveLength(1)
    expect(messages[0]?.id).toBe(record.admission?.userMessage.id)
  })
  test('before prepared: no durable admission, first later request may execute',async()=>{
    const f=fixture();const {chat,meta,input}=await base(f);f.fail('before_prepared')
    await expect(chat.operation(C.SEND_MESSAGE,[input])).rejects.toThrow();expect(chat.requestStatus(meta.id,input.runId)).toBeUndefined()
    expect(await chat.operation(C.GET_BRANCH,[meta.id])).toEqual([]);f.fail('');await chat.operation(C.SEND_MESSAGE,[input]);await settle(chat);expect(f.fetches()).toBe(1)
  })
  test('terminal IO failure cannot emit success; running survives restart without replay',async()=>{
    const f=fixture();const {chat,meta,input}=await base(f);f.terminalIO(true)
    await chat.operation(C.SEND_MESSAGE,[input]);await settle(chat)
    expect(f.events.filter(e=>e.channel===C.STREAM_COMPLETE)).toHaveLength(0)
    expect(f.events.at(-1)?.payload.code).toBe('chat_request_storage_failed')
    expect(chat.requestStatus(meta.id,input.runId)?.phase).toBe('running')
    const branch=await chat.operation(C.GET_BRANCH,[meta.id]) as ChatMessage[]
    expect(branch.map(m=>m.role)).toEqual(['user','assistant'])
    await chat.shutdown();f.terminalIO(false);const restored=f.create()
    await restored.operation(C.SEND_MESSAGE,[input]);expect(f.fetches()).toBe(1)
    expect(restored.requestStatus(meta.id,input.runId)?.terminal?.status).toBe('interrupted')
    expect(await restored.operation(C.GET_BRANCH,[meta.id])).toEqual(branch)
  })
  test('completed hit precedes current model checks; changed payload conflicts; tombstone retains dedup',async()=>{
    const f=fixture();const {chat,meta,input}=await base(f);await chat.operation(C.SEND_MESSAGE,[input]);await settle(chat)
    f.channels.length=0
    await expect(chat.operation(C.SEND_MESSAGE,[input])).resolves.toEqual({accepted:true,runId:input.runId})
    await expect(chat.operation(C.SEND_MESSAGE,[{...input,userMessage:'changed'}])).rejects.toThrow('chat_request_conflict')
    chat.retireRequestAdmission(meta.id,input.runId)
    expect(chat.requestStatus(meta.id,input.runId)?.admission).toBeUndefined()
    await chat.shutdown();const restored=f.create();await restored.operation(C.SEND_MESSAGE,[input]);expect(f.fetches()).toBe(1)
  })
  test('fork+send is one admission with expected tail CAS and stable node IDs',async()=>{
    const f=fixture();const {chat,meta,input}=await base(f);await chat.operation(C.SEND_MESSAGE,[input]);await settle(chat)
    const before=await chat.operation(C.GET_BRANCH,[meta.id]) as ChatMessage[]
    const send={...input,runId:'fork-request',userMessage:'edited',fork:{anchorMessageId:before[0]!.id,expectedActiveTailId:before.at(-1)!.id}}
    await chat.operation(C.SEND_MESSAGE,[send]);await settle(chat)
    const after=await chat.operation(C.GET_BRANCH,[meta.id]) as ChatMessage[]
    expect(after.map(m=>m.content)).toEqual(['edited','reply'])
    await chat.operation(C.SEND_MESSAGE,[send]);expect(await chat.operation(C.GET_BRANCH,[meta.id])).toEqual(after)
    await expect(chat.operation(C.SEND_MESSAGE,[{...send,runId:'stale-fork'}])).rejects.toThrow('尾节点')
    expect(f.fetches()).toBe(2)
  })
  test('cancel drains before next run and late assistant remains on original tail',async()=>{
    const f=fixture();f.block();const {chat,meta,input}=await base(f);await chat.operation(C.SEND_MESSAGE,[input]);await Bun.sleep(3)
    const stop = chat.operation(C.STOP_GENERATION,[meta.id,input.runId])
    await expect(chat.operation(C.SEND_MESSAGE,[{...input,runId:'too-early'}])).rejects.toThrow('正在生成')
    await expect(stop).resolves.toEqual({ stopped: true })
    await settle(chat)
    expect(chat.requestStatus(meta.id,input.runId)?.terminal?.status).toBe('stopped')
    const branch=await chat.operation(C.GET_BRANCH,[meta.id]) as ChatMessage[]
    expect(branch[1]?.parentId).toBe(branch[0]?.id)
    expect(branch[1]?.stopped).toBe(true)
    await chat.operation(C.SEND_MESSAGE,[{...input,runId:'next'}])
    await expect(chat.operation(C.STOP_GENERATION,[meta.id,input.runId])).resolves.toEqual({ stopped: false })
    expect(chat.snapshot().activeRuns).toEqual([{ conversationId: meta.id, runId: 'next' }])
    await chat.operation(C.STOP_GENERATION,[meta.id,'next'])
  })
  test('duplicate raw node IDs are rejected before pending admission',async()=>{
    const f=fixture();const {chat,meta,input}=await base(f);await chat.operation(C.SEND_MESSAGE,[input]);await settle(chat)
    const file=join(f.configDir,'conversations',`${meta.id}.jsonl`);const raw=readFileSync(file,'utf8');writeFileSync(file,raw+raw.split('\n')[0]+'\n')
    await expect(chat.operation(C.SEND_MESSAGE,[{...input,runId:'dup',pendingUserMessageId:JSON.parse(raw.split('\n')[0]!).id}])).rejects.toThrow('重复')
    expect(f.fetches()).toBe(1)
  })
})

test('RTF document attachments reach the provider as parsed text, not UTF-8 binary',async()=>{
  const f=fixture();const {chat,meta,input}=await base(f)
  const data=Buffer.from('{\\rtf1 First\\par second}').toString('base64')
  const attachment=(await chat.operation(C.SAVE_ATTACHMENT,[{conversationId:meta.id,filename:'doc.rtf',mediaType:'application/rtf',data}]) as {attachment:unknown}).attachment
  await chat.operation(C.SEND_MESSAGE,[{...input,attachments:[attachment]}]);await settle(chat)
  expect(f.bodies[0]).toContain('First\\nsecond')
  expect(f.bodies[0]).not.toContain('rtf1')
})

test('residual commit temp is swept instead of bricking Chat startup and admission',async()=>{
  const f=fixture();const {chat,meta,input}=await base(f)
  await chat.shutdown()
  const directory=join(f.configDir,'chat-requests',meta.id);mkdirSync(directory,{recursive:true})
  writeFileSync(join(directory,`${'a'.repeat(64)}.json.tmp`),'incomplete')
  const restored=f.create()
  expect(restored.requestStatus(meta.id,input.runId)).toBeUndefined()
  await restored.operation(C.SEND_MESSAGE,[input]);await settle(restored)
  expect(f.fetches()).toBe(1)
})

test('large complete history is stored inline and reaches provider intact',async()=>{
  const f=fixture();const {chat,meta,input}=await base(f)
  const full='history😀'.repeat(45_000)+'FINAL_HISTORY_MARKER'
  await chat.operation(C.SEND_MESSAGE,[{...input,userMessage:full}]);await settle(chat)
  const file=join(f.configDir,'conversations',`${meta.id}.jsonl`)
  expect(readFileSync(file,'utf8')).toContain('FINAL_HISTORY_MARKER')
  await chat.operation(C.SEND_MESSAGE,[{...input,runId:'large-history-next'}]);await settle(chat)
  expect(f.fetches()).toBe(2)
  expect(f.bodies[1]).toContain('FINAL_HISTORY_MARKER')
  expect(f.bodies[1]).toContain(full)
  expect(chat.requestStatus(meta.id,'large-history-next')?.terminal?.status).toBe('completed')
})

test('prepared recovery preserves unrelated conversation edits and stable node content conflicts fail closed',async()=>{
  const f=fixture();const {chat,meta,input}=await base(f)
  const other=await chat.operation(C.CREATE_CONVERSATION,['other','model','mock']) as {id:string}
  f.fail('branch_applied');await expect(chat.operation(C.SEND_MESSAGE,[input])).rejects.toThrow()
  await chat.operation(C.UPDATE_TITLE,[other.id,'keep unrelated title'])
  await chat.shutdown();f.fail('');const restored=f.create()
  const snapshot=restored.snapshot();expect(snapshot.conversations.find(c=>c.id===other.id)?.title).toBe('keep unrelated title')
  expect(restored.requestStatus(meta.id,input.runId)?.terminal?.status).toBe('interrupted')
})

test('a prepared WAL with conflicting stable user bytes blocks restart instead of overwriting',async()=>{
  const f=fixture();const {chat,meta,input}=await base(f);f.fail('branch_applied')
  await expect(chat.operation(C.SEND_MESSAGE,[input])).rejects.toThrow();await chat.shutdown();f.fail('')
  const file=join(f.configDir,'conversations',`${meta.id}.jsonl`)
  const message=JSON.parse(readFileSync(file,'utf8').trim());message.content='foreign bytes';const raw=JSON.stringify(message)+'\n';writeFileSync(file,raw)
  expect(()=>f.create()).toThrow('内容冲突');expect(readFileSync(file,'utf8')).toBe(raw);expect(f.fetches()).toBe(0)
})

test('real C deletion intent plus B hooks hides stale index, blocks late writes and restart resurrection',async()=>{
  const {createRetentionCoordinator}=await import('../../../packages/session-store/src/retention-coordinator')
  const {createChatDeletionService}=await import('./chat-deletion-service')
  const root=mkdtempSync(join(tmpdir(),'chat-delete-admission-'));roots.push(root)
  const coordinator=createRetentionCoordinator(['chat']);coordinator.registerWriter('chat')
  const deletion=createChatDeletionService({configDir:root,coordinator,writerId:'chat'})
  const withWrite=<T>(_id:string|undefined,write:()=>T):T=>{const lease=coordinator.enterWriter('chat');try{return write()}finally{lease.release()}}
  let phaseToFail='prepared',dispatches=0
  const create=()=>{const chat=createCoreChat({configDir:root,listChannels:()=>[{id:'mock',name:'Mock',provider:'openai',baseUrl:'https://fixture.invalid',apiKey:'fixture',models:[{id:'model',name:'Model',enabled:true}]}],emit:()=>{},
    conversationHooks:{isConversationDeleted:deletion.isDeleted,assertConversationWritable:deletion.assertWritable,withConversationWrite:withWrite},withRequestWrite:withWrite,
    deleteConversation:(id,hide)=>deletion.request({conversationId:id,operationId:'delete-fixture'},{hideConversation:(_id,token)=>{coordinator.assertWriter(token,'chat');hide()}}),
    requestCheckpoint:phase=>{if(phase===phaseToFail)throw new Error('crash')},fetch:(async()=>{dispatches++;throw new Error('must not dispatch')}) as unknown as typeof fetch,
  });chats.push(chat);return chat}
  const chat=create();const meta=await chat.operation(C.CREATE_CONVERSATION,['delete','model','mock']) as {id:string}
  const originalIndex=readFileSync(join(root,'conversations.json'),'utf8')
  const input={conversationId:meta.id,runId:'deleted-request',userMessage:'never dispatch',messageHistory:[],channelId:'mock',modelId:'model'}
  await expect(chat.operation(C.SEND_MESSAGE,[input])).rejects.toThrow('crash')
  const receipt=await chat.operation(C.DELETE_CONVERSATION,[meta.id]) as {status:string}
  expect(receipt.status).toBe('completed');expect(deletion.isDeleted(meta.id)).toBe(true)
  // Simulate stale index restore. Durable C tombstone is authoritative, not the visible index.
  writeFileSync(join(root,'conversations.json'),originalIndex)
  expect(await chat.operation(C.LIST_CONVERSATIONS,[])).toEqual([])
  await chat.shutdown();phaseToFail='';const restored=create()
  expect(restored.requestStatus(meta.id,input.runId)?.terminal).toMatchObject({status:'interrupted',errorCode:'chat_conversation_deleted'})
  await restored.operation(C.SEND_MESSAGE,[input]);expect(dispatches).toBe(0)
  await expect(restored.operation(C.SEND_MESSAGE,[{...input,runId:'new-after-delete'}])).rejects.toThrow('不存在')
  expect(restored.snapshot().conversations).toEqual([])
})

test('terminal persisted-before-delivery interruption remains completed after restart, not dispatched again',async()=>{
  const f=fixture();const {chat,meta,input}=await base(f);f.fail('terminal')
  await chat.operation(C.SEND_MESSAGE,[input]);await settle(chat)
  expect(chat.requestStatus(meta.id,input.runId)?.terminal?.status).toBe('completed')
  expect(f.events.some(event=>event.channel===C.STREAM_COMPLETE)).toBe(false)
  await chat.shutdown();f.fail('');const restored=f.create();await restored.operation(C.SEND_MESSAGE,[input])
  expect(f.fetches()).toBe(1);expect(restored.requestStatus(meta.id,input.runId)?.terminal?.status).toBe('completed')
})

test('retired tombstone accepts original descriptors despite model/file/tail changes; semantic changes conflict',async()=>{
  const f=fixture();const {chat,meta,input}=await base(f)
  const saved=await chat.operation(C.SAVE_ATTACHMENT,[{conversationId:meta.id,filename:'original.txt',mediaType:'text/plain',data:Buffer.from('first bytes').toString('base64')}]) as {attachment:{localPath:string;filename:string}}
  const request={...input,attachments:[saved.attachment]}
  await chat.operation(C.SEND_MESSAGE,[request]);await settle(chat)
  const admitted=chat.requestStatus(meta.id,input.runId)!
  expect(admitted.admission?.attachmentDigests).toHaveLength(1)
  writeFileSync(join(f.configDir,'attachments',saved.attachment.localPath),'changed bytes')
  await expect(chat.operation(C.SEND_MESSAGE,[request])).resolves.toEqual({accepted:true,runId:input.runId})
  expect(chat.requestStatus(meta.id,input.runId)?.admission?.attachmentDigests).toEqual(admitted.admission?.attachmentDigests)
  await chat.operation(C.SEND_MESSAGE,[{...input,runId:'advance-tail'}]);await settle(chat)
  chat.retireRequestAdmission(meta.id,input.runId)
  expect(chat.requestStatus(meta.id,input.runId)?.acceptedAttachmentHashes).toEqual(admitted.admission?.attachmentDigests.map(item=>item.sha256))
  rmSync(join(f.configDir,'attachments',saved.attachment.localPath));f.channels.length=0
  await chat.shutdown();const restored=f.create()
  await expect(restored.operation(C.SEND_MESSAGE,[request])).resolves.toEqual({accepted:true,runId:input.runId})
  for(const changed of [
    {...request,attachments:[{...saved.attachment,filename:'changed descriptor'}]},
    {...request,pluginRuntimeKey:'new-plugin-runtime'},
    {...request,thinkingEnabled:true}, {...request,modelId:'different'},
    {...request,contextDividers:['changed']}, {...request,enabledToolIds:['new-tool']},
  ]) await expect(restored.operation(C.SEND_MESSAGE,[changed])).rejects.toThrow('chat_request_conflict')
  expect(f.fetches()).toBe(2)
})

test('request lease explicitly nests conversation codec writes under same C issuer',async()=>{
  const {createRetentionCoordinator}=await import('../../../packages/session-store/src/retention-coordinator')
  const {createChatPayloadCodec}=await import('../../../packages/session-store/src/payload-codec')
  const {createHash}=await import('node:crypto')
  const coordinator=createRetentionCoordinator(['request','conversation']);coordinator.registerWriter('request');coordinator.registerWriter('conversation')
  const root=mkdtempSync(join(tmpdir(),'chat-context-'));roots.push(root)
  const blobs=new Map<string,string>();let codecWrites=0,nested=0
  const codec=createChatPayloadCodec({write:(_owner,content,context)=>{coordinator.assertWriter(context!.retentionToken!,'conversation');codecWrites++;const hash=`sha256:${createHash('sha256').update(content).digest('hex')}`;blobs.set(hash,content);return {hash,bytes:Buffer.byteLength(content)}},read:async(_owner,ref)=>blobs.get(ref.hash)??null})
  const chat=createCoreChat({configDir:root,payloadCodec:codec,listChannels:()=>[{id:'mock',name:'Mock',provider:'openai',baseUrl:'https://fixture.invalid',apiKey:'fixture',models:[{id:'model',name:'Model',enabled:true}]}],emit:()=>{},
    withRequestWrite:(_id,write,parent)=>{const lease=coordinator.enterWriter('request',parent?.retentionToken);try{return write({retentionToken:lease.token})}finally{lease.release()}},
    conversationHooks:{withConversationWrite:(_id,write,parent)=>{if(parent?.retentionToken){coordinator.assertWriter(parent.retentionToken,'request');nested++}const lease=coordinator.enterWriter('conversation',parent?.retentionToken);try{return write({retentionToken:lease.token})}finally{lease.release()}}},
    fetch:(async()=>new Response('data: {"choices":[{"delta":{"content":"answer"}}]}\n\ndata: [DONE]\n\n')) as unknown as typeof fetch,
  });chats.push(chat)
  const meta=await chat.operation(C.CREATE_CONVERSATION,['context','model','mock']) as {id:string}
  await chat.operation(C.SEND_MESSAGE,[{conversationId:meta.id,runId:'context-run',userMessage:'context😀'.repeat(50_000),messageHistory:[],channelId:'mock',modelId:'model'}]);await settle(chat)
  expect(nested).toBeGreaterThanOrEqual(1);expect(codecWrites).toBeGreaterThanOrEqual(1)
  expect(chat.requestStatus(meta.id,'context-run')?.terminal?.status).toBe('completed')
  expect(coordinator.snapshot().activeWriters).toBe(0)
})

test('pending large content stays inline, mismatched input cannot authorize the pending message',async()=>{
  const f=fixture();const {chat,meta,input}=await base(f);await chat.operation(C.SEND_MESSAGE,[input]);await settle(chat)
  const branch=await chat.operation(C.GET_BRANCH,[meta.id]) as ChatMessage[]
  const full='pending full😀'.repeat(30_000)
  const pending=await chat.operation(C.FORK_BRANCH_AT,[meta.id,branch[0]!.id,{role:'user',content:full}]) as ChatMessage
  const stored=await chat.operation(C.GET_BRANCH,[meta.id]) as ChatMessage[]
  expect(stored[0]!.content).toBe(full)
  await expect(chat.operation(C.SEND_MESSAGE,[{...input,runId:'mismatched',pendingUserMessageId:pending.id,userMessage:full.slice(0,2000)}])).rejects.toThrow('一致')
  await chat.operation(C.SEND_MESSAGE,[{...input,runId:'pending-full',pendingUserMessageId:pending.id,userMessage:full}]);await settle(chat)
  expect(f.fetches()).toBe(2);expect(chat.requestStatus(meta.id,'pending-full')?.terminal?.status).toBe('completed')
})


/** Byte snapshots include the index, raw history and request WAL; failed admission may not repair them. */
function diskSnapshot(root: string): Record<string, string> {
  const result: Record<string, string> = {}
  function visit(directory: string, prefix = ''): void {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const relative = `${prefix}${entry.name}`
      if (entry.isDirectory()) visit(join(directory, entry.name), `${relative}/`)
      else result[relative] = readFileSync(join(directory, entry.name)).toString('base64')
    }
  }
  visit(root)
  return result
}
for (const source of ['missing', 'empty'] as const) test(`warm/cold admission fails closed on ${source} JSONL with nonempty activePath`, async () => {
  const f = fixture(), { chat, meta, input } = await base(f)
  await chat.operation(C.SEND_MESSAGE, [input]); await settle(chat)
  await chat.operation(C.GET_BRANCH, [meta.id])
  const path = join(f.configDir, 'conversations', `${meta.id}.jsonl`)
  if (source === 'missing') rmSync(path)
  else writeFileSync(path, '')
  const before = diskSnapshot(f.configDir)
  await expect(chat.operation(C.SEND_MESSAGE, [{ ...input, runId: 'warm-next' }])).rejects.toThrow('activePath不连续')
  await settle(chat)
  expect(f.fetches()).toBe(1)
  expect(diskSnapshot(f.configDir)).toEqual(before)
  await chat.shutdown()
  const cold = f.create()
  await expect(cold.operation(C.SEND_MESSAGE, [{ ...input, runId: 'cold-next' }])).rejects.toThrow('activePath不连续')
  await settle(cold)
  expect(f.fetches()).toBe(1)
  expect(diskSnapshot(f.configDir)).toEqual(before)
})

test('CoreChat attachment retention ports enforce BUSY, pin-before-write and read/delete/late-write guards', async () => {
  const { createRetentionCoordinator, createRetentionPinStore } = await import('../../../packages/session-store/src/retention-coordinator')
  const root = mkdtempSync(join(tmpdir(), 'chat-retention-ports-')); roots.push(root)
  const coordinator = createRetentionCoordinator(['attachment']); coordinator.registerWriter('attachment')
  let pinsBeforeWrite = 0, guards = 0, deleted = false, collectCalls = 0
  const pins = createRetentionPinStore({ directory: join(root, 'pins'), coordinator,
    assertOwnedObject(object) { expect(existsSync(object.path)).toBe(false); expect(coordinator.snapshot().activeWriters).toBe(1); pinsBeforeWrite++ },
    verifyTransfer: () => false,
  })
  const chat = createCoreChat({ configDir: root, listChannels: () => [], emit() {}, attachmentRetention: {
    write: { coordinator, writerId: 'attachment', pins },
    deletion: { coordinator, collect() { collectCalls++; throw new Error('fixture referenced') } },
    assertWritable() { guards++; if (deleted) throw new Error('fixture deleted') },
  } }); chats.push(chat)
  const meta = await chat.operation(C.CREATE_CONVERSATION, ['fixture']) as { id: string }
  const input = { conversationId: meta.id, filename: 'a.txt', mediaType: 'text/plain', data: 'aGk=' }
  const before = diskSnapshot(root), exclusive = coordinator.enterExclusive()
  try { await expect(chat.operation(C.SAVE_ATTACHMENT, [input])).rejects.toThrow('BUSY') }
  finally { exclusive.release() }
  expect(diskSnapshot(root)).toEqual(before)
  expect(pinsBeforeWrite).toBe(0)
  const { attachment } = await chat.operation(C.SAVE_ATTACHMENT, [input]) as { attachment: { localPath: string } }
  expect(pinsBeforeWrite).toBe(1)
  expect(await chat.operation(C.READ_ATTACHMENT, [attachment.localPath])).toBe('aGk=')
  await expect(chat.operation(C.DELETE_ATTACHMENT, [attachment.localPath])).rejects.toThrow('fixture referenced')
  expect(collectCalls).toBe(1)
  const saved = diskSnapshot(root)
  deleted = true
  await expect(chat.operation(C.READ_ATTACHMENT, [attachment.localPath])).rejects.toThrow('fixture deleted')
  await expect(chat.operation(C.SAVE_ATTACHMENT, [input])).rejects.toThrow('fixture deleted')
  expect(diskSnapshot(root)).toEqual(saved)
  expect(guards).toBeGreaterThan(0)
  expect(coordinator.snapshot().activeWriters).toBe(0)
})

for (const failHide of [false, true]) test(`CoreChat deletion separates tombstone and payload writers; ${failHide ? 'failure' : 'success'} releases leases`, async () => {
  const { createRetentionCoordinator } = await import('../../../packages/session-store/src/retention-coordinator')
  const { createChatDeletionService } = await import('./chat-deletion-service')
  const root = mkdtempSync(join(tmpdir(), 'chat-delete-context-')); roots.push(root)
  const coordinator = createRetentionCoordinator(['delete', 'conversation'])
  coordinator.registerWriter('delete'); coordinator.registerWriter('conversation')
  const deletion = createChatDeletionService({ configDir: root, coordinator, writerId: 'delete' })
  let hiding = false, parents = 0
  const chat = createCoreChat({ configDir: root, listChannels: () => [], emit() {},
    conversationHooks: { isConversationDeleted: deletion.isDeleted, assertConversationWritable: deletion.assertWritable,
      withConversationWrite(_id, write, parent) {
        if (hiding) { expect(parent?.retentionToken).toBeUndefined(); parents++ }
        const child = coordinator.enterWriter('conversation', parent?.retentionToken)
        try {
          if (hiding && failHide) throw new Error('fixture hide failure')
          return write({ retentionToken: child.token })
        } finally { child.release() }
      },
    },
    deleteConversation: (id, hide) => deletion.request({ conversationId: id, operationId: 'delete-context' }, {
      hideConversation(_id, token) {
        coordinator.assertWriter(token, 'delete'); hiding = true
        try { hide() } finally { hiding = false }
      },
    }),
  }); chats.push(chat)
  const meta = await chat.operation(C.CREATE_CONVERSATION, ['fixture']) as { id: string }
  if (failHide) await expect(chat.operation(C.DELETE_CONVERSATION, [meta.id])).rejects.toThrow('fixture hide failure')
  else await chat.operation(C.DELETE_CONVERSATION, [meta.id])
  expect(parents).toBe(1)
  expect(deletion.snapshot().records[0]?.status).toBe(failHide ? 'failed' : 'completed')
  const rawIndex = JSON.parse(readFileSync(join(root, 'conversations.json'), 'utf8')) as { conversations: { id: string }[] }
  expect(rawIndex.conversations.some(item => item.id === meta.id)).toBe(failHide)
  expect(deletion.isDeleted(meta.id)).toBe(true)
  expect(coordinator.snapshot().activeWriters).toBe(0)
})
