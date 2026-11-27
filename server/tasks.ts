import { Router } from "express";
import { z } from "zod";
import {
  effortSchema,
  impactSchema,
  localDate,
  priorityOf,
  prioritySchema,
  repeatSchema,
  urgencySchema,
} from "./assessment.ts";
import {
  dueDateSchema,
  parentIssue,
  repeatIssue,
  type ArchiveFailure,
  type ParentIssue,
  type RepeatIssue,
  type Task,
  type TaskChanges,
  type TaskStore,
} from "./task-store.ts";

const createTaskSchema = z.strictObject({
  title: z.string().trim().min(1).max(200),
  dueDate: dueDateSchema.optional(),
  impact: impactSchema.optional(),
  effort: effortSchema.optional(),
  // urgency / priority 只在用户显式指定时提供；不填则分别按截止日期和后果自动推导。
  urgency: urgencySchema.optional(),
  priority: prioritySchema.optional(),
  parentId: z.string().min(1).optional(),
  repeat: repeatSchema.optional(),
});
const updateTaskSchema = createTaskSchema
  .partial()
  // HTTP JSON 无法表达 undefined：PATCH 传 null 表示清除对应字段。
  .extend({
    done: z.boolean().optional(),
    parentId: z.string().min(1).nullable().optional(),
    dueDate: dueDateSchema.nullable().optional(),
    repeat: repeatSchema.nullable().optional(),
  })
  .refine((changes) => Object.keys(changes).length > 0);

const taskNotFound = { error: "找不到这条任务。" };

function parentIssueMessage(issue: ParentIssue) {
  switch (issue) {
    case "missing":
      return "父任务不存在。";
    case "nested":
      return "子任务不能再作为父任务，只支持一层子任务。";
    case "self":
      return "任务不能作为自己的父任务。";
    case "has-children":
      return "这条任务已经有子任务，不能再作为其他任务的子任务。";
    case "archived":
      return "父任务已归档，请先恢复后再添加子任务。";
    case "repeating":
      return "重复任务必须独立，不能作为父任务。";
  }
}

function repeatIssueMessage(issue: RepeatIssue) {
  switch (issue) {
    case "due-date-required":
      return "重复任务必须有截止日期。";
    case "must-be-top-level":
      return "重复任务必须是独立的顶级任务，不能有父任务或作为子任务。";
    case "has-children":
      return "有子任务的任务不能设为重复任务。";
  }
}

function archiveFailureMessage(failure: ArchiveFailure) {
  switch (failure) {
    case "missing":
      return taskNotFound.error;
    case "not-completed":
      return "只有已完成的顶级任务可以归档。";
    case "is-subtask":
      return "子任务会随父任务一起归档，不能单独操作。";
    case "already-archived":
      return "任务已经归档。";
    case "not-archived":
      return "任务尚未归档。";
  }
}

/** 对外返回有效优先级：用户显式指定的优先，否则按后果 × 紧迫度计算。 */
function present(task: Task, today: string): Task {
  // generatedFrom / visibleFrom 是重复任务调度的内部字段，不暴露给 HTTP 客户端。
  const { generatedFrom: _generatedFrom, visibleFrom: _visibleFrom, ...visible } = task;
  const priority = priorityOf(task, today);
  return priority ? { ...visible, priority } : visible;
}

