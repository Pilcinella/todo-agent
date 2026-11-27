import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { effortSchema, impactSchema, prioritySchema, urgencySchema } from "./assessment.ts";

// 截止日期按自然日存储，格式 YYYY-MM-DD，且必须是真实存在的日期。
// 注意 Date.parse 对「2026-02-30」这类溢出日期会滚动到下个月，不能只查 NaN。
export const dueDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/u, "截止日期格式应为 YYYY-MM-DD")
  .refine((value) => {
    const parsed = new Date(value + "T00:00:00Z");
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  }, "截止日期不是真实存在的日期");

const storedTask = z.looseObject({
  id: z.string(),
  title: z.string(),
  done: z.boolean(),
  dueDate: dueDateSchema.optional(),
  // 后果维度由智能体判断；紧迫度、优先级只在用户显式指定时落盘，否则随时按截止日期推导。
  impact: impactSchema.optional(),
  urgency: urgencySchema.optional(),
  priority: prioritySchema.optional(),
  effort: effortSchema.optional(),
});
const taskList = z.array(storedTask);
export type Task = z.infer<typeof storedTask>;
export type TaskChanges = Partial<
  Pick<Task, "title" | "done" | "dueDate" | "impact" | "urgency" | "priority" | "effort">
>;
/** create 可选携带的扩展字段。 */
export type TaskDraft = Partial<
  Pick<Task, "dueDate" | "impact" | "urgency" | "priority" | "effort">
>;

export interface TaskStore {
  list(): Task[];
  create(title: string, fields?: TaskDraft): Task;
  update(id: string, changes: TaskChanges): Task | undefined;
  remove(id: string): boolean;
}

export function createJsonTaskStore(filename: string): TaskStore {
  function list(): Task[] {
    if (!existsSync(filename)) return [];
    return taskList.parse(JSON.parse(readFileSync(filename, "utf8")));
  }

  // 同一服务进程内同步完成读写；替换文件前，原清单始终完整可读。
  function save(tasks: Task[]) {
    mkdirSync(dirname(filename), { recursive: true });
    const temporary = filename + ".tmp";
    writeFileSync(temporary, JSON.stringify(tasks, null, 2) + "\n");
    renameSync(temporary, filename);
  }

  return {
    list,

    create(title, fields) {
      const task = {
        id: randomUUID(),
        title,
        done: false,
        ...(fields?.dueDate ? { dueDate: fields.dueDate } : {}),
        ...(fields?.impact ? { impact: fields.impact } : {}),
        ...(fields?.urgency ? { urgency: fields.urgency } : {}),
        ...(fields?.priority ? { priority: fields.priority } : {}),
        ...(fields?.effort ? { effort: fields.effort } : {}),
      };
      save([...list(), task]);
      return task;
    },

    update(id, changes) {
      const tasks = list();
      const task = tasks.find((item) => item.id === id);
      if (!task) return undefined;

      Object.assign(task, changes);
      // 显式传 undefined 表示清除该可选字段；补丁里没提到的字段不受影响。
      for (const field of ["dueDate", "impact", "urgency", "priority", "effort"] as const) {
        if (field in changes && changes[field] === undefined) delete task[field];
      }
      save(tasks);
      return task;
    },

    remove(id) {
      const tasks = list();
      const remaining = tasks.filter((task) => task.id !== id);
      if (remaining.length === tasks.length) return false;

      save(remaining);
      return true;
    },
  };
}
