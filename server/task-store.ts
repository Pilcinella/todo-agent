import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import {
  effortSchema,
  impactSchema,
  localDate,
  nextRepeatDate,
  prioritySchema,
  repeatCycleStart,
  repeatSchema,
  urgencySchema,
  type Repeat,
} from "./assessment.ts";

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
  // 只支持一层子任务：parentId 只能指向没有 parentId 的顶级任务。
  parentId: z.string().min(1).optional(),
  // 归档只由专用方法写入；重复任务完成后生成下一条时用 generatedFrom 记录来源。
  archivedAt: z.string().optional(),
  repeat: repeatSchema.optional(),
  generatedFrom: z.string().optional(),
  // 下一次重复任务在周期开始日之前不进入活动清单；日历仍可查看。
  visibleFrom: dueDateSchema.optional(),
});
const taskList = z.array(storedTask);
export type Task = z.infer<typeof storedTask>;
export type TaskChanges = Partial<
  Pick<
    Task,
    | "title"
    | "done"
    | "dueDate"
    | "impact"
    | "urgency"
    | "priority"
    | "effort"
    | "parentId"
    | "repeat"
  >
>;
/** create 可选携带的扩展字段。 */
export type TaskDraft = Partial<
  Pick<Task, "dueDate" | "impact" | "urgency" | "priority" | "effort" | "parentId" | "repeat">
>;

export interface TaskListOptions {
  /** 只返回已归档任务。 */
  archived?: boolean;
  /** 返回全部任务（含归档）。 */
  includeArchived?: boolean;
  /** 返回尚未到显示时间的重复任务（日历使用）。 */
  includeScheduled?: boolean;
  /** 判定可见性的「今天」，默认按北京时间取当前日期。 */
  today?: string;
}

export type ParentIssue = "missing" | "nested" | "self" | "has-children" | "archived" | "repeating";

/**
 * 校验一条任务能否作为父任务：
 * - 只能指向存在的、未归档的顶级任务（一层子任务）；
 * - 重复任务必须独立，不能有子任务；
 * - childId 用于更新场景：不能指向自己，已有子任务的任务不能再挂到别人下面。
 */
export function parentIssue(
  tasks: Task[],
  parentId: string,
  childId?: string,
): ParentIssue | undefined {
  if (childId && parentId === childId) return "self";
  const parent = tasks.find((task) => task.id === parentId);
  if (!parent) return "missing";
  if (parent.archivedAt) return "archived";
  if (parent.parentId) return "nested";
  if (parent.repeat) return "repeating";
  if (childId && tasks.some((task) => task.parentId === childId)) return "has-children";
  return undefined;
}

export type RepeatIssue = "due-date-required" | "must-be-top-level" | "has-children";

/** 校验任务的有效重复状态；tasks 需要包含归档记录才能判断子任务关系。 */
export function repeatIssue(
  tasks: Task[],
  options: {
    taskId?: string;
    repeat: Repeat | undefined;
    dueDate: string | undefined;
    parentId: string | undefined;
  },
): RepeatIssue | undefined {
  if (!options.repeat) return undefined;
  if (!options.dueDate) return "due-date-required";
  if (options.parentId) return "must-be-top-level";
  if (options.taskId && tasks.some((task) => task.parentId === options.taskId)) {
    return "has-children";
  }
  return undefined;
}

export type ArchiveFailure =
  | "missing"
  | "not-completed"
  | "is-subtask"
  | "already-archived"
  | "not-archived";

export type ArchiveResult = { ok: true; archived: number } | { ok: false; failure: ArchiveFailure };

export interface TaskStore {
  list(options?: TaskListOptions): Task[];
  create(title: string, fields?: TaskDraft): Task;
  update(id: string, changes: TaskChanges): Task | undefined;
  remove(id: string): boolean;
  archive(id: string): ArchiveResult;
  unarchive(id: string): ArchiveResult;
  archiveCompleted(): number;
}

