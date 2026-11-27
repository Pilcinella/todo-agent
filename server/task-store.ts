import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";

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
});
const taskList = z.array(storedTask);
type Task = z.infer<typeof storedTask>;
type TaskChanges = Partial<Pick<Task, "title" | "done" | "dueDate">>;

export interface TaskStore {
  list(): Task[];
  create(title: string, fields?: { dueDate?: string }): Task;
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
      };
      save([...list(), task]);
      return task;
    },

    update(id, changes) {
      const tasks = list();
      const task = tasks.find((item) => item.id === id);
      if (!task) return undefined;

      Object.assign(task, changes);
      // 显式传 undefined 表示清除截止日期；补丁里没提到的字段不受影响。
      if ("dueDate" in changes && changes.dueDate === undefined) delete task.dueDate;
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
