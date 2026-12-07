import { expect, test } from 'bun:test'
import { runInNewContext } from 'node:vm'
import { FILL_STANDARD_FORM, FILL_AND_CLICK_FORM_BUTTON } from './browser-form-submit'
import { BrowserController } from './browser-controller'

function fixture() {
  const events: string[] = []
  class Form extends EventTarget {
    isConnected = true; attrs: Record<string,string> = {}; getAttribute(k: string) { return this.attrs[k] ?? null }
    requestSubmit() { events.push('request'); this.dispatchEvent(new Event('submit', { cancelable: true })) }
  }
  const form = new Form()
  class Button extends EventTarget {
    isConnected = true; visible = true; getRootNode(): unknown { return document }; getClientRects() { return this.visible ? [1] : [] };
    type = 'submit'; form: Form | null = form; disabled = false
    name = ''; overrideSubmit = false; getAttribute(_key: string) { return null }; closest(_selector?:string) { return null }; matches(selector?: string) { return selector?.includes('formaction') ? this.overrideSubmit : this.disabled }; checkVisibility() { return this.visible }
    click() { events.push('click'); if (this.dispatchEvent(new Event('click', { cancelable: true }))) this.form?.requestSubmit() }
  }
  class Input extends Button {
    inputMode = ''; override type = 'text'; tagName = 'INPUT'; value = ''; list = false
    override matches(selector?: string) { return selector?.includes('[list]') ? this.list : this.disabled }
  }
  class Textarea extends Input { override type = 'textarea'; override tagName = 'TEXTAREA' }
  const field = new Input(); const button = new Button(); const controls: Button[] = [field, button]
  const document = { URL:'https://example.test/search',baseURI:'https://example.test/',querySelector: () => null, querySelectorAll: (s: string) => s === 'input,textarea' ? controls.filter(c => c instanceof Input) : controls }
  const submit = runInNewContext(`(${FILL_STANDARD_FORM})`, { document, HTMLFormElement: Form, HTMLElement: Button, HTMLInputElement: Input, HTMLTextAreaElement: Textarea, Event, URL, location:{origin:'https://example.test'} })
  const explicit = runInNewContext(`(${FILL_AND_CLICK_FORM_BUTTON})`, { document, HTMLFormElement: Form, HTMLElement: Button, HTMLButtonElement: Button, HTMLInputElement: Input, HTMLTextAreaElement: Textarea, Event })
  const area = new Textarea()
  return { search: () => submit.call(area,'query'), explicit: () => explicit.call(area, 'query', button), area, fill: () => submit.call(field, 'query'), field, button, controls, form, events }
}

test('按钮正常激活，click 取消后不再走 requestSubmit 或按键', () => {
  const h = fixture(); h.button.addEventListener('click', e => e.preventDefault()); expect(h.fill()).toEqual({dispatched: true}); expect(h.events).toEqual(['click']); expect(h.field.value).toBe('query')
})
test('无按钮单字段调用原生 requestSubmit，submit 取消不记成功', () => {
  const h = fixture(); h.controls.pop(); h.form.addEventListener('submit', e => { e.preventDefault(); h.events.push('cancelled') }); expect(h.fill()).toEqual({dispatched:true}); expect(h.events).toEqual(['request','cancelled'])
})
for (const mode of ['ambiguous','disabled','list','noform'] as const) test(`${mode} 在填写前拒绝`, () => {
  const h = fixture(); if (mode === 'ambiguous') h.controls.push(h.button); if (mode === 'disabled') h.button.disabled = true; if (mode === 'list') h.field.list = true; if (mode === 'noform') h.field.form = null
  expect(h.fill().error).toBeTruthy(); expect(h.field.value).toBe(''); expect(h.events).toEqual([])
})
for (const mode of ['value','field','button','form'] as const) test(`input 处理器改变 ${mode}，不提交`, () => {
  const h = fixture(); h.field.addEventListener('input', () => { if(mode === 'value') h.field.value = 'changed'; if(mode === 'field') h.field.isConnected = false; if(mode === 'button') h.controls.pop(); if(mode === 'form') h.field.form = null }); expect(h.fill().error).toBeTruthy(); expect(h.events).toEqual([])
})

test('窗口及 guest 标称已聚焦，但 guest DOM 无键盘焦点时不下发任何事件', async () => {
  const host = new BrowserController(); const keys: unknown[] = []; const tab = {tabId:'t', state:{visible:true}}; const signal = new AbortController().signal
  Object.assign(host, { getPageOperationSession: () => ({activeTabId:'t'}), getAgentTab: () => tab, assertRiskDisclaimerAcknowledged() {}, assertCurrentDocument() {}, foregroundSessionId:'s', owner:{isVisible:()=>true,isDestroyed:()=>false,isFocused:()=>true},
    runTabOperation: (_s:unknown,_t:unknown,sig:AbortSignal,run:(s:AbortSignal)=>Promise<unknown>) => run(sig), contents:()=>({isFocused:()=>true,executeJavaScriptInIsolatedWorld:async()=>false,sendInputEvent:(key:unknown)=>keys.push(key)}) })
  await expect(host.press('s','Enter','t',signal)).rejects.toThrow('键盘焦点'); expect(keys).toEqual([])
})

