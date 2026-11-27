import { resolve } from "node:path";
import express, { type ErrorRequestHandler } from "express";
import { chatRequestSchema, type ChatMessage, type ConfirmAction } from "../shared/chat.ts";
import type { AgentReply } from "./agent.ts";
import { exportRouter } from "./export.ts";
import type { TaskStore } from "./task-store.ts";
import { taskRouter } from "./tasks.ts";

export interface AppDependencies {
  reply(messages: ChatMessage[], selection?: ConfirmAction[]): Promise<AgentReply>;
  tasks: TaskStore;
  /** 测试时固定「今天」，用于计算任务优先级。 */
  now?: () => Date;
}

export function createApp({ reply, tasks, now }: AppDependencies) {
  const app = express();
  app.use(express.json({ limit: "1mb" }));

  app.post("/api/chat", async (req, res) => {
    const input = chatRequestSchema.safeParse(req.body);
    if (!input.success) {
      const error = input.error.issues.some((issue) => issue.path[0] === "selection")
        ? "勾选的操作格式不正确，请刷新页面后重试。"
        : "请提供对话记录，并以用户消息结尾。";
      return res.status(400).json({ error });
    }
    const answer = await reply(input.data.messages, input.data.selection);
    // 候选列表挂在回复上返回，前端展示成可勾选的清单；没有时保持原有响应形状。
    res.json({ reply: answer.content, ...(answer.confirm ? { confirm: answer.confirm } : {}) });
  });

  app.use("/api/tasks", taskRouter(tasks, now));
  app.use("/api/export", exportRouter(tasks, now));
  app.use("/api", (_req, res) => res.status(404).json({ error: "接口不存在。" }));
  app.use(handleApiError);

  app.use(express.static(resolve("public")));
  app.get("/assets/chat.js", (_req, res) => res.sendFile(resolve("dist/chat.js")));
  return app;
}

const handleApiError: ErrorRequestHandler = (error, _req, res, _next) => {
  if (error.type === "entity.parse.failed") {
    return res.status(400).json({ error: "请求需要使用有效的 JSON。" });
  }
  if (error.type === "entity.too.large") {
    return res.status(413).json({ error: "对话太长，请刷新后开始新的对话。" });
  }
  console.error(error);
  res.status(500).json({ error: "服务暂时无法处理请求，请稍后重试。" });
};
