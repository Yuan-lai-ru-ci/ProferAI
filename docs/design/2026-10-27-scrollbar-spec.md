# 跨平台滚动条规范（Profer 落地版）

2026-10-27 · 适用于 Electron 渲染进程（Chromium 自绘滚动条）

> 2026-10-30 修订：显隐与配色收口成一套。侧栏不再用 CSS `:hover` 露出，改为和对话区共用
> `ScrollRegion` + `attachScrollbarReveal`；颜色统一到 `--scrollbar-thumb-idle / -hover / -active`，
> 对话区进度条 `.scroll-progress-thumb` 也改成同一组 token（原来是 `--foreground` 0.14）。

## 0. 一句话结论

2026-12-14 修订：macOS 对话和侧栏按需显示；Windows、Linux 使用常驻竖条。三端共用主题颜色，滚动条显隐不改变正文宽度。以下规则适用于主 Renderer，独立预览页与外部网页另行处理。

## 1. 平台无关的硬规则

1. **不要同时用 `scrollbar-width: thin` 和 `::-webkit-scrollbar`。**
   Chromium 见到 `thin` 会走原生 Fluent overlay（Windows）或系统 overlay（macOS）：宽度无视伪元素、显隐由系统决定、JS 控不动。要自绘就统一 `scrollbar-width: auto; scrollbar-color: auto`。
2. **`::-webkit-scrollbar-*` 伪元素只认绘制属性。**
   `background`、`border`、`border-radius`、`background-clip` 有效；`opacity`、`transition`、`transform`、`box-shadow` 无效。想控制显隐/深浅就换 `background-color`（含 alpha），不要指望 `opacity`。
3. **尺寸用 token，不在容器里写死像素。**
   `--scrollbar-size`（主内容）/ `--scrollbar-size-compact`（侧栏、代码块、diff 这类密集区域）。
4. **布局稳定优先。**
   侧栏列表和会话视口预留稳定槽位，避免内容刚好溢出时左右跳动。macOS 会话用 `stable both-edges` 居中，Windows 和 Linux 用单侧 `stable`。
5. **颜色只认 `--scrollbar-thumb-idle / -hover / -active` 三个 token。**
   默认由 `--muted-foreground` 和 `--foreground` 派生，兼容旧皮肤的 `--scroll-thumb-bg / -hover / -active`；轨道透明。
   原生伪元素、侧栏列表、对话区进度条必须共用这一组，**不允许某个区域自带一套灰**。
6. **对比度底线。**
   WCAG 2.2 1.4.11 要求非文本 UI 组件与其相邻色 ≥ 3:1。常态 thumb 为了不抢内容可以淡（macOS 系统本身也只有约 1.5:1），但 **hover / active 必须能明确分辨**，否则等于没有反馈。
7. **命中区不等于视觉宽度。**
   12px 命中区两侧各留 3px 透明边框，滑块视觉宽度为 6px。进度条由外层处理拖动，内层只绘制滑块。
8. **别给所有容器加按需显隐。**
   用 JS 打 `data-scrolling` 的容器必须能区分"用户滚动"和"程序性滚动"（流式输出会不断触发 scroll 事件），否则滚动条会一直闪。
9. **同一类滚动条只有一套实现。**
   需要按需显隐的容器一律用 `components/ai-elements/scroll-region.tsx` 的 `<ScrollRegion>`（它负责挂 `profer-scroll-region` 与 reveal），
   **不要再写 `:hover` 显隐、不要再在容器里重复声明颜色**。`<ScrollRegion>` 只加布局类（槽位、留白、紧凑宽度）。
   对话区因为还要跟随/暂停/锚点，由 `ConversationScrollProvider` 自己调 `attachScrollbarReveal`，两者共用同一个 reveal 实现。
10. **界面里永远不绘制横向滚动条——横向滚动本身必须保留。**
    全局 `*::-webkit-scrollbar:horizontal` 只把条高度压成 0；触控板横滑、Shift+滚轮、拖拽、程序性 `scrollLeft` 都照常工作。
    不要为了“看不见横条”去加 `overflow-x: hidden` 裁掉内容、禁用横向滚动，或用强制换行把代码/表格折得没法读。
    新增容器可以正常用 `overflow-x: auto`，但不要写横向条的宽度/颜色，也不要用横向条当位置指示。

## 2. macOS（`data-platform="darwin"`）

| 项 | 规范 | Profer 取值 |
| --- | --- | --- |
| 宽度 | 原生条 6px；会话进度条 7px | 进度条可拖宽度 15px |
| 形态 | 满圆角（999px）、轨道透明 | 圆角 999px，轨道透明 |
| 显隐 | 默认不显示，滚动时出现；鼠标移到右侧滚动条热区（到右边缘 12px）也显示，停手约 1.25s 消失 | 对话区、侧栏列表均走 reveal；其它容器常态 0.3 淡显 |
| 颜色 | 半透明前景色，浅色主题偏深灰 | `--scrollbar-thumb-idle` → hover `-hover` → 拖拽 `-active` |
| gutter | 主阅读区 `stable both-edges` | 对话区 both-edges |

macOS 用户可以在系统设置里选「始终显示滚动条」。自绘滚动条读不到这个设置，这是已知偏差（见 §6）。

