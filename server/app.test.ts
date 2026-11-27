import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ChatMessage, ConfirmAction } from "../shared/chat.ts";
import { createApp, type AppDependencies } from "./app.ts";
import { createJsonTaskStore } from "./task-store.ts";

const NOW = new Date("2026-11-26T08:00:00.000Z"); // 北京时间 2026-11-26

async function startTestApp(t: TestContext, replyImpl?: AppDependencies["reply"]) {
  const directory = await mkdtemp(join(tmpdir(), "todo-agent-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = join(directory, "tasks.json");
  const conversations: ChatMessage[][] = [];
  const selections: (ConfirmAction[] | undefined)[] = [];
  const reply: AppDependencies["reply"] = replyImpl ?? (async () => ({ content: "收到" }));
  const app = createApp({
    tasks: createJsonTaskStore(filename),
    now: () => NOW,
    async reply(messages, selection) {
      conversations.push(messages);
      selections.push(selection);
      return reply(messages, selection);
    },
  });

  const server = app.listen(0, "127.0.0.1");
  t.after(() => server[Symbol.asyncDispose]());
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;

  async function request(method: string, path: string, body?: unknown) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return {
      status: response.status,
      body: response.status === 204 ? null : await response.json(),
    };
  }

  async function requestText(method: string, path: string) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method });
    return {
      status: response.status,
      headers: response.headers,
      body: await response.text(),
    };
  }

  return { request, requestText, conversations, selections, filename };
}

test("任务 API 可以创建、列出、修改和删除任务", async (t) => {
  const { request } = await startTestApp(t);
  const collection = "/api/tasks";
  assert.deepEqual(await request("GET", collection), { status: 200, body: [] });

  const created = await request("POST", collection, { title: " 买牛奶 " });
  assert.equal(created.status, 201);
  const task = created.body;
  assert.equal(typeof task.id, "string");
  assert.deepEqual(task, { id: task.id, title: "买牛奶", done: false });

  const item = collection + "/" + task.id;
  const completed = await request("PATCH", item, { done: true });
  assert.deepEqual(completed, { status: 200, body: { ...task, done: true } });
  const renamed = await request("PATCH", item, { title: "买面包" });
  assert.deepEqual(renamed, { status: 200, body: { ...task, title: "买面包", done: true } });
  assert.deepEqual((await request("GET", collection)).body, [renamed.body]);

  assert.deepEqual(await request("DELETE", item), { status: 204, body: null });
  assert.deepEqual((await request("GET", collection)).body, []);
});

test("任务 API 拒绝无效输入并区分不存在的任务", async (t) => {
  const { request } = await startTestApp(t);
  assert.equal((await request("POST", "/api/tasks", { title: " " })).status, 400);
  assert.equal((await request("PATCH", "/api/tasks/missing", {})).status, 400);
  assert.equal((await request("PATCH", "/api/tasks/missing", { done: true })).status, 404);
  assert.equal((await request("DELETE", "/api/tasks/missing")).status, 404);
});

test("任务 API 返回按后果与紧迫度计算的优先级", async (t) => {
  const { request } = await startTestApp(t);
  const collection = "/api/tasks";

  const urgent = await request("POST", collection, {
    title: "交房租",
    dueDate: "2026-11-27", // 明天到期（NOW 是 2026-11-26）
    impact: "重",
    effort: "小",
  });
  assert.equal(urgent.status, 201);
  assert.equal(urgent.body.priority, "高");
  assert.equal(urgent.body.impact, "重");
  assert.equal(urgent.body.effort, "小");

  const light = await request("POST", collection, {
    title: "买牛奶",
    impact: "轻",
    effort: "小",
  });
  assert.equal(light.body.priority, "低");

  const deferred = await request("POST", collection, {
    title: "不急的房租",
    dueDate: "2026-11-27",
    impact: "重",
    effort: "小",
    urgency: "不紧迫",
  });
  assert.equal(deferred.body.priority, "中");

  const explicit = await request("POST", collection, {
    title: "重要的牛奶",
    impact: "轻",
    effort: "小",
    priority: "高",
  });
  assert.equal(explicit.body.priority, "高");
});

