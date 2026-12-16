/**
 * 任务/日程 SQLite 数据层。
 *
 * Todo 和日程是独立表；分组按 Todo / 日程隔离，标签与提醒在同一 planning.db 内通过关系表连接。
 */

import { randomUUID } from 'node:crypto'
import { assertTodoExecutionInput, PLANNING_CONFLICT_ERROR } from '@profer/shared'
import type {
  ActivePlanningReminder,
  CalendarEvent,
  CalendarEventListQuery,
  CreateCalendarEventInput,
  CreatePlanningGroupInput,
  CreatePlanningReminderRequest,
  CreatePlanningTagInput,
  CreateTodoInput,
  PlanningGroup,
  PlanningGroupScope,
  PlanningReminder,
  PlanningReminderOrigin,
  PlanningReminderTargetType,
  PlanningTag,
  Todo,
  TodoArrangement,
  CalendarTodoPlan,
  TodoExecution,
  TodoExecutionInput,
  TodoExecutionTarget,
  TodoExecutionResult,
  TodoListQuery,
  TodoSessionLink,
  UpdateCalendarEventInput,
  UpdatePlanningGroupInput,
  UpdatePlanningTagInput,
  UpdateTodoInput,
} from '@profer/shared'


export interface PlanningSqliteStatement {
  all(params?: Record<string, unknown>): unknown[]
  get(params?: Record<string, unknown>): unknown
  run(params?: Record<string, unknown>): unknown
}
export interface PlanningSqliteDatabase { exec(sql: string): void; prepare(sql: string): PlanningSqliteStatement; close(): void }

type TodoRow = {
  last_execution_session_id?: string | null
  arrangement?: string | null
  last_execution?: string | null
  id: string; title: string; notes: string | null; status: 'open' | 'completed'; priority: 'low' | 'medium' | 'high'
  due_at: number | null; group_id: string | null; workspace_id: string | null
  created_at: number; updated_at: number; completed_at: number | null
}
type CalendarEventRow = {
  id: string; title: string; notes: string | null; start_at: number; end_at: number | null; all_day: number
  calendar_group_id: string | null; workspace_id: string | null; todo_id: string | null; auto_execute_todo?: number; auto_execute_automation_id?: string | null
  created_at: number; updated_at: number
}
type GroupRow = { id: string; name: string; color: string | null; sort_order: number; created_at: number; updated_at: number }
type TagRow = { id: string; name: string; color: string | null; created_at: number; updated_at: number }
type ReminderRow = {
  id: string; target_type: PlanningReminderTargetType; target_id: string; trigger_at: number; snoozed_until: number | null
  status: 'pending' | 'acknowledged' | 'completed'; origin: PlanningReminderOrigin; acknowledged_at: number | null; last_notified_at: number | null; created_at: number; updated_at: number
}
type TodoSessionLinkRow = { todo_id: string; session_id: string; first_touched_at: number; last_touched_at: number }

