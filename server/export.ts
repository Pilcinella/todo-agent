import { Router } from "express";
import { addDays, localDate, priorityOf } from "./assessment.ts";
import type { Task, TaskStore } from "./task-store.ts";

function escapeMarkdown(text: string) {
  return text.replace(/\r?\n/g, " ").replace(/[\\`*_[\]]/g, (character) => `\\${character}`);
}

function markdownMeta(task: Task, today: string) {
  const parts: string[] = [];
  if (task.dueDate) parts.push(`截止 ${task.dueDate}`);
  if (task.visibleFrom && task.visibleFrom > today) parts.push(`从 ${task.visibleFrom} 起显示`);
  const priority = priorityOf(task, today);
  if (priority) parts.push(`优先级 ${priority}`);
  if (task.effort) parts.push(`任务量 ${task.effort}`);
  if (task.repeat) parts.push(`重复 ${task.repeat}`);
  return parts.length > 0 ? `（${parts.join("，")}）` : "";
}

export function exportTasksMarkdown(tasks: Task[], today: string) {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const childrenOf = (id: string) => tasks.filter((task) => task.parentId === id);
  const roots = tasks.filter((task) => !task.parentId || !byId.has(task.parentId));
  const row = (task: Task, depth: number) =>
    `${"  ".repeat(depth)}- [${task.done ? "x" : " "}] ${escapeMarkdown(task.title)}${markdownMeta(task, today)}`;

  const lines = ["# 任务清单", "", `导出时间：${today}`, ""];
  const section = (title: string, items: Task[]) => {
    lines.push(`## ${title}`, "");
    if (items.length === 0) {
      lines.push("（无）", "");
      return;
    }
    for (const root of items) {
      lines.push(row(root, 0));
      for (const child of childrenOf(root.id)) lines.push(row(child, 1));
    }
    lines.push("");
  };

  section(
    "待办",
    roots.filter((task) => !task.archivedAt && !task.done),
  );
  section(
    "已完成",
    roots.filter((task) => !task.archivedAt && task.done),
  );
  section(
    "已归档",
    roots.filter((task) => Boolean(task.archivedAt)),
  );
  return lines.join("\n") + "\n";
}

function escapeIcs(text: string) {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/\r?\n/g, "\\n")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,");
}

function compactTimestamp(date: Date) {
  return date
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
}

export function exportTasksIcs(tasks: Task[], now: Date, today: string) {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//TokeNow//Todo Agent//CN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    "X-WR-CALNAME:小明待办",
  ];
  const dated = tasks
    .filter((task) => !task.archivedAt && !task.done && task.dueDate)
    .sort(
      (a, b) => (a.dueDate ?? "").localeCompare(b.dueDate ?? "") || a.title.localeCompare(b.title),
    );

  for (const task of dated) {
    const dueDate = task.dueDate;
    if (!dueDate) continue;
    const priority = priorityOf(task, today);
    const description = [
      priority ? `优先级：${priority}` : "",
      task.effort ? `任务量：${task.effort}` : "",
      task.repeat ? `重复：${task.repeat}` : "",
    ]
      .filter(Boolean)
      .join("；");
    lines.push(
      "BEGIN:VEVENT",
      `UID:${task.id}@todo-agent`,
      `DTSTAMP:${compactTimestamp(now)}`,
      `DTSTART;VALUE=DATE:${dueDate.replaceAll("-", "")}`,
      `DTEND;VALUE=DATE:${addDays(dueDate, 1).replaceAll("-", "")}`,
      `SUMMARY:${escapeIcs(task.title)}`,
      ...(description ? [`DESCRIPTION:${escapeIcs(description)}`] : []),
      "END:VEVENT",
    );
  }
  lines.push("END:VCALENDAR");
  return lines.join("\r\n") + "\r\n";
}

export function exportRouter(tasks: TaskStore, now: () => Date = () => new Date()) {
  const router = Router();
  const stamp = () => localDate(now());

  router.get("/json", (_req, res) => {
    const all = tasks.list({
      today: stamp(),
      includeArchived: true,
      includeScheduled: true,
    });
    res.attachment(`todo-tasks-${stamp()}.json`);
    res.type("application/json; charset=utf-8").send(JSON.stringify(all, null, 2) + "\n");
  });

  router.get("/markdown", (_req, res) => {
    const body = exportTasksMarkdown(
      tasks.list({ today: stamp(), includeArchived: true, includeScheduled: true }),
      stamp(),
    );
    res.attachment(`todo-tasks-${stamp()}.md`);
    res.type("text/markdown; charset=utf-8").send(body);
  });

  router.get("/ics", (_req, res) => {
    const body = exportTasksIcs(
      tasks.list({ today: stamp(), includeScheduled: true }),
      now(),
      stamp(),
    );
    res.attachment(`todo-tasks-${stamp()}.ics`);
    res.type("text/calendar; charset=utf-8").send(body);
  });

  return router;
}
