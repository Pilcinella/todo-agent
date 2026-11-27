import { Router } from "express";
import { z } from "zod";
import {
  effortSchema,
  impactSchema,
  localDate,
  priorityOf,
  prioritySchema,
  urgencySchema,
} from "./assessment.ts";
import { dueDateSchema, type Task, type TaskStore } from "./task-store.ts";

const createTaskSchema = z.strictObject({
  title: z.string().trim().min(1).max(200),
  dueDate: dueDateSchema.optional(),
  impact: impactSchema.optional(),
  effort: effortSchema.optional(),
  // urgency / priority 只在用户显式指定时提供；不填则分别按截止日期和后果自动推导。
  urgency: urgencySchema.optional(),
  priority: prioritySchema.optional(),
});
const updateTaskSchema = createTaskSchema
  .partial()
  .extend({ done: z.boolean().optional() })
  .refine((changes) => Object.keys(changes).length > 0);

const taskNotFound = { error: "找不到这条任务。" };

/** 对外返回有效优先级：用户显式指定的优先，否则按后果 × 紧迫度计算。 */
function present(task: Task, today: string): Task {
  const priority = priorityOf(task, today);
  return priority ? { ...task, priority } : task;
}

export function taskRouter(tasks: TaskStore, now: () => Date = () => new Date()) {
  const router = Router();
  const today = () => localDate(now());

  router.get("/", (_req, res) => {
    const date = today();
    res.json(tasks.list().map((task) => present(task, date)));
  });

  router.post("/", (req, res) => {
    const input = createTaskSchema.safeParse(req.body);
    if (!input.success) {
      return res.status(400).json({
        error:
          "请提供有效的任务字段：title 为 1 至 200 个字符，impact/effort/urgency/priority 需使用允许的取值。",
      });
    }
    const created = tasks.create(input.data.title, {
      dueDate: input.data.dueDate,
      impact: input.data.impact,
      effort: input.data.effort,
      urgency: input.data.urgency,
      priority: input.data.priority,
    });
    res.status(201).json(present(created, today()));
  });

  router.patch("/:id", (req, res) => {
    const input = updateTaskSchema.safeParse(req.body);
    if (!input.success) {
      return res.status(400).json({
        error: "请提供有效的 title、done、dueDate、impact、effort、urgency 或 priority 字段。",
      });
    }

    const updated = tasks.update(req.params.id, input.data);
    if (!updated) return res.status(404).json(taskNotFound);
    res.json(present(updated, today()));
  });

  router.delete("/:id", (req, res) => {
    if (!tasks.remove(req.params.id)) return res.status(404).json(taskNotFound);
    res.sendStatus(204);
  });

  return router;
}
