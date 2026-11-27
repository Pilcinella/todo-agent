export interface Task {
  id: string;
  title: string;
  done: boolean;
  dueDate?: string;
  priority?: string;
  effort?: string;
}

export async function fetchTasks(): Promise<Task[]> {
  const response = await fetch("/api/tasks");
  if (!response.ok) throw new Error("任务列表加载失败。");
  return response.json();
}

export async function setTaskDone(id: string, done: boolean): Promise<void> {
  const response = await fetch(`/api/tasks/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ done }),
  });
  if (!response.ok) throw new Error("任务状态更新失败。");
}

export async function deleteTask(id: string): Promise<void> {
  const response = await fetch(`/api/tasks/${id}`, { method: "DELETE" });
  if (!response.ok) throw new Error("任务删除失败。");
}
