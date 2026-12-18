import * as React from 'react'
import { ArrowDownLeft, ArrowRight, ArrowUpRight, Bell, ChartColumn, Check, Copy, Mail, NotebookText } from 'lucide-react'
import { toast } from 'sonner'
import { Stationery, ResultGlass, trackGlass } from '@/components/onboarding/refraction/materials'
import { GlassSegments } from './GlassSegments'
import { sampleInstruction, samples, type Sample } from './samples'

const icons = { notes: NotebookText, mail: Mail, chart: ChartColumn, bell: Bell }
const options = samples.map(({ icon, value, label }) => {
  const Icon = icons[icon]
  return { value, label, icon: <Icon aria-hidden /> }
})
const tasks = [
  ['确认首批样品', '林岚', '周三'],
  ['更新产品文案', '李可', '周四'],
  ['发布新版页面', '陈远', '周五'],
] as const
const progress = [
  ['已完成', '首批样品通过验收'],
  ['进行中', '新版页面进入联调'],
  ['下周计划', '收集首轮试用反馈'],
] as const
function Result({ sample }: { sample: Sample }) {
  // 切换纸张或核对原文时保留状态。这里没有连接规划、提醒或消息 API。
  const [done, setDone] = React.useState(() => tasks.map(() => false))
  const [enabled, setEnabled] = React.useState(true)
  const count = done.filter(Boolean).length
  const topic = sample.value
  return (
    <div className="result-face" key={topic}>
      <div className="result-head">
        <h2>{sample.result}</h2>
        {topic === 'notes' && (
          <span className="progress" aria-label={`已完成 ${count} 项，共 ${tasks.length} 项`}>
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <circle cx="10" cy="10" r="8" />
              <circle cx="10" cy="10" r="8" pathLength={tasks.length} strokeDasharray={`${count} ${tasks.length}`} />
            </svg>
            <span>{count} / {tasks.length}</span>
          </span>
        )}
        {topic === 'email' && <span className="stamp">草稿</span>}
        {topic === 'weekly' && <span className="stamp">本周</span>}
        {topic === 'reminder' && (
          <button type="button" className="switch" role="switch" aria-label="示例提醒" aria-checked={enabled}
            onClick={() => setEnabled(value => !value)}><i /></button>
        )}
      </div>
      {topic === 'notes' && (
        <div className="rows">
          {tasks.map(([name, owner, date], i) => (
            <button type="button" className="task-row" role="checkbox" key={name} aria-checked={done[i]}
              onClick={() => setDone(values => values.map((v, j) => i === j ? !v : v))}>
              <i className="tick">{done[i] && <Check aria-hidden />}</i>
              <b>{name}</b><span>{owner}</span><time>{date}</time>
            </button>
          ))}
        </div>
      )}
      {topic === 'email' && (
        <div className="mail-text">
          <p>陈先生，您好！</p>
          <p>样品还需做最后一轮质检，将比原计划<br />晚两天，于周五寄出。抱歉让您久等了。</p>
          <p>寄出后我会第一时间把运单号发给您。</p>
        </div>
      )}
      {topic === 'weekly' && (
        <div className="rows">
          {progress.map(([state, text], i) => (
            <div className="report" key={state}><i data-tone={i} /><span>{state}</span><b>{text}</b></div>
          ))}
        </div>
      )}
      {topic === 'reminder' && (
        <div className="reminder">
          <strong>16:00</strong><div><b>写周报</b><span>{enabled ? '每周五重复' : '提醒已暂停'}</span></div>
        </div>
      )}
    </div>
  )
}

