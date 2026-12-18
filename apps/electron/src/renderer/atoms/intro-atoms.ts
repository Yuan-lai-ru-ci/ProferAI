import { atom } from 'jotai'

/** 设置里的首次引导重播：从字标卡到欢迎页，退出时复位，不修改 onboardingCompleted。 */
export const replayIntroOpenAtom = atom(false)
