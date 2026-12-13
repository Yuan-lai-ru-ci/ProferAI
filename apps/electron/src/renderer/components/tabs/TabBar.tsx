/**
 * TabBar — 顶部标签栏
 *
 * 显示所有打开的标签页，支持：
 * - 点击切换标签
 * - 中键关闭标签
 * - 拖拽重排序
 * - 紧凑自适应宽度（溢出时可横向滚动）
 */

import * as React from "react";
import { useLayoutEffect } from "react";
import { useAtom, useAtomValue, useSetAtom, useStore } from "jotai";
import { PluginTopBarEntries } from '@/components/plugins/PluginEntries'
import { resolvePluginPageSurfaceVisibility } from '@profer/plugin-api'
import { installedPluginsAtom } from '@/atoms/plugin-system'
import { Globe2, PanelRight, PanelRightClose, SquareTerminal, Ungroup, Volume2 } from "lucide-react";
import { toast } from "sonner";
import { captureBrowserOpenIntent, createBrowserPage, openBrowserTabManually } from "@/lib/browser-tab";
import { openTerminalTab } from "@/lib/terminal-tab";
import { coreTargetsAtom } from "@/atoms/core-target-atoms";
import {
  tabsAtom,
  activeTabIdAtom,
  tabIndicatorMapAtom,
  closeTab,
  ensureScratchPadTab,
  isMovableSessionTab,
  reorderTabs,
  updateTabTitle,
  tabMruAtom,
  scratchPadOriginTabIdAtom,
  SCRATCH_PAD_ID,
} from "@/atoms/tab-atoms";
import type { TabItem } from "@/atoms/tab-atoms";
import type { SessionIndicatorStatus } from "@/atoms/agent-atoms";
import { currentConversationIdAtom, conversationsAtom } from "@/atoms/chat-atoms";
import {
  agentSessionsAtom,
  agentSessionDraftsAtom,
  agentSessionDraftHtmlAtom,
  agentSidePanelOpenAtom,
  agentWorkspacesAtom,
  currentAgentSessionIdAtom,
  currentAgentWorkspaceIdAtom,
  unviewedCompletedSessionIdsAtom,
  workspaceFilesVersionAtom,
  seenFilesVersionAtom,
} from "@/atoms/agent-atoms";
import { chatTopBarHostAtom } from '@/atoms/chat-topbar-atoms'
import { browserStateMapAtom } from "@/atoms/browser-atoms";
import { previewFilesByTabAtom } from "@/atoms/preview-atoms";
import { appModeAtom } from "@/atoms/app-mode";
import { openFilePanel } from "@/hooks/usePanelAutoLayout";
import { changeWorkSurface, reorderRightWorkspaceTab, showRightWorkTab } from '@/lib/right-workspace';
import {
  clearTabDropHighlights,
  computeTabDropIndex,
  findTabDropTarget,
  isPointInsideTabSurface,
  readTabDropMetrics,
  setTabDropHighlight,
  showTabDropIndicator,
} from '@/lib/tab-surface-drag';
import {
  findTabGroup,
  groupTabIds,
  isGroupActive,
  isGroupEligibleTab,
  isSessionConsistentGroup,
  planGroupDrop,
  resolveGroupDropSide,
  removeTabGroup,
  replaceTabGroup,
  tabGroupsAtom,
  tabGroupDragAtom,
  type TabGroupSide,
} from "@/atoms/tab-group-atoms";
import { panelVisibilityAtom, layoutScopeActiveAtom } from "@/atoms/panel-layout-atoms";
import { automationFormAtom } from "@/atoms/automation-atoms";
import { Button } from "@profer/ui/primitives/button";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@profer/ui/primitives/tooltip";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@profer/ui/primitives/dropdown-menu";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "@profer/ui/primitives/context-menu";
import { WindowControlsHost } from "@/components/WindowControlsTemplate";
import { TabBarItem } from "./TabBarItem";
import { TabGroupItem } from "./TabGroupItem";
import { selectBackgroundAudioSources, selectContextTabs } from "./tab-context";
import { buildTabBarEntries, selectScopeTabIds } from "./tab-close-scope";
import { useSyncActiveTabSideEffects } from "@/hooks/useSyncActiveTabSideEffects";
import { useCloseTab } from "@/hooks/useCloseTab";
import { useMoveTabToNewWindow } from "@/hooks/useMoveTabToNewWindow";
import { detectIsWindows } from "@profer/ui";
import { registerShortcut } from "@/lib/shortcut-registry";
import { cn } from "@/lib/utils";
import { replaceAgentSessionInFreshnessOrder } from "@/lib/agent-session-list";
import { isAgentWorkspaceIdVisible } from "@/lib/product-feature-flags";

import { promoteMru } from "@profer/shared";
import { resolveWindowControlsRightInset } from "@/lib/window-controls-layout";
import {
  TOPBAR_CONTENT_HEIGHT,
  TOPBAR_CONTENT_OFFSET,
  TOPBAR_HEIGHT,
} from "./topbar-layout";