export function createJsonTaskStore(filename: string): TaskStore {
  // 修改操作都读写完整文件；公开 list 默认隐藏归档，避免写回时丢掉归档记录。
  function readAll(): Task[] {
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

  function list(options: TaskListOptions = {}): Task[] {
    const tasks = readAll();
    const filtered = options.includeArchived
      ? tasks
      : tasks.filter((task) => (options.archived ? Boolean(task.archivedAt) : !task.archivedAt));
    if (options.includeScheduled) return filtered;
    const today = options.today ?? localDate(new Date());
    return filtered.filter((task) => !task.visibleFrom || task.visibleFrom <= today);
  }

  // 父任务的完成状态跟随直接子任务：全部完成才算完成；没有子任务或已归档时保持原状态。
  function syncParent(tasks: Task[], parentId: string | undefined) {
    if (!parentId) return;
    const parent = tasks.find((task) => task.id === parentId);
    if (!parent || parent.archivedAt) return;
    const children = tasks.filter((task) => task.parentId === parent.id && !task.archivedAt);
    if (children.length === 0) return;
    parent.done = children.every((child) => child.done);
  }

  // 勾选/取消父任务时，所有未归档的直接子任务一起变化。
  function syncChildren(tasks: Task[], parent: Task) {
    if (parent.archivedAt) return;
    for (const task of tasks) {
      if (task.parentId === parent.id && !task.archivedAt) task.done = parent.done;
    }
  }

  function hasChildren(tasks: Task[], id: string) {
    return tasks.some((task) => task.parentId === id);
  }

  // 重复任务完成时生成下一次；generatedFrom 保证同一条已完成任务只生成一次。
  function generateNextOccurrence(tasks: Task[], task: Task) {
    if (!task.repeat || task.parentId || task.archivedAt || !task.dueDate) return;
    if (hasChildren(tasks, task.id)) return;
    if (tasks.some((item) => item.generatedFrom === task.id)) return;

    const dueDate = nextRepeatDate(task.dueDate, task.repeat);
    tasks.push({
      id: randomUUID(),
      title: task.title,
      done: false,
      dueDate,
      visibleFrom: repeatCycleStart(dueDate, task.repeat),
      ...(task.impact ? { impact: task.impact } : {}),
      ...(task.urgency ? { urgency: task.urgency } : {}),
      ...(task.priority ? { priority: task.priority } : {}),
      ...(task.effort ? { effort: task.effort } : {}),
      repeat: task.repeat,
      generatedFrom: task.id,
    });
  }

  return {
    list,

    create(title, fields) {
      const tasks = readAll();
      const task = {
        id: randomUUID(),
        title,
        done: false,
        ...(fields?.dueDate ? { dueDate: fields.dueDate } : {}),
        ...(fields?.impact ? { impact: fields.impact } : {}),
        ...(fields?.urgency ? { urgency: fields.urgency } : {}),
        ...(fields?.priority ? { priority: fields.priority } : {}),
        ...(fields?.effort ? { effort: fields.effort } : {}),
        ...(fields?.parentId ? { parentId: fields.parentId } : {}),
        ...(fields?.repeat ? { repeat: fields.repeat } : {}),
      };
      tasks.push(task);
      // 新子任务默认未完成：已完成的父任务要恢复为未完成。
      syncParent(tasks, task.parentId);
      save(tasks);
      return task;
    },

    update(id, changes) {
      const tasks = readAll();
      const task = tasks.find((item) => item.id === id);
      if (!task) return undefined;

      const oldParentId = task.parentId;
      Object.assign(task, changes);
      // 显式传 undefined 表示清除该可选字段；补丁里没提到的字段不受影响。
      for (const field of [
        "dueDate",
        "impact",
        "urgency",
        "priority",
        "effort",
        "parentId",
        "repeat",
      ] as const) {
        if (field in changes && changes[field] === undefined) delete task[field];
      }

      if ("done" in changes) {
        if (task.parentId) syncParent(tasks, task.parentId);
        // 父任务勾选/取消时级联到所有子任务；没有子任务时是空操作。
        else syncChildren(tasks, task);
      }
      if ("parentId" in changes) {
        // 移出后原父任务可能只剩已完成的子任务；挂到新父任务后也要按新状态重算。
        syncParent(tasks, oldParentId);
        syncParent(tasks, task.parentId);
      }
      if (changes.done === true) generateNextOccurrence(tasks, task);

      save(tasks);
      return task;
    },

    remove(id) {
      const tasks = readAll();
      const target = tasks.find((task) => task.id === id);
      if (!target) return false;

      // 删除父任务时级联删除直接子任务（只支持一层）。
      const removed = new Set([
        target.id,
        ...tasks.filter((task) => task.parentId === target.id).map((task) => task.id),
      ]);
      const remaining = tasks.filter((task) => !removed.has(task.id));
      // 删除子任务后，剩余子任务全部完成时父任务自动完成；删光则保持父任务原状态。
      syncParent(remaining, target.parentId);
      save(remaining);
      return true;
    },

    archive(id) {
      const tasks = readAll();
      const target = tasks.find((task) => task.id === id);
      if (!target) return { ok: false, failure: "missing" };
      if (target.archivedAt) return { ok: false, failure: "already-archived" };
      if (target.parentId) return { ok: false, failure: "is-subtask" };
      const children = tasks.filter((task) => task.parentId === target.id);
      if (!target.done || children.some((child) => !child.done || child.archivedAt)) {
        return { ok: false, failure: "not-completed" };
      }

      const archivedAt = new Date().toISOString();
      target.archivedAt = archivedAt;
      for (const child of children) child.archivedAt = archivedAt;
      save(tasks);
      return { ok: true, archived: 1 + children.length };
    },

    unarchive(id) {
      const tasks = readAll();
      const target = tasks.find((task) => task.id === id);
      if (!target) return { ok: false, failure: "missing" };
      if (!target.archivedAt) return { ok: false, failure: "not-archived" };
      if (target.parentId) return { ok: false, failure: "is-subtask" };

      const children = tasks.filter((task) => task.parentId === target.id);
      delete target.archivedAt;
      for (const child of children) delete child.archivedAt;
      save(tasks);
      return { ok: true, archived: 1 + children.length };
    },

    archiveCompleted() {
      const tasks = readAll();
      const archivedAt = new Date().toISOString();
      let count = 0;
      for (const root of tasks) {
        if (root.parentId || !root.done || root.archivedAt) continue;
        const children = tasks.filter((task) => task.parentId === root.id);
        if (children.some((child) => !child.done || child.archivedAt)) continue;
        root.archivedAt = archivedAt;
        for (const child of children) child.archivedAt = archivedAt;
        count++;
      }
      if (count > 0) save(tasks);
      return count;
    },
  };
}
