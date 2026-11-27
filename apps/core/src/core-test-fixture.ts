import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'

type FixtureEnvironment = Partial<Record<
  'PROFER_CORE_API_KEY' | 'PROFER_CORE_LISTEN' | 'PROFER_CORE_CHANNELS_JSON' |
  'PROFER_CORE_WORKSPACE_ROOT' | 'PROFER_CORE_MOCK_AGENT', string
>>

/** Test-only OS allowlist: no host/model prefixes, preload flags or credential paths. */
export function createCoreTestFixture(prefix: string, inherited: NodeJS.ProcessEnv = process.env) {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const base: NodeJS.ProcessEnv = {}
  for (const key of ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ']) {
    if (inherited[key] !== undefined) base[key] = inherited[key]
  }
  base.PATH = [dirname(process.execPath), inherited.PATH ?? inherited.Path].filter(Boolean).join(delimiter)
  const directories = {
    HOME: 'home', USERPROFILE: 'home', XDG_CONFIG_HOME: 'config', XDG_DATA_HOME: 'data',
    XDG_CACHE_HOME: 'cache', XDG_STATE_HOME: 'state', XDG_RUNTIME_DIR: 'run',
    TMPDIR: 'tmp', TMP: 'tmp', TEMP: 'tmp',
  }
  try {
    for (const [key, name] of Object.entries(directories)) {
      base[key] = join(root, name)
      mkdirSync(base[key], { recursive: true, mode: 0o700 })
    }
  } catch (error) { rmSync(root, { recursive: true, force: true }); throw error }
  return {
    root,
    env: (overrides: FixtureEnvironment = {}): NodeJS.ProcessEnv => ({
      ...base, PROFER_CORE_CHANNELS_JSON: '[]', PROFER_CORE_MOCK_AGENT: '1', ...overrides,
    }),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}