export function TabBar(): React.ReactElement {
  const tabs = useAtomValue(tabsAtom);
  const setTabs = useSetAtom(tabsAtom);
  const [activeTabId, setActiveTabId] = useAtom(activeTabIdAtom);
  const scratchPadOriginTabId = useAtomValue(scratchPadOriginTabIdAtom)
  const setScratchPadOriginTabId = useSetAtom(scratchPadOriginTabIdAtom)
  const agentSessions = useAtomValue(agentSessionsAtom);
  const installedPlugins = useAtomValue(installedPluginsAtom)
  const hasPluginPages = installedPlugins.some((plugin) => plugin.enabled && (plugin.manifest.contributes.pages ?? []).some((page) => resolvePluginPageSurfaceVisibility(page, plugin.pagePlacements?.[page.id], 'tab')))
  // 草稿是全局固定入口，永远排在会话 Tab 之前。
  // 展示层由 selectContextTabs 保证（上下文过滤不丢草稿）；这里再兼一层原子层兜底：
  // 草稿只能靠启动期异步初始化（ScratchPadPersistence / Tab 恢复）注入，任一路径失败或晚到，
  // 入口就会整个消失且点不出来。缺了就补回首位，已存在时不动用户当前顺序。
  React.useEffect(() => {
    if (tabs.some((tab) => tab.id === SCRATCH_PAD_ID)) return;
    setTabs((previous) =>
      previous.some((tab) => tab.id === SCRATCH_PAD_ID)
        ? previous
        : ensureScratchPadTab(previous),
    );
  }, [tabs, setTabs]);

  const contextTabs = React.useMemo(
    () => selectContextTabs(tabs, activeTabId, agentSessions, scratchPadOriginTabId),
    [activeTabId, agentSessions, scratchPadOriginTabId, tabs],
  );
  const indicatorMap = useAtomValue(tabIndicatorMapAtom);
  const setTabMru = useSetAtom(tabMruAtom);
  const isWindows = React.useMemo(() => detectIsWindows(), []);

  // Tab 切换时同步 sidebar 状态
  const appMode = useAtomValue(appModeAtom);
  const setAppMode = useSetAtom(appModeAtom);
  const setCurrentConversationId = useSetAtom(currentConversationIdAtom);
  const setCurrentAgentSessionId = useSetAtom(currentAgentSessionIdAtom);
  const agentWorkspaces = useAtomValue(agentWorkspacesAtom);
  const setCurrentAgentWorkspaceId = useSetAtom(currentAgentWorkspaceIdAtom);
  const setUnviewedCompleted = useSetAtom(unviewedCompletedSessionIdsAtom);
  const setAutomationForm = useSetAtom(automationFormAtom);

  // 统一关闭逻辑：关闭当前会话入口并回到 Scratch Pad，不停止后台 Agent
  const { requestClose, requestCloseMany } = useCloseTab();
  const syncActiveTabSideEffects = useSyncActiveTabSideEffects();
  const moveTabToNewWindow = useMoveTabToNewWindow();
  const store = useStore();

  const workspaceNameBySessionId = React.useMemo(() => {
    const workspaceNameMap = new Map(
      agentWorkspaces.map((workspace) => [workspace.id, workspace.name]),
    );
    const sessionWorkspaceNameMap = new Map<string, string>();
    for (const session of agentSessions) {
      if (!session.workspaceId) continue;
      const workspaceName = workspaceNameMap.get(session.workspaceId);
      if (workspaceName) sessionWorkspaceNameMap.set(session.id, workspaceName);
    }
    return sessionWorkspaceNameMap;
  }, [agentSessions, agentWorkspaces]);

  const automationSessionIds = React.useMemo(() => {
    const ids = new Set<string>();
    for (const s of agentSessions) {
      // 委派来源优先：同时带委派与定时任务来源时不算定时任务（#993）
      if (s.sourceAutomationId && !s.sourceDelegationId) ids.add(s.id);
    }
    return ids;
  }, [agentSessions]);

  // 点击工作区创建的项目 draft 会话不应一直占用标签栏。
  // 只有离开它、且输入框没有任何未发送文字时才移除标签入口；会话本身仍留在
  // 主进程以便下次点击同一工作区复用。用上一枚 active tab 统一覆盖顶栏、侧栏和快捷切换器。
  const previousActiveTabRef = React.useRef<TabItem | null>(null);
  React.useEffect(() => {
    const activeTab = activeTabId
      ? tabs.find((tab) => tab.id === activeTabId)
      : undefined;
    if (activeTab)
      setTabMru((previous) => promoteMru(previous, activeTab.sessionId));
  }, [activeTabId, setTabMru, tabs]);

  React.useEffect(() => {
    const currentTab = activeTabId
      ? (tabs.find((tab) => tab.id === activeTabId) ?? null)
      : null;
    const previousTab = previousActiveTabRef.current;
    previousActiveTabRef.current = currentTab;
    if (
      !previousTab ||
      !currentTab ||
      previousTab.sessionId === currentTab.sessionId ||
      currentTab.type === 'scratch'
    )
      return;

    const previousSession = agentSessions.find(
      (session) => session.id === previousTab.sessionId,
    );
    if (!previousSession?.draft) return;

    // 自动关闭只在离开标签时判断一次；不要订阅输入草稿 Map，避免用户每敲一个字
    // 都让整个 TabBar（以及所有标签项）重渲染。
    const markdownDraft =
      store.get(agentSessionDraftsAtom).get(previousSession.id)?.trim() ?? "";
    // TipTap 的纯空段落不算输入；其余富文本按文本内容判断，避免空编辑器阻止自动收起。
    const htmlText = (
      store.get(agentSessionDraftHtmlAtom).get(previousSession.id) ?? ""
    )
      .replace(/<[^>]*>/g, "")
      .replace(/&nbsp;/g, " ")
      .trim();
    if (markdownDraft || htmlText) return;

    const sessionTab = tabs.find(
      (tab) => tab.type === "agent" && tab.sessionId === previousSession.id,
    );
    if (sessionTab) requestClose(sessionTab.id);
  }, [activeTabId, agentSessions, requestClose, store, tabs]);

  // 拖拽状态
  /** 进行中的标签排序的取消句柄（合并手势中途接管时调用） */
  const sortCancelRef = React.useRef<(() => void) | null>(null);
  const dragState = React.useRef<{
    dragging: boolean;
    tabId: string;
    startX: number;
    startY: number;
    lastX: number;
    pointerOffsetX: number;
    latestX: number;
    /** 拖动主区工作标签时，指针是否落在右栏标签带上。 */
    dropSurface: 'right' | null;
    /** 右栏标签带内的插入位置（尚未扣除被拖项）。 */
    dropIndex: number | null;
  } | null>(null);
  const dragSettleCleanupRef = React.useRef<ReturnType<
    typeof setTimeout
  > | null>(null);

  const handleActivate = React.useCallback(
    (tabId: string) => {
      const tab = tabs.find((t) => t.id === tabId);
      if (!tab) return;
      if (tab.id === SCRATCH_PAD_ID && activeTabId !== SCRATCH_PAD_ID) {
        const currentTab = tabs.find((candidate) => candidate.id === activeTabId)
        if (currentTab && currentTab.type !== 'scratch') setScratchPadOriginTabId(currentTab.id)
      }
      if (tab.type === "agent" || tab.type === "preview") {
        const session = agentSessions.find((s) => s.id === tab.sessionId);
        if (!isAgentWorkspaceIdVisible(session?.workspaceId, agentWorkspaces)) return;
      }

      if (tab.workSurface === 'right') {
        if (showRightWorkTab(store, tab)) {
          if (tab.browserTabId) void window.electronAPI.selectAgentBrowserTab({ sessionId: tab.sessionId, tabId: tab.browserTabId }).catch(() => undefined);
          return;
        }
        if (!changeWorkSurface(store, tab.id, 'main')) return;
      }

      // 原生 WebContentsView 位于 renderer DOM 之上，不能等 React 重渲染后再隐藏：
      // 顶栏切换标签的瞬间，旧网页可能仍覆盖新 TabBar，甚至继续拦截鼠标命中。
      // 先同步切换主进程的前台浏览器所有权；新的 BrowserViewport 发布布局后再显示目标网页。
      const pluginApi = (window.electronAPI as Partial<typeof window.electronAPI>)
      const activePluginTab = tab.type === "plugin" && tab.pluginId && tab.pluginPageId
        ? { pluginId: tab.pluginId, pageId: tab.pluginPageId, instance: tab.pluginScope === 'session' ? { kind: 'tab' as const, sessionId: tab.sessionId } : { kind: 'tab' as const } }
        : null
      const hidePluginView = pluginApi.hidePluginView
      if (typeof hidePluginView === 'function') {
        for (const candidate of tabs) {
          if (candidate.type === 'plugin' && candidate.pluginId && candidate.pluginPageId
            && (!activePluginTab || candidate.id !== tab.id)) {
            void hidePluginView(candidate.pluginId, candidate.pluginPageId, candidate.pluginScope === 'session' ? { kind: 'tab', sessionId: candidate.sessionId } : { kind: 'tab' }).catch(() => undefined)
          }
        }
      }
      const setForeground = (
        window.electronAPI as Partial<typeof window.electronAPI>
      ).setAgentBrowserForeground;
      if (typeof setForeground === "function") {
        // agent / 预览 / 浏览器 Tab 都绑定在 agent 会话上，必须同步声明前台所有权。
        // 只认 agent 会导致点击浏览器 Tab 把前台置成 null，而 MainArea 的同步 effect
        // 以 browserSessionId 为依赖、同会话内切换不重跑，null 永久滞留 →
        // 主进程对所有布局算出 visible=false，网页无论如何不渲染。
        const foregroundSession = tab.type === "agent" || tab.type === "preview" || tab.type === "browser" || tab.type === "terminal"
          ? tab.sessionId
          : null;
        setForeground(foregroundSession);
      }
      // 浏览器页 Tab：激活 = 切换主进程当前页（原生视口按激活页渲染）
      if (tab.type === "browser" && tab.browserTabId) {
        const browserState = store.get(browserStateMapAtom).get(tab.sessionId);
        if (browserState?.activeTabId !== tab.browserTabId) {
          const select = (window.electronAPI as Partial<typeof window.electronAPI>).selectAgentBrowserTab;
          if (typeof select === "function") {
            void select({ sessionId: tab.sessionId, tabId: tab.browserTabId }).catch(() => undefined);
          }
        }
      }
      setActiveTabId(tabId);
      setTabMru((previous) => promoteMru(previous, tab.sessionId));
      // 点击任意 tab 都关闭定时任务编辑表单（overlay 否则会盖在内容区上）
      setAutomationForm({ open: false, draft: null });

      if (tab.type === "plugin") {
        if (tab.pluginScope === 'session') {
          const ownerTab = tabs.find((candidate) => (candidate.type === 'chat' || candidate.type === 'agent') && candidate.sessionId === tab.sessionId)
          if (ownerTab?.type === 'chat') {
            setAppMode("chat")
            setCurrentConversationId(tab.sessionId)
            setCurrentAgentSessionId(null)
            setCurrentAgentWorkspaceId(null)
          } else {
            setAppMode("agent")
            setCurrentConversationId(null)
            setCurrentAgentSessionId(tab.sessionId)
            const session = agentSessions.find((candidate) => candidate.id === tab.sessionId)
            if (session?.workspaceId) setCurrentAgentWorkspaceId(session.workspaceId)
          }
        } else {
          setAppMode("scratch")
          setCurrentConversationId(null)
          setCurrentAgentSessionId(null)
          setCurrentAgentWorkspaceId(null)
        }
      } else if (tab.type === "chat") {
        setAppMode("chat");
        setCurrentConversationId(tab.sessionId);
      } else if (tab.type === "browser") {
        // 声音入口也能从 Chat / 草稿跳入另一会话，不能只切 activeTab 而留下原会话上下文。
        syncActiveTabSideEffects(tab);
      } else if (tab.type === "agent" || tab.type === "preview") {
        setAppMode("agent");
        setCurrentAgentSessionId(tab.sessionId);

        // 用户打开查看后只清除未读角标；是否完成由用户通过对勾确认。
        setUnviewedCompleted((prev) => {
          if (!prev.has(tab.sessionId)) return prev;
          const next = new Set(prev);
          next.delete(tab.sessionId);
          return next;
        });

        const session = agentSessions.find((s) => s.id === tab.sessionId);
        if (session?.workspaceId) {
          setCurrentAgentWorkspaceId(session.workspaceId);
          window.electronAPI
            .updateSettings({
              agentWorkspaceId: session.workspaceId,
            })
            .catch(console.error);
        }
      } else if (tab.type === "scratch") {
        // 草稿只替换主区内容，不清除进入前的会话与工作区上下文。
        return;
      } else if (tab.type === "tutorial" || tab.type === "frp-guide") {
        setCurrentConversationId(null);
        // 文档页沿用 Agent 模式时保留右侧文件面板。
        if (appMode !== "agent") {
          setCurrentAgentSessionId(null);
        }
      }
    },
    [
      setActiveTabId,
      setAutomationForm,
      setTabMru,
      tabs,
      agentSessions,
      agentWorkspaces,
      appMode,
      setAppMode,
      setCurrentConversationId,
      setCurrentAgentSessionId,
      setCurrentAgentWorkspaceId,
      setUnviewedCompleted,
      setScratchPadOriginTabId,
      syncActiveTabSideEffects,
      activeTabId,
    ],
  );

  const handleDragStart = React.useCallback(
    (tabId: string, e: React.PointerEvent) => {
      if (e.button !== 0) return; // 只处理左键
      const idx = tabs.findIndex((t) => t.id === tabId);
      if (idx === -1) return;

      if (dragSettleCleanupRef.current !== null) {
        clearTimeout(dragSettleCleanupRef.current);
        dragSettleCleanupRef.current = null;
      }
      const tabNode = document.querySelector<HTMLElement>(
        `[data-tab-id="${CSS.escape(tabId)}"]`,
      );
      const tabRect = tabNode?.getBoundingClientRect();
      dragState.current = {
        dragging: false,
        tabId,
        startX: e.clientX,
        startY: e.clientY,
        lastX: e.clientX,
        pointerOffsetX: tabRect ? e.clientX - tabRect.left : 0,
        latestX: e.clientX,
        dropSurface: null,
        dropIndex: null,
      };
      clearTabDropHighlights();

      const getNaturalTabLeft = (node: HTMLElement): number => {
        const offsetParent = node.offsetParent as HTMLElement | null;
        if (!offsetParent) return node.getBoundingClientRect().left;
        const parentRect = offsetParent.getBoundingClientRect();
        return parentRect.left + node.offsetLeft - offsetParent.scrollLeft;
      };

      const applyDraggedTransform = (): void => {
        const current = dragState.current;
        if (!current?.dragging) return;
        const node = document.querySelector<HTMLElement>(
          `[data-tab-id="${CSS.escape(current.tabId)}"]`,
        );
        if (!node) return;
        const left = current.latestX - current.pointerOffsetX;
        const dx = left - getNaturalTabLeft(node);
        node.dataset.tabDragging = "true";
        node.style.transition = "none";
        node.style.transform = `translate3d(${dx}px, 0, 0)`;
        node.style.willChange = "transform";
        node.style.zIndex = "20";
      };

      let pendingMove: PointerEvent | null = null;
      let moveFrame: number | null = null;

      const processMove = (me: PointerEvent): void => {
        const current = dragState.current;
        if (!current) return;

        const dx = Math.abs(me.clientX - current.startX);
        const dy = Math.abs(me.clientY - current.startY);
        if (!current.dragging && Math.max(dx, dy) <= 5) return;
        current.dragging = true;
        current.latestX = me.clientX;
        me.preventDefault();
        applyDraggedTransform();

        // 主区工作标签向右拖到右栏标签带：停止主区排序，改为右栏插入位置提示。
        // 只有预览/浏览器页具备跨栏语义；会话标签拖到右栏没有归属，不显示落点。
        const draggedTab = tabs.find((tab) => tab.id === current.tabId);
        const canDropRight = draggedTab?.type === 'preview' || draggedTab?.type === 'browser' || draggedTab?.type === 'terminal';
        const rightSurface = canDropRight ? findTabDropTarget('right') : null;
        if (rightSurface && isPointInsideTabSurface(rightSurface, me.clientX, me.clientY, 4)) {
          current.lastX = me.clientX;
          if (current.dropSurface !== 'right') {
            clearTabDropHighlights();
            setTabDropHighlight(rightSurface, true);
            current.dropSurface = 'right';
          }
          const metrics = readTabDropMetrics(rightSurface, '[data-right-tab-id]');
          const dropIndex = computeTabDropIndex(metrics, me.clientX);
          current.dropIndex = dropIndex;
          showTabDropIndicator(rightSurface, metrics, dropIndex);
          return;
        }
        if (current.dropSurface === 'right') {
          clearTabDropHighlights();
          current.dropSurface = null;
          current.dropIndex = null;
        }

        // 只根据拖动标签的视觉中心与相邻标签中心线比较，不再用 elementFromPoint。
        // 这样拖动长标签时，即使它暂时覆盖了其他标签，也不会被自己的命中区域反复触发交换。
        const movementX = me.clientX - current.lastX;
        current.lastX = me.clientX;
        if (Math.abs(movementX) < 0.5) return;

        const draggedNode = document.querySelector<HTMLElement>(
          `[data-tab-id="${CSS.escape(current.tabId)}"]`,
        );
        if (!draggedNode) return;
        const draggedCenter =
          me.clientX - current.pointerOffsetX + draggedNode.offsetWidth / 2;
        const direction = movementX < 0 ? -1 : 1;

        setTabs((previous) => {
          const fromIndex = previous.findIndex(
            (tab) => tab.id === current.tabId,
          );
          const toIndex = fromIndex + direction;
          const targetTab = previous[toIndex];
          if (fromIndex === -1 || !targetTab || targetTab.id === current.tabId)
            return previous;

          const targetNode = document.querySelector<HTMLElement>(
            `[data-tab-id="${CSS.escape(targetTab.id)}"]`,
          );
          if (!targetNode) return previous;
          const targetCenter =
            getNaturalTabLeft(targetNode) + targetNode.offsetWidth / 2;
          const crossedTargetCenter =
            direction < 0
              ? draggedCenter <= targetCenter
              : draggedCenter >= targetCenter;
          if (!crossedTargetCenter) return previous;

          return reorderTabs(previous, fromIndex, toIndex);
        });
        // React 提交新顺序后，重新按新的自然位置计算偏移；否则长标签换位后
        // 旧 transform 会残留一帧，造成被拖标签短暂跳一下。
        applyDraggedTransform();
        requestAnimationFrame(applyDraggedTransform);
      };

      // pointermove 可能高于屏幕刷新率；每帧只处理最后一个位置，避免重复布局读写。
      const handleMove = (me: PointerEvent): void => {
        pendingMove = me;
        if (moveFrame !== null) return;
        moveFrame = requestAnimationFrame(() => {
          moveFrame = null;
          const latestMove = pendingMove;
          pendingMove = null;
          if (latestMove) processMove(latestMove);
        });
      };

      /** 让被拖标签回到自然位置（松手回落 / 中途取消共用） */
      const settleDraggedNode = (tabId: string): void => {
        const node = document.querySelector<HTMLElement>(
          `[data-tab-id="${CSS.escape(tabId)}"]`,
        );
        if (!node) return;
        node.style.transition =
          "transform 180ms cubic-bezier(0.22, 1, 0.36, 1)";
        node.style.transform = "translate3d(0, 0, 0)";
        node.style.willChange = "transform";
        if (dragSettleCleanupRef.current !== null)
          clearTimeout(dragSettleCleanupRef.current);
        dragSettleCleanupRef.current = setTimeout(() => {
          node.dataset.tabDragging = "";
          node.style.transition = "";
          node.style.transform = "";
          node.style.willChange = "";
          node.style.zIndex = "";
          dragSettleCleanupRef.current = null;
        }, 200);
      };

      const detachListeners = (): void => {
        document.removeEventListener("pointermove", handleMove);
        document.removeEventListener("pointerup", handleUp);
        document.removeEventListener("pointercancel", handleUp);
      };

      const handleUp = (): void => {
        detachListeners();
        sortCancelRef.current = null;
        if (moveFrame !== null) {
          cancelAnimationFrame(moveFrame);
          moveFrame = null;
        }
        // 松手前的最后一个 pointermove 仍需完成处理，避免鼠标刚越过中心线就松手时漏排一次。
        const latestMove = pendingMove;
        pendingMove = null;
        if (latestMove) processMove(latestMove);

        const current = dragState.current;
        if (current?.dragging && current.dropSurface === 'right') {
          const tab = tabs.find((item) => item.id === current.tabId);
          if (tab && (tab.type === 'preview' || tab.type === 'browser' || tab.type === 'terminal')) {
            if (showRightWorkTab(store, tab)) {
              if (current.dropIndex !== null) reorderRightWorkspaceTab(store, tab.id, current.dropIndex);
            } else {
              toast.info("当前无法移到右栏，请检查窗口宽度或是否仍在编辑");
            }
          }
        }
        clearTabDropHighlights();
        if (current?.dragging) settleDraggedNode(current.tabId);
        dragState.current = null;
      };

      // 中途取消：排序已触发后合并手势接管时调用，避免两个手势同时生效。
      // 注意：已经发生的顺序调换不回滚（标签可能已移动一格），但不会再继续跟随指针。
      sortCancelRef.current = (): void => {
        detachListeners();
        sortCancelRef.current = null;
        if (moveFrame !== null) {
          cancelAnimationFrame(moveFrame);
          moveFrame = null;
        }
        pendingMove = null;
        const current = dragState.current;
        clearTabDropHighlights();
        if (current?.dragging) settleDraggedNode(current.tabId);
        dragState.current = null;
      };

      document.addEventListener("pointermove", handleMove);
      document.addEventListener("pointerup", handleUp);
      document.addEventListener("pointercancel", handleUp);
    },
    [setTabs, tabs, store],
  );

  React.useEffect(() => {
    return () => {
      if (dragSettleCleanupRef.current !== null) {
        clearTimeout(dragSettleCleanupRef.current);
      }
    };
  }, []);

  if (contextTabs.length === 0)
    return (
      <div
        className="topbar-editorial relative tabbar-bg"
        data-tab-surface="main"
        style={{ height: TOPBAR_HEIGHT }}
      >
        <div
          className="topbar-drag-surface absolute inset-y-0 left-0 titlebar-drag-region"
          style={{ right: resolveWindowControlsRightInset(isWindows) }}
        />
      </div>
    );

  return (
    <>
      <TabBarInner
        tabs={contextTabs}
        activeTabId={activeTabId}
        streamingMap={indicatorMap}
        workspaceNameBySessionId={workspaceNameBySessionId}
        automationSessionIds={automationSessionIds}
        hasPluginPages={hasPluginPages}
        onActivate={handleActivate}
        onClose={requestClose}
        onCloseMany={(tabIds, activateTabId) => requestCloseMany(tabIds, { activateTabId })}
        onDragStart={handleDragStart}
        onMoveToNewWindow={moveTabToNewWindow}
        onCancelSort={() => sortCancelRef.current?.()}
      />
    </>
  );
}

