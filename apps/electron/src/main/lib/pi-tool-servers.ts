/** Pi 在宿主内装配的产品工具。用户 MCP 不能用同名服务覆盖它们。 */
export const PI_BUILTIN_TOOL_SERVERS: ReadonlySet<string> = new Set([
  'automation', 'memory-archive', 'global-memory', 'collaboration', 'task-graph', 'goal', 'agent-presets', 'planning',
  'visualization', 'agent-preview', 'agent-image-output', 'agent-gpt-image', 'agent-skin', 'ppt-delivery',
  'clipboard', 'browser', 'computer', 'feishu_chat',
])
