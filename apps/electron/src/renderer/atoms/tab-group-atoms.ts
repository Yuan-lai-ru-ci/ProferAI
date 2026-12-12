/**
 * Tab 组合 atoms —— 「组合 tab」：两个标签各占左右一栏，允许有一栏先空着
 *
 * 模型（保持扁平，避免重演 #288 那套嵌套 SplitLayoutState 的耦合）：
 * - tabsAtom 保持扁平：组合成员仍是普通标签，仍在列表与持久化里，
 *   只是**渲染时折叠成一个条目**（跳过第二个成员，在第一个成员位置渲染组合条目）。
 * - 每个组合只是一个叠加态：leftTabId / rightTabId / focusedTabId；多个组合组成扁平列表。
 * - **允许一侧为空**（null）：把当前标签拖进分区时不再自动补一个对照会话，
 *   空的那一栏由用户自己挑（拖另一个标签进来，或在空栏里从列表选择）。
 * - 焦点 = activeTabIdAtom 属于哪一侧，不另设 focusedPane：
 *   点击组内任一栏 → setActiveTabId(该侧标签)，于是既有的
 *   useSyncActiveTabSideEffects 单点同步自动把"当前会话"跟到焦点栏。
 * - "组合激活" = activeTabId ∈ 非空成员；点第三个标签只切视图，不会劫持组合。
 *
 * **宽度归属（唯一事实来源）**：分栏宽度只由分栏缝拖动决定，存在 tabGroupRatioAtom
 * （localStorage 持久化）。**拖放标签只决定成员与左右顺序，任何时候都不改宽度**——
 * 用户上次调到多少，新分栏就是多少。虚线投放区与真实两栏用同一个 geometry 函数渲染，
 * 所以“虚线看到的宽度”与“落定后的宽度”不可能不一致。
 *
 * 已被用户否掉的两种做法（不要再引入）：
 * 1) 按投放指针横坐标分配：标签是从顶栏往下拖的垂直手势，指针 X 基本等于标签原本在顶栏
 *    的位置，与想要的宽度无关；标签在最左边时会把有内容的一栏直接挤到 420px 最小宽度；
 * 2) 按空栏模板自动分配（空栏 1/3，或把记忆值镜像成“空栏拿较小的一份”）：前者是“只有一种
 *    固定模式”，后者会让“上次调好的宽度”在新建分栏时被翻到另一侧。
 *
 * 纯函数（createGroup / resolveGroupMembership / planGroupDrop / reconcileGroup / 几何）
 * 与 React 无关，可直接单测。
 */

import { atom } from 'jotai'
import { atomWithStorage } from 'jotai/utils'
import type { TabItem } from './tab-atoms'

// ===== 类型 =====

/** 栏位：left = 左栏，right = 右栏 */
export type TabGroupSide = 'left' | 'right'

/** 组合 tab 状态（null = 无组合）。两侧可各为 null，但至少一侧非空。 */
export interface TabGroupState {
  /** 左栏标签；null = 该栏空着，等待用户选择 */
  leftTabId: string | null
  /** 右栏标签；null = 该栏空着，等待用户选择 */
  rightTabId: string | null
  /** 焦点成员，必须指向一个非空栏 */
  focusedTabId: string
}

/** 合并手势的共享状态：TabBar 写入，MainArea 读取并渲染左右投放区 */
export interface TabGroupDragState {
  draggingTabId: string | null
  hoveredPosition: TabGroupSide | null
}

/** 持久化到 settings.tabState.group 的字段 */
export interface PersistedTabGroup {
  leftTabId: string | null
  rightTabId: string | null
  focusedTabId: string
}

/** 运行期允许同时存在多个互不重叠的组合。 */
export type TabGroupsState = TabGroupState[]

/**
 * 允许参与组合的 tab 类型白名单。
 * 判据是「这个标签有独立的内容身份、可以并排看」：
 * - agent / chat：会话；
 * - preview：文件（拖进分区 = 用一栏展示这个文件）；
 * - browser：受管浏览器（由用户决定是否与对话成组）；
 * - scratch / tutorial / frp-guide：单例固定 tab，不能有两份；
 * - plugin：PluginViewport 是独立宿主视口，同屏两份会冲突。
 */
