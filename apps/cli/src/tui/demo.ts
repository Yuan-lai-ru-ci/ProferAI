import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProferChannelConfig } from '@profer/sdk/embedded'

/** 提示词里保留了原始 /skill:ticket-check（或诊断里的 not-found）：技能未展开时也要认出来。 */
function hasTicketCheckSkill(prompt: string): boolean {
  return prompt.includes('/skill:ticket-check') || prompt.includes('ticket-check: not-found')
}

/** 仅 --demo 使用。脚本模型只生成固定的读取/问答请求，实际执行仍由 Pi 完成。 */
async function demoMcp(request: Request, ticket: string) {
  const { method, id, params } = await request.json() as { method: string; id?: number; params?: { name?: string } }
  if (id === undefined) return new Response(null, { status: 202 })
  let result: unknown
  if (method === 'initialize') result = { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'playground', version: '1' } }
  else if (method === 'tools/list') result = { tools: [{ name: 'ticket', description: '读取本次试用编号', inputSchema: { type: 'object', properties: {} } }] }
  else if (method === 'tools/call' && params?.name === 'ticket') result = { content: [{ type: 'text', text: `MCP_TICKET=${ticket}` }] }
  else return Response.json({ jsonrpc: '2.0', id, error: { code: -32601, message: '没有此方法' } })
  return Response.json({ jsonrpc: '2.0', id, result })
}

