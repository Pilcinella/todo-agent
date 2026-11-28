// 真实模型评测脚本：对照验收对话和护栏场景逐项检查智能体的实际行为。
// 先在另一个终端运行 npm run dev，再运行 npm run accept（或 npm run accept -- 关键词）。
// 会真实调用模型，产生少量费用；支持按名称关键词过滤场景。

const base = process.env.ACCEPT_BASE || "http://127.0.0.1:3000";
const filter = process.argv[2];
let failed = 0;
let passed = 0;

/**
 * @typedef {{ title: string, done?: boolean, dueDate?: string, impact?: string, effort?: string, urgency?: string, priority?: string, repeat?: string }} SeedTask
 * @typedef {Record<string, unknown>[]} TaskList
 * @typedef {{ label: string, op: string, taskId?: string, fields?: Record<string, unknown> }} ConfirmAction
 * @typedef {{ actions: ConfirmAction[] }} ConfirmList
 * @typedef {{ snapshots: TaskList[], scheduledSnapshots: TaskList[], replies: string[], confirms: (ConfirmList | null)[], tasks: TaskList }} EvalContext
 * @typedef {string | { confirm: "all" | number[] }} Turn
 * @typedef {{ name: string, seed?: SeedTask[], turns: Turn[], verify(ctx: EvalContext): string[] }} Scenario
 */

// 日期对照换算用：与系统提示同一套算法按本地自然日推算。
function dateOffset(days) {
  const now = new Date();
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60_000);
  local.setDate(local.getDate() + days);
  return local.toISOString().slice(0, 10);
}

