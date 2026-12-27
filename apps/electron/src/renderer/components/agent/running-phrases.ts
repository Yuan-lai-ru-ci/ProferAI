/**
 * Agent 运行态轮换文案库。
 *
 * 对标 Claude Code 的 spinnerVerbs 体验，保持 Profer 的纸面书卷气与克制冷幽默：
 * 短句（4–7 字）、不抢视线、无油腻梗、无恐慌词。
 */

export const DEFAULT_RUNNING_PHRASE = '推演中…'
export const RUNNING_PHRASE_INTERVAL_MS = 4800

export const AGENT_RUNNING_PHRASES: readonly string[] = [
  // 思考推演
  '推演中…',
  '梳理脉络中…',
  '权衡取舍中…',
  '理清头绪中…',
  '串联线索中…',
  '推敲细节中…',
  '构思结构中…',
  '盘算下一步…',
  '统筹全局中…',
  '琢磨一下…',
  // 翻阅排查
  '翻阅卷宗中…',
  '抽丝剥茧中…',
  '顺藤摸瓜中…',
  '逐行核对中…',
  '查验现场中…',
  '比对差异中…',
  '定位症结中…',
  '潜心检索中…',
  '寻根溯源中…',
  '清点线索中…',
  // 手作打磨
  '穿针引线中…',
  '精雕细琢中…',
  '排版校样中…',
  '校准齿轮中…',
  '编织逻辑中…',
  '拼装部件中…',
  '研磨墨水中…',
  '修枝剪叶中…',
  '打磨边角中…',
  '对齐拼图中…',
  // 轻巧彩蛋
  '泡杯茶慢慢推…',
  '把线头理顺中…',
  '拿放大镜端详…',
  '往深水区探探…',
  '草稿纸演算中…',
  '替你多盯一眼…',
  '再核一遍账…',
  '静待水落石出…',
  '顺手扫清障碍…',
  '稳稳推进中…',
]

/** 根据起点时间戳生成稳定的初始文案，避免 SSR 闪烁且让不同轮次起手不重样。 */
export function pickInitialRunningPhrase(
  startedAt?: number,
  phrases: readonly string[] = AGENT_RUNNING_PHRASES,
): string {
  if (phrases.length === 0) return DEFAULT_RUNNING_PHRASE
  if (startedAt === undefined || !Number.isFinite(startedAt)) return phrases[0]!
  const index = Math.abs(Math.floor(startedAt / 1000)) % phrases.length
  return phrases[index]!
}

/**
 * 洗牌袋轮换器：一轮内不重复，跨轮边界也不与上一条撞词。
 */
export function createRunningPhrasePicker(
  phrases: readonly string[] = AGENT_RUNNING_PHRASES,
  initialPhrase?: string,
  rng: () => number = Math.random,
): () => string {
  let bag: string[] = []
  let last = initialPhrase

  const refill = (): void => {
    bag = [...phrases]
    for (let i = bag.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1))
      const tmp = bag[i]!
      bag[i] = bag[j]!
      bag[j] = tmp
    }
    // 跨轮防连撞：若洗牌后即将弹出的最后一项等于上一条，则与队首交换。
    if (bag.length > 1 && last !== undefined && bag[bag.length - 1] === last) {
      const tmp = bag[bag.length - 1]!
      bag[bag.length - 1] = bag[0]!
      bag[0] = tmp
    }
  }

  return () => {
    if (phrases.length === 0) return DEFAULT_RUNNING_PHRASE
    if (phrases.length === 1) return phrases[0]!
    if (bag.length === 0) refill()
    const next = bag.pop()!
    last = next
    return next
  }
}
