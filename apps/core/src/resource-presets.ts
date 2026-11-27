import { lists, validateFields, preset, reference, globalConfig, presetContentFields, withoutBuiltinScopeLedger } from './resource-preset-validation'
import { uniqueCorePresetReference } from './preset-resources'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, unlinkSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { AgentPresetError, BUILTIN_AGENT_PRESETS, DEFAULT_PRESET_ID, resolveAgentPresetReference } from '@profer/shared'
import type { AgentPreset, AgentPresetConfig, GlobalAgentPresetConfig, PresetReference, PresetReferenceReport, PresetScopeRebindResult } from '@profer/shared'
import { atomicWriteFile, atomicWriteJson } from '../../../packages/session-store/src/atomic-write'
import { assertResourcePath, coreWorkspaceDirectory, readResourceObject, resourceObject, resourceText } from './resource-paths'
import type { CoreResourceOperationContext } from './resource-paths'

interface PresetConfigSnapshot {
  path: string
  content: string | undefined
  raw: Record<string, unknown> | undefined
}
/** Parse the very bytes used as the write baseline, including the missing-file state. */
function readPresetConfigSnapshot(path: string): PresetConfigSnapshot {
  assertResourcePath(path)
  const content = existsSync(path) ? readFileSync(path, 'utf8') : undefined
  return { path, content, raw: content === undefined ? undefined : resourceObject(JSON.parse(content)) }
}

