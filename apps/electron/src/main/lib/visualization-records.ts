/**
 * 会话内可视化记录存储 —— 实现已下沉到 `@profer/session-store`，桌面与 Core 共用。
 * 保留本模块路径供既有调用点与测试使用。
 */
export {
  presentVisualization,
  listVisualizations,
  readVisualization,
  readVisualizationViewState,
  saveVisualizationViewState,
} from '@profer/session-store/visualization-records'