/** 条目查不到范围时的占位（组合刚被解散等瞬态），避免每次渲染新建对象 */
const EMPTY_CLOSE_SCOPE: { others: string[]; right: string[] } = { others: [], right: [] };

/** 内部组件：管理全局 hover 状态，确保同一时刻只有一个预览面板 */
function TabBarInner({
  tabs,
  activeTabId,
  streamingMap,
  workspaceNameBySessionId,
  automationSessionIds,
  hasPluginPages,
  onActivate,
  onClose,
  onCloseMany,
  onDragStart,
  onCancelSort,
  onMoveToNewWindow,
}: {
  tabs: TabItem[];
  activeTabId: string | null;
  streamingMap: Map<string, SessionIndicatorStatus>;
  workspaceNameBySessionId: Map<string, string>;
  automationSessionIds: Set<string>;
  hasPluginPages: boolean;
  onActivate: (tabId: string) => void;
  onClose: (tabId: string) => void;
  /** 批量关闭（右键「关闭其他 / 关闭右侧」）：一次提交，落点回到被右键的条目 */
  onCloseMany: (tabIds: readonly string[], activateTabId: string) => void;
  onDragStart: (tabId: string, e: React.PointerEvent) => void;
  /** 取消进行中的标签排序（合并手势中途接管时调用） */
  onCancelSort: () => void;
  /** 把会话 Tab 移到独立主窗口 */
  onMoveToNewWindow: (tabId: string) => void;
}): React.ReactElement {
  const agentSessions = useAtomValue(agentSessionsAtom);
  const allTabs = useAtomValue(tabsAtom);
  const previewFiles = useAtomValue(previewFilesByTabAtom);
  const browserStateMap = useAtomValue(browserStateMapAtom);
  const audioSources = React.useMemo(() => selectBackgroundAudioSources(allTabs, tabs, browserStateMap),
    [allTabs, tabs, browserStateMap]);
  const pageForTab = (tab: TabItem | null) => tab?.type === "browser" && tab.browserTabId
    ? browserStateMap.get(tab.sessionId)?.tabs.find((page) => page.tabId === tab.browserTabId)
    : undefined;

  const [hoveredTabId, setHoveredTabId] = React.useState<string | null>(null);
  const store = useStore();
  const setTabMru = useSetAtom(tabMruAtom);
  const setTabs = useSetAtom(tabsAtom);
  const setAgentSessions = useSetAtom(agentSessionsAtom);
  const setConversations = useSetAtom(conversationsAtom);
  const setChatHost = useSetAtom(chatTopBarHostAtom);
  const chatHostRef = React.useCallback((element: HTMLDivElement | null) => {
    const conversationId = element?.dataset.conversationId;
    setChatHost(element && conversationId ? { conversationId, element } : null);
  }, [setChatHost]);
  const [isLeaving, setIsLeaving] = React.useState(false);
  const enterTimerRef = React.useRef<ReturnType<typeof setTimeout>>();
  const leaveTimerRef = React.useRef<ReturnType<typeof setTimeout>>();
  const fadeTimerRef = React.useRef<ReturnType<typeof setTimeout>>();
  const isWindows = React.useMemo(() => detectIsWindows(), []);

  const [isPanelOpen, setSidePanelOpen] = useAtom(agentSidePanelOpenAtom);
  const isLocalCore = useAtomValue(coreTargetsAtom).currentId === 'local';
  const filesVersion = useAtomValue(workspaceFilesVersionAtom);
  const seenFilesVersion = useAtomValue(seenFilesVersionAtom);
  const hasFileChanges = filesVersion > seenFilesVersion;
  const activeTab = React.useMemo(
    () => tabs.find((t) => t.id === activeTabId),
    [tabs, activeTabId],
  );
  const activeChatSessionId = activeTab?.type === "chat" ? activeTab.sessionId : null;
  const [tabGroups, setTabGroups] = useAtom(tabGroupsAtom);
  // 旧组合可能有成员被当前上下文过滤。只有全部非空成员都在 rail 才显示整组操作。
  const railGroups = React.useMemo(() => {
    const visible = new Set(tabs.map(tab => tab.id));
    return tabGroups.filter(group => groupTabIds(group).every(id => visible.has(id)));
  }, [tabs, tabGroups]);
  const activeGroup = findTabGroup(railGroups, activeTabId);
  // 顶栏右侧工具是「会话上下文」动作，不是「会话 Tab」动作：
  // 预览/浏览器等工作 Tab 激活时，入口仍归口到其宿主会话，不能凭空消失。
  const activeSessionId = !activeTab
    ? null
    : (activeTab.type === 'chat' || activeTab.type === 'agent' || activeTab.type === 'preview' || activeTab.type === 'browser' || activeTab.type === 'terminal' || (activeTab.type === 'plugin' && activeTab.pluginScope === 'session'))
      ? activeTab.sessionId
      : null
  const activeAgentSessionId = !activeTab
    ? null
    : activeTab.type === "agent"
      ? activeTab.sessionId
      : (activeTab.type === "preview" || activeTab.type === "browser" || activeTab.type === "terminal") &&
          agentSessions.some((session) => session.id === activeTab.sessionId)
        ? activeTab.sessionId
        : null;
  // 实际可见性（B = 展开意图 A && 窗口足够），由 usePanelAutoLayout 统一计算
  const visibility = useAtomValue(panelVisibilityAtom);
  const filePanelVisible = visibility.filePanel;
  // 文件栏开关跨会话保留；草稿沿用来源模式，Chat 等非 Agent 上下文不会实际渲染右侧栏。
  // 不能因此让 TabBar 隐藏窗口控制按钮或预留不存在的侧栏空间。
  const rightSidePanelIsVisible = useAtomValue(layoutScopeActiveAtom) && filePanelVisible && !!activeAgentSessionId;
  // 顶栏入口打开或聚焦页面，右键可新建一页。
  // 每页一个浏览器 Tab 后「浏览器 Tab」是一组页：首个页 Tab 用于入口聚焦，
  // 「正在展示」指激活的本来就是该会话的浏览器页 Tab。右栏工作页不进顶栏上下文，按全量查找。
  const activeBrowserTab = activeAgentSessionId
    ? allTabs.find((t) => t.type === "browser" && t.sessionId === activeAgentSessionId) ?? null
    : null;
  const activeIsSessionBrowserPage = activeTab?.type === "browser" && activeTab.sessionId === activeAgentSessionId;
  // 浏览器页 Tab 正在展示时收起入口；存在但未激活时高亮提示「浏览器还在后台运行」
  const showBrowserButton = Boolean(
    activeAgentSessionId && !activeIsSessionBrowserPage,
  );
  const browserBackgroundActive = Boolean(
    activeAgentSessionId && !activeIsSessionBrowserPage &&
      (activeBrowserTab || browserStateMap.get(activeAgentSessionId)?.tabs.length),
  );
  // MainArea 的右边界会随着右侧文件面板提前结束；
  // 这种情况下窗口控制按钮已经不在当前 TabBar 内，工具组应贴近 MainArea 右缘。
  const hasRightSideContent = rightSidePanelIsVisible;
  // 窗口按钮和顶栏入口共用同一块弹性操作面板；窗口按钮被右侧面板接管时，
  // 面板只保留工具入口，不再预留固定的 132px 空洞。
  const showTabBarWindowControls =
    isWindows && !hasRightSideContent;
  const togglePanel = React.useCallback(() => {
    if (!activeAgentSessionId) return;
    if (isPanelOpen) {
      // A=true（可能被迫收起或可见）→ 点击取消展开意图
      setSidePanelOpen(false);
    } else {
      // A=false 手动收起 → 点击打开意图；窗口不足时仅不可见并 toast，A 保持 true
      openFilePanel();
    }
}, [activeAgentSessionId, isPanelOpen, setSidePanelOpen]);

  const openBrowser = React.useCallback(async () => {
    if (!activeAgentSessionId) return;
    const open = (window.electronAPI as Partial<typeof window.electronAPI>)
      .openAgentBrowser;
    if (typeof open !== "function") return;
    // 用户明确点击打开时，即使主进程刚热重启、前台所有权状态已丢失，也先同步声明当前会话。
    // 不能只依赖 MainArea 的会话切换 effect：当前 sessionId 未变化时它不会再次执行。
    const setForeground = (
      window.electronAPI as Partial<typeof window.electronAPI>
    ).setAgentBrowserForeground;
    if (typeof setForeground === "function")
      setForeground(activeAgentSessionId);
    const intent = captureBrowserOpenIntent(store, activeAgentSessionId);
    try {
      const state = await open(activeAgentSessionId);
      // 显式点击入口才激活网页，普通状态推送只登记页签。
      openBrowserTabManually(store, activeAgentSessionId, state, undefined, intent);
    } catch (error) {
      toast.error("打开受管浏览器失败", { description: error instanceof Error ? error.message : undefined });
    }
  }, [activeAgentSessionId, store]);

  // 浏览器图标在浏览器 Tab 未展示时出现：存在后台浏览器 Tab → 点击聚焦；不存在 → 打开。
  const toggleBrowser = React.useCallback(() => {
    if (!activeAgentSessionId) return;
    if (activeBrowserTab) {
      // 已有页 Tab：走统一激活路径（handleActivate 内含主进程激活页同步）
      onActivate(activeBrowserTab.id);
    } else {
      void openBrowser();
    }
  }, [activeAgentSessionId, activeBrowserTab, openBrowser, onActivate]);

  // ===== 组合 tab =====
  // 唯一创建入口是手势：把标签向下拖出标签栏，在主区左右投放区选位置。
  // 顶栏只在"已处于左右双栏"时提供一个解散按钮（常态不显示任何入口按钮）。
  const setTabGroupDrag = useSetAtom(tabGroupDragAtom);

  // 每个组合在顶栏的锚点：成员中在 tabsAtom 里靠前的那个，另一个折叠隐藏。
  const groupAnchorByMemberId = React.useMemo(() => {
    const result = new Map<string, string>();
    for (const group of railGroups) {
      const present = groupTabIds(group)
        .map((id) => ({ id, index: tabs.findIndex((tab) => tab.id === id) }))
        .filter((entry) => entry.index >= 0)
        .sort((a, b) => a.index - b.index);
      const anchor = present[0]?.id;
      if (!anchor) continue;
      for (const memberId of groupTabIds(group)) result.set(memberId, anchor);
    }
    return result;
  }, [railGroups, tabs]);

  const dissolveGroup = React.useCallback((group: ReturnType<typeof findTabGroup>) => {
    setTabGroups((previous) => removeTabGroup(previous, group));
  }, [setTabGroups]);

  // 右键批量关闭的作用范围：按顶栏的「渲染条目」算（组合折叠成一个条目），而不是按数组下标——
  // 组合成员可能不相邻，按下标会把视觉上位于左边的成员算成右侧（见 tab-close-scope）。
  const closeScopeByEntryId = React.useMemo(() => {
    const entries = buildTabBarEntries(tabs, railGroups);
    const result = new Map<string, { others: string[]; right: string[] }>();
    for (const entry of entries) {
      result.set(entry.id, {
        others: selectScopeTabIds(entries, entry.id, "others"),
        right: selectScopeTabIds(entries, entry.id, "right"),
      });
    }
    return result;
  }, [tabs, railGroups]);

  /** 批量关闭：范围为空时菜单已置灰，这里再挡一层，避免空提交。 */
  const closeInScope = React.useCallback(
    (tabId: string, scope: "others" | "right") => {
      const targets = closeScopeByEntryId.get(tabId)?.[scope] ?? [];
      if (targets.length === 0) return;
      onCloseMany(targets, tabId);
    },
    [closeScopeByEntryId, onCloseMany],
  );

  // 关闭整组：两个标签都关闭（运行中的会话仍按既有语义保留在后台）
  const closeGroup = React.useCallback((group: ReturnType<typeof findTabGroup>) => {
    if (!group) return;
    setTabGroups((previous) => removeTabGroup(previous, group));
    for (const tabId of groupTabIds(group)) onClose(tabId);
  }, [onClose, setTabGroups]);

  const filePanelActionLabel = rightSidePanelIsVisible ? '收起文件面板' : isPanelOpen ? '取消展开文件面板' : '打开文件面板';
  const topBarTools: TopBarTool[] = [
    {
      id: "background-audio",
      visible: audioSources.length > 0,
      element: <BackgroundAudioButton sources={audioSources} onActivate={onActivate} />,
    },
    {
      id: "new-terminal",
      visible: activeAgentSessionId !== null && isLocalCore,
      label: "新建终端",
      tooltip: "新建终端",
      icon: <SquareTerminal className="size-3.5" />,
      onClick: () => {
        if (activeAgentSessionId) openTerminalTab(store, activeAgentSessionId);
      },
    },
    {
      id: "managed-browser",
      // 工具优先于标签：浏览器分栏压窄会话区时仍保留完整入口，标签区自行滚动压缩。
      visible: showBrowserButton,
      label: "打开受管浏览器",
      tooltip: "打开受管浏览器",
      icon: <Globe2 className="size-3.5" />,
      onClick: toggleBrowser,
      contextAction: {
        label: "新建浏览器页",
        onSelect: () => {
          if (!activeAgentSessionId) return;
          void createBrowserPage(store, activeAgentSessionId).catch((error: unknown) => {
            toast.error('无法新建浏览器页', { description: error instanceof Error ? error.message : String(error) });
          });
        },
      },
      // 浏览器 Tab 存在但未激活：高亮提示浏览器还在后台
      highlighted: browserBackgroundActive,
    },
    {
      id: "file-panel",
      visible: activeAgentSessionId !== null,
      label: filePanelActionLabel,
      tooltip: `${filePanelActionLabel} (${navigator.platform.includes("Mac") ? "⌘⇧B" : "Ctrl+Shift+B"})`,
      icon: rightSidePanelIsVisible ? <PanelRightClose className="size-3.5" /> : <PanelRight className="size-3.5" />,
      onClick: togglePanel,
      badge: !rightSidePanelIsVisible && hasFileChanges ? (
        <span className="absolute right-1 top-1 size-[6px] rounded-full bg-primary ring-2 ring-[hsl(var(--control-surface))]" />
      ) : undefined,
    },
    {
      id: "plugin-pages",
      visible: activeSessionId !== null && hasPluginPages,
      element: <PluginTopBarEntries />,
    },
    {
      id: "tab-group",
      // 只在左右双栏（组合）状态下出现：常态不提供入口按钮，创建入口只有"把标签向下拖"手势。
      visible: !!activeGroup,
      label: "解散组合",
      tooltip: "解散当前组合（两个标签都保留）",
      icon: <Ungroup className="size-3.5" />,
      onClick: () => dissolveGroup(activeGroup),
    },
  ];
  React.useEffect(() => {
    return registerShortcut("toggle-right-panel", togglePanel);
  }, [togglePanel]);

  // 滚动容器 ref
  const scrollRef = React.useRef<HTMLDivElement>(null);
  const topbarContentRef = React.useRef<HTMLDivElement>(null);
  const visibleTopBarToolIds = topBarTools
    .filter((tool) => tool.visible)
    .map((tool) => tool.id)
    .join("|");

  // 右侧控件是独立浮层；滚动区只预留它的实际宽度，避免两个矩形布局盒硬拼接。
  React.useLayoutEffect(() => {
    const content = topbarContentRef.current;
    if (!content) return;

    const updateActionsWidth = (): void => {
      const actions = content.querySelector<HTMLElement>(".topbar-actions-slot");
      if (!actions) {
        content.style.removeProperty("--topbar-actions-width");
        return;
      }
      content.style.setProperty("--topbar-actions-width", `${actions.offsetWidth}px`);
    };

    updateActionsWidth();
    const observer = new ResizeObserver(updateActionsWidth);
    observer.observe(content);
    const actions = content.querySelector<HTMLElement>(".topbar-actions-slot");
    if (actions) observer.observe(actions);
    return () => observer.disconnect();
  }, [visibleTopBarToolIds, showTabBarWindowControls, activeChatSessionId]);

  // Tab ??????????????????????????????
  // ????????????? flex-shrink ????????
  type TabCompressionLevel = "full" | "title-only";
  const [tabCompressionLevel, setTabCompressionLevel] =
    React.useState<TabCompressionLevel>("full");
  const fullTabsWidthRef = React.useRef<number | null>(null);
  const tabLayoutKey = tabs
    .map((tab) => `${tab.id}:${tab.type}:${tab.title}`)
    .join("|");

  // 标签条内的拖拽/非拖拽矩形全部按「实测几何」摆放，标签自己不再声明 no-drag。
  //
  // 原因：横向滚动会把滚出视口的标签留在负坐标的布局盒上（实测视口 300..666 时首个标签盒
  // 落在 -51..-14），这些盒子带 no-drag，就一路盖到左侧栏顶部，把侧栏那条 drag strip 从
  // 窗口命中区里减掉——标签一多，侧栏顶部就拖不动窗口。Chromium 合成拖拽区时不套祖先的
  // overflow 裁剪、也不看 z-index，所以只能在几何上保证标签条里没有越界的 no-drag 矩形。
  //
  // 于是这一层量两个宽度：
  //   --topbar-tabs-used  标签实际占用的宽度（按视口右缘截断）→ 标签区 no-drag 覆盖层
  //   --topbar-drag-tail  最后一个标签右缘到视口右缘的空档 → 拖拽层
  // 两者都不越出视口，标签铺满时空档为 0（那里本来也没有可拖的空白）。
  React.useLayoutEffect(() => {
    const content = topbarContentRef.current;
    const el = scrollRef.current;
    if (!content || !el) return;

    const updateDragTail = (): void => {
      const viewport = el.getBoundingClientRect();
      const last = el.lastElementChild as HTMLElement | null;
      if (!last) {
        content.style.setProperty("--topbar-drag-tail", "0px");
        content.style.setProperty("--topbar-tabs-used", "0px");
        return;
      }
      // 用最后一个标签的右缘量两个量，而不是 clientWidth - scrollWidth：
      // 滚动区带着 pr-1（右侧给操作胶囊让位），scrollWidth 会把那段留白也算进内容宽度，
      // 让空档凭空消失。rect 相减只关心标签真正的右缘，滚动时跟着 scroll 事件重算。
      const lastRight = last.getBoundingClientRect().right;
      // 标签实际占用的宽度，按视口右缘截断：滚出去的标签再长，这一层也不会越出视口。
      const used = Math.min(Math.max(lastRight - viewport.left, 0), viewport.width);
      const tail = Math.max(0, Math.round(viewport.right - lastRight));
      content.style.setProperty("--topbar-tabs-used", `${Math.round(used)}px`);
      content.style.setProperty("--topbar-drag-tail", `${tail}px`);
    };

    updateDragTail();
    el.addEventListener("scroll", updateDragTail, { passive: true });
    const observer = new ResizeObserver(updateDragTail);
    observer.observe(el);
    if (el.lastElementChild) observer.observe(el.lastElementChild);
    return () => {
      el.removeEventListener("scroll", updateDragTail);
      observer.disconnect();
    };
  }, [tabLayoutKey, tabCompressionLevel]);

  React.useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    const measure = (): void => {
      const availableWidth = el.clientWidth + 2;

      if (tabCompressionLevel === "full") {
        fullTabsWidthRef.current = el.scrollWidth;
        if (el.scrollWidth > availableWidth) {
          setTabCompressionLevel("title-only");
        } else if (el.scrollLeft !== 0) {
          // 内容恢复到单行可见时清除旧的横向滚动位置，避免左端留下无法解释的空白。
          el.scrollLeft = 0;
        }
        return;
      }

      // ??????????????????????????
      if (
        fullTabsWidthRef.current !== null &&
        availableWidth >= fullTabsWidthRef.current
      ) {
        setTabCompressionLevel("full");
      }
    };

    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [tabLayoutKey, tabCompressionLevel]);

  // ?? TabBar ?? ref????? tear-off ????????? TabBar ??
  const barRef = React.useRef<HTMLDivElement>(null);

  // 拖出 TabBar 区域时给出视觉提示（仅 preview Tab 可 tear-off）
  const [tearingOff, setTearingOff] = React.useState<string | null>(null);

  /** 落定前需要在标签栏下方越过的距离，避免一次潦草的纵向拖动就误合并 */
  const GROUP_DROP_COMMIT_MARGIN = 8;

  /** 拖出窗口时高亮的 Tab；pointerup 时指针仍在窗口外才真正创建新窗口。 */
  const [tearOffHint, setTearOffHint] = React.useState<string | null>(null);

  /**
   * 标签拖出窗口手势。
   *
   * 只监听「指针是否离开窗口边界」，不改变原有排序 / 合并手势：
   * - 拖到窗口内松手 → 原逻辑（排序或合并）照常执行；
   * - 拖出窗口松手 → 取消进行中的手势，把该 Tab 移到新窗口。
   * pointer capture 由 TabBarItem 设置，指针离开窗口后仍能收到 move/up。
   */
  const attachTearOffMonitor = React.useCallback((tabId: string, e: React.PointerEvent): void => {
    const startX = e.clientX;
    const startY = e.clientY;
    let armed = false;
    let cleaned = false;

    const isOutsideWindow = (x: number, y: number): boolean => (
      x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight
    );

    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      document.removeEventListener("pointermove", handleMove);
      document.removeEventListener("pointerup", handleUp);
      document.removeEventListener("pointercancel", handleCancel);
      window.removeEventListener("blur", handleCancel);
      setTearOffHint(null);
    };

    const handleMove = (me: PointerEvent): void => {
      if (Math.hypot(me.clientX - startX, me.clientY - startY) < 8) return;
      const outside = isOutsideWindow(me.clientX, me.clientY);
      if (outside === armed) return;
      armed = outside;
      setTearOffHint(outside ? tabId : null);
    };

    const handleUp = (me: PointerEvent): void => {
      const shouldTearOff = isOutsideWindow(me.clientX, me.clientY);
      cleanup();
      if (!shouldTearOff) return;
      // 先取消排序 / 清掉合并投放高亮，避免源窗口残留 transform 或虚线框。
      onCancelSort();
      setTabGroupDrag({ draggingTabId: null, hoveredPosition: null });
      onMoveToNewWindow(tabId);
    };

    const handleCancel = (): void => {
      cleanup();
    };

    document.addEventListener("pointermove", handleMove);
    document.addEventListener("pointerup", handleUp);
    document.addEventListener("pointercancel", handleCancel);
    window.addEventListener("blur", handleCancel);
  }, [onCancelSort, onMoveToNewWindow, setTabGroupDrag]);

  /**
   * 合并手势：把标签向下拖出标签栏，在主区左右投放区里选位置。
   *
   * 关键：合并与标签排序共用同一次 pointerdown，而排序逻辑按 max(|dx|,|dy|) > 5 起手，
   * 所以必须在这里做**轴向判定**——首次位移超阈值时，纵向（向下）→ 合并手势，
   * 横向 → 交回原有排序，本函数此后不再介入。否则向下拖会先被排序接管，
   * 合并永远触发不了（表现为"只有顶栏按钮生效"）。
   */
  const handleGroupTabDrag = React.useCallback(
    (tabId: string, e: React.PointerEvent, allowGroupDrop: boolean): void => {
      if (e.button !== 0) return;
      const startX = e.clientX;
      const startY = e.clientY;
      let mode: "pending" | "group" | "sorting" | "disabled" = "pending";
      let hoveredSide: TabGroupSide | null = null;
      let committable = false;

      const clearDropState = (): void => {
        hoveredSide = null;
        committable = false;
        setTabGroupDrag({ draggingTabId: null, hoveredPosition: null });
      };

      const handleMove = (me: PointerEvent): void => {
        const dx = me.clientX - startX;
        const dy = me.clientY - startY;

        if (mode === "pending") {
          if (Math.abs(dx) <= 5 && Math.abs(dy) <= 5) return;
          // 轴向判定：纵向起步进入组合手势（仅已有活动组合开放）；横向交回排序。
          if (Math.abs(dy) > Math.abs(dx) && dy > 0) {
            if (!allowGroupDrop) {
              mode = "disabled";
              return;
            }
            mode = "group";
            // 复用高亮反馈：让用户知道这个标签已被"拿起来"
            setTearingOff(tabId);
          } else {
            mode = "sorting";
            onDragStart(tabId, e);
            return;
          }
        }

        if (mode === "disabled") return;

        const barRect = barRef.current?.getBoundingClientRect();
        if (!barRect) return;
        // 主区把容器坐标发布在 data-group-drop-region 上；不允许组合的视图（规划中心 /
        // Agent 技能页）没有该节点，因此不会出现无效果的投放区。
        const region = document.querySelector<HTMLElement>("[data-group-drop-region]");
        const regionRect = region?.getBoundingClientRect() ?? null;
        const insideRegion =
          !!regionRect &&
          me.clientY >= barRect.bottom &&
          me.clientY <= regionRect.bottom &&
          me.clientX >= regionRect.left &&
          me.clientX <= regionRect.right;

        if (!regionRect) return;

        // 已经进入排序后仍允许"改主意"：指针落到标签栏下方主区 → 取消排序，改为合并手势。
        // 否则横向一动就会被排序占住，再也下拉不到投放区。
        if (mode === "sorting") {
          if (!allowGroupDrop || !insideRegion) return;
          mode = "group";
          onCancelSort();
          setTearingOff(tabId);
        }

        if (!insideRegion) {
          if (hoveredSide) clearDropState();
          return;
        }

        // 按当前真实 pane 边界判定，避免 ResizeObserver 尚未刷新时使用陈旧比例。
        const leftPaneRect = region?.querySelector<HTMLElement>("[data-group-drop-left-pane]")?.getBoundingClientRect() ?? null;
        const rightPaneRect = region?.querySelector<HTMLElement>("[data-group-drop-right-pane]")?.getBoundingClientRect() ?? null;
        const splitOffset = Number(region?.dataset.groupDropSplit ?? "");
        const fallbackSplitX = regionRect.left + (Number.isFinite(splitOffset) ? splitOffset : regionRect.width / 2);
        hoveredSide = resolveGroupDropSide({
          clientX: me.clientX,
          leftPane: leftPaneRect,
          rightPane: rightPaneRect,
          fallbackSplitX,
        });
        committable = me.clientY >= barRect.bottom + GROUP_DROP_COMMIT_MARGIN;
        setTabGroupDrag({ draggingTabId: tabId, hoveredPosition: hoveredSide });
      };

      const handleUp = (event: PointerEvent): void => {
        document.removeEventListener("pointermove", handleMove);
        document.removeEventListener("pointerup", handleUp);
        document.removeEventListener("pointercancel", handleUp);
        setTearingOff(null);

        // 以最终落点为准；离窗松手/取消不应再提交上一帧残留的分栏。
        const inside = event.type === 'pointerup' && event.clientX >= 0 && event.clientX <= window.innerWidth && event.clientY >= 0 && event.clientY <= window.innerHeight;
        const side = inside && committable ? hoveredSide : null;
        clearDropState();
        if (mode !== "group" || !side) return;

        // 落定规则集中在 planGroupDrop（纯函数，已单测），此处只负责写状态。
        const groups = store.get(tabGroupsAtom);
        const currentActiveTabId = store.get(activeTabIdAtom);
        const activeTab = store.get(tabsAtom).find((tab) => tab.id === currentActiveTabId);
        const currentGroup = activeTab && isGroupEligibleTab(activeTab)
          ? findTabGroup(groups, currentActiveTabId)
          : null;
        // 【临时停用中栏独有分栏】保留原拖拽、预览和落点实现；新的组合不落盘。
        // 恢复时移除此门禁。已有活动组合的换边、替换和补空栏继续走下方原逻辑。
        if (!currentGroup) return;
        const plan = planGroupDrop({
          group: currentGroup,
          activeTabId: currentActiveTabId,
          draggedTabId: tabId,
          position: side,
        });
        if (!plan) return;
        // 产品边界：顶栏 Tab 属于同一会话，组合只允许同会话成员并排，跨会话落定直接拒绝。
        if (!isSessionConsistentGroup(plan.group, store.get(tabsAtom))) {
          toast.info("组合只允许同一会话的标签并排");
          return;
        }
        store.set(tabGroupsAtom, replaceTabGroup(groups, currentGroup, plan.group));
        store.set(activeTabIdAtom, plan.activeTabId);
        // 宽度不在这里动：分栏宽度只归分栏缝拖动（tabGroupRatioAtom，持久化）。
        // 用户上次调到多少，新分栏就是多少；MainArea 的虚线投放区与真实两栏用同一个 geometry
        // 渲染，所以虚线画的就是落定后的宽度。别在这里按指针位置或空栏模板分配宽度（历史上
        // 两种做法都因此产生过"预览与实际不一致"，见 tab-group-atoms 模块头）。
        setTabMru((previous) => promoteMru(previous, plan.activeTabId));
      };

      document.addEventListener("pointermove", handleMove);
      document.addEventListener("pointerup", handleUp);
      document.addEventListener("pointercancel", handleUp);
    },
    [onCancelSort, onDragStart, setTabGroupDrag, setTabMru],
  );

  /**
   * 标签拖拽入口：
   * - 会话 Tab（未加入组合）额外挂拖出窗口监听；
   * - 可组合的标签统一交给合并手势，落点决定结果。
   */
  const handleDragStartWithTearOff = React.useCallback(
    (tabId: string, e: React.PointerEvent) => {
      const tab = tabs.find((t) => t.id === tabId);
      if (!tab) {
        onDragStart(tabId, e);
        return;
      }
      // 组合中的 Tab 拖动代表整组，不参与单 Tab 拖出；避免把一半分屏带走。
      if (isMovableSessionTab(tab) && !findTabGroup(tabGroups, tabId)) {
        attachTearOffMonitor(tabId, e);
      }
      if (isGroupEligibleTab(tab)) {
        /*
         * 【临时停用】无活动组合时禁用向下投放创建中栏组合。
         * 原实现保留在 handleGroupTabDrag / planGroupDrop 中，恢复时将 allowGroupDrop 设回 true。
         * 横向排序与 tear-off 仍由同一个手势处理；已有活动组合继续使用旧落点行为。
         * renderer dev/build 的 Vite 命令会各提示一次停用状态。
         */
        handleGroupTabDrag(tabId, e, !!activeGroup);
        return;
      }
      onDragStart(tabId, e);
    },
    [tabs, tabGroups, activeGroup, onDragStart, handleGroupTabDrag, attachTearOffMonitor],
  );

  // 滚轮 / 触控板横向滚动：按主轴方向分流。
  // deltaX 占优（触控板双指横滑）→ 交给原生横向滚动，保留 macOS 惯性与橡皮筋手感；
  // deltaY 占优（鼠标滚轮 / 触控板竖滑）→ preventDefault 后换算成横向滚动。
  // 旧实现 `deltaY || deltaX` 在触控板斜滑时会吃到接近 0 的 deltaY，看起来"卡住不顺"，
  // 且恒 preventDefault 让原生惯性完全失效。
  React.useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    const handleWheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      e.preventDefault();
      const lineFactor =
        e.deltaMode === WheelEvent.DOM_DELTA_LINE ? 33 : 1;
      el.scrollLeft += e.deltaY * lineFactor;
    };

    el.addEventListener("wheel", handleWheel, { passive: false });
    return () => el.removeEventListener("wheel", handleWheel);
  }, []);

  // FLIP：标签顺序变化后，从当前视觉位置平滑过渡到新位置，而不是被 Flex 布局瞬移。
  // 每次连续交换都先读取上一段动画的当前位置，避免快速拖动时动画重新跳起。
  const tabRectsRef = React.useRef(new Map<string, DOMRect>());
  const tabAnimationFrameRef = React.useRef<number | null>(null);
  const tabAnimationCleanupRef = React.useRef<ReturnType<
    typeof setTimeout
  > | null>(null);
  useLayoutEffect(() => {
    const tabNodes = Array.from(
      scrollRef.current?.querySelectorAll<HTMLElement>("[data-tab-id]") ?? [],
    );
    const hasPreviousLayout = tabRectsRef.current.size > 0;
    const previousRects = new Map<string, DOMRect>();

    // getBoundingClientRect 会包含当前 transform，正好可以作为连续动画的真实起点。
    if (hasPreviousLayout) {
      for (const node of tabNodes) {
        const id = node.dataset.tabId;
        const isDragged = node.dataset.tabDragging === "true";
        if (id && !isDragged)
          previousRects.set(id, node.getBoundingClientRect());
        if (!isDragged) {
          node.style.transition = "none";
          node.style.transform = "none";
        }
      }
      // 清除旧 transform 后强制布局，读取这次数组顺序对应的自然位置。
      void scrollRef.current?.offsetWidth;
    }

    const nextRects = new Map<string, DOMRect>();
    for (const node of tabNodes) {
      const id = node.dataset.tabId;
      if (id) nextRects.set(id, node.getBoundingClientRect());
    }

    if (hasPreviousLayout) {
      let hasMovement = false;
      for (const node of tabNodes) {
        const id = node.dataset.tabId;
        if (node.dataset.tabDragging === "true") continue;
        const previous = id ? previousRects.get(id) : undefined;
        const next = id ? nextRects.get(id) : undefined;
        if (!previous || !next) continue;

        const dx = previous.left - next.left;
        const dy = previous.top - next.top;
        if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
        hasMovement = true;

        node.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
        node.style.willChange = "transform";
      }

      if (hasMovement) {
        if (tabAnimationFrameRef.current !== null) {
          cancelAnimationFrame(tabAnimationFrameRef.current);
        }
        if (tabAnimationCleanupRef.current !== null) {
          clearTimeout(tabAnimationCleanupRef.current);
        }
        tabAnimationFrameRef.current = requestAnimationFrame(() => {
          for (const node of tabNodes) {
            if (node.dataset.tabDragging === "true") continue;
            node.style.transition = "transform 340ms ease-out";
            node.style.transform = "translate3d(0, 0, 0)";
          }
          tabAnimationFrameRef.current = null;
          tabAnimationCleanupRef.current = setTimeout(() => {
            for (const node of tabNodes) {
              if (node.dataset.tabDragging === "true") continue;
              node.style.transition = "";
              node.style.transform = "";
              node.style.willChange = "";
            }
            tabAnimationCleanupRef.current = null;
          }, 360);
        });
      }
    }

    tabRectsRef.current = nextRects;
  }, [tabs]);

  React.useEffect(() => {
    return () => {
      if (tabAnimationFrameRef.current !== null) {
        cancelAnimationFrame(tabAnimationFrameRef.current);
      }
      if (tabAnimationCleanupRef.current !== null) {
        clearTimeout(tabAnimationCleanupRef.current);
      }
    };
  }, []);

  // 新增 tab 时自动滚动到最右；其他布局变化回到左端，避免旧 scrollLeft 把首个 Tab 裁掉。
  const prevTabCount = React.useRef(tabs.length);
  const prevTabLayoutKey = React.useRef(tabLayoutKey);
  React.useLayoutEffect(() => {
    const el = scrollRef.current;
    const layoutChanged = prevTabLayoutKey.current !== tabLayoutKey;
    if (el && tabs.length > prevTabCount.current) {
      el.scrollTo({ left: el.scrollWidth, behavior: "smooth" });
    } else if (el && layoutChanged) {
      el.scrollLeft = 0;
    }
    prevTabCount.current = tabs.length;
    prevTabLayoutKey.current = tabLayoutKey;
  }, [tabLayoutKey, tabs.length]);

  React.useEffect(() => {
    return () => {
      if (enterTimerRef.current) clearTimeout(enterTimerRef.current);
      if (leaveTimerRef.current) clearTimeout(leaveTimerRef.current);
      if (fadeTimerRef.current) clearTimeout(fadeTimerRef.current);
    };
  }, []);

  const handleRenameAgentSession = React.useCallback(
    async (sessionId: string, title: string) => {
      try {
        const updated = await window.electronAPI.updateAgentSessionTitle(
          sessionId,
          title,
        );
        setTabs((previous) =>
          updateTabTitle(previous, updated.id, updated.title),
        );
        setAgentSessions((previous) =>
          replaceAgentSessionInFreshnessOrder(previous, updated),
        );
      } catch (error) {
        console.error("[TabBar] 更新 Agent 会话标题失败:", error);
        toast.error("会话重命名失败，请重试");
        throw error;
      }
    },
    [setAgentSessions, setTabs],
  );

  const handleTabHoverEnter = React.useCallback(
    (tabId: string) => {
      if (leaveTimerRef.current) clearTimeout(leaveTimerRef.current);
      if (fadeTimerRef.current) clearTimeout(fadeTimerRef.current);
      if (enterTimerRef.current) clearTimeout(enterTimerRef.current);
      setIsLeaving(false);

      // 如果已经有面板打开（从一个 Tab 滑到另一个），立即切换
      if (hoveredTabId) {
        setHoveredTabId(tabId);
      } else {
        // 首次 hover，延迟 300ms
        enterTimerRef.current = setTimeout(() => setHoveredTabId(tabId), 300);
      }
    },
    [hoveredTabId],
  );

  const handleTabHoverLeave = React.useCallback(() => {
    if (enterTimerRef.current) clearTimeout(enterTimerRef.current);
    leaveTimerRef.current = setTimeout(() => {
      setIsLeaving(true);
      fadeTimerRef.current = setTimeout(() => {
        setHoveredTabId(null);
        setIsLeaving(false);
      }, 80);
    }, 200);
  }, []);

  // 面板的 hover 进入（阻止关闭）
  const handlePanelHoverEnter = React.useCallback(() => {
    if (leaveTimerRef.current) clearTimeout(leaveTimerRef.current);
    if (fadeTimerRef.current) clearTimeout(fadeTimerRef.current);
    setIsLeaving(false);
  }, []);

  return (
    <div
      ref={barRef}
      className="topbar-editorial relative tabbar-bg"
      data-tab-surface="main"
      style={{ height: TOPBAR_HEIGHT }}
    >
      {/* 顶栏不整条声明 drag：整条 drag 只能靠从大矩形里扣除小块矩形来放行交互，正是
          Windows 高 DPI 点击失效的成因。这里改为单一拖拽层，并且只盖住标签条末尾的空档
          （宽由 --topbar-drag-tail 实测写入），标签本身不再占 no-drag 矩形——滚动出视口的
          标签盒会越出视口，把侧栏顶部的 drag 区从窗口命中区里减掉。 */}

      {tearingOff && (
        <div className="pointer-events-none absolute -bottom-px left-0 right-0 h-px bg-primary/60 shadow-[0_0_8px_rgba(0,0,0,0.2)]" />
      )}

      {tearOffHint && (
        <div className="pointer-events-none absolute inset-x-0 top-full z-50 flex justify-center pt-2">
          <div className="rounded-full bg-foreground/90 px-3 py-1 text-xs text-background shadow-lg">
            松开鼠标，移到新窗口
          </div>
        </div>
      )}

      {/* 40px 外框中的 37px 内容行；偏移取整数（见 TOPBAR_CONTENT_OFFSET），
          Tab viewport 与右侧控件独立，避免两者共享直角接缝。 */}
      <div
        ref={topbarContentRef}
        data-profer-tabbar-content=""
        className="topbar-content absolute inset-x-0 z-10"
        style={{ top: TOPBAR_CONTENT_OFFSET, height: TOPBAR_CONTENT_HEIGHT }}
      >
        {/* 空档宽度未测量出来之前默认 0：宁可暂时没有拖拽区，也不能让拖拽层盖住标签
            （标签已不再声明 no-drag，被盖住就会变成拖窗口而不是点标签）。
            left: auto 是关键——拖拽层贴着右侧操作胶囊、按空档宽度向左展开，
            否则 left-0 会让它从标签条最左端开始铺，正好压住第一个标签。 */}
        <div
          className="topbar-drag-surface absolute inset-y-0 titlebar-drag-region"
          style={{ width: "var(--topbar-drag-tail, 0px)", left: "auto" }}
        />

        {/* 标签区域的 no-drag 声明放在这一层，而不是每个标签上。
            标签的矩形会随横向滚动越出视口（实测视口 300..666 时首个标签盒落在 -51..-14），
            带 no-drag 就会一路盖到左侧栏顶部，把侧栏的拖拽区从窗口命中区里减掉——标签一多，
            侧栏顶部就拖不动窗口。这一层按「标签实际占用宽度」定位、按视口右缘截断，永远落在
            视口内；它排在标签视口之前（在标签背后），点击照旧落在标签上。 */}
        <div
          className="absolute inset-y-0 left-0 titlebar-no-drag"
          style={{ width: "var(--topbar-tabs-used, 0px)" }}
          aria-hidden="true"
        />

        <div className="topbar-tabs-viewport absolute inset-0 overflow-hidden rounded-r-full">
          <div
            ref={scrollRef}
            // 顶栏标签条把纵向滚轮换算成横向滚动，不参与全局平滑滚动
            data-smooth-wheel="off"
            className="topbar-tabs-scroll flex min-w-0 items-center gap-1 overflow-x-auto pl-2 pr-1 scrollbar-none"
            style={{ height: TOPBAR_CONTENT_HEIGHT }}
          >
            {tabs.map((tab) => {
              // 每个组合的两个成员在顶栏折叠成一个条目：跳过另一个成员，
              // 在锚点（列表中靠前的那个成员）位置渲染组合条目。
              const tabGroup = findTabGroup(railGroups, tab.id);
              const groupAnchorTabId = groupAnchorByMemberId.get(tab.id);
              if (tabGroup && groupAnchorTabId) {
                if (tab.id !== groupAnchorTabId) return null;
                const leftTab = tabGroup.leftTabId
                  ? tabs.find((item) => item.id === tabGroup.leftTabId) ?? null
                  : null;
                const rightTab = tabGroup.rightTabId
                  ? tabs.find((item) => item.id === tabGroup.rightTabId) ?? null
                  : null;
                if (leftTab || rightTab) {
                  const groupCloseScope = closeScopeByEntryId.get(tab.id) ?? EMPTY_CLOSE_SCOPE;
                  return (
                    <TabGroupItem
                      key={tab.id}
                      id={tab.id}
                      leftTitle={leftTab?.title ?? null}
                      rightTitle={rightTab?.title ?? null}
                      leftAudible={pageForTab(leftTab)?.audible}
                      rightAudible={pageForTab(rightTab)?.audible}
                      leftStatus={leftTab ? streamingMap.get(leftTab.id) ?? "idle" : "idle"}
                      rightStatus={rightTab ? streamingMap.get(rightTab.id) ?? "idle" : "idle"}
                      isActive={isGroupActive(tabGroup, activeTabId)}
                      focusedSide={rightTab && activeTabId === rightTab.id ? "right" : "left"}
                      onActivate={() => onActivate(tabGroup.focusedTabId)}
                      onDissolve={() => dissolveGroup(tabGroup)}
                      onMiddleClick={() => dissolveGroup(tabGroup)}
                      onCloseGroup={() => closeGroup(tabGroup)}
                      onCloseOthers={() => closeInScope(tab.id, "others")}
                      onCloseToRight={() => closeInScope(tab.id, "right")}
                      canCloseOthers={groupCloseScope.others.length > 0}
                      canCloseToRight={groupCloseScope.right.length > 0}
                      onDragStart={(e) => handleDragStartWithTearOff(tab.id, e)}
                      onHoverEnter={() => handleTabHoverEnter(tab.id)}
                      onHoverLeave={handleTabHoverLeave}
                    />
                  );
                }
              }

              const page = pageForTab(tab);
              const closeScope = closeScopeByEntryId.get(tab.id) ?? EMPTY_CLOSE_SCOPE;
              return (
              <TabBarItem
                key={tab.id}
                id={tab.id}
                type={tab.type}
                title={tab.title}
                workspaceName={
                  tab.type === "agent"
                    ? workspaceNameBySessionId.get(tab.sessionId)
                    : undefined
                }
                hideWorkspaceName={tabCompressionLevel === "title-only"}
                isAutomation={
                  tab.type === "agent" && automationSessionIds.has(tab.sessionId)
                }
                childKind={
                  tab.type === "agent"
                    ? agentSessions.find((session) => session.id === tab.sessionId)?.explorationParentSessionId
                      ? "exploration"
                      : tab.parentSessionId
                        ? "delegation"
                        : undefined
                    : undefined
                }
                agentOwned={page?.openedByAgent}
                audible={page?.audible}
                onRename={
                  tab.type === "agent"
                    ? (title) => handleRenameAgentSession(tab.sessionId, title)
                    : tab.type === "chat"
                      ? async (title) => {
                          try {
                            const updated = await window.electronAPI.updateConversationTitle(tab.sessionId, title);
                            setTabs((previous) => updateTabTitle(previous, updated.id, updated.title));
                            setConversations((previous) => previous.map((item) => item.id === updated.id ? updated : item));
                          } catch (error) {
                            console.error('[TabBar] 更新对话标题失败:', error);
                            toast.error('会话重命名失败，请重试');
                            throw error;
                          }
                        }
                      : undefined
                }
                isActive={tab.id === activeTabId}
                isStreaming={streamingMap.get(tab.id) ?? "idle"}
                isHovered={hoveredTabId === tab.id}
                isLeaving={hoveredTabId === tab.id && isLeaving}
                isTearingOff={tearingOff === tab.id || tearOffHint === tab.id}
                onActivate={() => onActivate(tab.id)}
                onClose={() => onClose(tab.id)}
                onMiddleClick={() => onClose(tab.id)}
                onDragStart={(e) => handleDragStartWithTearOff(tab.id, e)}
                onOpenInNewWindow={
                  isMovableSessionTab(tab) && !findTabGroup(tabGroups, tab.id)
                    ? () => onMoveToNewWindow(tab.id)
                    : undefined
                }
                onMoveToRight={
                  // 顶栏只列主区工作页；正式回执预览必须留在主区，编辑中的预览由 changeWorkSurface 拦截。
                  (tab.type === "preview" || tab.type === "browser" || tab.type === "terminal") &&
                  !(tab.type === "preview" && previewFiles.get(tab.id)?.previewRequestId)
                    ? () => {
                        if (!showRightWorkTab(store, tab)) toast.info("当前无法移到右栏，请检查窗口宽度或是否仍在编辑");
                      }
                    : undefined
                }
                onCloseOthers={() => closeInScope(tab.id, "others")}
                onCloseToRight={() => closeInScope(tab.id, "right")}
                canCloseOthers={closeScope.others.length > 0}
                canCloseToRight={closeScope.right.length > 0}
                onHoverEnter={() => handleTabHoverEnter(tab.id)}
                onHoverLeave={handleTabHoverLeave}
                onPanelHoverEnter={handlePanelHoverEnter}
                onPanelHoverLeave={handleTabHoverLeave}
              />
              );
            })}
          </div>
        </div>

        <TopBarActions
          tools={topBarTools}
          showWindowControls={showTabBarWindowControls}
          chatSessionId={activeChatSessionId}
          chatHostRef={chatHostRef}
        >
          <WindowControlsHost
            id="tab-bar"
            active={showTabBarWindowControls}
            priority={10}
            className="shrink-0"
          />
        </TopBarActions>
      </div>
    </div>
  );
}