export function readCorePresetResources(context: CoreResourceOperationContext, slug: string) {
  const { directory } = coreWorkspaceDirectory(context, slug)
  const dir = join(directory, 'presets'), directorySnapshot = readPresetConfigSnapshot(join(dir, '_config.json'))
  const directoryConfig = directorySnapshot.raw
  if (directoryConfig && directoryConfig.schema !== 'profer.presets/1') throw new Error('Core不支持预设目录schema')
  const workspaceSnapshot = directoryConfig ? directorySnapshot : readPresetConfigSnapshot(join(directory, 'agent-presets.json'))
  const raw = workspaceSnapshot.raw ?? { presets: [], defaultPresetId: DEFAULT_PRESET_ID }
  const values = directoryConfig ? readdirSync(dir).filter(name => name.endsWith('.json') && name !== '_config.json').sort().map(name => {
    const entry = readResourceObject(join(dir, name))!
    if (entry.schema !== 'profer.preset/1') throw new Error('Core预设schema错误')
    const result = preset(entry.preset ?? entry)
    if (`${result.id}.json` !== name) throw new Error('Core预设文件身份不一致')
    return result
  }) : raw.presets
  if (!Array.isArray(values)) throw new Error('Core预设列表损坏')
  for (const field of ['disabledGlobalPresetIds','disabledWorkspacePresetIds']) if (raw[field] !== undefined && (!Array.isArray(raw[field]) || raw[field].some(v => typeof v !== 'string'))) throw new Error('Core预设禁用列表损坏')
  if (raw.version !== undefined && raw.version !== 1) throw new Error('Core不支持预设未来version')
  const presets = values.map(value => ({ ...preset(value), scope: 'workspace' as const, workspaceSlug: slug }))
  const config = { ...raw, presets, defaultPresetId: typeof raw.defaultPresetId === 'string' ? raw.defaultPresetId : DEFAULT_PRESET_ID } as AgentPresetConfig
  const globalSnapshot = readPresetConfigSnapshot(join(context.config.configDir, 'agent-presets.json'))
  const globalRaw = globalSnapshot.raw ?? { version: 1, presets: [] }
  if (globalRaw.version !== undefined && globalRaw.version !== 1 || !Array.isArray(globalRaw.presets)) throw new Error('Core全局预设配置版本或列表错误')
  const globalPresets = globalRaw.presets.map(value => ({ ...preset(value), scope: 'user-global' as const }))
  const global = { ...globalRaw, version: 1, presets: globalPresets, ...(globalRaw.workspaceScopes === undefined ? {} : { workspaceScopes: withoutBuiltinScopeLedger(resourceObject(globalRaw.workspaceScopes), globalPresets) }) } as GlobalAgentPresetConfig
  if (globalRaw.workspaceScopes !== undefined) for (const scopes of Object.values(resourceObject(globalRaw.workspaceScopes))) if (!Array.isArray(scopes) || scopes.some(value => typeof value !== 'string')) throw new Error('Core全局预设范围账本损坏')
  const store = { readGlobal: () => global, readWorkspace: (key: string) => {
    if (key !== slug) throw new Error('Core预设引用越过工作区')
    return { ...config, presets: config.presets.filter(item => !config.disabledWorkspacePresetIds?.includes(item.id)) }
  } }
  return { raw, config, global, store, directoryConfig, directory, dir, workspaceSnapshot, globalSnapshot }
}
export const CORE_PRESET_OPERATION_ARITY: Record<string, [number,number]> = {
  listAgentPresets: [0,2], listGlobalAgentPresets: [0,0], getDefaultPresetId: [0,1], setDefaultPresetId: [2,2], setDefaultPresetReference: [2,2],
  createAgentPreset: [2,2], copyAgentPreset: [2,3], updateAgentPreset: [3,3], deleteAgentPreset: [2,2], setWorkspacePresetEnabled: [3,3],
  getPresetReferenceReport: [1,1], exportAgentPresets: [1,2], importAgentPresets: [2,2], rebindAndDisableGlobalPresetScope: [2,4],
  copyPresetToWorkspace: [2,3], importPresetFromWorkspace: [3,3], promoteWorkspacePresetToGlobal: [3,4],
  enableGlobalPresetInWorkspace: [2,2], disableGlobalPresetInWorkspace: [2,2], getOtherWorkspacePresets: [1,1],
}
function referenceForId(config: AgentPresetConfig, id: string, slug: string, global: GlobalAgentPresetConfig): PresetReference {
  return uniqueCorePresetReference(id, slug, config, global)
}
function nextPresetVersion(previous?: string): string {
  if (previous === undefined) return '1.0.0'
  // Desktop creates 1.0.0. Preserve legacy numeric/opaque versions instead of reinterpreting them as semver.
  const parts = previous.split('.')
  const last = parts.at(-1)!
  if (/^\d+$/.test(last) && Number.isSafeInteger(Number(last)) && Number(last) < Number.MAX_SAFE_INTEGER) {
    parts[parts.length - 1] = String(Number(last) + 1)
    return parts.join('.')
  }
  return `${previous}.1`
}
/** 显式 basePresetReference:null 才表示脱离作用域基座；旧客户端的全量提交带 basePresetId:null，不能误拆已存在的 scoped 基座。 */
function detachesPresetBase(existing: Pick<AgentPreset, 'basePresetReference'>, patch: Record<string, unknown>): boolean {
  if (patch.basePresetReference === null) return true
  return patch.basePresetId === null && existing.basePresetReference === undefined
}
/** 两种基座表达互斥：patch 明确给出哪一种，就清掉另一种的旧值，避免两条基座线同时存在。 */
function applyBaseExclusivity(input: Record<string, unknown>, patch: Record<string, unknown>): void {
  if (patch.basePresetReference !== null && typeof patch.basePresetReference === 'object') delete input.basePresetId
  else if (typeof patch.basePresetId === 'string') delete input.basePresetReference
}
function assertExpectedVersion(existing: AgentPreset, patch: Record<string, unknown>) {
  if (!Object.hasOwn(patch, 'expectedVersion')) return
  const expected = patch.expectedVersion
  if (expected !== null && (typeof expected !== 'string' || !expected.trim())) throw new Error('Core expectedVersion无效')
  if ((existing.version ?? null) !== expected) throw new AgentPresetError('PRESET_CONCURRENT_UPDATE', `预设版本已变化：${existing.id}`)
}
function reportReferences(context: CoreResourceOperationContext, ref: PresetReference): PresetReferenceReport {
  if (!context.sessions || !context.automations) throw new Error('Core引用报告缺少审计服务')
  const global = globalConfig(context)
  const matches = (candidate: PresetReference) => candidate.presetId === ref.presetId && candidate.presetScope === ref.presetScope && candidate.workspaceSlug === ref.workspaceSlug
  const blockers: PresetReferenceReport['blockers'] = [], workspaceScopes: PresetReferenceReport['workspaceScopes'] = []
  for (const workspace of context.workspaces.list()) {
    const config = readCorePresetResources(context, workspace.slug).config
    const scopes = global.workspaceScopes?.[ref.presetId]
    const active = ref.presetScope !== 'workspace' && !config.disabledGlobalPresetIds?.includes(ref.presetId) && (!scopes || scopes.includes(workspace.slug))
    if (active) workspaceScopes.push({ workspaceSlug: workspace.slug, workspaceName: workspace.name })
    const add = (reason: 'workspace-default' | 'session' | 'automation' | 'other', ids: string[]) => {
      if (ids.length) blockers.push({ workspaceSlug: workspace.slug, workspaceName: workspace.name, status: active ? 'active' : 'inactive', reason, objectIds: ids, objectCount: ids.length, actions: ['inspect'] })
    }
    const defaultRef = config.defaultPresetReference ?? (config.defaultPresetId ? referenceForId(config, config.defaultPresetId, workspace.slug, global) : undefined)
    add('workspace-default', defaultRef && matches(defaultRef) ? [workspace.slug] : [])
    for (const [reason, items] of [['session',context.sessions.list()],['automation',context.automations.list()]] as const) {
      add(reason, items.filter(item => item.workspaceId === workspace.id && (item.presetReference ? matches(item.presetReference) : item.presetId ? matches(referenceForId(config,item.presetId,workspace.slug,global)) : false)).map(item => item.id))
    }
    add('other',config.presets.filter(item => item.basePresetReference && matches(item.basePresetReference)).map(item => item.id))
  }
  const globalChildren = global.presets.filter(item => item.basePresetReference && matches(item.basePresetReference)).map(item => item.id)
  if (globalChildren.length) blockers.push({ workspaceSlug: '', workspaceName: 'Global', status: 'active', reason: 'other', objectIds: globalChildren, objectCount: globalChildren.length, actions: ['inspect'] })
  return { preset: ref, blockers, workspaceScopes, totalCount: blockers.reduce((sum,item)=>sum+item.objectCount,0), canDelete: blockers.length === 0 && workspaceScopes.length === 0 && ref.presetScope !== 'builtin-meta' }
}
async function executePresetOperation(context: CorePresetOperationContext, operation: string, args: unknown[], configJournal?: PresetScopeConfigJournal): Promise<unknown> {
  if (operation === 'exportAgentPresets') return exportPresets(context, args)
  if (operation === 'importAgentPresets') return importPresets(context, args)
  if (operation === 'rebindAndDisableGlobalPresetScope') return rebindAndDisable(context, args)
  if (operation === 'getPresetReferenceReport') return reportReferences(context, reference(args[0]))
  if (operation === 'promoteWorkspacePresetToGlobal') {
    const slug = resourceText(args[0]), id = resourceText(args[1])
    const state = readCorePresetResources(context, slug)
    const source = state.config.presets.find(item => item.id === id)
    if (!source) throw new Error('Core工作区预设不存在')
    if (!Array.isArray(args[2]) || args[2].length > 512) throw new Error('Core预设目标工作区范围无效')
    const scopes = [...new Set(args[2].map(value => coreWorkspaceDirectory(context, value).workspace.slug))]
    const keep = args[3] ?? true
    if (typeof keep !== 'boolean') throw new Error('Core预设保留副本参数无效')
    const ref: PresetReference = { presetId: id, presetScope: 'workspace', workspaceSlug: slug }
    if (!keep && reportReferences(context, ref).blockers.length) throw new Error('Core预设仍被引用，请先解除引用')
    const defaultRef = state.config.defaultPresetReference ?? (state.config.defaultPresetId ? referenceForId(state.config, state.config.defaultPresetId, slug, state.global) : undefined)
    if (keep && defaultRef?.presetId === id && defaultRef.presetScope === 'workspace') throw new Error('Core不能禁用当前默认预设；请先更换默认预设引用')
    // 基座只在必须时才展开：内置/全局基座提升后仍可合法继承，只有工作区基座会让新实体依赖原工作区。
    const sourceBase = source.basePresetReference ?? (source.basePresetId ? { presetId: source.basePresetId, presetScope: 'builtin-meta' as const } : undefined)
    const keepsBase = sourceBase !== undefined && sourceBase.presetScope !== 'workspace'
    const content = keepsBase ? source : resolveAgentPresetReference(ref, undefined, { ...state.store, readWorkspace: (key: string) => key === slug ? { ...state.config, disabledWorkspacePresetIds: [], disabledGlobalPresetIds: [] } : state.store.readWorkspace(key) })
    const result: AgentPreset = { ...content, id: randomUUID(), version: '1.0.0', scope: 'user-global', isBuiltin: false, createdAt: Date.now(), updatedAt: Date.now() }
    delete result.workspaceSlug
    if (!keepsBase) { delete result.basePresetId; delete result.basePresetReference }
    // 保留下来的线必须在全局作用域可解析：基座缺失或成环时直接拒绝，不写入半成品实体。
    if (keepsBase) resolveAgentPresetReference({ presetId: result.id, presetScope: 'user-global' }, undefined, { readGlobal: () => ({ ...state.global, presets: [...state.global.presets, result] }), readWorkspace: () => { throw new Error('Core全局基座不能读取工作区') } })
    const globalPath = join(context.config.configDir, 'agent-presets.json')
    const paths = [globalPath, ...(state.directoryConfig ? [join(state.dir, '_config.json'), join(state.dir, `${id}.json`)] : [join(state.directory, 'agent-presets.json')])]
    const before = paths.map(path => { assertResourcePath(path); return { path, content: existsSync(path) ? readFileSync(path, 'utf8') : undefined } })
    const global = state.global
    global.presets.push(result)
    global.workspaceScopes = { ...global.workspaceScopes, [result.id]: scopes }
    try {
      await atomicWriteJson(globalPath, global)
      await executePresetOperation(context, keep ? 'setWorkspacePresetEnabled' : 'deleteAgentPreset', keep ? [slug, id, false] : [slug, id])
    } catch (error) {
      const failures: unknown[] = [error]
      for (const { path, content } of before) {
        try { if (content === undefined) { if (existsSync(path)) unlinkSync(path) } else await atomicWriteFile(path, content) }
        catch (restoreError) { failures.push(restoreError) }
      }
      if (failures.length > 1) throw new AggregateError(failures, 'Core预设提升及恢复失败')
      throw error
    }
    return result
  }
  if (args[0] == null && ['createAgentPreset','copyAgentPreset','updateAgentPreset','deleteAgentPreset'].includes(operation)) {
    const global = globalConfig(context)
    const id = operation === 'createAgentPreset' ? randomUUID() : resourceText(args[1])
    const existing = global.presets.find(item => item.id === id)
    if (operation === 'deleteAgentPreset') {
      if (!existing) throw new Error('Core全局预设不存在或内置只读')
      const report = reportReferences(context,{presetId:id,presetScope:'user-global'})
      if (!report.canDelete) throw new Error('Core全局预设仍被引用或工作区启用，请先显式解除')
      global.presets = global.presets.filter(item => item.id !== id)
      if (global.workspaceScopes) delete global.workspaceScopes[id]
      await atomicWriteJson(join(context.config.configDir,'agent-presets.json'),global); return
    }
    let input: Record<string,unknown>
    if (operation === 'createAgentPreset') input = resourceObject(args[1])
    else if (operation === 'copyAgentPreset') {
      if (existing && BUILTIN_AGENT_PRESETS.some(item => item.id === id)) throw new Error('复制源ID有多个作用域，请使用copyPresetToWorkspace的明确引用')
      const source = existing ?? BUILTIN_AGENT_PRESETS.find(item => item.id === id)
      if (!source) throw new Error('Core复制源不存在')
      const expanded = resolveAgentPresetReference({presetId:id,presetScope: existing ? 'user-global':'builtin-meta'},undefined,{readGlobal:()=>global,readWorkspace:()=>{throw new Error('Core全局复制不能读取工作区')}})
      input = {...expanded,name:args[2] == null ? `${expanded.name} 副本`:resourceText(args[2],512)}
      delete input.basePresetId; { delete input.basePresetReference; delete input.basePresetId }
    } else {
      if (!existing) throw new Error('Core全局预设不存在或内置只读')
      const patch = resourceObject(args[2]); assertExpectedVersion(existing, patch)
      const detach = detachesPresetBase(existing, patch)
      const expanded = detach
        ? resolveAgentPresetReference({ presetId: id, presetScope: 'user-global' }, undefined, {
          readGlobal: () => global,
          readWorkspace: () => { throw new Error('Core全局基座不能读取工作区') },
        })
        : existing
      input = { ...expanded }
      if (detach) { delete input.basePresetReference; delete input.basePresetId }
      for (const [field, value] of Object.entries(patch)) {
        if (field === 'expectedVersion') continue
        if (value === null) delete input[field]
        else input[field] = value
      }
      if (!detach) applyBaseExclusivity(input, patch)
    }
    if (operation !== 'copyAgentPreset') {
      const supplied = resourceObject(operation === 'createAgentPreset' ? args[1] : args[2])
      const allowed = new Set([...lists, ...presetContentFields, ...(operation === 'updateAgentPreset' ? ['expectedVersion'] : [])])
      for (const key of Object.keys(supplied)) if (!allowed.has(key)) throw new Error(`Core全局预设字段不支持：${key}`)
    }
    validateFields(input)
    if (typeof input.name !== 'string' || typeof input.description !== 'string') throw new Error('Core预设缺少名称/描述')
    const result = preset({...input,id:operation==='updateAgentPreset'?id:randomUUID(),name:input.name,description:input.description,scope:'user-global',isBuiltin:false,version: operation === 'updateAgentPreset' ? nextPresetVersion(existing!.version) : '1.0.0',createdAt: operation === 'updateAgentPreset' ? existing!.createdAt : Date.now(),updatedAt:Date.now()})
    delete result.workspaceSlug
    global.presets = operation==='updateAgentPreset'?global.presets.map(item=>item.id===id?result:item):[...global.presets,result]
    resolveAgentPresetReference({presetId:result.id,presetScope:'user-global'},undefined,{readGlobal:()=>global,readWorkspace:()=>{throw new Error('Core全局基座不能读取工作区')}})
    await atomicWriteJson(join(context.config.configDir,'agent-presets.json'),global); return result
  }
  if (operation === 'copyPresetToWorkspace' || operation === 'importPresetFromWorkspace') {
    const target = resourceText(operation === 'copyPresetToWorkspace' ? args[1] : args[0])
    const sourceRef = operation === 'copyPresetToWorkspace' ? reference(args[0]) : { presetId: resourceText(args[2]), presetScope: 'workspace' as const, workspaceSlug: resourceText(args[1]) }
    const sourceSlug = sourceRef.workspaceSlug ?? target
    const source = readCorePresetResources(context, sourceSlug)
    const expanded = resolveAgentPresetReference(sourceRef, sourceSlug, source.store)
    const input: Record<string, unknown> = { name: operation === 'copyPresetToWorkspace' && args[2] != null ? resourceText(args[2],512) : expanded.name, description: expanded.description }
    for (const key of [...lists,'channelId','modelId','effort','permissionMode','allowSubagents']) if (expanded[key as keyof AgentPreset] !== undefined) input[key] = expanded[key as keyof AgentPreset]
    return executePresetOperation(context, 'createAgentPreset', [target,input])
  }
  if (operation === 'listAgentPresets' && args[1] !== undefined && typeof args[1] !== 'boolean') throw new Error('Core预设includeInactiveGlobal无效')
  if (operation === 'listGlobalAgentPresets'  || ((operation === 'listAgentPresets' || operation === 'getDefaultPresetId') && args[0] == null)) {
    if (operation === 'getDefaultPresetId') return DEFAULT_PRESET_ID
    const global = globalConfig(context)
    return [...BUILTIN_AGENT_PRESETS, ...global.presets]
  }
  const slug = resourceText(args[0]); const state = readCorePresetResources(context, slug)
  const { config, global, store } = state
  const refFor = (id: string): PresetReference => referenceForId(config, id, slug, global)
  const resolve = (ref: PresetReference) => resolveAgentPresetReference(ref, slug, store)
  const resolveForManagement = (ref: PresetReference) => resolveAgentPresetReference(ref, undefined, { ...store, readWorkspace: key => { const value = key === slug ? config : store.readWorkspace(key); return { ...value, disabledWorkspacePresetIds: [], disabledGlobalPresetIds: [] } } })
  // Both plain and nested scope writes serialize from the same captured read baseline.
  const saveWorkspaceConfig = async (journal = configJournal) => {
    const { presets: _presets, ...metadata } = config
    const value = state.directoryConfig ? { ...state.raw, ...metadata } : config
    if (journal) await journal.write(state.workspaceSnapshot, value)
    else await atomicWriteJson(state.workspaceSnapshot.path, value)
  }
  const save = async (changed?: AgentPreset, deleted?: string) => {
    if (state.directoryConfig) {
      if (changed) { const path = join(state.dir, `${changed.id}.json`); assertResourcePath(path); const prior = readResourceObject(path) ?? {}; await atomicWriteJson(path, { ...prior, schema: 'profer.preset/1', preset: changed }) }
      if (deleted) { const path = join(state.dir, `${deleted}.json`); assertResourcePath(path); if (existsSync(path)) unlinkSync(path) }
    }
    await saveWorkspaceConfig()
  }
  if (operation === 'listAgentPresets') {
    if (args[1] !== undefined && typeof args[1] !== 'boolean') throw new Error('Core预设includeInactiveGlobal无效')
    const candidates = [...BUILTIN_AGENT_PRESETS, ...global.presets.filter(p => args[1] || (global.workspaceScopes?.[p.id] === undefined || global.workspaceScopes[p.id]!.includes(slug))), ...config.presets]
    return candidates.map(item => {
      const ref: PresetReference = { presetId: item.id, presetScope: item.scope!, ...(item.scope === 'workspace' ? { workspaceSlug: slug } : {}) }
      const expanded = resolveAgentPresetReference(ref, undefined, { readGlobal:()=>global,readWorkspace:()=>({ ...config, disabledWorkspacePresetIds: [] }) })
      const enabled = ref.presetScope === 'workspace' ? !config.disabledWorkspacePresetIds?.includes(item.id) : !config.disabledGlobalPresetIds?.includes(item.id) && (global.workspaceScopes?.[item.id] === undefined || global.workspaceScopes[item.id]!.includes(slug))
      return {...expanded,scope:ref.presetScope,enabledInWorkspace:enabled}
    })
  }
  if (operation === 'getOtherWorkspacePresets') return context.workspaces.list().filter(w => w.slug !== slug).map(w => ({ workspaceName: w.name, workspaceSlug: w.slug, presets: readCorePresetResources(context, w.slug).config.presets }))
  if (operation === 'getDefaultPresetId') { if (config.defaultPresetId) resolve(config.defaultPresetReference ?? refFor(config.defaultPresetId)); return config.defaultPresetReference?.presetId ?? config.defaultPresetId }
  if (operation === 'setDefaultPresetId' || operation === 'setDefaultPresetReference') {
    if (operation === 'setDefaultPresetId' && resourceText(args[1]).trim() === '') { config.defaultPresetId = ''; config.defaultPresetExplicitlyCleared = true; delete config.defaultPresetReference; await save(); return '' }
    const ref = operation === 'setDefaultPresetId' ? refFor(resourceText(args[1])) : reference(args[1], slug)
    resolve(ref); config.defaultPresetReference = ref; config.defaultPresetId = ref.presetId; config.defaultPresetExplicitlyCleared = false
    await save(); return operation === 'setDefaultPresetId' ? ref.presetId : ref
  }
  if (operation === 'setWorkspacePresetEnabled' || operation === 'enableGlobalPresetInWorkspace' || operation === 'disableGlobalPresetInWorkspace') {
    const local = operation === 'setWorkspacePresetEnabled'
    const suppliedReference = local ? undefined : reference(args[1])
    if (suppliedReference?.presetScope === 'workspace') throw new Error('Core全局开关不得接受工作区引用')
    const id = suppliedReference?.presetId ?? resourceText(args[1])
    if (local && typeof args[2] !== 'boolean') throw new Error('Core预设enabled无效')
    if (suppliedReference && (suppliedReference.presetScope === 'builtin-meta' ? !BUILTIN_AGENT_PRESETS.some(p => p.id === id) : !global.presets.some(p => p.id === id))) throw new Error('Core预设引用scope与ID不匹配')
    if (!(local ? config.presets : [...BUILTIN_AGENT_PRESETS, ...global.presets]).some(p => p.id === id)) throw new Error('Core预设不存在')
    if (!local) {
      if (BUILTIN_AGENT_PRESETS.some(p => p.id === id) && global.presets.some(p => p.id === id)) throw new Error('Core预设作用域开关账本的ID冲突，请先为自定义预设改用唯一ID')
      resolveAgentPresetReference(suppliedReference!, undefined, { readGlobal: () => global, readWorkspace: () => config })
    }
    const enabled = local ? args[2] : operation === 'enableGlobalPresetInWorkspace'
    if (!local && !enabled && reportReferences(context, suppliedReference!).blockers.some(blocker => blocker.workspaceSlug === slug && blocker.reason !== 'workspace-default')) throw new Error('Core预设仍被当前工作区引用，请先改绑或解除派生引用')
    const key = local ? 'disabledWorkspacePresetIds' : 'disabledGlobalPresetIds'
    config[key] = [...new Set([...(config[key] ?? []).filter(value => value !== id), ...(enabled ? [] : [id])])]
    const defaultRef = config.defaultPresetReference ?? (config.defaultPresetId ? refFor(config.defaultPresetId) : undefined)
    if (!enabled && defaultRef?.presetId === id && defaultRef.presetScope === (local ? 'workspace' : suppliedReference!.presetScope)) throw new Error('Core不能禁用当前默认预设；请先更换默认预设')
    // A combined rebind owns the journal; nested disable must not compensate twice.
    const journal = configJournal ?? (!local && !enabled ? new PresetScopeConfigJournal(context) : undefined)
    try {
      if (!local) {
        const scopes = global.workspaceScopes ?? {}
        // 内置元预设没有全局范围账本：物化工作区列表会把其他/新建工作区隐式排除，只写每工作区禁用开关。
        if (suppliedReference!.presetScope === 'builtin-meta') {
          if (Object.hasOwn(scopes, id)) {
            const next = { ...scopes }
            delete next[id]
            global.workspaceScopes = next
          }
        } else global.workspaceScopes = { ...scopes, [id]: [...new Set([...(scopes[id] ?? context.workspaces.list().map(w=>w.slug)).filter(s => s !== slug), ...(enabled ? [slug] : [])])] }
        const path = join(context.config.configDir, 'agent-presets.json')
        if (journal) await journal.write(state.globalSnapshot, global)
        else await atomicWriteJson(path, global)
      }
      // Scope operations never write preset entities.
      await saveWorkspaceConfig(journal)
      // Final synchronous audit closes the async persistence window. No await before return.
      if (!local && !enabled) assertNoScopedPresetReferences(context, suppliedReference!, slug)
      return
    } catch (error) {
      if (!journal || configJournal) throw error
      try { await journal.restore() } catch (failure) { throw new AggregateError([error, failure], 'Core预设范围关闭及恢复失败') }
      throw error
    }
  }
  const id = operation === 'createAgentPreset' ? randomUUID() : resourceText(args[1])
  const existing = config.presets.find(p => p.id === id)
  if (operation === 'deleteAgentPreset') {
    if (!existing) throw new Error('Core工作区预设不存在或为只读全局预设')
    if (!context.sessions || !context.automations) throw new Error('Core预设删除缺少引用审计服务')
    const matches = (ref: PresetReference | undefined, legacyId?: string, workspaceId?: string) => ref
      ? ref.presetScope === 'workspace' && ref.presetId === id && ref.workspaceSlug === slug
      : legacyId === id && workspaceId === context.workspaces.list().find(w => w.slug === slug)?.id
    const blockers: string[] = []
    for (const workspace of context.workspaces.list()) {
      const other = readCorePresetResources(context,workspace.slug).config
      if (matches(other.defaultPresetReference,other.defaultPresetId,workspace.id)) blockers.push(`默认:${workspace.slug}`)
      for (const child of other.presets) if (matches(child.basePresetReference)) blockers.push(`基座:${workspace.slug}/${child.id}`)
    }
    for (const item of context.sessions.list()) if (matches(item.presetReference,item.presetId,item.workspaceId)) blockers.push(`会话:${item.id}`)
    for (const item of context.automations.list()) if (matches(item.presetReference,item.presetId,item.workspaceId)) blockers.push(`自动化:${item.id}`)
    if (blockers.length) throw new Error(`Core预设仍被引用：${blockers.join('，')}`)
    config.presets = config.presets.filter(p => p.id !== id)
    config.disabledWorkspacePresetIds = config.disabledWorkspacePresetIds?.filter(value => value !== id)
    await save(undefined,id); return
  }
  let result: AgentPreset
  if (operation === 'createAgentPreset' || operation === 'copyAgentPreset') {
    const input = operation === 'copyAgentPreset' ? { ...resolveForManagement(refFor(id)), name: args[2] === undefined ? `${resolveForManagement(refFor(id)).name} 副本` : resourceText(args[2], 512) } : resourceObject(args[1])
    validateFields(input)
    if (operation === 'createAgentPreset') for (const key of Object.keys(input)) if (![...lists, ...presetContentFields].includes(key)) throw new Error(`Core创建预设字段不支持：${key}`)
    if (typeof input.name !== 'string' || typeof input.description !== 'string') throw new Error('Core创建预设缺少名称/描述')
    result = { ...input, id: randomUUID(), version: '1.0.0', scope: 'workspace', workspaceSlug: slug, name: input.name, description: input.description, isBuiltin: false, createdAt: Date.now(), updatedAt: Date.now() }
    if (operation === 'copyAgentPreset') { delete result.basePresetId; delete result.basePresetReference; delete result.sourcePresetId; result.sourcePresetId = id }
    config.presets.push(result)
  } else {
    if (!existing) throw new Error('Core工作区预设不存在或为只读全局预设')
    const patch = resourceObject(args[2]); assertExpectedVersion(existing, patch)
    const detach = detachesPresetBase(existing, patch)
    const merged: Record<string, unknown> = { ...(detach ? resolveForManagement(refFor(id)) : existing) }
    if (detach) { delete merged.basePresetReference; delete merged.basePresetId }
    const allowed = new Set([...lists, ...presetContentFields, 'expectedVersion'])
    for (const [key,value] of Object.entries(patch)) {
      if (key === 'expectedVersion') continue
      if (!allowed.has(key)) throw new Error(`Core预设更新字段不支持：${key}`)
      if (value === null) { delete merged[key] } else merged[key] = value
    }
    if (!detach) applyBaseExclusivity(merged, patch)
    validateFields(merged); result = preset({ ...merged, version: nextPresetVersion(existing.version), updatedAt: Date.now() }); config.presets = config.presets.map(p => p.id === id ? result : p)
  }
  resolveForManagement({ presetId: result.id, presetScope: 'workspace', workspaceSlug: slug })
  await save(result); return result
}