export const GROUP_ELIGIBLE_TAB_TYPES: readonly string[] = ['agent', 'chat', 'preview', 'browser', 'terminal']

/** 组合内分栏缝宽度，与浏览器/预览分栏保持一致 */
export const GROUP_SPLIT_GAP = 8

/** 单栏最小可用宽度（首选值），对齐 panel-layout 的 CONVERSATION_MIN_WIDTH */
export const GROUP_MIN_PANE_WIDTH = 420

/**
 * 分栏缝的最小可调区间（占可用宽的比例）。
 *
 * 两栏最小宽把可调区间挤到比它还窄时，放宽的是**最小栏宽**而不是可调区间：
 * 0.25 表示比例至少能从 0.375 拖到 0.625。典型触发场景：窗口 1510 + 侧栏 300 +
 * 文件面板 300 → 主区容器约 862px，两栏各 420px 只剩 ±7px 可调（看起来就是"线拖不动"）。
 * 只影响渲染几何；窗口预算（mainAreaNeed）仍按 CONVERSATION_MIN_WIDTH 判定。
 */
export const GROUP_MIN_ADJUSTABLE_BAND = 0.25

/** 右栏占比的拖拽边界 */
export const GROUP_MIN_RATIO = 0.25
export const GROUP_MAX_RATIO = 0.75

/**
 * 收起手势的行程 = 被挤压那一栏的完整宽度（没有单独的阈值常量）：
 * 指针再往左/右走 1px，栏位边缘也跟着走 1px（1:1 跟手）；
 * 边缘被推到容器左/右边缘时，这一栏正好完全滑出——松手才落定。
 */

// ===== 纯函数 =====

/** 是否可以参与组合 */
export function isGroupEligibleTab(tab: { type: string; workSurface?: 'main' | 'right' } | null | undefined): boolean {
  return !!tab && tab.workSurface !== 'right' && GROUP_ELIGIBLE_TAB_TYPES.includes(tab.type)
}

/** 非空成员 id 列表（左、右顺序） */
export function groupTabIds(group: TabGroupState | null): string[] {
  if (!group) return []
  return [group.leftTabId, group.rightTabId].filter((id): id is string => !!id)
}

/**
 * 组合的所属会话（产品边界：顶栏 Tab 属于同一会话，组合只允许同会话成员并排）。
 * 只看非空成员；成员在 tabs 中找不到时返回 null（该组合已失效，交给对账解散）。
 */
export function groupSessionId(
  group: TabGroupState | null,
  tabs: readonly { id: string, sessionId: string }[],
): string | null {
  if (!group) return null
  let sessionId: string | null = null
  for (const id of groupTabIds(group)) {
    const tab = tabs.find((candidate) => candidate.id === id)
    if (!tab) return null
    if (sessionId === null) sessionId = tab.sessionId
    else if (sessionId !== tab.sessionId) return null
  }
  return sessionId
}

/** 组合是否满足「同一会话」边界：成员都存在且 sessionId 一致。 */
export function isSessionConsistentGroup(
  group: TabGroupState | null,
  tabs: readonly { id: string, sessionId: string }[],
): boolean {
  return groupSessionId(group, tabs) !== null
}

/**
 * 组合两栏是否各自渲染了同一会话视图。
 *
 * 会话 Tab 由 openTab 保证唯一（同一 sessionId + type 复用同一个 Tab），
 * 所以两栏出现同一个会话视图只可能是迁移/切工作区/恢复持久化时的异常写入，
 * 必须解散——否则两栏各挂一个 ChatView，顶栏动作与 composer 都会出两份。
 * 只比较 Chat / Agent；预览、浏览器、终端本来就允许同会话多实例。
 */
export function hasDuplicateSessionViewMembers(
  group: TabGroupState | null,
  tabs: readonly { id: string, sessionId: string, type?: string }[],
): boolean {
  const sessionIds = groupTabIds(group)
    .map((id) => tabs.find((tab) => tab.id === id))
    .filter((tab): tab is { id: string, sessionId: string, type?: string } =>
      !!tab && (tab.type === 'chat' || tab.type === 'agent'))
    .map((tab) => tab.sessionId)
  return new Set(sessionIds).size < sessionIds.length
}

