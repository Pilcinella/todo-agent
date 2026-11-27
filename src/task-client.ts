export interface Task {
  id: string;
  title: string;
  done: boolean;
  dueDate?: string;
  priority?: string;
  effort?: string;
  parentId?: string;
  repeat?: string;
  archivedAt?: string;
}

async function responseError(response: Response, fallback: string) {
  try {
    const body: unknown = await response.json();
    if (body && typeof body === "object" && "error" in body && typeof body.error === "string") {
      return new Error(body.error);
    }
  } catch {
    // 非 JSON 错误响应时使用兜底文案。
  }
  return new Error(fallback);
}

export async function fetchTasks(
  options: { archived?: boolean; includeScheduled?: boolean } = {},
): Promise<Task[]> {
  const params = new URLSearchParams();
  if (options.archived) params.set("archived", "true");
  if (options.includeScheduled) params.set("includeScheduled", "true");
  const query = params.toString();
  const response = await fetch(query ? `/api/tasks?${query}` : "/api/tasks");
  if (!response.ok) throw new Error("任务列表加载失败。");
  return response.json();
}

export async function setTaskDone(id: string, done: boolean): Promise<void> {
  const response = await fetch(`/api/tasks/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ done }),
  });
  if (!response.ok) throw await responseError(response, "任务状态更新失败。");
}

export async function deleteTask(id: string): Promise<void> {
  const response = await fetch(`/api/tasks/${id}`, { method: "DELETE" });
  if (!response.ok) throw await responseError(response, "任务删除失败。");
}

export async function archiveTask(id: string): Promise<void> {
  const response = await fetch(`/api/tasks/${id}/archive`, { method: "POST" });
  if (!response.ok) throw await responseError(response, "任务归档失败。");
}

export async function unarchiveTask(id: string): Promise<void> {
  const response = await fetch(`/api/tasks/${id}/unarchive`, { method: "POST" });
  if (!response.ok) throw await responseError(response, "任务恢复失败。");
}

export async function archiveCompletedTasks(): Promise<number> {
  const response = await fetch("/api/tasks/archive-completed", { method: "POST" });
  if (!response.ok) throw await responseError(response, "归档已完成任务失败。");
  const body: unknown = await response.json();
  if (body && typeof body === "object" && "archived" in body && typeof body.archived === "number") {
    return body.archived;
  }
  return 0;
}