export function createPlanningStore(options: {
  onTodoExecutionClosed?: (id: string) => void
  resolveTodoExecutionTarget?: (todo: Todo, requested?: TodoExecutionTarget) => TodoExecutionTarget
  onTodoExecutionChanged?: () => void
  onCalendarEventDeleted?: (event: CalendarEvent) => void
  databasePath: () => string
  openDatabase: (path: string) => PlanningSqliteDatabase
}) {
  let database: PlanningSqliteDatabase | null = null

  /**
   * 关闭并释放数据库句柄。
   *
   * 迁移导入会整体替换 planning.db；如果不先关句柄，旧连接会继续指向被替换的 inode，
   * 之后写入会落在已删除的文件上。
   */
  function closePlanningDatabase(): void {
    if (!database) return
    try {
      database.close()
    } catch {
      // 已经关闭或处于不可用状态时忽略
    }
    database = null
  }

  /** 替换数据库文件后重新打开（建表与 PRAGMA 会重新执行）。 */
  function reloadPlanningDatabase(): void {
    closePlanningDatabase()
    getDatabase()
  }

  let executionChanged = false
  function withPlanningTransaction<T>(work: () => T): T {
    const db = getDatabase()
    db.exec('BEGIN IMMEDIATE')
    executionChanged = false
    let result: T
    try {
      result = work()
      db.exec('COMMIT')
    } catch (error) {
      try { db.exec('ROLLBACK') } catch { /* 事务已由 SQLite 回滚时无需重复处理。 */ }
      throw error
    }
    if (executionChanged) options.onTodoExecutionChanged?.()
    return result
  }

  function getDatabase(): PlanningSqliteDatabase {
    if (database) return database
    const db = options.openDatabase(options.databasePath())
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS planning_groups (
        id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK(length(name) BETWEEN 1 AND 100), color TEXT,
        sort_order INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS calendar_groups (
        id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK(length(name) BETWEEN 1 AND 100), color TEXT,
        sort_order INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tags (
        id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK(length(name) BETWEEN 1 AND 100), color TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS todos (
        id TEXT PRIMARY KEY, title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 500), notes TEXT,
        status TEXT NOT NULL CHECK(status IN ('open', 'completed')), priority TEXT NOT NULL CHECK(priority IN ('low', 'medium', 'high')),
        due_at INTEGER, group_id TEXT REFERENCES planning_groups(id) ON DELETE SET NULL, workspace_id TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER, arrangement TEXT, last_execution TEXT
      );
      CREATE TABLE IF NOT EXISTS calendar_events (
        id TEXT PRIMARY KEY, title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 500), notes TEXT, start_at INTEGER NOT NULL, end_at INTEGER,
        all_day INTEGER NOT NULL DEFAULT 0 CHECK(all_day IN (0, 1)), calendar_group_id TEXT REFERENCES calendar_groups(id) ON DELETE SET NULL,
        workspace_id TEXT, todo_id TEXT REFERENCES todos(id) ON DELETE SET NULL, auto_execute_todo INTEGER NOT NULL DEFAULT 0 CHECK(auto_execute_todo IN (0, 1)), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        CHECK(end_at IS NULL OR end_at >= start_at)
      );
      CREATE TABLE IF NOT EXISTS todo_tags (
        todo_id TEXT NOT NULL REFERENCES todos(id) ON DELETE CASCADE, tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
        PRIMARY KEY(todo_id, tag_id)
      );
      CREATE TABLE IF NOT EXISTS calendar_event_tags (
        calendar_event_id TEXT NOT NULL REFERENCES calendar_events(id) ON DELETE CASCADE, tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
        PRIMARY KEY(calendar_event_id, tag_id)
      );
      CREATE TABLE IF NOT EXISTS planning_reminders (
        id TEXT PRIMARY KEY, target_type TEXT NOT NULL CHECK(target_type IN ('todo', 'calendar_event')), target_id TEXT NOT NULL,
        trigger_at INTEGER NOT NULL, snoozed_until INTEGER, status TEXT NOT NULL CHECK(status IN ('pending', 'acknowledged', 'completed')),
        origin TEXT NOT NULL DEFAULT 'manual' CHECK(origin IN ('manual', 'todo_due_at')),
        acknowledged_at INTEGER, last_notified_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS todo_executions (
        id TEXT PRIMARY KEY, todo_id TEXT NOT NULL UNIQUE REFERENCES todos(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL, start_at INTEGER NOT NULL, event_id TEXT, target TEXT NOT NULL,
        status TEXT NOT NULL, session_id TEXT, run_id TEXT, error TEXT, finished_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS todo_executions_due_idx ON todo_executions(status, start_at);
      CREATE TABLE IF NOT EXISTS todo_session_links (
        todo_id TEXT NOT NULL REFERENCES todos(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL,
        first_touched_at INTEGER NOT NULL,
        last_touched_at INTEGER NOT NULL,
        PRIMARY KEY(todo_id, session_id)
      );
    `)
    db.exec(`
      CREATE INDEX IF NOT EXISTS todos_status_due_at_idx ON todos(status, due_at);
      CREATE INDEX IF NOT EXISTS todos_group_id_idx ON todos(group_id);
      CREATE INDEX IF NOT EXISTS calendar_events_start_at_idx ON calendar_events(start_at);
      CREATE INDEX IF NOT EXISTS calendar_events_calendar_group_id_idx ON calendar_events(calendar_group_id);
      CREATE INDEX IF NOT EXISTS calendar_events_todo_id_idx ON calendar_events(todo_id);
      CREATE INDEX IF NOT EXISTS planning_reminders_due_idx ON planning_reminders(status, snoozed_until, trigger_at);
      CREATE INDEX IF NOT EXISTS planning_reminders_target_idx ON planning_reminders(target_type, target_id);
      CREATE INDEX IF NOT EXISTS todo_session_links_recent_idx ON todo_session_links(todo_id, last_touched_at DESC);
    `)
    const columns = db.prepare('PRAGMA table_info(todos)').all() as { name: string }[]
    if (!columns.some(column => column.name === 'last_execution_session_id')) {
      db.exec('ALTER TABLE todos ADD COLUMN last_execution_session_id TEXT')
    }
    if (!columns.some(column => column.name === 'arrangement')) db.exec('ALTER TABLE todos ADD COLUMN arrangement TEXT')
    if (!columns.some(column => column.name === 'last_execution')) db.exec('ALTER TABLE todos ADD COLUMN last_execution TEXT')
    const executionColumns = db.prepare('PRAGMA table_info(todo_executions)').all() as { name: string }[]
    if (!executionColumns.some(column => column.name === 'summary')) db.exec('ALTER TABLE todo_executions ADD COLUMN summary TEXT')
    if (!executionColumns.some(column => column.name === 'waiting')) db.exec('ALTER TABLE todo_executions ADD COLUMN waiting INTEGER NOT NULL DEFAULT 0')
    const eventColumns = db.prepare('PRAGMA table_info(calendar_events)').all() as { name: string }[]
    if (!eventColumns.some(column => column.name === 'auto_execute_todo')) db.exec('ALTER TABLE calendar_events ADD COLUMN auto_execute_todo INTEGER NOT NULL DEFAULT 0')
    if (!eventColumns.some(column => column.name === 'auto_execute_automation_id')) db.exec('ALTER TABLE calendar_events ADD COLUMN auto_execute_automation_id TEXT')
    database = db
    return db
  }

  function assertText(value: string, field: string, max: number): string {
    const text = value.trim()
    if (!text || text.length > max) throw new Error(`${field}不能为空且不能超过 ${max} 字`)
    return text
  }
  function assertTitle(value: string, type: string): string { return assertText(value, `${type} 标题`, 500) }
  function assertTimestamp(value: number | undefined, field: string): void {
    if (value !== undefined && (!Number.isFinite(value) || value <= 0)) throw new Error(`${field} 必须是有效时间戳`)
  }
  function normalizeLimit(limit: number | undefined): number | undefined {
    if (limit === undefined) return undefined
    if (!Number.isInteger(limit) || limit < 1) throw new Error('limit 必须是正整数')
    return Math.min(limit, 500)
  }
  function groupTable(scope: PlanningGroupScope): 'planning_groups' | 'calendar_groups' {
    return scope === 'todo' ? 'planning_groups' : 'calendar_groups'
  }
  function groupFromRow(row: GroupRow, scope: PlanningGroupScope): PlanningGroup {
    return { id: row.id, scope, name: row.name, color: row.color ?? undefined, sortOrder: row.sort_order, createdAt: row.created_at, updatedAt: row.updated_at }
  }
  function tagFromRow(row: TagRow): PlanningTag {
    return { id: row.id, name: row.name, color: row.color ?? undefined, createdAt: row.created_at, updatedAt: row.updated_at }
  }
  function reminderFromRow(row: ReminderRow): PlanningReminder {
    return { id: row.id, targetType: row.target_type, targetId: row.target_id, triggerAt: row.trigger_at, snoozedUntil: row.snoozed_until ?? undefined, status: row.status, origin: row.origin ?? 'manual', acknowledgedAt: row.acknowledged_at ?? undefined, lastNotifiedAt: row.last_notified_at ?? undefined, createdAt: row.created_at, updatedAt: row.updated_at }
  }
  function getPlanningGroup(id: string | null, scope: PlanningGroupScope): PlanningGroup | undefined {
    if (!id) return undefined
    const row = getDatabase().prepare(`SELECT * FROM ${groupTable(scope)} WHERE id = :id`).get({ id }) as GroupRow | undefined
    return row ? groupFromRow(row, scope) : undefined
  }
  function getTags(targetType: PlanningReminderTargetType, targetId: string): PlanningTag[] {
    const table = targetType === 'todo' ? 'todo_tags' : 'calendar_event_tags'
    const idColumn = targetType === 'todo' ? 'todo_id' : 'calendar_event_id'
    const rows = getDatabase().prepare(`SELECT tags.* FROM tags JOIN ${table} ON tags.id = ${table}.tag_id WHERE ${table}.${idColumn} = :id ORDER BY tags.name COLLATE NOCASE`).all({ id: targetId }) as TagRow[]
    return rows.map(tagFromRow)
  }
  function getReminders(targetType: PlanningReminderTargetType, targetId: string): PlanningReminder[] {
    const rows = getDatabase().prepare(`SELECT * FROM planning_reminders WHERE target_type = :targetType AND target_id = :targetId ORDER BY COALESCE(snoozed_until, trigger_at)`).all({ targetType, targetId }) as ReminderRow[]
    return rows.map(reminderFromRow)
  }
  function getTodoSessionLinks(todoId: string): TodoSessionLink[] {
    const rows = getDatabase().prepare('SELECT * FROM todo_session_links WHERE todo_id = :todoId ORDER BY last_touched_at DESC').all({ todoId }) as TodoSessionLinkRow[]
    return rows.map((row) => ({ sessionId: row.session_id, firstTouchedAt: row.first_touched_at, lastTouchedAt: row.last_touched_at }))
  }

  function inClause(ids: string[], prefix: string): { placeholders: string; params: Record<string, string> } {
    const params: Record<string, string> = {}
    const placeholders = ids.map((id, index) => {
      const key = `${prefix}${index}`
      params[key] = id
      return `:${key}`
    }).join(', ')
    return { placeholders, params }
  }

  function groupsById(ids: Array<string | null>, scope: PlanningGroupScope): Map<string, PlanningGroup> {
    const unique = [...new Set(ids.filter((id): id is string => !!id))]
    if (unique.length === 0) return new Map()
    const { placeholders, params } = inClause(unique, 'groupId')
    const rows = getDatabase().prepare(`SELECT * FROM ${groupTable(scope)} WHERE id IN (${placeholders})`).all(params) as GroupRow[]
    return new Map(rows.map((row) => [row.id, groupFromRow(row, scope)]))
  }

  function tagsByTarget(targetType: PlanningReminderTargetType, targetIds: string[]): Map<string, PlanningTag[]> {
    if (targetIds.length === 0) return new Map()
    const table = targetType === 'todo' ? 'todo_tags' : 'calendar_event_tags'
    const idColumn = targetType === 'todo' ? 'todo_id' : 'calendar_event_id'
    const { placeholders, params } = inClause(targetIds, 'targetId')
    const rows = getDatabase().prepare(`SELECT ${table}.${idColumn} AS target_id, tags.* FROM tags JOIN ${table} ON tags.id = ${table}.tag_id WHERE ${table}.${idColumn} IN (${placeholders}) ORDER BY tags.name COLLATE NOCASE`).all(params) as Array<TagRow & { target_id: string }>
    const result = new Map<string, PlanningTag[]>()
    for (const row of rows) {
      const tags = result.get(row.target_id) ?? []
      tags.push(tagFromRow(row))
      result.set(row.target_id, tags)
    }
    return result
  }

  function remindersByTarget(targetType: PlanningReminderTargetType, targetIds: string[]): Map<string, PlanningReminder[]> {
    if (targetIds.length === 0) return new Map()
    const { placeholders, params } = inClause(targetIds, 'targetId')
    const rows = getDatabase().prepare(`SELECT * FROM planning_reminders WHERE target_type=:targetType AND target_id IN (${placeholders}) ORDER BY COALESCE(snoozed_until, trigger_at)`).all({ ...params, targetType }) as ReminderRow[]
    const result = new Map<string, PlanningReminder[]>()
    for (const row of rows) {
      const reminders = result.get(row.target_id) ?? []
      reminders.push(reminderFromRow(row))
      result.set(row.target_id, reminders)
    }
    return result
  }

  function todoSessionLinksByTodo(todoIds: string[]): Map<string, TodoSessionLink[]> {
    if (todoIds.length === 0) return new Map()
    const { placeholders, params } = inClause(todoIds, 'todoId')
    const rows = getDatabase().prepare(`SELECT * FROM todo_session_links WHERE todo_id IN (${placeholders}) ORDER BY last_touched_at DESC`).all(params) as TodoSessionLinkRow[]
    const result = new Map<string, TodoSessionLink[]>()
    for (const row of rows) {
      const links = result.get(row.todo_id) ?? []
      links.push({ sessionId: row.session_id, firstTouchedAt: row.first_touched_at, lastTouchedAt: row.last_touched_at })
      result.set(row.todo_id, links)
    }
    return result
  }

  function hydrateTodos(rows: TodoRow[]): Todo[] {
    const ids = rows.map((row) => row.id)
    const groups = groupsById(rows.map((row) => row.group_id), 'todo')
    const tags = tagsByTarget('todo', ids)
    const reminders = remindersByTarget('todo', ids)
    const links = todoSessionLinksByTodo(ids)
    const executions = executionsByTodo(ids)
    return rows.map((row) => ({
      id: row.id, title: row.title, notes: row.notes ?? undefined, status: row.status, priority: row.priority,
      dueAt: row.due_at ?? undefined, groupId: row.group_id ?? undefined, group: row.group_id ? groups.get(row.group_id) : undefined,
      tags: tags.get(row.id) ?? [], reminders: reminders.get(row.id) ?? [], lastExecutionSessionId: row.last_execution_session_id ?? undefined, execution: executions.get(row.id), arrangement: row.arrangement ? JSON.parse(row.arrangement) : undefined,
      lastExecution: row.last_execution ? JSON.parse(row.last_execution) : undefined, sessionLinks: links.get(row.id) ?? [],
      workspaceId: row.workspace_id ?? undefined, createdAt: row.created_at, updatedAt: row.updated_at, completedAt: row.completed_at ?? undefined,
    }))
  }

  function hydrateCalendarEvents(rows: CalendarEventRow[]): CalendarEvent[] {
    const ids = rows.map((row) => row.id)
    const groups = groupsById(rows.map((row) => row.calendar_group_id), 'calendar')
    const tags = tagsByTarget('calendar_event', ids)
    const reminders = remindersByTarget('calendar_event', ids)
    return rows.map((row) => ({
      id: row.id, title: row.title, notes: row.notes ?? undefined, startAt: row.start_at, endAt: row.end_at ?? undefined,
      allDay: row.all_day === 1, groupId: row.calendar_group_id ?? undefined, group: row.calendar_group_id ? groups.get(row.calendar_group_id) : undefined,
      tags: tags.get(row.id) ?? [], reminders: reminders.get(row.id) ?? [], workspaceId: row.workspace_id ?? undefined,
      todoId: row.todo_id ?? undefined, autoExecuteTodo: row.auto_execute_todo === 1, autoExecuteAutomationId: row.auto_execute_automation_id ?? undefined, createdAt: row.created_at, updatedAt: row.updated_at,
    }))
  }
  function todoFromRow(row: TodoRow): Todo {
    return { id: row.id, title: row.title, notes: row.notes ?? undefined, status: row.status, priority: row.priority, dueAt: row.due_at ?? undefined, groupId: row.group_id ?? undefined, group: getPlanningGroup(row.group_id, 'todo'), tags: getTags('todo', row.id), reminders: getReminders('todo', row.id), lastExecutionSessionId: row.last_execution_session_id ?? undefined, execution: executionsByTodo([row.id]).get(row.id), arrangement: row.arrangement ? JSON.parse(row.arrangement) : undefined, lastExecution: row.last_execution ? JSON.parse(row.last_execution) : undefined, sessionLinks: getTodoSessionLinks(row.id), workspaceId: row.workspace_id ?? undefined, createdAt: row.created_at, updatedAt: row.updated_at, completedAt: row.completed_at ?? undefined }
  }
  function calendarEventFromRow(row: CalendarEventRow): CalendarEvent {
    return { id: row.id, title: row.title, notes: row.notes ?? undefined, startAt: row.start_at, endAt: row.end_at ?? undefined, allDay: row.all_day === 1, groupId: row.calendar_group_id ?? undefined, group: getPlanningGroup(row.calendar_group_id, 'calendar'), tags: getTags('calendar_event', row.id), reminders: getReminders('calendar_event', row.id), workspaceId: row.workspace_id ?? undefined, todoId: row.todo_id ?? undefined, autoExecuteTodo: row.auto_execute_todo === 1, autoExecuteAutomationId: row.auto_execute_automation_id ?? undefined, createdAt: row.created_at, updatedAt: row.updated_at }
  }
  function assertTagIdsExist(tagIds: string[]): string[] {
    const unique = [...new Set(tagIds)]
    for (const tagId of unique) {
      if (!getDatabase().prepare('SELECT id FROM tags WHERE id = :id').get({ id: tagId })) throw new Error('标签不存在')
    }
    return unique
  }
  function replaceTags(targetType: PlanningReminderTargetType, targetId: string, tagIds: string[]): void {
    const unique = assertTagIdsExist(tagIds)
    const db = getDatabase()
    const table = targetType === 'todo' ? 'todo_tags' : 'calendar_event_tags'
    const idColumn = targetType === 'todo' ? 'todo_id' : 'calendar_event_id'
    db.prepare(`DELETE FROM ${table} WHERE ${idColumn} = :id`).run({ id: targetId })
    for (const tagId of unique) db.prepare(`INSERT INTO ${table} (${idColumn}, tag_id) VALUES (:id, :tagId)`).run({ id: targetId, tagId })
  }
  function assertReminderInputs(inputs: { triggerAt: number }[]): void {
    for (const input of inputs) assertTimestamp(input.triggerAt, 'triggerAt')
  }
  function createReminders(targetType: PlanningReminderTargetType, targetId: string, inputs: { triggerAt: number }[], origin: PlanningReminderOrigin = 'manual'): void {
    assertReminderInputs(inputs)
    for (const input of inputs) createPlanningReminderWithOrigin({ targetType, targetId, triggerAt: input.triggerAt }, origin)
  }

  /** 仅同步未推迟的自动 Todo 提醒；手动提醒与用户主动推迟的提醒绝不覆盖。 */
  function syncTodoDueAtReminder(todoId: string, dueAt: number | undefined, now: number): void {
    const db = getDatabase()
    const reminders = getReminders('todo', todoId)
    const defaults = reminders.filter((reminder) => reminder.origin === 'todo_due_at')
    if (dueAt === undefined) {
      db.prepare(`DELETE FROM planning_reminders WHERE target_type='todo' AND target_id=:todoId AND origin='todo_due_at' AND status='pending' AND snoozed_until IS NULL`).run({ todoId })
      return
    }
    const movable = defaults.find((reminder) => reminder.status === 'pending' && reminder.snoozedUntil === undefined)
    if (movable) {
      db.prepare(`UPDATE planning_reminders SET trigger_at=:triggerAt,last_notified_at=NULL,updated_at=:now WHERE id=:id AND status='pending'`).run({ id: movable.id, triggerAt: dueAt, now })
      return
    }
    // 推迟中的默认提醒和手动提醒优先；安排的开始提醒与截止提醒相互独立。
    if (reminders.some(reminder => reminder.status === 'pending' && reminder.id !== `todo-start:${todoId}`)) return
    createReminders('todo', todoId, [{ triggerAt: dueAt }], 'todo_due_at')
  }

  function setTodoRemindersCompleted(todoId: string, now: number): void {
    getDatabase().prepare(`UPDATE planning_reminders SET status = 'completed', updated_at = :now WHERE target_type = 'todo' AND target_id = :todoId AND status = 'pending'`).run({ todoId, now })
  }

  function listPlanningGroups(scope: PlanningGroupScope): PlanningGroup[] {
    const rows = getDatabase().prepare(`SELECT * FROM ${groupTable(scope)} ORDER BY sort_order, name COLLATE NOCASE`).all() as GroupRow[]
    return rows.map((row) => groupFromRow(row, scope))
  }
  function createPlanningGroup(input: CreatePlanningGroupInput): PlanningGroup {
    const now = Date.now(); const group: PlanningGroup = { id: randomUUID(), scope: input.scope, name: assertText(input.name, '分组名称', 100), color: input.color?.trim() || undefined, sortOrder: input.sortOrder ?? 0, createdAt: now, updatedAt: now }
    getDatabase().prepare(`INSERT INTO ${groupTable(group.scope)} (id, name, color, sort_order, created_at, updated_at) VALUES (:id, :name, :color, :sortOrder, :createdAt, :updatedAt)`).run({ id: group.id, name: group.name, color: group.color ?? null, sortOrder: group.sortOrder, createdAt: group.createdAt, updatedAt: group.updatedAt })
    return group
  }
  function updatePlanningGroup(input: UpdatePlanningGroupInput): PlanningGroup | undefined {
    const old = getPlanningGroup(input.id, input.scope); if (!old) return undefined
    const updated: PlanningGroup = { ...old, name: input.name === undefined ? old.name : assertText(input.name, '分组名称', 100), color: input.color === undefined ? old.color : input.color?.trim() || undefined, sortOrder: input.sortOrder ?? old.sortOrder, updatedAt: Math.max(Date.now(), old.updatedAt + 1) }
    getDatabase().prepare(`UPDATE ${groupTable(input.scope)} SET name=:name,color=:color,sort_order=:sortOrder,updated_at=:updatedAt WHERE id=:id`).run({ id: updated.id, name: updated.name, color: updated.color ?? null, sortOrder: updated.sortOrder, updatedAt: updated.updatedAt })
    return updated
  }
  function deletePlanningGroup(scope: PlanningGroupScope, id: string): boolean {
    const result = getDatabase().prepare(`DELETE FROM ${groupTable(scope)} WHERE id = :id`).run({ id }) as { changes?: number }
    return (result.changes ?? 0) > 0
  }
  function listPlanningTags(): PlanningTag[] {
    return (getDatabase().prepare('SELECT * FROM tags ORDER BY name COLLATE NOCASE').all() as TagRow[]).map(tagFromRow)
  }
  function createPlanningTag(input: CreatePlanningTagInput): PlanningTag {
    const now = Date.now(); const tag: PlanningTag = { id: randomUUID(), name: assertText(input.name, '标签名称', 100), color: input.color?.trim() || undefined, createdAt: now, updatedAt: now }
    getDatabase().prepare('INSERT INTO tags (id,name,color,created_at,updated_at) VALUES (:id,:name,:color,:createdAt,:updatedAt)').run({ id: tag.id, name: tag.name, color: tag.color ?? null, createdAt: tag.createdAt, updatedAt: tag.updatedAt })
    return tag
  }
  function updatePlanningTag(input: UpdatePlanningTagInput): PlanningTag | undefined {
    const row = getDatabase().prepare('SELECT * FROM tags WHERE id = :id').get({ id: input.id }) as TagRow | undefined; if (!row) return undefined
    const old = tagFromRow(row); const updated: PlanningTag = { ...old, name: input.name === undefined ? old.name : assertText(input.name, '标签名称', 100), color: input.color === undefined ? old.color : input.color?.trim() || undefined, updatedAt: Date.now() }
    getDatabase().prepare('UPDATE tags SET name=:name,color=:color,updated_at=:updatedAt WHERE id=:id').run({ id: updated.id, name: updated.name, color: updated.color ?? null, updatedAt: updated.updatedAt }); return updated
  }
  function deletePlanningTag(id: string): boolean {
    const result = getDatabase().prepare('DELETE FROM tags WHERE id = :id').run({ id }) as { changes?: number }; return (result.changes ?? 0) > 0
  }

  function listTodos(query: Omit<TodoListQuery, 'workspaceId'> & { workspaceId?: string | null } = {}): Todo[] {
    const where: string[] = []; const params: Record<string, unknown> = {}; const limit = normalizeLimit(query.limit)
    if (query.status) { where.push('status = :status'); params.status = query.status }
    if (query.dueBefore !== undefined) { where.push('due_at IS NOT NULL AND due_at <= :dueBefore'); params.dueBefore = query.dueBefore }
    if (query.workspaceId === null) where.push('workspace_id IS NULL')
    else if (query.workspaceId !== undefined) { where.push('workspace_id = :workspaceId'); params.workspaceId = query.workspaceId }
    if (limit) params.limit = limit
    const sql = `SELECT * FROM todos ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END, due_at IS NULL, due_at, updated_at DESC ${limit ? 'LIMIT :limit' : ''}`
    return hydrateTodos(getDatabase().prepare(sql).all(params) as TodoRow[])
  }
  function getTodo(id: string): Todo | undefined {
    const row = getDatabase().prepare('SELECT * FROM todos WHERE id = :id').get({ id }) as TodoRow | undefined; return row ? todoFromRow(row) : undefined
  }

  /** 将 Agent Session 与 Todo 去重关联；仅成功持久化的 Agent 写操作调用。 */
  function touchTodoSession(todoId: string, sessionId: string): void {
    if (!sessionId || !getTodo(todoId)) return
    const now = Date.now()
    getDatabase().prepare(`
      INSERT INTO todo_session_links (todo_id, session_id, first_touched_at, last_touched_at)
      VALUES (:todoId, :sessionId, :now, :now)
      ON CONFLICT(todo_id, session_id) DO UPDATE SET last_touched_at = excluded.last_touched_at
    `).run({ todoId, sessionId, now })
  }
  function createTodo(input: CreateTodoInput, stableId?: string): Todo {
    return withPlanningTransaction(() => insertTodo(input, stableId))
  }
  function insertTodo(input: CreateTodoInput, stableId?: string): Todo {
    // 宿主内部生命周期投影可提供稳定ID，工具输入本身不接受ID。
    if (stableId !== undefined) {
      if (!/^[a-zA-Z0-9_-]{1,160}$/.test(stableId)) throw new Error('内部Todo身份无效')
      const existing = getTodo(stableId)
      if (existing) {
        if (existing.workspaceId !== (input.workspaceId || undefined)) throw new Error('内部Todo工作区归属不匹配')
        return existing
      }
    }
    assertTimestamp(input.dueAt, 'dueAt')
    if (input.reminders) assertReminderInputs(input.reminders)
    if (input.tagIds) assertTagIdsExist(input.tagIds)
    const now = Date.now()
    const todo = {
      id: stableId ?? randomUUID(), title: assertTitle(input.title, 'Todo'), notes: input.notes?.trim() || undefined,
      status: 'open' as const, priority: input.priority ?? 'medium', dueAt: input.dueAt, groupId: input.groupId,
      workspaceId: input.workspaceId || undefined, createdAt: now, updatedAt: now,
    }
    if (todo.groupId && !getPlanningGroup(todo.groupId, 'todo')) throw new Error('Todo 分组不存在')
    getDatabase().prepare(`INSERT INTO todos (id,title,notes,status,priority,due_at,group_id,workspace_id,created_at,updated_at,completed_at) VALUES (:id,:title,:notes,:status,:priority,:dueAt,:groupId,:workspaceId,:createdAt,:updatedAt,NULL)`).run({ id: todo.id, title: todo.title, notes: todo.notes ?? null, status: todo.status, priority: todo.priority, dueAt: todo.dueAt ?? null, groupId: todo.groupId ?? null, workspaceId: todo.workspaceId ?? null, createdAt: todo.createdAt, updatedAt: todo.updatedAt })
    if (input.tagIds !== undefined) replaceTags('todo', todo.id, input.tagIds)
    // 未显式传入提醒时，完成时间即默认提醒时间；保持各入口行为一致。
    if (input.reminders) createReminders('todo', todo.id, input.reminders, 'manual')
    else if (todo.dueAt) createReminders('todo', todo.id, [{ triggerAt: todo.dueAt }], 'todo_due_at')
    if (input.sessionId) touchTodoSession(todo.id, input.sessionId)
    const plan = input.arrangement ?? (input.execution && { startAt: input.execution.startAt, remind: false })
    if (plan) saveArrangement(todo.id, plan)
    if (input.execution) {
      if (plan?.startAt !== input.execution.startAt) throw new Error('执行时间与安排不一致')
      schedule(getTodo(todo.id)!, input.execution)
    }
    return getTodo(todo.id)!
  }
  interface ExecutionRow {
    id: string; todo_id: string; workspace_id: string; start_at: number; event_id: string | null
    target: string; status: TodoExecution['status']; session_id: string | null; run_id: string | null
    summary: string | null; waiting: number
    error: string | null; finished_at: number | null
  }
  function executionFromRow(row: ExecutionRow): TodoExecution {
    return {
      id: row.id, todoId: row.todo_id, workspaceId: row.workspace_id, startAt: row.start_at,
      eventId: row.event_id ?? undefined, target: JSON.parse(row.target), status: row.status,
      sessionId: row.session_id ?? undefined, runId: row.run_id ?? undefined,
      summary: row.summary ?? undefined, waitingForUser: row.waiting === 1,
      error: row.error ?? undefined, finishedAt: row.finished_at ?? undefined,
    }
  }
  function executionsByTodo(ids: string[]): Map<string, TodoExecution> {
    if (!ids.length) return new Map()
    const { placeholders, params } = inClause(ids, 'execution')
    const rows = getDatabase().prepare(`SELECT * FROM todo_executions WHERE todo_id IN (${placeholders})`).all(params) as ExecutionRow[]
    return new Map(rows.map(row => [row.todo_id, executionFromRow(row)]))
  }
  function listTodoExecutions(status: 'pending' | 'running'): TodoExecution[] {
    const rows = getDatabase().prepare('SELECT * FROM todo_executions WHERE status=:status ORDER BY start_at,id').all({ status }) as ExecutionRow[]
    return rows.map(executionFromRow)
  }
  function bumpTodo(id: string): void {
    getDatabase().prepare('UPDATE todos SET updated_at=max(updated_at+1,:now) WHERE id=:id').run({ id, now: Date.now() })
    executionChanged = true
  }
  function disarmEvent(id?: string): void {
    if (!id) return
    const db = getDatabase()
    const event = db.prepare(`UPDATE calendar_events SET auto_execute_todo=0,updated_at=max(updated_at+1,:now)
      WHERE id=:id AND auto_execute_todo=1 AND auto_execute_automation_id IS NULL RETURNING todo_id,updated_at`).get({ id, now: Date.now() }) as { todo_id: string; updated_at: number } | undefined
    if (!event?.todo_id) return
    const plan = getTodo(event.todo_id)?.arrangement
    if (plan?.eventId === id) db.prepare('UPDATE todos SET arrangement=:value WHERE id=:todoId')
      .run({ value: JSON.stringify({ ...plan, eventUpdatedAt: event.updated_at }), todoId: event.todo_id })
  }
  function cancelPending(execution?: TodoExecution): void {
    if (execution?.status !== 'pending') return
    disarmEvent(execution.eventId)
    getDatabase().prepare('DELETE FROM todo_executions WHERE id=:id').run({ id: execution.id })
    bumpTodo(execution.todoId)
  }
  function schedule(todo: Todo, input: TodoExecutionInput, eventId?: string): void {
    assertTodoExecutionInput(input)
    if (!todo.workspaceId || todo.status !== 'open') throw new Error('自动执行需要未完成且已关联工作区的 Todo')
    const old = todo.execution
    if (old?.status === 'running') throw new Error('Todo 正在执行')
    if (!options.resolveTodoExecutionTarget) throw new Error('当前宿主不支持 Todo 自动执行')
    const sameSource = old && old.eventId === eventId && old.workspaceId === todo.workspaceId
    const target = options.resolveTodoExecutionTarget(todo, input.target ?? (sameSource && old.status === 'pending' ? old.target : undefined))
    assertTodoExecutionInput({ startAt: input.startAt, target })
    if (sameSource && old.startAt === input.startAt && (old.status !== 'pending' || JSON.stringify(old.target) === JSON.stringify(target))) return
    if (old?.status === 'pending' && old.eventId !== eventId) disarmEvent(old.eventId)
    getDatabase().prepare(`INSERT OR REPLACE INTO todo_executions (id,todo_id,workspace_id,start_at,event_id,target,status)
      VALUES (:id,:todoId,:workspaceId,:startAt,:eventId,:target,'pending')`).run({
      id: randomUUID(), todoId: todo.id, workspaceId: todo.workspaceId, startAt: input.startAt,
      eventId: eventId ?? null, target: JSON.stringify(target),
    })
    bumpTodo(todo.id)
    executionChanged = true
  }
  function claimTodoExecution(id: string, now: number, runId: string): Todo | undefined {
    return withPlanningTransaction(() => {
      const db = getDatabase()
      const row = db.prepare(`SELECT * FROM todo_executions WHERE id=:id AND status='pending' AND start_at<=:now`).get({ id, now }) as ExecutionRow | undefined
      if (!row) return undefined
      const todo = getTodo(row.todo_id)
      if (!todo || todo.status !== 'open' || todo.workspaceId !== row.workspace_id) return undefined
      db.prepare(`UPDATE todo_executions SET status='running',run_id=:runId WHERE id=:id AND status='pending'`).run({ id, runId })
      disarmEvent(row.event_id ?? undefined)
      bumpTodo(row.todo_id)
      return getTodo(row.todo_id)
    })
  }
  function bindTodoExecution(id: string, sessionId: string): void {
    withPlanningTransaction(() => {
      const db = getDatabase()
      const row = db.prepare(`SELECT * FROM todo_executions WHERE id=:id AND status='running' AND session_id IS NULL`).get({ id }) as ExecutionRow | undefined
      if (!row) throw new Error(PLANNING_CONFLICT_ERROR)
      db.prepare('UPDATE todo_executions SET session_id=:sessionId WHERE id=:id').run({ id, sessionId })
      db.prepare('UPDATE todos SET last_execution_session_id=:sessionId WHERE id=:id').run({ id: row.todo_id, sessionId })
      touchTodoSession(row.todo_id, sessionId)
      bumpTodo(row.todo_id)
    })
  }
  function setTodoExecutionWaiting(id: string, waiting: boolean): void {
    withPlanningTransaction(() => {
      const row = getDatabase().prepare(`UPDATE todo_executions SET waiting=:waiting
        WHERE id=:id AND status='running' AND waiting<>:waiting RETURNING todo_id`).get({ id, waiting: Number(waiting) }) as { todo_id: string } | undefined
      if (row) bumpTodo(row.todo_id)
    })
  }
  function finishTodoExecution(id: string, result: TodoExecutionResult): void {
    withPlanningTransaction(() => {
      const db = getDatabase()
      const row = db.prepare(`SELECT * FROM todo_executions WHERE id=:id AND status='running'`).get({ id }) as ExecutionRow | undefined
      if (!row) return
      db.prepare(`UPDATE todo_executions SET status=:status,error=:error,waiting=0,summary=:summary,finished_at=:finishedAt WHERE id=:id`).run({
        id, status: result.status, summary: result.summary?.trim().slice(0, 500) || null, error: result.error ?? null, finishedAt: result.finishedAt,
      })
      const finished = executionsByTodo([row.todo_id]).get(row.todo_id)
      db.prepare('UPDATE todos SET last_execution=:snapshot WHERE id=:id').run({ id: row.todo_id, snapshot: JSON.stringify(finished) })
      bumpTodo(row.todo_id)
    })
  }
  // 手动提前交接与定时领取共用写锁，不重置提醒。
  function recordTodoExecution(todo: Todo, sessionId: string): Todo {
    return withPlanningTransaction(() => {
      const current = getTodo(todo.id)
      if (!current || current.status !== 'open' || current.workspaceId !== todo.workspaceId || current.updatedAt !== todo.updatedAt
        || current.execution?.status === 'running') throw new Error(PLANNING_CONFLICT_ERROR)
      cancelPending(current.execution)
      getDatabase().prepare('UPDATE todos SET last_execution_session_id=:sessionId WHERE id=:id').run({ id: todo.id, sessionId })
      touchTodoSession(todo.id, sessionId)
      return getTodo(todo.id)!
    })
  }
  // 开始提醒以稳定 ID 标记，旧表的 origin 约束与用户手动创建的提醒保持兼容。
  function saveArrangement(id: string, plan?: TodoArrangement): void {
    const db = getDatabase()
    const current = getTodo(id)!
    if (plan) {
      if (typeof plan.remind !== 'boolean' || !Number.isSafeInteger(plan.startAt) || plan.startAt <= 0) throw new Error('开始时间或提醒无效')
      if (plan.endAt !== undefined && (!Number.isSafeInteger(plan.endAt) || plan.endAt <= plan.startAt)) throw new Error('结束时间必须晚于开始时间')
    }
    const key = `todo-start:${id}`
    if (!plan?.remind || current.arrangement?.startAt !== plan.startAt || !current.arrangement?.remind) {
      db.prepare('DELETE FROM planning_reminders WHERE id=:key').run({ key })
      if (plan?.remind && current.status === 'open') db.prepare(`INSERT INTO planning_reminders (id,target_type,target_id,trigger_at,status,origin,created_at,updated_at)
        VALUES (:key,'todo',:id,:start,'pending','manual',:now,:now)`).run({ key, id, start: plan.startAt, now: Date.now() })
    }
    db.prepare('UPDATE todos SET arrangement=:value WHERE id=:id').run({ id, value: plan ? JSON.stringify(plan) : null })
    bumpTodo(id)
  }

  function editArrangement(todo: Todo, plan: TodoArrangement): TodoArrangement {
    if (!plan.eventId) return { startAt: plan.startAt, endAt: plan.endAt, remind: plan.remind }
    const event = getCalendarEvent(plan.eventId)
    if (!event || event.todoId !== todo.id || event.allDay || plan.eventUpdatedAt !== event.updatedAt) throw new Error(PLANNING_CONFLICT_ERROR)
    if (event.startAt !== plan.startAt || event.endAt !== plan.endAt) {
      getDatabase().prepare(`UPDATE calendar_events SET start_at=:start,end_at=:end,updated_at=max(updated_at+1,:now) WHERE id=:id`)
        .run({ start: plan.startAt, end: plan.endAt ?? null, now: Date.now(), id: event.id })
    }
    return { ...plan, eventUpdatedAt: getCalendarEvent(event.id)!.updatedAt }
  }

  function updateTodo(input: UpdateTodoInput): Todo | undefined {
    const old = getTodo(input.id)
    if (!old) return undefined
    if (input.expectedUpdatedAt !== undefined && (!Number.isFinite(input.expectedUpdatedAt) || input.expectedUpdatedAt <= 0)) throw new Error('expectedUpdatedAt 必须是有效时间戳')
    if (input.expectedUpdatedAt !== undefined && input.expectedUpdatedAt !== old.updatedAt) throw new Error(PLANNING_CONFLICT_ERROR)
    if (input.dueAt !== undefined && input.dueAt !== null) assertTimestamp(input.dueAt, 'dueAt')
    if (input.tagIds !== undefined) assertTagIdsExist(input.tagIds)
    const status = input.status ?? old.status
    const updated = {
      ...old,
      title: input.title === undefined ? old.title : assertTitle(input.title, 'Todo'),
      notes: input.notes === undefined ? old.notes : input.notes.trim() || undefined,
      priority: input.priority ?? old.priority,
      dueAt: input.dueAt === undefined ? old.dueAt : input.dueAt ?? undefined,
      groupId: input.groupId === undefined ? old.groupId : input.groupId ?? undefined,
      workspaceId: input.workspaceId === undefined ? old.workspaceId : input.workspaceId ?? undefined,
      status,
      completedAt: status === 'completed' ? (old.completedAt ?? Date.now()) : undefined,
      updatedAt: Math.max(Date.now(), old.updatedAt + 1),
    }
    if (updated.groupId && !getPlanningGroup(updated.groupId, 'todo')) throw new Error('Todo 分组不存在')
    withPlanningTransaction(() => {
      const params: Record<string, unknown> = { id: updated.id, title: updated.title, notes: updated.notes ?? null, status: updated.status, priority: updated.priority, dueAt: updated.dueAt ?? null, groupId: updated.groupId ?? null, workspaceId: updated.workspaceId ?? null, updatedAt: updated.updatedAt, completedAt: updated.completedAt ?? null }
      params.expectedUpdatedAt = old.updatedAt
      const result = getDatabase().prepare(`UPDATE todos SET title=:title,notes=:notes,status=:status,priority=:priority,due_at=:dueAt,group_id=:groupId,last_execution_session_id=CASE WHEN workspace_id IS :workspaceId THEN last_execution_session_id END,workspace_id=:workspaceId,updated_at=:updatedAt,completed_at=:completedAt WHERE id=:id AND updated_at=:expectedUpdatedAt`).run(params) as { changes?: number }
      if ((result.changes ?? 0) === 0) throw new Error(PLANNING_CONFLICT_ERROR)
      if (input.tagIds !== undefined) replaceTags('todo', old.id, input.tagIds)
      if (input.dueAt !== undefined && old.dueAt !== updated.dueAt) syncTodoDueAtReminder(old.id, updated.dueAt, updated.updatedAt)
      if (updated.workspaceId !== old.workspaceId && old.execution?.status === 'running') throw new Error('执行期间不能移动工作区')
      const moved = updated.workspaceId !== old.workspaceId
      const edited = input.arrangement ? editArrangement(updated, input.arrangement) : undefined
      if (moved || status === 'completed' || input.arrangement === null || input.execution === null) cancelPending(old.execution)
      if (edited?.eventId) edited.eventUpdatedAt = getCalendarEvent(edited.eventId)!.updatedAt
      if (moved && old.execution) {
        getDatabase().prepare('DELETE FROM todo_executions WHERE todo_id=:id').run({ id: old.id })
        executionChanged = true
      }
      if (input.runNow !== undefined && typeof input.runNow !== 'boolean') throw new Error('立即执行标记无效')
      if (input.runNow) {
        if (!input.expectedUpdatedAt || !input.execution?.target || moved || input.arrangement !== undefined) throw new Error('立即执行必须携带版本和执行目标')
        schedule(getTodo(old.id)!, { startAt: Date.now(), target: input.execution.target })
      } else if (input.arrangement === null || moved) {
        if (input.execution) throw new Error('请先确认新的执行安排')
        saveArrangement(old.id)
      } else if (input.arrangement || input.execution) {
        const plan = edited ? edited
          : { startAt: input.execution!.startAt, remind: old.arrangement?.remind ?? false }
        if (input.execution && input.execution.startAt !== plan.startAt) throw new Error('执行时间与安排不一致')
        saveArrangement(old.id, plan)
        const pending = old.execution?.status === 'pending' ? old.execution : undefined
        if (input.execution || (pending && input.execution !== null && status === 'open')) {
          schedule(getTodo(old.id)!, input.execution ?? { startAt: plan.startAt, target: pending?.target }, plan.eventId)
        }
      }
      if (status === 'completed' && old.status !== 'completed') setTodoRemindersCompleted(old.id, updated.updatedAt)
    })
    if ((status === 'completed' && old.status !== 'completed') || updated.workspaceId !== old.workspaceId) options.onTodoExecutionClosed?.(old.id)
    return getTodo(old.id)
  }
  function deleteTodo(id: string): boolean {
    const removed = withPlanningTransaction(() => {
      const db = getDatabase()
      const execution = getTodo(id)?.execution
      cancelPending(execution)
      if (execution) executionChanged = true
      db.prepare(`DELETE FROM planning_reminders WHERE target_type='todo' AND target_id=:id`).run({ id })
      const result = db.prepare('DELETE FROM todos WHERE id=:id').run({ id }) as { changes?: number }
      return (result.changes ?? 0) > 0
    })
    if (removed) options.onTodoExecutionClosed?.(id)
    return removed
  }

  function listCalendarEvents(query: CalendarEventListQuery = {}): CalendarEvent[] {
    const where: string[] = []; const params: Record<string, unknown> = {}; const limit = normalizeLimit(query.limit)
    if (query.from !== undefined) { where.push('COALESCE(end_at,start_at)>=:from'); params.from = query.from }
    if (query.to !== undefined) { where.push('start_at<=:to'); params.to = query.to }
    if (limit) params.limit = limit
    return hydrateCalendarEvents(getDatabase().prepare(`SELECT * FROM calendar_events ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY start_at ${limit ? 'LIMIT :limit' : ''}`).all(params) as CalendarEventRow[])
  }
  function getCalendarEvent(id: string): CalendarEvent | undefined { const row = getDatabase().prepare('SELECT * FROM calendar_events WHERE id=:id').get({ id }) as CalendarEventRow | undefined; return row ? calendarEventFromRow(row) : undefined }
  function detachArrangement(event: CalendarEvent): void {
    const todo = event.todoId && getTodo(event.todoId)
    if (!todo || todo.arrangement?.eventId !== event.id) return
    cancelPending(todo.execution)
    saveArrangement(todo.id)
  }

  function syncEventExecution(event: CalendarEvent, old?: CalendarEvent, plan?: CalendarTodoPlan, authorize?: boolean): void {
    if (old && (event.todoId !== old.todoId || event.allDay || event.workspaceId !== old.workspaceId)) detachArrangement(old)
    const todo = event.todoId ? getTodo(event.todoId) : undefined
    if (!todo || event.allDay) {
      if (plan || authorize) throw new Error('自动执行需要关联非全天日程')
      return
    }
    if (plan?.expectedUpdatedAt !== undefined && plan.expectedUpdatedAt !== todo.updatedAt) throw new Error(PLANNING_CONFLICT_ERROR)
    const previous = todo.arrangement?.eventId === event.id ? todo.arrangement : undefined
    if (!plan && !authorize && !previous) return
    if (plan && todo.status !== 'open') throw new Error('请选择未完成的待办')
    const pending = todo.execution?.status === 'pending' && todo.execution.eventId === event.id ? todo.execution : undefined
    const enabled = plan ? !!plan.target : authorize ?? !!pending
    if (enabled && old && old.startAt !== event.startAt && event.startAt <= Date.now()) {
      throw new Error('自动执行改期请选择未来的开始时间')
    }
    if (!enabled) cancelPending(plan ? todo.execution : pending)
    const current = getCalendarEvent(event.id)!
    saveArrangement(todo.id, { startAt: current.startAt, endAt: current.endAt, eventId: event.id,
      eventUpdatedAt: current.updatedAt, remind: plan?.remind ?? previous?.remind ?? false })
    if (enabled) schedule(getTodo(todo.id)!, { startAt: event.startAt, target: plan?.target ?? pending?.target }, event.id)
  }

  function calendarTodoId(plan: CalendarTodoPlan | undefined, todoId?: string, workspaceId?: string): string | undefined {
    if (!plan?.create) return todoId
    if (todoId) throw new Error('不能同时新建和选择已有待办')
    const { title, notes, dueAt, workspaceId: project } = plan.create
    if (project && workspaceId && workspaceId !== project) throw new Error('日程与 Todo 工作区不一致')
    return insertTodo({ title, notes, dueAt, workspaceId: project ?? workspaceId }).id
  }

  function createCalendarEvent(input: CreateCalendarEventInput): CalendarEvent {
    assertTimestamp(input.startAt, 'startAt')
    assertTimestamp(input.endAt, 'endAt')
    if (input.endAt && input.endAt < input.startAt) throw new Error('日程 endAt 不能早于 startAt')
    if (input.reminders) assertReminderInputs(input.reminders)
    if (input.tagIds) assertTagIdsExist(input.tagIds)
    if (input.autoExecuteTodo !== undefined && typeof input.autoExecuteTodo !== 'boolean') throw new Error('自动执行开关无效')
    if (input.todoId && input.workspaceId && getTodo(input.todoId)?.workspaceId !== input.workspaceId) throw new Error('日程与 Todo 工作区不一致')

    const now = Date.now()
    const event = {
      id: randomUUID(), title: assertTitle(input.title, '日程'), notes: input.notes?.trim() || undefined,
      startAt: input.startAt, endAt: input.endAt, allDay: input.allDay ?? false, groupId: input.groupId,
      workspaceId: input.workspaceId || undefined, todoId: input.todoId || undefined, autoExecuteTodo: input.autoExecuteTodo ?? false, createdAt: now, updatedAt: now,
    }
    if (event.groupId && !getPlanningGroup(event.groupId, 'calendar')) throw new Error('日程分组不存在')
    withPlanningTransaction(() => {
      event.todoId = calendarTodoId(input.todoPlan, event.todoId, event.workspaceId)
      if (input.todoPlan) event.autoExecuteTodo = !!input.todoPlan.target
      getDatabase().prepare(`INSERT INTO calendar_events (id,title,notes,start_at,end_at,all_day,calendar_group_id,workspace_id,todo_id,auto_execute_todo,auto_execute_automation_id,created_at,updated_at) VALUES (:id,:title,:notes,:startAt,:endAt,:allDay,:groupId,:workspaceId,:todoId,:autoExecuteTodo,:autoExecuteAutomationId,:createdAt,:updatedAt)`).run({ id: event.id, title: event.title, notes: event.notes ?? null, startAt: event.startAt, endAt: event.endAt ?? null, allDay: event.allDay ? 1 : 0, groupId: event.groupId ?? null, workspaceId: event.workspaceId ?? null, todoId: event.todoId ?? null, autoExecuteTodo: event.autoExecuteTodo ? 1 : 0, autoExecuteAutomationId: null, createdAt: event.createdAt, updatedAt: event.updatedAt })
      if (input.tagIds !== undefined) replaceTags('calendar_event', event.id, input.tagIds)
      if (input.reminders) createReminders('calendar_event', event.id, input.reminders)
      syncEventExecution(getCalendarEvent(event.id)!, undefined, input.todoPlan, input.autoExecuteTodo)
    })
    return getCalendarEvent(event.id)!
  }
  function updateCalendarEvent(input: UpdateCalendarEventInput): CalendarEvent | undefined {
    const old = getCalendarEvent(input.id)
    if (!old) return undefined
    if (input.expectedUpdatedAt !== undefined && (!Number.isFinite(input.expectedUpdatedAt) || input.expectedUpdatedAt <= 0)) throw new Error('expectedUpdatedAt 必须是有效时间戳')
    if (input.expectedUpdatedAt !== undefined && input.expectedUpdatedAt !== old.updatedAt) throw new Error(PLANNING_CONFLICT_ERROR)
    if (input.startAt !== undefined) assertTimestamp(input.startAt, 'startAt')
    if (input.endAt !== undefined && input.endAt !== null) assertTimestamp(input.endAt, 'endAt')
    if (input.tagIds !== undefined) assertTagIdsExist(input.tagIds)
    if (input.autoExecuteTodo !== undefined && typeof input.autoExecuteTodo !== 'boolean') throw new Error('自动执行开关无效')
    const updated = {
      ...old,
      title: input.title === undefined ? old.title : assertTitle(input.title, '日程'),
      notes: input.notes === undefined ? old.notes : input.notes.trim() || undefined,
      startAt: input.startAt ?? old.startAt,
      endAt: input.endAt === undefined ? old.endAt : input.endAt ?? undefined,
      allDay: input.allDay ?? old.allDay,
      groupId: input.groupId === undefined ? old.groupId : input.groupId ?? undefined,
      workspaceId: input.workspaceId === undefined ? old.workspaceId : input.workspaceId ?? undefined,
      todoId: input.todoId === undefined ? old.todoId : input.todoId ?? undefined,
      autoExecuteTodo: input.autoExecuteTodo ?? (old.autoExecuteTodo && !input.allDay
        && (input.todoId === undefined || input.todoId === old.todoId)
        && (input.workspaceId === undefined || input.workspaceId === old.workspaceId)) ?? false,
      autoExecuteAutomationId: old.autoExecuteAutomationId,
      updatedAt: Math.max(Date.now(), old.updatedAt + 1),
    }
    if (updated.todoId && updated.workspaceId && getTodo(updated.todoId)?.workspaceId !== updated.workspaceId) throw new Error('日程与 Todo 工作区不一致')
    if (updated.endAt && updated.endAt < updated.startAt) throw new Error('日程 endAt 不能早于 startAt')
    if (updated.autoExecuteTodo && (updated.allDay || !updated.todoId)) throw new Error('日程自动执行需要关联 Todo 且不能是全天日程')
    if (updated.groupId && !getPlanningGroup(updated.groupId, 'calendar')) throw new Error('日程分组不存在')
    withPlanningTransaction(() => {
      updated.todoId = calendarTodoId(input.todoPlan, updated.todoId, updated.workspaceId)
      if (input.todoPlan) updated.autoExecuteTodo = !!input.todoPlan.target
      const params: Record<string, unknown> = { id: updated.id, title: updated.title, notes: updated.notes ?? null, startAt: updated.startAt, endAt: updated.endAt ?? null, allDay: updated.allDay ? 1 : 0, groupId: updated.groupId ?? null, workspaceId: updated.workspaceId ?? null, todoId: updated.todoId ?? null, autoExecuteTodo: updated.autoExecuteTodo ? 1 : 0, autoExecuteAutomationId: updated.autoExecuteAutomationId ?? null, updatedAt: updated.updatedAt }
      params.expectedUpdatedAt = old.updatedAt
      const result = getDatabase().prepare(`UPDATE calendar_events SET title=:title,notes=:notes,start_at=:startAt,end_at=:endAt,all_day=:allDay,calendar_group_id=:groupId,workspace_id=:workspaceId,todo_id=:todoId,auto_execute_todo=:autoExecuteTodo,auto_execute_automation_id=:autoExecuteAutomationId,updated_at=:updatedAt WHERE id=:id AND updated_at=:expectedUpdatedAt`).run(params) as { changes?: number }
      if ((result.changes ?? 0) === 0) throw new Error(PLANNING_CONFLICT_ERROR)
      if (input.tagIds !== undefined) replaceTags('calendar_event', old.id, input.tagIds)
      syncEventExecution(updated, old, input.todoPlan, input.autoExecuteTodo)
    })
    return getCalendarEvent(old.id)
  }
  function deleteCalendarEvent(id: string): boolean {
    const old = getCalendarEvent(id)
    if (!old) return false
    const removed = withPlanningTransaction(() => {
      const db = getDatabase()
      const event = getCalendarEvent(id)
      if (event) detachArrangement(event)
      db.prepare(`DELETE FROM planning_reminders WHERE target_type='calendar_event' AND target_id=:id`).run({ id })
      const result = db.prepare('DELETE FROM calendar_events WHERE id=:id').run({ id }) as { changes?: number }
      return (result.changes ?? 0) > 0
    })
    if (removed) options.onCalendarEventDeleted?.(old)
    return removed
  }

  function createPlanningReminderWithOrigin(input: CreatePlanningReminderRequest, origin: PlanningReminderOrigin): PlanningReminder {
    assertTimestamp(input.triggerAt, 'triggerAt'); if (input.targetType === 'todo' ? !getTodo(input.targetId) : !getCalendarEvent(input.targetId)) throw new Error('提醒目标不存在')
    const now = Date.now(); const reminder: PlanningReminder = { id: randomUUID(), targetType: input.targetType, targetId: input.targetId, triggerAt: input.triggerAt, status: 'pending', origin, createdAt: now, updatedAt: now }
    getDatabase().prepare(`INSERT INTO planning_reminders (id,target_type,target_id,trigger_at,status,origin,created_at,updated_at) VALUES (:id,:targetType,:targetId,:triggerAt,:status,:origin,:createdAt,:updatedAt)`).run({ id: reminder.id, targetType: reminder.targetType, targetId: reminder.targetId, triggerAt: reminder.triggerAt, status: reminder.status, origin: reminder.origin, createdAt: reminder.createdAt, updatedAt: reminder.updatedAt })
    return reminder
  }

  /** 外部工具和 UI 创建的提醒均为手动提醒，不会在 Todo/日程改期时被覆盖。 */
  function createPlanningReminder(input: CreatePlanningReminderRequest): PlanningReminder {
    return createPlanningReminderWithOrigin(input, 'manual')
  }
  function deletePlanningReminder(id: string): boolean { const result = getDatabase().prepare('DELETE FROM planning_reminders WHERE id=:id').run({ id }) as { changes?: number }; return (result.changes ?? 0) > 0 }
  function updatePlanningReminder(id: string, triggerAt: number): PlanningReminder | undefined {
    assertTimestamp(triggerAt, 'triggerAt')
    const now = Date.now()
    const result = getDatabase().prepare(`UPDATE planning_reminders SET trigger_at=:triggerAt,snoozed_until=NULL,last_notified_at=NULL,origin='manual',updated_at=:now WHERE id=:id AND status='pending'`).run({ id, triggerAt, now }) as { changes?: number }
    return (result.changes ?? 0) > 0 ? getReminder(id) : undefined
  }
  function acknowledgePlanningReminder(id: string): PlanningReminder | undefined {
    const now = Date.now()
    const result = getDatabase().prepare(`UPDATE planning_reminders SET status='acknowledged',acknowledged_at=:now,updated_at=:now WHERE id=:id AND status='pending'`).run({ id, now }) as { changes?: number }
    return (result.changes ?? 0) > 0 ? getReminder(id) : undefined
  }
  function snoozePlanningReminder(id: string, minutes: number): PlanningReminder | undefined {
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080) throw new Error('推迟分钟数必须在 1 到 10080 之间')
    const now = Date.now()
    const result = getDatabase().prepare(`UPDATE planning_reminders SET snoozed_until=:snoozedUntil,last_notified_at=NULL,origin='manual',updated_at=:now WHERE id=:id AND status='pending'`).run({ id, snoozedUntil: now + minutes * 60_000, now }) as { changes?: number }
    return (result.changes ?? 0) > 0 ? getReminder(id) : undefined
  }
  function getReminder(id: string): PlanningReminder | undefined { const row = getDatabase().prepare('SELECT * FROM planning_reminders WHERE id=:id').get({ id }) as ReminderRow | undefined; return row ? reminderFromRow(row) : undefined }
  function listActivePlanningReminders(): ActivePlanningReminder[] {
    const rows = getDatabase().prepare(`SELECT * FROM planning_reminders WHERE status='pending' AND COALESCE(snoozed_until,trigger_at) <= :now ORDER BY COALESCE(snoozed_until,trigger_at)`).all({ now: Date.now() }) as ReminderRow[]
    return rows.flatMap((row): ActivePlanningReminder[] => { const target = row.target_type === 'todo' ? getTodo(row.target_id) : getCalendarEvent(row.target_id); if (!target) return []; return [{ ...reminderFromRow(row), targetTitle: target.title, group: target.group, tags: target.tags }] })
  }
  /** 返回新增到期提醒并标记已通知，避免每个 30 秒轮询周期重复播放声音。 */
  function claimDuePlanningReminders(now = Date.now()): ActivePlanningReminder[] {
    const rows = getDatabase().prepare(`SELECT * FROM planning_reminders WHERE status='pending' AND COALESCE(snoozed_until,trigger_at) <= :now AND last_notified_at IS NULL ORDER BY COALESCE(snoozed_until,trigger_at)`).all({ now }) as ReminderRow[]
    const result: ActivePlanningReminder[] = []
    for (const row of rows) { getDatabase().prepare('UPDATE planning_reminders SET last_notified_at=:now,updated_at=:now WHERE id=:id').run({ id: row.id, now }); const target = row.target_type === 'todo' ? getTodo(row.target_id) : getCalendarEvent(row.target_id); if (target) result.push({ ...reminderFromRow({ ...row, last_notified_at: now, updated_at: now }), targetTitle: target.title, group: target.group, tags: target.tags }) }
    return result
  }

  return {
    closePlanningDatabase,
    reloadPlanningDatabase,
    listPlanningGroups,
    createPlanningGroup,
    updatePlanningGroup,
    deletePlanningGroup,
    listPlanningTags,
    createPlanningTag,
    updatePlanningTag,
    deletePlanningTag,
    listTodos,
    getTodo,
    listTodoExecutions,
    claimTodoExecution,
    bindTodoExecution,
    setTodoExecutionWaiting,
    finishTodoExecution,
    recordTodoExecution,
    touchTodoSession,
    createTodo,
    updateTodo,
    deleteTodo,
    listCalendarEvents,
    getCalendarEvent,
    createCalendarEvent,
    updateCalendarEvent,
    deleteCalendarEvent,
    createPlanningReminder,
    deletePlanningReminder,
    updatePlanningReminder,
    acknowledgePlanningReminder,
    snoozePlanningReminder,
    listActivePlanningReminders,
    claimDuePlanningReminders,
  }
}

export type PlanningStore = ReturnType<typeof createPlanningStore>