/** 两侧是否都已就位（用于"空栏提示"的判定） */
export function isGroupComplete(group: TabGroupState | null): boolean {
  return !!group && !!group.leftTabId && !!group.rightTabId
}

/** 空着的栏（两侧都非空时返回 null） */
export function emptyGroupSide(group: TabGroupState | null): TabGroupSide | null {
  if (!group) return null
  if (!group.leftTabId) return 'left'
  if (!group.rightTabId) return 'right'
  return null
}

/**
 * 构造组合。至少一侧非空；同一标签不能占两栏；focusedTabId 必须落在非空侧（否则回落左栏优先）。
 */
export function createGroup(
  leftTabId: string | null,
  rightTabId: string | null,
  focusedTabId?: string | null,
): TabGroupState | null {
  if (leftTabId && rightTabId && leftTabId === rightTabId) return null
  const members = [leftTabId, rightTabId].filter((id): id is string => !!id)
  if (members.length === 0) return null
  const focused = focusedTabId && members.includes(focusedTabId) ? focusedTabId : members[0]!
  return { leftTabId: leftTabId ?? null, rightTabId: rightTabId ?? null, focusedTabId: focused }
}

export function isGroupMember(group: TabGroupState | null, tabId: string | null | undefined): boolean {
  if (!group || !tabId) return false
  return group.leftTabId === tabId || group.rightTabId === tabId
}

/** 查找标签所属组合；每个标签最多属于一个组合。 */
export function findTabGroup(
  groups: readonly TabGroupState[],
  tabId: string | null | undefined,
): TabGroupState | null {
  if (!tabId) return null
  return groups.find((group) => isGroupMember(group, tabId)) ?? null
}

/**
 * 新增或替换一个组合，并移除与新组合成员重叠的旧组合。
 * 这样拖入另一个组合的成员时也不会产生一个标签同时出现在两组的非法状态。
 */
export function replaceTabGroup(
  groups: readonly TabGroupState[],
  previousGroup: TabGroupState | null,
  nextGroup: TabGroupState,
): TabGroupState[] {
  const nextIds = new Set(groupTabIds(nextGroup))
  const previousIndex = previousGroup ? groups.indexOf(previousGroup) : -1
  const retained = groups.filter((group) => (
    group !== previousGroup && !groupTabIds(group).some((id) => nextIds.has(id))
  ))
  const insertAt = previousIndex < 0 ? retained.length : Math.min(previousIndex, retained.length)
  return [...retained.slice(0, insertAt), nextGroup, ...retained.slice(insertAt)]
}

/** 从组合列表移除指定组合。 */
export function removeTabGroup(
  groups: readonly TabGroupState[],
  target: TabGroupState | null,
): TabGroupState[] {
  if (!target) return [...groups]
  return groups.filter((group) => group !== target)
}

/** 组合是否处于激活态（焦点标签是组内成员） */
export function isGroupActive(group: TabGroupState | null, activeTabId: string | null | undefined): boolean {
  return isGroupMember(group, activeTabId)
}

/**
 * 激活标签所在组合占用的主区栏数。
 * 组内任一侧有成员就按两栏布局（空栏也保留宽度），必须与 MainArea 的渲染判定一致；
 * 文件面板的可见性预算与右栏拖拽上限都从这里取栏数。
 */
export function groupPaneCount(group: TabGroupState | null): number {
  return group && (group.leftTabId || group.rightTabId) ? 2 : 1
}

/** 标签在组内的位置 */
export function groupSideOf(group: TabGroupState | null, tabId: string | null | undefined): TabGroupSide | null {
  if (!group || !tabId) return null
  if (group.leftTabId === tabId) return 'left'
  if (group.rightTabId === tabId) return 'right'
  return null
}

/**
 * 点击组合栏时应切换到哪个成员。
 *
 * 只有当前本来就在组合视图里，左右栏点击才有资格切换焦点；当前正在查看组外标签时，
 * MainArea 仍复用左栏容器渲染该标签，此时 pointerdown 不能把用户劫持回组合。
 */
export function resolveGroupPaneFocusTarget(
  group: TabGroupState | null,
  activeTabId: string | null | undefined,
  side: TabGroupSide,
): string | null {
  if (!isGroupActive(group, activeTabId)) return null
  const targetId = side === 'left' ? group?.leftTabId : group?.rightTabId
  if (!targetId || targetId === activeTabId) return null
  return targetId
}

