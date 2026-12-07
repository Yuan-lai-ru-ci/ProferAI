import { expect, test } from 'bun:test'
import type { BrowserExtractInput, BrowserExtractItem } from '@profer/shared'
import { BrowserController } from './browser-controller'

function harness(pages: BrowserExtractItem[][]) {
  const controller = new BrowserController()
  const stop = new AbortController()
  let reads = 0
  Object.assign(controller, {
    getPageOperationSession: () => ({ agentAbortController: stop }), getAgentTab: () => ({ tabId: 't', state:{url:'about:blank', title:'test'} }),
    assertRiskDisclaimerAcknowledged() {}, trace() {},
    runTabOperation: (_s:unknown, _t:unknown, sig: AbortSignal, run:(s:AbortSignal)=>Promise<unknown>) => run(sig),
    executePageExpression: () => ({ items: pages[Math.min(reads++, pages.length - 1)], truncated:false }),
  })
  return { read:(input:BrowserExtractInput) => controller.extract('s',input), stop, reads:() => reads }
}
test('默认立即返回，不增加等待字段',async()=>{
  const h=harness([[{text:''}]]); const r=await h.read({}); expect(r.items).toMatchObject([{text:''}]);expect(r).not.toHaveProperty('timedOut');expect(h.reads()).toBe(1)
})
test('等足非空正文项再返回最新读取，保留空占位项和原顺序',async()=>{
  const h=harness([[{text:'a'},{text:'  '}],[{text:'a'},{text:''},{text:'b'}]]);const r=await h.read({waitForCount:2,limit:3,timeoutMs:2000}); expect(r.timedOut).toBe(false);expect(r.items.map(i=>i.text)).toEqual(['a','','b']);expect(h.reads()).toBe(2)
})
test('不足量时超时返回部分内容，不把占位链接算作结果',async()=>{
  const h=harness([[{href:null},{href:'/ok'}]]);const r=await h.read({mode:'links',waitForCount:2,timeoutMs:250});expect(r.timedOut).toBe(true);expect(r.items).toHaveLength(2)
})
test('接管或取消打断轮询，不作为超时返回',async()=>{
  const h=harness([[]]);const promise=h.read({waitForCount:1});setTimeout(()=>h.stop.abort(),10);await expect(promise).rejects.toThrow('停止');expect(h.reads()).toBe(1)
})
test('无效数量、预算与孤立 timeout 在读取前拒绝',async()=>{
  const h=harness([[]]);for(const input of [{waitForCount:2,limit:1},{waitForCount:0},{waitForCount:1.5},{timeoutMs:300},{waitForCount:1,timeoutMs:30001}]) await expect(h.read(input)).rejects.toThrow();expect(h.reads()).toBe(0)
})
