import { useCallback, useEffect, useRef, useState } from "react";
import { CalendarModal } from "./CalendarModal.tsx";
import {
  archiveCompletedTasks,
  archiveTask,
  deleteTask,
  fetchTasks,
  setTaskDone,
  unarchiveTask,
  type Task,
} from "./task-client.ts";

type View = "active" | "archived";
type PriorityFilter = "" | "高" | "中" | "低";
type DueFilter = "" | "overdue" | "today" | "week" | "none";

// 到期标注按浏览器本地日期计算，与服务端给模型的标注逻辑一致。
function localToday() {
  return new Intl.DateTimeFormat("en-CA", { dateStyle: "short" }).format(new Date());
}

// 重复任务是否到显示时间由服务端按北京时间判断，跨日检查也用同一时区。
function beijingToday() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    dateStyle: "short",
  }).format(new Date());
}

function dueLabel(dueDate?: string) {
  if (!dueDate) return "";
  const days = Math.round((Date.parse(dueDate) - Date.parse(localToday())) / 86_400_000);
  if (days < 0) return { text: `逾期 ${-days} 天`, tone: "overdue" as const };
  if (days === 0) return { text: "今天到期", tone: "today" as const };
  if (days === 1) return { text: "明天到期", tone: "soon" as const };
  if (days <= 7) return { text: `${days} 天后到期`, tone: "soon" as const };
  return { text: dueDate.slice(5), tone: "later" as const };
}

// 同等紧急下高优先级的排前面；没标优先级的排最后（保持创建顺序）。
const priorityRank = (task: Task) =>
  task.priority === "高" ? 0 : task.priority === "中" ? 1 : task.priority === "低" ? 2 : 3;

// 待办按紧急程度排：逾期 → 今天 → 有日期（近的在前）→ 无日期；同层内按优先级；已完成保持原顺序在后。
function sortPending(tasks: Task[]) {
  const today = localToday();
  return [...tasks].sort((a, b) => {
    const rank = (task: Task) => {
      if (!task.dueDate) return 2;
      const days = Math.round((Date.parse(task.dueDate) - Date.parse(today)) / 86_400_000);
      return days < 0 ? 0 : days === 0 ? 1 : 2;
    };
    if (rank(a) !== rank(b)) return rank(a) - rank(b);
    if (rank(a) === 2 && (!a.dueDate || !b.dueDate)) {
      if (!a.dueDate && !b.dueDate) return priorityRank(a) - priorityRank(b);
      return a.dueDate ? 1 : -1; // 无日期的排最后
    }
    const byDate = (a.dueDate ?? "").localeCompare(b.dueDate ?? "");
    if (byDate !== 0) return byDate;
    return priorityRank(a) - priorityRank(b);
  });
}

function matchesFilters(
  task: Task,
  keyword: string,
  priority: PriorityFilter,
  due: DueFilter,
  today: string,
) {
  const term = keyword.trim().toLocaleLowerCase();
  if (term && !task.title.toLocaleLowerCase().includes(term)) return false;
  if (priority && task.priority !== priority) return false;
  if (!due) return true;
  if (!task.dueDate) return due === "none";
  const days = Math.round((Date.parse(task.dueDate) - Date.parse(today)) / 86_400_000);
  if (due === "overdue") return days < 0;
  if (due === "today") return days === 0;
  if (due === "week") return days >= 1 && days <= 7;
  return false;
}

interface TaskRowProps {
  task: Task;
  subtasks: Task[];
  /** 父任务的完整子任务进度；筛选只影响展示的 subtasks，不影响进度统计。 */
  progress?: { done: number; total: number };
  archivedView?: boolean;
  onToggle?: (task: Task) => void;
  onRemove?: (task: Task) => void;
  onArchive?: (task: Task) => void;
  onRestore?: (task: Task) => void;
}