test("任务 API 修改截止日期后优先级随之变化", async (t) => {
  const { request } = await startTestApp(t);
  const created = await request("POST", "/api/tasks", {
    title: "交报告",
    dueDate: "2026-12-31", // 一个多月后：重 + 不紧迫 = 中
    impact: "重",
    effort: "中",
  });
  assert.equal(created.body.priority, "中");

  const updated = await request("PATCH", `/api/tasks/${created.body.id}`, {
    dueDate: "2026-11-27",
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.priority, "高");
});

test("任务 API 拒绝非法的后果、任务量和优先级", async (t) => {
  const { request } = await startTestApp(t);
  assert.equal((await request("POST", "/api/tasks", { title: "x", impact: "大" })).status, 400);
  assert.equal((await request("POST", "/api/tasks", { title: "x", effort: "特" })).status, 400);
  assert.equal((await request("POST", "/api/tasks", { title: "x", priority: "最高" })).status, 400);
});

test("更新已有 JSON 清单时保留其他任务和扩展字段", async (t) => {
  const { request, filename } = await startTestApp(t);
  const first = { id: "a", title: "买牛奶", done: false, tags: ["errand"] };
  const second = { id: "b", title: "取快递", done: false };
  await writeFile(filename, JSON.stringify([first, second]));

  assert.equal((await request("PATCH", "/api/tasks/a", { done: true })).status, 200);
  assert.deepEqual(createJsonTaskStore(filename).list(), [{ ...first, done: true }, second]);
});

test("任务 API 支持创建子任务并以扁平数组返回", async (t) => {
  const { request } = await startTestApp(t);
  const collection = "/api/tasks";
  const parent = (await request("POST", collection, { title: "准备搬家" })).body;
  const child = await request("POST", collection, {
    title: "联系搬家公司",
    parentId: parent.id,
  });
  assert.equal(child.status, 201);
  assert.equal(child.body.parentId, parent.id);

  const listed = (await request("GET", collection)).body;
  assert.equal(listed.length, 2);
  assert.equal(listed[1].id, child.body.id);
  assert.equal(listed[1].parentId, parent.id);
});

test("任务 API 校验父任务：必须存在且是顶级任务", async (t) => {
  const { request } = await startTestApp(t);
  const collection = "/api/tasks";
  const missing = await request("POST", collection, { title: "买牛奶", parentId: "missing" });
  assert.equal(missing.status, 400);
  assert.match(String(missing.body.error), /父任务不存在/);

  const parent = (await request("POST", collection, { title: "准备搬家" })).body;
  const child = (
    await request("POST", collection, {
      title: "联系搬家公司",
      parentId: parent.id,
    })
  ).body;
  const nested = await request("POST", collection, { title: "查询电话", parentId: child.id });
  assert.equal(nested.status, 400);
  assert.match(String(nested.body.error), /一层子任务/);

  const self = await request("PATCH", `/api/tasks/${parent.id}`, { parentId: parent.id });
  assert.equal(self.status, 400);
  assert.match(String(self.body.error), /自己/);

  const other = (await request("POST", collection, { title: "办公室搬迁" })).body;
  const hasChildren = await request("PATCH", `/api/tasks/${parent.id}`, { parentId: other.id });
  assert.equal(hasChildren.status, 400);
  assert.match(String(hasChildren.body.error), /已经有子任务/);

  assert.equal((await request("PATCH", "/api/tasks/missing", { parentId: parent.id })).status, 404);
});

test("任务 API 可以把已有任务挂到父任务下，也可以移出", async (t) => {
  const { request } = await startTestApp(t);
  const collection = "/api/tasks";
  const parent = (await request("POST", collection, { title: "准备搬家" })).body;
  const task = (await request("POST", collection, { title: "联系搬家公司" })).body;

  const attached = await request("PATCH", `/api/tasks/${task.id}`, { parentId: parent.id });
  assert.equal(attached.status, 200);
  assert.equal(attached.body.parentId, parent.id);

  const detached = await request("PATCH", `/api/tasks/${task.id}`, { parentId: null });
  assert.equal(detached.status, 200);
  assert.equal("parentId" in detached.body, false);
});

test("父子完成状态联动：父任务级联子任务，子任务全部完成时父任务自动完成", async (t) => {
  const { request } = await startTestApp(t);
  const collection = "/api/tasks";
  const parent = (await request("POST", collection, { title: "准备搬家" })).body;
  const first = (
    await request("POST", collection, {
      title: "联系搬家公司",
      parentId: parent.id,
    })
  ).body;
  const second = (await request("POST", collection, { title: "买纸箱", parentId: parent.id })).body;
  const doneStates = async () =>
    ((await request("GET", collection)).body as Array<{ done: boolean }>).map((task) => task.done);
  const findDone = async (id: string) =>
    ((await request("GET", collection)).body as Array<{ id: string; done: boolean }>).find(
      (task) => task.id === id,
    )?.done;

  // 完成父任务 → 两个子任务一起完成。
  await request("PATCH", `/api/tasks/${parent.id}`, { done: true });
  assert.deepEqual(await doneStates(), [true, true, true]);

  // 取消父任务 → 子任务一起恢复。
  await request("PATCH", `/api/tasks/${parent.id}`, { done: false });
  assert.deepEqual(await doneStates(), [false, false, false]);

  // 子任务逐个完成：最后一个完成时父任务自动完成；再取消一个则父任务恢复未完成。
  await request("PATCH", `/api/tasks/${first.id}`, { done: true });
  assert.equal(await findDone(parent.id), false);
  await request("PATCH", `/api/tasks/${second.id}`, { done: true });
  assert.equal(await findDone(parent.id), true);
  await request("PATCH", `/api/tasks/${first.id}`, { done: false });
  assert.equal(await findDone(parent.id), false);
});

test("已完成的父任务新增子任务后恢复未完成", async (t) => {
  const { request } = await startTestApp(t);
  const collection = "/api/tasks";
  const parent = (await request("POST", collection, { title: "准备搬家" })).body;
  await request("PATCH", `/api/tasks/${parent.id}`, { done: true });

  const child = await request("POST", collection, {
    title: "联系搬家公司",
    parentId: parent.id,
  });
  assert.equal(child.status, 201);
  const listed = (await request("GET", collection)).body as Array<{ id: string; done: boolean }>;
  assert.equal(listed.find((task) => task.id === parent.id)?.done, false);
  assert.equal(listed.find((task) => task.id === child.body.id)?.done, false);
});

test("删除父任务级联删除子任务，删除子任务后父任务按剩余子任务重算", async (t) => {
  const { request } = await startTestApp(t);
  const collection = "/api/tasks";
  const parent = (await request("POST", collection, { title: "准备搬家" })).body;
  const first = (
    await request("POST", collection, {
      title: "联系搬家公司",
      parentId: parent.id,
    })
  ).body;
  const second = (await request("POST", collection, { title: "买纸箱", parentId: parent.id })).body;

  // 先完成 first，再删除未完成的 second：剩余子任务全部完成，父任务自动完成。
  await request("PATCH", `/api/tasks/${first.id}`, { done: true });
  assert.equal((await request("DELETE", `/api/tasks/${second.id}`)).status, 204);
  let listed = (await request("GET", collection)).body as Array<{ id: string; done: boolean }>;
  assert.equal(listed.length, 2);
  assert.equal(listed.find((task) => task.id === parent.id)?.done, true);

  // 删除父任务：剩余子任务一起删除。
  assert.equal((await request("DELETE", `/api/tasks/${parent.id}`)).status, 204);
  listed = (await request("GET", collection)).body;
  assert.deepEqual(listed, []);
});

test("任务 API 支持归档完整的已完成家庭并恢复", async (t) => {
  const { request } = await startTestApp(t);
  const collection = "/api/tasks";
  const parent = (await request("POST", collection, { title: "准备搬家" })).body;
  const child = (await request("POST", collection, { title: "联系搬家公司", parentId: parent.id }))
    .body;
  await request("PATCH", `/api/tasks/${parent.id}`, { done: true });

  assert.equal((await request("POST", `/api/tasks/${child.id}/archive`)).status, 400);
  assert.equal((await request("POST", `/api/tasks/${parent.id}/archive`)).status, 204);
  assert.equal((await request("GET", collection)).body.length, 0);
  const archived = (await request("GET", `${collection}?archived=true`)).body;
  assert.equal(archived.length, 2);
  assert.equal(typeof archived[0].archivedAt, "string");
  assert.equal((await request("GET", `${collection}?includeArchived=true`)).body.length, 2);
  assert.equal((await request("PATCH", `/api/tasks/${parent.id}`, { done: false })).status, 409);
  assert.equal((await request("POST", `/api/tasks/${parent.id}/archive`)).status, 409);

  assert.equal((await request("POST", `/api/tasks/${parent.id}/unarchive`)).status, 204);
  assert.equal((await request("GET", collection)).body.length, 2);
});

test("任务 API 拒绝归档未完成任务和不存在的任务", async (t) => {
  const { request } = await startTestApp(t);
  const pending = (await request("POST", "/api/tasks", { title: "未完成" })).body;
  assert.equal((await request("POST", `/api/tasks/${pending.id}/archive`)).status, 400);
  assert.equal((await request("POST", "/api/tasks/missing/archive")).status, 404);
  assert.equal((await request("POST", `/api/tasks/${pending.id}/unarchive`)).status, 409);
});

test("任务 API 一键归档全部已完成", async (t) => {
  const { request } = await startTestApp(t);
  const collection = "/api/tasks";
  const first = (await request("POST", collection, { title: "完成 A" })).body;
  const second = (await request("POST", collection, { title: "完成 B" })).body;
  await request("PATCH", `/api/tasks/${first.id}`, { done: true });
  await request("PATCH", `/api/tasks/${second.id}`, { done: true });
  await request("POST", collection, { title: "仍待办" });

  assert.deepEqual(await request("POST", `${collection}/archive-completed`), {
    status: 200,
    body: { archived: 2 },
  });
  assert.equal((await request("GET", collection)).body.length, 1);
  assert.equal((await request("GET", `${collection}?archived=true`)).body.length, 2);
  assert.deepEqual((await request("POST", `${collection}/archive-completed`)).body, {
    archived: 0,
  });
});

test("任务 API 支持重复任务并在完成时生成下一次", async (t) => {
  const { request } = await startTestApp(t);
  const collection = "/api/tasks";
  const created = await request("POST", collection, {
    title: "喝水",
    dueDate: "2026-11-27",
    repeat: "每天",
    impact: "轻",
    effort: "小",
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.repeat, "每天");

  await request("PATCH", `/api/tasks/${created.body.id}`, { done: true });
  let list = (await request("GET", collection)).body;
  assert.equal(list.length, 1); // 下一次还没到周期开始日，默认清单不显示
  assert.equal(list[0].done, true);

  list = (await request("GET", `${collection}?includeScheduled=true`)).body;
  assert.equal(list.length, 2);
  const next = list.find(
    (task: Record<string, unknown>) => task.title === "喝水" && task.done === false,
  );
  assert.equal(next?.dueDate, "2026-11-28");
  assert.equal(next?.repeat, "每天");
  assert.equal("generatedFrom" in (next ?? {}), false);
  assert.equal("visibleFrom" in (next ?? {}), false);

  await request("PATCH", `/api/tasks/${created.body.id}`, { done: true });
  assert.equal((await request("GET", collection)).body.length, 1);
  assert.equal((await request("GET", `${collection}?includeScheduled=true`)).body.length, 2);
});

test("任务 API 校验重复任务的截止日期、层级和子任务限制", async (t) => {
  const { request } = await startTestApp(t);
  const collection = "/api/tasks";
  const noDate = await request("POST", collection, {
    title: "喝水",
    repeat: "每天",
    impact: "轻",
    effort: "小",
  });
  assert.equal(noDate.status, 400);

  const parent = (await request("POST", collection, { title: "项目" })).body;
  const withParent = await request("POST", collection, {
    title: "子任务",
    dueDate: "2026-11-27",
    repeat: "每天",
    parentId: parent.id,
    impact: "轻",
    effort: "小",
  });
  assert.equal(withParent.status, 400);

  const repeatTask = (
    await request("POST", collection, {
      title: "周报",
      dueDate: "2026-11-27",
      repeat: "每周",
      impact: "重",
      effort: "中",
    })
  ).body;
  assert.equal(
    (await request("PATCH", `/api/tasks/${repeatTask.id}`, { dueDate: null })).status,
    400,
  );
  const cleared = await request("PATCH", `/api/tasks/${repeatTask.id}`, {
    dueDate: null,
    repeat: null,
  });
  assert.equal(cleared.status, 200);
  assert.equal("dueDate" in cleared.body, false);
  assert.equal("repeat" in cleared.body, false);

  const child = (await request("POST", collection, { title: "子项", parentId: parent.id })).body;
  assert.equal(
    (
      await request("PATCH", `/api/tasks/${child.id}`, {
        repeat: "每天",
        dueDate: "2026-11-27",
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await request("PATCH", `/api/tasks/${parent.id}`, {
        repeat: "每天",
        dueDate: "2026-11-27",
      })
    ).status,
    400,
  );
  const repeatParent = (
    await request("POST", collection, {
      title: "重复父任务",
      dueDate: "2026-11-27",
      repeat: "每天",
      impact: "轻",
      effort: "小",
    })
  ).body;
  assert.equal(
    (await request("POST", collection, { title: "不该存在", parentId: repeatParent.id })).status,
    400,
  );
});

test("任务导出：JSON、Markdown 与 ICS", async (t) => {
  const { request, requestText } = await startTestApp(t);
  const collection = "/api/tasks";
  await request("POST", collection, {
    title: "开会, 讨论",
    dueDate: "2026-11-27",
    impact: "重",
    effort: "中",
  });
  const completed = (
    await request("POST", collection, {
      title: "已经完成",
      dueDate: "2026-11-28",
      impact: "轻",
      effort: "小",
    })
  ).body;
  await request("PATCH", `/api/tasks/${completed.id}`, { done: true });
  await request("POST", collection, { title: "没有日期", impact: "轻", effort: "小" });
  const archived = (
    await request("POST", collection, { title: "旧任务", impact: "轻", effort: "小" })
  ).body;
  await request("PATCH", `/api/tasks/${archived.id}`, { done: true });
  await request("POST", `/api/tasks/${archived.id}/archive`);

  const json = await requestText("GET", "/api/export/json");
  assert.equal(json.status, 200);
  assert.match(String(json.headers.get("content-type")), /application\/json/);
  assert.match(String(json.headers.get("content-disposition")), /attachment/);
  const parsed = JSON.parse(json.body);
  assert.equal(parsed.length, 4);
  assert.ok(
    parsed.some(
      (task: Record<string, unknown>) => task.title === "旧任务" && Boolean(task.archivedAt),
    ),
  );

  const markdown = await requestText("GET", "/api/export/markdown");
  assert.equal(markdown.status, 200);
  assert.match(String(markdown.headers.get("content-type")), /text\/markdown/);
  assert.match(markdown.body, /## 待办/);
  assert.match(markdown.body, /## 已完成/);
  assert.match(markdown.body, /## 已归档/);
  assert.match(markdown.body, /开会/);
  assert.match(markdown.body, /旧任务/);

  const ics = await requestText("GET", "/api/export/ics");
  assert.equal(ics.status, 200);
  assert.match(String(ics.headers.get("content-type")), /text\/calendar/);
  assert.ok(ics.body.includes("\r\n"));
  assert.match(ics.body, /DTSTART;VALUE=DATE:20261127/);
  assert.match(ics.body, /DTEND;VALUE=DATE:20261128/);
  assert.match(ics.body, /DTSTAMP:20261126T080000Z/);
  assert.match(ics.body, /SUMMARY:开会\\, 讨论/);
  assert.equal((ics.body.match(/BEGIN:VEVENT/g) ?? []).length, 1);
  assert.doesNotMatch(ics.body, /已经完成|没有日期|旧任务/);
});

test("聊天 API 只将有效的完整对话传给智能体，并返回其回复", async (t) => {
  const { request, conversations, selections } = await startTestApp(t);
  const messages = [
    { role: "user", content: "你好" },
    { role: "assistant", content: "你好！" },
    { role: "user", content: "今天有哪些待办？" },
  ];
  const valid = await request("POST", "/api/chat", { messages });
  assert.deepEqual(valid, { status: 200, body: { reply: "收到" } });

  const invalid = await request("POST", "/api/chat", { messages: messages.slice(0, 2) });
  assert.equal(invalid.status, 400);
  assert.deepEqual(conversations, [messages]);
  assert.deepEqual(selections, [undefined]);
});

test("聊天 API 把勾选的操作原样传给智能体", async (t) => {
  const { request, conversations, selections } = await startTestApp(t);
  const action: ConfirmAction = { label: "删除：买牛奶", op: "delete", taskId: "task-1" };
  const messages = [{ role: "user", content: "已选择：删除：买牛奶" }];
  const valid = await request("POST", "/api/chat", { messages, selection: [action] });
  assert.deepEqual(valid, { status: 200, body: { reply: "收到" } });
  assert.deepEqual(conversations, [messages]);
  assert.deepEqual(selections, [[action]]);
});

test("聊天 API 拒绝格式不正确的勾选操作", async (t) => {
  const { request } = await startTestApp(t);
  const invalid = await request("POST", "/api/chat", {
    messages: [{ role: "user", content: "已选择" }],
    selection: [{ label: "删除", op: "删除" }],
  });
  assert.equal(invalid.status, 400);
  assert.match(String(invalid.body?.error), /格式不正确/);
});

test("聊天 API 响应里原样带回候选列表", async (t) => {
  const actions: ConfirmAction[] = [
    { label: "完成：买牛奶", op: "update", taskId: "task-1", fields: { done: true } },
  ];
  const { request } = await startTestApp(t, async () => ({
    content: "请勾选要执行的操作。",
    confirm: { actions },
  }));
  const valid = await request("POST", "/api/chat", {
    messages: [{ role: "user", content: "牛奶买好了" }],
  });
  assert.deepEqual(valid, {
    status: 200,
    body: { reply: "请勾选要执行的操作。", confirm: { actions } },
  });
});
