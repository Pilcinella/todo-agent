import assert from "node:assert/strict";
import { test } from "node:test";
import { buildVirtualOccurrences } from "../src/calendar-recurrence.ts";
import type { Task } from "../src/task-client.ts";

function makeTask(task: Partial<Task> & { title: string; dueDate: string; repeat: string }): Task {
  return { done: false, ...task, id: task.id ?? task.title };
}

test("日历重复展开：每周任务展开当月所有日期", () => {
  const source = makeTask({
    title: "打扫房间",
    dueDate: "2026-11-27",
    repeat: "每周",
  });
  const result = buildVirtualOccurrences([source], "2026-12-01", "2026-12-31", "2026-11-27");
  assert.deepEqual(
    result.map((occurrence) => occurrence.date),
    ["2026-12-04", "2026-12-11", "2026-12-18", "2026-12-25"],
  );
});

test("日历重复展开：真实任务（含未到显示时间的下一次）不会被虚拟重复", () => {
  const source = makeTask({
    title: "打扫房间",
    dueDate: "2026-12-04",
    repeat: "每周",
  });
  const next = makeTask({
    title: "打扫房间",
    dueDate: "2026-12-11",
    repeat: "每周",
  });
  const result = buildVirtualOccurrences([source, next], "2026-12-01", "2026-12-31", "2026-11-27");
  assert.deepEqual(
    result.map((occurrence) => occurrence.date),
    ["2026-12-18", "2026-12-25"],
  );
});

test("日历重复展开：当月只从今天开始展开", () => {
  const daily = makeTask({
    title: "喝水",
    dueDate: "2026-11-27",
    repeat: "每天",
  });
  const result = buildVirtualOccurrences([daily], "2026-11-01", "2026-11-30", "2026-11-27");
  assert.deepEqual(
    result.map((occurrence) => occurrence.date),
    ["2026-11-28", "2026-11-29", "2026-11-30"],
  );
});

test("日历重复展开：每月按月末截断，过去月份不展开", () => {
  const monthly = makeTask({
    title: "月度账单",
    dueDate: "2026-01-31",
    repeat: "每月",
  });
  assert.deepEqual(
    buildVirtualOccurrences([monthly], "2026-03-01", "2026-03-31", "2026-01-01").map(
      (occurrence) => occurrence.date,
    ),
    ["2026-03-28"],
  );
  assert.deepEqual(
    buildVirtualOccurrences([monthly], "2026-02-01", "2026-02-28", "2026-03-01"),
    [],
  );
});