for (const explicit of [true, false]) test(`后台表单 explicit=${explicit} 按 backendNodeId 在同一隔离上下文调用一次`, async () => {
  const host = new BrowserController()
  const signal = new AbortController().signal
  const calls: string[] = []
  const statuses: string[] = []
  Object.assign(host, {
    getPageOperationSession: () => ({}), getAgentTab: () => ({ generation: 3, state: { visible: false } }),
    resolveRef: (_t: unknown, ref: string) => ({ editable: ref === 'ref', backendNodeId: ref === 'ref' ? 42 : 43 }), assertRiskDisclaimerAcknowledged() {}, assertCurrentDocument() {},
    runTabOperation: (_s: unknown, _t: unknown, sig: AbortSignal, run: (sig: AbortSignal) => Promise<unknown>) => run(sig),
    trace(_s: unknown, _t: unknown, _a: string, _desc: string, status: string) { statuses.push(status) }, buildActionResult: () => ({}),
    async cdp(_tab: unknown, method: string, args: Record<string, unknown>) {
      calls.push(method)
      switch (method) {
        case 'Page.getFrameTree': return { frameTree: { frame: { id: 'main' } } }
        case 'Page.createIsolatedWorld': expect(args.frameId).toBe('main'); return { executionContextId: 27 }
        case 'DOM.resolveNode': expect(args.executionContextId).toBe(27); expect([42,43]).toContain(args.backendNodeId as number); return { object: { objectId: args.backendNodeId === 42 ? 'field' : 'button' } }
        case 'Runtime.callFunctionOn': expect(args).toMatchObject({ objectId: 'field', functionDeclaration: explicit ? FILL_AND_CLICK_FORM_BUTTON : FILL_STANDARD_FORM, arguments: explicit ? [{value:'query'},{objectId:'button'}] : [{value:'query'}] }); return { result: { value: { dispatched: true } } }
        case 'Runtime.releaseObject': return {}
        default: throw Error(method)
      }
    },
  })
  await host.fill('s','ref','query','t',signal,explicit ? undefined : true,explicit ? 'btn' : undefined)
  expect(calls).toEqual(['Page.getFrameTree','Page.createIsolatedWorld','DOM.resolveNode',...(explicit ? ['DOM.resolveNode'] : []),'Runtime.callFunctionOn','Runtime.releaseObject',...(explicit ? ['Runtime.releaseObject'] : [])])
  expect(statuses).toEqual(['dispatched'])
})

test('明确指定 textarea 建议框与同表单 type=button，只激活指定按钮一次', () => {
  const h = fixture(); h.area.list = true; h.button.type = 'button'
  h.button.addEventListener('click', event => event.preventDefault())
  expect(h.explicit()).toEqual({ dispatched: true }); expect(h.area.value).toBe('query'); expect(h.events).toEqual(['click'])
})
for (const mode of ['form','hidden','disabled','stale'] as const) test(`显式按钮 ${mode} 在写前拒绝`, () => {
  const h = fixture(); if (mode === 'form') h.button.form = null; if (mode === 'hidden') h.button.visible = false
  if (mode === 'disabled') h.button.disabled = true; if (mode === 'stale') h.button.isConnected = false
  expect(h.explicit().error).toBeTruthy(); expect(h.area.value).toBe(''); expect(h.events).toEqual([])
})
for (const mode of ['value','button','field','form'] as const) test(`显式双 ref 写入后 ${mode} 变化不点击`, () => {
  const h = fixture(); h.area.addEventListener('input', () => {
    if (mode === 'value') h.area.value += ' '; if (mode === 'button') h.button.isConnected = false
    if (mode === 'field') h.area.isConnected = false; if (mode === 'form') h.button.form = null
  }); expect(h.explicit().error).toBeTruthy(); expect(h.events).toEqual([])
})
test('明确 submit:false 与 submitRef 冲突，不打开页面', async () => {
  await expect(new BrowserController().fill('s','field','text',undefined,undefined,false,'button')).rejects.toThrow('submit:false')
})

test('GET 搜索 textarea 直接 requestSubmit，不点击隐藏按钮或选择建议', () => {
  const h = fixture(); h.area.inputMode = 'search'; h.area.name = 'q'; h.area.list = true; h.button.visible = false
  h.form.addEventListener('submit', e => { e.preventDefault(); h.events.push('cancelled') })
  expect(h.search()).toEqual({dispatched:true}); expect(h.area.value).toBe('query'); expect(h.events).toEqual(['request','cancelled'])
})
for (const mode of ['unnamed','hidden','disabled','post','cross-origin','target','override','multiple','replaced','route','changed-value'] as const) test(`搜索直提 ${mode} 拒绝且不触发提交`, () => {
  const h = fixture(); h.area.name = 'q'; h.area.inputMode = 'search'
  switch(mode) {
    case 'unnamed': h.area.name = ''; break
    case 'hidden': h.area.visible = false; break
    case 'disabled': h.area.disabled = true; break
    case 'post': h.form.attrs.method = 'POST'; break
    case 'cross-origin': h.form.attrs.action = 'https://other.test/search'; break
    case 'target': h.form.attrs.target = '_blank'; break
    case 'override': h.button.overrideSubmit = true; break
    case 'multiple': h.controls.push(h.button); break
    case 'replaced': h.area.addEventListener('input', () => { h.area.form = null }); break
    case 'route': h.area.addEventListener('input', () => { h.form.attrs.action = '/different' }); break
    case 'changed-value': h.area.addEventListener('input', () => { h.area.value += ' ' }); break
  }
  expect(h.search().error).toBeTruthy(); expect(h.events).toEqual([])
  if (!['replaced','route','changed-value'].includes(mode)) expect(h.area.value).toBe('')
})