export function taskRouter(tasks: TaskStore, now: () => Date = () => new Date()) {
  const router = Router();
  const today = () => localDate(now());

  router.get("/", (req, res) => {
    const date = today();
    const options = {
      today: date,
      includeScheduled: req.query.includeScheduled === "true",
      ...(req.query.includeArchived === "true"
        ? { includeArchived: true }
        : { archived: req.query.archived === "true" }),
    };
    res.json(tasks.list(options).map((task) => present(task, date)));
  });

  router.post("/", (req, res) => {
    const input = createTaskSchema.safeParse(req.body);
    if (!input.success) {
      return res.status(400).json({
        error:
          "请提供有效的任务字段：title 为 1 至 200 个字符，impact/effort/urgency/priority 需使用允许的取值，parentId 需为已有顶级任务的 ID，repeat 需为每天/每周/每月。",
      });
    }
    const all = tasks.list({ today: today(), includeArchived: true, includeScheduled: true });
    if (input.data.parentId) {
      const issue = parentIssue(all, input.data.parentId);
      if (issue) return res.status(400).json({ error: parentIssueMessage(issue) });
    }
    const repeatProblem = repeatIssue(all, {
      repeat: input.data.repeat,
      dueDate: input.data.dueDate,
      parentId: input.data.parentId,
    });
    if (repeatProblem) return res.status(400).json({ error: repeatIssueMessage(repeatProblem) });

    const created = tasks.create(input.data.title, {
      dueDate: input.data.dueDate,
      impact: input.data.impact,
      effort: input.data.effort,
      urgency: input.data.urgency,
      priority: input.data.priority,
      parentId: input.data.parentId,
      repeat: input.data.repeat,
    });
    res.status(201).json(present(created, today()));
  });

  router.post("/archive-completed", (_req, res) => {
    res.json({ archived: tasks.archiveCompleted() });
  });

  router.post("/:id/archive", (req, res) => {
    const result = tasks.archive(req.params.id);
    if (result.ok) return res.sendStatus(204);
    const status =
      result.failure === "missing" ? 404 : result.failure === "already-archived" ? 409 : 400;
    res.status(status).json({ error: archiveFailureMessage(result.failure) });
  });

  router.post("/:id/unarchive", (req, res) => {
    const result = tasks.unarchive(req.params.id);
    if (result.ok) return res.sendStatus(204);
    const status =
      result.failure === "missing" ? 404 : result.failure === "not-archived" ? 409 : 400;
    res.status(status).json({ error: archiveFailureMessage(result.failure) });
  });

  router.patch("/:id", (req, res) => {
    const input = updateTaskSchema.safeParse(req.body);
    if (!input.success) {
      return res.status(400).json({
        error:
          "请提供有效的 title、done、dueDate、impact、effort、urgency、priority、parentId 或 repeat 字段。",
      });
    }

    const all = tasks.list({ today: today(), includeArchived: true, includeScheduled: true });
    const target = all.find((task) => task.id === req.params.id);
    if (!target) return res.status(404).json(taskNotFound);
    if (target.archivedAt) {
      return res.status(409).json({ error: "任务已归档，请先恢复后再修改。" });
    }

    const { parentId, dueDate, repeat, ...fields } = input.data;
    if (parentId) {
      const issue = parentIssue(all, parentId, target.id);
      if (issue) return res.status(400).json({ error: parentIssueMessage(issue) });
    }

    const changes: TaskChanges = { ...fields };
    if (parentId === null) changes.parentId = undefined;
    else if (parentId !== undefined) changes.parentId = parentId;
    if (dueDate === null) changes.dueDate = undefined;
    else if (dueDate !== undefined) changes.dueDate = dueDate;
    if (repeat === null) changes.repeat = undefined;
    else if (repeat !== undefined) changes.repeat = repeat;

    const effectiveRepeat = repeat === undefined ? target.repeat : (repeat ?? undefined);
    const effectiveDueDate = dueDate === undefined ? target.dueDate : (dueDate ?? undefined);
    const effectiveParentId = parentId === undefined ? target.parentId : (parentId ?? undefined);
    const repeatProblem = repeatIssue(all, {
      taskId: target.id,
      repeat: effectiveRepeat,
      dueDate: effectiveDueDate,
      parentId: effectiveParentId,
    });
    if (repeatProblem) return res.status(400).json({ error: repeatIssueMessage(repeatProblem) });

    const updated = tasks.update(target.id, changes);
    if (!updated) return res.status(404).json(taskNotFound);
    res.json(present(updated, today()));
  });

  router.delete("/:id", (req, res) => {
    if (!tasks.remove(req.params.id)) return res.status(404).json(taskNotFound);
    res.sendStatus(204);
  });

  return router;
}
