/**
 * profer session list — 列出会话索引（便宜，不读 JSONL 正文）。
 */
import { register } from '../registry'
import { connectLocalCore } from '../local-core'
import type { PathOptions } from '../paths'
import { listSessions } from '../sessions'
import { cliStyle, emitJson, emitText, info, EXIT_OK } from '../output'
import { boolFlag, numFlag, strFlag } from '../args'

interface MetaLike {
  id: string
  title?: string
  updatedAt?: number
  workspaceId?: string
  modelId?: string
  archived?: boolean
}

async function listCoreSessions(pathOpts: PathOptions): Promise<MetaLike[]> {
  const core = await connectLocalCore(pathOpts)
  const result = await core.json<{ sessions?: MetaLike[] } | null>('/sessions')
  if (!Array.isArray(result?.sessions)) throw new Error('本机 Core 会话响应无效')
  return result.sessions.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
}

register({
  namespace: 'session',
  name: 'list',
  summary: '列出会话（id / 标题 / 更新时间 / 工作区），按更新时间降序',
  usage: 'session list [--core] [--limit N] [--workspace W] [--json]',
  run: async (ctx) => {
    const limit = numFlag(ctx.args.flags, 'limit')
    const workspace = strFlag(ctx.args.flags, 'workspace')
    let sessions = boolFlag(ctx.args.flags, 'core') ? await listCoreSessions(ctx.pathOpts) : listSessions(ctx.pathOpts)
    if (workspace) sessions = sessions.filter((s) => s.workspaceId === workspace)
    if (limit && limit > 0) sessions = sessions.slice(0, limit)

    if (ctx.json) {
      emitJson(sessions.map((s) => ({
        id: s.id,
        title: s.title ?? '',
        updatedAt: s.updatedAt,
        workspaceId: s.workspaceId,
        modelId: s.modelId,
        archived: !!s.archived,
      })))
      return EXIT_OK
    }

    if (sessions.length === 0) {
      info('（没有会话）运行 profer 启动交互终端并新建会话')
      return EXIT_OK
    }
    for (const s of sessions) {
      const when = s.updatedAt ? new Date(s.updatedAt).toISOString().slice(0, 16).replace('T', ' ') : '—'
      const title = (s.title ?? '').replace(/\s+/g, ' ').slice(0, 50) || '(无标题)'
      const tag = s.archived ? cliStyle.yellow(' [归档]') : ''
      emitText(`${cliStyle.cyan(s.id)}  ${cliStyle.dim(when)}  ${cliStyle.bold(title)}${tag}`)
    }
    return EXIT_OK
  },
})
