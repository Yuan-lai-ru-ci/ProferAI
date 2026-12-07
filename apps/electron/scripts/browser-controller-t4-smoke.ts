import type { WebContents } from 'electron'
import type { BrowserController } from '../src/main/lib/browser-controller'

export async function runT4Smoke(c: BrowserController, tab: string, guest: WebContents, original: string, base: string,
  isolated: (stage: string) => Promise<void>, check: (name: string, ok: boolean, details?: unknown) => void): Promise<void> {
  const s = 's1'
  const js = (expr: string) => guest.executeJavaScript(expr)
  const observe = async () => {
    const elements = (await c.observe(s, tab)).elements
    const field = elements.find(e => e.editable && e.name === '验收字段')
    const button = elements.find(e => e.name === '提交' && e.role === 'button')
    if (!field || !button) throw new Error('缺少验收字段或提交按钮')
    return {ref: field.ref, button: button.ref}
  }
  const fill = (ref: string, text: string, submit = false) => c.fill(s, ref, text, tab, undefined, submit)
  const rejected = (ref: string) => fill(ref, '不得写入', true).then(() => false, () => true)
  await js(`new Promise(resolve=>{const frame=document.createElement('iframe');frame.onload=()=>resolve(true);frame.src='/frame';document.body.append(frame)})`)
  await fill(original, '子框架后')
  check('iframe-preserves-ref', await js(`document.querySelector('input').value==='子框架后'`))
  await js(`new Promise(resolve=>{onhashchange=()=>resolve(true);location.hash='same-doc'})`)
  await js('stats.cancel=true')
  await fill(original, '片段后', true)
  const cancelled = await js(`({value:document.querySelector('input').value, ...stats})`)
  check('fragment-ref-and-cancel', cancelled.value==='片段后' && cancelled.submits===0 && cancelled.clicks===1 && cancelled.keys.length===0, cancelled)
  await isolated('cancel')
  await js(`stats.cancel=false; document.querySelector('input').pattern='[0-9]+'`)
  await fill(original, '不合格式', true)
  check('invalid-field-blocks-submit', await js(`!document.querySelector('input').validity.valid && stats.submits===0 && stats.clicks===2 && stats.keys.length===0`))
  await js(`document.querySelector('input').removeAttribute('pattern');document.querySelector('button').remove()`)
  await fill(original, '无按钮', true)
  check('buttonless-native-submit-once', await js(`stats.submits===1 && stats.clicks===2 && stats.keys.length===0 && document.querySelector('output').textContent==='结果:无按钮'`))
  await isolated('buttonless')
  await js(`stats.submits=0; document.querySelector('form').append(Object.assign(document.createElement('button'),{textContent:'提交'}))`)
  await js(`document.querySelector('input').replaceWith(document.querySelector('input').cloneNode()); document.querySelector('input').value='未修改'`)
  check('replaced-field-rejected', await rejected(original) && await js(`document.querySelector('input').value==='未修改' && stats.submits===0`))
  const replaced = await observe()
  await c.navigate(s, `${base}/enter-fixture?fresh=1`, tab)
  check('navigation-rejects-ref', await rejected(replaced.ref) && await js(`document.querySelector('input').value==='' && stats.submits===0`))
  const arms = ['A','B','C'] as const
  const times: Record<typeof arms[number], number[]> = { A: [], B: [], C: [] }
  for (let round = 1; round <= 5; round++) {
    const offset = (round - 1) % arms.length
    for (const arm of [...arms.slice(offset), ...arms.slice(0,offset)]) {
      await js(`document.querySelector('form').reset();document.querySelector('output')?.remove();stats.submits=stats.clicks=0;stats.keys=[]`)
      const {ref, button} = await observe()
      const text = `本地查询${round}`
      const start = performance.now()
      await fill(ref, text, arm === 'B')
      if (arm === 'A') await c.click(s, button, tab)
      if (arm === 'C') await c.domAction(s, {action:'click',selector:'form button'}, tab)
      const ready = await c.waitFor(s, {kind:'selector', value:'output'}, 1500, tab).then(result => result.matched, () => false)
      const { items } = await c.extract(s, {selector:'output',mode:'text'}, tab)
      const ms = performance.now() - start
      const ok = ready && items.length===1 && items[0]?.text===`结果:${text}` && await js('stats.submits===1 && stats.clicks===1 && stats.keys.length===0')
      check(`sample-${round}-${arm}`, ok, {round, arm, ms, calls: arm==='B'?3:4, items, ready})
      if (ok) times[arm].push(ms)
      await isolated(`${round}-${arm}`)
    }
  }
  for (const arm of arms) {
    const sorted = times[arm].toSorted((a,b)=>a-b)
    check(`summary-${arm}`, sorted.length===5, {medianMs: sorted[2], maxMs: sorted[4], boundary:'fill 开始至 extract 返回，不含 observe/reset；无模型'})
  }
}
