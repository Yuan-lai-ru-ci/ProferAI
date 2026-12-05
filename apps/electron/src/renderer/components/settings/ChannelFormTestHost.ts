/**
 * ChannelForm 测试宿主：真实 React 渲染 + 最小 DOM。
 *
 * 为什么需要它：ChannelForm 现在通过真实 Jotai hooks（useAtomValue）读取内核目标，
 * 而旧的「隔离 hook 宿主」只实现了部分 React hook，无法运行真实的 useAtomValue /
 * useContext / useReducer。这里用项目中已有的 react-dom/client 做真实渲染，
 * DOM 由已有的 @xmldom/xmldom 提供（不引入任何新依赖）。
 *
 * 测试仍然通过 JSX 元素（而非 DOM）读取字段与触发事件：mock 了 react/jsx-runtime
 * 记录每次渲染创建的 React 元素，保持原有 field/elements/click 断言语义不变。
 *
 * 注意：本文件仅供测试使用，不包含任何产品逻辑。
 */
import * as React from 'react'
import { act } from 'react'
import { DOMImplementation } from '@xmldom/xmldom'

interface StyleDeclaration {
  [key: string]: unknown
  setProperty?: (name: string, value: string) => void
  removeProperty?: (name: string) => void
  getPropertyValue?: (name: string) => string
}

interface StyledElement {
  __testStyle?: StyleDeclaration
  style: StyleDeclaration
}

type Patchable = Record<string, unknown>

const implementation = new DOMImplementation()
const document = implementation.createDocument(null, 'html', null)
const documentElement = document.documentElement as unknown as Patchable & { appendChild: (node: unknown) => void; style: StyleDeclaration }
const bodyElement = document.createElement('body')
documentElement.appendChild(bodyElement)
;(document as unknown as { body: Element }).body = bodyElement
;(document as unknown as { activeElement: Element | null }).activeElement = bodyElement

const elementPrototype = Object.getPrototypeOf(document.createElement('div')) as unknown as Patchable
const textPrototype = Object.getPrototypeOf(document.createTextNode('')) as unknown as Patchable
const documentPrototype = Object.getPrototypeOf(document) as unknown as Patchable

function noop(): void {}

// react-dom 会向根容器和节点挂事件监听；测试直接调用元素 props，无需真实事件分发。
for (const prototype of [elementPrototype, textPrototype, documentPrototype]) {
  prototype.addEventListener = noop
  prototype.removeEventListener = noop
  prototype.dispatchEvent = () => true
}

// react-dom 会写 element.style；xmldom 只提供 XML DOM，没有 CSSOM。
Object.defineProperty(elementPrototype, 'style', {
  configurable: true,
  get(this: StyledElement) {
    if (!this.__testStyle) {
      const style: StyleDeclaration = {}
      style.setProperty = (name, value) => { style[name] = value }
      style.removeProperty = (name) => { delete style[name] }
      style.getPropertyValue = (name) => String(style[name] ?? '')
      this.__testStyle = style
    }
    return this.__testStyle
  },
})

elementPrototype.contains = function (this: Patchable, node: unknown) {
  let current = node as Patchable | null
  while (current) {
    if (current === this) return true
    current = (current.parentNode as Patchable | null | undefined) ?? null
  }
  return false
}
elementPrototype.getRootNode = () => document
Object.defineProperty(elementPrototype, 'isConnected', {
  configurable: true,
  get(this: Patchable) {
    let current: Patchable | null = this
    while (current) {
      if (current === (document as unknown as Patchable)) return true
      current = (current.parentNode as Patchable | null | undefined) ?? null
    }
    return false
  },
})
elementPrototype.focus = noop
elementPrototype.blur = noop
elementPrototype.click = noop

class HTMLIFrameElementStub {}

const testWindow = {
  document,
  navigator: { userAgent: 'bun-test' },
  addEventListener: noop,
  removeEventListener: noop,
  HTMLIFrameElement: HTMLIFrameElementStub,
  HTMLElement: class HTMLElementStub {},
  Element: class ElementStub {},
  Node: class NodeStub {},
  getSelection: () => null,
  getComputedStyle: () => ({}),
  setTimeout,
  clearTimeout,
}
;(document as unknown as { defaultView: unknown }).defaultView = testWindow

Object.defineProperty(globalThis, 'window', { configurable: true, value: testWindow })
Object.defineProperty(globalThis, 'document', { configurable: true, value: document })
try {
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: testWindow.navigator })
} catch {
  // Bun 自带只读 navigator 时沿用即可。
}
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// 安装 DOM 后同步加载：既保留 canUseDOM 探测，也让所有测试在宿主初始化完成后再挂载。
const { createRoot } = require('react-dom/client') as typeof import('react-dom/client')

const recordingBuffer: React.ReactElement[] = []
let committedElements: React.ReactElement[] = []
let recording = false

/**
 * 真实渲染时 React 元素带 `_owner`（fiber 引用，含环），而原隔离宿主创建的元素
 * `_owner` 为 null，测试里 `JSON.stringify(element.props.children)` 依赖其可序列化。
 * 因此记录时克隆元素并把 `_owner` 置空，children 递归处理。
 */
function sanitizeElement(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(sanitizeElement)
  if (!React.isValidElement(node)) return node
  const element = node as React.ReactElement & { _owner?: unknown }
  const props = element.props as Record<string, unknown>
  const sanitizedProps: Record<string, unknown> = {}
  for (const key of Object.keys(props)) {
    sanitizedProps[key] = sanitizeElement(props[key])
  }
  return { ...element, props: sanitizedProps, _owner: null }
}

/** 由 mock 后的 react/jsx-runtime 调用：记录渲染期间创建的 React 元素。 */
export function recordJsxElement(element: unknown): void {
  if (recording && React.isValidElement(element)) {
    recordingBuffer.push(sanitizeElement(element) as React.ReactElement)
  }
}

/** 每次 mount 注入的 window.electronAPI（模拟 preload 桥）。 */
export function setElectronApi(api: Record<string, unknown>): void {
  ;(testWindow as unknown as { electronAPI: Record<string, unknown> }).electronAPI = api
}

export interface ReactTestHost {
  render(element: React.ReactElement): void
  unmount(): void
  elements(): React.ReactElement<Record<string, unknown>>[]
}

/** 创建一个真实 React 根；render 同步刷新渲染与副作用。 */
export function createReactTestHost(): ReactTestHost {
  const container = document.createElement('div')
  documentElement.appendChild(container)
  const root = createRoot(container)
  return {
    render(element) {
      recordingBuffer.length = 0
      committedElements = []
      recording = true
      try {
        act(() => { root.render(element) })
      } finally {
        recording = false
        committedElements = recordingBuffer.slice()
      }
    },
    unmount() {
      act(() => { root.unmount() })
      committedElements = []
    },
    elements() {
      return committedElements as React.ReactElement<Record<string, unknown>>[]
    },
  }
}
