import { useCallback, useEffect, useState } from "react";
import { deleteTask, fetchTasks, setTaskDone, type Task } from "./task-client.ts";

// 到期标注按浏览器本地日期计算，与服务端给模型的标注逻辑一致。
function localToday() {
  return new Intl.DateTimeFormat("en-CA", { dateStyle: "short" }).format(new Date());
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

interface TaskPanelProps {
  /** 每轮对话结束后递增，面板据此重新拉取清单。 */
  refreshToken: number;
}

export function TaskPanel({ refreshToken }: TaskPanelProps) {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try {
      setTasks(await fetchTasks());
      setError("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "任务列表加载失败。");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshToken]);

  async function toggle(task: Task) {
    await setTaskDone(task.id, !task.done).catch((cause) => alert(cause.message));
    void load();
  }

  async function remove(task: Task) {
    await deleteTask(task.id).catch((cause) => alert(cause.message));
    void load();
  }

  const pending = sortPending(tasks.filter((task) => !task.done));
  const completed = tasks.filter((task) => task.done);

  return (
    <aside className="panel" aria-label="任务看板">
      <header className="panel-head">
        <strong>任务清单</strong>
        <span>
          {pending.length} 待办 · {completed.length} 已完成
        </span>
      </header>
      {error && <p className="panel-error">{error}</p>}
      {tasks.length === 0 && !error && (
        <p className="panel-empty">还没有任务，试着对小明说「帮我记一下买牛奶」。</p>
      )}
      {pending.length > 0 && (
        <ul className="panel-group">
          {pending.map((task) => {
            const due = dueLabel(task.dueDate);
            return (
              <li key={task.id}>
                <button
                  className="check"
                  aria-label={`标记完成：${task.title}`}
                  onClick={() => void toggle(task)}
                />
                <div className="info">
                  <span className="title">{task.title}</span>
                  {(due || task.priority || task.effort) && (
                    <span className="meta">
                      {due && <span className={`due ${due.tone}`}>{due.text}</span>}
                      {task.priority && (
                        <span className={`priority p-${task.priority}`}>
                          优先级 {task.priority}
                        </span>
                      )}
                      {task.effort && <span className="effort">任务量 {task.effort}</span>}
                    </span>
                  )}
                </div>
                <button
                  className="remove"
                  aria-label={`删除：${task.title}`}
                  onClick={() => void remove(task)}
                >
                  ✕
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {completed.length > 0 && (
        <ul className="panel-group done">
          {completed.map((task) => (
            <li key={task.id}>
              <button
                className="check checked"
                aria-label={`恢复未完成：${task.title}`}
                onClick={() => void toggle(task)}
              >
                ✓
              </button>
              <div className="info">
                <span className="title">{task.title}</span>
              </div>
              <button
                className="remove"
                aria-label={`删除：${task.title}`}
                onClick={() => void remove(task)}
              >
                ✕
              </button>
            </li>
          ))}
        </ul>
      )}
    </aside>
  );
}
