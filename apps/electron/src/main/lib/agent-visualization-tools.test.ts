import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { executePresentVisualization, executeInspectVisualization } from './agent-visualization-tools'
import { listVisualizations } from './visualization-records'
const roots: string[]=[]
afterEach(()=>{for(const root of roots.splice(0))rmSync(root,{recursive:true,force:true})})
function fixture(){const root=mkdtempSync(join(tmpdir(),'profer-visualize-tool-'));roots.push(root);const filePath=join(root,'view.html');writeFileSync(filePath,'<button>View</button>');return {input:{filePath,title:'View',summary:'Summary'},context:{sessionId:'s1',agentCwd:root,storageDir:join(root,'viz-store'),allowedRoots:[]}}}
describe('Visualize runtime contract',()=>{
 test('共用服务发布结构化结果和更新事件，inspect不伪称视觉验收',async()=>{const {input,context}=fixture();let updated:unknown;const result=await executePresentVisualization(input,{...context,onUpdate:(r)=>{updated=r}},'pi-call');expect(result.details.visualization.toolCallId).toBe('pi-call');expect(updated).toEqual(result.details.visualization);expect(JSON.parse(result.content[0]!.text).visualization.id).toBe(result.details.visualization.id);const inspected=await executeInspectVisualization({visualizationId:result.details.visualization.id},context);expect(JSON.parse(inspected.content[0]!.text).html).toContain('<button>View</button>')})
 test('取消信号和计划守卫拒绝新结果且不广播成功',async()=>{const {input,context}=fixture();let updates=0;const controller=new AbortController();controller.abort();await expect(executePresentVisualization(input,{...context,onUpdate:()=>{updates++}},'pi-call',controller.signal)).rejects.toThrow();await expect(executePresentVisualization(input,{...context,assertCanPresent:()=>{throw new Error('plan')},onUpdate:()=>{updates++}},'claude-call')).rejects.toThrow('plan');expect(await listVisualizations(context)).toEqual([]);expect(updates).toBe(0)})
 test('Pi 直接提交 chart，无需 HTML；保留事件和单工具裁剪', async () => {
   const { buildPiVisualizationTools } = await import('./adapters/pi-builtin-tools')
   const { filterDisabledTools } = await import('@profer/shared')
   const { context } = fixture()
   const tools = buildPiVisualizationTools(await import('@earendil-works/pi-coding-agent'), {
     ...context, channelId: 'fixture', workspaceSlug: 'fixture', visualizationStorageDir: context.storageDir,
   })
   expect(tools.map(t => t.name)).toEqual(['present_visualization', 'inspect_visualization'])
   expect(filterDisabledTools(tools, ['present_visualization']).map(t => t.name)).toEqual(['inspect_visualization'])
   const tool = tools[0]!
   expect(tool.description).toContain('stateUpdated')
   expect(tool.parameters).toHaveProperty('properties.baseRevision')
   expect(tool.parameters).toHaveProperty('properties.chart')
   const chart = { chartType: 'bar', xKey: 'name', series: [{ dataKey: 'value' }], data: [{ name: 'A', value: 12 }] }
   const args = { title: '原生图', summary: '示例', chart }
   const result = await Reflect.apply(tool.execute, tool, ['chart-call', args, undefined, undefined, {}])
   expect(result.details).toMatchObject({ visualization: { format: 'chart', chart } })
 })
})