/** 单条任务行；一级子任务直接嵌套在父任务下方，不再递归。 */
function TaskRow({
  task,
  subtasks,
  progress,
  archivedView = false,
  onToggle,
  onRemove,
  onArchive,
  onRestore,
}: TaskRowProps) {
  const due = dueLabel(task.dueDate);
  const doneSubtasks = progress?.done ?? subtasks.filter((child) => child.done).length;
  const totalSubtasks = progress?.total ?? subtasks.length;
  // 已完成任务保持简洁（只有重复/子任务进度）；归档视图完整展示元信息。
  const showTaskMeta = archivedView || !task.done;
  const hasMeta =
    (showTaskMeta && Boolean(due || task.priority || task.effort)) ||
    Boolean(task.repeat) ||
    totalSubtasks > 0;

  return (
    <div
      className={`task-row${task.done ? " done" : ""}${subtasks.length > 0 ? " has-children" : ""}`}
    >
      {onToggle && (
        <button
          className={`check${task.done ? " checked" : ""}`}
          aria-label={`${task.done ? "恢复未完成" : "标记完成"}：${task.title}`}
          onClick={() => onToggle(task)}
        >
          {task.done ? "✓" : null}
        </button>
      )}
      <div className="info">
        <span className="title">{task.title}</span>
        {hasMeta && (
          <span className="meta">
            {showTaskMeta && due && <span className={`due ${due.tone}`}>{due.text}</span>}
            {showTaskMeta && task.priority && (
              <span className={`priority p-${task.priority}`}>优先级 {task.priority}</span>
            )}
            {showTaskMeta && task.effort && <span className="effort">任务量 {task.effort}</span>}
            {task.repeat && <span className="repeat-badge">重复 {task.repeat}</span>}
            {totalSubtasks > 0 && (
              <span className="subtasks-count">
                子任务 {doneSubtasks}/{totalSubtasks}
              </span>
            )}
          </span>
        )}
        {subtasks.length > 0 && (
          <ul className="subtasks">
            {subtasks.map((child) => (
              <li key={child.id}>
                <TaskRow
                  task={child}
                  subtasks={[]}
                  archivedView={archivedView}
                  onToggle={onToggle}
                  onRemove={onRemove}
                />
              </li>
            ))}
          </ul>
        )}
      </div>
      {onArchive && (
        <button
          className="archive-button"
          aria-label={`归档：${task.title}`}
          onClick={() => onArchive(task)}
        >
          归档
        </button>
      )}
      {onRestore && (
        <button
          className="restore-button"
          aria-label={`恢复：${task.title}`}
          onClick={() => onRestore(task)}
        >
          恢复
        </button>
      )}
      {onRemove && (
        <button
          className="remove"
          aria-label={`删除：${task.title}`}
          onClick={() => onRemove(task)}
        >
          ✕
        </button>
      )}
    </div>
  );
}

interface TaskPanelProps {
  /** 每轮对话结束后递增，面板据此重新拉取清单。 */
  refreshToken: number;
}

