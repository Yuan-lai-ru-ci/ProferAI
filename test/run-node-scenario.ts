import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export function runNodeScenario(file: URL, pattern?: string) {
  execFileSync('node', ['--import', new URL('./node-workspace-resolve.mjs', import.meta.url).href,
    '--test', ...(pattern ? [`--test-name-pattern=${pattern}`] : []), fileURLToPath(file)], { stdio: 'inherit', timeout: 30_000 })
}