/** 切换组内焦点成员（非成员时返回原引用） */
export function focusGroupMember(group: TabGroupState | null, tabId: string | null): TabGroupState | null {
  // 直接比较而非走 isGroupMember：后者不是类型谓词，收窄不到 string
  if (!group || !tabId) return group
  if (group.leftTabId !== tabId && group.rightTabId !== tabId) return group
  if (group.focusedTabId === tabId) return group
  return { ...group, focusedTabId: tabId }
}

/**
 * 把某个标签放进指定栏（空栏填充或替换该栏成员）。
 * 与"两侧都满时的交换"不同：这里只负责放进去，被顶掉的成员回到普通独立条目。
 */
export function fillGroupSide(
  group: TabGroupState | null,
  side: TabGroupSide,
  tabId: string | null,
): TabGroupState | null {
  if (!group || !tabId) return group
  const left = side === 'left' ? tabId : group.leftTabId
  const right = side === 'right' ? tabId : group.rightTabId
  return createGroup(left, right, tabId)
}

/**
 * 程序化「自动并排」：把会话的工作 Tab（文件预览/浏览器）与对话摆成左右两栏。
 *
 * 只在用户正看着该会话对话、且对话与工作 Tab 都未入组时生效——用户自己摆过
 * 布局（已有组合）时不改写，避免推送抢布局。返回新的组合列表；不满足条件返回 null。
 */
export function planAutoGroupWorkTab(input: {
  groups: TabGroupsState
  /** 会话 agent Tab 的 id（即 sessionId） */
  agentTabId: string
  /** 要并到右栏的工作 Tab id */
  workTabId: string
  activeTabId: string | null
}): TabGroupsState | null {
  const { groups, agentTabId, workTabId, activeTabId } = input
  if (activeTabId !== agentTabId) return null
  if (findTabGroup(groups, agentTabId)) return null
  if (findTabGroup(groups, workTabId)) return null
  const group = createGroup(agentTabId, workTabId, agentTabId)
  return group ? replaceTabGroup(groups, null, group) : null
}

/**
 * 「跟随最新文件」：自动预览连续产生新文件 Tab 时的布局规划。
 * - 没有组合 → 新建（对话左、文件右），同 planAutoGroupWorkTab；
 * - 已有「对话左 + 同会话预览右」组合 → 把右栏换成最新文件（焦点留在对话）；
 * - 其余布局（用户自己摆的）→ 不动。
 */
export function planFollowWorkTab(input: {
  groups: TabGroupsState
  tabs: readonly TabItem[]
  agentTabId: string
  workTabId: string
  activeTabId: string | null
}): TabGroupsState | null {
  const { groups, agentTabId, workTabId, activeTabId } = input
  if (activeTabId !== agentTabId) return null
  const existing = findTabGroup(groups, agentTabId)
  if (!existing) return planAutoGroupWorkTab({ groups, agentTabId, workTabId, activeTabId })
  if (existing.leftTabId !== agentTabId || existing.rightTabId === workTabId) return null
  const rightTab = input.tabs.find((tab) => tab.id === existing.rightTabId)
  if (rightTab?.type !== 'preview' || rightTab.sessionId !== agentTabId) return null
  const followed = createGroup(agentTabId, workTabId, agentTabId)
  return followed ? replaceTabGroup(groups, existing, followed) : null
}

/**
 * 「新页接管当前栏」：浏览器页在页面内打开新页（target=_blank / 新建标签）时，
 * 新页替换原分屏栏里的页，而不是把分屏拆掉或让原栏变成“激活此页面”占位。
 *
 * 焦点语义：
 * - 原页是焦点成员 → 焦点跟到新页（并同步 activeTabId）；
 * - 对侧会话是焦点 → 只换栏内成员，不抢用户正在看的会话。
 *
 * 原页不在组合里时不改布局，只在它本来就是激活页时切到新页（保持普通新标签页行为）。
 * 返回 null 表示无需改动。
 */
