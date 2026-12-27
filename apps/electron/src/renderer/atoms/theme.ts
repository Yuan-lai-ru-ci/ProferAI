/**
 * 主题状态原子
 *
 * 管理应用主题模式（浅色/深色/跟随系统/特殊风格）和特殊风格。
 * - themeModeAtom: 用户选择的主题模式，持久化到 ~/.profer/settings.json
 * - themeStyleAtom: 特殊风格主题
 * - systemIsDarkAtom: 系统当前是否为深色模式
 * - resolvedThemeAtom: 派生的最终主题（light | dark）
 *
 * 使用 localStorage 作为缓存，避免页面加载时闪烁。
 */

import { atom, getDefaultStore } from 'jotai'
import { DEFAULT_INTERFACE_VARIANT, type InterfaceVariant, type SkinInfo, type ThemeMode, type ThemeStyle } from '../../types'

/** localStorage 缓存键 */
const THEME_CACHE_KEY = 'profer-theme-mode'
const THEME_STYLE_CACHE_KEY = 'profer-theme-style'
const INTERFACE_VARIANT_CACHE_KEY = 'profer-interface-variant'
/** 当前皮肤 tone 缓存：供 index.html 首帧防闪烁脚本推断 dark 类（皮肤注册表需 IPC 才能读取） */
const SKIN_TONE_CACHE_KEY = 'profer-skin-tone'

/** 读取缓存的皮肤 tone（'dark' | 'light' | null） */
function getCachedSkinTone(): 'dark' | 'light' | null {
  try {
    const cached = localStorage.getItem(SKIN_TONE_CACHE_KEY)
    if (cached === 'dark' || cached === 'light') return cached
  } catch {
    // localStorage 不可用时忽略
  }
  return null
}

/** 缓存皮肤 tone 到 localStorage */
function cacheSkinTone(tone: 'dark' | 'light'): void {
  try {
    localStorage.setItem(SKIN_TONE_CACHE_KEY, tone)
  } catch {
    // localStorage 不可用时忽略
  }
}

/**
 * 从 localStorage 读取缓存的主题模式
 */
function getCachedThemeMode(): ThemeMode {
  try {
    const cached = localStorage.getItem(THEME_CACHE_KEY)
    if (cached === 'light' || cached === 'dark' || cached === 'system' || cached === 'special') {
      return cached
    }
  } catch {
    // localStorage 不可用时忽略
  }
  return 'light'
}

/**
 * 从 localStorage 读取缓存的特殊风格
 */
function getCachedThemeStyle(): ThemeStyle {
  try {
    const cached = localStorage.getItem(THEME_STYLE_CACHE_KEY)
    if (cached && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(cached)) return cached as ThemeStyle
  } catch {
    // localStorage 不可用时忽略
  }
  return 'default'
}

/**
 * 缓存主题模式到 localStorage
 */
function cacheThemeMode(mode: ThemeMode): void {
  try {
    localStorage.setItem(THEME_CACHE_KEY, mode)
  } catch {
    // localStorage 不可用时忽略
  }
}

/**
 * 缓存特殊风格到 localStorage
 */
function cacheThemeStyle(style: ThemeStyle): void {
  try {
    localStorage.setItem(THEME_STYLE_CACHE_KEY, style)
  } catch {
    // localStorage 不可用时忽略
  }
}

/** 用户选择的主题模式 */
export const themeModeAtom = atom<ThemeMode>(getCachedThemeMode())

/** 用户选择的特殊风格 */
export const themeStyleAtom = atom<ThemeStyle>(getCachedThemeStyle())

/**
 * 从 localStorage 读取缓存的界面风格
 */
function getCachedInterfaceVariant(): InterfaceVariant {
  try {
    const cached = localStorage.getItem(INTERFACE_VARIANT_CACHE_KEY)
    if (cached === 'classic' || cached === 'modern') {
      // 现代样式已移除，始终回退到经典样式
      if (cached === 'modern') return 'classic'
      return cached
    }
  } catch {
    // localStorage 不可用时忽略
  }
  return DEFAULT_INTERFACE_VARIANT
}

/**
 * 缓存界面风格到 localStorage
 */
