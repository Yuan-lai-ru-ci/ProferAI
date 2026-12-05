import { describe, expect, test } from 'bun:test'
import {
  PRODUCT_MCP_INJECTION_ORDER,
  PRODUCT_MCP_REQUIRED_CAPABILITIES,
  planProductMcpServers,
  type ProductMcpPlanInput,
} from './agent-runtime-product-mcp-injection'

const base: ProductMcpPlanInput = {
  promptMode: 'standard',
  runtime: 'claude',
  disabledToolGroups: [],
  hasWorkspace: true,
  hasSessionCwd: true,
  pptCapabilityActive: false,
}

function entryOf(input: ProductMcpPlanInput, id: string) {
  return planProductMcpServers(input).find(entry => entry.id === id)
}

describe('product MCP plan — computer 能力组', () => {
  test('standard + claude 且未禁用时注入 desktop 能力', () => {
    expect(entryOf(base, 'computer')).toEqual({ id: 'computer', enabled: true, reason: 'enabled' })
  })

  test('预设禁用 computer 组时不注入', () => {
    expect(entryOf({ ...base, disabledToolGroups: ['computer'] }, 'computer'))
      .toEqual({ id: 'computer', enabled: false, reason: 'tool-group-disabled' })
  })

  test('Pi runtime 不注入产品 MCP（走 Pi 原生工具）', () => {
    expect(entryOf({ ...base, runtime: 'pi' }, 'computer'))
      .toEqual({ id: 'computer', enabled: false, reason: 'runtime-unsupported' })
  })

  test('light 模式不注入', () => {
    expect(entryOf({ ...base, promptMode: 'light' }, 'computer'))
      .toEqual({ id: 'computer', enabled: false, reason: 'prompt-mode-light' })
  })

  test('computer 只依赖自身宿主能力', () => {
    expect(PRODUCT_MCP_REQUIRED_CAPABILITIES.computer).toEqual(['computer'])
  })

  test('注入顺序里 computer 排在既有服务器之后', () => {
    expect(PRODUCT_MCP_INJECTION_ORDER.at(-1)).toBe('computer')
    expect(PRODUCT_MCP_INJECTION_ORDER.filter(id => id === 'computer')).toHaveLength(1)
  })
})

test('安装皮肤包需要 Skill；与图片组无关', () => {
  expect(entryOf(base, 'agent-skin')?.enabled).toBe(false)
  expect(entryOf({ ...base, skinInstallAllowed: true, disabledToolGroups: ['image'] }, 'agent-skin')?.enabled).toBe(true)
})
