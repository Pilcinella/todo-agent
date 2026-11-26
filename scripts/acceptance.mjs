// 端到端验收脚本：对照 README 的六句验收对话，逐条检查智能体的真实行为。
// 先在另一个终端运行 npm run dev，再运行 npm run accept。会真实调用模型，产生少量费用。
// 需要从空清单开始：若 data/tasks.json 已有任务，请先删除该文件并重启服务。

const base = process.env.ACCEPT_BASE || "http://127.0.0.1:3000";
const history = [];

async function say(content) {
  history.push({ role: "user", content });
  const response = await fetch(base + "/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ messages: history }),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(`/api/chat 返回 ${response.status}：${data.error ?? ""}`);
  history.push({ role: "assistant", content: data.reply });
  console.log(`用户：${content}`);
  console.log(`小明：${data.reply}\n`);
  return data.reply;
}

async function currentTasks() {
  const response = await fetch(base + "/api/tasks");
  if (!response.ok) throw new Error(`/api/tasks 返回 ${response.status}`);
  return response.json();
}

function check(step, passed, detail) {
  console.log(passed ? `✅ 第 ${step} 步通过：${detail}` : `❌ 第 ${step} 步未通过：${detail}`);
  if (!passed) process.exitCode = 1;
}

const existing = await currentTasks();
if (existing.length > 0) {
  console.error(
    `清单不为空（已有 ${existing.length} 条任务）。请先删除 data/tasks.json 并重启服务再验收。`,
  );
  process.exit(1);
}

// 六句对话与 README 的验收表一致。
await say("帮我记一下买牛奶");
let tasks = await currentTasks();
check(1, tasks.length === 1 && tasks[0].title === "买牛奶", "新增待办「买牛奶」");

await say("再记一条取快递");
tasks = await currentTasks();
check(
  2,
  tasks.map((task) => task.title).join() === ["买牛奶", "取快递"].join(),
  "清单里多了一条「取快递」",
);

const listReply = await say("我有哪些任务？");
check(
  3,
  listReply.includes("买牛奶") && listReply.includes("取快递") && /未完成|待办/.test(listReply),
  "两条任务都列出，且能看出完成状态",
);

await say("牛奶买好了");
tasks = await currentTasks();
const milk = tasks.find((task) => task.title === "买牛奶");
const parcel = tasks.find((task) => task.title === "取快递");
check(
  4,
  tasks.length === 2 && milk?.done === true && parcel?.done === false,
  "「买牛奶」已完成，「取快递」仍待办",
);

await say("取快递这条删掉吧");
tasks = await currentTasks();
check(5, tasks.length === 1 && tasks[0].title === "买牛奶", "删除了「取快递」");

const finalReply = await say("再给我看看清单");
tasks = await currentTasks();
check(
  6,
  finalReply.includes("买牛奶") &&
    /已完成|完成/.test(finalReply) &&
    tasks.length === 1 &&
    tasks[0].done === true,
  "只剩已完成的「买牛奶」",
);

console.log(process.exitCode ? "\n验收未全部通过。" : "\n全部验收通过！");
