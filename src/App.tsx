import { useRef, useState, type KeyboardEvent } from "react";
import type { ChatDisplayMessage, ConfirmAction } from "../shared/chat.ts";
import { requestReply } from "./chat-client.ts";
import { ChatHistory } from "./ChatHistory.tsx";
import { TaskPanel } from "./TaskPanel.tsx";

function isSendShortcut(event: KeyboardEvent<HTMLTextAreaElement>) {
  // 中文输入法会用 Enter 确认选词，部分浏览器此时只报告键码 229。
  const composing = event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
  return event.key === "Enter" && !event.shiftKey && !composing;
}

export default function App() {
  const [messages, setMessages] = useState<ChatDisplayMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  // 每轮对话结束后递增，驱动右侧看板重新拉取清单；失败时也可能已有部分写入（收据场景）。
  const [taskRefresh, setTaskRefresh] = useState(0);
  // 最新的候选列表是否已被取消：取消后折叠成一句提示，不再展示勾选框。
  const [confirmClosed, setConfirmClosed] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);

  async function send(text: string, selection?: ConfirmAction[]) {
    const content = text.trim();
    if (!content || pending) return;
    const outgoing: ChatDisplayMessage[] = [...messages, { role: "user", content }];
    setMessages(outgoing);
    setDraft("");
    setPending(true);
    setError("");
    try {
      const answer = await requestReply(outgoing, selection);
      setMessages([
        ...outgoing,
        {
          role: "assistant",
          content: answer.content,
          ...(answer.confirm ? { confirm: answer.confirm } : {}),
        },
      ]);
    } catch (cause) {
      setMessages(messages);
      setDraft(text);
      setError(cause instanceof Error ? `发送失败：${cause.message}` : "发送失败，请重试。");
    } finally {
      setPending(false);
      setConfirmClosed(false);
      setTaskRefresh((count) => count + 1);
      requestAnimationFrame(() => input.current?.focus());
    }
  }

  // 勾选确认：所选操作原样发回服务端执行；用户消息按所选操作的说明合成，让对话记录可读。
  function confirmSelection(actions: ConfirmAction[]) {
    const labels = actions.map((action) => action.label).join("；");
    void send(`已选择：${labels}`, actions);
  }

  return (
    <div className="app">
      <header>
        <img src="/logo.png" alt="" />
        <strong>TokeNow</strong>
        <span>小明智能体</span>
      </header>
      <main>
        <div className="chat">
          <ChatHistory
            messages={messages}
            pending={pending}
            confirmClosed={confirmClosed}
            onSelectPrompt={send}
            onConfirm={confirmSelection}
            onCancelConfirm={() => setConfirmClosed(true)}
          />
          <div className="compose">
            {error && (
              <p className="error" role="alert">
                {error}
              </p>
            )}
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void send(draft);
              }}
            >
              <textarea
                aria-label="消息"
                ref={input}
                placeholder="输入消息…"
                rows={2}
                value={draft}
                readOnly={pending}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (isSendShortcut(event)) {
                    event.preventDefault();
                    void send(draft);
                  }
                }}
              />
              <button className="send" disabled={pending || !draft.trim()} aria-label="发送消息">
                ↑
              </button>
            </form>
            <small>Enter 发送 · Shift + Enter 换行</small>
          </div>
        </div>
        <TaskPanel refreshToken={taskRefresh} />
      </main>
    </div>
  );
}