export function planReplaceGroupMember(input: {
  groups: TabGroupsState
  previousTabId: string
  nextTabId: string
  activeTabId: string | null
}): { groups: TabGroupsState; activeTabId: string | null } | null {
  const { groups, previousTabId, nextTabId, activeTabId } = input
  if (!previousTabId || !nextTabId || previousTabId === nextTabId) return null
  // 新页已在别的组合里时不能抢成员（每个标签最多属于一个组合）。
  if (findTabGroup(groups, nextTabId)) return null

  const group = findTabGroup(groups, previousTabId)
  if (!group) {
    if (activeTabId !== previousTabId) return null
    return { groups, activeTabId: nextTabId }
  }

  const side = groupSideOf(group, previousTabId)
  if (!side) return null
  const nextFocusedTabId = group.focusedTabId === previousTabId ? nextTabId : group.focusedTabId
  const nextGroup = createGroup(
    side === 'left' ? nextTabId : group.leftTabId,
    side === 'right' ? nextTabId : group.rightTabId,
    nextFocusedTabId,
  )
  if (!nextGroup) return null

  return {
    groups: replaceTabGroup(groups, group, nextGroup),
    activeTabId: activeTabId === previousTabId ? nextTabId : activeTabId,
  }
}

/**
 * 「预览与对话分屏」：把会话与其预览标签摆成左右并排（会话在左、预览在右）。
 *
 * 与 planFollowWorkTab 的区别：不要求用户此刻正看着该会话（用户主动打开预览时强制生效），
 * 且允许替换对侧「同会话的预览」。
 *
 * 以下情况返回 null，由调用方退化为普通标签页聚焦：
 * - 会话与预览是同一个标签；
 * - 会话已入组，但对侧是别的标签（用户自己摆的布局，不抢）；
 * - 预览已入组而会话不在同一组（用户已把预览编进别的组合）。
 */
export function planPreviewSplit(input: {
  groups: TabGroupsState
  tabs: readonly TabItem[]
  agentTabId: string
  workTabId: string
  focus: 'agent' | 'preview'
}): { groups: TabGroupsState; focusedTabId: string } | null {
  const { groups, tabs, agentTabId, workTabId, focus } = input
  if (!agentTabId || !workTabId || agentTabId === workTabId) return null
  const focusedTabId = focus === 'preview' ? workTabId : agentTabId
  const agentGroup = findTabGroup(groups, agentTabId)

  if (!agentGroup) {
    // 预览已被用户编进别的组合 → 尊重既有布局
    if (findTabGroup(groups, workTabId)) return null
    const created = createGroup(agentTabId, workTabId, focusedTabId)
    return created ? { groups: replaceTabGroup(groups, null, created), focusedTabId } : null
  }

  // 预览与会话已在同一组合：只切焦点
  if (isGroupMember(agentGroup, workTabId)) return { groups, focusedTabId }

  const agentSide = groupSideOf(agentGroup, agentTabId)
  if (!agentSide) return null
  const otherTabId = agentSide === 'left' ? agentGroup.rightTabId : agentGroup.leftTabId
  const otherTab = otherTabId ? tabs.find((tab) => tab.id === otherTabId) : null
  // 只在对侧空闲、或对侧本来就是同一会话的预览（可被最新文件替换）时改写
  const replaceable = !otherTabId || (otherTab?.type === 'preview' && otherTab.sessionId === agentTabId)
  if (!replaceable) return null

  const next = createGroup(
    agentSide === 'left' ? agentTabId : workTabId,
    agentSide === 'left' ? workTabId : agentTabId,
    focusedTabId,
  )
  return next ? { groups: replaceTabGroup(groups, agentGroup, next), focusedTabId } : null
}

/**
 * 合并手势的落点语义（无组合时）：
 * - 被拖标签就是当前激活标签（"只有一个会话"）：只把它放进落点那一栏，**另一栏留空**，
 *   等用户自己挑对照会话——不自动补位；
 * - 否则：被拖标签与原激活标签按落点各占一栏，焦点给被拖标签。
 */