function BackgroundAudioButton({ sources, onActivate }: { sources: ReturnType<typeof selectBackgroundAudioSources>; onActivate: (id: string) => void }) {
  const first = sources[0];
  if (!first) return null;
  const label = sources.length === 1 ? `前往正在发声的页面：${first.label}` : `选择正在发声的页面（${sources.length} 个）`;
  const button = (
    <Button type="button" size="icon" variant="ghost" className="topbar-tool-button h-7 w-7 text-primary"
      aria-label={label} title={label} onClick={sources.length === 1 ? () => onActivate(first.id) : undefined}>
      <Volume2 className="size-3.5" aria-hidden="true" />
    </Button>
  );
  if (sources.length === 1) return button;
  return <DropdownMenu>
    <DropdownMenuTrigger asChild>{button}</DropdownMenuTrigger>
    <DropdownMenuContent align="end" aria-label="正在发声的页面">
      {sources.map(source => (
        <DropdownMenuItem key={source.id} onSelect={() => onActivate(source.id)}>
          <span className="max-w-80 truncate">{source.label}</span>
        </DropdownMenuItem>
      ))}
    </DropdownMenuContent>
  </DropdownMenu>;
}

type TopBarTool = { id: string; visible: boolean; element: React.ReactElement } | {
  id: string;
  visible: boolean;
  label: string;
  tooltip: string;
  icon: React.ReactNode;
  onClick: () => void;
  badge?: React.ReactNode;
  contextAction?: { label: string; onSelect: () => void };
  /** 被迫收起（有展开意图但窗口不足）：图标显示为 hover 态高亮，提示存在展开意图 */
  highlighted?: boolean;
}