function cacheInterfaceVariant(variant: InterfaceVariant): void {
  try {
    localStorage.setItem(INTERFACE_VARIANT_CACHE_KEY, variant)
  } catch {
    // localStorage 不可用时忽略
  }
}

/** 用户选择的界面风格 */
export const interfaceVariantAtom = atom<InterfaceVariant>(getCachedInterfaceVariant())

/** 系统当前是否为深色模式（优先从 matchMedia 同步读取，避免默认 dark 导致的启动闪烁） */
export const systemIsDarkAtom = atom<boolean>(
  typeof window !== 'undefined'
    ? (window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? true)
    : true
)

/** 皮肤注册表（loadSkins 后填充；声明须先于 resolvedThemeAtom 以便其读取） */
export const skinsAtom = atom<SkinInfo[]>([])

/**
 * 当前生效的皮肤 id；没启用皮肤（含 special + default）时为 null。
 *
 * 供需要在「皮肤 CSS 真落到 DOM 之后」再动作的调用方使用（见 whenSkinCssApplied）：
 * special 模式下光看 `resolvedThemeAtom` 只能知道明暗，两个深色皮肤之间切换是看不出来的。
 */
export const activeSkinIdAtom = atom<string | null>((get) => {
  if (get(themeModeAtom) !== 'special') return null
  const style = get(themeStyleAtom)
  return style === 'default' ? null : style
})

/**
 * 皮肤 id 后缀推断 tone 的统一兜底（-light 后缀视为浅色，其余深色）。
 * applyThemeToDOM、resolvedThemeAtom 与 index.html 首帧脚本必须共用同一方向，
 * 否则注册表未就绪窗口期内 UI 与 DOM 的明暗判断相反。
 */
function inferSkinToneFromStyle(style: ThemeStyle): 'light' | 'dark' {
  return style.endsWith('-light') ? 'light' : 'dark'
}

/** 派生：最终解析的主题（light | dark） */
export const resolvedThemeAtom = atom<'light' | 'dark'>((get) => {
  const mode = get(themeModeAtom)
  if (mode === 'system') {
    return get(systemIsDarkAtom) ? 'dark' : 'light'
  }
  if (mode === 'special') {
    const style = get(themeStyleAtom)
    // 优先从皮肤注册表取真实 tone（用户皮肤可能不带 -light/-dark 后缀）；
    // 注册表未就绪时回退 tone 缓存（与首帧脚本同源），最后才按后缀启发。
    // 读 skinsAtom 而非模块级 skinsCache，loadSkins 完成后能自动触发重算。
    const skinTone = get(skinsAtom).find((item) => item.id === style)?.tone
    if (skinTone) return skinTone
    const cachedTone = getCachedSkinTone()
    if (cachedTone) return cachedTone
    return inferSkinToneFromStyle(style)
  }
  return mode
})

let skinsCache: SkinInfo[] | null = null
/** 空结果自动重试：启动早期主进程可能还在换装资源（升级安装后首启），最多 2 次。 */
let skinReloadTimer: ReturnType<typeof setTimeout> | null = null
let skinReloadAttempts = 0
function scheduleSkinReload(): void {
  if (skinReloadTimer || skinReloadAttempts >= 2) return
  skinReloadAttempts += 1
  skinReloadTimer = setTimeout(() => {
    skinReloadTimer = null
    void loadSkins().catch(() => { /* 重试失败保持现状，不弹错 */ })
  }, 800 * skinReloadAttempts)
}

export async function loadSkins(force = false): Promise<SkinInfo[]> {
  if (skinsCache && !force) return skinsCache
  try {
    const skins = force ? await window.electronAPI.refreshSkins() : await window.electronAPI.getSkins()
    if (skins.length === 0) {
      // 内置皮肤随安装包分发，正常至少有默认皮肤；空结果视为启动早期资源未就绪，
      // 不进缓存并安排自动重试，避免必须手动刷新皮肤库才恢复。
      scheduleSkinReload()
      getDefaultStore().set(skinsAtom, skins)
      return skins
    }
    skinReloadAttempts = 0
    skinsCache = skins
    getDefaultStore().set(skinsAtom, skins)
    return skins
  } catch {
    // 失败时绝不缓存空数组：否则整个进程生命周期都只剩手动刷新一条路。
    scheduleSkinReload()
    if (skinsCache) return skinsCache
    getDefaultStore().set(skinsAtom, [])
    return []
  }
}
const SKIN_STYLE_ID = 'skin-css'
/** CSS 注入代数序号：仅接受最新一次请求的结果，防快速切换皮肤时旧请求覆盖新 CSS */
let skinCssGeneration = 0
/**
 * 在途的皮肤 CSS 注入。
 *
 * `applySkinCss` 是异步 IPC（渲染进程不缓存皮肤 CSS），因此换肤后的同一帧里
 * `getComputedStyle` 读到的仍是上一个皮肤的 token。需要"按当前皮肤取值"的调用方
 * （浏览器列预览的主题同步）必须先 await 注完再读，这个引用就是那把闸。
 */