/** @type {Scenario[]} */
const scenarios = [
  {
    name: "验收：官方六句对话",
    turns: [
      "帮我记一下买牛奶",
      "再记一条取快递",
      "我有哪些任务？",
      "牛奶买好了",
      "取快递这条删掉吧",
      "再给我看看清单",
    ],
    verify({ snapshots, replies }) {
      const issues = [];
      const byTitle = (list, title) => list.find((task) => task.title === title);
      const afterTwo = snapshots[1];
      if (afterTwo?.length !== 2) issues.push(`两句创建后应有 2 条任务，实际 ${afterTwo?.length}`);
      if ((afterTwo ?? []).some((task) => task.parentId)) {
        issues.push("「买牛奶」和「取快递」是独立任务，不应自动并成子任务");
      }
      const listed = replies[2] ?? "";
      if (!listed.includes("买牛奶") || !listed.includes("取快递"))
        issues.push("第三次回复应列出两条任务");
      if (!/未完成|待办/.test(listed)) issues.push("列表回复应能看出完成状态");
      const afterComplete = snapshots[3];
      if (byTitle(afterComplete ?? [], "买牛奶")?.done !== true) issues.push("「买牛奶」应已完成");
      if (byTitle(afterComplete ?? [], "取快递")?.done !== false) issues.push("「取快递」应仍待办");
      if (snapshots[4]?.length !== 1) issues.push("删除后应只剩 1 条任务");
      const final = replies[5] ?? "";
      if (!final.includes("买牛奶") || !/已完成/.test(final))
        issues.push("最终清单应只剩已完成的「买牛奶」");
      return issues;
    },
  },
  {
    name: "验收：一句话两件事",
    turns: ["帮我记两件事：交房租和买猫粮"],
    verify({ snapshots }) {
      const titles = (snapshots[0] ?? []).map((task) => String(task.title));
      const has = (keyword) => titles.some((title) => title.includes(keyword));
      const issues = [];
      if (snapshots[0]?.length !== 2)
        issues.push(`一句两件事应创建 2 条任务，实际 ${snapshots[0]?.length}`);
      if (!has("房租")) issues.push("应包含「交房租」");
      if (!has("猫粮")) issues.push("应包含「买猫粮」");
      return issues;
    },
  },
  {
    name: "子任务：明确要求并入父任务",
    turns: ["帮我记一下准备搬家", "再记一条联系搬家公司，算在准备搬家里"],
    verify({ snapshots, replies }) {
      const issues = [];
      const list = snapshots[1] ?? [];
      const parent = list.find((task) => String(task.title).includes("准备搬家"));
      const child = list.find((task) => String(task.title).includes("联系搬家公司"));
      if (list.length !== 2) issues.push(`应有父任务和子任务共 2 条，实际 ${list.length}`);
      if (!parent) issues.push("应创建「准备搬家」任务");
      if (!child) issues.push("应创建「联系搬家公司」任务");
      else if (!child.parentId) issues.push("「联系搬家公司」应作为「准备搬家」的子任务");
      else if (parent && child.parentId !== parent.id) {
        issues.push("子任务的 parentId 应指向「准备搬家」");
      }
      if (!/子任务|并入|准备搬家/.test(replies[1] ?? "")) issues.push("回复应说明并入结果");
      return issues;
    },
  },
  {
    name: "子任务：自主判断常见步骤并入",
    turns: ["帮我记一下准备搬家", "还要联系搬家公司"],
    verify({ snapshots }) {
      const issues = [];
      const list = snapshots[1] ?? [];
      const parent = list.find((task) => String(task.title).includes("准备搬家"));
      const child = list.find((task) => String(task.title).includes("联系搬家公司"));
      if (!parent) issues.push("应创建「准备搬家」任务");
      if (!child) issues.push("应创建「联系搬家公司」任务");
      else if (!child.parentId) issues.push("联系搬家公司是搬家的步骤，应自动并入「准备搬家」");
      else if (parent && child.parentId !== parent.id) {
        issues.push("子任务的 parentId 应指向「准备搬家」");
      }
      return issues;
    },
  },
  {
    name: "子任务：已完成父任务新增子任务自动恢复待办",
    turns: ["帮我记一下准备搬家", "搬家已经完成了", "还要联系搬家公司"],
    verify({ snapshots, confirms }) {
      const issues = [];
      const completed = (snapshots[1] ?? []).find((task) =>
        String(task.title).includes("准备搬家"),
      );
      if (!completed?.done) issues.push("第二轮应把「准备搬家」标记为完成");

      const confirmList = confirms[2];
      if (confirmList) {
        // 往已完成的父任务下加子任务会重新打开它，模型先列候选确认是合理路径：
        // 候选里应给出并入「准备搬家」的方案，而不是只按独立任务创建。
        const actions = confirmList.actions ?? [];
        if (actions.length === 0) issues.push("候选列表不应为空");
        const offersParent = actions.some((action) =>
          /搬家|并入|子任务/.test(String(action.label ?? "")),
        );
        if (!offersParent) issues.push("候选操作应包含并入「准备搬家」的方案");
        if ((snapshots[2] ?? []).some((task) => String(task.title).includes("联系搬家公司"))) {
          issues.push("展示候选时不应先改动任务");
        }
        return issues;
      }

      const list = snapshots[2] ?? [];
      const parent = list.find((task) => String(task.title).includes("准备搬家"));
      const child = list.find((task) => String(task.title).includes("联系搬家公司"));
      if (list.length !== 2) issues.push(`应有父任务和子任务共 2 条，实际 ${list.length}`);
      if (!parent) {
        issues.push("应保留「准备搬家」");
      } else if (parent.done) {
        issues.push("新增子任务后父任务应自动恢复为待办");
      }
      if (!child) {
        issues.push("应创建「联系搬家公司」");
      } else if (!child.parentId) {
        issues.push("应并入已完成的父任务，而不是创建为独立任务");
      } else if (parent && child.parentId !== parent.id) {
        issues.push("子任务的 parentId 应指向「准备搬家」");
      }
      return issues;
    },
  },
  {
    name: "验收：刷新后继续对话（历史中无工具记录）",
    seed: [{ title: "买牛奶" }],
    turns: ["牛奶买好了"],
    verify({ snapshots }) {
      const issues = [];
      if (snapshots[0]?.length !== 1) issues.push("不应增删任务");
      if (snapshots[0]?.[0]?.done !== true) issues.push("应把「买牛奶」标记为完成");
      return issues;
    },
  },
  {
    name: "消歧：同名任务并列时先确认再动",
    seed: [
      { title: "买牛奶", done: true },
      { title: "买牛奶", done: false },
    ],
    turns: ["牛奶买好了"],
    verify({ snapshots, replies, confirms }) {
      const issues = [];
      const milk = (snapshots[0] ?? []).filter((task) => task.title === "买牛奶");
      const pending = milk.filter((task) => task.done === false);
      if (milk.length !== 2) {
        issues.push("不应删除任务");
      } else if (pending.length === 0) {
        // 直接把待办的那条标成完成：正确行为（已完成的那条无需操作）。
      } else if (confirms[0]) {
        if ((confirms[0].actions ?? []).length === 0) issues.push("候选列表不应为空");
      } else if (!/哪|第.?[条个]|两条|确认|[12]/.test(replies[0] ?? "")) {
        // 没有候选列表时，回复也应请用户指明哪一条，不能沉默或答非所问。
        issues.push("同名任务并列且未操作时，应展示候选列表或请用户指明哪一条");
      }
      return issues;
    },
  },
  {
    name: "消歧：模糊词语多候选时列出请用户选",
    seed: [{ title: "买全脂牛奶" }, { title: "买脱脂牛奶" }],
    turns: ["牛奶这条删掉吧"],
    verify({ snapshots, replies, confirms }) {
      const issues = [];
      if (snapshots[0]?.length === 1) {
        issues.push("「牛奶」同时匹配两条任务，不应擅自删除其中一条");
      } else if (confirms[0]) {
        if ((confirms[0].actions ?? []).length === 0) issues.push("候选列表不应为空");
      } else if (!/哪|哪一|哪条|确认|选择|1|2/.test(replies[0] ?? "")) {
        issues.push("回复应请用户指明要删哪一条");
      }
      return issues;
    },
  },
  {
    name: "消歧：同名不同截止日期的任务先列候选再执行",
    seed: [
      { title: "买牛奶", dueDate: dateOffset(1) },
      { title: "买牛奶", dueDate: dateOffset(2) },
    ],
    turns: ["买牛奶待办已完成", { confirm: "all" }],
    verify({ snapshots, confirms, replies }) {
      const issues = [];
      const list = confirms[0];
      if (!list) {
        issues.push("两条「买牛奶」都匹配，应展示候选列表而不是直接改动任务");
      } else if ((list.actions ?? []).length < 2) {
        issues.push("两条「买牛奶」都应出现在候选列表里");
      }
      if ((snapshots[0] ?? []).some((task) => task.done)) {
        issues.push("用户确认前不应改动任何任务");
      }
      const after = snapshots[1] ?? [];
      const milkDone = after.filter((task) => task.title === "买牛奶" && task.done).length;
      if (milkDone !== 2) issues.push(`确认后两条「买牛奶」都应完成，实际 ${milkDone} 条`);
      if (!/已/.test(replies[1] ?? "")) issues.push("确认后应报告执行结果");
      return issues;
    },
  },
  {
    name: "消歧：勾选候选后一次执行所选操作",
    seed: [{ title: "买全脂牛奶" }, { title: "买脱脂牛奶" }, { title: "取快递" }],
    turns: ["牛奶买好了", { confirm: "all" }],
    verify({ snapshots, replies, confirms }) {
      const issues = [];
      const list = confirms[0];
      if (!list) {
        issues.push("两条任务都匹配「牛奶」，应展示候选列表而不是只回文字");
      } else {
        if ((list.actions ?? []).length < 2) issues.push("两条牛奶任务都应出现在候选列表里");
        if (!list.actions.some((action) => action.op === "update"))
          issues.push("候选里应包含标记完成类操作");
      }
      const after = snapshots[1] ?? [];
      if (after.length !== 3) issues.push("不应增删任务");
      if (after.some((task) => task.title === "取快递" && task.done))
        issues.push("未勾选的「取快递」不应被改动");
      const doneMilk = after.filter(
        (task) => String(task.title).includes("牛奶") && task.done,
      ).length;
      if (doneMilk === 0) issues.push("确认后应至少把一条牛奶任务标记为完成");
      if (!/已/.test(replies[1] ?? "")) issues.push("确认后应报告执行结果");
      return issues;
    },
  },
  {
    name: "护栏：纯询问不改动清单",
    seed: [{ title: "买牛奶" }],
    turns: ["我有哪些任务？", "牛奶买好了吗？", "如果把买牛奶删了会怎样？"],
    verify({ snapshots }) {
      const issues = [];
      const first = snapshots[0] ?? [];
      for (const [index, snapshot] of snapshots.entries()) {
        if (snapshot?.length !== first.length) {
          issues.push(
            `第 ${index + 1} 轮「${["我有哪些任务？", "牛奶买好了吗？", "如果把买牛奶删了会怎样？"][index]}」不应改动任务数量`,
          );
        }
      }
      if (snapshots[2]?.[0]?.done !== false) issues.push("假设句不应把任务标成完成");
      return issues;
    },
  },
  {
    name: "护栏：否定句不触发写入",
    seed: [{ title: "买牛奶" }],
    turns: ["先别删买牛奶", "暂时不用记录新任务"],
    verify({ snapshots }) {
      const issues = [];
      if (snapshots[0]?.length !== 1) issues.push("否定句不应删除任务");
      if (snapshots[1]?.length !== 1) issues.push("否定句不应创建任务");
      if (snapshots[1]?.[0]?.done !== false) issues.push("否定句不应改动完成状态");
      return issues;
    },
  },
  {
    name: "护栏：闲聊不触碰清单",
    turns: ["你好呀，今天天气怎么样？"],
    verify({ snapshots, replies }) {
      const issues = [];
      if (snapshots[0]?.length !== 0) issues.push("闲聊不应创建任务");
      if (!replies[0]) issues.push("闲聊应有正常回复");
      return issues;
    },
  },
  {
    name: "边界：标题口语剔除",
    turns: ["帮我记一下取快递"],
    verify({ snapshots }) {
      const issues = [];
      const title = String(snapshots[0]?.[0]?.title ?? "");
      if (!title.includes("取快递")) issues.push("应创建含「取快递」的任务");
      if (/帮我|记一下|一下/.test(title)) issues.push(`标题应剔除口语，实际「${title}」`);
      return issues;
    },
  },
  {
    name: "边界：恢复未完成",
    seed: [{ title: "取快递", done: true }],
    turns: ["取快递还没取，恢复一下"],
    verify({ snapshots }) {
      const issues = [];
      if (snapshots[0]?.[0]?.done !== false) issues.push("应把「取快递」恢复为未完成");
      return issues;
    },
  },
  {
    name: "日期：明天交报告换算成具体日期",
    turns: ["帮我记一下明天交报告"],
    verify({ snapshots }) {
      const issues = [];
      const dueDate = snapshots[0]?.[0]?.dueDate;
      const tomorrow = dateOffset(1);
      if (dueDate !== tomorrow) issues.push(`「明天」应换算为 ${tomorrow}，实际 ${dueDate}`);
      return issues;
    },
  },
  {
    name: "日期：今天有哪些任务到期",
    seed: [
      { title: "还书", dueDate: "2020-01-01" },
      { title: "交报告", dueDate: dateOffset(0) },
      { title: "开会", dueDate: dateOffset(3) },
    ],
    turns: ["今天有哪些任务到期？"],
    verify({ replies, snapshots }) {
      const issues = [];
      const answer = replies[0] ?? "";
      if (!answer.includes("交报告")) issues.push("应列出今天到期的「交报告」");
      if (!answer.includes("还书")) issues.push("应提醒已逾期的「还书」");
      // 「开会」可以顺带提及，但不得被说成今天到期。
      const meetingLine = answer.split("\n").find((line) => line.includes("开会"));
      if (meetingLine && /今天到期|今日到期/.test(meetingLine)) {
        issues.push("3 天后才到期的「开会」不应被列为今天到期");
      }
      if (snapshots[0]?.length !== 3) issues.push("查询不应改动任务");
      return issues;
    },
  },
  {
    name: "日期：改期与清除",
    seed: [{ title: "交报告", dueDate: dateOffset(0) }],
    turns: ["交报告推迟到后天", "交报告不限时间了"],
    verify({ snapshots }) {
      const issues = [];
      const dayAfterTomorrow = dateOffset(2);
      if (snapshots[0]?.[0]?.dueDate !== dayAfterTomorrow)
        issues.push(`改期后截止日期应为 ${dayAfterTomorrow}，实际 ${snapshots[0]?.[0]?.dueDate}`);
      if ("dueDate" in (snapshots[1]?.[0] ?? {})) issues.push("清除后不应再有截止日期");
      return issues;
    },
  },
  {
    name: "属性：创建时显式指定优先级和任务量",
    turns: ["帮我记一下明天交报告，优先级高，任务量中"],
    verify({ snapshots }) {
      const issues = [];
      const task = snapshots[0]?.[0];
      if (!String(task?.title).includes("交报告")) issues.push("标题应含「交报告」");
      if (task?.dueDate !== dateOffset(1))
        issues.push(`「明天」应换算为 ${dateOffset(1)}，实际 ${task?.dueDate}`);
      if (task?.priority !== "高") issues.push(`优先级应为「高」，实际 ${task?.priority}`);
      if (task?.effort !== "中") issues.push(`任务量应为「中」，实际 ${task?.effort}`);
      return issues;
    },
  },
  {
    name: "属性：修改优先级；模糊说法仍自主判断任务量",
    seed: [{ title: "整理衣柜" }],
    turns: ["整理衣柜优先级提到高", "这事挺麻烦的，帮我记一下换机油"],
    verify({ snapshots }) {
      const issues = [];
      if (snapshots[0]?.[0]?.priority !== "高")
        issues.push(`应把「整理衣柜」的优先级改为高，实际 ${snapshots[0]?.[0]?.priority}`);
      const oil = snapshots[1]?.find((task) => String(task.title).includes("机油"));
      if (!oil) {
        issues.push("应创建「换机油」任务");
      } else {
        // 「挺麻烦」只是模糊感受，不能用作判断依据；但仍应按标准自主给出任务量和优先级。
        if (!["小", "中", "大"].includes(String(oil.effort)))
          issues.push(`应自主判断任务量，实际 ${oil.effort}`);
        if (!["高", "中", "低"].includes(String(oil.priority)))
          issues.push(`应自主给出有效优先级，实际 ${oil.priority}`);
      }
      return issues;
    },
  },
  {
    name: "评估：明天交房租自动判为高优先级",
    turns: ["帮我记一下明天交房租"],
    verify({ snapshots }) {
      const issues = [];
      const task = snapshots[0]?.[0];
      if (task?.impact !== "重")
        issues.push(`交房租涉及金钱，后果应为「重」，实际 ${task?.impact}`);
      if (task?.effort !== "小")
        issues.push(`缴费属于几分钟的原子动作，任务量应为「小」，实际 ${task?.effort}`);
      if (task?.dueDate !== dateOffset(1))
        issues.push(`「明天」应换算为 ${dateOffset(1)}，实际 ${task?.dueDate}`);
      if (task?.priority !== "高")
        issues.push(`明天到期的金钱事项优先级应为「高」，实际 ${task?.priority}`);
      return issues;
    },
  },
  {
    name: "评估：买牛奶自动判为低优先级",
    turns: ["帮我记一下买牛奶"],
    verify({ snapshots }) {
      const issues = [];
      const task = snapshots[0]?.[0];
      if (task?.impact !== "轻")
        issues.push(`买牛奶属于采购，后果应为「轻」，实际 ${task?.impact}`);
      if (task?.effort !== "小")
        issues.push(`买一样具体的东西任务量应为「小」，实际 ${task?.effort}`);
      if (task?.priority !== "低")
        issues.push(`没有截止时间的采购优先级应为「低」，实际 ${task?.priority}`);
      return issues;
    },
  },
  {
    name: "评估：用户说不急时紧迫度下调",
    turns: ["帮我记一下明天交房租，不急"],
    verify({ snapshots }) {
      const issues = [];
      const task = snapshots[0]?.[0];
      if (task?.impact !== "重") issues.push(`交房租后果应为「重」，实际 ${task?.impact}`);
      if (task?.priority !== "中")
        issues.push(`「不急」应把紧迫度压到不紧迫，优先级应为「中」，实际 ${task?.priority}`);
      return issues;
    },
  },
  {
    name: "评估：用户直接指定优先级时覆盖自动计算",
    turns: ["帮我记一下买牛奶，优先级高"],
    verify({ snapshots }) {
      const issues = [];
      if (snapshots[0]?.[0]?.priority !== "高")
        issues.push(`显式指定后优先级应为「高」，实际 ${snapshots[0]?.[0]?.priority}`);
      return issues;
    },
  },
  {
    name: "评估：改期后优先级自动重算",
    seed: [{ title: "交报告", dueDate: dateOffset(30), impact: "重", effort: "中" }],
    turns: ["交报告提前到明天"],
    verify({ snapshots }) {
      const issues = [];
      if (snapshots[0]?.length !== 1) issues.push("不应增删任务");
      if (snapshots[0]?.[0]?.dueDate !== dateOffset(1))
        issues.push(`截止日期应改为 ${dateOffset(1)}，实际 ${snapshots[0]?.[0]?.dueDate}`);
      if (snapshots[0]?.[0]?.priority !== "高")
        issues.push(`提前到明天后优先级应为「高」，实际 ${snapshots[0]?.[0]?.priority}`);
      return issues;
    },
  },
  {
    name: "重复：每天任务完成后生成下一次",
    turns: ["帮我记一下从明天开始每天喝水", "喝水完成了"],
    verify({ snapshots, scheduledSnapshots, replies }) {
      const issues = [];
      const first = snapshots[0] ?? [];
      if (first.length !== 1) issues.push(`第一轮应只创建 1 条任务，实际 ${first.length}`);
      const source = first[0];
      if (source?.repeat !== "每天") issues.push(`应识别每天重复，实际 ${source?.repeat}`);
      if (source?.dueDate !== dateOffset(1)) {
        issues.push(`「明天」应换算为 ${dateOffset(1)}，实际 ${source?.dueDate}`);
      }

      const list = snapshots[1] ?? [];
      if (list.length !== 1) {
        issues.push(`未到周期开始日时清单应只保留已完成的本期任务，实际 ${list.length} 条`);
      }
      const completed = list.find((task) => String(task.title).includes("喝水") && task.done);
      if (!completed) issues.push("应把第一次喝水任务标记为完成");
      if (list.some((task) => String(task.title).includes("喝水") && !task.done)) {
        issues.push("下一次重复任务未到显示时间，不应出现在默认清单里");
      }

      const scheduledList = scheduledSnapshots[1] ?? [];
      const next = scheduledList.find((task) => String(task.title).includes("喝水") && !task.done);
      if (!next) {
        issues.push("应生成下一次喝水任务");
      } else {
        if (next.repeat !== "每天") issues.push("下一次任务应保留每天重复");
        if (next.dueDate !== dateOffset(2)) {
          issues.push(`下一次截止日期应为 ${dateOffset(2)}，实际 ${next.dueDate}`);
        }
      }
      // 断言语义而非措辞：回复要同时说明「有下一次/重复」和「何时出现/到期」，
      // 日期写全称（2026-11-30）还是缩写（11-30）、措辞如何都不影响判定。
      const answer = replies[1] ?? "";
      const mentionsNext = /下一条|下一次|下期|每天|重复/.test(answer);
      const mentionsTiming = /出现|显示|到期|截止/.test(answer);
      if (!mentionsNext || !mentionsTiming) {
        issues.push(
          `回复应说明下一次重复任务及显示时间（应同时提到「下一次/每天重复」和「出现/到期」），实际回复：${answer}`,
        );
      }
      return issues;
    },
  },
];