/** 顶栏右侧操作插槽：内容参与 Grid 布局，并由插槽本体绘制胶囊背景。 */
function TopBarActions({
  tools,
  showWindowControls,
  children,
  chatSessionId,
  chatHostRef,
}: {
  tools: TopBarTool[];
  showWindowControls: boolean;
  children: React.ReactNode;
  chatSessionId: string | null;
  chatHostRef: React.RefCallback<HTMLDivElement>;
}): React.ReactElement | null {
  const visibleTools = tools.filter((tool) => tool.visible);
  if (visibleTools.length === 0 && !showWindowControls && !chatSessionId) return null;

  // 只有一个控件时不再画容器：右上角一颗孤零零的图标包在胶囊里，看起来像空盒子；
  // 两个以上（或与窗口按钮共存）才需要胶囊把它们圈成一组。
  const bare = !chatSessionId && visibleTools.length + (showWindowControls ? 1 : 0) <= 1;

  return (
    <div
      className="topbar-actions-slot relative z-20 flex items-center gap-1 titlebar-no-drag"
      data-bare={bare ? "true" : undefined}
    >
      {chatSessionId && <div key={chatSessionId} ref={chatHostRef} data-conversation-id={chatSessionId} className="flex items-center" />}
      {visibleTools.length > 0 && (
        <div
          className="topbar-tool-group relative z-10 flex h-7 items-center gap-0.5"
          role="toolbar"
          aria-label="顶栏工具"
        >
          {visibleTools.map((tool) => {
            if ("element" in tool) return <React.Fragment key={tool.id}>{tool.element}</React.Fragment>;
            const button = (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className={cn(
                  "topbar-tool-button relative z-20 h-7 w-7",
                  tool.highlighted && "topbar-tool-button-highlighted text-accent-foreground",
                )}
                aria-label={tool.label}
                onClick={tool.onClick}
              >
                {tool.icon}
                {tool.badge}
              </Button>
            );
            const action = tool.contextAction;
            return (
              <Tooltip key={tool.id}>
                {action ? (
                  <ContextMenu>
                    <TooltipTrigger asChild>
                      <ContextMenuTrigger asChild>{button}</ContextMenuTrigger>
                    </TooltipTrigger>
                    <ContextMenuContent className="z-[9999]">
                      <ContextMenuItem onSelect={action.onSelect}>{action.label}</ContextMenuItem>
                    </ContextMenuContent>
                  </ContextMenu>
                ) : <TooltipTrigger asChild>{button}</TooltipTrigger>}
                <TooltipContent side="bottom">
                  <p>{tool.tooltip}</p>
                </TooltipContent>
              </Tooltip>
            );
          })}
        </div>
      )}
      {showWindowControls && children}
    </div>
  );
}