/** Runtime owns revisions, active-run guards, parent caps and session permission-source semantics.
 * write must atomically reject an active object or stale revision and return the persisted revision.
 * A rejected write MUST not mutate. rollback writes use the returned revision (never bypass CAS).
 */
export interface CorePresetBindingSnapshot {
  reference?: PresetReference
  revision: number
  active: boolean
  /** Runtime-created compensation closure; never parsed from resource args or serialized. */
  restore?(expectedRevision: number): Promise<number>
}
export interface CorePresetBindingPort {
  read(kind: 'session' | 'automation', id: string, workspaceSlug: string): CorePresetBindingSnapshot
  write(kind: 'session' | 'automation', id: string, workspaceSlug: string, reference: PresetReference | undefined, expectedRevision: number): Promise<number>
}
export interface CorePresetOperationContext extends CoreResourceOperationContext {
  presetBindings?: CorePresetBindingPort
}
export interface CorePresetRebindOptions {
  expectedRevisions?: { sessions?: Record<string, number>; automations?: Record<string, number> }
}

// The Core owns one preset read-modify-write queue. No files are touched before the previous write settles.
// Cross-process writers still require a single Core owner; this is not an OS/distributed lock.
const presetQueues = new Map<string, Promise<unknown>>()
export function executeCorePresetOperation(context: CorePresetOperationContext, operation: string, args: unknown[]): Promise<unknown> {
  const arity = CORE_PRESET_OPERATION_ARITY[operation]
  if (!arity || !Array.isArray(args) || args.length < arity[0] || args.length > arity[1]) return Promise.reject(new Error('Core预设操作或参数数量无效'))
  const key = context.config.configDir
  const previous = presetQueues.get(key) ?? Promise.resolve()
  const result = previous.catch(() => {}).then(() => executePresetOperation(context, operation, args))
  presetQueues.set(key, result)
  void result.finally(() => { if (presetQueues.get(key) === result) presetQueues.delete(key) }).catch(() => {})
  return result
}