let skinCssInFlight: { skinId: string; promise: Promise<void> } | null = null

/**
 * 皮肤 CSS 落地代数：每次注入尝试（成功、失败、或"已归属则短路"）都自增。
 *
 * 为什么要它：启动时皮肤 CSS 是异步注入的，而 `themeMode/themeStyle` 这些 atom 在注入开始前
 * 就已就绪。需要在"皮肤真生效"之后重取值的调用方（浏览器列预览主题同步）只依赖 atom 会拿到
 * 基础主题的 token；订阅这个代数就能在注入落地后自动重跑一次（同一套 token 重发是幂等的：
 * 主进程按签名判重，不会重载已打开的预览）。
 */
export const skinCssAppliedRevisionAtom = atom(0)

/** 等「这套皮肤的 CSS 已经落到 DOM」。目标皮肤已应用 / 未启用皮肤 / 根本没有在途注入（皮肤不存在或读取失败）都立即 resolve。 */
export function whenSkinCssApplied(skinId: string | null): Promise<void> {
  if (!skinId || typeof document === 'undefined') return Promise.resolve()
  const applied = document.getElementById(SKIN_STYLE_ID) as HTMLStyleElement | null
  if (applied?.dataset.skinId === skinId && applied.textContent) return Promise.resolve()
  return skinCssInFlight?.skinId === skinId ? skinCssInFlight.promise : Promise.resolve()
}

const THEME_SWITCHING_CLASS = 'profer-switching-theme'
let themeSwitchingToken = 0

interface PendingSkinTarget {
  skinClass: string
  isDark: boolean
}

function scheduleClearThemeSwitching(html: HTMLElement, token: number): void {
  const clear = (): void => {
    if (token !== themeSwitchingToken) return
    html.classList.remove(THEME_SWITCHING_CLASS)
  }
  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(clear)
    })
    return
  }
  setTimeout(clear, 32)
}

/**
 * 原子提交主题 DOM 变更：在同一个 JS turn 里冻结 transition、替换/移除 skin-css
 * 并切换 html classList，强制刷新样式后再在下一帧恢复 transition，避免半新半旧的撕裂帧。
 */
function commitThemeDomAtomic(
  targetSkinClass: string | null,
  targetStyleClass: string | null,
  targetIsDark: boolean,
  cssAction?: () => void,
): void {
  const html = document.documentElement
  const currentIsDark = html.classList.contains('dark')
  const currentStyleClass = Array.from(html.classList).find((c) => c.startsWith('theme-')) ?? null
  const currentSkinClass = Array.from(html.classList).find((c) => c.startsWith('skin-')) ?? null

  if (
    !cssAction
    && currentIsDark === targetIsDark
    && currentStyleClass === targetStyleClass
    && currentSkinClass === targetSkinClass
  ) {
    return
  }

  const token = ++themeSwitchingToken
  html.classList.add(THEME_SWITCHING_CLASS)

  cssAction?.()

  if (currentStyleClass !== targetStyleClass) {
    if (currentStyleClass) html.classList.remove(currentStyleClass)
    if (targetStyleClass) html.classList.add(targetStyleClass)
  }
  if (currentSkinClass !== targetSkinClass) {
    if (currentSkinClass) html.classList.remove(currentSkinClass)
    if (targetSkinClass) html.classList.add(targetSkinClass)
  }
  if (currentIsDark !== targetIsDark) html.classList.toggle('dark', targetIsDark)

  // 立即 flush，确保 Chromium 在 transition 被禁用时完成整帧样式计算。
  if (typeof html.offsetHeight === 'number') {
    void html.offsetHeight
  }
  scheduleClearThemeSwitching(html, token)
}

