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