function portablePreset(preset: AgentPreset): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  // Export fully expanded content; scoped IDs/base refs never escape their owning Core.
  for (const key of [...lists, ...presetContentFields.filter(key => !key.startsWith('basePreset'))]) {
    if (preset[key as keyof AgentPreset] !== undefined) result[key] = preset[key as keyof AgentPreset]
  }
  return result
}
function exportPresets(context: CorePresetOperationContext, args: unknown[]): string {
  const slug = args[0] == null ? undefined : resourceText(args[0])
  const state = slug ? readCorePresetResources(context, slug) : undefined
  const global = state?.global ?? globalConfig(context)
  const store = state?.store ?? { readGlobal: () => global, readWorkspace: () => { throw new Error('Core导出工作区预设需要工作区') } }
  const all: PresetReference[] = [
    ...BUILTIN_AGENT_PRESETS.map(p => ({ presetId: p.id, presetScope: 'builtin-meta' as const })),
    ...global.presets.map(p => ({ presetId: p.id, presetScope: 'user-global' as const })),
    ...(state?.config.presets ?? []).map(p => ({ presetId: p.id, presetScope: 'workspace' as const, workspaceSlug: slug })),
  ]
  if (args[1] !== undefined && (!Array.isArray(args[1]) || args[1].length > 512)) throw new Error('Core导出预设选择无效')
  const selected = args[1] === undefined ? all : (args[1] as unknown[]).map(value => {
    if (typeof value !== 'string') return reference(value, slug)
    const matches = all.filter(ref => ref.presetId === value)
    if (matches.length !== 1) throw new Error('Core导出ID缺失或有多个作用域，请提供明确引用')
    return matches[0]!
  })
  // Management export may include disabled presets without enabling them for runtime.
  const exportStore = { ...store, readWorkspace: (key: string) => {
    if (key !== slug || !state) return store.readWorkspace(key)
    return { ...state.config, disabledGlobalPresetIds: [], disabledWorkspacePresetIds: [] }
  } }
  const presets = selected.map(ref => portablePreset(resolveAgentPresetReference(ref, undefined, exportStore)))
  return JSON.stringify({ format: 'profer-agent-presets', version: 1, exportedAt: new Date().toISOString(), presets }, null, 2)
}