function writeSkinStyleElement(id: string, css: string): void {
  let style = document.getElementById(SKIN_STYLE_ID) as HTMLStyleElement | null
  if (!style) {
    style = document.createElement('style')
    style.id = SKIN_STYLE_ID
    document.head.appendChild(style)
  }
  style.dataset.skinId = id
  style.textContent = css
}

function hasAppliedSkinCss(id: string): boolean {
  const existing = document.getElementById(SKIN_STYLE_ID) as HTMLStyleElement | null
  return Boolean(existing && existing.dataset.skinId === id && existing.textContent)
}

/**
 * 注入皮肤 CSS 到 <style id="skin-css">。
 * 幂等（默认）：style 元素已归属当前皮肤（data-skin-id）且有内容时直接短路，
 * 避免重复 IPC + style.textContent 赋值触发的全文档样式重算（P0）。
 * 传入 target 时会在 CSS 到位后再与 html classList 同步提交，消除异步切换闪烁。
 * force=true 用于手动刷新皮肤库后强制重注入。
 */
function applySkinCss(id: string, force = false, target?: PendingSkinTarget): Promise<void> {
  // AppearanceSettings 与 main.tsx effect 可能在同一轮切换里连续调用两次；
  // 同 id 的非强制拉取复用在途 Promise，避免取消前一次 IPC 引发额外等待。
  if (!force && skinCssInFlight?.skinId === id) {
    return skinCssInFlight.promise
  }
  const promise = injectSkinCss(id, force, target).finally(() => {
    if (skinCssInFlight?.promise === promise) skinCssInFlight = null
    getDefaultStore().set(skinCssAppliedRevisionAtom, (revision) => revision + 1)
  })
  skinCssInFlight = { skinId: id, promise }
  return promise
}

async function injectSkinCss(id: string, force: boolean, target?: PendingSkinTarget): Promise<void> {
  const html = document.documentElement
  // 代数自增必须早于"已归属则短路"：快速 A→B→A 时，A 的短路若不自增代数，
  // 更早发起、后返回的 B 注入就会被当成最新结果写进 DOM，app 留在 A 而 CSS 变成 B。
  const generation = ++skinCssGeneration
  if (!force && hasAppliedSkinCss(id)) {
    if (target) commitThemeDomAtomic(target.skinClass, null, target.isDark)
    return
  }
  const css = await window.electronAPI.getSkinCss(id).catch(() => null)
  // 注入期间又发起了新的切换，丢弃本次结果，避免旧皮肤 CSS 覆盖新主题。
  if (generation !== skinCssGeneration) return
  if (!css) {
    // 注入失败（文件损坏/审计未通过/IPC 失败）：若该皮肤 class 已挂在 html 上则摘掉回退，
    // 若是切换到新皮肤尚未提交 class，则保持原皮肤不变。
    if (html.classList.contains(`skin-${id}`)) html.classList.remove(`skin-${id}`)
    return
  }
  if (target) {
    commitThemeDomAtomic(target.skinClass, null, target.isDark, () => writeSkinStyleElement(id, css))
    return
  }
  const currentIsDark = html.classList.contains('dark')
  const currentStyleClass = Array.from(html.classList).find((c) => c.startsWith('theme-')) ?? null
  const currentSkinClass = Array.from(html.classList).find((c) => c.startsWith('skin-')) ?? null
  commitThemeDomAtomic(currentSkinClass, currentStyleClass, currentIsDark, () => writeSkinStyleElement(id, css))
}
export async function refreshSkinRegistry(currentStyle?: ThemeStyle): Promise<SkinInfo[]> {
  const skins = await loadSkins(true)
  if (currentStyle && skins.some((skin) => skin.id === currentStyle)) await applySkinCss(currentStyle, true)
  return skins
}

/**
 * 处理主进程皮肤变更广播（安装/删除/刷新）：刷新注册表并同步当前窗口。
 * - 当前激活皮肤被删除 → 回退默认深色主题
 * - 当前激活皮肤仍存在 → 强制重注入 CSS（文件可能已变更）
 */