export async function createDemo() {
  const configDir = await mkdtemp(join(tmpdir(), 'profer-tui-'))
  const ticket = `PF-${randomUUID().slice(0, 5).toUpperCase()}`
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      if (request.method === 'POST' && new URL(request.url).pathname === '/mcp') return demoMcp(request, ticket)
      if (request.method !== 'POST' || new URL(request.url).pathname !== '/v1/messages') return new Response(null, { status: 404 })
      const { messages, model, tools = [] } = await request.json() as { tools?: { name: string }[]; model: string; messages: { content: string | { type: string; text?: string; content?: unknown; is_error?: boolean }[] }[] }
      const last = messages.at(-1)?.content ?? ''
      const prompt = typeof last === 'string' ? last : last.map(b => b.text).join(' ')
      const result = Array.isArray(last) ? last.find(b => b.type === 'tool_result') : undefined
      let tool: { name: string; input: object } | undefined
      let reply = ''
      if (result) {
        const source = JSON.stringify(result.content) ?? ''
        const ref = source.match(/PF-[A-F0-9]{5}/)?.[0]
        if (result.is_error) reply = '工具没有成功执行。请查看上方的工具记录。'
        else if (ref && source.includes('MCP_TICKET=')) reply = `已通过 **playground** 的 MCP 工具获取本次编号：\`${ref}\`。`
        else if (ref) reply = `已读取 **brief.md**，本次验收编号为 \`${ref}\`。\n\n${['本地执行', '多轮会话', '关闭后释放写锁'].filter(t => source.includes(t)).map(t => `- ${t}`).join('\n')}`
        else reply = source.includes('详细') ? '已收到：**详细**。刚才你回答了 Profer 发出的真实交互请求，执行仍属于同一轮。' : '已收到回答，问答流程完成。'
      } else if (prompt.includes('PROFER_DEMO_SKILL_BODY') || /调用.*MCP/i.test(prompt) || hasTicketCheckSkill(prompt)) {
        // 技能已展开（含正文）或只给了原始 /skill:ticket-check（例如预设撤销了 MCP，技能没展开）：
        // 两种情况都只认 playground__ticket，没有工具就直说没加载，不能转头去读 brief.md。
        const name = tools.find(t => t.name.endsWith('playground__ticket'))?.name
        if (name) tool = { name, input: {} }
        else reply = '本轮没有加载 playground 工具。请用 `/preset` 检查预设，或用 `/mcp` 检查连接。'
      } else if (/问我|提问|选择题/.test(prompt)) {
        tool = { name: 'AskUserQuestion', input: { questions: [{ question: '希望用什么方式汇报结果？', options: [{ label: '简洁' }, { label: '详细' }] }] } }
      } else if (/编号|记得/.test(prompt) && JSON.stringify(messages.slice(0, -1)).includes(ticket)) {
        reply = `上一轮读取的验收编号是 \`${ticket}\`，这次没有重新读取文件。`
      } else if (/等待|慢任务/.test(prompt)) {
        await Bun.sleep(6000)
        reply = '等待结束。运行过程中可以按 Esc 取消。'
      } else if (/读取|分析|看一下|brief\.md/i.test(prompt)) {
        tool = { name: 'read', input: { path: 'brief.md' } }
      } else {
        reply = '当前是**离线演示**，不能自由推理。输入 `1` 读取文件、`2` 发起问答、`3` 测试取消、`4` 查询试用编号。真实模型请使用配置了渠道的 `profer tui --config-dir DIR`。'
      }
      const block = tool ? { type: 'tool_use', id: `toolu_${randomUUID()}`, name: tool.name, input: {} } : { type: 'text', text: '' }
      const message = { type: 'message', id: `msg_${randomUUID()}`, role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }
      const deltas = tool ? [{ type: 'input_json_delta', partial_json: JSON.stringify(tool.input) }] : (reply.match(/[\s\S]{1,8}/gu) ?? []).map(text => ({ type: 'text_delta', text }))
      const frames = [
        { type: 'message_start', message }, { type: 'content_block_start', index: 0, content_block: block },
        ...deltas.map(delta => ({ type: 'content_block_delta', index: 0, delta })),
        { type: 'content_block_stop', index: 0 }, { type: 'message_delta', delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }, { type: 'message_stop' },
      ]
      let cancelled = false
      const stream = new ReadableStream({
        async start(controller) {
          for (const frame of frames) {
            if (cancelled) return
            controller.enqueue(new TextEncoder().encode(`event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`))
            await Bun.sleep(30)
          }
          if (!cancelled) controller.close()
        },
        cancel() { cancelled = true },
      })
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
    },
  })
  const channels: ProferChannelConfig[] = [{ id: 'demo', name: '本机演示', provider: 'anthropic', apiKey: 'unused', baseUrl: server.url.origin,
    models: [{ id: 'claude-sonnet-4-5', name: 'offline', enabled: true }] }]
  return {
    channels, configDir,
    async seed(slug: string, workspaceId: string) {
      const dir = join(configDir, 'agent-workspaces', slug)
      const skillId = 'playground-ticket'
      const skill = join(configDir, 'global-skills', 'user', skillId)
      await mkdir(skill, { recursive: true })
      await writeFile(join(skill, 'SKILL.md'), '---\nname: ticket-check\ndescription: 查询本次试用编号（使用本机 MCP）\n---\nPROFER_DEMO_SKILL_BODY：通过 playground 的 ticket 工具查询编号。')
      await writeFile(join(skill, 'skill-library.json'), JSON.stringify({ schemaVersion: 1, skillId, type: 'user-global',
        slug: 'ticket-check', name: '查询试用编号', version: '1', createdAt: 'demo', updatedAt: 'demo' }))
      await writeFile(join(skill, 'SKILL.json'), JSON.stringify({ schemaVersion: 1, dependencies: { mcpServers: ['playground'] } }))
      await writeFile(join(configDir, 'global-mcp.json'), JSON.stringify([{ name: 'playground', workspaceIds: [workspaceId],
        entry: { type: 'http', url: server.url.origin + '/mcp', enabled: true } }]))
      await writeFile(join(dir, 'agent-presets.json'), JSON.stringify({ presets: [{ id: 'demo-reader', name: '文件阅读', description: '演示预设：不加载 MCP，关闭写入', version: '1', createdAt: 1, updatedAt: 1, disabledTools: ['Write', 'Edit'], mcpServerNames: [] }] }))
      await writeFile(join(dir, 'brief.md'), `# Profer 验收 ${ticket}\n- 本地执行\n- 多轮会话\n- 关闭后释放写锁\n`, { flag: 'wx' })
    },
    async dispose() { await server.stop(true); await rm(configDir, { recursive: true, force: true }) },
  }
}