/** Snapshot known preset files only; resource path checks include missing/dangling symlinks. */
function presetFileSnapshot(context: CorePresetOperationContext, slug?: string) {
  const state = slug ? readCorePresetResources(context, slug) : undefined
  const paths = state ? state.directoryConfig
    ? [join(state.dir, '_config.json'), ...readdirSync(state.dir).filter(name => name.endsWith('.json') && name !== '_config.json').map(name => join(state.dir, name))]
    : [join(state.directory, 'agent-presets.json')]
    : [join(context.config.configDir, 'agent-presets.json')]
  const before = new Map(paths.map(path => { assertResourcePath(path); return [path, existsSync(path) ? readFileSync(path, 'utf8') : undefined] as const }))
  return async () => {
    if (state?.directoryConfig) for (const name of readdirSync(state.dir).filter(name => name.endsWith('.json'))) {
      const path = join(state.dir, name); assertResourcePath(path)
      if (!before.has(path)) unlinkSync(path)
    }
    for (const [path, content] of before) {
      assertResourcePath(path)
      if (content === undefined) { if (existsSync(path)) unlinkSync(path) }
      else await atomicWriteFile(path, content)
    }
  }
}
async function importPresets(context: CorePresetOperationContext, args: unknown[]) {
  const slug = args[0] == null ? undefined : resourceText(args[0])
  let parsed: unknown
  try { parsed = JSON.parse(resourceText(args[1], 8_000_000)) } catch { throw new Error('文件不是合法的 JSON') }
  const envelope = resourceObject(parsed)
  if (envelope.format !== 'profer-agent-presets') throw new Error('不是 Profer 预设导出文件')
  if (envelope.version !== 1) throw new Error('导出文件版本不受支持')
  if (!Array.isArray(envelope.presets) || !envelope.presets.length || envelope.presets.length > 512) throw new Error('导出文件缺少有效 presets 数组')
  // Entire payload validates before the first mutation; unknown fields remain forward-compatible.
  const entries = envelope.presets.map(value => {
    const raw = resourceObject(value), input: Record<string, unknown> = { description: '' }
    for (const key of [...lists, ...presetContentFields.filter(key => key !== 'basePresetReference')]) if (raw[key] !== undefined) input[key] = raw[key]
    validateFields(input)
    if (typeof input.name !== 'string' || !input.name.trim() || typeof input.description !== 'string') throw new Error('导入预设缺少有效名称/描述')
    if (input.channelId !== undefined && (!(typeof input.channelId === 'string' && input.channelId.trim()) || !(typeof input.modelId === 'string' && input.modelId.trim()))) throw new Error('绑定 channelId 时必须同时提供 modelId')
    if (input.modelId !== undefined && !(typeof input.modelId === 'string' && input.modelId.trim())) throw new Error('导入 modelId 必须为非空字符串')
    input.name = input.name.trim(); input.description = input.description.trim()
    return input
  })
  const existing = await executePresetOperation(context, 'listAgentPresets', [slug, true]) as AgentPreset[]
  const names = new Set(existing.map(p => p.name)), imported: AgentPreset[] = [], renamedNames: string[] = []
  const restore = presetFileSnapshot(context, slug)
  try {
    for (const input of entries) {
      const name = input.name as string
      let finalName = name
      while (names.has(finalName)) finalName += '（导入）'
      if (finalName !== name) renamedNames.push(name)
      imported.push(await executePresetOperation(context, 'createAgentPreset', [slug, { ...input, name: finalName }]) as AgentPreset)
      names.add(finalName)
    }
  } catch (error) {
    try { await restore() } catch (restoreError) { throw new AggregateError([error, restoreError], 'Core预设导入及恢复失败') }
    throw error
  }
  return { imported, renamedNames }
}

