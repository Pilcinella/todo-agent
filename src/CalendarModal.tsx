import { useEffect, useRef, useState } from "react";
import { buildVirtualOccurrences, type VirtualOccurrence } from "./calendar-recurrence.ts";
import type { Task } from "./task-client.ts";

const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"];

function localToday() {
  return new Intl.DateTimeFormat("en-CA", { dateStyle: "short" }).format(new Date());
}

function pad(value: number) {
  return String(value).padStart(2, "0");
}

function dateKey(year: number, monthIndex: number, day: number) {
  return `${year}-${pad(monthIndex + 1)}-${pad(day)}`;
}

const priorityRank = (task: Task) =>
  task.priority === "高" ? 0 : task.priority === "中" ? 1 : task.priority === "低" ? 2 : 3;

function dayTaskSort(a: Task, b: Task) {
  if (a.done !== b.done) return a.done ? 1 : -1;
  const byPriority = priorityRank(a) - priorityRank(b);
  return byPriority !== 0 ? byPriority : a.title.localeCompare(b.title);
}

interface CalendarModalProps {
  tasks: Task[];
  onClose: () => void;
}

export function CalendarModal({ tasks, onClose }: CalendarModalProps) {
  const [today] = useState(localToday);
  const initial = new Date(today + "T00:00:00Z");
  const [month, setMonth] = useState({
    year: initial.getUTCFullYear(),
    monthIndex: initial.getUTCMonth(),
  });
  const [selected, setSelected] = useState(today);
  const closeButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    closeButton.current?.focus();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const byDate = new Map<string, Task[]>();
  for (const task of tasks) {
    if (!task.dueDate) continue;
    const dayTasks = byDate.get(task.dueDate);
    if (dayTasks) dayTasks.push(task);
    else byDate.set(task.dueDate, [task]);
  }

  const firstWeekday = new Date(Date.UTC(month.year, month.monthIndex, 1)).getUTCDay();
  const start = Date.UTC(month.year, month.monthIndex, 1 - firstWeekday);
  const cells = Array.from({ length: 42 }, (_, index) =>
    new Date(start + index * 86_400_000).toISOString().slice(0, 10),
  );
  const currentMonthKey = `${month.year}-${pad(month.monthIndex + 1)}`;
  const monthStart = dateKey(month.year, month.monthIndex, 1);
  const monthEnd = new Date(Date.UTC(month.year, month.monthIndex + 1, 0))
    .toISOString()
    .slice(0, 10);

  const virtualByDate = new Map<string, VirtualOccurrence[]>();
  for (const occurrence of buildVirtualOccurrences(tasks, monthStart, monthEnd, today)) {
    const dayOccurrences = virtualByDate.get(occurrence.date) ?? [];
    dayOccurrences.push(occurrence);
    virtualByDate.set(occurrence.date, dayOccurrences);
  }

  const selectedTasks = [...(byDate.get(selected) ?? [])].sort(dayTaskSort);
  const selectedVirtual = virtualByDate.get(selected) ?? [];
  const unscheduledCount = tasks.filter((task) => !task.dueDate).length;

  function shiftMonth(delta: number) {
    const next = new Date(Date.UTC(month.year, month.monthIndex + delta, 1));
    const nextMonth = { year: next.getUTCFullYear(), monthIndex: next.getUTCMonth() };
    setMonth(nextMonth);
    setSelected(dateKey(nextMonth.year, nextMonth.monthIndex, 1));
  }

  function goToday() {
    const current = localToday();
    const date = new Date(current + "T00:00:00Z");
    setMonth({ year: date.getUTCFullYear(), monthIndex: date.getUTCMonth() });
    setSelected(current);
  }

  function chooseDay(cell: string) {
    setSelected(cell);
    const [year, monthNumber] = cell.split("-").map(Number);
    setMonth({ year, monthIndex: monthNumber - 1 });
  }

  return (
    <div
      className="calendar-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        className="calendar-modal"
        role="dialog"
        aria-modal="true"
        aria-label="任务日历"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="calendar-head">
          <div className="calendar-nav">
            <button
              className="calendar-nav-button"
              aria-label="上个月"
              onClick={() => shiftMonth(-1)}
            >
              ‹
            </button>
            <strong>
              {month.year} 年 {month.monthIndex + 1} 月
            </strong>
            <button
              className="calendar-nav-button"
              aria-label="下个月"
              onClick={() => shiftMonth(1)}
            >
              ›
            </button>
          </div>
          <div className="calendar-actions">
            <button className="panel-action" onClick={goToday}>
              今天
            </button>
            <button
              className="calendar-close"
              ref={closeButton}
              aria-label="关闭日历"
              onClick={onClose}
            >
              ✕
            </button>
          </div>
        </header>

        <div className="calendar-weekdays" aria-hidden="true">
          {WEEKDAYS.map((weekday) => (
            <span key={weekday}>{weekday}</span>
          ))}
        </div>
        <div className="calendar-grid">
          {cells.map((cell) => {
            const dayTasks = byDate.get(cell) ?? [];
            const dayVirtual = virtualByDate.get(cell) ?? [];
            const dayCount = dayTasks.length + dayVirtual.length;
            const className = [
              "calendar-cell",
              cell.startsWith(currentMonthKey) ? "" : "outside",
              cell === today ? "today" : "",
              cell === selected ? "selected" : "",
            ]
              .filter(Boolean)
              .join(" ");
            return (
              <button
                key={cell}
                className={className}
                aria-label={`${cell}，${dayCount} 条任务`}
                aria-pressed={cell === selected}
                onClick={() => chooseDay(cell)}
              >
                <span className="calendar-day">{Number(cell.slice(8))}</span>
                {dayCount > 0 && (
                  <span className="calendar-dot" aria-hidden="true">
                    {dayCount}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <section className="calendar-day-panel" aria-live="polite">
          <h3>{selected} 的任务</h3>
          {selectedTasks.length === 0 && selectedVirtual.length === 0 ? (
            <p className="calendar-empty">这天没有任务。</p>
          ) : (
            <ul className="calendar-task-list">
              {selectedTasks.map((task) => (
                <li key={task.id} className={`calendar-task${task.done ? " done" : ""}`}>
                  <span className="calendar-task-title">{task.title}</span>
                  <span className="calendar-task-meta">
                    {task.done ? "已完成" : "待办"}
                    {task.priority ? ` · 优先级 ${task.priority}` : ""}
                    {task.effort ? ` · 任务量 ${task.effort}` : ""}
                    {task.repeat ? ` · 重复 ${task.repeat}` : ""}
                  </span>
                </li>
              ))}
              {selectedVirtual.map((occurrence, index) => (
                <li
                  key={`virtual-${occurrence.title}-${occurrence.repeat}-${index}`}
                  className="calendar-task virtual"
                >
                  <span className="calendar-task-title">{occurrence.title}</span>
                  <span className="calendar-task-meta">重复安排 · 重复 {occurrence.repeat}</span>
                </li>
              ))}
            </ul>
          )}
          {unscheduledCount > 0 && (
            <p className="calendar-note">另有 {unscheduledCount} 条任务未设截止日期。</p>
          )}
        </section>
      </section>
    </div>
  );
}
