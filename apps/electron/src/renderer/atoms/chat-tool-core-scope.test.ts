import { expect, test } from 'bun:test'
import type { ChatToolInfo } from '@profer/shared'
import { createStore } from 'jotai/vanilla'
import { coreTargetsAtom } from './core-target-atoms'
import { chatToolsAtom, activeToolIdsAtom, hasActiveToolsAtom, chatToolsUnavailableReasonAtom } from './chat-tool-atoms'

test('Given 桌面工具已启用 When 切至没有tools能力的Core Then 不继承工具且显示能力说明', () => {
 const store=createStore()
 store.set(chatToolsAtom,[{ meta:{id:'web',name:'Web'},enabled:true,available:true } as ChatToolInfo])
 expect(store.get(activeToolIdsAtom)).toEqual(['web'])
 store.set(coreTargetsAtom,{currentId:'linux',generation:1,targets:[{id:'linux',kind:'remote',name:'Linux',status:'connected',capabilities:['chat']}]})
 expect(store.get(activeToolIdsAtom)).toEqual([])
 expect(store.get(hasActiveToolsAtom)).toBe(false)
 expect(store.get(chatToolsUnavailableReasonAtom)).toBe('当前 Core 不支持 Chat 工具')
 store.set(coreTargetsAtom,{currentId:'local',generation:2,targets:[{id:'local',kind:'local',name:'本机',status:'connected',capabilities:['chat']}]})
 expect(store.get(activeToolIdsAtom)).toEqual([])
 store.set(coreTargetsAtom,{currentId:'local',generation:3,targets:[]})
 // 目录属于旧目标，切回后必须等 ChatToolInitializer 重读，不能直接复用旧选择。
 expect(store.get(activeToolIdsAtom)).toEqual([])
 expect(store.get(chatToolsUnavailableReasonAtom)).toBeNull()
})

test('Given Core 广告 chat.tools.v1 When 重读目录 Then 工具可被选择和写入', () => {
 const store=createStore()
 store.set(coreTargetsAtom,{currentId:'linux',generation:1,targets:[{id:'linux',kind:'remote',name:'Linux',status:'connected',capabilities:['chat','chat.tools.v1','chat.tools.configure.v1']}]})
 expect(store.get(chatToolsUnavailableReasonAtom)).toBeNull()
 store.set(chatToolsAtom,[{ meta:{id:'web-search',name:'联网搜索'},enabled:true,available:true } as ChatToolInfo])
 expect(store.get(activeToolIdsAtom)).toEqual(['web-search'])
 expect(store.get(hasActiveToolsAtom)).toBe(true)
})