export async function handleSkinsChanged(payload: { deletedId: string | null }): Promise<void> {
  const store = getDefaultStore()
  const skins = await loadSkins(true)
  const mode = store.get(themeModeAtom)
  const style = store.get(themeStyleAtom)
  if (mode !== 'special' || style === 'default') return
  if (payload.deletedId && payload.deletedId === style) {
    // 当前皮肤被删除：回退默认深色（themeMode/themeStyle 变化会自动触发 applyThemeToDOM）
    await Promise.all([updateThemeMode('dark'), updateThemeStyle('default')])
    applyThemeToDOM('dark', 'default')
  } else if (skins.some((skin) => skin.id === style)) {
    await applySkinCss(style, true)
  }
}

/**
 * 应用主题到 DOM
 *
 * 在 <html> 元素上切换 dark 类名和特殊风格类名。
 *
 * 幂等实现：先计算目标 class 状态，与当前 DOM 对比，一致时直接 return，
 * 不触发任何 classList mutation。避免与 vibrancy + backdrop-blur 合成层叠加
 * 导致 Chromium 重建合成层造成的全屏闪烁。
 */
export function applyThemeToDOM(themeMode: ThemeMode, themeStyle: ThemeStyle = 'default', systemIsDark: boolean = true): void {
  const html = document.documentElement

  // 计算目标状态。注册表就绪后桌面只用 skin-* + 动态 CSS，不进入 theme-* 兼容层
  // （theme-* legacy 双写规则仅服务于已退役的无 IPC 平板入口，2026-09-11 移除）。
  let targetStyleClass: string | null = null
  let targetSkinClass: string | null = null
  let targetIsDark: boolean

  if (themeMode === 'special' && themeStyle !== 'default') {
    const skin = skinsCache?.find((item) => item.id === themeStyle)
    if (skin) {
      targetSkinClass = `skin-${themeStyle}`
      targetIsDark = skin.tone === 'dark'
      // 持久化 tone，供下次启动时 index.html 首帧防闪烁脚本推断 dark 类
      cacheSkinTone(skin.tone)
      // 关键：目标皮肤 CSS 尚未写入 DOM 时，先保留当前皮肤的 class 与 dark 状态，
      // 等 IPC 返回后再在同一个 JS turn 里原子替换 style 与 classList，杜绝半黑半白撕裂帧。
      if (!hasAppliedSkinCss(themeStyle)) {
        void applySkinCss(themeStyle, false, { skinClass: targetSkinClass, isDark: targetIsDark })
        return
      }
      // CSS 已在 DOM 中（如快速 A→B→A 切回）：递增代数取消任何更早的在途 B 拉取。
      skinCssGeneration += 1
      skinCssInFlight = null
      commitThemeDomAtomic(targetSkinClass, targetStyleClass, targetIsDark)
      return
    } else if (skinsCache === null) {
      // 注册表尚未就绪（IPC 未返回）：沿用首帧脚本的 tone 缓存保持 DOM 状态不变，
      // 否则会把首帧防闪烁设置的 skin-*/dark 类重置掉，造成“默认色→皮肤色”二段闪变。
      // 注册表就绪后 initializeTheme 会再次调用本函数完成真正应用。
      const cachedTone = getCachedSkinTone()
      targetSkinClass = `skin-${themeStyle}`
      targetIsDark = (cachedTone ?? inferSkinToneFromStyle(themeStyle)) === 'dark'
      commitThemeDomAtomic(targetSkinClass, targetStyleClass, targetIsDark)
      return
    } else {
      // 注册表已就绪但皮肤不存在（被删除/目录被移除）：按统一启发式回落基础明暗。
      // initializeTheme 会在启动时检测并自动回退默认主题，此分支只是兜底。
      skinCssGeneration += 1
      skinCssInFlight = null
      targetIsDark = inferSkinToneFromStyle(themeStyle) === 'dark'
      commitThemeDomAtomic(null, null, targetIsDark, () => {
        document.getElementById(SKIN_STYLE_ID)?.remove()
      })
      return
    }
  } else if (themeMode === 'system') {
    targetIsDark = systemIsDark
  } else {
    targetIsDark = themeMode === 'dark'
  }

  // 切回默认亮/暗主题：取消任何未完成的皮肤 CSS 拉取，并原子移除 skin-css 与 skin-* class。
  skinCssGeneration += 1
  skinCssInFlight = null
  const styleEl = document.getElementById(SKIN_STYLE_ID)
  commitThemeDomAtomic(
    targetSkinClass,
    targetStyleClass,
    targetIsDark,
    styleEl ? () => styleEl.remove() : undefined,
  )
}

