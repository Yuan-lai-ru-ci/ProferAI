import { describe, expect, test } from "bun:test";
import type { AgentPreset } from "@profer/shared";
import {
  buildPresetBaseOptions,
  presetBaseCreateFields,
  presetBaseKey,
  presetBaseUpdateFields,
} from "./preset-base-line";

function preset(overrides: Partial<AgentPreset> & { id: string }): AgentPreset {
  return {
    name: overrides.id,
    description: "",
    isBuiltin: false,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  } as AgentPreset;
}

const builtin = preset({ id: "code", isBuiltin: true, scope: "builtin-meta" });
const global = preset({ id: "g1", scope: "user-global" });
const local = preset({ id: "w1", scope: "workspace", workspaceSlug: "demo" });
const invalid = preset({
  id: "bad",
  scope: "workspace",
  workspaceSlug: "demo",
  migrationStatus: "invalid-base",
});
const disabled = preset({
  id: "off",
  scope: "workspace",
  workspaceSlug: "demo",
  enabledInWorkspace: false,
});

describe("预设基座线", () => {
  test("基座键同时认作用域引用和内置旧写法", () => {
    expect(presetBaseKey(builtin)).toBe("");
    expect(presetBaseKey(preset({ id: "a", basePresetId: "code" }))).toBe(
      "builtin-meta:code",
    );
    expect(
      presetBaseKey(
        preset({
          id: "b",
          basePresetReference: { presetId: "g1", presetScope: "user-global" },
        }),
      ),
    ).toBe("user-global:g1");
  });

  test("候选按作用域收口：全局页不列工作区基座，编辑自身与无效继承链不进候选", () => {
    const presets = [builtin, global, local, invalid, disabled];
    const globalKeys = buildPresetBaseOptions(
      presets,
      undefined,
      true,
      null,
    ).map((option) => option.key);
    expect(globalKeys).toEqual(["", "builtin-meta:code", "user-global:g1"]);

    const workspaceKeys = buildPresetBaseOptions(
      presets,
      "demo",
      false,
      null,
    ).map((option) => option.key);
    expect(workspaceKeys).toEqual([
      "",
      "builtin-meta:code",
      "user-global:g1",
      "workspace:w1",
    ]);

    const editingGlobal = buildPresetBaseOptions(
      presets,
      "demo",
      false,
      global,
    ).map((option) => option.key);
    expect(editingGlobal).not.toContain("user-global:g1");
  });

  test("基座未动不发字段，清空显式脱离，切换只发一种表达", () => {
    const options = buildPresetBaseOptions([builtin, global, local], "demo", false, null);
    const editing = preset({
      id: "child",
      scope: "workspace",
      workspaceSlug: "demo",
      basePresetReference: { presetId: "g1", presetScope: "user-global" },
    });

    // 旧行为：全量提交 basePresetId:null 会拆掉作用域基座；现在未动就完全不发。
    expect(
      presetBaseUpdateFields("user-global:g1", editing, options),
    ).toEqual({});
    expect(presetBaseUpdateFields("", editing, options)).toEqual({
      basePresetId: null,
      basePresetReference: null,
    });
    expect(presetBaseUpdateFields("builtin-meta:code", editing, options)).toEqual({
      basePresetId: "code",
    });
    expect(presetBaseUpdateFields("workspace:w1", editing, options)).toEqual({
      basePresetReference: {
        presetId: "w1",
        presetScope: "workspace",
        workspaceSlug: "demo",
      },
    });
  });

  test("创建只带用户选中的基座表达", () => {
    const options = buildPresetBaseOptions([builtin, global], undefined, true, null);
    expect(presetBaseCreateFields("", options)).toEqual({});
    expect(presetBaseCreateFields("builtin-meta:code", options)).toEqual({
      basePresetId: "code",
    });
    expect(presetBaseCreateFields("user-global:g1", options)).toEqual({
      basePresetReference: { presetId: "g1", presetScope: "user-global" },
    });
  });
});
