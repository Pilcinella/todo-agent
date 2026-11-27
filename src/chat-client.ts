import type { ChatMessage, ConfirmAction, ConfirmList } from "../shared/chat.ts";

export interface ChatReply {
  content: string;
  confirm?: ConfirmList;
}

export async function requestReply(
  messages: ChatMessage[],
  selection?: ConfirmAction[],
): Promise<ChatReply> {
  const response = await fetch("/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    // 勾选的操作原样发回服务端直接执行；消息里的候选列表字段由服务端校验时忽略。
    body: JSON.stringify({ messages, ...(selection ? { selection } : {}) }),
  });
  const body: unknown = await response.json();
  if (typeof body === "object" && body !== null) {
    if (response.ok && "reply" in body && typeof body.reply === "string") {
      const { confirm } = body as { confirm?: ConfirmList };
      return {
        content: body.reply,
        ...(Array.isArray(confirm?.actions) ? { confirm } : {}),
      };
    }
    if ("error" in body && typeof body.error === "string") throw new Error(body.error);
  }
  throw new Error("服务暂时不可用。");
}
