import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { addDays, addMonthsClamped, nextRepeatDate } from "./assessment.ts";
import { createJsonTaskStore } from "./task-store.ts";

async function createStore(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "todo-agent-store-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = join(directory, "tasks.json");
  return { tasks: createJsonTaskStore(filename), filename };
}

test("日期辅助：跨月、跨年与月末截断", () => {
  assert.equal(addDays("2026-11-30", 1), "2026-12-01");
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
  assert.equal(addDays("2026-11-27", 7), "2026-12-04");
  assert.equal(addMonthsClamped("2026-01-31", 1), "2026-02-28");
  assert.equal(addMonthsClamped("2028-01-31", 1), "2028-02-29");
  assert.equal(addMonthsClamped("2026-03-31", 1), "2026-04-30");
  assert.equal(addMonthsClamped("2026-12-15", 1), "2027-01-15");
  assert.equal(nextRepeatDate("2026-11-27", "每天"), "2026-11-28");
  assert.equal(nextRepeatDate("2026-11-27", "每周"), "2026-12-04");
  assert.equal(nextRepeatDate("2026-01-31", "每月"), "2026-02-28");
});

test("归档：只归档已完成的顶级家庭，并能在归档视图恢复", async (t) => {
  const { tasks } = await createStore(t);
  const parent = tasks.create("准备搬家");
  const child = tasks.create("联系搬家公司", { parentId: parent.id });
  tasks.update(parent.id, { done: true });

  assert.deepEqual(tasks.archive(parent.id), { ok: true, archived: 2 });
  assert.deepEqual(tasks.list(), []);
  const archived = tasks.list({ archived: true });
  assert.deepEqual(
    archived.map((task) => task.id),
    [parent.id, child.id],
  );
  assert.equal(typeof archived[0]?.archivedAt, "string");
  assert.equal(archived[0]?.archivedAt, archived[1]?.archivedAt);
  assert.equal(tasks.list({ includeArchived: true }).length, 2);

  assert.deepEqual(tasks.unarchive(parent.id), { ok: true, archived: 2 });
  assert.equal(tasks.list().length, 2);
  assert.equal(tasks.list({ archived: true }).length, 0);
});

test("归档：拒绝未完成、子任务、重复归档与未归档恢复", async (t) => {
  const { tasks } = await createStore(t);
  const pending = tasks.create("准备搬家");
  assert.deepEqual(tasks.archive(pending.id), { ok: false, failure: "not-completed" });

  const child = tasks.create("联系搬家公司", { parentId: pending.id });
  tasks.update(child.id, { done: true });
  assert.deepEqual(tasks.archive(child.id), { ok: false, failure: "is-subtask" });

  const completed = tasks.create("已完成任务");
  tasks.update(completed.id, { done: true });
  assert.deepEqual(tasks.archive(completed.id), { ok: true, archived: 1 });
  assert.deepEqual(tasks.archive(completed.id), { ok: false, failure: "already-archived" });
  assert.deepEqual(tasks.archive("missing"), { ok: false, failure: "missing" });

  assert.deepEqual(tasks.unarchive(completed.id), { ok: true, archived: 1 });
  assert.deepEqual(tasks.unarchive(completed.id), { ok: false, failure: "not-archived" });
});

test("归档全部已完成：只归档完整家庭并返回组数", async (t) => {
  const { tasks } = await createStore(t);
  const single = tasks.create("项目 A");
  tasks.update(single.id, { done: true });
  const family = tasks.create("项目 B");
  tasks.create("B 子任务", { parentId: family.id });
  tasks.update(family.id, { done: true });
  const pending = tasks.create("待办 C");

  assert.equal(tasks.archiveCompleted(), 2);
  assert.deepEqual(
    tasks.list().map((task) => task.id),
    [pending.id],
  );
  assert.equal(tasks.list({ archived: true }).length, 3);
  assert.equal(tasks.archiveCompleted(), 0);
});

test("归档记录不会被后续活动任务的写入丢掉", async (t) => {
  const { tasks, filename } = await createStore(t);
  const completed = tasks.create("已完成");
  tasks.update(completed.id, { done: true });
  tasks.archive(completed.id);

  const active = tasks.create("新任务");
  tasks.update(active.id, { title: "新任务改名" });
  tasks.remove(active.id);

  const reloaded = createJsonTaskStore(filename);
  assert.equal(reloaded.list().length, 0);
  assert.equal(reloaded.list({ archived: true }).length, 1);
  assert.equal(reloaded.list({ includeArchived: true }).length, 1);
});

test("重复任务：完成时按截止日期生成下一次，重复完成不重复生成", async (t) => {
  const { tasks } = await createStore(t);
  const source = tasks.create("喝水", {
    dueDate: "2026-11-27",
    repeat: "每天",
    impact: "轻",
    effort: "小",
    priority: "低",
  });
  tasks.update(source.id, { done: true });

  let list = tasks.list();
  assert.equal(list.length, 2);
  const next = list[1];
  assert.equal(next?.title, "喝水");
  assert.equal(next?.done, false);
  assert.equal(next?.dueDate, "2026-11-28");
  assert.equal(next?.repeat, "每天");
  assert.equal(next?.parentId, undefined);
  assert.equal(next?.generatedFrom, source.id);
  assert.equal(next?.priority, "低");

  tasks.update(source.id, { done: true });
  assert.equal(tasks.list().length, 2);
  tasks.update(source.id, { done: false });
  tasks.update(source.id, { done: true });
  assert.equal(tasks.list().length, 2);
  assert.equal(tasks.list({ includeArchived: true }).length, 2);
});

test("重复任务：每周、每月顺延与取消重复后不再生成", async (t) => {
  const { tasks } = await createStore(t);
  const weekly = tasks.create("周报", { dueDate: "2026-11-27", repeat: "每周" });
  tasks.update(weekly.id, { done: true });
  assert.equal(tasks.list()[1]?.dueDate, "2026-12-04");

  const monthly = tasks.create("月度账单", { dueDate: "2026-01-31", repeat: "每月" });
  tasks.update(monthly.id, { done: true });
  assert.equal(
    tasks.list().find((task) => task.generatedFrom === monthly.id)?.dueDate,
    "2026-02-28",
  );

  const cleared = tasks.create("取消重复", { dueDate: "2026-11-27", repeat: "每天" });
  tasks.update(cleared.id, { repeat: undefined });
  tasks.update(cleared.id, { done: true });
  assert.equal(
    tasks.list().some((task) => task.generatedFrom === cleared.id),
    false,
  );
});
