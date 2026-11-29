/**
 * 环境表单文本的解析/格式化：文件夹按行、环境变量按 KEY=VALUE。
 * 与主进程校验保持同一条契约，错误在保存前给出可定位的中文提示。
 */
import type { EnvironmentKind } from '@profer/shared'

export const ENVIRONMENT_KIND_LABELS: Record<EnvironmentKind, string> = {
  local: '这台电脑',
  paired: '已配对内核',
  ssh: 'SSH 主机',
}

export function parseFoldersText(text: string): string[] {
  const folders = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  return [...new Set(folders)]
}

export function formatFolders(folders: readonly string[]): string {
  return folders.join('\n')
}

export function parseEnvVarsText(text: string): Record<string, string> {
  const envVars: Record<string, string> = {}
  text.split(/\r?\n/).forEach((line, index) => {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) return
    const separator = trimmed.indexOf('=')
    if (separator <= 0) throw new Error(`第 ${index + 1} 行需为 KEY=VALUE`)
    const key = trimmed.slice(0, separator).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`第 ${index + 1} 行的变量名无效: ${key}`)
    envVars[key] = trimmed.slice(separator + 1).trim()
  })
  return envVars
}

export function formatEnvVars(envVars: Record<string, string>): string {
  return Object.entries(envVars).map(([key, value]) => `${key}=${value}`).join('\n')
}