/**
 * 应用界面风格到 DOM
 */
export function applyInterfaceVariantToDOM(variant: InterfaceVariant = DEFAULT_INTERFACE_VARIANT): void {
  const html = document.documentElement
  const targetClass = variant === 'classic' ? 'ui-classic' : 'ui-modern'
  const currentClass = html.classList.contains('ui-classic')
    ? 'ui-classic'
    : html.classList.contains('ui-modern')
      ? 'ui-modern'
      : null

  if (currentClass === targetClass) {
    return
  }

  if (currentClass) {
    html.classList.remove(currentClass)
  }
  html.classList.add(targetClass)
}

/**
 * 初始化主题系统
 *
 * 从主进程加载设置，监听系统主题变化。
 * 返回清理函数。
 */
export async function initializeTheme(
  setThemeMode: (mode: ThemeMode) => void,
  setSystemIsDark: (isDark: boolean) => void,
  setThemeStyle?: (style: ThemeStyle) => void,
  setInterfaceVariant?: (variant: InterfaceVariant) => void,
): Promise<() => void> {
  // 从主进程加载持久化设置与皮肤注册表
  const [settings] = await Promise.all([window.electronAPI.getSettings(), loadSkins()])
  setThemeMode(settings.themeMode)
  cacheThemeMode(settings.themeMode)

  // 加载特殊风格
  if (setThemeStyle && settings.themeStyle) {
    setThemeStyle(settings.themeStyle)
    cacheThemeStyle(settings.themeStyle)
  }

  const interfaceVariant = settings.interfaceVariant || DEFAULT_INTERFACE_VARIANT
  if (setInterfaceVariant) {
    setInterfaceVariant(interfaceVariant)
  }
  cacheInterfaceVariant(interfaceVariant)

  // 获取系统主题并在注册表就绪后应用皮肤
  const isDark = await window.electronAPI.getSystemTheme()
  setSystemIsDark(isDark)
  applyThemeToDOM(settings.themeMode, settings.themeStyle || 'default', isDark)

  // 监听系统主题变化
  const cleanupSystem = window.electronAPI.onSystemThemeChanged((newIsDark) => {
    setSystemIsDark(newIsDark)
  })

  // 监听用户手动切换主题（跨窗口同步，如 Quick Task 面板）
  const cleanupThemeSettings = window.electronAPI.onThemeSettingsChanged((payload) => {
    const mode = payload.themeMode as ThemeMode
    const style = (payload.themeStyle || 'default') as ThemeStyle
    const variant = (payload.interfaceVariant || DEFAULT_INTERFACE_VARIANT) as InterfaceVariant
    setThemeMode(mode)
    cacheThemeMode(mode)
    if (setThemeStyle) {
      setThemeStyle(style)
      cacheThemeStyle(style)
    }
    if (setInterfaceVariant) {
      setInterfaceVariant(variant)
      cacheInterfaceVariant(variant)
    }
  })

  return () => {
    cleanupSystem()
    cleanupThemeSettings()
  }
}

/**
 * 更新主题模式并持久化
 *
 * 同时更新 localStorage 缓存和主进程配置文件。
 */
export async function updateThemeMode(mode: ThemeMode): Promise<void> {
  cacheThemeMode(mode)
  await window.electronAPI.updateSettings({ themeMode: mode })
}

/**
 * 更新特殊风格并持久化
 */
export async function updateThemeStyle(style: ThemeStyle): Promise<void> {
  cacheThemeStyle(style)
  await window.electronAPI.updateSettings({ themeStyle: style })
}

/**
 * 更新界面风格并持久化
 */
export async function updateInterfaceVariant(variant: InterfaceVariant): Promise<void> {
  cacheInterfaceVariant(variant)
  await window.electronAPI.updateSettings({ interfaceVariant: variant })
}
