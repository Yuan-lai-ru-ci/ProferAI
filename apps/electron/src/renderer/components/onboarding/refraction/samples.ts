export const samples = [
  {
    value: 'notes', label: '会议', icon: 'notes', title: '会议记录',
    prompt: '列出待办、负责人和截止日期。', result: '会议待办',
    lines: ['林岚：首批样品我来确认，周三给结果。', '李可：那我周四更新产品文案。', '陈远：好，周五我来发布新版页面。'],
  },
  {
    value: 'email', label: '邮件', icon: 'mail', title: '寄样备忘',
    prompt: '给客户写封邮件，委婉说明要晚两天。', result: '样品寄送时间调整',
    lines: ['陈先生的样品还差最后一轮质检。', '原定周三寄出，得改到周五。', '寄出后第一时间把运单号发给他。'],
  },
  {
    value: 'weekly', label: '周报', icon: 'chart', title: '工作手账',
    prompt: '按进度整理，写一份简短的产品周报。', result: '产品周报',
    lines: ['周二，首批样品通过验收。', '周四，新版页面开始联调，还在进行。', '下周打算收集首轮试用反馈。'],
  },
  {
    value: 'reminder', label: '提醒', icon: 'bell', title: '日程便签',
    prompt: '每周五下午四点，提醒我写周报。', result: '每周提醒',
    lines: [],
  },
] as const

export type Sample = typeof samples[number]
export type Topic = Sample['value']

/** 原文、交付示例和带入的草稿共用一份材料，不添加后台指令。 */
export function sampleInstruction({ title, prompt, lines }: Sample): string {
  return lines.length ? `${prompt}\n\n${title}：\n${lines.join('\n')}` : prompt
}
