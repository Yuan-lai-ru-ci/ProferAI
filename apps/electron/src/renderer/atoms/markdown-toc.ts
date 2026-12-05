import { atom } from 'jotai'

/**
 * Markdown 预览目录（TOC）侧栏是否展开：仅本次运行记忆，重启后回到默认的折叠态。
 *
 * 默认折叠：打开 md 文件时正文先占满宽度，目录按需从右侧展开。
 */
export const markdownTocOpenAtom = atom<boolean>(false)
