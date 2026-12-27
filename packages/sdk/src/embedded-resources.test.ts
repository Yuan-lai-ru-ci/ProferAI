import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEffectiveAgentPresetPolicy, type AgentWorkspace } from '@profer/shared'
import { createEmbeddedResources } from './embedded-resources'

const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => { while (cleanup.length) await cleanup.pop()!() })
const json = (path: string, data: unknown) => writeFileSync(path, JSON.stringify(data))
const policy = createEffectiveAgentPresetPolicy({ id: 'test', name: 'test', description: '', isBuiltin: false, createdAt: 0, updatedAt: 0 }, { presetScope: 'builtin-meta', presetId: 'test' })
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'profer-sdk-res-'))
  const resources = createEmbeddedResources(root)
  cleanup.push(() => rmSync(root, { recursive: true, force: true }), () => resources.close())
  function workspace(slug: string): AgentWorkspace {
    mkdirSync(join(root, 'agent-workspaces', slug), { recursive: true })
    return { id: slug + '-id', slug, name: slug, storageMode: 'managed', type: 'personal', createdAt: 0, updatedAt: 0 }
  }
  const one = workspace('one'), two = workspace('two')
  const dir = join(root, 'agent-workspaces', one.slug)
  function skill(path: string, slug: string, body: string) {
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, 'SKILL.md'), `---\nname: ${slug}\ndescription: test ${slug}\n---\n\n${body}\n`)
    return path
  }
  function global(slug: string, builtin = false) {
    const skillId = `id-${slug}`
    const path = skill(join(root, 'global-skills', builtin ? 'builtin' : 'user', skillId), slug, 'GLOBAL_BODY')
    json(join(path, builtin ? 'skill.manifest.json' : 'skill-library.json'), { schemaVersion: 1, type: builtin ? 'builtin-meta' : 'user-global', skillId, slug, name: slug, version: '1' })
    return path
  }
  const prepare = (prompt: string, ws = one, caps = policy) => resources.prepare(ws, caps, prompt, new AbortController().signal)
  const slugs = async (ws = one) => (await resources.catalog(ws, policy)).skills.map(s => s.slug).sort()
  return { root, dir, one, two, resources, skill, global, prepare, slugs }
}

test('全局两种账本、按 ID 重命名替换、停用及恢复，目录与实际注入一致', async () => {
  const f = fixture()
  f.global('review')
  const legacy = f.global('guide', true)
  f.global('in-app-browser', true)
  const copy = f.skill(join(f.dir, 'skills', 'renamed'), 'renamed', 'LOCAL_BODY')
  json(join(copy, '.source.json'), { workspaceSkillId: 'copy-id', sourceSkillId: 'id-review' })
  const overrides = join(f.dir, 'skill-overrides.json')
  json(overrides, { schemaVersion: 1, globalSkills: { 'id-review': { enabled: false, replacementWorkspaceSkillId: 'copy-id', replacementWorkspaceSkillSlug: 'old-name' } } })
  expect(await f.slugs()).toEqual(['guide', 'renamed'])
  expect(await f.slugs(f.two)).toEqual(['guide', 'review'])
  expect((await f.prepare('/skill:renamed')).prompt).toContain('LOCAL_BODY')
  expect((await f.prepare('/skill:review')).prompt).not.toContain('GLOBAL_BODY')
  const inactive = join(f.dir, 'skills-inactive', 'renamed')
  mkdirSync(join(f.dir, 'skills-inactive'))
  renameSync(copy, inactive)
  expect(await f.slugs()).toEqual(['guide'])
  renameSync(inactive, copy)
  json(overrides, { schemaVersion: 1, globalSkills: { 'id-review': { enabled: true } } })
  expect(await f.slugs()).toEqual(['guide', 'review'])
  expect((await f.prepare('/skill:review')).prompt).toContain('GLOBAL_BODY')
  f.skill(join(f.dir, 'skills', 'review'), 'review', 'SHADOW_BODY')
  expect((await f.prepare('/skill:review')).prompt).toContain('SHADOW_BODY')
  expect(existsSync(join(legacy, 'skill-library.json'))).toBe(false)
})

