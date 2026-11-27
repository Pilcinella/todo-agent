import { z } from "zod";

// 任务评估相关的枚举统一用中文：模型、界面、存储共用一套词，不需要额外的映射层。
export const impactSchema = z.enum(["重", "轻"]);
export type Impact = z.infer<typeof impactSchema>;
export const effortSchema = z.enum(["小", "中", "大"]);
export type Effort = z.infer<typeof effortSchema>;
export const urgencySchema = z.enum(["紧迫", "近期", "不紧迫"]);
export type Urgency = z.infer<typeof urgencySchema>;
export const prioritySchema = z.enum(["高", "中", "低"]);
export type Priority = z.infer<typeof prioritySchema>;

// 「今天」的判定固定按北京时间，不依赖运行环境的时区。
export const TIME_ZONE = "Asia/Shanghai";

/** 参与优先级判断的字段：后果由智能体判断，紧迫度默认按截止日期推断（可被用户显式覆盖）。 */
export interface AssessableTask {
  dueDate?: string;
  impact?: Impact;
  /** 用户显式指定的紧迫度，覆盖按截止日期推断的结果。 */
  urgency?: Urgency;
  /** 用户显式指定的优先级，覆盖按后果 × 紧迫度计算的结果。 */
  priority?: Priority;
}

/**
 * 紧迫度：用户显式指定优先；否则按 temp.md 的标准——
 * 今天/明天/后天/3 天内/已逾期为紧迫，4-7 天后为近期，没提时间/超过 7 天为不紧迫。
 */
export function urgencyOf(task: AssessableTask, today: string): Urgency {
  if (task.urgency) return task.urgency;
  if (!task.dueDate) return "不紧迫";
  const days = daysUntil(task.dueDate, today);
  if (days <= 3) return "紧迫";
  if (days <= 7) return "近期";
  return "不紧迫";
}

/**
 * 优先级 = 后果 × 紧迫度（temp.md 的 2×2 表）；用户显式指定的优先级优先。
 * 后果维度缺失（旧数据）且没有显式优先级时返回 undefined。
 */
export function priorityOf(task: AssessableTask, today: string): Priority | undefined {
  if (task.priority) return task.priority;
  if (!task.impact) return undefined;
  const urgency = urgencyOf(task, today);
  if (task.impact === "重") return urgency === "紧迫" ? "高" : "中";
  return urgency === "紧迫" ? "中" : "低";
}

/** 按北京时间取自然日 YYYY-MM-DD。 */
export function localDate(date: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

/** target 距离 today 的自然日天数；过去的日期为负数。 */
export function daysUntil(target: string, today: string): number {
  return Math.round(
    (Date.parse(target + "T00:00:00Z") - Date.parse(today + "T00:00:00Z")) / 86_400_000,
  );
}
