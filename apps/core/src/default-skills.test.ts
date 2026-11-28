import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CoreConfig } from './config'
import { seedCoreBuiltinGlobalSkills } from './default-skills'
import { readCoreGlobalSkillDefinitions } from './skill-sources'

function writeSkill(root: string, slug: string, version: string): void {
  const dir = join(root, slug)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${slug}\ndescription: fixture ${slug}\nversion: ${version}\n---\n\nbody\n`)
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'profer-core-default-skills-'))
  const configDir = join(root, 'profer')
  const config: CoreConfig = { host: '127.0.0.1', port: 0, configDir, workspaceRoot: join(configDir, 'agent-workspaces') }
  const bundled = join(configDir, 'default-skills')
  writeSkill(bundled, 'alpha', '1.0.0')
  writeSkill(bundled, 'beta', '2.0.0')
  return { root, configDir, config }
}

function manifest(configDir: string, slug: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(configDir, 'global-skills', 'builtin', `builtin-${slug}`, 'skill-library.json'), 'utf8')) as Record<string, unknown>
}

test('无头 Core 启动时播种内置 Skill，并按版本幂等更新', () => {
  const f = fixture()
  try {
    seedCoreBuiltinGlobalSkills(f.config)
    expect(manifest(f.configDir, 'alpha')).toMatchObject({ schemaVersion: 1, skillId: 'builtin-alpha', slug: 'alpha', type: 'builtin-meta', version: '1.0.0' })
    expect(manifest(f.configDir, 'beta')).toMatchObject({ skillId: 'builtin-beta', version: '2.0.0' })
    const globals = readCoreGlobalSkillDefinitions(f.config)
    expect(globals.map(item => item.skillId).sort()).toEqual(['builtin-alpha', 'builtin-beta'])
    expect(globals.every(item => item.type === 'builtin-meta')).toBe(true)

    // 同版本重跑不重写，保留 createdAt。
    const before = manifest(f.configDir, 'alpha')
    seedCoreBuiltinGlobalSkills(f.config)
    expect(manifest(f.configDir, 'alpha').createdAt).toBe(before.createdAt)

    // 版本变化才替换内容与账本。
    writeSkill(join(f.configDir, 'default-skills'), 'alpha', '1.1.0')
    seedCoreBuiltinGlobalSkills(f.config)
    expect(manifest(f.configDir, 'alpha').version).toBe('1.1.0')
    expect(existsSync(join(f.configDir, 'global-skills', 'builtin', 'builtin-alpha', 'SKILL.md'))).toBe(true)
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})