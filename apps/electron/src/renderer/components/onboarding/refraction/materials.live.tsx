/** 只在设计预览和离线生成器中使用，不进入正式入口。 */
import { GlassLayer, type GlassOptics } from '../third-party/liquid-glass/glass-layer'
import { getGlassEngine } from '../third-party/liquid-glass/engine'
export { GlassLens } from '../third-party/liquid-glass/glass-lens'
export { Stationery } from './Stationery'

const optics: GlassOptics = {
  bendMode: 'bezel', bendDepth: 0.19, refraction: 3.9, zoom: 1.065, dispersion: 0.47,
  light: 0.3, bevel: 0.28, rim: 0.4, rimWidth: 0.44, inner: 0.32, rimShine: 1, shadow: 0,
  frostEdge: 0.11, saturation: 1.12, mirror: 0.6,
  borderColor: '#fffdf9', borderWidth: 0.72, borderAlpha: 0.38, dark: { tintColor: '#101b32', borderAlpha: 0.26 },
}

export function ResultGlass({ dark }: { dark: boolean }) {
  return <GlassLayer swell={false} blur={5} tint={dark ? 0.49 : 0.35} optics={optics} backdrop=".rf-welcome" />
}

export function ButtonGlass() {
  return <GlassLayer material="tinted" />
}

export function SheetGlass({ dark }: { dark: boolean }) {
  return <GlassLayer swell={false} blur={16} tint={dark ? 0.53 : 0.43}
    optics={{
      bendMode: 'bezel', bendDepth: 0.085, refraction: 3.2, zoom: 1.035, dispersion: 0.34,
      light: 0.27, bevel: 0.28, rim: 0.36, rimWidth: 0.44, inner: 0.3, rimShine: 1, shadow: 0,
      frostEdge: 0.26, saturation: 1.14, mirror: 0.6, tintColor: dark ? '#152034' : '#ffffff',
      borderColor: '#fffdf9', borderWidth: 0.72, borderAlpha: 0.38,
    }} />
}

export function trackGlass(glass: HTMLElement) {
  let stop: (() => void) | undefined
  let until = 0
  function animate(ms: number) {
    until = Math.max(until, performance.now() + ms)
    if (stop) return
    let last = -Infinity
    stop = getGlassEngine()?.drive(() => {
      const now = performance.now()
      const moving = now < until
      if (now - last >= 120 || !moving) {
        glass.dispatchEvent(new Event('glass-measure'))
        last = now
      }
      if (!moving) stop = undefined
      return moving
    })
  }
  return { animate, stop: () => stop?.() }
}