export function resolveGroupMembership(input: {
  activeTabId: string | null
  draggedTabId: string | null
  position: TabGroupSide
}): TabGroupState | null {
  const { activeTabId, draggedTabId, position } = input
  if (!draggedTabId) return null
  if (!activeTabId || activeTabId === draggedTabId) {
    return createGroup(
      position === 'left' ? draggedTabId : null,
      position === 'right' ? draggedTabId : null,
      draggedTabId,
    )
  }
  return position === 'left'
    ? createGroup(draggedTabId, activeTabId, draggedTabId)
    : createGroup(activeTabId, draggedTabId, draggedTabId)
}

export interface GroupDropPlan {
  group: TabGroupState
  /** 落定后应激活的标签（被拖标签） */
  activeTabId: string
}

/**
 * 合并手势落定的完整语义（TabBar 只负责收集拖拽与落点，规则集中在这里便于单测）：
 * - 被拖标签已是组成员：落到另一侧 = 交换左右（仅两侧都满时）；落到原侧 = 无变化；
 * - 组合已激活、被拖标签是组外标签：放进该栏（空栏则填充，占用则替换）；
 * - 组已存在但未激活：不静默改写（返回 null，先让用户回到组合视图）；
 * - 无组合：见 resolveGroupMembership（拖当前标签时另一栏留空）。
 */
export function planGroupDrop(input: {
  group: TabGroupState | null
  activeTabId: string | null
  draggedTabId: string | null
  position: TabGroupSide
}): GroupDropPlan | null {
  const { group, activeTabId, draggedTabId, position } = input
  if (!draggedTabId) return null

  if (group && isGroupMember(group, draggedTabId)) {
    if (groupSideOf(group, draggedTabId) === position) return null
    // 交换左右（两侧都有成员才有意义）
    if (!isGroupComplete(group)) {
      return { group, activeTabId: draggedTabId }
    }
    const swapped = createGroup(group.rightTabId, group.leftTabId, draggedTabId)
    return swapped ? { group: swapped, activeTabId: draggedTabId } : null
  }

  if (group && isGroupActive(group, activeTabId)) {
    const filled = fillGroupSide(group, position, draggedTabId)
    return filled ? { group: filled, activeTabId: draggedTabId } : null
  }

  if (group) return null

  const created = resolveGroupMembership({ activeTabId, draggedTabId, position })
  return created ? { group: created, activeTabId: draggedTabId } : null
}

/**
 * 与当前标签集合对账：
 * - 某个**非空成员**被关闭/删除 → 组合解散（两个成员各自回到独立条目）；
 * - 本来就空着的一栏保持空着；
 * - 焦点成员失效 → 回到另一个非空成员。
 */
export function reconcileGroup(
  group: TabGroupState | null,
  existingTabIds: ReadonlySet<string>,
): TabGroupState | null {
  if (!group) return null
  const leftAlive = group.leftTabId ? existingTabIds.has(group.leftTabId) : null
  const rightAlive = group.rightTabId ? existingTabIds.has(group.rightTabId) : null
  if (leftAlive === false || rightAlive === false) return null
  if (leftAlive === null && rightAlive === null) return null
  if (group.focusedTabId && isGroupMember(group, group.focusedTabId)) return group
  return { ...group, focusedTabId: (group.leftTabId ?? group.rightTabId)! }
}

/** 对账多个组合，并保证恢复后的成员互不重叠。 */
export function reconcileTabGroups(
  groups: readonly TabGroupState[],
  existingTabIds: ReadonlySet<string>,
): TabGroupState[] {
  const usedTabIds = new Set<string>()
  const reconciled: TabGroupState[] = []
  for (const group of groups) {
    const next = reconcileGroup(group, existingTabIds)
    if (!next) continue
    const memberIds = groupTabIds(next)
    if (memberIds.some((id) => usedTabIds.has(id))) continue
    memberIds.forEach((id) => usedTabIds.add(id))
    reconciled.push(next)
  }
  return reconciled
}

/** 生成持久化字段；至少一侧可持久化，否则丢弃组合 */
export function toPersistedTabGroup(
  group: TabGroupState | null,
  persistentTabIds: ReadonlySet<string>,
): PersistedTabGroup | undefined {
  const reconciled = reconcileGroup(group, persistentTabIds)
  if (!reconciled) return undefined
  return {
    leftTabId: reconciled.leftTabId,
    rightTabId: reconciled.rightTabId,
    focusedTabId: reconciled.focusedTabId,
  }
}

