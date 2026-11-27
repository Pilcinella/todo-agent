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

async function startTestApp(t: TestContext, replyImpl?: AppDependencies["reply"]) {
  const directory = await mkdtemp(join(tmpdir(), "todo-agent-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = join(directory, "tasks.json");
  const conversations: ChatMessage[][] = [];
  const selections: (ConfirmAction[] | undefined)[] = [];
  const reply: AppDependencies["reply"] = replyImpl ?? (async () => ({ content: "收到" }));
  const app = createApp({
    tasks: createJsonTaskStore(filename),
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

  return { request, conversations, selections, filename };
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

test("更新已有 JSON 清单时保留其他任务和扩展字段", async (t) => {
  const { request, filename } = await startTestApp(t);
  const first = { id: "a", title: "买牛奶", done: false, priority: 1 };
  const second = { id: "b", title: "取快递", done: false };
  await writeFile(filename, JSON.stringify([first, second]));

  assert.equal((await request("PATCH", "/api/tasks/a", { done: true })).status, 200);
  assert.deepEqual(createJsonTaskStore(filename).list(), [{ ...first, done: true }, second]);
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