## 3. Windows 和 Linux（`win32` / `linux`）

| 项 | 规范 | Profer 取值 |
| --- | --- | --- |
| 命中区 | 悬停与拖动时保持宽度 | 主内容 12px，紧凑区 10px |
| 视觉宽度 | 悬停、拖动时展开 | 主内容 6 → 8px，紧凑区 4 → 6px |
| 显隐 | 纵向溢出时常驻 | 不启动按需显隐计时器 |
| 形态 | 圆角（4–999 均可）、轨道透明 | 999px，轨道透明 |
| 颜色 | 默认主题三态透明度 | 0.42 → 0.56 → 0.72 |
| gutter | 单侧 `stable` | 对话区 `stable` |

Linux 与 Windows 共享常驻策略，不依赖桌面环境是否启用 overlay。平台标记缺失时也保留常驻条。

## 4. Profer 落地位置

| 位置 | 作用 |
| --- | --- |
| `index.html` | 首帧前写入 `<html data-platform="darwin|win32|linux">`，避免先闪一帧默认样式 |
| `styles/globals.css` §全局滚动条 | 平台 token（含 `--scrollbar-thumb-*`）+ 全局伪元素规则；`::-webkit-scrollbar:horizontal` 强制 `height: 0` |
| `styles/globals.css` §对话区 | 仅隐藏与进度条同级的 `.conversation-viewport` 原生条，补回槽宽，不影响嵌套列表 |
| `styles/globals.css` §侧栏 | **只留槽位与留白**（紧凑宽度、`margin-right: -8px` 伸进侧栏 10px 留白），不写颜色、不写 `:hover` |
| `components/ai-elements/scroll-minimap.tsx` | 进度条读取视口的 `data-scrolling`；滑块全宽支持指针捕获，轨道空白处点击跳转 |
| `components/ai-elements/scroll-region.tsx` | `<ScrollRegion>`：普通滚动容器的唯一入口，负责 `profer-scroll-region` 类 + `attachScrollbarReveal` |
| `components/ai-elements/scrollbar-reveal.ts` | reveal 本体：wheel / 触摸 / 翻页键 / 右边缘 12px 热区，停手 1.25s 淡出 |
| `components/ai-elements/conversation.tsx` | `.conversation-viewport` 标记实际滚动节点，槽宽由全局 CSS 负责 |
| `DiffView.tsx`、`pierre-styles.ts` | 文件和工具结果的 Shadow DOM 共用 `PIERRE_SCROLLBAR_CSS`，只隐藏横条，保留横滚 |
| `src/main/lib/browser-controller.ts` | 受管网页注入的滚动条：主进程按 `process.platform` 分 6px / 12px（网页里没有 token，用固定灰） |

新增滚动容器时：**只加 `overflow`，不要写 `::-webkit-scrollbar` 宽度，也不要自己写显隐/颜色**。
需要按需显隐就用 `<ScrollRegion>`；密集区域统一走 `--scrollbar-size-compact`。

## 5. 验收清单

macOS：

- [ ] 对话区不滚动时看不到条，滚轮一动就出现
- [ ] 鼠标移到右边缘 12px 热区（不滚动）时滚动条出现，移开即收回；鼠标在对话区中间不会点亮条
- [ ] 有 minimap 时，鼠标到最右侧（15px 热区）进度条出现，可直接拖；无滚动时移开即淡出，滚动后保留约 1.25s
- [ ] 侧栏平时无条；滚动时出现，停手约 1.25s 淡出，鼠标停在列表里不会常亮
- [ ] 侧栏与对话区、对话区进度条是同一个灰色；不存在「一处深一处浅」
- [ ] 侧栏和对话区滚动条不压住文字/按钮
- [ ] 任何界面都不出现横向滚动条（宽表格、代码块、日历、设置页、Office 预览均检查），同时这些区域仍能横向滚动
- [ ] 明暗主题、每个皮肤下 thumb 颜色都跟 `--scrollbar-thumb-*` 走

Windows 和 Linux 分别检查：

- [ ] 侧栏与长对话打开后不滚动也能看到竖条，并行对话无 minimap 时保留原生条
- [ ] 主内容滑块可拖宽度 12px，视觉 6px；按住透明边缘拖出热区再松开，不残留拖动状态
- [ ] 切换原生条与进度条时正文不重新换行，内嵌滚动区保留自己的竖条
- [ ] 文件预览和 Read、Edit、Write 的宽代码可横滚，不出现横条
- [ ] 悬停条本体时变粗、变深
- [ ] 侧栏、主内容、对话区进度条是同一个灰；不存在一处深一处浅
- [ ] 任何界面都不出现横向滚动条；高 DPI / 窄窗口下也不出现
- [ ] 列表从"不满"变"可滚"时内容不左右跳
- [ ] 高 DPI（150% / 200%）下条不糊、不压字

## 6. 已知局限

1. macOS「始终显示滚动条」系统设置读不到，自绘条仍按需显隐。
2. `::-webkit-scrollbar` 无法做 hover 淡入动画（无 transition），只能力切颜色。
3. `viewer.html`（独立文件预览）保持系统滚动条，由 `color-scheme` 控制明暗。