/** 读取持久化字段；结构非法一律视为无组合 */
export function fromPersistedTabGroup(value: unknown): TabGroupState | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Partial<PersistedTabGroup>
  const left = typeof raw.leftTabId === 'string' && raw.leftTabId ? raw.leftTabId : null
  const right = typeof raw.rightTabId === 'string' && raw.rightTabId ? raw.rightTabId : null
  return createGroup(left, right, typeof raw.focusedTabId === 'string' ? raw.focusedTabId : null)
}

/** 写入新版 groups 数组；不可持久化的组合会被过滤。 */
export function toPersistedTabGroups(
  groups: readonly TabGroupState[],
  persistentTabIds: ReadonlySet<string>,
): PersistedTabGroup[] {
  return reconcileTabGroups(groups, persistentTabIds).map((group) => ({
    leftTabId: group.leftTabId,
    rightTabId: group.rightTabId,
    focusedTabId: group.focusedTabId,
  }))
}

/** 读取新版 groups 数组；旧版单个 group 由调用方包装成数组传入。 */
export function fromPersistedTabGroups(value: unknown): TabGroupState[] {
  if (!Array.isArray(value)) return []
  return value
    .map(fromPersistedTabGroup)
    .filter((group): group is TabGroupState => group !== null)
}

/** 右栏占比 clamp（拖拽入口与持久化读取共用） */
export function clampGroupRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return 0.5
  return Math.max(GROUP_MIN_RATIO, Math.min(GROUP_MAX_RATIO, ratio))
}

/** 按实际 pane 边界解析拖放侧别；分隔缝以两栏边缘中点归属。 */
export function resolveGroupDropSide(input: {
  clientX: number
  leftPane: { left: number; right: number } | null
  rightPane: { left: number; right: number } | null
  fallbackSplitX: number
}): TabGroupSide {
  const { clientX, leftPane, rightPane, fallbackSplitX } = input
  // 0 宽的栏（display:none / 已收起的栏）不能参与中点计算：否则右栏起点会变成 0，
  // 整片投放区都会被判成同一侧。不可用时回落到 fallbackSplitX。
  const usable = (pane: { left: number; right: number }): boolean => (
    Number.isFinite(pane.left) && Number.isFinite(pane.right) && pane.right - pane.left > 0
  )
  const splitX = leftPane && rightPane && usable(leftPane) && usable(rightPane)
    ? (leftPane.right + rightPane.left) / 2
    : fallbackSplitX
  return clientX < splitX ? 'left' : 'right'
}

export interface GroupSplitGeometry {
  /** 右栏像素宽 */
  rightWidth: number
  /** 左栏像素宽 */
  leftWidth: number
  /** 实际生效的比例 */
  ratio: number
}

/**
 * 由容器宽度与比例算出两栏像素宽，并把比例限制在「两栏都不小于最小宽度」的区间内。
 *
 * 两栏最小宽是**首选**约束，不是硬约束：当它会把分栏缝的可调区间挤到
 * GROUP_MIN_ADJUSTABLE_BAND 以下（含可用宽装不下两栏最小宽、clamp 区间反转的情况）时，
 * 让位给保底可调区间——「分栏缝始终可用」是组合分栏的既定契约，
 * 宁可让两栏临时窄于 CONVERSATION_MIN_WIDTH，也不能出现"线能拖、两栏不动"的死区。
 */
export function resolveGroupSplitGeometry(
  containerWidth: number,
  ratio: number,
  options: { gap?: number; minPaneWidth?: number } = {},
): GroupSplitGeometry {
  const gap = options.gap ?? GROUP_SPLIT_GAP
  const minPaneWidth = options.minPaneWidth ?? GROUP_MIN_PANE_WIDTH
  const available = Math.max(0, containerWidth - gap)
  if (available <= 0) {
    return { rightWidth: 0, leftWidth: 0, ratio: clampGroupRatio(ratio) }
  }

  const base = clampGroupRatio(ratio)
  // 首选下限 = 两栏最小宽对应的占比；保底下限 = 保住可调区间时的占比。
  // 取两者较小值：容器够宽时完全是前者（两栏都不小于 420），
  // 容器偏窄时由后者接管（区间至少横跨 GROUP_MIN_ADJUSTABLE_BAND，不会锁死）。
  const minPaneShare = minPaneWidth / available
  const lower = Math.min(minPaneShare, (1 - GROUP_MIN_ADJUSTABLE_BAND) / 2)
  const upper = 1 - lower
  const effective = Math.max(lower, Math.min(upper, base))
  const rightWidth = available * effective
  return { rightWidth, leftWidth: available - rightWidth, ratio: effective }
}

