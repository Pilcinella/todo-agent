import assert from "node:assert/strict";
import { test } from "node:test";
import {
  daysUntil,
  localDate,
  priorityOf,
  urgencyOf,
  type Impact,
  type Priority,
  type Urgency,
} from "./assessment.ts";

const TODAY = "2026-11-26";

test("紧迫度按截止日期划分：3 天内紧迫，4-7 天近期，其余不紧迫", () => {
  const cases: [string | undefined, Urgency][] = [
    ["2026-11-20", "紧迫"], // 已逾期
    [TODAY, "紧迫"], // 今天
    ["2026-11-29", "紧迫"], // 3 天后
    ["2026-11-30", "近期"], // 4 天后
    ["2026-12-03", "近期"], // 7 天后
    ["2026-12-04", "不紧迫"], // 8 天后
    [undefined, "不紧迫"], // 没提时间
  ];
  for (const [dueDate, expected] of cases) {
    assert.equal(urgencyOf({ dueDate }, TODAY), expected, `dueDate=${dueDate}`);
  }
});

test("优先级按 ASSESSMENT.md 的后果 × 紧迫度矩阵计算", () => {
  const cases: [Impact, Urgency, Priority][] = [
    ["重", "紧迫", "高"],
    ["重", "近期", "中"],
    ["重", "不紧迫", "中"],
    ["轻", "紧迫", "中"],
    ["轻", "近期", "低"],
    ["轻", "不紧迫", "低"],
  ];
  for (const [impact, urgency, expected] of cases) {
    assert.equal(priorityOf({ impact, urgency }, TODAY), expected, `${impact}+${urgency}`);
  }
});

test("用户显式指定的紧迫度优先于截止日期", () => {
  // 「不急」把紧迫度压到不紧迫：重 + 不紧迫 = 中，而不是按明天到期算出的高。
  assert.equal(urgencyOf({ dueDate: "2026-11-27", urgency: "不紧迫" }, TODAY), "不紧迫");
  assert.equal(priorityOf({ impact: "重", dueDate: "2026-11-27", urgency: "不紧迫" }, TODAY), "中");
  // 「很急」把远期任务提到紧迫：轻 + 紧迫 = 中。
  assert.equal(priorityOf({ impact: "轻", dueDate: "2026-12-31", urgency: "紧迫" }, TODAY), "中");
});

test("用户显式指定的优先级优先，且缺后果维度时仍可用", () => {
  assert.equal(priorityOf({ impact: "轻", dueDate: "2026-11-20", priority: "高" }, TODAY), "高");
  assert.equal(priorityOf({ priority: "低" }, TODAY), "低");
});

test("缺后果维度且没有显式优先级时，优先级未知", () => {
  assert.equal(priorityOf({ dueDate: "2026-11-27" }, TODAY), undefined);
});

test("日期辅助按自然日计算", () => {
  assert.equal(daysUntil("2026-11-27", TODAY), 1);
  assert.equal(daysUntil("2026-11-20", TODAY), -6);
  // 北京时间固定为 UTC+8：UTC 16:30 已是次日 00:30。
  assert.equal(localDate(new Date("2026-11-26T08:00:00.000Z")), TODAY);
  assert.equal(localDate(new Date("2026-11-26T16:30:00.000Z")), "2026-11-27");
});