/** Scope compensation owns only committed configuration writes, never per-preset files.
 * Byte comparison detects intervening edits; it is not a cross-process atomic CAS/lock. */
class PresetScopeConfigJournal {
  private readonly entries = new Map<string, { before?: string; post: string }>()
  private readonly globalPath: string
  constructor(context: CorePresetOperationContext) { this.globalPath = join(context.config.configDir, 'agent-presets.json') }
  private read(path: string): string | undefined {
    assertResourcePath(path)
    return existsSync(path) ? readFileSync(path, 'utf8') : undefined
  }
  async write(baseline: PresetConfigSnapshot, value: unknown): Promise<void> {
    const { path } = baseline
    const before = this.read(path), previous = this.entries.get(path)
    if (before !== baseline.content || (previous && before !== previous.post)) throw new Error(`REVISION_CONFLICT: 预设配置在本次提交期间已被外部修改：${path}`)
    const post = JSON.stringify(value, null, 2)
    await atomicWriteFile(path, post)
    // Record only after atomic rename succeeds. Failed/pre-write paths own no restoration.
    this.entries.set(path, { before: previous ? previous.before : before, post })
  }
  async restore(): Promise<void> {
    const failures: unknown[] = []
    // Global availability must be restored before workspace defaults or runtime reverse CAS.
    const paths = [...this.entries.keys()].sort((a, b) => Number(b === this.globalPath) - Number(a === this.globalPath))
    for (const path of paths) {
      const entry = this.entries.get(path)!
      try {
        if (this.read(path) !== entry.post) throw new Error(`REVISION_CONFLICT: 预设配置补偿冲突，保留外部修改：${path}`)
        if (entry.before === undefined) unlinkSync(path)
        else await atomicWriteFile(path, entry.before)
        this.entries.delete(path)
      } catch (error) { failures.push(error) }
    }
    if (failures.length) throw new AggregateError(failures, 'REVISION_CONFLICT: Core预设配置补偿未完成，未覆盖外部内容')
  }
}

