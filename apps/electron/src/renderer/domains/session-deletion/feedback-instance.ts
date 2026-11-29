import { toast } from 'sonner'
import { SessionDeletionFeedback, type DeletionToast } from './deletion-feedback'

/**
 * 每个渲染窗口一个实例：提示是窗口级 UI，状态记录跟随本窗口的事件流。
 * 回执（左栏删除）与状态帧（全局监听）必须写进同一份记录，否则乱序无法合并。
 */
export const sessionDeletionFeedback = new SessionDeletionFeedback(toast as unknown as DeletionToast)
