import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { APIError } from "openai";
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
    .map((message) => JSON.parse(String(message.content)) as Record<string, any>);
}

/** deepEqual 时忽略工具结果里服务端计算的到期状态标注。 */
function withoutDueState(task: Record<string, any>) {
  const { dueDate, dueState, ...rest } = task;
  void dueDate;
  void dueState;
  return rest;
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
    {
      toolCalls: [
        {
          id: "call-1",
          name: "create_task",
          args: { title: "买牛奶", impact: "轻", effort: "小" },
        },
      ],
    },
    { content: "已记下「买牛奶」！" },
  ]);
  const answer = await createAgent({ tasks, client, now })([
    { role: "user", content: "帮我记一下买牛奶" },
  ]);
  assert.equal(answer.content, "已记下「买牛奶」！");
  assert.deepEqual(
    tasks.list().map((task) => task.title),
    ["买牛奶"],
  );
  const [result] = toolResults(requests[1]);
  assert.deepEqual(result.created, {
    number: 1,
    title: "买牛奶",
    done: false,
    impact: "轻",
    effort: "小",
    priority: "低",
  });
  assert.deepEqual(result.tasks, [
    { number: 1, title: "买牛奶", done: false, impact: "轻", effort: "小", priority: "低" },
  ]);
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
  assert.equal(answer.content, "「买牛奶」已完成。");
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
    {
      toolCalls: [
        { id: "call-1", name: "create_task", args: { title: " ", impact: "轻", effort: "小" } },
      ],
    },
    {
      toolCalls: [
        {
          id: "call-2",
          name: "create_task",
          args: { title: "取快递", impact: "轻", effort: "小" },
        },
      ],
    },
    { content: "好的，已记下「取快递」。" },
  ]);
  const answer = await createAgent({ tasks, client, now })([
    { role: "user", content: "记一下取快递" },
  ]);
  assert.equal(answer.content, "好的，已记下「取快递」。");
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
  assert.equal(answer.content, "清单里只有一条任务，没有第 2 条。");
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
  assert.equal(answer.content, "我目前只能管理待办清单。");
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
  assert.match(answer.content, /先停下来/);
});

test("没有密钥时返回可操作的接入提示，而不是让请求失败", async (t) => {
  const tasks = await createStore(t);
  const previous = process.env.DEEPSEEK_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  t.after(() => {
    if (previous !== undefined) process.env.DEEPSEEK_API_KEY = previous;
  });
  const answer = await createAgent({ tasks, now })([{ role: "user", content: "你好" }]);
  assert.match(answer.content, /DEEPSEEK_API_KEY/);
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
  assert.match(answer.content, /稍后再试/);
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
                          arguments: JSON.stringify({
                            title: "买牛奶",
                            impact: "轻",
                            effort: "小",
                          }),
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
  assert.match(answer.content, /已记下「买牛奶」/);
  assert.match(answer.content, /已经保存/);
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
  assert.match(answer.content, /已将「取快递」标记为已完成/);
  assert.match(answer.content, /截断/);
  assert.equal(tasks.list()[0]?.done, true);
});

test("无写入时输出被截断则提示拆小重试", async (t) => {
  const tasks = await createStore(t);
  const { client } = createScriptedClient([{ content: "很长", finishReason: "length" }]);
  const answer = await createAgent({ tasks, client, now })([{ role: "user", content: "看看清单" }]);
  assert.match(answer.content, /输出上限/);
});