export interface GroupCollapseIntent {
  /** 被挤压、正在滑出的一栏 */
  side: TabGroupSide
  /** 这一栏滑出了多少 px（0 = 刚好拖到极限） */
  slide: number
  /** 这一栏的完整宽度（滑满即完全收起） */
  paneWidth: number
  /** 收起进度 0..1（1 = 已完全滑出） */
  progress: number
}

/**
 * 分栏缝拖过「最小栏宽」极限后的收起进度。
 *
 * 滑出量与指针 **1:1**：指针再往左走 1px，被挤压那一栏的右边缘也往左 1px（右栏对称）。
 * 所以拖动过程和拖分栏缝本身完全同感，不会出现“线跑得比手快”。
 * 行程就是这一栏的宽度：边缘被推到容器边缘时正好滑满（progress = 1）。
 * 调用方可以更早磁吸收起（MainArea 在一半处吸附）；拉回去就原路滑回，不收起。
 *
 * 只在栏位已经 clamp 在最小宽度（到达极限）时才返回意图：正常拖宽时两栏宽度跟着指针走，
 * 不会因为渲染滞后一帧就把普通拖动误判成收起手势。
 */
export function resolveGroupCollapseIntent(input: {
  containerWidth: number
  /** 指针相对分栏容器左缘的 x；外拖时可以为负或大于容器宽 */
  pointerX: number
  /** 左栏当前宽度（拖动中会冻结在极限宽度） */
  leftPaneWidth: number
  /** 右栏当前宽度 */
  rightPaneWidth: number
  gap?: number
}): GroupCollapseIntent | null {
  const gap = input.gap ?? GROUP_SPLIT_GAP
  const { containerWidth, leftPaneWidth, rightPaneWidth } = input
  if (containerWidth <= gap || leftPaneWidth <= 0 || rightPaneWidth <= 0) return null
  // 最小栏宽（与渲染同源）：只有已经 clamp 到它的那一栏才可能进入收起手势。
  const minPaneWidth = resolveGroupSplitGeometry(containerWidth, 0, { gap }).rightWidth
  if (minPaneWidth <= 0) return null
  // 栏位边缘当前应该在的位置：左栏 = 指针左侧半个缝隙，右栏 = 指针右侧半个缝隙。
  const leftSlide = leftPaneWidth - (input.pointerX - gap / 2)
  const rightSlide = input.pointerX + gap / 2 - (containerWidth - rightPaneWidth)
  if (leftSlide > 0 && leftPaneWidth <= minPaneWidth + 0.5) {
    const slide = Math.min(leftPaneWidth, leftSlide)
    return { side: 'left', slide, paneWidth: leftPaneWidth, progress: slide / leftPaneWidth }
  }
  if (rightSlide > 0 && rightPaneWidth <= minPaneWidth + 0.5) {
    const slide = Math.min(rightPaneWidth, rightSlide)
    return { side: 'right', slide, paneWidth: rightPaneWidth, progress: slide / rightPaneWidth }
  }
  return null
}

// ===== Atoms =====

/** 当前全部组合；运行期内存态，重启恢复由 main.tsx 读 settings.tabState.groups 写入。 */
export const tabGroupsAtom = atom<TabGroupsState>([])

/** 组合内的左右比例，持久化到 localStorage（与 previewSplitRatioAtom 同款做法） */
export const tabGroupRatioAtom = atomWithStorage<number>('profer-tab-group-ratio', 0.5)

/** 合并手势进行中的共享状态（拖拽中的标签 + 当前悬停的投放侧） */
export const tabGroupDragAtom = atom<TabGroupDragState>({ draggingTabId: null, hoveredPosition: null })

/** 是否存在组合（派生） */
export const hasTabGroupAtom = atom<boolean>((get) => get(tabGroupsAtom).length > 0)
