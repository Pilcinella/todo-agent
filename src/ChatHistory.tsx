import { useEffect, useRef, useState } from "react";
import type { ChatDisplayMessage, ConfirmAction } from "../shared/chat.ts";

const examplePrompts = ["提醒我买牛奶", "看看我的待办"];

interface ChatHistoryProps {
  messages: ChatDisplayMessage[];
  pending: boolean;
  /** 最新一条候选列表是否已被用户取消。 */
  confirmClosed: boolean;
  onSelectPrompt: (prompt: string) => void;
  onConfirm: (actions: ConfirmAction[]) => void;
  onCancelConfirm: () => void;
}

/** 候选操作列表：可同时勾选多项，点确认后把所选操作原样交回服务端执行。 */
function ConfirmPicker({
  actions,
  onConfirm,
  onCancel,
}: {
  actions: ConfirmAction[];
  onConfirm: (actions: ConfirmAction[]) => void;
  onCancel: () => void;
}) {
  const [chosen, setChosen] = useState<readonly number[]>([]);
  const toggle = (index: number) =>
    setChosen((previous) =>
      previous.includes(index) ? previous.filter((item) => item !== index) : [...previous, index],
    );

  return (
    <div className="confirm" role="group" aria-label="候选操作">
      <ul className="confirm-list">
        {actions.map((action, index) => (
          <li key={index}>
            <label>
              <input
                type="checkbox"
                checked={chosen.includes(index)}
                onChange={() => toggle(index)}
              />
              <span>{action.label}</span>
            </label>
          </li>
        ))}
      </ul>
      <div className="confirm-bar">
        <button
          className="confirm-apply"
          disabled={chosen.length === 0}
          onClick={() => onConfirm(chosen.map((index) => actions[index]))}
        >
          确认{chosen.length > 0 ? `（${chosen.length} 项）` : ""}
        </button>
        <button className="confirm-dismiss" onClick={onCancel}>
          取消
        </button>
      </div>
    </div>
  );
}

export function ChatHistory({
  messages,
  pending,
  confirmClosed,
  onSelectPrompt,
  onConfirm,
  onCancelConfirm,
}: ChatHistoryProps) {
  const viewport = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (viewport.current) viewport.current.scrollTop = viewport.current.scrollHeight;
  }, [messages, pending]);

  return (
    <div className="scroll" ref={viewport}>
      {messages.length === 0 ? (
        <section className="welcome">
          <img src="/logo.png" alt="" />
          <h1>小明智能体</h1>
          <p>今天有什么待办？</p>
          <div className="examples">
            {examplePrompts.map((prompt) => (
              <button key={prompt} onClick={() => onSelectPrompt(prompt)}>
                {prompt}
                <span aria-hidden="true">↗</span>
              </button>
            ))}
          </div>
        </section>
      ) : (
        <div className="thread" role="log" aria-label="对话记录" aria-live="polite">
          {messages.map((message, index) => {
            // 只有最新的消息可操作候选列表；更早的列表已随新消息失效。
            const confirm = index === messages.length - 1 ? message.confirm : undefined;
            return (
              <div key={index} className={`message ${message.role}`}>
                <small>{message.role === "user" ? "你" : "小明智能体"}</small>
                <div className="bubble">{message.content}</div>
                {confirm && !confirmClosed && (
                  <ConfirmPicker
                    actions={confirm.actions}
                    onConfirm={onConfirm}
                    onCancel={onCancelConfirm}
                  />
                )}
                {confirm && confirmClosed && (
                  <p className="confirm-note">已取消选择，也可以直接用文字回复。</p>
                )}
              </div>
            );
          })}
          {pending && <p role="status">正在回复…</p>}
        </div>
      )}
    </div>
  );
}
