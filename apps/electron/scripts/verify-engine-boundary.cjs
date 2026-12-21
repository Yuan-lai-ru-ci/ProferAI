// Shared by the Node/Bun packaging checks and Electron's ASAR-aware Node mode.
const { readdirSync, readFileSync, statSync } = require('node:fs')
const { join } = require('node:path')

const retired = /^(?:claude(?:\.exe|\.cmd)|claude-code(?:-.*)?|claude-agent-sdk(?:-.*)?|agent-provider-claude)$/i
const legacyImport = /(?:require\s*\(|import\s*\(|from\s*)\s*['"](?:@anthropic-ai\/claude-(?:agent-sdk|code)|@profer\/agent-provider-claude)(?:[-/]|['"])/

function assertNoEngineImport(source, path) {
  if (legacyImport.test(source)) throw new Error(`仍在加载 Claude Code: ${path}`)
}

function assertNoClaudeCode(root) {
  const pending = [root]
  while (pending.length) {
    const dir = pending.pop()
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      // Plain model resources named “claude” are not a Unix CLI.
      const unixCli = entry.name === 'claude' && (entry.isSymbolicLink()
        || (entry.isFile() && (statSync(path).mode & 0o111) !== 0))
      if (unixCli || retired.test(entry.name)) throw new Error(`禁止分发 Claude Code: ${path}`)
      if (entry.isDirectory()) pending.push(path)
      else if (entry.isFile() && /^(?:main\.cjs|core\.js)$/.test(entry.name)) {
        assertNoEngineImport(readFileSync(path, 'utf8'), path)
      }
    }
  }
}

module.exports = { assertNoClaudeCode, assertNoEngineImport }
