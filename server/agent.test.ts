import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type OpenAI from "openai";
import type { ChatMessage } from "../shared/chat.ts";
import { createAgent } from "./agent.ts";
import { model } from "./model.ts";
import { createJsonTaskStore } from "./task-store.ts";

const NOW = new Date("2026-11-26T08:00:00.000Z"); // 北京时间 2026-11-26 16:00
const now = () => NOW;

interface ScriptedToolCall {
  id: string;
  name: string;
  args?: unknown;
}

interface ScriptedReply {
  content?: string;
  toolCalls?: ScriptedToolCall[];
  finishReason?: string;
}

/** 按脚本逐次返回固定回复的假客户端，同时记录每次请求，便于断言。 */
function createScriptedClient(script: ScriptedReply[]) {
  const requests: { model: string; messages: Array<Record<string, unknown>> }[] = [];
  let step = 0;
  const client = {
    chat: {
      completions: {
        async create(request: { model: string; messages: Array<Record<string, unknown>> }) {
          requests.push(request);
          const reply = script[step++];
          if (!reply) throw new Error(`脚本里没有第 ${step} 次调用的回复`);
          return {
            choices: [
              {
                finish_reason: reply.finishReason ?? (reply.toolCalls ? "tool_calls" : "stop"),
                message: {
                  content: reply.content ?? null,
                  tool_calls: reply.toolCalls?.map((call) => ({
                    id: call.id,
                    type: "function",
                    function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) },
                  })),
                },
              },
            ],
          };
        },
      },
    },
  };
  return { client: client as unknown as OpenAI, requests };
}

function toolResults(request: { messages: Array<Record<string, unknown>> }) {
  return request.messages
    .filter((message) => message.role === "tool")
    .map((message) => JSON.parse(String(message.content)));
}

async function createStore(t: TestContext, titles: string[] = []) {
  const directory = await mkdtemp(join(tmpdir(), "todo-agent-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const tasks = createJsonTaskStore(join(directory, "tasks.json"));
  for (const title of titles) tasks.create(title);
  return tasks;
}

test("系统提示包含当前时间与任务清单，模型名来自配置", async (t) => {
  const tasks = await createStore(t);
  const { client, requests } = createScriptedClient([{ content: "你好！" }]);
  await createAgent({ tasks, client, now })([{ role: "user", content: "你好" }]);
  const request = requests[0];
  assert.equal(request.model, model);
  const system = String(request.messages[0]?.content);
  assert.match(system, /2026-11-26/);
  assert.match(system, /清单为空/);
  assert.equal(request.messages.length, 2); // 1 条系统提示 + 1 条用户消息
});

test("创建任务：执行工具后把最终回复返回给用户", async (t) => {
  const tasks = await createStore(t);
  const { client, requests } = createScriptedClient([
    { toolCalls: [{ id: "call-1", name: "create_task", args: { title: "买牛奶" } }] },
    { content: "已记下「买牛奶」！" },
  ]);
  const answer = await createAgent({ tasks, client, now })([
    { role: "user", content: "帮我记一下买牛奶" },
  ]);
  assert.equal(answer, "已记下「买牛奶」！");
  assert.deepEqual(
    tasks.list().map((task) => task.title),
    ["买牛奶"],
  );
  const [result] = toolResults(requests[1]);
  assert.deepEqual(result.created, { number: 1, title: "买牛奶", done: false });
  assert.deepEqual(result.tasks, [{ number: 1, title: "买牛奶", done: false }]);
});

test("按序号标记完成：对准目标任务，并把最新清单回传给模型", async (t) => {
  const tasks = await createStore(t, ["买牛奶", "取快递"]);
  const { client, requests } = createScriptedClient([
    { toolCalls: [{ id: "call-1", name: "update_task", args: { number: 1, done: true } }] },
    { content: "「买牛奶」已完成。" },
  ]);
  const answer = await createAgent({ tasks, client, now })([
    { role: "user", content: "牛奶买好了" },
  ]);
  assert.equal(answer, "「买牛奶」已完成。");
  const list = tasks.list();
  assert.equal(list[0]?.done, true);
  assert.equal(list[1]?.done, false);
  const system = String(requests[0].messages[0]?.content);
  assert.match(system, /\[未完成\] 买牛奶/);
  const [result] = toolResults(requests[1]);
  assert.deepEqual(result.updated, { number: 1, title: "买牛奶", done: true });
  assert.deepEqual(result.tasks, [
    { number: 1, title: "买牛奶", done: true },
    { number: 2, title: "取快递", done: false },
  ]);
});

test("工具参数无效时把错误回喂给模型并允许其修正", async (t) => {
  const tasks = await createStore(t);
  const { client, requests } = createScriptedClient([
    { toolCalls: [{ id: "call-1", name: "create_task", args: { title: " " } }] },
    { toolCalls: [{ id: "call-2", name: "create_task", args: { title: "取快递" } }] },
    { content: "好的，已记下「取快递」。" },
  ]);
  const answer = await createAgent({ tasks, client, now })([
    { role: "user", content: "记一下取快递" },
  ]);
  assert.equal(answer, "好的，已记下「取快递」。");
  assert.deepEqual(
    tasks.list().map((task) => task.title),
    ["取快递"],
  );
  const [first] = toolResults(requests[1]);
  assert.match(String(first.error), /参数无效/);
});

test("序号超出清单时提示核对，而不是误操作别的任务", async (t) => {
  const tasks = await createStore(t, ["买牛奶"]);
  const { client, requests } = createScriptedClient([
    { toolCalls: [{ id: "call-1", name: "delete_task", args: { number: 2 } }] },
    { content: "清单里只有一条任务，没有第 2 条。" },
  ]);
  const answer = await createAgent({ tasks, client, now })([
    { role: "user", content: "把第二条删了" },
  ]);
  assert.equal(answer, "清单里只有一条任务，没有第 2 条。");
  assert.equal(tasks.list().length, 1);
  const [result] = toolResults(requests[1]);
  assert.match(String(result.error), /第 2 条任务/);
});

test("未知工具名时把可用操作回传给模型", async (t) => {
  const tasks = await createStore(t);
  const { client, requests } = createScriptedClient([
    { toolCalls: [{ id: "call-1", name: "search_web", args: {} }] },
    { content: "我目前只能管理待办清单。" },
  ]);
  const answer = await createAgent({ tasks, client, now })([
    { role: "user", content: "今天天气怎么样" },
  ]);
  assert.equal(answer, "我目前只能管理待办清单。");
  const [result] = toolResults(requests[1]);
  assert.match(String(result.error), /未知操作/);
});

test("工具调用批数超过上限时停止并如实告知", async (t) => {
  const tasks = await createStore(t);
  const script = Array.from({ length: 10 }, (_, index) => ({
    toolCalls: [{ id: `call-${index}`, name: "list_tasks", args: {} }],
  }));
  const { client, requests } = createScriptedClient(script);
  const answer = await createAgent({ tasks, client, now })([{ role: "user", content: "看看清单" }]);
  assert.equal(requests.length, 6);
  assert.match(answer, /先停下来/);
});

test("没有密钥时返回可操作的接入提示，而不是让请求失败", async (t) => {
  const tasks = await createStore(t);
  const previous = process.env.DEEPSEEK_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  t.after(() => {
    if (previous !== undefined) process.env.DEEPSEEK_API_KEY = previous;
  });
  const answer = await createAgent({ tasks, now })([{ role: "user", content: "你好" }]);
  assert.match(answer, /DEEPSEEK_API_KEY/);
});

test("模型请求异常时返回兜底话术", async (t) => {
  const tasks = await createStore(t);
  const failing = {
    chat: {
      completions: {
        async create() {
          throw new Error("模拟网络错误");
        },
      },
    },
  };
  const answer = await createAgent({ tasks, client: failing as unknown as OpenAI, now })([
    { role: "user", content: "你好" },
  ]);
  assert.match(answer, /稍后再试/);
});

test("写入成功后模型中途断连时，如实报告已保存的操作", async (t) => {
  const tasks = await createStore(t);
  let step = 0;
  const failingMidTurn = {
    chat: {
      completions: {
        async create() {
          if (step++ === 0) {
            return {
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    content: null,
                    tool_calls: [
                      {
                        id: "call-1",
                        type: "function",
                        function: {
                          name: "create_task",
                          arguments: JSON.stringify({ title: "买牛奶" }),
                        },
                      },
                    ],
                  },
                },
              ],
            };
          }
          throw new Error("模拟第二轮断连");
        },
      },
    },
  };
  const answer = await createAgent({ tasks, client: failingMidTurn as unknown as OpenAI, now })([
    { role: "user", content: "记一下买牛奶" },
  ]);
  assert.match(answer, /已记下「买牛奶」/);
  assert.match(answer, /已经保存/);
  assert.deepEqual(
    tasks.list().map((task) => task.title),
    ["买牛奶"],
  );
});