test('全局 MCP 按工作区 ID 分配；同名服务整项覆盖，不带入全局请求头，停用后不回退', async () => {
  const seen: string[] = []
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    if (req.method !== 'POST') return new Response(null, { status: 405 })
    const { method, id } = await req.json() as { method: string; id?: number }
    if (id === undefined) return new Response(null, { status: 202 })
    const name = new URL(req.url).pathname.slice(1)
    if (method === 'tools/list') seen.push(`${name}:${req.headers.get('x-fixture')}`)
    const result = method === 'initialize' ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name, version: '1' } }
      : { tools: [{ name, description: 'fixture', inputSchema: { type: 'object', properties: {} } }] }
    return Response.json({ jsonrpc: '2.0', id, result })
  } })
  cleanup.push(() => { server.stop(true) })
  const f = fixture(), url = server.url.origin
  const path = f.global('lookup')
  json(join(path, 'profer-routing.json'), { requiredMcpServers: ['tickets'] })
  json(join(f.root, 'global-mcp.json'), [{ name: 'tickets', workspaceIds: [f.one.id], entry: { type: 'http', url: url + '/general', headers: { 'x-fixture': 'private' }, enabled: true } }])
  expect(await f.slugs(f.two)).toEqual([])
  expect((await f.resources.catalog(f.two, policy)).mcp).toEqual([])
  expect(await f.slugs()).toEqual(['lookup'])
  expect(seen).toEqual([])
  const restricted = { ...policy, allowedMcpServerNames: [] }
  expect((await f.prepare('/skill:lookup', f.one, restricted)).prompt).not.toContain('GLOBAL_BODY')
  expect(seen).toHaveLength(0)
  const first = await f.prepare('/skill:lookup')
  expect(first.tools.map(t => t.name)).toEqual(['mcp__tickets__general'])
  expect(first.prompt).toContain('GLOBAL_BODY')
  expect((await f.resources.catalog(f.one, policy)).mcp[0]).toMatchObject({ status: '全局 · 已连接 · 1 个工具', tools: ['general'] })
  const noTool = { ...policy, disabledTools: ['mcp__tickets__general'] }
  expect((await f.resources.catalog(f.one, noTool)).mcp[0]?.tools).toEqual([])
  expect((await f.prepare('test', f.one, noTool)).tools).toHaveLength(0)
  const local = join(f.dir, 'mcp.json')
  json(local, { servers: { tickets: { type: 'http', url: url + '/local' } } })
  expect((await f.resources.catalog(f.one, policy)).mcp[0]).toMatchObject({ status: '工作区 · 按需连接', tools: [] })
  expect((await f.prepare('test')).tools.map(t => t.name)).toEqual(['mcp__tickets__local'])
  expect(seen).toEqual(['general:private', 'local:null'])
  await f.resources.restart(f.one, policy, 'tickets')
  expect((await f.resources.catalog(f.one, policy)).mcp[0]?.status).toContain('按需连接')
  json(local, { servers: { tickets: { enabled: false } } })
  expect(await f.slugs()).toEqual([])
  expect((await f.prepare('test')).tools).toHaveLength(0)
  expect(seen).toHaveLength(2)
  await expect(f.prepare('test', f.one, { ...policy, allowedMcpServerNames: ['tickets'] })).rejects.toThrow('MCP')
}, 15000)

test('禁用列表不读取损坏配置；保留名、软链接和错误身份拒绝加载', async () => {
  const f = fixture()
  const broken = join(f.root, 'global-mcp.json')
  writeFileSync(broken, '{broken')
  writeFileSync(join(f.dir, 'skill-overrides.json'), '{broken')
  expect(await f.resources.catalog(f.one, { ...policy, allowedSkillSlugs: [], allowedMcpServerNames: [] })).toEqual({ skills: [], mcp: [] })
  await expect(f.resources.catalog(f.one, policy)).rejects.toThrow('MCP')
  json(broken, [])
  await expect(f.resources.catalog(f.one, policy)).rejects.toThrow()
  json(join(f.dir, 'skill-overrides.json'), { schemaVersion: 1, globalSkills: {} })
  json(join(f.dir, 'mcp.json'), { servers: { browser: { command: 'unused' } } })
  await expect(f.resources.catalog(f.one, policy)).rejects.toThrow('MCP')
  json(join(f.dir, 'mcp.json'), { servers: {} })
  const path = f.global('review')
  json(join(path, 'skill-library.json'), { schemaVersion: 1, skillId: 'other', type: 'user-global', name: 'Review', version: '1', slug: 'review' })
  await expect(f.slugs()).rejects.toThrow('Skill')
  f.global('review')
  symlinkSync(join(f.root, 'absent'), join(path, 'SKILL.json'))
  await expect(f.slugs()).rejects.toThrow(/软链/)
})


test('清单依赖按预设收紧，显式要求缺失 Skill 时不静默忽略；项目根不加载资源', async () => {
  const f = fixture()
  const path = f.global('edit-note')
  json(join(path, 'SKILL.json'), { schemaVersion: 1, dependencies: { tools: ['write'] } })
  expect(await f.slugs()).toEqual(['edit-note'])
  const readonly = { ...policy, disabledTools: ['Write'] }
  expect((await f.resources.catalog(f.one, readonly)).skills).toEqual([])
  expect((await f.prepare('/skill:edit-note', f.one, readonly)).prompt).not.toContain('GLOBAL_BODY')
  await expect(f.prepare('test', f.one, { ...policy, allowedSkillSlugs: ['missing'] })).rejects.toThrow('Skill')
  writeFileSync(join(path, 'SKILL.json'), '{broken')
  expect(await f.slugs()).toEqual([])
  writeFileSync(join(f.dir, 'mcp.json'), '{broken')
  expect(await f.resources.catalog({ ...f.one, storageMode: 'project', rootPath: f.dir }, policy)).toEqual({ skills: [], mcp: [] })
})


test('显式禁用全部 Skills 时不读来源正文或加载 MCP', async () => {
  const f = fixture(), base = f.global('guide')
  const scoped = { ...policy, allowedSkillSlugs: [] }
  expect(await f.slugs()).toEqual(['guide'])
  expect(await f.resources.catalog(f.one, scoped)).toMatchObject({ skills: [], mcp: [] })
  expect((await f.resources.prepare(f.one, scoped, 'test', new AbortController().signal)).tools).toEqual([])
  expect(readFileSync(join(base, 'SKILL.md'), 'utf8')).toContain('GLOBAL_BODY')
})
