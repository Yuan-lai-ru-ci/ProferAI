/**
 * profer session outline — turn 级地图。每 turn 一行的结构概览，
 * 让 Agent 先看地图再决定读哪段，避免全量读正文。
 */
import { register } from '../registry'
import { resolveSession } from '../sessions'
import { cliStyle, emitJson, emitText, errorLine, info, shouldColor, EXIT_OK, EXIT_ERROR, UsageError } from '../output'
import { readSessionMessages } from '@profer/session-core/node'
import { groupIntoTurns, toTranscript, outline, formatOutlineLine, selectTurns } from '@profer/session-core'
import { numFlag } from '../args'

register({
  namespace: 'session',
  name: 'outline',
  summary: 'turn 级地图：每 turn 一行（角色 / 预览 / 工具概览 / 估算 tokens）',
  usage: 'session outline <id|path> [--offset K] [--limit N] [--json]',
  run: (ctx) => {
    const target = ctx.args.positionals[0]
    if (!target) throw new UsageError('缺少会话 id 或路径')
    const resolved = resolveSession(target, ctx.pathOpts)
    if (!resolved) {
      errorLine(`找不到会话: ${target}`)
      return EXIT_ERROR
    }

    let turns = toTranscript(groupIntoTurns(readSessionMessages(resolved.filePath)))
    const offset = numFlag(ctx.args.flags, 'offset')
    const limit = numFlag(ctx.args.flags, 'limit')
    if (offset !== undefined || limit !== undefined) {
      turns = selectTurns(turns, { offset, limit })
    }
    const entries = outline(turns)

    if (ctx.json) {
      emitJson(entries)
      return EXIT_OK
    }
    if (!entries.length) {
      info('（会话为空）')
      return EXIT_OK
    }
    for (const e of entries) {
      if (!shouldColor(process.stdout)) {
        emitText(formatOutlineLine(e))
        continue
      }
      const roleLabel = e.role === 'user' ? cliStyle.magenta('用户') : e.role === 'assistant' ? cliStyle.accent('助手') : cliStyle.yellow('系统')
      const preview = e.preview ? ` ${cliStyle.gray('·')} ${e.preview.replace(/\s+/g, ' ').slice(0, 80)}` : ''
      const tools = e.tools ? ` ${cliStyle.gray('·')} ${cliStyle.cyan(`[${e.tools}]`)}` : ''
      emitText(`${cliStyle.cyan(`#${e.index}`)} ${roleLabel}${preview}${tools} ${cliStyle.dim(`(~${e.tokens}t)`)}`)
    }
    return EXIT_OK
  },
})
