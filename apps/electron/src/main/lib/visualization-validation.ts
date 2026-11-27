/**
 * 可视化内容校验 —— 实现已下沉到 `@profer/session-store`，桌面与 Core 共用。
 * 保留本模块路径供既有调用点与测试使用。
 */
export {
  plainObject,
  strictKeys,
  boundedText,
  optionalText,
  validateObjects,
  validateChart,
  validateViewState,
  validateFragment,
  validateHtml,
} from '@profer/session-store/visualization-validation'