test("模型输出被截断时仍报告已保存的操作", async (t) => {
  const tasks = await createStore(t, ["取快递"]);
  const { client } = createScriptedClient([
    { toolCalls: [{ id: "call-1", name: "update_task", args: { number: 1, done: true } }] },
    { content: "已完", finishReason: "length" },
  ]);
  const answer = await createAgent({ tasks, client, now })([
    { role: "user", content: "取快递办完了" },
  ]);
  assert.match(answer, /已将「取快递」标记为已完成/);
  assert.match(answer, /截断/);
  assert.equal(tasks.list()[0]?.done, true);
});

test("无写入时输出被截断则提示拆小重试", async (t) => {
  const tasks = await createStore(t);
  const { client } = createScriptedClient([{ content: "很长", finishReason: "length" }]);
  const answer = await createAgent({ tasks, client, now })([{ role: "user", content: "看看清单" }]);
  assert.match(answer, /输出上限/);
});

test("达到轮次上限时把已保存的操作一并报告", async (t) => {
  const tasks = await createStore(t);
  const script = [
    { toolCalls: [{ id: "call-1", name: "create_task", args: { title: "买牛奶" } }] },
    ...Array.from({ length: 10 }, (_, index) => ({
      toolCalls: [{ id: `call-${index + 2}`, name: "list_tasks", args: {} }],
    })),
  ];
  const { client } = createScriptedClient(script);
  const answer = await createAgent({ tasks, client, now })([{ role: "user", content: "看看清单" }]);
  assert.match(answer, /已记下「买牛奶」/);
  assert.match(answer, /先停下来/);
  assert.equal(tasks.list().length, 1);
});

test("过长的对话历史会被截断到上限", async (t) => {
  const tasks = await createStore(t);
  const { client, requests } = createScriptedClient([{ content: "好的。" }]);
  const history: ChatMessage[] = Array.from({ length: 45 }, (_, index) => ({
    role: "user",
    content: `消息 ${index}`,
  }));
  await createAgent({ tasks, client, now })(history);
  assert.equal(requests[0].messages.length, 41); // 40 条历史 + 1 条系统提示
});
