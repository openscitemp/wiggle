import type { CSSProperties } from "react";
import { useStore } from "zustand";
import { loadingStore } from "./loading.ts";

type StatusStyle = CSSProperties & { "--loading-progress": string };

export function StatusBar() {
  const { visible, percentage } = useStore(loadingStore);
  const style = { "--loading-progress": `${percentage}%` } as StatusStyle;
  return <footer id="status-bar" className="status-bar" data-loading={visible ? "" : undefined} style={style}>
    <progress id="loading-progress" className="sr-only" aria-label="Loading data" max="100" value={percentage} hidden={!visible} />
    <output id="loading-percent" htmlFor="loading-progress" aria-hidden="true">
      {visible ? `Loading data · ${percentage}%` : "Ready"}
    </output>
  </footer>;
}