function assertNoScopedPresetReferences(context: CorePresetOperationContext, source: PresetReference, slug: string): void {
  if (reportReferences(context, source).blockers.some(blocker => blocker.workspaceSlug === slug)) throw new Error('REVISION_CONFLICT: 预设范围提交期间出现新的引用，请刷新后重试')
}

async function rebindAndDisable(context: CorePresetOperationContext, args: unknown[]): Promise<PresetScopeRebindResult> {
  const slug = resourceText(args[0]), state = readCorePresetResources(context, slug), source = reference(args[1])
  if (source.presetScope === 'workspace') throw new Error('只有全局或元预设可以解除工作区范围')
  resolveAgentPresetReference(source, slug, state.store)
  const blockers = reportReferences(context, source).blockers.filter(b => b.workspaceSlug === slug)
  if (reportReferences(context, source).blockers.some(b => b.reason === 'other' && (!b.workspaceSlug || b.workspaceSlug === slug))) throw new Error('预设仍被派生基座引用，请先解除基座引用')
  const replacement = args[2] == null ? undefined : reference(args[2], slug)
  if (blockers.length && !replacement) throw new Error('当前工作区仍有预设引用，必须选择替代预设')
  if (replacement) {
    if (source.presetId === replacement.presetId && source.presetScope === replacement.presetScope) throw new Error('替代预设不能与待解除作用域的预设相同')
    resolveAgentPresetReference(replacement, slug, state.store)
  }
  const options = args[3] === undefined ? {} : resourceObject(args[3])
  for (const key of Object.keys(options)) if (key !== 'expectedRevisions') throw new Error('Core预设改绑选项无效')
  const expected = options.expectedRevisions === undefined ? {} : resourceObject(options.expectedRevisions)
  for (const [kind, values] of Object.entries(expected)) {
    if (!['sessions', 'automations'].includes(kind)) throw new Error('Core预设改绑revision类型无效')
    for (const value of Object.values(resourceObject(values))) if (!Number.isInteger(value) || Number(value) < 0) throw new Error('Core预设改绑expectedRevision无效')
  }
  const mutations: Array<{ kind: 'session' | 'automation'; id: string; snapshot: CorePresetBindingSnapshot }> = []
  for (const blocker of blockers) if (blocker.reason === 'session' || blocker.reason === 'automation') {
    const kind = blocker.reason
    if (!context.presetBindings) throw new Error('Core预设改绑缺少runtime binding port')
    for (const id of blocker.objectIds) {
      const snapshot = context.presetBindings.read(kind, id, slug)
      if (snapshot.active) throw new Error(`活跃${kind}不能改绑：${id}`)
      if (!Number.isInteger(snapshot.revision) || snapshot.revision < 0) throw new Error('Core binding revision无效')
      const revision = expected[kind === 'session' ? 'sessions' : 'automations'] as Record<string, number> | undefined
      if (revision?.[id] !== undefined && revision[id] !== snapshot.revision) throw new Error('REVISION_CONFLICT: 会话状态已更新，请刷新后重试')
      if (!snapshot.reference || snapshot.reference.presetId !== source.presetId || snapshot.reference.presetScope !== source.presetScope) throw new Error('REVISION_CONFLICT: 预设引用已更新，请刷新后重试')
      mutations.push({ kind, id, snapshot })
    }
  }
  const configJournal = new PresetScopeConfigJournal(context)
  const undo: Array<{ kind: 'session' | 'automation'; restore: () => Promise<unknown> }> = []
  try {
    for (const item of mutations) {
      const revision = await context.presetBindings!.write(item.kind, item.id, slug, replacement!, item.snapshot.revision)
      undo.push({ kind: item.kind, restore: () => item.snapshot.restore
        ? item.snapshot.restore(revision)
        : context.presetBindings!.write(item.kind, item.id, slug, item.snapshot.reference, revision) })
    }
    if (blockers.some(b => b.reason === 'workspace-default')) await executePresetOperation(context, 'setDefaultPresetReference', [slug, replacement!], configJournal)
    // Never hide remaining references introduced during asynchronous runtime writes.
    const remaining = reportReferences(context, source).blockers.filter(b => b.workspaceSlug === slug)
    if (remaining.length) throw new Error('REVISION_CONFLICT: 改绑期间出现新的预设引用')
    await executePresetOperation(context, 'disableGlobalPresetInWorkspace', [slug, source], configJournal)
    // Nested disable resolves asynchronously too; audit once more after its final await.
    assertNoScopedPresetReferences(context, source, slug)
  } catch (error) {
    const failures = [error]
    // Restore availability/default configuration before reverse runtime CAS resolves the source.
    // Each failure is still collected; a failed config restore must not conceal partial compensation.
    // Bound automation validation observes its session: restore sessions before automations.
    const reversed = undo.reverse()
    const bindingRestores = [...reversed.filter(item => item.kind === 'session'), ...reversed.filter(item => item.kind === 'automation')].map(item => item.restore)
    for (const restore of [() => configJournal.restore(), ...bindingRestores]) try { await restore() } catch (failure) { failures.push(failure) }
    if (failures.length > 1) throw new AggregateError(failures, 'Core预设作用域改绑及恢复失败')
    throw error
  }
  return { workspaceSlug: slug, source, ...(replacement ? { replacement } : {}), reboundDefaults: Number(blockers.some(b => b.reason === 'workspace-default')), reboundSessions: mutations.filter(m => m.kind === 'session').length, reboundAutomations: mutations.filter(m => m.kind === 'automation').length, scopeDisabled: true }
}
