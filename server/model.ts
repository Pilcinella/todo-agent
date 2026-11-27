import OpenAI from "openai";

// 配置值都做 trim：用户从控制台复制密钥时容易带上不可见空白，问题难排查。
export const model = process.env.DEEPSEEK_MODEL?.trim() || "deepseek-flash";

export function getModelClient(): OpenAI {
  const apiKey = process.env.DEEPSEEK_API_KEY?.trim();
  if (!apiKey) throw new Error("请在 .env 中设置 DEEPSEEK_API_KEY 后重启服务。");
  // 超时和自动重试避免模型请求在极端情况下挂起，让聊天界面一直停在「正在回复」。
  return new OpenAI({
    apiKey,
    baseURL: "https://api.deepseek.com",
    timeout: 30_000,
    maxRetries: 2,
  });
}
