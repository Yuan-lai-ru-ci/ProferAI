/**
 * 工作区级 Profer 私有路径的识别规则。
 *
 * 实现已收口到 `@profer/session-store/shadow-git`：桌面旧链与 Core 必须用同一份规则，
 * 否则按配置根整根排除会让 managed 工作区的 shadow 永远采不到文件。
 */
export { workspaceShadowExclusions } from '@profer/session-store'