export function TaskPanel({ refreshToken }: TaskPanelProps) {
  const [view, setView] = useState<View>("active");
  const [tasks, setTasks] = useState<Task[]>([]);
  const [error, setError] = useState("");
  const [keyword, setKeyword] = useState("");
  const [priorityFilter, setPriorityFilter] = useState<PriorityFilter>("");
  const [dueFilter, setDueFilter] = useState<DueFilter>("");
  const [calendarOpen, setCalendarOpen] = useState(false);
  const [calendarTasks, setCalendarTasks] = useState<Task[] | null>(null);
  const [dayTick, setDayTick] = useState(0);
  const closeCalendar = useCallback(() => {
    setCalendarOpen(false);
    setCalendarTasks(null);
  }, []);
  const requestId = useRef(0);

  const load = useCallback(async () => {
    const id = ++requestId.current;
    try {
      const nextTasks = await fetchTasks({ archived: view === "archived" });
      if (id !== requestId.current) return;
      setTasks(nextTasks);
      setError("");
    } catch (cause) {
      if (id !== requestId.current) return;
      setError(cause instanceof Error ? cause.message : "任务列表加载失败。");
    }
  }, [view]);

  useEffect(() => {
    void load();
  }, [load, refreshToken]);

  // 北京时间跨日后自动重新拉取，让到期的重复任务无需手动刷新就出现在清单。
  useEffect(() => {
    let day = beijingToday();
    const checkDay = () => {
      const current = beijingToday();
      if (current === day) return;
      day = current;
      setDayTick((tick) => tick + 1);
      void load();
    };
    const timer = window.setInterval(checkDay, 60_000);
    const onVisible = () => {
      if (document.visibilityState === "visible") checkDay();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [load]);

  // 日历需要看到尚未到显示时间的下一次重复任务。
  useEffect(() => {
    if (!calendarOpen) return;
    let cancelled = false;
    void fetchTasks({ includeScheduled: true })
      .then((next) => {
        if (!cancelled) setCalendarTasks(next);
      })
      .catch(() => {
        // 拉取失败时日历退回使用当前清单数据。
      });
    return () => {
      cancelled = true;
    };
  }, [calendarOpen, refreshToken, dayTick]);

  const byId = new Map<string, Task>(tasks.map((task): [string, Task] => [task.id, task]));
  // 父任务缺失或父任务本身也是子任务（异常数据）时按顶级任务展示，避免任务被藏起来。
  const roots = tasks.filter((task) => {
    if (!task.parentId) return true;
    const parent = byId.get(task.parentId);
    return !parent || Boolean(parent.parentId);
  });
  // 只给没有 parentId 的顶级任务嵌套子任务，异常数据不会重复渲染。
  const subtasksOf = (task: Task) =>
    task.parentId ? [] : tasks.filter((child) => child.parentId === task.id);
  const progressOf = (task: Task) => {
    const children = subtasksOf(task);
    return { done: children.filter((child) => child.done).length, total: children.length };
  };

  const today = localToday();
  const filtersActive = keyword.trim() !== "" || priorityFilter !== "" || dueFilter !== "";
  const filteredChildren = new Map<string, Task[] | null>();
  for (const root of roots) {
    const children = subtasksOf(root);
    if (!filtersActive || matchesFilters(root, keyword, priorityFilter, dueFilter, today)) {
      filteredChildren.set(root.id, children);
      continue;
    }
    const matched = children.filter((child) =>
      matchesFilters(child, keyword, priorityFilter, dueFilter, today),
    );
    filteredChildren.set(root.id, matched.length > 0 ? matched : null);
  }

  const visibleRoots = roots.filter((root) => filteredChildren.get(root.id) !== null);
  const pendingRoots = sortPending(
    visibleRoots.filter((task) => {
      const children = filteredChildren.get(task.id) ?? [];
      return !task.done || children.some((child) => !child.done);
    }),
  );
  const completedRoots = visibleRoots.filter((task) => {
    const children = filteredChildren.get(task.id) ?? [];
    return task.done && !children.some((child) => !child.done);
  });
  const archivedRoots = [...visibleRoots].sort((a, b) =>
    (b.archivedAt ?? "").localeCompare(a.archivedAt ?? ""),
  );
  const visibleTaskCount = visibleRoots.reduce(
    (count, root) => count + 1 + (filteredChildren.get(root.id)?.length ?? 0),
    0,
  );
  const pendingVisibleCount = pendingRoots.reduce(
    (count, root) => count + 1 + (filteredChildren.get(root.id)?.length ?? 0),
    0,
  );
  const pendingCount = tasks.filter((task) => !task.done).length;
  const completedCount = tasks.length - pendingCount;
  const completedFamilyCount = roots.filter(
    (root) => root.done && !tasks.some((child) => child.parentId === root.id && !child.done),
  ).length;

  function switchView(next: View) {
    if (next === view) return;
    setView(next);
    setTasks([]);
    setError("");
    setCalendarOpen(false);
    setCalendarTasks(null);
  }

  function clearFilters() {
    setKeyword("");
    setPriorityFilter("");
    setDueFilter("");
  }

  async function toggle(task: Task) {
    await setTaskDone(task.id, !task.done).catch((cause) => alert(cause.message));
    void load();
  }

  async function remove(task: Task) {
    const children = tasks.filter((child) => child.parentId === task.id);
    if (
      children.length > 0 &&
      !window.confirm(`删除「${task.title}」会同时删除 ${children.length} 个子任务，确定吗？`)
    ) {
      return;
    }
    await deleteTask(task.id).catch((cause) => alert(cause.message));
    void load();
  }

  async function archive(task: Task) {
    const children = tasks.filter((child) => child.parentId === task.id);
    if (
      children.length > 0 &&
      !window.confirm(
        `归档「${task.title}」会同时归档 ${children.length} 个子任务，可在「归档」视图恢复。确定吗？`,
      )
    ) {
      return;
    }
    await archiveTask(task.id).catch((cause) => alert(cause.message));
    void load();
  }

  async function restore(task: Task) {
    await unarchiveTask(task.id).catch((cause) => alert(cause.message));
    void load();
  }

  async function archiveAllCompleted() {
    if (completedFamilyCount === 0) return;
    if (
      !window.confirm(`将归档 ${completedFamilyCount} 组已完成任务，可在「归档」视图恢复。确定吗？`)
    ) {
      return;
    }
    await archiveCompletedTasks().catch((cause) => alert(cause.message));
    void load();
  }

  return (
    <aside className="panel" aria-label="任务看板">
      <div className="panel-scroll">
        <header className="panel-head">
          <div className="panel-head-row">
            <strong>{view === "active" ? "任务清单" : "归档"}</strong>
            <span>
              {view === "active"
                ? `${pendingCount} 待办 · ${completedCount} 已完成`
                : `${tasks.length} 条已归档`}
            </span>
          </div>
          <div className="panel-tabs" role="tablist" aria-label="清单视图">
            <button
              role="tab"
              aria-selected={view === "active"}
              className={`panel-tab${view === "active" ? " active" : ""}`}
              onClick={() => switchView("active")}
            >
              清单
            </button>
            <button
              role="tab"
              aria-selected={view === "archived"}
              className={`panel-tab${view === "archived" ? " active" : ""}`}
              onClick={() => switchView("archived")}
            >
              归档
            </button>
          </div>
        </header>

        <div className="panel-tools">
          <input
            className="filter-search"
            type="search"
            placeholder="搜索任务标题…"
            aria-label="搜索任务标题"
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
          />
          <div className="filter-row">
            <select
              className="filter-select"
              aria-label="按优先级筛选"
              value={priorityFilter}
              onChange={(event) => setPriorityFilter(event.target.value as PriorityFilter)}
            >
              <option value="">全部优先级</option>
              <option value="高">高</option>
              <option value="中">中</option>
              <option value="低">低</option>
            </select>
            <select
              className="filter-select"
              aria-label="按到期状态筛选"
              value={dueFilter}
              onChange={(event) => setDueFilter(event.target.value as DueFilter)}
            >
              <option value="">全部到期</option>
              <option value="overdue">已逾期</option>
              <option value="today">今天</option>
              <option value="week">未来 7 天</option>
              <option value="none">无截止日期</option>
            </select>
          </div>
          {filtersActive && (
            <div className="panel-actions">
              <button className="panel-action" onClick={clearFilters}>
                清除筛选
              </button>
            </div>
          )}
        </div>

        {filtersActive && visibleTaskCount > 0 && (
          <p className="filter-summary">筛选出 {visibleTaskCount} 条任务</p>
        )}
        {error && <p className="panel-error">{error}</p>}
        {tasks.length === 0 && !error && (
          <p className="panel-empty">
            {view === "active"
              ? "还没有任务，试着对小明说「帮我记一下买牛奶」。"
              : "归档里还没有任务。"}
          </p>
        )}
        {!error && tasks.length > 0 && visibleTaskCount === 0 && (
          <div className="panel-empty">
            没有符合筛选条件的任务。
            <button className="filter-clear-inline" onClick={clearFilters}>
              清除筛选
            </button>
          </div>
        )}

        {view === "active" && pendingRoots.length > 0 && (
          <section className="panel-section">
            <div className="section-head">
              <span>待办</span>
              <span>{pendingVisibleCount}</span>
            </div>
            <ul className="panel-group">
              {pendingRoots.map((task) => (
                <li key={task.id}>
                  <TaskRow
                    task={task}
                    subtasks={filteredChildren.get(task.id) ?? []}
                    progress={progressOf(task)}
                    onToggle={toggle}
                    onRemove={remove}
                  />
                </li>
              ))}
            </ul>
          </section>
        )}

        {view === "active" && completedRoots.length > 0 && (
          <section className="panel-section">
            <div className="section-head">
              <span>已完成</span>
              <button className="archive-all" onClick={() => void archiveAllCompleted()}>
                归档全部已完成
              </button>
            </div>
            <ul className="panel-group">
              {completedRoots.map((task) => (
                <li key={task.id}>
                  <TaskRow
                    task={task}
                    subtasks={filteredChildren.get(task.id) ?? []}
                    progress={progressOf(task)}
                    onToggle={toggle}
                    onRemove={remove}
                    onArchive={archive}
                  />
                </li>
              ))}
            </ul>
          </section>
        )}

        {view === "archived" && archivedRoots.length > 0 && (
          <section className="panel-section">
            <div className="section-head">
              <span>已归档</span>
              <span>{visibleTaskCount}</span>
            </div>
            <ul className="panel-group">
              {archivedRoots.map((task) => (
                <li key={task.id}>
                  <TaskRow
                    task={task}
                    subtasks={filteredChildren.get(task.id) ?? []}
                    progress={progressOf(task)}
                    archivedView
                    onRestore={restore}
                  />
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>

      <footer className="panel-footer">
        <div className="export-links">
          <span className="export-label">导出</span>
          <a className="export-button" href="/api/export/json" download>
            JSON
          </a>
          <a className="export-button" href="/api/export/markdown" download>
            Markdown
          </a>
          <a className="export-button" href="/api/export/ics" download>
            ICS
          </a>
        </div>
        {view === "active" && (
          <button
            className="calendar-button"
            type="button"
            aria-label="打开任务日历"
            aria-expanded={calendarOpen}
            title="日历"
            onClick={() => {
              setCalendarTasks(null);
              setCalendarOpen(true);
            }}
          >
            <svg
              viewBox="0 0 24 24"
              width="18"
              height="18"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              focusable="false"
            >
              <rect x="3" y="5" width="18" height="16" rx="2" />
              <line x1="16" y1="3" x2="16" y2="7" />
              <line x1="8" y1="3" x2="8" y2="7" />
              <line x1="3" y1="10" x2="21" y2="10" />
            </svg>
          </button>
        )}
      </footer>

      {calendarOpen && view === "active" && (
        <CalendarModal key={dayTick} tasks={calendarTasks ?? tasks} onClose={closeCalendar} />
      )}
    </aside>
  );
}
