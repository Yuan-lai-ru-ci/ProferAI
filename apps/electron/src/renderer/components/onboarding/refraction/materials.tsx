import * as React from 'react'
import type { Sample } from './samples'
import { materials } from './generated'

/** 生产入口。设计预览用 Vite 的 onboarding-live 模式替换为 materials.live.tsx。 */
type Scene = { sample: Sample; dark: boolean }
function layers({ sample, dark }: Scene) {
  return materials[`${dark ? 'dark' : 'light'}_${sample.value}`]
}

export { GlassLens } from '../third-party/liquid-glass/glass-lens'

export function Stationery(scene: Scene) {
  const { sleeve, paper } = layers(scene)
  return <>
    <img className="sleeve" src={sleeve} width={400} height={440} draggable={false} alt="" />
    <img className="stationery" src={paper} width={510} height={480} draggable={false} alt="" />
  </>
}

function useReducedMotion(): boolean {
  const [reduced, setReduced] = React.useState(
    () => typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  )
  React.useEffect(() => {
    const media = window.matchMedia('(prefers-reduced-motion: reduce)')
    const update = () => setReduced(media.matches)
    update()
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [])
  return reduced
}

export function ResultGlass(scene: Scene) {
  const { glass, glassStill } = layers(scene)
  const reduced = useReducedMotion()
  const initialDark = React.useRef(scene.dark)
  const [animate, setAnimate] = React.useState(true)
  React.useEffect(() => {
    // 换肤时纸张与封套保持静止，只换材质终帧，不重播入场动画。
    if (scene.dark !== initialDark.current) setAnimate(false)
  }, [scene.dark])
  return <img className="baked-glass" src={reduced || !animate ? glassStill : glass} draggable={false} alt="" />
}

// 弹窗内容会因平台、尺寸、环境检查而变化，用合成层模糊实际背景，不把页面烘进图里。
export function SheetGlass(_props: { dark: boolean }) { return null }
export function ButtonGlass() { return null }
export function trackGlass(_host: HTMLElement): ReturnType<typeof import('./materials.live').trackGlass> | undefined {
  return undefined
}
