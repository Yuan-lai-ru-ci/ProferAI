import { join } from 'node:path'
import { canonicalAgentToolName, getEffectiveDisabledToolNames, isEffectiveAgentPresetMcpServerAllowed,
  isEffectiveAgentPresetSkillAllowed, withLoadedMcpServerNames,
  type AgentWorkspace, type EffectiveAgentPresetPolicy } from '@profer/shared'
import { assignedMcpServers, reservedMcpName } from '@profer/session-store/mcp-sources'
import { readSkillSourceFiles } from '@profer/session-store/skill-sources'
import { buildPiMcpTools, getMcpPolicyToolName, isMcpToolAllowed, mcpToolName, PiMcpClientManager, type PiMcpServers } from '@profer/agent-provider-pi/pi/mcp-tools'
import { buildSkillCatalog, createSkillRoutingSnapshot, routeSkillsForTask } from '@profer/agent-provider-pi/skills/skill-routing'
import { assertSafeSkillSegment, canonicalSkillSegmentKey } from '@profer/agent-provider-pi/skills/skill-path-security'
import { resolveSkillSources } from '@profer/agent-provider-pi/skills/skill-resolution'
import type { TerminalCatalog } from '@profer/agent-host'

const desktopOnly = new Set(['in-app-browser', 'present-visualization', 'guizang-ppt-skill'])
const builtinTools = ['read', 'write', 'edit', 'bash', 'ls', 'grep', 'find', 'AskUserQuestion', 'CompactContext']

/** 目录和执行共用同一来源解析。托管根以外不自动读取项目的可执行配置。 */
export function createEmbeddedResources(configDir: string) {
  const manager = new PiMcpClientManager()
  function resolveResources(workspace: AgentWorkspace, policy: EffectiveAgentPresetPolicy) {
    const root = join(configDir, 'agent-workspaces', assertSafeSkillSegment(workspace.slug, 'workspaceSlug'))
    const managed = workspace.storageMode !== 'project' && !workspace.rootPath
    const entries: PiMcpServers = {}
    const globalNames = new Set<string>()
    if (managed && policy.allowedMcpServerNames?.length !== 0) {
      const { merged, base } = assignedMcpServers({ configDir, workspaceId: workspace.id }, root)
      for (const [name, value] of Object.entries(merged)) {
        if (!isEffectiveAgentPresetMcpServerAllowed(policy, name) || value.enabled === false || value.isBuiltin) continue
        if (!/^[\w.-]+$/.test(name) || reservedMcpName(name)) throw new Error('MCP 服务名无效或已由系统保留')
        const type = value.type ?? (value.command ? 'stdio' : value.url ? 'http' : undefined)
        if (!['stdio', 'http', 'sse'].includes(String(type))) throw new Error('MCP 连接方式无效')
        entries[name] = { ...value, type }
        if (!Object.hasOwn(base, name)) globalNames.add(name)
      }
      if (policy.allowedMcpServerNames?.some(n => !Object.hasOwn(entries, n))) throw new Error('预设所需 MCP 服务不可用')
    }
    const sources = managed && policy.allowedSkillSlugs?.length !== 0
      ? resolveSkillSources(readSkillSourceFiles(configDir, root, { assertSegment: assertSafeSkillSegment }))
      : { skills: [], diagnostics: [] }
    const skills = sources.skills.filter(s => !desktopOnly.has(canonicalSkillSegmentKey(s.slug)) && isEffectiveAgentPresetSkillAllowed(policy, s.slug))
    const disabled = new Set(getEffectiveDisabledToolNames(policy).map(n => n.toLowerCase()))
    const allowed = (name: string) => !disabled.has(canonicalAgentToolName(name).toLowerCase())
    const snapshot = (tools: string[]) => createSkillRoutingSnapshot({
      projection: { path: root, skills, diagnostics: sources.diagnostics }, useSourcePaths: true,
      policy: withLoadedMcpServerNames(policy, Object.keys(entries)), toolNames: [...builtinTools.filter(allowed), ...tools],
    })
    return { entries, globalNames, skills, allowed, snapshot }
  }
  return {
    beginRun: (workspace: AgentWorkspace) => manager.beginRun(workspace.slug),
    async catalog(workspace: AgentWorkspace, policy: EffectiveAgentPresetPolicy): Promise<Pick<TerminalCatalog, 'skills' | 'mcp'>> {
      const source = resolveResources(workspace, policy)
      const names: string[] = []
      const mcp = Object.entries(source.entries).map(([name, config]) => {
        // 仅使用本配置对应的已探测工具，不能为了打开选择器而连接服务。
        const cached = manager.cachedToolNames(name, config, workspace.slug)
        const tools = cached?.filter(tool => {
          const original = `mcp__${name}__${tool}`
          if (!source.allowed(original) || !isMcpToolAllowed(policy, original, mcpToolName(name, tool))) return false
          names.push(original)
          return true
        })
        const scope = source.globalNames.has(name) ? '全局' : '工作区'
        return { name, enabled: true, status: `${scope} · ${tools ? `已连接 · ${tools.length} 个工具` : '按需连接'}`, tools: tools ?? [] }
      })
      const snapshot = await source.snapshot(names)
      const globals = new Set(source.skills.filter(s => s.actualSource === 'global').map(s => s.slug))
      const skills = snapshot.skills.filter(s => !s.blocked).map(s => ({ slug: s.slug, name: s.name,
        description: `${globals.has(s.slug) ? '全局' : '工作区'} · ${s.description}` }))
      return { skills, mcp }
    },
    async prepare(workspace: AgentWorkspace, policy: EffectiveAgentPresetPolicy, prompt: string, signal: AbortSignal) {
      const source = resolveResources(workspace, policy)
      await manager.reconcileConfigs(source.entries, workspace.slug)
      const tools = await buildPiMcpTools(source.entries, policy, { manager, signal, strict: true, workspaceSlug: workspace.slug })
      const available = tools.filter(tool => source.allowed(getMcpPolicyToolName(tool)))
      const snapshot = await source.snapshot(available.map(getMcpPolicyToolName))
      if (policy.allowedSkillSlugs?.some(slug => !snapshot.allowedSlugs.includes(slug))) throw new Error('预设所需 Skill 不存在、已禁用或依赖不可用')
      const routed = routeSkillsForTask(snapshot, { userMessage: prompt })
      return { tools: available, system: buildSkillCatalog(snapshot), prompt: [routed.prompt, prompt].filter(Boolean).join('\n\n') }
    },
    async restart(workspace: AgentWorkspace, policy: EffectiveAgentPresetPolicy, name: string) {
      if (!Object.hasOwn(resolveResources(workspace, policy).entries, name)) throw new Error('MCP 服务不可用')
      await manager.closeServer(name, '用户请求重启', workspace.slug)
    },
    close: () => manager.dispose(),
  }
}
