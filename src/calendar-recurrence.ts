import type { Task } from "./task-client.ts";

export interface VirtualOccurrence {
  title: string;
  repeat: string;
  date: string;
}

function pad(value: number) {
  return String(value).padStart(2, "0");
}

function addDays(date: string, days: number) {
  const next = new Date(date + "T00:00:00Z");
  next.setUTCDate(next.getUTCDate() + days);
  return next.toISOString().slice(0, 10);
}

function addMonthsClamped(date: string, months: number) {
  const [year, month, day] = date.split("-").map(Number);
  const offset = month - 1 + months;
  const targetYear = year + Math.floor(offset / 12);
  const targetMonth = ((offset % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  return `${targetYear}-${pad(targetMonth + 1)}-${pad(Math.min(day, lastDay))}`;
}

function nextOccurrence(date: string, repeat: string) {
  if (repeat === "每天") return addDays(date, 1);
  if (repeat === "每周") return addDays(date, 7);
  if (repeat === "每月") return addMonthsClamped(date, 1);
  return null;
}

/** 从某个真实任务的到期日跳到 target 当天或之后，避免逐日循环过多年份。 */
function advanceTo(date: string, repeat: string, target: string): string | null {
  if (date >= target) return date;
  if (repeat === "每天" || repeat === "每周") {
    const days = Math.round((Date.parse(target) - Date.parse(date)) / 86_400_000);
    return addDays(date, repeat === "每天" ? days : Math.ceil(days / 7) * 7);
  }
  let current = date;
  for (let index = 0; current < target && index < 240; index++) {
    const next = nextOccurrence(current, repeat);
    if (!next) return null;
    current = next;
  }
  return current >= target ? current : null;
}

/**
 * 在指定月份内展开重复任务，返回虚拟安排（不生成真实任务）。
 * 只展开今天及之后的日期；真实任务（含尚未到显示时间的下一次）优先，虚拟安排自动跳过。
 */
export function buildVirtualOccurrences(
  tasks: Task[],
  monthStart: string,
  monthEnd: string,
  today: string,
): VirtualOccurrence[] {
  if (monthEnd < today) return [];
  const start = monthStart > today ? monthStart : today;

  const realKeys = new Set<string>();
  for (const task of tasks) {
    if (task.dueDate) {
      realKeys.add(`${task.dueDate}|${task.title}|${task.repeat ?? ""}`);
    }
  }

  const occurrences: VirtualOccurrence[] = [];
  const virtualKeys = new Set<string>();
  for (const task of tasks) {
    const repeat = task.repeat;
    const dueDate = task.dueDate;
    if (!repeat || !dueDate || dueDate > monthEnd) continue;

    let date = advanceTo(dueDate, repeat, start);
    let guard = 0;
    while (date && date <= monthEnd && guard++ < 400) {
      const key = `${date}|${task.title}|${repeat}`;
      if (!realKeys.has(key) && !virtualKeys.has(key)) {
        occurrences.push({ title: task.title, repeat, date });
        virtualKeys.add(key);
      }
      date = nextOccurrence(date, repeat);
    }
  }
  return occurrences;
}