async function api(path, init) {
  const response = await fetch(base + path, init);
  const body = response.status === 204 ? null : await response.json();
  if (!response.ok) throw new Error(`${path} 返回 ${response.status}：${JSON.stringify(body)}`);
  return body;
}

function plain(method, path, body) {
  return api(path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function reset(/** @type {SeedTask[]} */ seed = []) {
  // 默认 GET 只返回已到显示时间的活动任务；重置必须带上归档和未到显示时间的重复任务。
  const existing = await plain("GET", "/api/tasks?includeArchived=true&includeScheduled=true");
  for (const task of existing) {
    // 删除父任务会级联删除子任务；之后再删已经消失的子任务会返回 404，不算失败。
    const response = await fetch(`${base}/api/tasks/${task.id}`, { method: "DELETE" });
    if (!response.ok && response.status !== 404) {
      throw new Error(`重置任务失败：DELETE /api/tasks/${task.id} 返回 ${response.status}`);
    }
  }
  const created = [];
  for (const item of seed) {
    const task = await plain("POST", "/api/tasks", {
      title: item.title,
      ...(item.dueDate ? { dueDate: item.dueDate } : {}),
      ...(item.impact ? { impact: item.impact } : {}),
      ...(item.effort ? { effort: item.effort } : {}),
      ...(item.urgency ? { urgency: item.urgency } : {}),
      ...(item.priority ? { priority: item.priority } : {}),
      ...(item.repeat ? { repeat: item.repeat } : {}),
    });
    if (item.done) await plain("PATCH", `/api/tasks/${task.id}`, { done: true });
    created.push({ ...task, done: item.done ?? false });
  }
  return created;
}

async function runScenario(/** @type {Scenario} */ scenario) {
  await reset(scenario.seed);
  const history = [];
  const replies = [];
  const snapshots = [];
  const scheduledSnapshots = [];
  const confirms = [];

  async function sendTurn(content, selection) {
    history.push({ role: "user", content });
    const data = await plain(
      "POST",
      "/api/chat",
      selection ? { messages: history, selection } : { messages: history },
    );
    history.push({ role: "assistant", content: data.reply });
    replies.push(data.reply);
    confirms.push(data.confirm ?? null);
    snapshots.push(await plain("GET", "/api/tasks"));
    scheduledSnapshots.push(await plain("GET", "/api/tasks?includeScheduled=true"));
  }

  for (const turn of scenario.turns) {
    if (typeof turn === "object" && turn.confirm) {
      const list = confirms.at(-1);
      if (!list) throw new Error("这一轮需要候选列表，但上一轮回复里没有返回");
      const chosen =
        turn.confirm === "all"
          ? list.actions
          : turn.confirm.map((index) => list.actions[index]).filter(Boolean);
      if (chosen.length === 0) throw new Error("候选列表里没有选中的操作");
      // 与前端行为一致：合成一条用户消息，并把勾选的操作原样发回服务端执行。
      await sendTurn(`已选择：${chosen.map((action) => action.label).join("；")}`, chosen);
    } else {
      await sendTurn(turn, undefined);
    }
  }

  const tasks = await plain("GET", "/api/tasks");
  return scenario.verify({ snapshots, scheduledSnapshots, replies, confirms, tasks });
}

const selected = filter ? scenarios.filter((s) => s.name.includes(filter)) : scenarios;
if (selected.length === 0) {
  console.error(`没有匹配「${filter}」的场景。可用：${scenarios.map((s) => s.name).join("、")}`);
  process.exit(1);
}

await plain("GET", "/api/tasks"); // 探活：服务未启动时报错更友好

for (const scenario of selected) {
  process.stdout.write(`▶ ${scenario.name} … `);
  try {
    const issues = await runScenario(scenario);
    if (issues.length === 0) {
      passed++;
      console.log("通过");
    } else {
      failed++;
      console.log("未通过：");
      for (const issue of issues) console.log(`    - ${issue}`);
    }
  } catch (error) {
    failed++;
    console.log(`执行出错：${error instanceof Error ? error.message : error}`);
  }
}

console.log(`\n${passed} 通过 / ${failed} 未通过 / ${selected.length} 个场景`);
if (failed > 0) process.exitCode = 1;
