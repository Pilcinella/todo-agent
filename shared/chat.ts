import { z } from "zod";

const messageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string().trim().min(1),
});

export type ChatMessage = z.infer<typeof messageSchema>;

// 候选操作：智能体在回复里列出、用户在界面上勾选后由服务端直接执行。
// update / delete 在提出候选时就把清单序号解析成 taskId：用户确认时清单可能已经变化，
// 不能回头按序号重新定位。执行前还会按工具的参数规则复核一遍。
export const confirmActionSchema = z.strictObject({
  label: z.string().trim().min(1).max(200),
  op: z.enum(["create", "update", "delete"]),
  taskId: z.string().optional(),
  fields: z
    .strictObject({
      title: z.string().trim().min(1).max(200).optional(),
      done: z.boolean().optional(),
      dueDate: z.string().optional(),
      clearDueDate: z.boolean().optional(),
      impact: z.enum(["重", "轻"]).optional(),
      urgency: z.enum(["紧迫", "近期", "不紧迫"]).optional(),
      clearUrgency: z.boolean().optional(),
      priority: z.enum(["高", "中", "低"]).optional(),
      clearPriority: z.boolean().optional(),
      effort: z.enum(["小", "中", "大"]).optional(),
      clearEffort: z.boolean().optional(),
      // create 候选用 parentId 指向已解析的父任务；update 候选也用它挂靠，clearParent 表示移出。
      parentId: z.string().min(1).optional(),
      clearParent: z.boolean().optional(),
      repeat: z.enum(["每天", "每周", "每月"]).optional(),
      clearRepeat: z.boolean().optional(),
    })
    .optional(),
});
export type ConfirmAction = z.infer<typeof confirmActionSchema>;

// 一份候选列表：随回复返回给前端，渲染成可勾选的清单，用户可以同时勾选多项。
export interface ConfirmList {
  actions: ConfirmAction[];
}

// 前端展示用的消息：assistant 消息可能携带候选列表；发送历史时服务端会忽略该字段。
export interface ChatDisplayMessage extends ChatMessage {
  confirm?: ConfirmList;
}

export const chatRequestSchema = z.object({
  messages: z
    .array(messageSchema)
    .min(1)
    .refine((messages) => messages.at(-1)?.role === "user"),
  // 用户在候选列表里勾选的操作；存在时服务端直接执行这些操作，本轮不再调用模型。
  selection: z.array(confirmActionSchema).min(1).max(20).optional(),
});
