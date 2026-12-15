export interface LoadingStatus {
  visible: boolean;
  percentage?: number;
}

export type LoadingEvent =
  | { id: number; type: "begin" | "finish" }
  | { id: number; type: "progress"; percentage: number }
  | { id: number; type: "coverage"; ready: number; total: number };

export function observeDisplayWork(publish: (status: LoadingStatus) => void) {
  const pending = new Map<number, number | undefined>();
  let current: LoadingStatus = { visible: false };
  let timer: ReturnType<typeof setTimeout> | undefined;

  function update(visible: boolean): void {
    const percentage = visible && pending.size === 1 ? pending.values().next().value : undefined;
    if (current.visible === visible && current.percentage === percentage) return;
    current = { visible, percentage };
    publish(current);
  }

  return (event: LoadingEvent): void => {
    if (event.type === "begin") {
      if (pending.size === 0) {
        clearTimeout(timer);
        if (!current.visible) timer = setTimeout(() => update(true), 180);
      }
      pending.set(event.id, undefined);
    } else if (event.type === "progress" || event.type === "coverage") {
      const { id } = event;
      const percentage = event.type === "coverage" && event.total > 0
        ? Math.floor(100 * event.ready / event.total)
        : event.type === "progress" ? event.percentage : undefined;
      if (!pending.has(id) || (percentage !== undefined && (!Number.isFinite(percentage) || percentage < 0 || percentage >= 100))) return;
      pending.set(id, percentage);
    } else {
      if (!pending.delete(event.id)) return;
      if (pending.size === 0) {
        clearTimeout(timer);
        if (current.visible) timer = setTimeout(() => update(false), 280);
        return;
      }
    }
    if (current.visible) update(true);
  };
}
