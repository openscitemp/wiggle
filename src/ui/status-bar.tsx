import type { CSSProperties } from "react";
import { useStore } from "zustand";
import { loadingStore } from "./loading.ts";

type StatusStyle = CSSProperties & { "--loading-progress": string };

export function StatusBar({ starting = false, unavailable = false }: { starting?: boolean; unavailable?: boolean }) {
  const { visible, percentage } = useStore(loadingStore);
  const loading = !unavailable && (starting || visible);
  const style = percentage === undefined ? undefined : { "--loading-progress": `${percentage}%` } as StatusStyle;
  return <footer id="status-bar" className="status-bar" data-loading={loading ? "" : undefined} style={style}>
    <progress id="loading-progress" className="sr-only" aria-label="Loading data" max="100" value={percentage} hidden={!loading} />
    <output id="loading-percent" htmlFor="loading-progress" aria-hidden="true">
      {unavailable ? "View unavailable" : loading
        ? percentage === undefined ? "Loading data…" : `Loading data · ${percentage}%`
        : "Ready"}
    </output>
  </footer>;
}
