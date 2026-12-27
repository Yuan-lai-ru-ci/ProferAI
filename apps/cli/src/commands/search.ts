/**
 * profer session search — 在会话内子串搜索，返回命中 turn 的下标与片段。
 * Agent 据此再用 export --turns 取命中邻域，避免全量读。
 */
import { register } from '../registry'
import { resolveSession } from '../sessions'
import { cliStyle, emitJson, emitText, errorLine, info, shouldColor, EXIT_OK, EXIT_ERROR, UsageError } from '../output'
import { readSessionMessages } from '@profer/session-core/node'
import { groupIntoTurns, toTranscript, searchTurns } from '@profer/session-core'
import { numFlag, boolFlag } from '../args'

register({
  namespace: 'session',
  name: 'search',
  summary: '在会话内搜索关键词，返回命中 turn 下标 + 片段',
  usage: 'session search <query> <id|path> [--context N] [--limit N] [--case-sensitive] [--json]',
  run: (ctx) => {
    const [query, target] = ctx.args.positionals
    if (!query) throw new UsageError('缺少搜索词')
    if (!target) throw new UsageError('缺少会话 id 或路径')
    const resolved = resolveSession(target, ctx.pathOpts)
    if (!resolved) {
      errorLine(`找不到会话: ${target}`)
      return EXIT_ERROR
    }

    const turns = toTranscript(groupIntoTurns(readSessionMessages(resolved.filePath)))
    const caseSensitive = boolFlag(ctx.args.flags, 'case-sensitive')
    const hits = searchTurns(turns, query, {
      context: numFlag(ctx.args.flags, 'context'),
      limit: numFlag(ctx.args.flags, 'limit'),
      caseSensitive,
    })

    if (ctx.json) {
      emitJson(hits)
      return EXIT_OK
    }
    if (hits.length === 0) {
      info(`未命中: "${query}"`)
      return EXIT_OK
    }
    const highlight = (snippet: string) => {
      if (!shouldColor(process.stdout) || !query) return snippet
      const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      return snippet.replace(new RegExp(escaped, caseSensitive ? 'g' : 'gi'), match => cliStyle.bold(cliStyle.yellow(match)))
    }
    for (const h of hits) {
      const roleStyled = h.role === 'user' ? cliStyle.magenta(`[${h.role}]`) : cliStyle.accent(`[${h.role}]`)
      emitText(`${cliStyle.cyan(`#${h.index}`)} ${roleStyled} ${cliStyle.dim(`(${h.matchCount}处)`)} ${highlight(h.snippet)}`)
    }
    return EXIT_OK
  },
})