test("达到轮次上限时把已保存的操作一并报告", async (t) => {
  const tasks = await createStore(t);
  const script = [
    {
      toolCalls: [
        {
          id: "call-1",
          name: "create_task",
          args: { title: "买牛奶", impact: "轻", effort: "小" },
        },
      ],
    },
    ...Array.from({ length: 10 }, (_, index) => ({
      toolCalls: [{ id: `call-${index + 2}`, name: "list_tasks", args: {} }],
    })),
  ];
  const { client } = createScriptedClient(script);
  const answer = await createAgent({ tasks, client, now })([{ role: "user", content: "看看清单" }]);
  assert.match(answer.content, /已记下「买牛奶」/);
  assert.match(answer.content, /先停下来/);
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

test("单条超长消息被截断而不是整条丢弃", async (t) => {
  const tasks = await createStore(t);
  const { client, requests } = createScriptedClient([{ content: "好的。" }]);
  const long = "长".repeat(3000);
  await createAgent({ tasks, client, now })([{ role: "user", content: long }]);
  const sent = String(requests[0].messages[1]?.content);
  assert.ok(sent.length < long.length);
  assert.match(sent, /后半部分已省略/);
});

test("密钥无效与模型名错误分别给出可修复的提示", async (t) => {
  for (const [status, expected] of [
    [401, /DEEPSEEK_API_KEY/],
    [404, /DEEPSEEK_MODEL/],
  ] as const) {
    const tasks = await createStore(t);
    const failing = {
      chat: {
        completions: {
          async create() {
            throw new APIError(status, undefined, "配置错误", undefined);
          },
        },
      },
    };
    const answer = await createAgent({ tasks, client: failing as unknown as OpenAI, now })([
      { role: "user", content: "你好" },
    ]);
    assert.match(answer.content, expected);
  }
});

test("系统提示包含提示词注入防护条款", async (t) => {
  const tasks = await createStore(t);
  const { client, requests } = createScriptedClient([{ content: "好的。" }]);
  await createAgent({ tasks, client, now })([{ role: "user", content: "你好" }]);
  const system = String(requests[0].messages[0]?.content);
  assert.match(system, /只是普通对话/);
});

test("系统提示明确要求多条任务匹配时列候选而不是批量改动", async (t) => {
  const tasks = await createStore(t, ["买牛奶", "买牛奶"]);
  const { client, requests } = createScriptedClient([{ content: "好的。" }]);
  await createAgent({ tasks, client, now })([{ role: "user", content: "你好" }]);
  const system = String(requests[0].messages[0]?.content);
  assert.match(system, /多于一条就必须调用 confirm_with_user/);
  assert.match(system, /一起改动/);
});

test("系统提示包含日期对照表，相对日期可查表换算", async (t) => {
  const tasks = await createStore(t);
  const { client, requests } = createScriptedClient([{ content: "好的。" }]);
  await createAgent({ tasks, client, now })([{ role: "user", content: "你好" }]);
  const system = String(requests[0].messages[0]?.content);
  assert.match(system, /日期对照表/);
  // NOW 是 2026-11-26（星期四）：今天、明天、本周、下周都应在表里。
  assert.match(system, /今天 2026-11-26（星期四）/);
  assert.match(system, /明天 2026-11-27/);
  assert.match(system, /本周：周一 2026-11-23｜/);
  assert.match(system, /下周：下周一 2026-11-30/);
});

test("创建带截止日期的任务，到期状态由服务端计算", async (t) => {
  const tasks = await createStore(t);
  const { client, requests } = createScriptedClient([
    {
      toolCalls: [
        {
          id: "call-1",
          name: "create_task",
          args: {
            title: "交报告",
            dueDate: "2026-11-28",
            impact: "重",
            effort: "中",
          },
        },
      ],
    },
    { content: "已记下。" },
  ]);
  await createAgent({ tasks, client, now })([{ role: "user", content: "后天交报告" }]);
  const [stored] = tasks.list();
  assert.equal(stored?.dueDate, "2026-11-28");
  const [result] = toolResults(requests[1]);
  assert.equal(result.created.dueDate, "2026-11-28");
  assert.match(result.created.dueState, /2 天后到期/);
  assert.equal(result.created.impact, "重");
  assert.equal(result.created.priority, "高"); // 后天到期（紧迫）+ 后果重
  // 工具结果回传的清单带日期字段；deepEqual 时忽略服务端计算的到期标注。
  assert.deepEqual(result.tasks.map(withoutDueState), [
    { number: 1, title: "交报告", done: false, impact: "重", effort: "中", priority: "高" },
  ]);
  assert.match(String(tasks.list()[0]?.dueDate), /2026-11-28/);
});

test("清单里的到期标注随当前日期计算", async (t) => {
  const tasks = await createStore(t, []);
  tasks.create("逾期任务", { dueDate: "2026-11-20" });
  tasks.create("今天任务", { dueDate: "2026-11-26" });
  const { client, requests } = createScriptedClient([{ content: "好的。" }]);
  await createAgent({ tasks, client, now })([{ role: "user", content: "你好" }]);
  const system = String(requests[0].messages[0]?.content);
  assert.match(system, /逾期任务，截止 2026-11-20（已逾期 6 天）/);
  assert.match(system, /今天任务，截止 2026-11-26（今天到期）/);
});

test("按序号清除截止日期", async (t) => {
  const tasks = await createStore(t, []);
  tasks.create("交报告", { dueDate: "2026-11-28" });
  const { client, requests } = createScriptedClient([
    { toolCalls: [{ id: "call-1", name: "update_task", args: { number: 1, clearDueDate: true } }] },
    { content: "已清除截止日期。" },
  ]);
  await createAgent({ tasks, client, now })([{ role: "user", content: "交报告不限时间了" }]);
  const [stored] = tasks.list();
  assert.equal(stored?.dueDate, undefined);
  const [result] = toolResults(requests[1]);
  assert.equal(result.updated.dueDate, undefined);
  assert.deepEqual(result.tasks.map(withoutDueState), [
    { number: 1, title: "交报告", done: false },
  ]);
});

test("创建带显式优先级和任务量的任务，标注随清单回传", async (t) => {
  const tasks = await createStore(t);
  const { client, requests } = createScriptedClient([
    {
      toolCalls: [
        {
          id: "call-1",
          name: "create_task",
          args: { title: "交报告", impact: "重", effort: "大", priority: "高" },
        },
      ],
    },
    { content: "已记下。" },
  ]);
  await createAgent({ tasks, client, now })([
    { role: "user", content: "记一下交报告，优先级高，任务量大" },
  ]);
  const [stored] = tasks.list();
  assert.equal(stored?.priority, "高");
  assert.equal(stored?.effort, "大");
  const [result] = toolResults(requests[1]);
  assert.deepEqual(result.created, {
    number: 1,
    title: "交报告",
    done: false,
    impact: "重",
    effort: "大",
    priority: "高",
  });
});

test("按序号修改优先级并清除任务量", async (t) => {
  const tasks = await createStore(t, []);
  tasks.create("交报告", { impact: "重", priority: "中", effort: "中" });
  const { client } = createScriptedClient([
    {
      toolCalls: [
        {
          id: "call-1",
          name: "update_task",
          args: { number: 1, priority: "高", clearEffort: true },
        },
      ],
    },
    { content: "已更新。" },
  ]);
  const answer = await createAgent({ tasks, client, now })([
    { role: "user", content: "交报告提到最高优先级，任务量先不用记了" },
  ]);
  assert.equal(answer.content, "已更新。");
  const [stored] = tasks.list();
  assert.equal(stored?.priority, "高");
  assert.equal(stored?.effort, undefined);
});

test("系统提示的清单标注包含优先级、后果和任务量", async (t) => {
  const tasks = await createStore(t, []);
  tasks.create("交报告", { impact: "重", priority: "高", effort: "大" });
  const { client, requests } = createScriptedClient([{ content: "好的。" }]);
  await createAgent({ tasks, client, now })([{ role: "user", content: "你好" }]);
  const system = String(requests[0].messages[0]?.content);
  assert.match(system, /交报告（优先级高，后果重，任务量大）/);
});

test("自主评估：按后果和紧迫度计算优先级", async (t) => {
  const tasks = await createStore(t);
  const { client, requests } = createScriptedClient([
    {
      toolCalls: [
        {
          id: "call-1",
          name: "create_task",
          args: { title: "交房租", dueDate: "2026-11-27", impact: "重", effort: "小" },
        },
      ],
    },
    { content: "已记下，优先级高。" },
  ]);
  const answer = await createAgent({ tasks, client, now })([
    { role: "user", content: "帮我记一下明天交房租" },
  ]);
  assert.equal(answer.content, "已记下，优先级高。");
  const [stored] = tasks.list();
  assert.equal(stored?.impact, "重");
  assert.equal(stored?.effort, "小");
  assert.equal(stored?.priority, undefined); // 优先级是推导出来的，不落盘
  const [result] = toolResults(requests[1]);
  assert.equal(result.created.priority, "高");
});

test("自主评估：用户说「不急」时把紧迫度压到不紧迫", async (t) => {
  const tasks = await createStore(t);
  tasks.create("交房租", { impact: "重", effort: "小", dueDate: "2026-11-27" });
  const { client, requests } = createScriptedClient([
    { toolCalls: [{ id: "call-1", name: "update_task", args: { number: 1, urgency: "不紧迫" } }] },
    { content: "好的，优先级降为中。" },
  ]);
  await createAgent({ tasks, client, now })([{ role: "user", content: "交房租不急" }]);
  const [stored] = tasks.list();
  assert.equal(stored?.urgency, "不紧迫");
  assert.equal(stored?.priority, undefined); // 「不急」只覆盖紧迫度，优先级仍由系统推导
  const [result] = toolResults(requests[1]);
  assert.equal(result.updated.priority, "中");
});

test("自主评估：用户直接指定优先级时覆盖自动计算", async (t) => {
  const tasks = await createStore(t);
  const { client, requests } = createScriptedClient([
    {
      toolCalls: [
        {
          id: "call-1",
          name: "create_task",
          args: { title: "买牛奶", impact: "轻", effort: "小", priority: "高" },
        },
      ],
    },
    { content: "已记下，优先级高。" },
  ]);
  await createAgent({ tasks, client, now })([{ role: "user", content: "记一下买牛奶，优先级高" }]);
  const [stored] = tasks.list();
  assert.equal(stored?.priority, "高");
  const [result] = toolResults(requests[1]);
  assert.equal(result.created.priority, "高");
});

test("自主评估：修改截止日期后优先级自动重算", async (t) => {
  const tasks = await createStore(t);
  tasks.create("交报告", { impact: "重", effort: "中", dueDate: "2026-12-31" });
  const { client, requests } = createScriptedClient([
    {
      toolCalls: [
        { id: "call-1", name: "update_task", args: { number: 1, dueDate: "2026-11-27" } },
      ],
    },
    { content: "已提前，优先级升为高。" },
  ]);
  await createAgent({ tasks, client, now })([{ role: "user", content: "交报告提前到明天" }]);
  // 一个月后才到期时是「重 + 不紧迫 = 中」，提前到明天后变成「重 + 紧迫 = 高」。
  const [result] = toolResults(requests[1]);
  assert.equal(result.updated.priority, "高");
});

test("创建任务缺少后果或任务量时把错误回喂给模型", async (t) => {
  const tasks = await createStore(t);
  const { client, requests } = createScriptedClient([
    { toolCalls: [{ id: "call-1", name: "create_task", args: { title: "买牛奶" } }] },
    {
      toolCalls: [
        {
          id: "call-2",
          name: "create_task",
          args: { title: "买牛奶", impact: "轻", effort: "小" },
        },
      ],
    },
    { content: "已记下。" },
  ]);
  await createAgent({ tasks, client, now })([{ role: "user", content: "记一下买牛奶" }]);
  const [first] = toolResults(requests[1]);
  assert.match(String(first.error), /参数无效/);
  assert.equal(tasks.list().length, 1);
});

test("系统提示包含任务评估标准，要求自主判断", async (t) => {
  const tasks = await createStore(t);
  const { client, requests } = createScriptedClient([{ content: "好的。" }]);
  await createAgent({ tasks, client, now })([{ role: "user", content: "你好" }]);
  const system = String(requests[0].messages[0]?.content);
  assert.match(system, /后果 impact/);
  assert.match(system, /任务量 effort/);
  assert.match(system, /重\+紧迫=高/);
  assert.match(system, /不急/);
});

test("非法日期参数被拒绝并回喂给模型", async (t) => {
  const tasks = await createStore(t);
  const { client, requests } = createScriptedClient([
    {
      toolCalls: [
        {
          id: "call-1",
          name: "create_task",
          args: { title: "交报告", dueDate: "2026-02-30", impact: "重", effort: "中" },
        },
      ],
    },
    {
      toolCalls: [
        {
          id: "call-2",
          name: "create_task",
          args: { title: "交报告", dueDate: "2026-11-27", impact: "重", effort: "中" },
        },
      ],
    },
    { content: "已记下。" },
  ]);
  await createAgent({ tasks, client, now })([{ role: "user", content: "记一下交报告" }]);
  assert.equal(tasks.list()[0]?.dueDate, "2026-11-27");
  const [first] = toolResults(requests[1]);
  assert.match(String(first.error), /真实存在/);
});

test("消歧：模型列出候选操作时返回可勾选的列表，本轮不再调用模型", async (t) => {
  const tasks = await createStore(t, ["买全脂牛奶", "买脱脂牛奶"]);
  const { client, requests } = createScriptedClient([
    {
      toolCalls: [
        {
          id: "call-1",
          name: "confirm_with_user",
          args: {
            prompt: "清单里有两条牛奶任务，请勾选要删除的。",
            actions: [
              { label: "删除：买全脂牛奶", delete: { number: 1 } },
              { label: "删除：买脱脂牛奶", delete: { number: 2 } },
            ],
          },
        },
      ],
    },
  ]);
  const answer = await createAgent({ tasks, client, now })([
    { role: "user", content: "牛奶这条删掉吧" },
  ]);
  assert.equal(answer.content, "清单里有两条牛奶任务，请勾选要删除的。");
  assert.equal(requests.length, 1); // 生成候选列表即结束本轮，不再多调一次模型
  assert.deepEqual(answer.confirm?.actions, [
    { label: "删除：买全脂牛奶", op: "delete", taskId: tasks.list()[0]?.id },
    { label: "删除：买脱脂牛奶", op: "delete", taskId: tasks.list()[1]?.id },
  ]);
  assert.equal(tasks.list().length, 2); // 展示候选列表本身不改动任务
});

test("消歧：候选引用不存在的序号时把错误回喂给模型修正", async (t) => {
  const tasks = await createStore(t, ["买牛奶"]);
  const { client, requests } = createScriptedClient([
    {
      toolCalls: [
        {
          id: "call-1",
          name: "confirm_with_user",
          args: {
            prompt: "选一下要删哪条。",
            actions: [{ label: "删除第 3 条", delete: { number: 3 } }],
          },
        },
      ],
    },
    { content: "清单里只有一条任务，请再说一遍要删除哪条。" },
  ]);
  const answer = await createAgent({ tasks, client, now })([{ role: "user", content: "删掉那条" }]);
  assert.equal(answer.content, "清单里只有一条任务，请再说一遍要删除哪条。");
  assert.equal(answer.confirm, undefined);
  const [result] = toolResults(requests[1]);
  assert.match(String(result.error), /序号 3 不在清单里/);
});

test("消歧：先落盘再请求确认时，回复同时保留收据与候选列表", async (t) => {
  const tasks = await createStore(t, ["买牛奶"]);
  const { client, requests } = createScriptedClient([
    {
      toolCalls: [
        {
          id: "call-1",
          name: "create_task",
          args: { title: "交房租", impact: "重", effort: "小" },
        },
        {
          id: "call-2",
          name: "confirm_with_user",
          args: {
            prompt: "你说的牛奶是「买牛奶」吗？请勾选要执行的操作。",
            actions: [{ label: "完成：买牛奶", update: { number: 1, done: true } }],
          },
        },
      ],
    },
  ]);
  const answer = await createAgent({ tasks, client, now })([
    { role: "user", content: "牛奶买好了，顺便记一下交房租" },
  ]);
  assert.match(answer.content, /已记下「交房租」/);
  assert.match(answer.content, /请勾选/);
  assert.equal(requests.length, 1);
  assert.deepEqual(answer.confirm?.actions, [
    { label: "完成：买牛奶", op: "update", taskId: tasks.list()[0]?.id, fields: { done: true } },
  ]);
});

test("勾选确认：所选操作直接执行，不再调用模型", async (t) => {
  const tasks = await createStore(t, ["买全脂牛奶", "买脱脂牛奶", "取快递"]);
  // 空脚本：一旦调用模型就会因脚本耗尽而报错，用来断言确认路径不经过模型。
  const { client, requests } = createScriptedClient([]);
  const answer = await createAgent({ tasks, client, now })(
    [{ role: "user", content: "已选择：删除：买全脂牛奶；把「买脱脂牛奶」标记为完成" }],
    [
      { label: "删除：买全脂牛奶", op: "delete", taskId: tasks.list()[0]?.id },
      {
        label: "把「买脱脂牛奶」标记为完成",
        op: "update",
        taskId: tasks.list()[1]?.id,
        fields: { done: true },
      },
    ],
  );
  assert.equal(requests.length, 0);
  assert.match(answer.content, /已删除「买全脂牛奶」/);
  assert.match(answer.content, /已将「买脱脂牛奶」标记为已完成/);
  assert.deepEqual(
    tasks.list().map((task) => `${task.title}:${task.done}`),
    ["买脱脂牛奶:true", "取快递:false"],
  );
});

test("勾选确认：确认前目标任务已被删除时如实报告，不误伤其他操作", async (t) => {
  const tasks = await createStore(t, ["取快递"]);
  const answer = await createAgent({ tasks, now })(
    [{ role: "user", content: "已选择：删除那条已不存在的任务" }],
    [
      { label: "删除：买牛奶", op: "delete", taskId: "missing" },
      {
        label: "把「取快递」标记为完成",
        op: "update",
        taskId: tasks.list()[0]?.id,
        fields: { done: true },
      },
    ],
  );
  assert.match(answer.content, /已经不存在/);
  assert.match(answer.content, /已将「取快递」标记为已完成/);
  assert.equal(tasks.list()[0]?.done, true);
});

test("勾选确认：候选里可以包含新建操作", async (t) => {
  const tasks = await createStore(t);
  const answer = await createAgent({ tasks, now })(
    [{ role: "user", content: "已选择：记下「热牛奶」" }],
    [
      {
        label: "新建：热牛奶",
        op: "create",
        fields: { title: "热牛奶", impact: "轻", effort: "小" },
      },
    ],
  );
  assert.match(answer.content, /已记下「热牛奶」/);
  assert.deepEqual(
    tasks.list().map((task) => `${task.title}:${task.impact}:${task.effort}`),
    ["热牛奶:轻:小"],
  );
});

test("子任务：给已完成的父任务新增子任务时自动恢复待办并并入", async (t) => {
  const tasks = await createStore(t);
  const parent = tasks.create("准备搬家");
  tasks.create("整理旧物", { parentId: parent.id });
  tasks.update(parent.id, { done: true }); // 手动勾选父任务，旧子任务一并完成
  const { client, requests } = createScriptedClient([
    {
      toolCalls: [
        {
          id: "call-1",
          name: "create_task",
          args: { title: "联系搬家公司", impact: "重", effort: "小", parentNumber: 1 },
        },
      ],
    },
    { finishReason: "length" },
  ]);
  const answer = await createAgent({ tasks, client, now })([
    { role: "user", content: "再记一条联系搬家公司，算在准备搬家下面" },
  ]);
  const [result] = toolResults(requests[1]);
  assert.equal(result.created.parentNumber, 1);
  assert.equal(result.created.parentTitle, "准备搬家");
  assert.equal(result.tasks[0].subtaskCount, 2);
  assert.equal(result.tasks[0].subtasksDone, 1);

  const list = tasks.list();
  assert.equal(list[0]?.done, false); // 父任务恢复为待办
  assert.equal(list[1]?.done, true); // 旧子任务保持完成
  assert.equal(list[2]?.parentId, parent.id); // 新子任务并入原父任务
  assert.equal(list[2]?.done, false);
  assert.match(answer.content, /作为「准备搬家」的子任务/);
  assert.match(answer.content, /父任务已恢复为待办/);
  assert.match(answer.content, /输出上限/);
});

test("子任务：修改任务可以挂靠和移出父任务", async (t) => {
  const tasks = await createStore(t, ["准备搬家", "联系搬家公司"]);
  const { client, requests } = createScriptedClient([
    { toolCalls: [{ id: "call-1", name: "update_task", args: { number: 2, parentNumber: 1 } }] },
    {
      toolCalls: [{ id: "call-2", name: "update_task", args: { number: 2, clearParent: true } }],
    },
    { content: "已调整。" },
  ]);
  const answer = await createAgent({ tasks, client, now })([
    { role: "user", content: "把联系搬家公司挂到准备搬家下面，再移出来" },
  ]);
  const firstResult = toolResults(requests[1])[0];
  assert.equal(firstResult.updated.parentNumber, 1);
  const secondResult = toolResults(requests[2])[1];
  assert.equal(secondResult.updated.parentNumber, undefined);
  assert.equal(tasks.list()[1]?.parentId, undefined);
  assert.equal(answer.content, "已调整。");
});

test("子任务：非法的父任务引用回喂错误且不改动清单", async (t) => {
  const tasks = await createStore(t, []);
  const parent = tasks.create("准备搬家");
  tasks.create("联系搬家公司", { parentId: parent.id });
  const { client, requests } = createScriptedClient([
    { toolCalls: [{ id: "call-1", name: "update_task", args: { number: 2, parentNumber: 2 } }] },
    {
      toolCalls: [
        {
          id: "call-2",
          name: "create_task",
          args: { title: "查询电话", impact: "轻", effort: "小", parentNumber: 2 },
        },
      ],
    },
    { content: "这两步做不了。" },
  ]);
  await createAgent({ tasks, client, now })([{ role: "user", content: "试试非法的父子操作" }]);
  const results = toolResults(requests[2]);
  assert.match(String(results[0]?.error), /自己的子任务/);
  assert.match(String(results[1]?.error), /一层子任务/);
  assert.equal(tasks.list().length, 2);
});

test("子任务：勾选父任务级联子任务，子任务全部完成时父任务自动完成", async (t) => {
  const tasks = await createStore(t, []);
  const parent = tasks.create("准备搬家");
  tasks.create("联系搬家公司", { parentId: parent.id });
  tasks.create("买纸箱", { parentId: parent.id });
  const { client } = createScriptedClient([
    { toolCalls: [{ id: "call-1", name: "update_task", args: { number: 1, done: true } }] },
    { toolCalls: [{ id: "call-2", name: "update_task", args: { number: 1, done: false } }] },
    { toolCalls: [{ id: "call-3", name: "update_task", args: { number: 2, done: true } }] },
    { toolCalls: [{ id: "call-4", name: "update_task", args: { number: 3, done: true } }] },
    { finishReason: "length" },
  ]);
  const answer = await createAgent({ tasks, client, now })([
    { role: "user", content: "先全部完成，再全部取消，然后逐条完成子任务" },
  ]);
  assert.deepEqual(
    tasks.list().map((task) => task.done),
    [true, true, true],
  );
  assert.match(answer.content, /并完成了 2 个子任务/);
  assert.match(answer.content, /父任务也已完成/);
});

test("子任务：直接删除父任务被拒绝，勾选确认后级联删除", async (t) => {
  const tasks = await createStore(t, []);
  const parent = tasks.create("准备搬家");
  tasks.create("联系搬家公司", { parentId: parent.id });
  const { client, requests } = createScriptedClient([
    { toolCalls: [{ id: "call-1", name: "delete_task", args: { number: 1 } }] },
    {
      toolCalls: [
        {
          id: "call-2",
          name: "confirm_with_user",
          args: {
            prompt: "「准备搬家」下有子任务，确定一起删除吗？",
            actions: [{ label: "删除：准备搬家", delete: { number: 1 } }],
          },
        },
      ],
    },
  ]);
  const answer = await createAgent({ tasks, client, now })([
    { role: "user", content: "把准备搬家删掉" },
  ]);
  const [blocked] = toolResults(requests[1]);
  assert.match(String(blocked.error), /不能直接删除/);
  assert.equal(tasks.list().length, 2);

  const actions = answer.confirm?.actions;
  assert.ok(actions);
  assert.equal(actions[0]?.label, "删除：准备搬家（同时删除 1 个子任务）");
  const selected = await createAgent({ tasks, now })(
    [{ role: "user", content: "已选择：删除：准备搬家" }],
    actions,
  );
  assert.match(selected.content, /已删除「准备搬家」及 1 个子任务/);
  assert.equal(tasks.list().length, 0);
});

test("候选确认：新建候选可以并入父任务，勾选后按最新清单执行", async (t) => {
  const tasks = await createStore(t, ["准备搬家"]);
  const { client } = createScriptedClient([
    {
      toolCalls: [
        {
          id: "call-1",
          name: "confirm_with_user",
          args: {
            prompt: "要把「联系搬家公司」并入「准备搬家」吗？",
            actions: [
              {
                label: "并入：准备搬家",
                create: { title: "联系搬家公司", impact: "重", effort: "小", parentNumber: 1 },
              },
              {
                label: "作为独立任务记下",
                create: { title: "联系搬家公司", impact: "重", effort: "小" },
              },
            ],
          },
        },
      ],
    },
  ]);
  const answer = await createAgent({ tasks, client, now })([
    { role: "user", content: "记一下联系搬家公司" },
  ]);
  const actions = answer.confirm?.actions;
  assert.ok(actions);
  assert.equal(actions[0]?.fields?.parentId, tasks.list()[0]?.id);
  assert.equal(actions[1]?.fields?.parentId, undefined);

  const selected = await createAgent({ tasks, now })(
    [{ role: "user", content: "已选择：并入：准备搬家" }],
    [actions[0]],
  );
  assert.match(selected.content, /作为「准备搬家」的子任务/);
  assert.equal(tasks.list()[1]?.parentId, tasks.list()[0]?.id);
});

test("候选确认：修改候选可以把任务并入父任务", async (t) => {
  const tasks = await createStore(t, ["准备搬家", "联系搬家公司"]);
  const { client } = createScriptedClient([
    {
      toolCalls: [
        {
          id: "call-1",
          name: "confirm_with_user",
          args: {
            prompt: "要把「联系搬家公司」并入「准备搬家」吗？",
            actions: [{ label: "并入：准备搬家", update: { number: 2, parentNumber: 1 } }],
          },
        },
      ],
    },
  ]);
  const answer = await createAgent({ tasks, client, now })([
    { role: "user", content: "把联系搬家公司归到准备搬家下面" },
  ]);
  const actions = answer.confirm?.actions;
  assert.ok(actions);
  assert.equal(actions[0]?.fields?.parentId, tasks.list()[0]?.id);

  const selected = await createAgent({ tasks, now })(
    [{ role: "user", content: "已选择：并入：准备搬家" }],
    actions,
  );
  assert.match(selected.content, /移入「准备搬家」的子任务/);
  assert.equal(tasks.list()[1]?.parentId, tasks.list()[0]?.id);
});

test("候选确认：删除父任务的 label 补上子任务数量后仍不超过 200 字符", async (t) => {
  const tasks = await createStore(t);
  const parent = tasks.create("准备搬家");
  tasks.create("联系搬家公司", { parentId: parent.id });
  const longLabel = "删".repeat(200);
  const { client } = createScriptedClient([
    {
      toolCalls: [
        {
          id: "call-1",
          name: "confirm_with_user",
          args: {
            prompt: "确认删除吗？",
            actions: [{ label: longLabel, delete: { number: 1 } }],
          },
        },
      ],
    },
  ]);
  const answer = await createAgent({ tasks, client, now })([
    { role: "user", content: "把准备搬家删掉" },
  ]);
  const label = answer.confirm?.actions[0]?.label ?? "";
  assert.ok(label.endsWith("（同时删除 1 个子任务）"));
  assert.ok(label.length <= 200);
});

test("勾选确认：父任务在确认前被删除时如实报告", async (t) => {
  const tasks = await createStore(t, ["准备搬家"]);
  const { client } = createScriptedClient([
    {
      toolCalls: [
        {
          id: "call-1",
          name: "confirm_with_user",
          args: {
            prompt: "要把「联系搬家公司」并入「准备搬家」吗？",
            actions: [
              {
                label: "并入：准备搬家",
                create: { title: "联系搬家公司", impact: "重", effort: "小", parentNumber: 1 },
              },
            ],
          },
        },
      ],
    },
  ]);
  const answer = await createAgent({ tasks, client, now })([
    { role: "user", content: "记一下联系搬家公司" },
  ]);
  const actions = answer.confirm?.actions;
  assert.ok(actions);
  tasks.remove(tasks.list()[0]!.id);

  const selected = await createAgent({ tasks, now })(
    [{ role: "user", content: "已选择：并入：准备搬家" }],
    actions,
  );
  assert.match(selected.content, /父任务已经不存在了/);
  assert.equal(tasks.list().length, 0);
});

test("系统提示与清单包含子任务规则和父子标注", async (t) => {
  const tasks = await createStore(t);
  const parent = tasks.create("准备搬家");
  tasks.create("联系搬家公司", { parentId: parent.id });
  const { client, requests } = createScriptedClient([{ content: "好的" }]);
  await createAgent({ tasks, client, now })([{ role: "user", content: "看看清单" }]);
  const system = String(requests[0]?.messages[0]?.content);
  assert.match(system, /一层子任务/);
  assert.match(system, /parentNumber/);
  assert.match(system, /子任务 0\/1/);
  assert.match(system, /属于 1\. 准备搬家/);
  assert.match(system, /删除带子任务的父任务必须调用 confirm_with_user/);
  assert.match(system, /父任务是否已完成不影响是否并入/);
  assert.match(system, /系统会自动把它恢复为待办/);
  assert.doesNotMatch(system, /自动并入时只考虑未完成的父任务/);
});

test("重复任务：系统提示包含规则，清单标注重复频率并隐藏归档任务", async (t) => {
  const tasks = await createStore(t);
  tasks.create("喝水", { dueDate: "2026-11-27", repeat: "每天" });
  const archived = tasks.create("归档专属任务");
  tasks.update(archived.id, { done: true });
  tasks.archive(archived.id);

  const { client, requests } = createScriptedClient([{ content: "好的" }]);
  await createAgent({ tasks, client, now })([{ role: "user", content: "看看清单" }]);
  const system = String(requests[0]?.messages[0]?.content);
  assert.match(system, /重复每天/);
  assert.match(system, /必须同时有 dueDate/);
  assert.match(system, /周期开始日/);
  assert.match(system, /日历里可见/);
  assert.match(system, /nextOccurrence/);
  assert.match(system, /归档只能在右侧任务看板操作/);
  assert.match(system, /喝水/);
  assert.doesNotMatch(system, /归档专属任务/);
});

test("重复任务：create_task 写入 repeat，收据说明重复频率", async (t) => {
  const tasks = await createStore(t);
  const { client, requests } = createScriptedClient([
    {
      toolCalls: [
        {
          id: "call-1",
          name: "create_task",
          args: {
            title: "喝水",
            dueDate: "2026-11-27",
            repeat: "每天",
            impact: "轻",
            effort: "小",
          },
        },
      ],
    },
    { finishReason: "length" },
  ]);
  const answer = await createAgent({ tasks, client, now })([
    { role: "user", content: "从明天开始每天喝水" },
  ]);
  const [result] = toolResults(requests[1]);
  assert.equal(result.created.repeat, "每天");
  assert.equal(tasks.list()[0]?.repeat, "每天");
  assert.match(answer.content, /每天重复/);
});

test("重复任务：完成时生成下一次，重复完成不重复生成", async (t) => {
  const tasks = await createStore(t);
  tasks.create("喝水", {
    dueDate: "2026-11-27",
    repeat: "每天",
    impact: "轻",
    effort: "小",
  });
  const { client, requests } = createScriptedClient([
    { toolCalls: [{ id: "call-1", name: "update_task", args: { number: 1, done: true } }] },
    { finishReason: "length" },
  ]);
  const answer = await createAgent({ tasks, client, now })([
    { role: "user", content: "喝水完成了" },
  ]);
  // store 的默认「今天」取真实系统日期；这里钉到测试时钟，避免测试随时间流逝而失效。
  assert.equal(tasks.list({ today: "2026-11-26" }).length, 1); // 未到周期开始日，清单里看不到下一条
  const scheduled = tasks.list({ includeScheduled: true });
  assert.equal(scheduled.length, 2);
  assert.equal(scheduled[1]?.dueDate, "2026-11-28");
  assert.equal(scheduled[1]?.visibleFrom, "2026-11-28");
  const [toolResult] = toolResults(requests[1]);
  assert.deepEqual(toolResult.nextOccurrence, {
    title: "喝水",
    dueDate: "2026-11-28",
    visibleFrom: "2026-11-28",
  });
  assert.match(answer.content, /下一次重复任务已生成，将于 2026-11-28 起显示/);

  const second = createScriptedClient([
    { toolCalls: [{ id: "call-2", name: "update_task", args: { number: 1, done: true } }] },
    { finishReason: "length" },
  ]);
  const secondAnswer = await createAgent({ tasks, client: second.client, now })([
    { role: "user", content: "再标记一次" },
  ]);
  assert.equal(tasks.list({ includeScheduled: true }).length, 2);
  assert.match(secondAnswer.content, /下一次重复任务将于 2026-11-28 起显示/);
});

test("重复任务：缺少截止日期或挂到父任务下时报错", async (t) => {
  const tasks = await createStore(t, ["项目"]);
  const { client, requests } = createScriptedClient([
    {
      toolCalls: [
        {
          id: "call-1",
          name: "create_task",
          args: { title: "喝水", repeat: "每天", impact: "轻", effort: "小" },
        },
      ],
    },
    {
      toolCalls: [
        {
          id: "call-2",
          name: "create_task",
          args: {
            title: "子任务",
            dueDate: "2026-11-27",
            repeat: "每天",
            parentNumber: 1,
            impact: "轻",
            effort: "小",
          },
        },
      ],
    },
    { content: "做不了。" },
  ]);
  await createAgent({ tasks, client, now })([{ role: "user", content: "试试重复任务" }]);
  const results = toolResults(requests[2]);
  assert.match(String(results[0]?.error), /必须有截止日期/);
  assert.match(String(results[1]?.error), /独立的顶级任务/);
  assert.equal(tasks.list().length, 1);
});

test("重复任务：clearRepeat 取消重复，摘要不再包含 repeat", async (t) => {
  const tasks = await createStore(t);
  tasks.create("喝水", { dueDate: "2026-11-27", repeat: "每天" });
  const { client, requests } = createScriptedClient([
    { toolCalls: [{ id: "call-1", name: "update_task", args: { number: 1, clearRepeat: true } }] },
    { finishReason: "length" },
  ]);
  const answer = await createAgent({ tasks, client, now })([
    { role: "user", content: "取消喝水重复" },
  ]);
  const [result] = toolResults(requests[1]);
  assert.equal(result.updated.repeat, undefined);
  assert.equal(tasks.list()[0]?.repeat, undefined);
  assert.match(answer.content, /取消了重复/);
});

test("候选确认：新建候选携带 repeat，勾选后创建重复任务", async (t) => {
  const tasks = await createStore(t);
  const { client } = createScriptedClient([
    {
      toolCalls: [
        {
          id: "call-1",
          name: "confirm_with_user",
          args: {
            prompt: "要创建每天重复的喝水任务吗？",
            actions: [
              {
                label: "新建：每天喝水",
                create: {
                  title: "喝水",
                  dueDate: "2026-11-27",
                  repeat: "每天",
                  impact: "轻",
                  effort: "小",
                },
              },
            ],
          },
        },
      ],
    },
  ]);
  const answer = await createAgent({ tasks, client, now })([
    { role: "user", content: "记一下每天喝水" },
  ]);
  const actions = answer.confirm?.actions;
  assert.ok(actions);
  assert.equal(actions[0]?.fields?.repeat, "每天");

  const selected = await createAgent({ tasks, now })(
    [{ role: "user", content: "已选择：新建" }],
    actions,
  );
  assert.match(selected.content, /每天重复/);
  assert.equal(tasks.list()[0]?.repeat, "每天");
});

test("归档任务不会出现在智能体清单里，过期选择会提示恢复", async (t) => {
  const tasks = await createStore(t, ["活跃任务"]);
  const archived = tasks.create("归档专属任务");
  tasks.update(archived.id, { done: true });
  tasks.archive(archived.id);

  const { client, requests } = createScriptedClient([{ content: "好的" }]);
  await createAgent({ tasks, client, now })([{ role: "user", content: "看看清单" }]);
  const system = String(requests[0]?.messages[0]?.content);
  assert.match(system, /活跃任务/);
  assert.doesNotMatch(system, /归档专属任务/);

  const answer = await createAgent({ tasks, now })(
    [{ role: "user", content: "删除旧的" }],
    [{ label: "删除：归档专属任务", op: "delete", taskId: archived.id }],
  );
  assert.match(answer.content, /已归档/);
  assert.equal(tasks.list({ includeArchived: true }).length, 2);
});
