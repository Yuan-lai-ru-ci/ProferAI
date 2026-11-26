/**
 * 预设「基座线」的唯一换算点。
 *
 * 一个派生预设只允许一条基座线：`basePresetId`（内置，历史写法）或
 * `basePresetReference`（作用域引用）。表单用 `作用域:ID` 作为键，
 * 保存时按「未动 = 不发字段」处理——Core 把 `basePresetId: null`
 * 当作脱离基座并冻结配置，全量提交会误拆已有的作用域基座。
 */
import type {
  AgentPreset,
  AgentPresetCreateInput,
  AgentPresetUpdateInput,
  PresetReference,
} from "@profer/shared";

export type PresetScope = PresetReference["presetScope"];

export function presetScopeOf(preset: AgentPreset): PresetScope {
  return preset.scope ?? (preset.isBuiltin ? "builtin-meta" : "user-global");
}

/** 工作区预设优先用实体自带 slug，避免跨工作区列表里串引用。 */
export function presetReferenceOf(
  preset: AgentPreset,
  workspaceSlug?: string,
): PresetReference {
  const presetScope = presetScopeOf(preset);
  const slug = preset.workspaceSlug ?? workspaceSlug;
  return {
    presetId: preset.id,
    presetScope,
    ...(presetScope === "workspace" && slug ? { workspaceSlug: slug } : {}),
  };
}

export function presetReferenceKey(preset: AgentPreset): string {
  return `${presetScopeOf(preset)}:${preset.id}`;
}

export function presetReferenceKeyOf(reference: PresetReference): string {
  return `${reference.presetScope}:${reference.presetId}`;
}

/** 基座线的唯一键：`作用域:ID`；内置基座兼容旧的 basePresetId 写法。 */
export function presetBaseKey(preset: AgentPreset): string {
  if (preset.basePresetReference) {
    return presetReferenceKeyOf(preset.basePresetReference);
  }
  return preset.basePresetId ? `builtin-meta:${preset.basePresetId}` : "";
}

export interface PresetBaseOption {
  key: string;
  label: string;
  reference?: PresetReference;
}

/**
 * 可选基座：内置 + 全局 + 当前工作区预设。
 *
 * 全局预设不能继承工作区基座（Core 拒绝跨作用域基座），停用/继承链无效的预设
 * 也不进候选，编辑自身不能当自己的基座。
 */
export function buildPresetBaseOptions(
  presets: readonly AgentPreset[],
  workspaceSlug: string | undefined,
  globalMode: boolean,
  editing: AgentPreset | null,
): PresetBaseOption[] {
  const options: PresetBaseOption[] = [
    { key: "", label: "独立预设（不继承基座）" },
  ];
  const seen = new Set<string>();
  for (const preset of presets) {
    if (preset.migrationStatus === "invalid-base") continue;
    if (preset.enabledInWorkspace === false) continue;
    const presetScope = presetScopeOf(preset);
    const slug = preset.workspaceSlug ?? workspaceSlug;
    if (presetScope === "workspace" && (globalMode || !slug)) continue;
    if (editing && presetReferenceKey(preset) === presetReferenceKey(editing)) {
      continue;
    }
    const reference = presetReferenceOf(preset, slug);
    const key = presetReferenceKeyOf(reference);
    if (seen.has(key)) continue;
    seen.add(key);
    const suffix =
      presetScope === "builtin-meta"
        ? "内置"
        : presetScope === "user-global"
          ? "全局"
          : "本工作区";
    options.push({ key, label: `${preset.name}（${suffix}）`, reference });
  }
  return options;
}

type BaseFields = Pick<
  AgentPresetUpdateInput,
  "basePresetId" | "basePresetReference"
>;

/** 更新：基座没变就不发字段；清空 = 两种表达都显式 null。 */
export function presetBaseUpdateFields(
  baseKey: string,
  editing: AgentPreset | null,
  options: readonly PresetBaseOption[],
): BaseFields {
  const next = options.find((option) => option.key === baseKey);
  if (!next) return {};
  if (baseKey === (editing ? presetBaseKey(editing) : "")) return {};
  if (!next.reference) {
    return { basePresetId: null, basePresetReference: null };
  }
  return next.reference.presetScope === "builtin-meta"
    ? { basePresetId: next.reference.presetId }
    : { basePresetReference: next.reference };
}

/** 创建：只发用户实际选中的那一种基座表达。 */
export function presetBaseCreateFields(
  baseKey: string,
  options: readonly PresetBaseOption[],
): Pick<AgentPresetCreateInput, "basePresetId" | "basePresetReference"> {
  const next = options.find((option) => option.key === baseKey);
  if (!next?.reference) return {};
  return next.reference.presetScope === "builtin-meta"
    ? { basePresetId: next.reference.presetId }
    : { basePresetReference: next.reference };
}
