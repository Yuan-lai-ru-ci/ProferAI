/**
 * 会话内可视化工具契约（桌面与 Core 共用）。
 *
 * 常驻注入的工具描述只保留「参数与硬性校验」；形式选择、片段编写规范、宿主 token/语义类、
 * 自检清单都在 `present-visualization` Skill 正文里，只在触发时随 skill_routing 注入。
 */
export const PRESENT_VISUALIZATION_DESCRIPTION = `Present a chart or interactive explanation. Chart: pass chart, not filePath; reviewed finite data only, no fabricated values/ECharts options/JS/styling. bar/line/pie/scatter, max 200 rows/8 series; pie needs nameKey/valueKey and matching series dataKey, scatter numeric xKey; vertical layout = horizontal bars. Fragment: filePath + format:'fragment', #widget root; non-ASCII requires full HTML with UTF-8 meta; ASCII may be bare. Inline CSS/JS, data: images, natural-height flow only; no event-handler attributes, external resources/CDN/links/forms/network. Formulas: \\(...\\) inline, \\[...\\] display; $...$ is not rendered. State: window.proferVisualization.setState(plain JSON <=16 KiB), restore on stateUpdated; selectObject(id) and data-profer-object-id must use declared objects. Updates require BOTH visualizationId/baseRevision; failure preserves old version. No publishing in plan mode. Read present-visualization Skill before authoring; no markdown tables/mermaid/ASCII substitutes.`

export const INSPECT_VISUALIZATION_DESCRIPTION =
  'Read a saved visualization revision, source HTML and object list in the current session. This checks content; it does not claim visual or interaction verification.'