/** 固定入场动画由 CSS 驱动；设计预览额外让实时玻璃随动画重绘。 */
function usePaperMotion(sample: Sample, dark: boolean, paused: boolean, reading: boolean) {
  const card = React.useRef<HTMLDivElement>(null)
  React.useEffect(() => {
    const glass = card.current
    if (!glass || paused) return
    const media = window.matchMedia('(prefers-reduced-motion: reduce)')
    const tracking = trackGlass(glass)
    const run = () => tracking?.animate(media.matches ? 155 : reading ? 640 : 1630)
    run()
    media.addEventListener('change', run)
    return () => {
      media.removeEventListener('change', run)
      tracking?.stop()
    }
  }, [sample, dark, paused, reading])
  return { card }
}

interface ExampleProps {
  dark: boolean
  paused: boolean
  onAdopt?: (text: string) => void
}

export function Example({ dark, paused, onAdopt }: ExampleProps) {
  const [sample, setSample] = React.useState<Sample>(samples[0])
  const [reading, setReading] = React.useState(false)
  const { card } = usePaperMotion(sample, dark, paused, reading)
  const inspect = React.useRef<HTMLButtonElement>(null)
  const fold = React.useRef<HTMLButtonElement>(null)
  const Icon = icons[sample.icon]

  function close() {
    setReading(false)
    requestAnimationFrame(() => inspect.current?.focus({ preventScroll: true }))
  }
  React.useEffect(() => {
    if (!reading || paused) return
    fold.current?.focus({ preventScroll: true })
    function key(event: KeyboardEvent) {
      if (event.key === 'Escape' && !event.isComposing && !event.defaultPrevented) close()
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [reading, paused])

  async function adopt() {
    const text = sampleInstruction(sample)
    if (onAdopt) return onAdopt(text)
    // 设置里的「重新播放」不能替换活跃输入框，只复制用户主动选中的文本。
    try {
      await navigator.clipboard.writeText(text)
      toast.success('已复制示例，可粘贴到输入框')
    } catch {
      toast.error('无法访问剪贴板，请手动复制示例原文')
    }
  }

  return (
    <section className="demo" aria-label="任务示例">
      <div className="stage" data-topic={sample.value} data-reading={reading}>
        <div className="stack">
          <div className="paper-motion" key={sample.value}>
            <Stationery sample={sample} dark={dark} />
            <button type="button" ref={inspect} className="read-source" onClick={() => setReading(true)}
              aria-label={`查看${sample.title}原文：${sample.prompt}`}>
              <span className="paper-name">{sample.title}<span>示例原文<ArrowUpRight aria-hidden /></span></span>
              <span className="instruction">{sample.prompt}</span>
            </button>
          </div>
          <div className="card-anchor">
            <div ref={card} className="result-card" data-glass-host="">
              <ResultGlass key={sample.value} sample={sample} dark={dark} />
              <Result sample={sample} />
            </div>
          </div>
          {reading && (
            <article className="leaf" aria-labelledby="original-title">
              <div className="folio-head">
                <h2 id="original-title"><Icon aria-hidden />{sample.title}</h2>
                <button type="button" ref={fold} className="fold" onClick={close}><ArrowDownLeft aria-hidden />看结果</button>
              </div>
              <div className="original-lines">
                {sample.lines.map(line => <p key={line}>{line}</p>)}
                {sample.value === 'reminder' && (
                  <div className="week" aria-label="每周五">
                    {Array.from('一二三四五六日', day => <span key={day} aria-current={day === '五'}>{day}</span>)}
                  </div>
                )}
              </div>
              <p className="request">{sample.prompt}</p>
              <button type="button" className="adopt" disabled={paused} onClick={adopt}>
                {onAdopt ? <>用这个示例<ArrowRight aria-hidden /></> : <>复制示例<Copy aria-hidden /></>}
              </button>
            </article>
          )}
        </div>
        <span className="sr-only" aria-live="polite">示例：{sample.title}。{sample.prompt} 结果：{sample.result}</span>
      </div>
      <GlassSegments className="examples" label="切换任务示例" options={options} value={sample.value}
        onChange={topic => {
          const next = samples.find(item => item.value === topic)
          if (next) setSample(next)
          setReading(false)
        }} />
    </section>
  )
}
